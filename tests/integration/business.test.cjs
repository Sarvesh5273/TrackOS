// Product rules P1–P8, exercised through the real API and database.
// Expected numbers are worked out by hand in the comments, not by calling app code.
//
// Task value = base 2 × size points (M = 2) × verification weight. Self-reported = 0.7.
// Default category weights: development .3, design .2, coordination_review .1.

const test = require("node:test");
const assert = require("node:assert/strict");
const env = require("./lib/env.cjs");
const {
  api, webhook, insert, selectAll, createProject, createTask, evidenceRow, githubIntegration,
  setGithub, ghCommit, ghPull, snapshot, psql, service,
} = env;

const results = [];
const users = {};

test.before(async () => {
  for (const n of ["leader", "member", "member2", "reviewer"]) users[n] = await env.createUser(n);
});
test.after(() => {
  const passed = results.filter((r) => r.pass).length;
  env.writeResults("business-results.json", { executed: results.length, passed, failed: results.length - passed, cases: results });
});

function rule(id, name, fn) {
  test(`${id}: ${name}`, async () => {
    let error = null;
    try { await fn(); } catch (err) { error = err; }
    results.push({
      rule: id, case: name, pass: !error,
      problems: error ? [error.message.split("\n")[0]] : [],
      expected: error?.expected, observed: error?.actual,
    });
    if (error) throw error;
  });
}

const base = (p) => `/api/workspaces/${p.id}`;
const reload = async (table, id) => env.ok(await service.from(table).select("*").eq("id", id).single(), table);
const rowsOf = (table, p) => selectAll(table, "workspace_id", p.id);

async function report(p) {
  const res = await api(users.leader, "POST", `${base(p)}/reports`);
  assert.equal(res.status, 201, `report generation returned ${res.status}`);
  return res.data.report;
}
const shares = (r, names) => Object.fromEntries(
  names.map((n) => [n, r.member_results.find((m) => m.userId === users[n].id)?.contributionShare])
);
const removeMember = async (p, name) => {
  const res = await api(users.leader, "DELETE", `${base(p)}/members/${p.memberships[name].id}`);
  assert.equal(res.status, 200);
};

// ============================== P1: verification weight ==============================
rule("P1", "a teammate-confirmed task carries full weight", async () => {
  const p = await createProject(users);
  const confirmed = await createTask(p, { assignee_ids: [users.member.id] });
  await createTask(p, { assignee_ids: [users.member2.id] });
  assert.equal((await api(users.leader, "POST", `${base(p)}/tasks/${confirmed.id}/confirm`)).status, 200);
  // confirmed 4 × 1.0 = 4.0, self-reported 4 × 0.7 = 2.8  ->  4/6.8, 2.8/6.8
  assert.deepEqual(shares(await report(p), ["member", "member2"]), { member: 58.82, member2: 41.18 });
});
rule("P1", "unconfirmed, unlinked work stays discounted", async () => {
  const p = await createProject(users);
  await createTask(p, { assignee_ids: [users.member.id] });
  await createTask(p, { assignee_ids: [users.member2.id] });
  const r = await report(p);
  assert.deepEqual(shares(r, ["member", "member2"]), { member: 50, member2: 50 });
  assert.deepEqual(r.scoring_logic.tasks.map((t) => t.verification), ["self_reported", "self_reported"]);
});

