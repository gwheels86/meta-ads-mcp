// ─── src/policy/classify.ts ──────────────────────────────────────────────────
//  Classify a Meta Graph API write (method, path, body) into a spend-envelope
//  policy action for src/policy/envelope.ts.
//
//  Safety posture: ANY write this module cannot positively classify is forced
//  to 'needs_greg'. Never allow an unclassified write.
// ─────────────────────────────────────────────────────────────────────────────

import type { GateVerdict } from "./envelope.js";

export type PolicyActionType =
  | "pause"
  | "resume"
  | "budget_increase"
  | "budget_decrease"
  | "rule_install"
  | "spend_cap_set"
  | "create"
  | "delete"
  | "unclassified";

export type TargetLevel = "ad" | "adset" | "campaign" | "account";

export interface ClassifiedAction {
  actionType: PolicyActionType;
  targetLevel: TargetLevel;
  targetId: string;
  targetName?: string;
  /** Account currency units (Graph API cents ÷ 100). */
  currentBudget?: number;
  /** Account currency units (Graph API cents ÷ 100). */
  newBudget?: number;
  createStatus?: string;
  beforeValue?: Record<string, unknown>;
  afterValue?: Record<string, unknown>;
  /**
   * When set, the verdict is decided here (never 'allowed') and envelope
   * evaluation is skipped: DELETEs and unclassified writes.
   */
  forced?: { verdict: Exclude<GateVerdict, "allowed">; reason: string };
}

/** GET-through-the-existing-client used to read an object's current budget. */
export type ObjectFetcher = (
  path: string,
  params?: Record<string, string | number | boolean | undefined>,
) => Promise<Record<string, unknown>>;

const CREATE_COLLECTIONS: Record<string, TargetLevel> = {
  campaigns: "campaign",
  adsets: "adset",
  ads: "ad",
};

// Inert asset uploads: nothing spendable is created, treat as PAUSED create.
const INERT_ASSET_COLLECTIONS = new Set(["adcreatives", "adimages", "advideos"]);

/**
 * Classify one write request into a policy action.
 *
 * @param method HTTP method (POST / DELETE — GETs never reach this).
 * @param path Graph API path (e.g. "/123456", "/act_123/campaigns").
 * @param body Parsed request body / form params (values may be strings).
 * @param fetchObject Client GET used to read current daily_budget for budget
 *   changes. Injectable so tests never touch the network.
 * @param levelHint Optional campaign|adset|ad hint from tool context for
 *   object-id paths (defaults to 'campaign').
 */
