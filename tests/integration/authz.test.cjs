// Role × endpoint matrix over the real Next.js server, real sessions and a real database.
// Expected results come from the product rules (below), not from the route code:
//   read   : any accepted member, including reviewers
//   edit   : leader and member. Reviewers are read-only and cannot change anything.
//   leader : leader only
// A denied request must change no rows and reveal none of the project's content.

const test = require("node:test");
const assert = require("node:assert/strict");
const env = require("./lib/env.cjs");
const { api, insert, createProject, createTask, evidenceRow, githubIntegration, setGithub, ghCommit, snapshot } = env;

const PROJECT_ACTORS = ["anonymous", "outsider", "otherLeader", "reviewer", "member", "leader"];
const ALLOWED = { read: ["reviewer", "member", "leader"], edit: ["member", "leader"], leader: ["leader"] };

const results = [];
const users = {};
let other;

test.before(async () => {
  for (const n of ["leader", "member", "member2", "reviewer", "outsider", "otherLeader"]) users[n] = await env.createUser(n);
  other = await createProject({ leader: users.otherLeader });
});

test.after(() => env.writeResults("authz-results.json", summarize()));

function summarize() {
  const passed = results.filter((r) => r.pass).length;
  return { executed: results.length, passed, failed: results.length - passed, cases: results };
}

/** A fresh project holding one of each object the endpoints act on. */
async function fixture(actorName) {
  const p = await createProject(users);
  const actor = users[actorName] || users.outsider;
  const { member, member2, leader, reviewer } = users;
  p.openTask = await createTask(p, { status: "todo", assignee_ids: [member.id, member2.id], created_by: member.id });
  p.ownOpenTask = await createTask(p, { status: "todo", assignee_ids: [member.id], created_by: member.id });
  p.doneTask = await createTask(p, { assignee_ids: [member2.id], confirmed_by: [member.id, leader.id, reviewer.id], created_by: leader.id });
  p.unconfirmedTask = await createTask(p, { assignee_ids: [member2.id], created_by: leader.id });
  p.manual = await insert("evidence_items", evidenceRow(p, { source: "manual", actor_id: member2.id, verification_state: "manual_submitted", event_type: "manual" }));
  p.integration = await githubIntegration(p);
  p.report = await insert("reports", { workspace_id: p.id, version: 1, status: "provisional", member_results: [], scoring_logic: { tasks: [] } });
  p.dispute = await insert("disputes", { workspace_id: p.id, created_by: member.id, type: "score", reason: `${p.marker} reason`, requested_change: "change it" });
  p.ownDispute = await insert("disputes", { workspace_id: p.id, created_by: actor.id, type: "score", reason: `${p.marker} own`, requested_change: "change it" });
  p.invite = await insert("memberships", {
    workspace_id: p.id, user_id: null, role: "member", invitation_state: "pending",
    invitation_token: crypto.randomUUID(), invitation_expires_at: new Date(Date.now() + 86400000).toISOString(), joined_at: null,
  });
  setGithub(p.repo, { commits: [ghCommit(`sha-${p.marker}`, "feat: synthetic work")], pulls: [], issues: [] });
  return p;
}

const base = (p) => `/api/workspaces/${p.id}`;
const changed = (table) => (before, after) => JSON.stringify(before[table]) !== JSON.stringify(after[table]);

