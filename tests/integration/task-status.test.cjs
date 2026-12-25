// Phase 4 regression suite: task status change authorization and former-member report clarity.
// Rule under test: only the project leader or a current assignee may change a task's status.
// Other eligible members may still confirm done work they did not perform. Reviewers stay read-only.

const test = require("node:test");
const assert = require("node:assert/strict");
const env = require("./lib/env.cjs");
const { api, insert, createProject, createTask, snapshot, service } = env;

const results = [];
const users = {};

test.before(async () => {
  for (const n of ["leader", "alice", "bob", "charlie", "rita", "outsider"]) {
    users[n] = await env.createUser(n);
  }
});

test.after(() => {
  const passed = results.filter((r) => r.pass).length;
  env.writeResults("task-status-results.json", {
    executed: results.length,
    passed,
    failed: results.length - passed,
    cases: results,
  });
});

function scenario(group, name, fn) {
  test(`${group}: ${name}`, async () => {
    const observed = {};
    let error = null;
    try {
      await fn(observed);
    } catch (err) {
      error = err;
    }
    results.push({
      group,
      case: name,
      pass: !error,
      observed,
      problems: error ? [error.message.split("\n")[0]] : [],
    });
    if (error) throw error;
  });
}

const base = (p) => `/api/workspaces/${p.id}`;
const reload = async (table, id) => env.ok(await service.from(table).select("*").eq("id", id).single(), table);

async function teamProject() {
  const p = await createProject({
    leader: users.leader,
    member: users.alice,
    member2: users.bob,
    reviewer: users.rita,
  });
  p.memberships.alice = p.memberships.member;
  p.memberships.bob = p.memberships.member2;
  p.memberships.rita = p.memberships.reviewer;
  p.memberships.charlie = await insert("memberships", {
    workspace_id: p.id,
    user_id: users.charlie.id,
    role: "member",
    invitation_state: "accepted",
    joined_at: new Date(Date.now() - 40 * 86400000).toISOString(),
  });
  return p;
}

async function assertDeniedPatch(p, actor, taskId, body, expectedStatus, observed) {
  const before = await snapshot([p]);
  const res = await api(actor, "PATCH", `${base(p)}/tasks/${taskId}`, body);
  observed.status = res.status;
  observed.error = res.data?.error || null;
  const after = await snapshot([p]);
  observed.rowsChanged = JSON.stringify(before) !== JSON.stringify(after);
  assert.equal(res.status, expectedStatus, `expected ${expectedStatus}, got ${res.status}: ${res.text}`);
  assert.deepEqual(after, before, "database rows changed on a denied request");
  if (!actor || actor === users.outsider) {
    assert.ok(!res.text.includes(p.marker), "denied response exposed project content");
  }
}

// ============================== Denied non-assignee / unauthorized status edits ==============================

scenario("status-deny", "unassigned member (Bob) cannot move Alice's task from todo to done", async (obs) => {
  const p = await teamProject();
  const task = await createTask(p, { status: "todo", assignee_ids: [users.alice.id], created_by: users.alice.id });
  await assertDeniedPatch(p, users.bob, task.id, { status: "done" }, 403, obs);
});

scenario("status-deny", "unassigned member (Bob) cannot move Alice's task from todo to in_progress", async (obs) => {
  const p = await teamProject();
  const task = await createTask(p, { status: "todo", assignee_ids: [users.alice.id], created_by: users.alice.id });
  await assertDeniedPatch(p, users.bob, task.id, { status: "in_progress" }, 403, obs);
});

scenario("status-deny", "unassigned member (Bob) cannot move leader's task to done", async (obs) => {
  const p = await teamProject();
  const task = await createTask(p, { status: "todo", assignee_ids: [users.leader.id], created_by: users.leader.id });
  await assertDeniedPatch(p, users.bob, task.id, { status: "done" }, 403, obs);
});

scenario("status-deny", "unassigned member (Bob) cannot reopen Alice's done task or clear confirmations", async (obs) => {
  const p = await teamProject();
  const task = await createTask(p, {
    status: "done",
    assignee_ids: [users.alice.id],
    confirmed_by: [users.leader.id],
    created_by: users.alice.id,
  });
  await assertDeniedPatch(p, users.bob, task.id, { status: "in_progress" }, 403, obs);
  const row = await reload("tasks", task.id);
  assert.equal(row.status, "done");
  assert.deepEqual(row.confirmed_by, [users.leader.id]);
});