// ============================== P2: departed members ==============================
rule("P2", "a departed member's split share is not transferred (one category)", async () => {
  const p = await createProject(users);
  const t = await createTask(p, { assignee_ids: [users.member.id, users.member2.id], split: { [users.member.id]: 30, [users.member2.id]: 70 } });
  await createTask(p, { assignee_ids: [users.leader.id] });
  // values: member .84, member2 1.96, leader 2.8
  assert.deepEqual(shares(await report(p), ["member", "member2", "leader"]), { member: 15, member2: 35, leader: 50 });
  await removeMember(p, "member2");
  const after = await report(p);
  // .84 and 2.8 over 3.64. The 1.96 belongs to nobody.
  assert.deepEqual(shares(after, ["member", "leader"]), { member: 23.08, leader: 76.92 });
  assert.equal(after.member_results.find((m) => m.userId === users.member.id).taskPoints, 0.6);
  const snap = after.scoring_logic.tasks.find((x) => x.id === t.id);
  assert.equal(snap.assignees.find((a) => a.userId === users.member2.id).share, 70);
});
rule("P2", "the uncredited share is stated in the report", async () => {
  const p = await createProject(users);
  await createTask(p, { assignee_ids: [users.member.id, users.member2.id], split: { [users.member.id]: 30, [users.member2.id]: 70 } });
  await createTask(p, { assignee_ids: [users.leader.id] });
  await removeMember(p, "member2");
  const r = await report(p);
  // 1.96 of 5.6 = 35% of all scored work
  assert.equal(r.scoring_logic.formerMemberShare, 35);
  assert.equal(r.scoring_logic.tasks.flatMap((t) => t.assignees).find((a) => a.userId === users.member2.id).former, true);
  assert.ok(r.scoring_logic.integrity.some((c) => c.id === "former_members"));
});
rule("P2", "no transfer across categories with different weights", async () => {
  const p = await createProject(users);
  await createTask(p, { assignee_ids: [users.member.id, users.member2.id], split: { [users.member.id]: 30, [users.member2.id]: 70 } });
  await createTask(p, { assignee_ids: [users.leader.id], category: "design" });
  await removeMember(p, "member2");
  // member .3 × .3 = .09, leader .2 × 1 = .2  ->  .09/.29, .2/.29
  assert.deepEqual(shares(await report(p), ["member", "leader"]), { member: 31.03, leader: 68.97 });
});
rule("P2", "a departed sole assignee's task goes to nobody", async () => {
  const p = await createProject(users);
  await createTask(p, { assignee_ids: [users.member2.id] });
  await createTask(p, { assignee_ids: [users.member.id] });
  await createTask(p, { assignee_ids: [users.leader.id], category: "design" });
  await removeMember(p, "member2");
  // member .3 × .5 = .15, leader .2  ->  .15/.35, .2/.35
  assert.deepEqual(shares(await report(p), ["member", "leader"]), { member: 42.86, leader: 57.14 });
});
rule("P2", "a commit on a shared task keeps the agreed split after departure", async () => {
  const p = await createProject(users);
  const t = await createTask(p, { assignee_ids: [users.member.id, users.member2.id], split: { [users.member.id]: 30, [users.member2.id]: 70 } });
  await insert("evidence_items", evidenceRow(p, { actor_id: users.member.id, summary: `APP-${t.number} work` }));
  await createTask(p, { assignee_ids: [users.leader.id], category: "design" });
  await removeMember(p, "member2");
  // development: task 4.0 (GitHub-linked) + commit 1.0, member gets 30% = .3  ->  .09 against .2
  assert.deepEqual(shares(await report(p), ["member", "leader"]), { member: 31.03, leader: 68.97 });
});

// ============================== P3: reviewers are not scored ==============================
async function reviewerProject(withReviewer) {
  const p = await createProject(users);
  await insert("evidence_items", evidenceRow(p, { actor_id: users.member.id }));
  await insert("evidence_items", evidenceRow(p, { actor_id: users.member2.id, category: "coordination_review", source: "github_review" }));
  if (withReviewer) {
    await insert("evidence_items", Array.from({ length: 9 }, () =>
      evidenceRow(p, { actor_id: users.reviewer.id, category: "coordination_review", source: "github_review" })));
  }
  return p;
}
rule("P3", "reviewer activity does not change scored members' shares", async () => {
  // member .3, member2 .1  ->  75 / 25, with or without the reviewer
  assert.deepEqual(shares(await report(await reviewerProject(false)), ["member", "member2"]), { member: 75, member2: 25 });
  assert.deepEqual(shares(await report(await reviewerProject(true)), ["member", "member2"]), { member: 75, member2: 25 });
});
rule("P3", "reviewer activity stays visible and is labelled as not scored", async () => {
  const p = await reviewerProject(true);
  const r = await report(p);
  assert.equal(r.member_results.some((m) => m.userId === users.reviewer.id), false);
  assert.equal(r.scoring_logic.counts.reviewerItems, 9);
  assert.equal(r.scoring_logic.counts.githubItems, 11);
  assert.ok(r.scoring_logic.integrity.some((c) => c.id === "reviewers"));
  const page = await api(users.leader, "GET", base(p));
  assert.equal(page.data.evidence.filter((e) => e.resolved_actor_id === users.reviewer.id).length, 9);
});
rule("P3", "a reviewer as co-author takes nothing from the author", async () => {
  const p = await createProject(users);
  await insert("evidence_items", evidenceRow(p, { actor_id: users.member.id, metadata: { coAuthors: [{ name: "r", email: users.reviewer.email }] } }));
  await insert("evidence_items", evidenceRow(p, { actor_id: users.member2.id }));
  assert.deepEqual(shares(await report(p), ["member", "member2"]), { member: 50, member2: 50 });
});