// [name, class, method, path(p), body(p), effect(before, after)]; effect omitted = read, no rows may change.
const ENDPOINTS = [
  ["GET workspace", "read", "GET", base],
  ["PUT workspace settings", "leader", "PUT", base, () => ({ name: "renamed" }), changed("workspaces")],
  ["PUT workspace brief", "edit", "PUT", base, () => ({ project_brief: "a new brief" }), changed("workspaces")],
  ["DELETE workspace", "leader", "DELETE", base, null, (b, a) => a.workspaces.length === b.workspaces.length - 1],
  ["GET tasks", "read", "GET", (p) => `${base(p)}/tasks`],
  ["POST tasks", "edit", "POST", (p) => `${base(p)}/tasks`, () => ({ title: "new" }), (b, a) => a.tasks.length === b.tasks.length + 1],
  ["PATCH task", "edit", "PATCH", (p) => `${base(p)}/tasks/${p.openTask.id}`, () => ({ title: "edited" }), changed("tasks")],
  ["DELETE task (creator or leader)", "edit", "DELETE", (p) => `${base(p)}/tasks/${p.ownOpenTask.id}`, null, (b, a) => a.tasks.length === b.tasks.length - 1],
  ["POST task split", "edit", "POST", (p) => `${base(p)}/tasks/${p.openTask.id}/split`, () => ({ action: "propose", split: { [users.member.id]: 70, [users.member2.id]: 30 } }), changed("tasks")],
  ["POST task confirm", "edit", "POST", (p) => `${base(p)}/tasks/${p.unconfirmedTask.id}/confirm`, null, changed("tasks")],
  ["DELETE task confirm", "edit", "DELETE", (p) => `${base(p)}/tasks/${p.doneTask.id}/confirm`, null, changed("tasks")],
  ["GET task history", "read", "GET", (p) => `${base(p)}/tasks/${p.openTask.id}/history`],
  ["GET members", "read", "GET", (p) => `${base(p)}/members`],
  ["DELETE member", "leader", "DELETE", (p) => `${base(p)}/members/${p.memberships.member2.id}`, null, (b, a) => a.memberships.length === b.memberships.length - 1],
  ["POST invite", "leader", "POST", (p) => `${base(p)}/invite`, () => ({ role: "member" }), (b, a) => a.memberships.length === b.memberships.length + 1],
  ["GET reports", "read", "GET", (p) => `${base(p)}/reports`],
  ["POST report", "edit", "POST", (p) => `${base(p)}/reports`, null, (b, a) => a.reports.length === b.reports.length + 1],
  ["GET report", "read", "GET", (p) => `${base(p)}/reports/${p.report.id}`],
  ["PATCH report", "leader", "PATCH", (p) => `${base(p)}/reports/${p.report.id}`, () => ({ summary: "hi" }), changed("reports")],
  ["DELETE report", "leader", "DELETE", (p) => `${base(p)}/reports/${p.report.id}`, null, (b, a) => a.reports.length === 0],
  ["POST publish", "leader", "POST", (p) => `${base(p)}/reports/${p.report.id}/publish`, null, (b, a) => a.reports[0].status === "published"],
  ["POST report summary", "leader", "POST", (p) => `${base(p)}/reports/${p.report.id}/summary`, null, () => true],
  ["GET disputes", "read", "GET", (p) => `${base(p)}/disputes`],
  ["POST dispute", "edit", "POST", (p) => `${base(p)}/disputes`, () => ({ type: "score", reason: "not right", requestedChange: "fix" }), (b, a) => a.disputes.length === b.disputes.length + 1],
  ["PUT dispute resolve", "leader", "PUT", (p) => `${base(p)}/disputes`, (p) => ({ disputeId: p.dispute.id, action: "resolve", note: "agreed" }), changed("disputes")],
  ["PUT dispute withdraw own", "edit", "PUT", (p) => `${base(p)}/disputes`, (p) => ({ disputeId: p.ownDispute.id, action: "withdraw" }), changed("disputes")],
  ["POST evidence confirm", "edit", "POST", (p) => `${base(p)}/evidence/${p.manual.id}/confirm`, null, changed("evidence_items")],
  ["GET integrations", "read", "GET", (p) => `${base(p)}/integrations`],
  ["POST integrations", "leader", "POST", (p) => `${base(p)}/integrations`, (p) => ({ config: { repo: p.repo, token: "synthetic-token" } }), changed("integrations")],
  ["DELETE integration", "leader", "DELETE", (p) => `${base(p)}/integrations/${p.integration.id}`, null, (b, a) => a.integrations.length === 0],
  ["POST sync", "edit", "POST", (p) => `${base(p)}/sync`, null, (b, a) => a.evidence_items.length === b.evidence_items.length + 1],
  ["POST task suggestions", "edit", "POST", (p) => `${base(p)}/tasks/suggest`, () => ({ brief: "A synthetic project brief long enough to use." }), () => true],
  ["GET digest", "read", "GET", (p) => `${base(p)}/digest`],
  // Generates text and stores nothing, so it is classed as a read.
  ["POST digest summary", "read", "POST", (p) => `${base(p)}/digest/summary`, () => ({ days: 7 }), null],
];

