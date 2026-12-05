// Agent control plane preflight check (XEN-373 — Phase 3 of XEN-370).
//
// Unlike receipts (best-effort, fire-and-forget), preflight BLOCKS the
// pay flow. If the operator has configured this CLI install with
// XENARCH_API_TOKEN, every `xenarch pay` calls
// `POST /v1/agent/preflight` first. The platform decides:
//
//   - ok: true  → tool gets auth_token, settlement proceeds, the same
//                 token is forwarded on the receipt POST so the platform
//                 can prove this receipt belongs to a pre-approved pay.
//   - ok: false → tool refuses with the platform's reason (e.g.
//                 "denied by scope rule *.scammer.com").
//
// Fail-closed: control plane unreachable + token configured → refuse.
// XEN-480: no token configured → ALSO refuse (an unlinked agent has no
// caps/scope, so the official client must not pay uncapped).

const ENV_TOKEN = "XENARCH_API_TOKEN";
const PREFLIGHT_TIMEOUT_MS = 5000;

export interface PreflightMatchedRule {
  id?: string | null;
  pattern: string;
  mode: "allow" | "deny";
  label?: string | null;
}

export interface PreflightAllow {
  ok: true;
  auth_token: string;
  expires_in: number;
  // The owner's managed caps; all null when none are set in the dashboard.
  cap_per_tx?: string | null;
  cap_daily?: string | null;
  cap_monthly?: string | null;
}

/**
 * XEN-794: an allowed preflight with no dashboard caps and no --max-price
 * means nothing bounds this payment. Refuse instead of paying unlimited.
 * Nothing was charged against caps (there are none), so no refund receipt
 * is needed.
 */
export function noSpendingLimitRefusal(
  preflight: PreflightAllow,
  hasOwnLimit: boolean,
): string | null {
  if (hasOwnLimit) return null;
  if (preflight.cap_per_tx || preflight.cap_daily || preflight.cap_monthly) return null;
  return (
    "No spending limit is set for this agent, so it will not pay. Pass --max-price <usd>, " +
    "or set your agent's caps at https://dash.xenarch.dev/agent/caps."
  );
}

export interface PreflightDeny {
  ok: false;
  reason: string;
  matched_rule?: PreflightMatchedRule | null;
  // XEN-374 cap context — present on cap denies (per_tx / daily / monthly).
  remaining_today?: string | null;
  remaining_month?: string | null;
  resets_today_at?: string | null;
  resets_month_at?: string | null;
  cap_per_tx?: string | null;
  cap_daily?: string | null;
  cap_monthly?: string | null;
}

export interface PreflightUnreachable {
  ok: false;
  // "not_connected" (XEN-480: no XENARCH_API_TOKEN → fail-closed, the agent
  // isn't linked so it has no caps/scope) or "control_plane_unreachable"
  // (token set but the platform didn't answer — also fail-closed).
  reason: "control_plane_unreachable" | "not_connected";
  detail: string;
}

export type PreflightResult =
  | PreflightAllow
  | PreflightDeny
  | PreflightUnreachable;

/**
 * Format a deny reason into a human-readable refusal message + a hint
 * pointing the operator at the dashboard surface where they can change
 * the relevant rule or kill state.
 */
export function formatDenyMessage(result: PreflightDeny): string {
  if (result.reason === "paused") {
    return [
      "Refused by Xenarch control plane: agent is paused.",
      "Toggle the kill switch off at https://dash.xenarch.dev/agent/scope",
    ].join("\n");
  }
  if (result.reason === "scope" && result.matched_rule) {
    const pattern = result.matched_rule.pattern;
    const label = result.matched_rule.label
      ? ` (“${result.matched_rule.label}”)`
      : "";
    return [
      `Refused by Xenarch control plane: scope rule '${pattern}'${label} matched this URL.`,
      "Edit rules at https://dash.xenarch.dev/agent/scope",
    ].join("\n");
  }
  if (result.reason === "per_tx_cap") {
    const cap = result.cap_per_tx ?? "?";
    return [
      `Refused by Xenarch control plane: per-transaction cap exceeded (max $${cap}).`,
      "Raise the cap at https://dash.xenarch.dev/agent/caps",
    ].join("\n");
  }
  if (result.reason === "daily_cap") {
    const cap = result.cap_daily ?? "?";
    const spent = result.cap_daily && result.remaining_today
      ? subtractMoney(result.cap_daily, result.remaining_today)
      : null;
    const resetsIn = humanResetIn(result.resets_today_at);
    const spentTxt = spent !== null ? `$${spent} spent of $${cap}` : `cap $${cap}`;
    const resetTxt = resetsIn ? ` Resets in ${resetsIn}.` : "";
    return [
      `Refused by Xenarch control plane: daily cap exceeded (${spentTxt}).${resetTxt}`,
      "Edit cap at https://dash.xenarch.dev/agent/caps",
    ].join("\n");
  }
  if (result.reason === "monthly_cap") {
    const cap = result.cap_monthly ?? "?";
    const spent = result.cap_monthly && result.remaining_month
      ? subtractMoney(result.cap_monthly, result.remaining_month)
      : null;
    const resetsIn = humanResetIn(result.resets_month_at);
    const spentTxt = spent !== null ? `$${spent} spent of $${cap}` : `cap $${cap}`;
    const resetTxt = resetsIn ? ` Resets in ${resetsIn}.` : "";
    return [
      `Refused by Xenarch control plane: monthly cap exceeded (${spentTxt}).${resetTxt}`,
      "Edit cap at https://dash.xenarch.dev/agent/caps",
    ].join("\n");
  }
  return `Refused by Xenarch control plane: ${result.reason}`;
}

