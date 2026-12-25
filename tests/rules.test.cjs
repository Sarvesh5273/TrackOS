// Fast regression tests for the product rules. No database: the automation and
// pagination tests use small stand-ins. The same rules are exercised against a
// real database in tests/integration.

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const ts = require("typescript");

const cache = new Map();
/** Transpiles a repository module, following its "@/..." imports. */
function load(file, stubs = {}) {
  const key = file + Object.keys(stubs).join();
  if (cache.has(key)) return cache.get(key);
  const source = fs.readFileSync(path.join(__dirname, "..", file), "utf8");
  const output = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const module = { exports: {} };
  const req = (id) => stubs[id] || (id.startsWith("@/") ? load(id.slice(2) + ".ts", stubs) : require(id));
  new Function("require", "module", "exports", output)(req, module, module.exports);
  cache.set(key, module.exports);
  return module.exports;
}

const { calculateContributionScores } = load("lib/scoring/engine.ts");
const { fetchAll } = load("lib/supabase/paginate.ts");
const audited = [];
const { applyTaskAutomation } = load("lib/integrations/taskAutomation.ts", {
  "@/lib/api/auth": { audit: async (_a, entry) => audited.push(entry), isMissingSchema: () => false },
});

const item = (id, over) => ({
  id, source: "task", category: "development", actorId: null, impactFactor: 2,
  verificationState: "manual_submitted", timestamp: new Date("2026-09-01"), metadata: {}, ...over,
});
const score = (evidenceItems, members) =>
  calculateContributionScores({
    workspaceId: "p", evidenceItems, categoryWeights: { development: 0.3, design: 0.2 }, policyVersion: 1,
    members: members.map((userId) => ({ userId })),
  });
const shares = (out) => Object.fromEntries(out.memberResults.map((m) => [m.userId, m.contributionShare]));

test("teammate-confirmed tasks weigh the same as GitHub-linked ones", () => {
  const out = score(
    [
      item("a", { shares: [{ userId: "ann", share: 1 }], verificationState: "collaborator_confirmed" }),
      item("b", { shares: [{ userId: "bo", share: 1 }], verificationState: "provider_verified" }),
    ],
    ["ann", "bo"]
  );
  assert.deepEqual(shares(out), { ann: 50, bo: 50 });
});

test("a non-member's share is reported as uncredited, not redistributed", () => {
  // values: ann .84, gone 1.96, cy 2.8
  const out = score(
    [
      item("a", { shares: [{ userId: "ann", share: 0.3 }, { userId: "gone", share: 0.7 }] }),
      item("b", { shares: [{ userId: "cy", share: 1 }] }),
    ],
    ["ann", "cy"]
  );
  assert.deepEqual(shares(out), { ann: 23.08, cy: 76.92 });
  assert.equal(out.nonMemberShare, 35);
});

/** In-memory stand-in for the three queries applyTaskAutomation makes. */
function fakeAdmin({ tasks, events }) {
  return {
    from(table) {
      let patch = null;
      const filters = [];
      const rows = table === "tasks" ? tasks : events;
      const q = {
        select: () => q,
        order: () => q,
        range: () => q,
        update: (p) => ((patch = p), q),
        eq: (c, v) => (filters.push((r) => r[c] === v), q),
        in: (c, v) => (filters.push((r) => v.includes(r[c])), q),
        then(resolve) {
          const data = rows.filter((r) => filters.every((f) => f(r)));
          if (patch) data.forEach((r) => Object.assign(r, patch));
          resolve({ data, error: null, count: data.length });
        },
      };
      return q;
    },
  };
}

const workspace = { id: "p", task_key: "APP", status: "active" };
const reopened = () => ({
  tasks: [{ id: "t1", workspace_id: "p", number: 1, status: "in_progress", started_at: null, updated_at: "u" }],
  events: [{ id: "e1", workspace_id: "p", object_type: "task", action: "task.status_changed", object_id: "t1", created_at: "2026-12-10T00:00:00Z" }],
});
const mergedPr = (mergedAt) => ({
  source: "github_pr", summary: "closes APP-1", metadata: { merged: true, mergedAt }, actorId: "ann", timestamp: "2026-12-01T00:00:00Z",
});

test("a merge from before the task was reopened is ignored", async () => {
  const db = reopened();
  const result = await applyTaskAutomation(fakeAdmin(db), workspace, [mergedPr("2026-12-09T00:00:00Z")], null);
  assert.deepEqual(result, { started: 0, completed: 0 });
  assert.equal(db.tasks[0].status, "in_progress");
});

test("a merge after the task was reopened closes it, even alongside the old one", async () => {
  const db = reopened();
  await applyTaskAutomation(
    fakeAdmin(db), workspace,
    [mergedPr("2026-12-09T00:00:00Z"), mergedPr("2026-12-11T00:00:00Z")], null
  );
  assert.equal(db.tasks[0].status, "done");
  assert.equal(db.tasks[0].completed_at, "2026-12-11T00:00:00Z");
});