for (const [name, kind, method, path, body, effect] of ENDPOINTS) {
  test(`${name} [${kind}]`, async () => {
    const failures = [];
    for (const actorName of PROJECT_ACTORS) {
      const p = await fixture(actorName);
      const before = await snapshot([p]);
      const res = await api(users[actorName], method, path(p), body ? body(p) : undefined);
      const after = await snapshot([p]);

      const allowed = ALLOWED[kind].includes(actorName);
      const expected = actorName === "anonymous" ? "401" : allowed ? "2xx" : "403";
      const problems = [];
      if (expected === "2xx" ? res.status < 200 || res.status > 299 : String(res.status) !== expected) {
        problems.push(`status ${res.status}, expected ${expected}`);
      }
      const rowsChanged = JSON.stringify(before) !== JSON.stringify(after);
      if (!allowed) {
        if (rowsChanged) problems.push("rows changed on a denied request");
        // Reviewers may read project content, so only the invite token is off limits to them.
        const secrets = ALLOWED.read.includes(actorName)
          ? [p.invite.invitation_token]
          : [p.marker, p.invite.invitation_token, users.leader.email, users.member.email];
        if (secrets.some((s) => res.text.includes(s))) problems.push("response exposed restricted content");
      } else {
        if (effect && !effect(before, after)) problems.push("expected change did not happen");
        if (!effect && rowsChanged) problems.push("a read changed rows");
        if (actorName !== "leader" && res.text.includes(p.invite.invitation_token)) problems.push("invite token shown to non-leader");
        if (res.text.includes("credential_ref")) problems.push("stored credential field exposed");
      }
      results.push({ group: "role-matrix", endpoint: name, kind, actor: actorName, status: res.status, expected, pass: problems.length === 0, problems });
      if (problems.length) failures.push(`${actorName}: ${problems.join("; ")}`);
    }
    assert.deepEqual(failures, []);
  });
}

/** One named scenario; the database must be unchanged unless expectChange is true. */
function scenario(group, name, fn) {
  test(`${group}: ${name}`, async () => {
    let error = null;
    try { await fn(); } catch (err) { error = err; }
    results.push({ group, endpoint: name, pass: !error, problems: error ? [error.message.split("\n")[0]] : [] });
    if (error) throw error;
  });
}

async function denied(projects, actor, method, url, body, status) {
  const before = await snapshot(projects);
  const res = await api(actor, method, url, body);
  assert.equal(res.status, status, `${method} ${url} returned ${res.status}`);
  assert.deepEqual(await snapshot(projects), before, "rows changed");
  for (const p of projects.slice(0, 1)) assert.ok(!res.text.includes(p.marker), "response exposed project content");
}