/**
 * Render the time until ``isoTimestamp`` as ``Xh Ym`` (e.g. "3h 12m").
 * Returns null when the timestamp is missing or already past.
 */
function humanResetIn(isoTimestamp: string | null | undefined): string | null {
  if (!isoTimestamp) return null;
  // Defensive: ECMAScript Date.parse on a tz-naive ISO string is
  // implementation-defined (Node treats it as local time). FastAPI
  // should always serialise tz-aware datetimes, but if anything ever
  // sends a naive timestamp, assume UTC rather than the user's local
  // offset.
  const stamp = /[Zz]|[+\-]\d{2}:?\d{2}$/.test(isoTimestamp)
    ? isoTimestamp
    : isoTimestamp + "Z";
  const target = Date.parse(stamp);
  if (!Number.isFinite(target)) return null;
  const ms = target - Date.now();
  if (ms <= 0) return null;
  const totalMinutes = Math.floor(ms / 60_000);
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  if (hours === 0) return `${minutes}m`;
  return `${hours}h ${minutes}m`;
}

/**
 * Subtract two money strings (4dp Decimal-as-string from the platform).
 * Returns a 2dp formatted string or null on parse failure. Keeps the
 * dependency surface zero (no big.js) since the values are already
 * bounded by the platform's NUMERIC(10,4).
 */
function subtractMoney(a: string, b: string): string | null {
  const an = Number.parseFloat(a);
  const bn = Number.parseFloat(b);
  if (!Number.isFinite(an) || !Number.isFinite(bn)) return null;
  const diff = an - bn;
  if (diff < 0) return "0.00";
  return diff.toFixed(2);
}

/**
 * Sync preflight call. Returns:
 *
 *  - {ok: true, auth_token, expires_in}  → proceed with payment.
 *  - {ok: false, reason: "not_connected", detail}  → refuse (XEN-480:
 *    no XENARCH_API_TOKEN, so the agent is unlinked and uncapped).
 *  - {ok: false, reason}  → refuse the payment with that reason.
 *  - {ok: false, reason: "control_plane_unreachable", detail}  → refuse
 *    (fail-closed — the operator configured a token, expects enforcement).
 *
 * Never throws. The pay command decides how to surface the result.
 */
export async function checkPreflight(
  apiBase: string,
  url: string,
  amountUsd: string,
): Promise<PreflightResult> {
  const token = process.env[ENV_TOKEN];
  if (!token) {
    // XEN-480: fail-closed. An unlinked agent has no caps/scope, so the
    // official client refuses to pay rather than settling uncapped.
    return {
      ok: false,
      reason: "not_connected",
      detail:
        "Not connected to the Xenarch control plane — set XENARCH_API_TOKEN (run `xenarch agent login`) so payments are capped.",
    };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), PREFLIGHT_TIMEOUT_MS);
  try {
    const res = await fetch(`${apiBase}/v1/agent/preflight`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Api-Token": token,
        "User-Agent": "xenarch-cli/0.3.0",
      },
      body: JSON.stringify({ url, amount_usd: amountUsd }),
      signal: controller.signal,
    });
    if (res.status === 401) {
      return {
        ok: false,
        reason: "control_plane_unreachable",
        detail: "Token rejected (revoked or invalid). Re-issue at https://dash.xenarch.dev/agent/settings",
      };
    }
    if (!res.ok) {
      return {
        ok: false,
        reason: "control_plane_unreachable",
        detail: `Platform returned HTTP ${res.status}`,
      };
    }
    const body = (await res.json()) as PreflightResult;
    return body;
  } catch (err) {
    // Surface only the error kind, not the message — the message can
    // carry the request URL/body in some fetch implementations.
    const kind = (err as Error).name || "NetworkError";
    return {
      ok: false,
      reason: "control_plane_unreachable",
      detail: `${kind} reaching control plane`,
    };
  } finally {
    clearTimeout(timer);
  }
}