scenario("status-deny", "unassigned member cannot combine self-assignment and status change in one PATCH", async (obs) => {
  const p = await teamProject();
  const task = await createTask(p, { status: "todo", assignee_ids: [users.alice.id], created_by: users.alice.id });
  await assertDeniedPatch(
    p,
    users.bob,
    task.id,
    { assigneeIds: [users.alice.id, users.bob.id], status: "done" },
    403,
    obs
  );
});

scenario("status-deny", "unassigned member cannot apply partial edits alongside a denied status change", async (obs) => {
  const p = await teamProject();
  const task = await createTask(p, { status: "todo", assignee_ids: [users.alice.id], created_by: users.alice.id });
  await assertDeniedPatch(p, users.bob, task.id, { title: "Hijacked title", status: "done", position: 99999 }, 403, obs);
});

scenario("status-deny", "unassigned third member (Charlie) cannot change status on a shared Alice+Bob task", async (obs) => {
  const p = await teamProject();
  const open = await createTask(p, { status: "todo", assignee_ids: [users.alice.id, users.bob.id], created_by: users.leader.id });
  await assertDeniedPatch(p, users.charlie, open.id, { status: "done" }, 403, obs);
  const done = await createTask(p, { status: "done", assignee_ids: [users.alice.id, users.bob.id], created_by: users.leader.id });
  await assertDeniedPatch(p, users.charlie, done.id, { status: "in_progress" }, 403, obs);
});

scenario("status-deny", "non-leader member cannot change status on an unassigned task", async (obs) => {
  const p = await teamProject();
  const task = await createTask(p, { status: "todo", assignee_ids: [], created_by: users.leader.id });
  await assertDeniedPatch(p, users.bob, task.id, { status: "done" }, 403, obs);
});

scenario("status-deny", "reviewer (Rita) remains read-only and cannot change or reopen task status", async (obs) => {
  const p = await teamProject();
  const open = await createTask(p, { status: "todo", assignee_ids: [users.alice.id], created_by: users.alice.id });
  const done = await createTask(p, { status: "done", assignee_ids: [users.alice.id], created_by: users.alice.id });
  await assertDeniedPatch(p, users.rita, open.id, { status: "done" }, 403, obs);
  await assertDeniedPatch(p, users.rita, done.id, { status: "in_progress" }, 403, obs);
});

scenario("status-deny", "outsider and anonymous callers cannot change task status", async (obs) => {
  const p = await teamProject();
  const task = await createTask(p, { status: "todo", assignee_ids: [users.alice.id], created_by: users.alice.id });
  await assertDeniedPatch(p, users.outsider, task.id, { status: "done" }, 403, obs);
  await assertDeniedPatch(p, null, task.id, { status: "done" }, 401, obs);
});

scenario("status-unchanged", "non-status PATCH by unassigned member is not silently blocked before Finding 2 policy", async (obs) => {
  const p = await teamProject();
  const task = await createTask(p, { status: "todo", assignee_ids: [users.alice.id], created_by: users.alice.id });
  const res = await api(users.bob, "PATCH", `${base(p)}/tasks/${task.id}`, { status: "todo", dueDate: "2030-06-01" });
  obs.status = res.status;
  assert.equal(res.status, 200);
  const row = await reload("tasks", task.id);
  assert.equal(row.status, "todo");
  assert.equal(row.due_date, "2030-06-01");
});

// ============================== Allowed status edits ==============================

scenario("status-allow", "assigned member (Alice) can move her own task through todo -> in_progress -> done and reopen", async (obs) => {
  const p = await teamProject();
  const task = await createTask(p, { status: "todo", assignee_ids: [users.alice.id], created_by: users.leader.id });

  const s1 = await api(users.alice, "PATCH", `${base(p)}/tasks/${task.id}`, { status: "in_progress" });
  assert.equal(s1.status, 200);
  let row = await reload("tasks", task.id);
  assert.equal(row.status, "in_progress");
  assert.ok(row.started_at);
  assert.equal(row.completed_at, null);

  const s2 = await api(users.alice, "PATCH", `${base(p)}/tasks/${task.id}`, { status: "done" });
  assert.equal(s2.status, 200);
  row = await reload("tasks", task.id);
  assert.equal(row.status, "done");
  assert.ok(row.completed_at);

  // Confirm by Bob, then Alice reopens -> confirmations clear
  assert.equal((await api(users.bob, "POST", `${base(p)}/tasks/${task.id}/confirm`)).status, 200);
  const s3 = await api(users.alice, "PATCH", `${base(p)}/tasks/${task.id}`, { status: "in_progress" });
  assert.equal(s3.status, 200);
  row = await reload("tasks", task.id);
  assert.equal(row.status, "in_progress");
  assert.equal(row.completed_at, null);
  assert.deepEqual(row.confirmed_by, []);
  obs.statuses = [s1.status, s2.status, s3.status];
});