// ---------- A leader of another project uses their own URL with this project's object ids ----------
const SUBSTITUTIONS = [
  ["task PATCH", "PATCH", (p) => `tasks/${p.openTask.id}`, () => ({ title: "x" }), 404],
  ["task DELETE", "DELETE", (p) => `tasks/${p.openTask.id}`, null, 404],
  ["task split", "POST", (p) => `tasks/${p.openTask.id}/split`, () => ({ action: "reject" }), 404],
  ["task confirm", "POST", (p) => `tasks/${p.doneTask.id}/confirm`, null, 404],
  ["task unconfirm", "DELETE", (p) => `tasks/${p.doneTask.id}/confirm`, null, 404],
  ["member DELETE", "DELETE", (p) => `members/${p.memberships.member.id}`, null, 404],
  ["report GET", "GET", (p) => `reports/${p.report.id}`, null, 404],
  ["report PATCH", "PATCH", (p) => `reports/${p.report.id}`, () => ({ summary: "x" }), 404],
  ["report DELETE", "DELETE", (p) => `reports/${p.report.id}`, null, 404],
  ["report publish", "POST", (p) => `reports/${p.report.id}/publish`, null, 404],
  ["report summary", "POST", (p) => `reports/${p.report.id}/summary`, null, 404],
  ["dispute PUT", "PUT", () => "disputes", (p) => ({ disputeId: p.dispute.id, action: "resolve", note: "agreed" }), 404],
  ["evidence confirm", "POST", (p) => `evidence/${p.manual.id}/confirm`, null, 404],
  ["integration DELETE", "DELETE", (p) => `integrations/${p.integration.id}`, null, 404],
];
for (const [name, method, sub, body, status] of SUBSTITUTIONS) {
  scenario("cross-project", `${name} with a foreign id`, async () => {
    const p = await fixture("otherLeader");
    await denied([p, other], users.otherLeader, method, `/api/workspaces/${other.id}/${sub(p)}`, body ? body(p) : undefined, status);
  });
}
scenario("cross-project", "task history with a foreign id returns nothing", async () => {
  const p = await fixture("otherLeader");
  await api(users.leader, "PATCH", `${base(p)}/tasks/${p.openTask.id}`, { title: `${p.marker} renamed` });
  const res = await api(users.otherLeader, "GET", `/api/workspaces/${other.id}/tasks/${p.openTask.id}/history`);
  assert.equal(res.status, 200);
  assert.deepEqual(res.data.events, []);
});
scenario("cross-project", "cannot assign a non-member to a task", async () => {
  const p = await fixture("leader");
  await denied([p, other], users.leader, "PATCH", `${base(p)}/tasks/${p.openTask.id}`, { assigneeIds: [users.otherLeader.id] }, 400);
});

// ---------- Object-level rules ----------
scenario("object-rule", "a member cannot delete someone else's task", async () => {
  const p = await fixture("member");
  await denied([p], users.member, "DELETE", `${base(p)}/tasks/${p.doneTask.id}`, undefined, 403);
});
scenario("object-rule", "a member who is not on a task cannot change its split", async () => {
  const p = await fixture("member");
  const t = await createTask(p, { assignee_ids: [users.leader.id, users.member2.id] });
  await denied([p], users.member, "POST", `${base(p)}/tasks/${t.id}/split`, { action: "propose", split: { [users.leader.id]: 50, [users.member2.id]: 50 } }, 403);
});
scenario("object-rule", "nobody can confirm their own task", async () => {
  const p = await fixture("member2");
  await denied([p], users.member2, "POST", `${base(p)}/tasks/${p.doneTask.id}/confirm`, undefined, 400);
});
scenario("object-rule", "a member cannot withdraw another person's issue", async () => {
  const p = await fixture("member2");
  await denied([p], users.member2, "PUT", `${base(p)}/disputes`, { disputeId: p.dispute.id, action: "withdraw" }, 403);
});
scenario("object-rule", "the leader cannot be removed", async () => {
  const p = await fixture("leader");
  await denied([p], users.leader, "DELETE", `${base(p)}/members/${p.memberships.leader.id}`, undefined, 400);
});

