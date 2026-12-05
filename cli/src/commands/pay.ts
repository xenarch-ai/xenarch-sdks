import { Command } from "commander";
import { ethers } from "ethers";
import { readConfig } from "../lib/config.js";
import { loadSigner } from "../lib/wallet.js";
import { fetchGate, fetchWithReplay, type VanillaGate } from "../lib/api.js";
import {
  executePayment,
  executePaymentV1Inline,
  pickV1Accept,
} from "../lib/payment.js";
import {
  hostedCheckoutLinkId,
  payLinkWrapped,
  loadPayerSigner,
} from "../lib/pay-link-flow.js";
import { loadCache, cacheToken, getRecentPayment } from "../lib/token-cache.js";
import { reportReceipt } from "../lib/agent-receipts.js";
import {
  checkPreflight,
  formatDenyMessage,
  noSpendingLimitRefusal,
} from "../lib/agent-preflight.js";
import { bold, green, yellow, dim } from "../lib/output.js";

function isValidUrl(s: string): boolean {
  try {
    const u = new URL(s);
    return u.protocol === "http:" || u.protocol === "https:";
  } catch {
    return false;
  }
}

/**
 * Format paid-for content for human output (XEN-466): pretty-print JSON, show
 * text as-is, and summarize binary instead of dumping raw bytes to the terminal.
 */
function formatPaidContent(body: string, contentType: string | null): string {
  const ct = (contentType ?? "").toLowerCase();
  const textLike =
    ct === "" ||
    ct.startsWith("text/") ||
    /(json|xml|csv|yaml|javascript|html|x-www-form-urlencoded)/.test(ct);
  if (!textLike) {
    return dim(
      `[${contentType ?? "binary"} content — ${Buffer.byteLength(body, "utf8")} bytes, not shown]`,
    );
  }
  if (ct.includes("json")) {
    try {
      return JSON.stringify(JSON.parse(body), null, 2);
    } catch {
      // header says JSON but body isn't — fall through to raw
    }
  }
  return body;
}

/**
 * Pay a vanilla (non-Xenarch) x402 gate via the V1 X-PAYMENT flow (XEN-359).
 * Caps/scope still apply — the agent control plane governs all spend, not just
 * Xenarch gates — so we run the same preflight + receipt path as the V2 flow.
 */
async function payVanillaX402(
  vanilla: VanillaGate,
  signer: ethers.Signer,
  signerAddress: string,
  config: { api_base: string },
  opts: { url: string; maxPrice?: number; dryRun: boolean; jsonOutput: boolean },
): Promise<void> {
  const { url, maxPrice, dryRun, jsonOutput } = opts;

  let selection;
  try {
    selection = pickV1Accept(vanilla.accepts);
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
    return;
  }
  const { accept, amount, priceUsd } = selection;

  if (maxPrice !== undefined && parseFloat(priceUsd) > maxPrice) {
    console.error(
      `Price $${priceUsd} exceeds max price $${maxPrice} you set with --max-price.`,
    );
    process.exitCode = 1;
    return;
  }

  if (dryRun) {
    if (jsonOutput) {
      console.log(JSON.stringify({ dry_run: true, vanilla: { url, accept } }));
      return;
    }
    console.log(`${yellow("[DRY RUN]")} Would pay $${priceUsd} USDC (vanilla x402) for ${url}

  ${bold("Seller:")}  ${accept.payTo}
  ${bold("Network:")} ${accept.network}
  ${bold("Wallet:")}  ${signerAddress}

No transaction sent.`);
    return;
  }

  // Caps/scope still apply to vanilla pays (no-op without XENARCH_API_TOKEN).
  const preflight = await checkPreflight(config.api_base, url, priceUsd);
  let authToken: string | null = null;
  if (!preflight.ok) {
    if ("detail" in preflight) {
      console.error(`Refused by Xenarch control plane: ${preflight.detail}`);
    } else {
      console.error(formatDenyMessage(preflight));
    }
    process.exitCode = 1;
    return;
  }
  // preflight is allowed here (the !ok branch returned above); XEN-480
  // removed the no-token bypass, so this is always a real preflight token.
  const noLimit = noSpendingLimitRefusal(preflight, maxPrice !== undefined);
  if (noLimit) {
    console.error(noLimit);
    process.exitCode = 1;
    return;
  }
  authToken = preflight.auth_token;

  console.log(`Paying $${priceUsd} USDC (vanilla x402) for ${url}\n`);

  let result;
  try {
    result = await executePaymentV1Inline(url, accept, amount, signer);
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
    return;
  }

  // Report to the agent control plane so caps stay accurate (both output
  // modes). Vanilla pays have no Xenarch gate_id.
  await reportReceipt(config.api_base, {
    url,
    amount_usd: priceUsd,
    source: "cli",
    status: "paid",
    paid_at: new Date().toISOString(),
    tx_hash: result.tx_hash ?? null,
    facilitator: "x402-inline",
    wallet_address: signerAddress,
    auth_token: authToken,
  });

  if (jsonOutput) {
    console.log(
      JSON.stringify({
        paid: true,
        pay_to: result.pay_to,
        tx_hash: result.tx_hash,
        amount_usd: priceUsd,
        content_type: result.contentType,
        content: result.content,
      }),
    );
    return;
  }

  if (result.tx_hash) {
    console.log(`  ${bold("Tx hash:")} ${result.tx_hash}`);
  }
  console.log(`  ${bold("Paid to:")} ${green(result.pay_to)}`);
  console.log(`\n${green("Payment accepted — content unlocked.")}\n`);
  console.log(formatPaidContent(result.content, result.contentType));
}