// ============================== P4: reopening is deliberate ==============================
const pastMerge = () => new Date(Date.now() - 2 * 86400000).toISOString();

/** A task closed by a merged PR through the real sync endpoint. */
async function syncedDoneTask() {
  const p = await createProject(users);
  await githubIntegration(p);
  const task = await createTask(p, { status: "todo", assignee_ids: [users.member.id] });
  const pull = ghPull(1, `closes APP-${task.number}`, { mergedAt: pastMerge() });
  setGithub(p.repo, { pulls: [pull] });
  assert.equal((await sync(p)).status, 200);
  assert.equal((await reload("tasks", task.id)).status, "done", "first sync did not close the task");
  return { p, task, pull };
}
const sync = (p) => api(users.leader, "POST", `${base(p)}/sync`);
const move = async (p, task, status) => {
  const res = await api(users.member, "PATCH", `${base(p)}/tasks/${task.id}`, { status });
  assert.equal(res.status, 200);
};
/** Database time of the latest manual status change, so "later" events don't depend on host clocks. */
async function afterReopen(task, offsetMs = 1000) {
  const rows = env.ok(await service.from("audit_events").select("created_at")
    .eq("object_id", task.id).eq("action", "task.status_changed").order("created_at", { ascending: false }).limit(1), "audit");
  return new Date(Date.parse(rows[0].created_at) + offsetMs).toISOString();
}

rule("P4", "replaying the old merge does not close a reopened task", async () => {
  const { p, task } = await syncedDoneTask();
  await move(p, task, "in_progress");
  assert.equal((await sync(p)).status, 200);
  assert.equal((await reload("tasks", task.id)).status, "in_progress");
});
rule("P4", "a task moved back to To do is not restarted by old commits", async () => {
  const { p, task, pull } = await syncedDoneTask();
  setGithub(p.repo, { pulls: [pull], commits: [ghCommit(`old-${task.number}`, `APP-${task.number} first pass`, { date: pastMerge() })] });
  await sync(p);
  await move(p, task, "todo");
  await sync(p);
  assert.equal((await reload("tasks", task.id)).status, "todo");
});
rule("P4", "a redelivered merge webhook does not close a reopened task", async () => {
  const { p, task, pull } = await syncedDoneTask();
  await move(p, task, "in_progress");
  const res = await webhook("pull_request", { repository: { full_name: p.repo }, pull_request: { ...pull, merged: true } });
  assert.equal(res.status, 200);
  assert.equal((await reload("tasks", task.id)).status, "in_progress");
});
rule("P4", "a new merge after reopening closes the task again", async () => {
  const { p, task, pull } = await syncedDoneTask();
  await move(p, task, "in_progress");
  const fresh = ghPull(2, `fixes APP-${task.number} properly`, { mergedAt: await afterReopen(task) });
  setGithub(p.repo, { pulls: [fresh, pull] });
  assert.equal((await sync(p)).status, 200);
  const row = await reload("tasks", task.id);
  assert.equal(row.status, "done");
  assert.equal(Date.parse(row.completed_at), Date.parse(fresh.merged_at));
});
rule("P4", "a new commit after moving to To do starts the task again", async () => {
  const { p, task, pull } = await syncedDoneTask();
  await move(p, task, "todo");
  const commit = ghCommit(`new-${task.number}`, `APP-${task.number} follow up`, { date: await afterReopen(task) });
  setGithub(p.repo, { pulls: [pull], commits: [commit] });
  await sync(p);
  assert.equal((await reload("tasks", task.id)).status, "in_progress");
});