export async function classify(
  method: string,
  path: string,
  body: Record<string, unknown> | undefined,
  fetchObject?: ObjectFetcher,
  levelHint?: TargetLevel,
): Promise<ClassifiedAction> {
  const segments = normalize(path);
  const first = segments[0] ?? "";
  const last = segments[segments.length - 1] ?? "";
  const isAccountPath = /^act_\d+$/i.test(first);
  const targetId = first || path;

  const base: Pick<ClassifiedAction, "targetId" | "targetLevel"> = {
    targetId,
    targetLevel: inferLevel(segments, isAccountPath, levelHint),
  };

  if (method === "DELETE") {
    return {
      ...base,
      actionType: "delete",
      beforeValue: { method, path },
      forced: { verdict: "needs_greg", reason: "DELETE is irreversible — Phase 3, always Greg" },
    };
  }

  if (method !== "POST") {
    return unclassified(base, method, path);
  }

  // Account spend cap: POST { spend_cap } on /act_<id>.
  if (body && body.spend_cap !== undefined && isAccountPath) {
    return {
      ...base,
      targetLevel: "account",
      actionType: "spend_cap_set",
      afterValue: { spend_cap: body.spend_cap },
    };
  }

  // Platform backstop rules: POST /<act_id>/adrules_library.
  if (segments.length >= 2 && last === "adrules_library") {
    return {
      ...base,
      targetLevel: "account",
      actionType: "rule_install",
      afterValue: pickAudit(body),
    };
  }

  // Creations: POST /act_<id>/{campaigns|adsets|ads}.
  if (segments.length >= 2 && isAccountPath && CREATE_COLLECTIONS[last]) {
    const createStatus = typeof body?.status === "string" ? body.status : undefined;
    return {
      ...base,
      targetLevel: CREATE_COLLECTIONS[last],
      actionType: "create",
      createStatus, // absent → evaluate() routes needs_greg
      afterValue: pickAudit(body),
    };
  }

  // Inert asset uploads: POST /act_<id>/{adcreatives|adimages|advideos}.
  if (segments.length >= 2 && isAccountPath && INERT_ASSET_COLLECTIONS.has(last)) {
    return {
      ...base,
      targetLevel: "ad",
      actionType: "create",
      createStatus: "PAUSED", // inert assets cannot spend
      afterValue: pickAudit(body),
    };
  }

  // Object updates: POST /<object_id> with a body.
  if (segments.length === 1 && /^\d+$/.test(first) && body) {
    const statusAction =
      body.status === "PAUSED" ? "pause" : body.status === "ACTIVE" ? "resume" : null;

    if (body.daily_budget !== undefined) {
      const newBudgetCents = toNumber(body.daily_budget);
      if (newBudgetCents === null) return unclassified(base, method, path);
      if (!fetchObject) {
        return {
          ...base,
          actionType: "unclassified",
          forced: {
            verdict: "needs_greg",
            reason: "budget change without current-budget lookup — safe default",
          },
        };
      }
      let currentBudgetCents: number | null;
      try {
        const obj = await fetchObject(`/${first}`, { fields: "daily_budget,name" });
        currentBudgetCents = toNumber(obj.daily_budget);
        const budgetAction = buildBudgetAction(
          base,
          currentBudgetCents,
          newBudgetCents,
          typeof obj.name === "string" ? obj.name : undefined,
        );
        // A body carrying status ACTIVE alongside a budget DECREASE still
        // re-enables spend — classify by the more restrictive action.
        if (budgetAction.actionType === "budget_decrease" && statusAction === "resume") {
          return { ...budgetAction, actionType: "resume" };
        }
        return budgetAction;
      } catch (error) {
        return {
          ...base,
          actionType: "unclassified",
          forced: {
            verdict: "needs_greg",
            reason: `could not read current daily_budget (${error instanceof Error ? error.message : String(error)}) — safe default`,
          },
        };
      }
    }

    if (statusAction) {
      return {
        ...base,
        actionType: statusAction,
        afterValue: { status: body.status },
      };
    }

    // Neutral object updates (e.g. rename) don't change spend posture, but we
    // cannot prove that generically — safe default.
    return unclassified(base, method, path);
  }

  return unclassified(base, method, path);
}

// ─── Helpers ─────────────────────────────────────────────────────────────────

function unclassified(
  base: Pick<ClassifiedAction, "targetId" | "targetLevel">,
  method: string,
  path: string,
): ClassifiedAction {
  return {
    ...base,
    actionType: "unclassified",
    beforeValue: { method, path },
    forced: { verdict: "needs_greg", reason: "unclassified write — safe default" },
  };
}

function buildBudgetAction(
  base: Pick<ClassifiedAction, "targetId" | "targetLevel">,
  currentBudgetCents: number | null,
  newBudgetCents: number,
  targetName?: string,
): ClassifiedAction {
  if (currentBudgetCents === null || currentBudgetCents <= 0) {
    // No readable current budget (e.g. lifetime-budget object) — can't bound
    // the change, so route to Greg.
    return {
      ...base,
      actionType: "unclassified",
      targetName,
      forced: {
        verdict: "needs_greg",
        reason: "object has no readable daily_budget to compare against — safe default",
      },
    };
  }
  // Graph API budgets are in cents; the envelope works in account currency units.
  const currentBudget = currentBudgetCents / 100;
  const newBudget = newBudgetCents / 100;
  return {
    ...base,
    actionType: newBudget > currentBudget ? "budget_increase" : "budget_decrease",
    targetName,
    currentBudget,
    newBudget,
    beforeValue: { daily_budget: currentBudgetCents },
    afterValue: { daily_budget: newBudgetCents },
  };
}

function inferLevel(
  segments: string[],
  isAccountPath: boolean,
  hint?: TargetLevel,
): TargetLevel {
  if (isAccountPath && segments.length === 1) return "account";
  if (hint) return hint;
  return "campaign";
}

function normalize(path: string): string[] {
  const clean = (path.split("?")[0] ?? "").replace(/^\/+|\/+$/g, "");
  return clean === "" ? [] : clean.split("/");
}

function toNumber(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim() !== "") {
    const n = Number(value);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

function pickAudit(body: Record<string, unknown> | undefined): Record<string, unknown> | undefined {
  if (!body) return undefined;
  const out: Record<string, unknown> = {};
  for (const key of ["name", "status", "objective", "daily_budget", "lifetime_budget", "spend_cap", "evaluation_spec", "execution_spec"]) {
    if (body[key] !== undefined) out[key] = body[key];
  }
  return Object.keys(out).length > 0 ? out : undefined;
}
