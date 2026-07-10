// ─── src/policy/envelope.ts ──────────────────────────────────────────────────
//  The spend-envelope gate for Meta ad write actions (fork divergence).
//
//  Faithful TypeScript port of central-intelligence/lib/ad-policy.js,
//  implementing founder decision 2026-07-09 (AI-OS repo:
//  founder/decisions/2026-07-09-spend-envelope-bounded-ad-spend-autonomy.md):
//    * Greg pre-approves an envelope (monthly cap, per-change cap, cadence).
//    * Inside it, execution is autonomous. At its edges, everything routes
//      to Greg (needs_greg). Spend-REDUCING actions are always allowed.
//    * Envelope unset (NULL values) → only pause / budget_decrease pass.
//
//  Every write MUST produce a meta_ad_actions audit row for every evaluation,
//  allowed or not — gateWrite() below does this; do not bypass it.
//
//  FAIL CLOSED: if CI_SUPABASE_URL / CI_SUPABASE_SERVICE_KEY are missing or
//  the policy store is unreachable, every write evaluation returns 'blocked'.
// ─────────────────────────────────────────────────────────────────────────────

import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { logger } from "../utils/logger.js";
import type { ClassifiedAction } from "./classify.js";

const SPEND_REDUCING = new Set(["pause", "budget_decrease"]);

export type GateVerdict = "allowed" | "blocked" | "needs_greg";

export interface GateResult {
  verdict: GateVerdict;
  reason: string;
}

export interface EnvelopeSettings {
  envelope_monthly_cap: number | null;
  envelope_max_change_pct: number | null;
  envelope_min_hours_between_increases: number | null;
  envelope_approved_at?: string | null;
  currency?: string | null;
}

export interface PolicyContext {
  envelope: EnvelopeSettings | null;
  monthSpend: number;
  lastIncreaseAt: string | null;
}

export interface PolicyRequest {
  actionType: string;
  targetId: string;
  /** Account currency units (for budget changes). */
  currentBudget?: number;
  /** Account currency units (for budget changes). */
  newBudget?: number;
  /** For 'create': must be 'PAUSED' to pass. */
  createStatus?: string;
}

// Valid action_type values per the meta_ad_actions CHECK constraint
// (extended 2026-07-09 with 'delete'/'unclassified' — migration
// 20260709_210000_meta_ad_actions_extend_enum, applied to WGR + AIGE).
const AUDITABLE_ACTION_TYPES = new Set([
  "pause",
  "resume",
  "budget_increase",
  "budget_decrease",
  "rule_install",
  "spend_cap_set",
  "create",
  "delete",
  "unclassified",
]);

// ─── Lazy Supabase client ────────────────────────────────────────────────────

let cachedClient: SupabaseClient | null | undefined;

/**
 * Lazily create the Supabase client from CI_SUPABASE_URL +
 * CI_SUPABASE_SERVICE_KEY. Returns null when the env vars are missing —
 * callers must treat null as "policy store unreachable" and fail closed.
 */