// ============================== P5: reviewers are read-only ==============================
rule("P5", "a reviewer's sync is refused and nothing is fetched or written", async () => {
  const p = await createProject(users);
  await githubIntegration(p);
  await createTask(p, { status: "todo", assignee_ids: [users.member.id] });
  setGithub(p.repo, { commits: [ghCommit("p5", "APP-1 work")] });
  const before = await snapshot([p]);
  const res = await api(users.reviewer, "POST", `${base(p)}/sync`);
  assert.equal(res.status, 403);
  assert.deepEqual(await snapshot([p]), before);
});

// ============================== P6: sync failures ==============================
const commits = (n, tag) => Array.from({ length: n }, (_, i) => ghCommit(`${tag}-${String(i).padStart(4, "0")}`, `work ${tag} ${i}`));
const integrationOf = async (p) => (await rowsOf("integrations", p))[0];

async function failingFetch(fail) {
  const p = await createProject(users);
  await githubIntegration(p);
  const data = { commits: commits(3, p.marker), pulls: [ghPull(1, "one")], issues: [] };
  setGithub(p.repo, { ...data, fail });
  const res = await sync(p);
  assert.equal(res.status, 502, `sync returned ${res.status}: ${res.data?.message || res.data?.error}`);
  assert.equal((await rowsOf("evidence_items", p)).length, 0, "partial results were saved");
  const integration = await integrationOf(p);
  assert.equal(integration.status, "error");
  assert.ok(integration.error_message);
  assert.equal(integration.last_synced_at, null);
  setGithub(p.repo, data);
  assert.equal((await sync(p)).status, 200, "retry failed");
  assert.equal((await rowsOf("evidence_items", p)).length, 4);
  assert.equal((await integrationOf(p)).status, "active");
}
rule("P6", "a total GitHub failure is reported and can be retried", () => failingFetch("all"));
rule("P6", "a failure fetching only commits is reported", () => failingFetch(["commits"]));
rule("P6", "a failure fetching only issues is reported", () => failingFetch(["issues"]));
rule("P6", "a failure fetching only reviews is reported", () => failingFetch(["reviews"]));
rule("P6", "an empty repository is not treated as a failure", async () => {
  const p = await createProject(users);
  await githubIntegration(p);
  setGithub(p.repo, { fail: ["commits"], failStatus: 409 });
  const res = await sync(p);
  assert.equal(res.status, 200);
  assert.equal(res.data.synced, 0);
});

/** Makes the database reject matching writes, to simulate a mid-sync failure. */
async function withDbFailure(table, operation, condition, fn) {
  psql(`create or replace function test_reject() returns trigger language plpgsql as $$ begin
          if ${condition} then raise exception 'injected test failure'; end if; return new; end $$;
        create trigger test_reject_trigger before ${operation} on ${table} for each row execute function test_reject();`);
  try { return await fn(); } finally {
    psql(`drop trigger test_reject_trigger on ${table}; drop function test_reject();`);
  }
}

