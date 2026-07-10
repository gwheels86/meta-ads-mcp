#!/usr/bin/env node
// Policy-gate unit checks against the COMPILED output (run `npm run build` first).
// evaluate() takes injected contexts — no database or network is touched.

import assert from "node:assert/strict";
import { classify } from "../dist/policy/classify.js";
import { evaluate } from "../dist/policy/envelope.js";

const results = [];
async function check(name, fn) {
  try {
    await fn();
    results.push({ name, ok: true });
  } catch (error) {
    results.push({ name, ok: false, error: error.message });
  }
}

// ─── Injected contexts ───────────────────────────────────────────────────────

const ENVELOPE_UNSET_CTX = {
  envelope: {
    envelope_monthly_cap: null,
    envelope_max_change_pct: null,
    envelope_min_hours_between_increases: null,
  },
  monthSpend: 0,
  lastIncreaseAt: null,
};

const ENVELOPE_SET_CTX = {
  envelope: {
    envelope_monthly_cap: 1_000_000, // cap high — plenty of headroom
    envelope_max_change_pct: 20,
    envelope_min_hours_between_increases: 48,
  },
  monthSpend: 1_234.56,
  lastIncreaseAt: null, // no prior increase → cadence rule not in play
};

// ─── Assertions ──────────────────────────────────────────────────────────────

await check("pause → allowed (even with envelope unset)", () => {
  const r = evaluate({ actionType: "pause", targetId: "123" }, ENVELOPE_UNSET_CTX);
  assert.equal(r.verdict, "allowed");
});

await check("unclassified write → needs_greg (forced, safe default)", async () => {
  const action = await classify("POST", "/60123/leadgen_forms", { name: "Form" });
  assert.equal(action.actionType, "unclassified");
  assert.ok(action.forced, "unclassified write must carry a forced verdict");
  assert.equal(action.forced.verdict, "needs_greg");
  assert.equal(action.forced.reason, "unclassified write — safe default");
});

await check("create non-PAUSED → needs_greg", () => {
  const r = evaluate(
    { actionType: "create", targetId: "act_1", createStatus: "ACTIVE" },
    ENVELOPE_SET_CTX,
  );
  assert.equal(r.verdict, "needs_greg");
});

await check("create PAUSED → allowed", () => {
  const r = evaluate(
    { actionType: "create", targetId: "act_1", createStatus: "PAUSED" },
    ENVELOPE_SET_CTX,
  );
  assert.equal(r.verdict, "allowed");
});

await check("budget_increase with envelope unset → blocked", () => {
  const r = evaluate(
    { actionType: "budget_increase", targetId: "123", currentBudget: 100, newBudget: 115 },
    ENVELOPE_UNSET_CTX,
  );
  assert.equal(r.verdict, "blocked");
});

await check("budget_increase +15% within {max 20%, cadence 48h, no prior} → allowed", () => {
  const r = evaluate(
    { actionType: "budget_increase", targetId: "123", currentBudget: 100, newBudget: 115 },
    ENVELOPE_SET_CTX,
  );
  assert.equal(r.verdict, "allowed");
});

await check("budget_increase +25% exceeds per-change cap 20% → needs_greg", () => {
  const r = evaluate(
    { actionType: "budget_increase", targetId: "123", currentBudget: 100, newBudget: 125 },
    ENVELOPE_SET_CTX,
  );
  assert.equal(r.verdict, "needs_greg");
});


// ─── Extra classification coverage ───────────────────────────────────────────

{
  const pause = await classify("POST", "/120210123", { status: "PAUSED" });
  await check("classify POST {status:PAUSED} on object path → pause", () => {
    assert.equal(pause.actionType, "pause");
    assert.equal(pause.targetId, "120210123");
  });

  const del = await classify("DELETE", "/120210123", undefined);
  await check("classify DELETE → forced needs_greg", () => {
    assert.equal(del.forced?.verdict, "needs_greg");
  });

  const cap = await classify("POST", "/act_999", { spend_cap: "500000" });
  await check("classify spend_cap on act_* → spend_cap_set / account", () => {
    assert.equal(cap.actionType, "spend_cap_set");
    assert.equal(cap.targetLevel, "account");
  });

  const rule = await classify("POST", "/act_999/adrules_library", { name: "backstop" });
  await check("classify POST …/adrules_library → rule_install", () => {
    assert.equal(rule.actionType, "rule_install");
  });

  const creative = await classify("POST", "/act_999/adcreatives", { name: "asset" });
  await check("classify inert asset create (adcreatives) → create PAUSED", () => {
    assert.equal(creative.actionType, "create");
    assert.equal(creative.createStatus, "PAUSED");
  });

  const inc = await classify(
    "POST",
    "/120210123",
    { daily_budget: "11500" },
    async () => ({ daily_budget: "10000", name: "Campaign X" }),
  );
  await check("classify daily_budget 10000→11500 cents → budget_increase 100→115 units", () => {
    assert.equal(inc.actionType, "budget_increase");
    assert.equal(inc.currentBudget, 100);
    assert.equal(inc.newBudget, 115);
  });
}

// ─── Report ──────────────────────────────────────────────────────────────────

let failed = 0;
for (const r of results) {
  if (r.ok) {
    console.log(`PASS  ${r.name}`);
  } else {
    failed++;
    console.log(`FAIL  ${r.name}\n      ${r.error}`);
  }
}
console.log(`\n${results.length - failed}/${results.length} checks passed`);
process.exit(failed === 0 ? 0 : 1);