export function getPolicyStore(): SupabaseClient | null {
  if (cachedClient !== undefined) return cachedClient;
  const url = process.env.CI_SUPABASE_URL;
  const key = process.env.CI_SUPABASE_SERVICE_KEY;
  if (!url || !key) {
    cachedClient = null;
    return cachedClient;
  }
  cachedClient = createClient(url, key, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
  return cachedClient;
}

/** Test hook: clear the cached client so env changes take effect. */
export function resetPolicyStoreForTests(): void {
  cachedClient = undefined;
}

// ─── Ported from lib/ad-policy.js (do not deviate) ───────────────────────────

/**
 * Load the envelope + current-month spend + last executed increase.
 * @param supabase supabase-js client for THIS tenant's DB
 * @param targetId the Meta object the action targets (for cadence)
 */
export async function loadContext(
  supabase: SupabaseClient,
  targetId: string,
): Promise<PolicyContext> {
  const monthStart = new Date();
  monthStart.setUTCDate(1);
  const monthStartYMD = monthStart.toISOString().split("T")[0];

  const [settingsRes, spendRes, lastIncRes] = await Promise.all([
    supabase
      .from("meta_ad_settings")
      .select(
        "envelope_monthly_cap, envelope_max_change_pct, envelope_min_hours_between_increases, envelope_approved_at, currency",
      )
      .limit(1)
      .single(),
    supabase
      .from("meta_ad_performance")
      .select("amount_spent")
      .gte("snapshot_date", monthStartYMD),
    supabase
      .from("meta_ad_actions")
      .select("requested_at")
      .eq("action_type", "budget_increase")
      .eq("target_id", targetId)
      .eq("executed", true)
      .order("requested_at", { ascending: false })
      .limit(1),
  ]);

  if (settingsRes.error) {
    throw new Error(
      `ad-policy: meta_ad_settings load failed: ${settingsRes.error.message}`,
    );
  }

  const spendRows = (spendRes.data ?? []) as Array<{ amount_spent: number | null }>;
  const monthSpend = spendRows.reduce((s, r) => s + (r.amount_spent ?? 0), 0);
  const lastIncRows = (lastIncRes.data ?? []) as Array<{ requested_at: string }>;
  return {
    envelope: settingsRes.data as EnvelopeSettings,
    monthSpend,
    lastIncreaseAt: lastIncRows[0]?.requested_at ?? null,
  };
}

export function envelopeIsSet(env: EnvelopeSettings | null | undefined): boolean {
  return Boolean(
    env &&
      env.envelope_monthly_cap != null &&
      env.envelope_max_change_pct != null &&
      env.envelope_min_hours_between_increases != null,
  );
}

/**
 * Evaluate a requested action against the envelope.
 * Pure function — accepts an injected context (no DB access).
 */
export function evaluate(req: PolicyRequest, ctx: PolicyContext): GateResult {
  const { actionType } = req;
  const env = ctx.envelope;
  const set = envelopeIsSet(env);

  // Spend-reducing: always allowed, envelope or not (founder decision).
  if (SPEND_REDUCING.has(actionType)) {
    return { verdict: "allowed", reason: "spend-reducing action — always permitted" };
  }

  // Backstop installs are spend-protective (they only pause/notify) — allowed.
  if (actionType === "rule_install") {
    return { verdict: "allowed", reason: "platform backstop rule — spend-protective" };
  }

  // Account spend cap: mirrors the envelope; only meaningful once set.
  if (actionType === "spend_cap_set") {
    return set
      ? { verdict: "allowed", reason: "spend cap mirrors approved envelope" }
      : { verdict: "blocked", reason: "envelope unset — no approved value to mirror" };
  }

  // Creating objects: PAUSED-only creations pass (nothing can spend);
  // anything created active is a new spend commitment → Greg.
  if (actionType === "create") {
    return req.createStatus === "PAUSED"
      ? { verdict: "allowed", reason: "created PAUSED — cannot spend until enabled" }
      : { verdict: "needs_greg", reason: "creating an ACTIVE object commits new spend — Phase 3" };
  }

  // Everything below re-enables or increases spend → envelope must exist.
  if (!set || !env) {
    return {
      verdict: "blocked",
      reason:
        "envelope unset — spend-enabling actions blocked until Greg approves envelope values",
    };
  }

  if (ctx.monthSpend >= (env.envelope_monthly_cap as number)) {
    return {
      verdict: "needs_greg",
      reason: `month spend ${ctx.monthSpend.toFixed(2)} ≥ monthly cap ${env.envelope_monthly_cap} — envelope exhausted`,
    };
  }

  if (actionType === "resume") {
    return { verdict: "allowed", reason: "resume within envelope (monthly cap has headroom)" };
  }

  if (actionType === "budget_increase") {
    const { currentBudget, newBudget } = req;
    if (currentBudget == null || newBudget == null) {
      return { verdict: "blocked", reason: "budget_increase requires currentBudget and newBudget" };
    }
    const pct = ((newBudget - currentBudget) / currentBudget) * 100;
    if (pct > (env.envelope_max_change_pct as number)) {
      return {
        verdict: "needs_greg",
        reason: `+${pct.toFixed(1)}% exceeds per-change cap of ${env.envelope_max_change_pct}%`,
      };
    }
    if (ctx.lastIncreaseAt) {
      const hoursSince = (Date.now() - new Date(ctx.lastIncreaseAt).getTime()) / 36e5;
      if (hoursSince < (env.envelope_min_hours_between_increases as number)) {
        return {
          verdict: "blocked",
          reason: `cadence rule: last increase ${hoursSince.toFixed(1)}h ago < required ${env.envelope_min_hours_between_increases}h`,
        };
      }
    }
    return {
      verdict: "allowed",
      reason: `+${pct.toFixed(1)}% within per-change cap, cadence ok, monthly headroom ok`,
    };
  }

  return {
    verdict: "needs_greg",
    reason: `unrecognized action type '${actionType}' — routing to Greg`,
  };
}

// ─── Audit trail ─────────────────────────────────────────────────────────────

/**
 * Insert a meta_ad_actions audit row (actor 'mcp-session') for an evaluated
 * write. Returns the action_id, or null if the row could not be written
 * (logged explicitly — never silent). All action types, including forced
 * classifications (delete/unclassified), are table-auditable since the
 * 2026-07-09 enum extension; the AUDITABLE_ACTION_TYPES check remains as a
 * guard against future types outrunning the DB constraint.
 */
export async function writeAudit(
  supabase: SupabaseClient,
  action: ClassifiedAction,
  result: GateResult,
): Promise<number | null> {
  if (!AUDITABLE_ACTION_TYPES.has(action.actionType)) {
    logger.warn(
      {
        event: "policy_audit_skipped",
        action_type: action.actionType,
        target_id: action.targetId,
        verdict: result.verdict,
        reason: result.reason,
      },
      "meta_ad_actions row skipped: action_type outside audit enum (write refused)",
    );
    return null;
  }

  const row = {
    actor: "mcp-session",
    action_type: action.actionType,
    target_level: action.targetLevel,
    target_id: action.targetId,
    target_name: action.targetName ?? null,
    before_value: action.beforeValue ?? null,
    after_value: action.afterValue ?? null,
    gate_verdict: result.verdict,
    gate_reason: result.reason,
    executed: false,
  };

  const { data, error } = await supabase
    .from("meta_ad_actions")
    .insert(row)
    .select("action_id")
    .single();

  if (error) {
    logger.error(
      { event: "policy_audit_failed", error: error.message, row },
      "meta_ad_actions audit insert failed",
    );
    return null;
  }
  return (data as { action_id: number }).action_id;
}

/**
 * Mark an audited action as executed (or record the API error against it).
 */
export async function markExecuted(
  actionId: number,
  response: unknown,
  executed = true,
): Promise<void> {
  const supabase = getPolicyStore();
  if (!supabase) return;
  const { error } = await supabase
    .from("meta_ad_actions")
    .update({
      executed,
      meta_api_response: toJsonSafe(response),
    })
    .eq("action_id", actionId);
  if (error) {
    logger.error(
      { event: "policy_audit_failed", error: error.message, actionId },
      "meta_ad_actions markExecuted failed",
    );
  }
}

function toJsonSafe(value: unknown): unknown {
  try {
    return JSON.parse(JSON.stringify(value ?? null));
  } catch {
    return { unserializable: String(value) };
  }
}

// ─── Orchestrator used by the client hook ────────────────────────────────────

export interface GateOutcome extends GateResult {
  actionId: number | null;
}

/**
 * Full gate for one classified write: resolve verdict (forced verdicts skip
 * envelope evaluation), write the audit row, and return the outcome.
 *
 * FAIL CLOSED: missing CI_SUPABASE_* env or any policy-store error → blocked.
 * Forced verdicts (DELETE / unclassified) never touch the store and stand on
 * their own.
 */
export async function gateWrite(action: ClassifiedAction): Promise<GateOutcome> {
  // Forced verdicts (never 'allowed') don't need envelope context.
  if (action.forced) {
    const result: GateResult = action.forced;
    const supabase = getPolicyStore();
    const actionId = supabase ? await safeAudit(supabase, action, result) : null;
    if (!supabase) {
      logger.warn(
        { event: "policy_audit_skipped", target_id: action.targetId },
        "CI_SUPABASE_* unset — forced verdict not audited to meta_ad_actions",
      );
    }
    return { ...result, actionId };
  }

  const supabase = getPolicyStore();
  if (!supabase) {
    return {
      verdict: "blocked",
      reason: "policy store unreachable — failing closed",
      actionId: null,
    };
  }

  let result: GateResult;
  try {
    const ctx = await loadContext(supabase, action.targetId);
    result = evaluate(
      {
        actionType: action.actionType,
        targetId: action.targetId,
        currentBudget: action.currentBudget,
        newBudget: action.newBudget,
        createStatus: action.createStatus,
      },
      ctx,
    );
  } catch (error) {
    result = {
      verdict: "blocked",
      reason: `policy store unreachable — failing closed (${error instanceof Error ? error.message : String(error)})`,
    };
  }

  const actionId = await safeAudit(supabase, action, result);

  // No unaudited writes: an allowed verdict without an audit row fails closed.
  if (result.verdict === "allowed" && actionId === null) {
    return {
      verdict: "blocked",
      reason: "audit trail unavailable — failing closed (meta_ad_actions insert failed)",
      actionId: null,
    };
  }

  return { ...result, actionId };
}

async function safeAudit(
  supabase: SupabaseClient,
  action: ClassifiedAction,
  result: GateResult,
): Promise<number | null> {
  try {
    return await writeAudit(supabase, action, result);
  } catch (error) {
    logger.error(
      { event: "policy_audit_failed", error: String(error) },
      "meta_ad_actions audit write threw",
    );
    return null;
  }
}