rule("P6", "partially saved results are reported and a retry completes without duplicates", async () => {
  const p = await createProject(users);
  await githubIntegration(p);
  const list = commits(450, p.marker);
  list[300].commit.message = "poison row";
  setGithub(p.repo, { commits: list });
  const res = await withDbFailure("evidence_items", "insert", "new.summary = 'poison row'", () => sync(p));
  assert.ok(res.status >= 500, `sync returned ${res.status}`);
  assert.equal(res.data.partial, true);
  assert.equal(res.data.saved.newItems, (await rowsOf("evidence_items", p)).length);
  assert.equal(res.data.saved.newItems, 200);
  assert.equal((await integrationOf(p)).status, "error");
  assert.equal((await sync(p)).status, 200);
  const rows = await rowsOf("evidence_items", p);
  assert.equal(rows.length, 450);
  assert.equal(new Set(rows.map((r) => r.source_id)).size, 450);
});
rule("P6", "a failed task update is not reported as success", async () => {
  const p = await createProject(users);
  await githubIntegration(p);
  const task = await createTask(p, { status: "todo", assignee_ids: [users.member.id] });
  setGithub(p.repo, { commits: [ghCommit(`auto-${p.marker}`, `APP-${task.number} start`)] });
  const res = await withDbFailure("tasks", "update", `new.id = '${task.id}'`, () => sync(p));
  assert.ok(res.status >= 500, `sync returned ${res.status}`);
  assert.equal(res.data.partial, true);
  assert.equal((await reload("tasks", task.id)).status, "todo");
  assert.equal((await sync(p)).status, 200);
  assert.equal((await reload("tasks", task.id)).status, "in_progress");
});
rule("P6", "a webhook that cannot save returns an error and can be redelivered", async () => {
  const p = await createProject(users);
  await githubIntegration(p);
  const payload = { repository: { full_name: p.repo }, pull_request: ghPull(9, "poison pr") };
  const res = await withDbFailure("evidence_items", "insert", "new.summary = 'poison pr'", () => webhook("pull_request", payload));
  assert.ok(res.status >= 500, `webhook returned ${res.status}`);
  assert.equal((await webhook("pull_request", payload)).status, 200);
  assert.equal((await rowsOf("evidence_items", p)).length, 1);
});
rule("P6", "webhooks are still ingested after a failed manual sync", async () => {
  const p = await createProject(users);
  await githubIntegration(p, { status: "error", error_message: "earlier failure" });
  assert.equal((await webhook("pull_request", { repository: { full_name: p.repo }, pull_request: ghPull(3, "later") })).status, 200);
  assert.equal((await rowsOf("evidence_items", p)).length, 1);
});