const source = (total, cap) => {
  const rows = Array.from({ length: total }, (_, id) => ({ id }));
  return (from, to) => Promise.resolve({ data: rows.slice(from, Math.min(to + 1, from + cap)), error: null, count: total });
};

test("fetchAll reads everything even when the server cap is below the page size", async () => {
  for (const cap of [1000, 400, 1]) {
    const total = cap === 1 ? 5 : 2500;
    assert.equal((await fetchAll(source(total, cap))).data.length, total);
  }
});

test("fetchAll honours a maximum and returns query errors", async () => {
  assert.equal((await fetchAll(source(3000, 1000), 2000)).data.length, 2000);
  const failed = await fetchAll(() => Promise.resolve({ data: null, error: { message: "boom" } }));
  assert.deepEqual(failed, { data: [], error: { message: "boom" } });
});

const { z } = require("zod");
const { boundedArray, boundedRecord } = load("lib/api/limits.ts");

test("oversized collections produce one issue, not one per item", () => {
  const item = z.object({ id: z.string().uuid() });
  const items = Array.from({ length: 50000 }, () => ({}));
  const array = boundedArray(item, 10, "Up to 10").safeParse(items);
  assert.deepEqual(array.error.issues.map((i) => i.message), ["Up to 10"]);
  const keys = Object.fromEntries(items.map((_, i) => [`k${i}`, 1]));
  const record = boundedRecord(z.string().uuid(), z.number(), 10, "Up to 10").safeParse(keys);
  assert.deepEqual(record.error.issues.map((i) => i.message), ["Up to 10"]);
});

test("collections within the limit are still validated item by item", () => {
  const schema = boundedArray(z.string().uuid(), 10, "Up to 10", { min: 1 });
  assert.equal(schema.safeParse(["not-a-uuid"]).error.issues[0].message, "Invalid uuid");
  assert.equal(schema.safeParse([]).success, false);
  assert.equal(schema.safeParse(["00000000-0000-4000-8000-000000000000"]).success, true);
});

const {
  canChangeTaskCreditFields,
  canChangeTaskStatus,
  canDeleteTask,
  canEditTask,
  createTaskPermissionError,
  deleteTaskPermissionError,
} = load("lib/tasks.ts");
const { summarizeFormerMemberCredit } = load("lib/reports/types.ts");

test("only a leader or a current assignee may change a task's status", () => {
  const aliceTask = { assignee_ids: ["alice"] };
  const sharedTask = { assignee_ids: ["alice", "bob"] };
  const unassignedTask = { assignee_ids: [] };

  assert.equal(canChangeTaskStatus(aliceTask, { userId: "leader", isLeader: true, canEdit: true }), true);
  assert.equal(canChangeTaskStatus(unassignedTask, { userId: "leader", isLeader: true, canEdit: true }), true);
  assert.equal(canChangeTaskStatus(aliceTask, { userId: "alice", isLeader: false, canEdit: true }), true);
  assert.equal(canChangeTaskStatus(sharedTask, { userId: "bob", isLeader: false, canEdit: true }), true);

  assert.equal(canChangeTaskStatus(aliceTask, { userId: "bob", isLeader: false, canEdit: true }), false);
  assert.equal(canChangeTaskStatus(sharedTask, { userId: "charlie", isLeader: false, canEdit: true }), false);
  assert.equal(canChangeTaskStatus(unassignedTask, { userId: "bob", isLeader: false, canEdit: true }), false);
  assert.equal(canChangeTaskStatus(aliceTask, { userId: "alice", isLeader: false, canEdit: false }), false);
  assert.equal(canChangeTaskStatus(aliceTask, { userId: "rita", isLeader: false, canEdit: false }), false);
});