scenario("status-allow", "leader (even when unassigned) can change and reopen any task's status, including unassigned tasks", async (obs) => {
  const p = await teamProject();
  const aliceTask = await createTask(p, { status: "todo", assignee_ids: [users.alice.id], created_by: users.alice.id });
  const unassignedTask = await createTask(p, { status: "todo", assignee_ids: [], created_by: users.alice.id });

  const d1 = await api(users.leader, "PATCH", `${base(p)}/tasks/${aliceTask.id}`, { status: "done" });
  assert.equal(d1.status, 200);
  assert.equal((await reload("tasks", aliceTask.id)).status, "done");

  assert.equal((await api(users.bob, "POST", `${base(p)}/tasks/${aliceTask.id}/confirm`)).status, 200);
  const r1 = await api(users.leader, "PATCH", `${base(p)}/tasks/${aliceTask.id}`, { status: "todo" });
  assert.equal(r1.status, 200);
  const reopened = await reload("tasks", aliceTask.id);
  assert.equal(reopened.status, "todo");
  assert.equal(reopened.completed_at, null);
  assert.deepEqual(reopened.confirmed_by, []);

  const d2 = await api(users.leader, "PATCH", `${base(p)}/tasks/${unassignedTask.id}`, { status: "done" });
  assert.equal(d2.status, 200);
  assert.equal((await reload("tasks", unassignedTask.id)).status, "done");
  obs.statuses = [d1.status, r1.status, d2.status];
});

scenario("status-allow", "shared task: both assignees (Alice and Bob) and leader can move and reopen it", async (obs) => {
  const p = await teamProject();
  const shared = await createTask(p, { status: "todo", assignee_ids: [users.alice.id, users.bob.id], created_by: users.leader.id });

  const s1 = await api(users.alice, "PATCH", `${base(p)}/tasks/${shared.id}`, { status: "in_progress" });
  assert.equal(s1.status, 200);
  const s2 = await api(users.bob, "PATCH", `${base(p)}/tasks/${shared.id}`, { status: "done" });
  assert.equal(s2.status, 200);
  const s3 = await api(users.alice, "PATCH", `${base(p)}/tasks/${shared.id}`, { status: "in_progress" });
  assert.equal(s3.status, 200);
  const s4 = await api(users.leader, "PATCH", `${base(p)}/tasks/${shared.id}`, { status: "done" });
  assert.equal(s4.status, 200);
  assert.equal((await reload("tasks", shared.id)).status, "done");
  obs.statuses = [s1.status, s2.status, s3.status, s4.status];
});

// ============================== Teammate confirmation preserved ==============================

scenario("confirm-preserved", "unassigned member (Bob) can still confirm/unconfirm Alice's done task while blocked from status edits", async (obs) => {
  const p = await teamProject();
  const task = await createTask(p, { status: "done", assignee_ids: [users.alice.id], created_by: users.alice.id });

  await assertDeniedPatch(p, users.bob, task.id, { status: "in_progress" }, 403, obs);

  const confirm = await api(users.bob, "POST", `${base(p)}/tasks/${task.id}/confirm`);
  assert.equal(confirm.status, 200);
  assert.deepEqual((await reload("tasks", task.id)).confirmed_by, [users.bob.id]);

  // Reviewer still cannot confirm
  const revConfirm = await api(users.rita, "POST", `${base(p)}/tasks/${task.id}/confirm`);
  assert.equal(revConfirm.status, 403);
  assert.deepEqual((await reload("tasks", task.id)).confirmed_by, [users.bob.id]);

  const unconfirm = await api(users.bob, "DELETE", `${base(p)}/tasks/${task.id}/confirm`);
  assert.equal(unconfirm.status, 200);
  assert.deepEqual((await reload("tasks", task.id)).confirmed_by, []);
  obs.confirmStatuses = [confirm.status, revConfirm.status, unconfirm.status];
});

// ============================== Manual QA Report v1 -> v2 former-member clarity data ==============================