// ============================== P7: confirmations ==============================
async function confirmedTask() {
  const p = await createProject(users);
  const task = await createTask(p, {
    assignee_ids: [users.member.id, users.member2.id], confirmed_by: [users.leader.id],
    title: "Original title", description: "Original description", link: "https://example.test/a",
    due_date: "2030-01-01", size: "M",
  });
  return { p, task };
}
const patch = async (p, task, body, actor = users.member) => {
  const res = await api(actor, "PATCH", `${base(p)}/tasks/${task.id}`, body);
  assert.equal(res.status, 200, JSON.stringify(res.data));
};
const MATERIAL = [
  ["an assignee is removed", () => ({ assigneeIds: [users.member.id] }), () => users.leader],
  ["the confirmer becomes the assignee", () => ({ assigneeIds: [users.leader.id] }), () => users.leader],
  ["the size changes", () => ({ size: "L" }), () => users.leader],
  ["the category changes", () => ({ category: "design" }), () => users.leader],
  ["the title changes", () => ({ title: "Different work" }), () => users.member],
  ["the description changes", () => ({ description: "Different description" }), () => users.member],
  ["the link changes", () => ({ link: "https://example.test/b" }), () => users.member],
];
for (const [name, body, actor] of MATERIAL) {
  rule("P7", `confirmation is cleared when ${name}`, async () => {
    const { p, task } = await confirmedTask();
    await patch(p, task, body(), actor());
    assert.deepEqual((await reload("tasks", task.id)).confirmed_by, []);
  });
}
const HARMLESS = [
  ["the card is reordered", () => ({ position: 42 })],
  ["the due date changes", () => ({ dueDate: "2031-05-05" })],
  ["an unchanged form is saved again", () => ({
    title: "Original title", description: "  Original description  ", size: "M", category: "development",
    link: "https://example.test/a", dueDate: "2030-01-01", status: "done", assigneeIds: [users.member2.id, users.member.id],
  })],
];
for (const [name, body] of HARMLESS) {
  rule("P7", `confirmation is kept when ${name}`, async () => {
    const { p, task } = await confirmedTask();
    await patch(p, task, body());
    assert.deepEqual((await reload("tasks", task.id)).confirmed_by, [users.leader.id]);
  });
}
const split = (actor, p, task, body) => api(actor, "POST", `${base(p)}/tasks/${task.id}/split`, body);
rule("P7", "confirmation is cleared when the leader changes the split", async () => {
  const { p, task } = await confirmedTask();
  await split(users.leader, p, task, { action: "propose", split: { [users.member.id]: 80, [users.member2.id]: 20 } });
  assert.deepEqual((await reload("tasks", task.id)).confirmed_by, []);
});
rule("P7", "confirmation is kept while a split is only proposed, then cleared on approval", async () => {
  const { p, task } = await confirmedTask();
  await split(users.member, p, task, { action: "propose", split: { [users.member.id]: 80, [users.member2.id]: 20 } });
  assert.deepEqual((await reload("tasks", task.id)).confirmed_by, [users.leader.id]);
  await split(users.member2, p, task, { action: "approve" });
  const row = await reload("tasks", task.id);
  assert.equal(row.split[users.member.id], 80);
  assert.deepEqual(row.confirmed_by, []);
});
rule("P7", "confirmation is kept when the split is set to the current equal split", async () => {
  const { p, task } = await confirmedTask();
  await split(users.leader, p, task, { action: "propose", split: { [users.member.id]: 50, [users.member2.id]: 50 } });
  assert.deepEqual((await reload("tasks", task.id)).confirmed_by, [users.leader.id]);
});
rule("P7", "a new assignee's work is reported as self-reported", async () => {
  const p = await createProject(users);
  const task = await createTask(p, { assignee_ids: [users.member2.id], confirmed_by: [users.leader.id] });
  await patch(p, task, { assigneeIds: [users.member.id] }, users.leader);
  assert.equal((await report(p)).scoring_logic.tasks[0].verification, "self_reported");
});

// ============================== P8: one canonical weight ==============================
const CANONICAL = ["source", "source_id", "source_url", "event_type", "actor_id", "actor_username", "actor_email", "summary",
  "description", "category", "work_type", "base_weight", "impact_factor", "metadata", "timestamp"];
const canonical = (row) => Object.fromEntries(CANONICAL.map((k) => [k, row[k]]));