// ---------- Global endpoints (not tied to one project) ----------
scenario("global", "profile and project endpoints reject anonymous callers", async () => {
  const p = await fixture("leader");
  for (const [method, url, body] of [
    ["GET", "/api/user/profile"], ["PUT", "/api/user/profile", { name: "x" }],
    ["GET", "/api/workspaces"], ["POST", "/api/workspaces", { name: "x", startDate: "2026-01-01", endDate: "2026-02-01" }],
    ["POST", `/api/invite/${p.invite.invitation_token}/accept`],
  ]) await denied([p], null, method, url, body, 401);
});
scenario("global", "profile returns only the caller's own data", async () => {
  const res = await api(users.outsider, "GET", "/api/user/profile");
  assert.equal(res.status, 200);
  assert.equal(res.data.profile.id, users.outsider.id);
  assert.ok(!res.text.includes(users.leader.email));
});
scenario("global", "profile update changes only the caller", async () => {
  const res = await api(users.outsider, "PUT", "/api/user/profile", { name: "Renamed Outsider" });
  assert.equal(res.status, 200);
  assert.equal(res.data.profile.id, users.outsider.id);
  const { data } = await env.service.auth.admin.getUserById(users.leader.id);
  assert.equal(data.user.user_metadata.name, "leader");
});
scenario("global", "project list contains only the caller's projects", async () => {
  // Fresh users, so the list is not affected by the hundreds of fixture projects above.
  const own = {};
  for (const n of ["leader", "member", "reviewer", "outsider"]) own[n] = await env.createUser(`list-${n}`);
  const p = await createProject(own);
  await createProject({ leader: own.outsider });
  for (const [name, sees] of [["outsider", false], ["reviewer", true], ["member", true], ["leader", true]]) {
    const res = await api(own[name], "GET", "/api/workspaces");
    assert.equal(res.status, 200);
    assert.equal(res.data.workspaces.some((w) => w.id === p.id), sees, `${name} visibility`);
  }
});
scenario("global", "creating a project makes the caller its leader", async () => {
  const res = await api(users.outsider, "POST", "/api/workspaces", { name: "Fresh", startDate: "2026-01-01", endDate: "2026-02-01" });
  assert.equal(res.status, 201);
  const rows = await env.selectAll("memberships", "workspace_id", res.data.workspace.id);
  assert.deepEqual(rows.map((r) => [r.user_id, r.role]), [[users.outsider.id, "leader"]]);
  await env.service.from("workspaces").delete().eq("id", res.data.workspace.id);
});
scenario("global", "accepting an invite grants exactly the invited role, once", async () => {
  const p = await fixture("leader");
  const guest = await env.createUser("guest");
  const res = await api(guest, "POST", `/api/invite/${p.invite.invitation_token}/accept`);
  assert.equal(res.status, 200);
  const rows = (await env.selectAll("memberships", "workspace_id", p.id)).filter((r) => r.user_id === guest.id);
  assert.deepEqual(rows.map((r) => r.role), ["member"]);
  await denied([p], users.outsider, "POST", `/api/invite/${p.invite.invitation_token}/accept`, undefined, 404);
});
scenario("global", "a reviewer cannot use a member invite to upgrade their role", async () => {
  const p = await fixture("reviewer");
  const before = await snapshot([p]);
  const res = await api(users.reviewer, "POST", `/api/invite/${p.invite.invitation_token}/accept`);
  assert.equal(res.data.alreadyJoined, true);
  assert.deepEqual(await snapshot([p]), before);
});
scenario("global", "an expired invite is rejected", async () => {
  const p = await fixture("leader");
  await env.service.from("memberships").update({ invitation_expires_at: new Date(Date.now() - 1000).toISOString() }).eq("id", p.invite.id);
  await denied([p], users.outsider, "POST", `/api/invite/${p.invite.invitation_token}/accept`, undefined, 404);
});

