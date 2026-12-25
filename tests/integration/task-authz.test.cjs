// Phase 5 regression suite: complete task authorization rules (Rules 1-5).
// Exercises single/bulk task creation, PATCH (assignees, size/category, ordinary edits,
// status, combined payloads, two-step self-assignment bypass), DELETE (open vs done,
// creator vs assigned teammate), cross-project IDs, splits, confirmations, and sealed reports.

const test = require("node:test");
const assert = require("node:assert/strict");
const env = require("./lib/env.cjs");
const { api, insert, createProject, createTask, snapshot, service } = env;

const results = [];
const users = {};
let otherProject;

test.before(async () => {
  for (const n of ["leader", "alice", "bob", "charlie", "rita", "outsider", "otherLeader"]) {
    users[n] = await env.createUser(n);
  }
  otherProject = await createProject({ leader: users.otherLeader });
});

test.after(() => {
  const passed = results.filter((r) => r.pass).length;
  env.writeResults("task-authz-results.json", {
    executed: results.length,
    passed,
    failed: results.length - passed,
    cases: results,
  });
});

function scenario(rule, name, fn) {
  test(`${rule}: ${name}`, async () => {
    const observed = {};
    let error = null;
    try {
      await fn(observed);
    } catch (err) {
      error = err;
    }
    results.push({
      rule,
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

async function assertDenied(projects, actor, method, url, body, expectedStatus, observed) {
  const before = await snapshot(projects);
  const res = await api(actor, method, url, body);
  observed.status = res.status;
  observed.error = res.data?.error || null;
  const after = await snapshot(projects);
  observed.rowsChanged = JSON.stringify(before) !== JSON.stringify(after);
  assert.equal(res.status, expectedStatus, `${method} ${url} expected ${expectedStatus}, got ${res.status}: ${res.text}`);
  assert.deepEqual(after, before, "database rows changed on a denied mutation");
  if (!actor || actor === users.outsider || actor === users.otherLeader) {
    assert.ok(!res.text.includes(projects[0].marker), "denied response exposed project content");
  }
}

// ============================== Rule 1: Existing-task assignees are leader-only ==============================

scenario("R1", "two-step self-assignment -> status bypass on Alice's task is blocked", async (obs) => {
  const p = await teamProject();
  const task = await createTask(p, { status: "todo", assignee_ids: [users.alice.id], created_by: users.alice.id });
  const before = await snapshot([p]);

  const step1 = await api(users.bob, "PATCH", `${base(p)}/tasks/${task.id}`, {
    assigneeIds: [users.alice.id, users.bob.id],
  });
  const step2 = await api(users.bob, "PATCH", `${base(p)}/tasks/${task.id}`, { status: "done" });
  const after = await snapshot([p]);

  obs.step1Status = step1.status;
  obs.step2Status = step2.status;
  obs.rowsChanged = JSON.stringify(before) !== JSON.stringify(after);
  assert.equal(step1.status, 403, `step1 self-assign returned ${step1.status}: ${step1.text}`);
  assert.equal(step2.status, 403, `step2 status change returned ${step2.status}: ${step2.text}`);
  assert.deepEqual(after, before, "database changed during two-step bypass attempt");
});

scenario("R1", "member cannot self-assign onto an unassigned task through PATCH (even alone)", async (obs) => {
  const p = await teamProject();
  const task = await createTask(p, { status: "todo", assignee_ids: [], created_by: users.bob.id });
  await assertDenied([p], users.bob, "PATCH", `${base(p)}/tasks/${task.id}`, { assigneeIds: [users.bob.id] }, 403, obs);
});

scenario("R1", "current assignee cannot add, replace, or remove assignees on their own or shared task", async (obs) => {
  const p = await teamProject();
  const sole = await createTask(p, { status: "todo", assignee_ids: [users.alice.id], created_by: users.alice.id });
  const shared = await createTask(p, {
    status: "in_progress",
    assignee_ids: [users.alice.id, users.bob.id],
    created_by: users.leader.id,
  });

  // Add teammate, replace with teammate, unassign self, remove co-assignee
  await assertDenied([p], users.alice, "PATCH", `${base(p)}/tasks/${sole.id}`, { assigneeIds: [users.alice.id, users.bob.id] }, 403, obs);
  await assertDenied([p], users.alice, "PATCH", `${base(p)}/tasks/${sole.id}`, { assigneeIds: [users.bob.id] }, 403, obs);
  await assertDenied([p], users.alice, "PATCH", `${base(p)}/tasks/${sole.id}`, { assigneeIds: [] }, 403, obs);
  await assertDenied([p], users.alice, "PATCH", `${base(p)}/tasks/${shared.id}`, { assigneeIds: [users.alice.id] }, 403, obs);
});

scenario("R1", "combined valid ordinary edit + unauthorized reassignment is rejected atomically", async (obs) => {
  const p = await teamProject();
  const sole = await createTask(p, { status: "todo", assignee_ids: [users.alice.id], created_by: users.alice.id });
  await assertDenied(
    [p],
    users.alice,
    "PATCH",
    `${base(p)}/tasks/${sole.id}`,
    { title: "Sneaky title change", assigneeIds: [users.alice.id, users.bob.id] },
    403,
    obs
  );
});

scenario("R1", "leader can assign unassigned tasks and reassign existing tasks (clearing splits & confirmations)", async (obs) => {
  const p = await teamProject();
  const unassigned = await createTask(p, { status: "todo", assignee_ids: [], created_by: users.bob.id });
  const done = await createTask(p, {
    status: "done",
    assignee_ids: [users.alice.id, users.bob.id],
    split: { [users.alice.id]: 60, [users.bob.id]: 40 },
    confirmed_by: [users.leader.id],
    created_by: users.leader.id,
  });

  const r1 = await api(users.leader, "PATCH", `${base(p)}/tasks/${unassigned.id}`, { assigneeIds: [users.bob.id] });
  assert.equal(r1.status, 200);
  assert.deepEqual((await reload("tasks", unassigned.id)).assignee_ids, [users.bob.id]);

  const r2 = await api(users.leader, "PATCH", `${base(p)}/tasks/${done.id}`, { assigneeIds: [users.alice.id] });
  assert.equal(r2.status, 200);
  const updated = await reload("tasks", done.id);
  assert.deepEqual(updated.assignee_ids, [users.alice.id]);
  assert.equal(updated.split, null);
  assert.deepEqual(updated.confirmed_by, []);

  // Leader still cannot assign a reviewer or non-member
  await assertDenied([p], users.leader, "PATCH", `${base(p)}/tasks/${unassigned.id}`, { assigneeIds: [users.rita.id] }, 400, obs);
  await assertDenied([p, otherProject], users.leader, "PATCH", `${base(p)}/tasks/${unassigned.id}`, { assigneeIds: [users.otherLeader.id] }, 400, obs);
  obs.leaderStatuses = [r1.status, r2.status];
});

// ============================== Rule 2 & Rule 4: Editing permissions & leader-only size/category ==============================

scenario("R2/R4", "unassigned member cannot edit any field on another person's task or an unassigned task", async (obs) => {
  const p = await teamProject();
  const aliceTask = await createTask(p, { status: "todo", assignee_ids: [users.alice.id], created_by: users.alice.id });
  const sharedTask = await createTask(p, { status: "in_progress", assignee_ids: [users.alice.id, users.charlie.id], created_by: users.leader.id });
  const unassignedTask = await createTask(p, { status: "todo", assignee_ids: [], created_by: users.bob.id });

  for (const body of [
    { title: "Bob edit" },
    { description: "Bob desc" },
    { link: "https://example.test/bob" },
    { dueDate: "2030-05-01" },
    { position: 500 },
    { size: "L" },
    { category: "design" },
    { status: "todo" },
  ]) {
    await assertDenied([p], users.bob, "PATCH", `${base(p)}/tasks/${aliceTask.id}`, body, 403, obs);
  }
  await assertDenied([p], users.bob, "PATCH", `${base(p)}/tasks/${sharedTask.id}`, { title: "Bob on shared" }, 403, obs);
  await assertDenied([p], users.bob, "PATCH", `${base(p)}/tasks/${unassignedTask.id}`, { title: "Bob on unassigned" }, 403, obs);
});

scenario("R4", "current assignee cannot change size or category (alone or combined with ordinary edits)", async (obs) => {
  const p = await teamProject();
  const open = await createTask(p, { status: "in_progress", size: "M", category: "development", assignee_ids: [users.alice.id], created_by: users.alice.id });
  const done = await createTask(p, { status: "done", size: "S", category: "design", assignee_ids: [users.alice.id], created_by: users.alice.id });

  await assertDenied([p], users.alice, "PATCH", `${base(p)}/tasks/${open.id}`, { size: "L" }, 403, obs);
  await assertDenied([p], users.alice, "PATCH", `${base(p)}/tasks/${open.id}`, { category: "design" }, 403, obs);
  await assertDenied([p], users.alice, "PATCH", `${base(p)}/tasks/${open.id}`, { title: "Combined edit", size: "L" }, 403, obs);
  await assertDenied([p], users.alice, "PATCH", `${base(p)}/tasks/${open.id}`, { description: "Combined desc", category: "quality_testing" }, 403, obs);
  await assertDenied([p], users.alice, "PATCH", `${base(p)}/tasks/${done.id}`, { size: "L" }, 403, obs);
  await assertDenied([p], users.alice, "PATCH", `${base(p)}/tasks/${done.id}`, { category: "development" }, 403, obs);
});

scenario("R2/R4", "current assignee can edit ordinary fields, move, and reopen their own and shared tasks", async (obs) => {
  const p = await teamProject();
  const shared = await createTask(p, {
    status: "todo",
    size: "M",
    category: "development",
    assignee_ids: [users.alice.id, users.bob.id],
    created_by: users.leader.id,
  });

  // Ordinary fields + unchanged credit/assignee fields allowed
  const e1 = await api(users.alice, "PATCH", `${base(p)}/tasks/${shared.id}`, {
    title: "Updated shared title",
    description: "Clear acceptance criteria",
    link: "https://example.test/doc",
    dueDate: "2030-07-01",
    position: 1500,
    size: "M",
    category: "development",
    assigneeIds: [users.bob.id, users.alice.id],
    status: "done",
  });
  assert.equal(e1.status, 200, e1.text);
  let row = await reload("tasks", shared.id);
  assert.equal(row.title, "Updated shared title");
  assert.equal(row.status, "done");

  // Confirm by Charlie, then Bob reopens -> clears confirmations
  assert.equal((await api(users.charlie, "POST", `${base(p)}/tasks/${shared.id}/confirm`)).status, 200);
  const e2 = await api(users.bob, "PATCH", `${base(p)}/tasks/${shared.id}`, { status: "in_progress" });
  assert.equal(e2.status, 200, e2.text);
  row = await reload("tasks", shared.id);
  assert.equal(row.status, "in_progress");
  assert.deepEqual(row.confirmed_by, []);
  obs.statuses = [e1.status, e2.status];
});

scenario("R4", "leader can change size and category on existing tasks (clearing confirmations)", async (obs) => {
  const p = await teamProject();
  const done = await createTask(p, {
    status: "done",
    size: "M",
    category: "development",
    assignee_ids: [users.alice.id],
    confirmed_by: [users.bob.id],
    created_by: users.alice.id,
  });

  const res = await api(users.leader, "PATCH", `${base(p)}/tasks/${done.id}`, { size: "L", category: "design" });
  assert.equal(res.status, 200, res.text);
  const row = await reload("tasks", done.id);
  assert.equal(row.size, "L");
  assert.equal(row.category, "design");
  assert.deepEqual(row.confirmed_by, []);
  obs.status = res.status;
});

// ============================== Rule 3: Task creation (single & bulk) ==============================

scenario("R3", "non-leader member can create self-assigned, unassigned open, and self-assigned done (self-reported) tasks", async (obs) => {
  const p = await teamProject();

  const selfTodo = await api(users.bob, "POST", `${base(p)}/tasks`, {
    title: "Bob own open task",
    status: "todo",
    assigneeIds: [users.bob.id],
    size: "S",
    category: "development",
  });
  assert.equal(selfTodo.status, 201, selfTodo.text);

  const unassignedOpen = await api(users.bob, "POST", `${base(p)}/tasks`, {
    title: "Unassigned backlog item",
    status: "in_progress",
    assigneeIds: [],
  });
  assert.equal(unassignedOpen.status, 201, unassignedOpen.text);

  const selfDone = await api(users.bob, "POST", `${base(p)}/tasks`, {
    title: "Bob logged done work",
    status: "done",
    assigneeIds: [users.bob.id],
    size: "M",
    category: "development",
  });
  assert.equal(selfDone.status, 201, selfDone.text);
  assert.deepEqual(selfDone.data.tasks[0].confirmed_by, []);

  // Verify self-logged done task is reported as self_reported until verified
  const rep = await api(users.leader, "POST", `${base(p)}/reports`);
  assert.equal(rep.status, 201);
  const snap = rep.data.report.scoring_logic.tasks.find((t) => t.id === selfDone.data.tasks[0].id);
  assert.equal(snap.verification, "self_reported");

  // Valid bulk creation (unassigned todo + self-assigned todo)
  const bulkOk = await api(users.bob, "POST", `${base(p)}/tasks`, {
    tasks: [
      { title: "Bulk unassigned", status: "todo" },
      { title: "Bulk self", status: "todo", assigneeIds: [users.bob.id] },
    ],
  });
  assert.equal(bulkOk.status, 201, bulkOk.text);
  assert.equal(bulkOk.data.tasks.length, 2);
  obs.created = [selfTodo.status, unassignedOpen.status, selfDone.status, bulkOk.status];
});

scenario("R3", "non-leader member cannot assign others, create shared tasks, or log unassigned done tasks", async (obs) => {
  const p = await teamProject();

  await assertDenied([p], users.bob, "POST", `${base(p)}/tasks`, { title: "For Alice", assigneeIds: [users.alice.id] }, 403, obs);
  await assertDenied([p], users.bob, "POST", `${base(p)}/tasks`, { title: "Shared", assigneeIds: [users.bob.id, users.alice.id] }, 403, obs);
  await assertDenied([p], users.bob, "POST", `${base(p)}/tasks`, { title: "Unassigned done", status: "done", assigneeIds: [] }, 403, obs);
  await assertDenied([p], users.bob, "POST", `${base(p)}/tasks`, { title: "Implicit unassigned done", status: "done" }, 403, obs);
  await assertDenied([p], users.bob, "POST", `${base(p)}/tasks`, { title: "Assign reviewer", assigneeIds: [users.rita.id] }, 403, obs);
  await assertDenied([p, otherProject], users.bob, "POST", `${base(p)}/tasks`, { title: "Assign outsider", assigneeIds: [users.otherLeader.id] }, 403, obs);
});

scenario("R3", "mixed valid/invalid bulk task creation by non-leader inserts zero rows", async (obs) => {
  const p = await teamProject();

  await assertDenied(
    [p],
    users.bob,
    "POST",
    `${base(p)}/tasks`,
    {
      tasks: [
        { title: "Valid self task", status: "todo", assigneeIds: [users.bob.id] },
        { title: "Invalid shared task", status: "todo", assigneeIds: [users.bob.id, users.alice.id] },
      ],
    },
    403,
    obs
  );

  await assertDenied(
    [p],
    users.bob,
    "POST",
    `${base(p)}/tasks`,
    {
      tasks: [
        { title: "Valid unassigned todo", status: "todo" },
        { title: "Invalid unassigned done", status: "done" },
      ],
    },
    403,
    obs
  );
});

scenario("R3", "leader can create tasks for others, shared tasks, and bulk tasks; reviewer/outsider cannot create", async (obs) => {
  const p = await teamProject();

  const created = await api(users.leader, "POST", `${base(p)}/tasks`, {
    tasks: [
      { title: "Assigned to Alice", assigneeIds: [users.alice.id] },
      { title: "Shared Alice and Bob", assigneeIds: [users.alice.id, users.bob.id] },
      { title: "Leader logged unassigned done", status: "done", assigneeIds: [] },
    ],
  });
  assert.equal(created.status, 201, created.text);
  assert.equal(created.data.tasks.length, 3);

  await assertDenied([p], users.rita, "POST", `${base(p)}/tasks`, { title: "Reviewer task" }, 403, obs);
  await assertDenied([p], users.outsider, "POST", `${base(p)}/tasks`, { title: "Outsider task" }, 403, obs);
  obs.leaderCreated = created.data.tasks.length;
});

// ============================== Rule 5: Task deletion ==============================

scenario("R5", "completed tasks may only be deleted by the leader (even if member created and owns it)", async (obs) => {
  const p = await teamProject();
  const bobDone = await createTask(p, { status: "done", assignee_ids: [users.bob.id], created_by: users.bob.id });

  await assertDenied([p], users.bob, "DELETE", `${base(p)}/tasks/${bobDone.id}`, undefined, 403, obs);
  await assertDenied([p], users.alice, "DELETE", `${base(p)}/tasks/${bobDone.id}`, undefined, 403, obs);
  await assertDenied([p], users.rita, "DELETE", `${base(p)}/tasks/${bobDone.id}`, undefined, 403, obs);

  const leaderDel = await api(users.leader, "DELETE", `${base(p)}/tasks/${bobDone.id}`);
  assert.equal(leaderDel.status, 200, leaderDel.text);
  obs.leaderDeleteStatus = leaderDel.status;
});

scenario("R5", "open task deletion: creator can delete own self-assigned/unassigned task, but not another person's assigned task", async (obs) => {
  const p = await teamProject();
  const bobOwn = await createTask(p, { status: "todo", assignee_ids: [users.bob.id], created_by: users.bob.id });
  const bobUnassigned = await createTask(p, { status: "in_progress", assignee_ids: [], created_by: users.bob.id });
  const bobCreatedAliceAssigned = await createTask(p, { status: "todo", assignee_ids: [users.alice.id], created_by: users.bob.id });
  const bobCreatedShared = await createTask(p, { status: "todo", assignee_ids: [users.bob.id, users.alice.id], created_by: users.bob.id });
  const leaderCreatedBobAssigned = await createTask(p, { status: "todo", assignee_ids: [users.bob.id], created_by: users.leader.id });

  // Denied deletions for non-leaders
  await assertDenied([p], users.bob, "DELETE", `${base(p)}/tasks/${bobCreatedAliceAssigned.id}`, undefined, 403, obs);
  await assertDenied([p], users.bob, "DELETE", `${base(p)}/tasks/${bobCreatedShared.id}`, undefined, 403, obs);
  await assertDenied([p], users.bob, "DELETE", `${base(p)}/tasks/${leaderCreatedBobAssigned.id}`, undefined, 403, obs);
  await assertDenied([p], users.alice, "DELETE", `${base(p)}/tasks/${bobOwn.id}`, undefined, 403, obs);
  await assertDenied([p], users.rita, "DELETE", `${base(p)}/tasks/${bobOwn.id}`, undefined, 403, obs);

  // Allowed deletions for creator on own sole/unassigned open tasks
  const d1 = await api(users.bob, "DELETE", `${base(p)}/tasks/${bobOwn.id}`);
  assert.equal(d1.status, 200, d1.text);
  const d2 = await api(users.bob, "DELETE", `${base(p)}/tasks/${bobUnassigned.id}`);
  assert.equal(d2.status, 200, d2.text);

  // Leader can delete shared / reassigned open tasks
  const d3 = await api(users.leader, "DELETE", `${base(p)}/tasks/${bobCreatedShared.id}`);
  assert.equal(d3.status, 200, d3.text);
  obs.allowedDeletes = [d1.status, d2.status, d3.status];
});

// ============================== Cross-project, Splits, Confirmations, Sealed Reports ==============================

scenario("security", "cross-project task IDs are rejected with 404 and zero DB changes across both projects", async (obs) => {
  const p = await teamProject();
  const task = await createTask(p, { status: "done", assignee_ids: [users.alice.id, users.bob.id], created_by: users.leader.id });

  await assertDenied([p, otherProject], users.otherLeader, "PATCH", `${base(otherProject)}/tasks/${task.id}`, { size: "L", assigneeIds: [users.otherLeader.id] }, 404, obs);
  await assertDenied([p, otherProject], users.otherLeader, "DELETE", `${base(otherProject)}/tasks/${task.id}`, undefined, 404, obs);
  await assertDenied([p, otherProject], users.otherLeader, "POST", `${base(otherProject)}/tasks/${task.id}/confirm`, undefined, 404, obs);
  await assertDenied([p, otherProject], users.otherLeader, "POST", `${base(otherProject)}/tasks/${task.id}/split`, { action: "reject" }, 404, obs);
});

scenario("preserved", "consensual shared-credit splits, peer confirmations, and sealed published reports keep working", async (obs) => {
  const p = await teamProject();
  const shared = await createTask(p, {
    title: "Shared deliverable",
    status: "done",
    size: "L",
    category: "development",
    assignee_ids: [users.alice.id, users.bob.id],
    created_by: users.leader.id,
  });

  // Consensual split: Alice proposes 70/30, Bob approves -> applied
  const prop = await api(users.alice, "POST", `${base(p)}/tasks/${shared.id}/split`, {
    action: "propose",
    split: { [users.alice.id]: 70, [users.bob.id]: 30 },
  });
  assert.equal(prop.status, 200);
  const appr = await api(users.bob, "POST", `${base(p)}/tasks/${shared.id}/split`, { action: "approve" });
  assert.equal(appr.status, 200);
  assert.deepEqual((await reload("tasks", shared.id)).split, { [users.alice.id]: 70, [users.bob.id]: 30 });

  // Unassigned Charlie and reviewer Rita cannot touch split
  await assertDenied([p], users.charlie, "POST", `${base(p)}/tasks/${shared.id}/split`, { action: "propose", split: { [users.alice.id]: 50, [users.bob.id]: 50 } }, 403, obs);
  await assertDenied([p], users.rita, "POST", `${base(p)}/tasks/${shared.id}/split`, { action: "propose", split: { [users.alice.id]: 50, [users.bob.id]: 50 } }, 403, obs);

  // Peer confirmation: Charlie confirms, assignees cannot self-confirm, Rita cannot confirm
  assert.equal((await api(users.alice, "POST", `${base(p)}/tasks/${shared.id}/confirm`)).status, 400);
  assert.equal((await api(users.rita, "POST", `${base(p)}/tasks/${shared.id}/confirm`)).status, 403);
  assert.equal((await api(users.charlie, "POST", `${base(p)}/tasks/${shared.id}/confirm`)).status, 200);
  assert.deepEqual((await reload("tasks", shared.id)).confirmed_by, [users.charlie.id]);

  // Publish report v1 -> reopen workspace -> modify task -> old published report v1 seal remains valid
  const rep = await api(users.leader, "POST", `${base(p)}/reports`);
  assert.equal(rep.status, 201);
  const pub = await api(users.leader, "POST", `${base(p)}/reports/${rep.data.report.id}/publish`);
  assert.equal(pub.status, 200);
  assert.equal((await api(users.leader, "PUT", base(p), { status: "active" })).status, 200);
  assert.equal((await api(users.leader, "PATCH", `${base(p)}/tasks/${shared.id}`, { size: "S" })).status, 200);

  const verify = await api(null, "GET", `/api/verify/${rep.data.report.id}`);
  assert.equal(verify.status, 200);
  assert.equal(verify.data.seal.status, "valid");
  assert.equal(verify.data.report.scoring_logic.tasks[0].size, "L");
  obs.seal = verify.data.seal.status;
});