async function pushScenario(message, parents, order) {
  const p = await createProject(users);
  await githubIntegration(p);
  const sha = `p8-${p.marker}`;
  setGithub(p.repo, { commits: [ghCommit(sha, message, { parents, email: users.member.email })] });
  const push = () => webhook("push", {
    repository: { full_name: p.repo }, after: sha,
    commits: [{ id: sha, message, timestamp: new Date().toISOString(), url: `https://github.com/audit/repo/commit/${sha}`, author: { name: "dev", email: users.member.email } }],
  });
  const snapshots = [];
  for (const step of order) {
    const res = step === "webhook" ? await push() : await sync(p);
    assert.equal(res.status, 200, `${step} returned ${res.status}`);
    const rows = await rowsOf("evidence_items", p);
    assert.equal(rows.length, 1);
    snapshots.push(canonical(rows[0]));
  }
  return snapshots;
}
for (const order of [["webhook", "sync"], ["sync", "webhook"]]) {
  rule("P8", `merge commit is weighted 0.2 and stays identical: ${order.join(" then ")}`, async () => {
    const [first, second] = await pushScenario("Integrate the feature", 2, order);
    assert.equal(first.base_weight, 0.2);
    assert.equal(first.metadata.isMerge, true);
    assert.deepEqual(second, first);
  });
  rule("P8", `ordinary commit titled like a merge keeps weight 1.0: ${order.join(" then ")}`, async () => {
    const [first, second] = await pushScenario("Merge branch 'x' by hand", 1, order);
    assert.equal(first.base_weight, 1);
    assert.deepEqual(second, first);
  });
}
rule("P8", "a previously stored wrong weight is corrected by the next sync", async () => {
  const p = await createProject(users);
  await githubIntegration(p);
  const sha = `legacy-${p.marker}`;
  await insert("evidence_items", evidenceRow(p, { source_id: sha, base_weight: 1, metadata: { sha, isMerge: false } }));
  setGithub(p.repo, { commits: [ghCommit(sha, "Integrate", { parents: 2 })] });
  assert.equal((await sync(p)).status, 200);
  const rows = await rowsOf("evidence_items", p);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].base_weight, 0.2);
  assert.equal(rows[0].metadata.isMerge, true);
});
rule("P8", "if commit details cannot be fetched the webhook saves nothing and reports failure", async () => {
  const p = await createProject(users);
  await githubIntegration(p);
  const payload = { repository: { full_name: p.repo }, after: "zz", commits: [{ id: "zz", message: "m", author: {} }] };
  setGithub(p.repo, { fail: "all" });
  assert.equal((await webhook("push", payload)).status, 502);
  assert.equal((await rowsOf("evidence_items", p)).length, 0);
  setGithub(p.repo, { commits: [ghCommit("zz", "m")] });
  assert.equal((await webhook("push", payload)).status, 200);
  assert.equal((await rowsOf("evidence_items", p)).length, 1);
});
rule("P8", "a stale PR webhook cannot undo a recorded merge", async () => {
  const p = await createProject(users);
  await githubIntegration(p);
  const merged = ghPull(5, "feature", { mergedAt: pastMerge() });
  setGithub(p.repo, { pulls: [merged] });
  await sync(p);
  const before = canonical((await rowsOf("evidence_items", p))[0]);
  const stale = { ...merged, state: "open", merged_at: null, merged: false };
  assert.equal((await webhook("pull_request", { repository: { full_name: p.repo }, pull_request: stale })).status, 200);
  const after = canonical((await rowsOf("evidence_items", p))[0]);
  assert.equal(after.metadata.merged, true);
  assert.deepEqual(after, before);
});
rule("P8", "a review is identical from webhook and sync", async () => {
  const review = { id: 777, state: "APPROVED", body: "Looks right", submitted_at: pastMerge(), user: { login: "dev" }, html_url: "https://github.com/audit/repo/pull/6#r" };
  const pull = ghPull(6, "reviewed");
  const run = async (order) => {
    const p = await createProject(users);
    await githubIntegration(p);
    setGithub(p.repo, { pulls: [pull], reviews: { 6: [review] } });
    if (order === "webhook") {
      await webhook("pull_request_review", { repository: { full_name: p.repo }, pull_request: pull, review: { ...review, state: "approved" } });
    } else await sync(p);
    return canonical((await rowsOf("evidence_items", p)).find((r) => r.source === "github_review"));
  };
  assert.deepEqual(await run("webhook"), await run("sync"));
});

rule("P8", "syncing unchanged GitHub data rewrites nothing", async () => {
  const p = await createProject(users);
  await githubIntegration(p);
  setGithub(p.repo, {
    commits: [ghCommit(`idem-${p.marker}`, "feat: x\n\nCo-authored-by: m <m@example.test>", { parents: 2 })],
    pulls: [ghPull(1, "feature", { mergedAt: pastMerge(), body: "details" })],
    issues: [{ id: `idem-issue-${p.marker}`, number: 2, title: "bug", body: "b", state: "open", labels: [{ name: "bug" }], comments: 1,
      user: { login: "dev" }, created_at: pastMerge(), html_url: "https://github.com/audit/repo/issues/2" }],
    reviews: { 1: [{ id: `idem-review-${p.marker}`, state: "APPROVED", body: "ok", submitted_at: pastMerge(), user: { login: "dev" } }] },
  });
  assert.equal((await sync(p)).status, 200);
  const first = await rowsOf("evidence_items", p);
  assert.equal((await sync(p)).status, 200);
  assert.equal(first.length, 4);
  // updated_at is maintained by a database trigger, so any rewrite would show
  assert.deepEqual(await rowsOf("evidence_items", p), first);
});