scenario("report-former-member", "removing Bob keeps raw task points, active shares and former-member share in private and public reports", async (obs) => {
  const p = await teamProject();
  // Remove charlie so the active team matches the manual QA workflow: leader, alice, bob, rita
  assert.equal((await api(users.leader, "DELETE", `${base(p)}/members/${p.memberships.charlie.id}`)).status, 200);

  // Task 1: M (2 pts), leader + alice 50/50 -> 1.0 + 1.0, confirmed by bob
  const t1 = await createTask(p, {
    title: "Implement login",
    status: "done",
    size: "M",
    category: "development",
    assignee_ids: [users.leader.id, users.alice.id],
    confirmed_by: [users.bob.id],
    created_by: users.leader.id,
  });
  // Task 2: L (3 pts), alice 60% / bob 40% -> 1.8 + 1.2, confirmed by leader
  const t2 = await createTask(p, {
    title: "Integration tests",
    status: "done",
    size: "L",
    category: "development",
    assignee_ids: [users.alice.id, users.bob.id],
    split: { [users.alice.id]: 60, [users.bob.id]: 40 },
    confirmed_by: [users.leader.id],
    created_by: users.alice.id,
  });

  const v1Res = await api(users.leader, "POST", `${base(p)}/reports`);
  assert.equal(v1Res.status, 201);
  const v1 = v1Res.data.report;
  const byUser = (r, u) => r.member_results.find((m) => m.userId === u.id);
  assert.equal(byUser(v1, users.alice).taskPoints, 2.8);
  assert.equal(byUser(v1, users.alice).contributionShare, 56);
  assert.equal(byUser(v1, users.bob).taskPoints, 1.2);
  assert.equal(byUser(v1, users.bob).contributionShare, 24);
  assert.equal(byUser(v1, users.leader).taskPoints, 1);
  assert.equal(byUser(v1, users.leader).contributionShare, 20);
  assert.equal(v1.scoring_logic.formerMemberShare, 0);

  // Remove Bob and regenerate v2
  assert.equal((await api(users.leader, "DELETE", `${base(p)}/members/${p.memberships.bob.id}`)).status, 200);
  const v2Res = await api(users.leader, "POST", `${base(p)}/reports`);
  assert.equal(v2Res.status, 201);
  const v2 = v2Res.data.report;
  assert.equal(v2.member_results.length, 2);
  assert.equal(byUser(v2, users.alice).taskPoints, 2.8);
  assert.equal(byUser(v2, users.alice).contributionShare, 73.68);
  assert.equal(byUser(v2, users.leader).taskPoints, 1);
  assert.equal(byUser(v2, users.leader).contributionShare, 26.32);
  assert.equal(v2.scoring_logic.formerMemberShare, 24);

  const snapT2 = v2.scoring_logic.tasks.find((t) => t.id === t2.id);
  const formerAssignee = snapT2.assignees.find((a) => a.userId === users.bob.id);
  assert.equal(formerAssignee.former, true);
  assert.equal(formerAssignee.share, 40);
  assert.equal(Math.round(((snapT2.points * formerAssignee.share) / 100) * 10) / 10, 1.2);
  assert.ok(v2.scoring_logic.integrity.some((c) => c.id === "former_members"));

  // Publish v2 and verify public endpoint preserves former-member credit data and valid seal without emails
  const pubRes = await api(users.leader, "POST", `${base(p)}/reports/${v2.id}/publish`);
  assert.equal(pubRes.status, 200);
  const verifyRes = await api(null, "GET", `/api/verify/${v2.id}`);
  assert.equal(verifyRes.status, 200);
  assert.equal(verifyRes.data.seal.status, "valid");
  assert.equal(verifyRes.data.report.scoring_logic.formerMemberShare, 24);
  const pubT2 = verifyRes.data.report.scoring_logic.tasks.find((t) => t.id === t2.id);
  assert.equal(pubT2.assignees.find((a) => a.userId === users.bob.id).former, true);
  assert.ok(!verifyRes.text.includes("@example.test"));
  assert.ok(t1.id && t2.id);
  obs.v1 = { alice: 56, bob: 24, leader: 20 };
  obs.v2 = {
    alice: byUser(v2, users.alice).contributionShare,
    leader: byUser(v2, users.leader).contributionShare,
    formerMemberShare: v2.scoring_logic.formerMemberShare,
    seal: verifyRes.data.seal.status,
  };
});