/** Parse an optional --max-price. undefined = not set; null = invalid. */
export function parseMaxPrice(raw: unknown): number | undefined | null {
  if (raw === undefined) return undefined;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : null;
}

export function registerPayCommand(program: Command): void {
  program
    .command("pay")
    .description("Pay for gated content via a third-party x402 facilitator")
    .argument("<url>", "URL to pay for")
    .option("--dry-run", "Show what would happen without sending a transaction")
    .option(
      "--max-price <usd>",
      "Your own limit for this payment: refuse if the price is above this USD amount (optional; your dashboard caps always apply)",
    )
    .action(async (url: string, opts, cmd) => {
      const globals = cmd.optsWithGlobals();
      const jsonOutput: boolean = globals.json ?? false;
      const dryRun: boolean = opts.dryRun ?? false;
      // --max-price is the owner's own optional limit; there is no built-in
      // one (XEN-794). Managed caps apply through the preflight either way.
      const maxPrice = parseMaxPrice(opts.maxPrice);
      if (maxPrice === null) {
        console.error("--max-price must be a positive USD amount, e.g. 25.00.");
        process.exitCode = 1;
        return;
      }

      if (!isValidUrl(url)) {
        console.error(
          "Invalid URL. Provide a full URL (e.g. https://example.com/page).",
        );
        process.exitCode = 1;
        return;
      }

      try {
        // §12.7 auto-detect: a Xenarch hosted-checkout URL routes to the
        // wrapped pay-link path (initiate + settle + claim) instead of the
        // pure-x402 gate flow. `pay-link <id>` is the explicit equivalent.
        const wrappedLinkId = hostedCheckoutLinkId(url);
        if (wrappedLinkId) {
          const config = await readConfig();
          const apiBase = globals.apiBase ?? config.api_base;
          const rpcUrl = globals.rpcUrl ?? config.rpc_url;
          if (dryRun) {
            const msg = {
              dry_run: true,
              wrapped: true,
              link_id: wrappedLinkId,
            };
            console.log(
              jsonOutput
                ? JSON.stringify(msg)
                : `${yellow("[DRY RUN]")} Would pay Xenarch pay-link ${wrappedLinkId} (wrapped). No transaction sent.`,
            );
            return;
          }
          const signer = await loadPayerSigner(config, rpcUrl, jsonOutput);
          if (!jsonOutput && config.wallet?.type === "walletconnect") {
            console.log(dim("Connected. Approve the payment on your phone…"));
          }
          const res = await payLinkWrapped(apiBase, wrappedLinkId, signer, {
            maxPriceUsd: maxPrice,
          });
          if (jsonOutput) {
            console.log(JSON.stringify(res));
            return;
          }
          console.log(`${green("Paid Xenarch pay-link.")}

  ${bold("Tx hash:")}     ${res.tx_hash}
  ${bold("Amount:")}      $${res.amount_usd}
  ${bold("Status:")}      ${res.claim.status === "confirmed" ? green(res.claim.status) : yellow(res.claim.status)}`);
          return;
        }

        // Short-circuit if we have a recent on-chain payment for this URL —
        // the publisher's middleware will accept the same gate_id + tx_hash
        // until its verification window closes.
        const cache = await loadCache();
        const cached = getRecentPayment(cache, url);
        if (cached) {
          if (jsonOutput) {
            console.log(
              JSON.stringify({
                cached: true,
                gate_id: cached.gate_id,
                tx_hash: cached.tx_hash,
                facilitator: cached.facilitator,
              }),
            );
            return;
          }
          console.log(`${green("Reusing recent payment")} for ${url}

  ${bold("Gate ID:")}     ${cached.gate_id}
  ${bold("Tx hash:")}     ${cached.tx_hash}
  ${bold("Facilitator:")} ${cached.facilitator}

Replay with:
  curl -H "X-Xenarch-Gate-Id: ${cached.gate_id}" \\
       -H "X-Xenarch-Tx-Hash: ${cached.tx_hash}" \\
       ${url}`);
          return;
        }

        // Load config and signer
        const config = await readConfig();
        const rpcUrl = globals.rpcUrl ?? config.rpc_url;

        const signer = await loadSigner(rpcUrl);
        const signerAddress = await signer.getAddress();

        // Fetch gate
        const result = await fetchGate(url);
        if (!result.gated || !result.gate) {
          // Not a Xenarch gate. If it's a plain x402 402 with payment
          // requirements, pay it via the vanilla X-PAYMENT flow (XEN-359).
          // Otherwise it's genuinely not a payable gate.
          if (result.vanilla) {
            await payVanillaX402(result.vanilla, signer, signerAddress, config, {
              url,
              maxPrice,
              dryRun,
              jsonOutput,
            });
            return;
          }
          console.log("This URL is not gated by Xenarch.");
          return;
        }

        const gate = result.gate;
        const price = parseFloat(gate.price_usd);

        // Check the owner's own --max-price limit, if set
        if (maxPrice !== undefined && price > maxPrice) {
          console.error(
            `Price $${gate.price_usd} exceeds max price $${maxPrice} you set with --max-price.`,
          );
          process.exitCode = 1;
          return;
        }

        // Check gate expiry
        if (new Date(gate.expires) <= new Date()) {
          console.error("Gate has expired. Re-fetch the URL for a new gate.");
          process.exitCode = 1;
          return;
        }

        if (dryRun) {
          if (jsonOutput) {
            console.log(JSON.stringify({ dry_run: true, gate }));
            return;
          }
          const facilitatorList = gate.facilitators
            .map((f) => `${f.name} (${f.url})`)
            .join("\n               ");
          console.log(`${yellow("[DRY RUN]")} Would pay $${gate.price_usd} ${gate.asset} for ${url}

  ${bold("Gate ID:")}     ${gate.gate_id}
  ${bold("Seller:")}      ${gate.seller_wallet}
  ${bold("Network:")}     ${gate.network}
  ${bold("Wallet:")}      ${signerAddress}
  ${bold("Facilitators:")} ${facilitatorList || "(none advertised)"}

No transaction sent.`);
          return;
        }

        // XEN-373 preflight: if XENARCH_API_TOKEN is set, ask the
        // control plane whether this payment is allowed before settling.
        // Bypassed when no token is configured (Phase-1 compat). Runs
        // after the dry-run short-circuit so --dry-run doesn't consume
        // a real preflight auth_token.
        const preflight = await checkPreflight(
          config.api_base,
          url,
          gate.price_usd,
        );
        let authToken: string | null = null;
        if (!preflight.ok) {
          if ("detail" in preflight) {
            console.error(
              `Refused by Xenarch control plane: ${preflight.detail}`,
            );
          } else {
            console.error(formatDenyMessage(preflight));
          }
          process.exitCode = 1;
          return;
        }
        // XEN-480: no more no-token bypass — preflight is allowed here.
        const noLimit = noSpendingLimitRefusal(preflight, maxPrice !== undefined);
        if (noLimit) {
          console.error(noLimit);
          process.exitCode = 1;
          return;
        }
        authToken = preflight.auth_token;

        // Execute payment via third-party facilitator
        console.log(`Paying $${gate.price_usd} ${gate.asset} for ${url}\n`);

        const paymentResult = await executePayment(gate, signer);

        console.log(`  ${bold("Tx hash:")}     ${paymentResult.tx_hash}`);
        console.log(
          `  ${bold("Facilitator:")} ${green(paymentResult.facilitator)}`,
        );

        // Replay the gated URL with the canonical Xenarch headers — this
        // is what gets the user the actual content. The publisher's
        // middleware re-verifies the on-chain tx behind the scenes.
        const replay = await fetchWithReplay(
          url,
          paymentResult.gate_id,
          paymentResult.tx_hash,
        );
        const replayOk = replay.ok;
        // XEN-466: the replay IS the content the user paid for — read it
        // (guarded; an already-settled payment must not fail on a body hiccup).
        const replayContentType = replay.headers.get("content-type");
        let replayBody = "";
        if (replayOk) {
          try {
            replayBody = await replay.text();
          } catch {
            replayBody = "";
          }
        }

        // Cache for future short-circuits and `xenarch history`.
        const paidAt = new Date().toISOString();
        await cacheToken({
          url,
          gate_id: gate.gate_id,
          price_usd: gate.price_usd,
          tx_hash: paymentResult.tx_hash,
          facilitator: paymentResult.facilitator,
          paid_at: paidAt,
        });

        // Report to the agent control plane (XEN-372). Fire-and-forget;
        // no-op without XENARCH_API_TOKEN, queued offline on network
        // failures. Never throws. XEN-373: forward the preflight
        // auth_token so the platform can mark the receipt chain-verified.
        await reportReceipt(config.api_base, {
          url,
          amount_usd: gate.price_usd,
          source: "cli",
          status: replayOk ? "paid" : "pending",
          paid_at: paidAt,
          tx_hash: paymentResult.tx_hash,
          facilitator: paymentResult.facilitator,
          wallet_address: signerAddress,
          auth_token: authToken,
        });

        if (jsonOutput) {
          console.log(
            JSON.stringify({
              tx_hash: paymentResult.tx_hash,
              facilitator: paymentResult.facilitator,
              gate_id: paymentResult.gate_id,
              amount_usd: paymentResult.amount_usd,
              replay_status: replay.status,
              replay_ok: replayOk,
              content_type: replayContentType,
              content: replayBody,
            }),
          );
          return;
        }

        if (replayOk) {
          console.log(
            `  ${bold("Replay:")}      ${green(`HTTP ${replay.status}`)}`,
          );
        } else {
          console.log(
            `  ${bold("Replay:")}      ${yellow(`HTTP ${replay.status} (publisher did not serve content)`)}`,
          );
        }

        if (replayOk && replayBody) {
          console.log(`\n${formatPaidContent(replayBody, replayContentType)}`);
        }

        console.log(`
${dim("Payment cached.")} Replay anytime with:
  curl -H "X-Xenarch-Gate-Id: ${paymentResult.gate_id}" \\
       -H "X-Xenarch-Tx-Hash: ${paymentResult.tx_hash}" \\
       ${url}`);
      } catch (err) {
        console.error(`Payment failed: ${(err as Error).message}`);
        process.exitCode = 1;
      }
    });
}