test("former-member credit summary derives points and shares strictly from stored report data", () => {
  assert.deepEqual(summarizeFormerMemberCredit({ formerMemberShare: 0, tasks: [] }), {
    hasFormerCredit: false,
    formerMemberShare: 0,
    activeShareOfTotal: 100,
    formerMemberCount: 0,
    formerTasksCount: 0,
    formerTaskPoints: 0,
  });

  // Matches the manual QA v2 snapshot: Alice 2.8 pts (73.7% active), leader 1.0 pt (26.3% active), former Bob 1.2 pts (24% of total)
  assert.deepEqual(
    summarizeFormerMemberCredit({
      formerMemberShare: 24,
      tasks: [
        {
          id: "t1",
          ref: "TMQ-1",
          title: "Implement login",
          category: "development",
          size: "M",
          points: 2,
          assignees: [
            { userId: "leader", name: "leader", share: 50 },
            { userId: "alice", name: "alice", share: 50 },
          ],
          completedAt: "2026-12-25T00:00:00Z",
          verified: true,
          verification: "teammate",
          linkedCount: 0,
        },
        {
          id: "t2",
          ref: "TMQ-3",
          title: "Integration tests",
          category: "development",
          size: "L",
          points: 3,
          assignees: [
            { userId: "bob", name: "Former member", share: 40, former: true },
            { userId: "alice", name: "alice", share: 60 },
          ],
          completedAt: "2026-12-25T00:00:00Z",
          verified: true,
          verification: "teammate",
          linkedCount: 0,
        },
      ],
    }),
    {
      hasFormerCredit: true,
      formerMemberShare: 24,
      activeShareOfTotal: 76,
      formerMemberCount: 1,
      formerTasksCount: 1,
      formerTaskPoints: 1.2,
    }
  );

  // Handles formerMemberShare present without task rows (no invented task points)
  assert.deepEqual(summarizeFormerMemberCredit({ formerMemberShare: 15, tasks: [] }), {
    hasFormerCredit: true,
    formerMemberShare: 15,
    activeShareOfTotal: 85,
    formerMemberCount: 0,
    formerTasksCount: 0,
    formerTaskPoints: 0,
  });
});

test("Phase 5 task authorization helpers enforce creation, editing, credit-field, and deletion rules", () => {
  const leader = { userId: "leader", isLeader: true, canEdit: true };
  const alice = { userId: "alice", isLeader: false, canEdit: true };
  const bob = { userId: "bob", isLeader: false, canEdit: true };
  const rita = { userId: "rita", isLeader: false, canEdit: false };

  // Edit / credit-field rules
  assert.equal(canEditTask({ assignee_ids: ["alice"] }, leader), true);
  assert.equal(canEditTask({ assignee_ids: ["alice"] }, alice), true);
  assert.equal(canEditTask({ assignee_ids: ["alice"] }, bob), false);
  assert.equal(canEditTask({ assignee_ids: [] }, bob), false);
  assert.equal(canEditTask({ assignee_ids: ["alice"] }, rita), false);
  assert.equal(canChangeTaskCreditFields(leader), true);
  assert.equal(canChangeTaskCreditFields(alice), false);
  assert.equal(canChangeTaskCreditFields(rita), false);

  // Creation rules
  assert.equal(createTaskPermissionError({ status: "todo", assigneeIds: [] }, bob), null);
  assert.equal(createTaskPermissionError({ status: "todo", assigneeIds: ["bob"] }, bob), null);
  assert.equal(createTaskPermissionError({ status: "done", assigneeIds: ["bob"] }, bob), null);
  assert.ok(createTaskPermissionError({ status: "done", assigneeIds: [] }, bob));
  assert.ok(createTaskPermissionError({ status: "todo", assigneeIds: ["alice"] }, bob));
  assert.ok(createTaskPermissionError({ status: "todo", assigneeIds: ["bob", "alice"] }, bob));
  assert.equal(createTaskPermissionError({ status: "done", assigneeIds: [] }, leader), null);
  assert.equal(createTaskPermissionError({ status: "todo", assigneeIds: ["alice", "bob"] }, leader), null);
  assert.ok(createTaskPermissionError({ status: "todo", assigneeIds: [] }, rita));

  // Deletion rules
  assert.equal(canDeleteTask({ status: "todo", created_by: "bob", assignee_ids: ["bob"] }, bob), true);
  assert.equal(canDeleteTask({ status: "in_progress", created_by: "bob", assignee_ids: [] }, bob), true);
  assert.equal(canDeleteTask({ status: "done", created_by: "bob", assignee_ids: ["bob"] }, bob), false);
  assert.equal(canDeleteTask({ status: "todo", created_by: "bob", assignee_ids: ["alice"] }, bob), false);
  assert.equal(canDeleteTask({ status: "todo", created_by: "bob", assignee_ids: ["bob", "alice"] }, bob), false);
  assert.equal(canDeleteTask({ status: "todo", created_by: "leader", assignee_ids: ["bob"] }, bob), false);
  assert.equal(canDeleteTask({ status: "done", created_by: "bob", assignee_ids: ["bob"] }, leader), true);
  assert.equal(canDeleteTask({ status: "todo", created_by: "bob", assignee_ids: ["bob", "alice"] }, leader), true);
  assert.equal(canDeleteTask({ status: "todo", created_by: "rita", assignee_ids: [] }, rita), false);
  assert.match(deleteTaskPermissionError({ status: "done", created_by: "bob", assignee_ids: ["bob"] }, bob), /completed/i);
  assert.match(deleteTaskPermissionError({ status: "todo", created_by: "bob", assignee_ids: ["bob", "alice"] }, bob), /another teammate/i);
});