// ---------- Public endpoints ----------
scenario("public", "invite lookup returns only the fields the invite page shows", async () => {
  const p = await fixture("leader");
  const before = await snapshot([p]);
  for (const actor of [null, users.outsider]) {
    const res = await api(actor, "GET", `/api/invite/${p.invite.invitation_token}`);
    assert.equal(res.status, 200);
    // The email's local part is a deliberate fallback for an inviter without a display name
    assert.deepEqual(res.data, {
      workspace: { id: p.id, name: p.workspace.name },
      inviter: { name: "leader", email: users.leader.email.split("@")[0] },
      role: "member",
      expiresAt: res.data.expiresAt,
    });
    assert.equal(Date.parse(res.data.expiresAt), Date.parse(p.invite.invitation_expires_at));
    for (const hidden of [users.leader.email, "@", users.leader.id, p.invite.id, users.member.email.split("@")[0]]) {
      assert.ok(!res.text.includes(hidden), `response contains ${hidden === "@" ? "an @" : "a hidden value"}`);
    }
  }
  assert.deepEqual(await snapshot([p]), before);
  assert.equal((await api(null, "GET", `/api/invite/${crypto.randomUUID()}`)).status, 404);
  assert.equal((await api(null, "GET", "/api/invite/not-a-token")).status, 404);
});
scenario("public", "a reviewer invite can be looked up and accepted as reviewer", async () => {
  const p = await fixture("leader");
  const created = await api(users.leader, "POST", `${base(p)}/invite`, { role: "reviewer" });
  assert.equal(created.status, 201);
  const token = created.data.inviteUrl.split("/invite/")[1];
  const lookup = await api(null, "GET", `/api/invite/${token}`);
  assert.equal(lookup.status, 200);
  assert.equal(lookup.data.role, "reviewer");
  const guest = await env.createUser("reviewer-guest");
  const res = await api(guest, "POST", `/api/invite/${token}/accept`);
  assert.equal(res.status, 200);
  assert.equal(res.data.workspaceId, p.id);
  const rows = (await env.selectAll("memberships", "workspace_id", p.id)).filter((r) => r.user_id === guest.id);
  assert.deepEqual(rows.map((r) => [r.role, r.invitation_state, r.invitation_token]), [["reviewer", "accepted", null]]);
  // A used link no longer resolves
  assert.equal((await api(null, "GET", `/api/invite/${token}`)).status, 404);
  assert.equal((await api(guest, "GET", base(p))).status, 200);
});
scenario("public", "a revoked invite link stops resolving, even after it was opened", async () => {
  const p = await fixture("leader");
  const token = p.invite.invitation_token;
  assert.equal((await api(null, "GET", `/api/invite/${token}`)).status, 200);
  assert.equal((await api(users.leader, "DELETE", `${base(p)}/members/${p.invite.id}`)).status, 200);
  const lookup = await api(null, "GET", `/api/invite/${token}`);
  assert.equal(lookup.status, 404);
  assert.ok(!lookup.text.includes(p.marker), "revoked invite still shows the project");
  const guest = await env.createUser("too-late");
  const before = await snapshot([p]);
  assert.equal((await api(guest, "POST", `/api/invite/${token}/accept`)).status, 404);
  assert.deepEqual(await snapshot([p]), before);
});
scenario("public", "an expired invite can't be looked up", async () => {
  const p = await fixture("leader");
  await env.service.from("memberships").update({ invitation_expires_at: new Date(Date.now() - 1000).toISOString() }).eq("id", p.invite.id);
  assert.equal((await api(null, "GET", `/api/invite/${p.invite.invitation_token}`)).status, 404);
});
scenario("public", "an unpublished report is not public", async () => {
  const p = await fixture("leader");
  await denied([p], null, "GET", `/api/verify/${p.report.id}`, undefined, 404);
});
scenario("public", "a published report is public and contains no email addresses", async () => {
  const p = await fixture("leader");
  assert.equal((await api(users.leader, "POST", `${base(p)}/reports/${p.report.id}/publish`)).status, 200);
  const res = await api(null, "GET", `/api/verify/${p.report.id}`);
  assert.equal(res.status, 200);
  assert.equal(res.data.seal.status, "valid");
  assert.ok(!res.text.includes("@example.test"));
});
scenario("public", "the webhook rejects missing and wrong signatures", async () => {
  const p = await fixture("leader");
  const payload = { repository: { full_name: p.repo }, after: "x", commits: [{ id: "x", message: "m" }] };
  const before = await snapshot([p]);
  assert.equal((await env.webhook("push", payload, { signature: "" })).status, 401);
  assert.equal((await env.webhook("push", payload, { secret: "wrong" })).status, 401);
  assert.deepEqual(await snapshot([p]), before);
});
