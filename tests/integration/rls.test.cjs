// Direct database access with the public anon key and with a signed-in user's token.
// The design is deny-all for both browser roles. Effects are checked with the
// service role, because RLS can answer with an empty result instead of an error.
// Every insert payload is first proven valid by inserting it with the service role.

const test = require("node:test");
const assert = require("node:assert/strict");
const { createClient } = require("@supabase/supabase-js");
const env = require("./lib/env.cjs");
const { service, insert, createProject, createTask, evidenceRow, selectAll, TABLES } = env;

const results = [];
const users = {};
let project;
const rows = {};

test.before(async () => {
  for (const n of ["leader", "member", "member2", "reviewer", "outsider"]) users[n] = await env.createUser(n);
  project = await createProject(users);
  const p = project;
  rows.workspaces = p.workspace;
  rows.memberships = p.memberships.leader;
  rows.tasks = await createTask(p, { assignee_ids: [users.member.id] });
  rows.evidence_items = await insert("evidence_items", evidenceRow(p));
  rows.integrations = await env.githubIntegration(p, { credential_ref: "synthetic-credential" });
  rows.manual_evidence = await insert("manual_evidence", { workspace_id: p.id, submitted_by: users.member.id, title: "t", description: "d", start_date: new Date().toISOString(), category: "design", work_type: "original" });
  rows.reports = await insert("reports", { workspace_id: p.id, version: 1 });
  rows.disputes = await insert("disputes", { workspace_id: p.id, created_by: users.member.id, type: "score", reason: "r", requested_change: "c" });
  rows.audit_events = await insert("audit_events", { actor_id: users.leader.id, workspace_id: p.id, action: "a", object_type: "task" });
  rows.notifications = await insert("notifications", { user_id: users.leader.id, workspace_id: p.id, type: "invitation", title: "t", message: "m" });
});

test.after(() => {
  const passed = results.filter((r) => r.pass).length;
  env.writeResults("rls-results.json", { executed: results.length, passed, failed: results.length - passed, cases: results });
});

const column = (table) => (table === "workspaces" ? "id" : "workspace_id");
const current = (table) => selectAll(table, column(table), project.id);

const NEW_ROW = {
  workspaces: () => ({ name: "intruder", start_date: "2026-01-01", end_date: "2026-02-01" }),
  memberships: () => ({ workspace_id: project.id, user_id: users.outsider.id, role: "leader" }),
  integrations: () => ({ workspace_id: project.id, provider: "github" }),
  evidence_items: () => evidenceRow(project),
  manual_evidence: () => ({ workspace_id: project.id, submitted_by: users.leader.id, title: "t", description: "d", start_date: "2026-01-01", category: "design", work_type: "original" }),
  reports: () => ({ workspace_id: project.id, version: 500 + Math.floor(Math.random() * 1e6) }),
  disputes: () => ({ workspace_id: project.id, created_by: users.leader.id, type: "score", reason: "r", requested_change: "c" }),
  audit_events: () => ({ workspace_id: project.id, actor_id: users.leader.id, action: "forged", object_type: "task" }),
  notifications: () => ({ workspace_id: project.id, user_id: users.leader.id, type: "invitation", title: "t", message: "m" }),
  tasks: () => ({ workspace_id: project.id, title: "intruder" }),
};
const UPDATE = {
  workspaces: { name: "changed" }, memberships: { role: "reviewer" }, integrations: { credential_ref: "stolen" },
  evidence_items: { summary: "changed" }, manual_evidence: { title: "changed" }, reports: { limitations: "changed" },
  disputes: { reason: "changed" }, audit_events: { action: "changed" }, notifications: { title: "changed" }, tasks: { title: "changed" },
};

function clientFor(role) {
  if (role === "anon") return env.anonClient();
  return createClient(env.SUPABASE_URL, env.ANON_KEY, {
    auth: { persistSession: false, autoRefreshToken: false },
    global: { headers: { Authorization: `Bearer ${users.leader.accessToken}` } },
  });
}

function record(name, fn) {
  test(name, async () => {
    let error = null;
    try { await fn(); } catch (err) { error = err; }
    results.push({ case: name, pass: !error, problems: error ? [error.message.split("\n")[0]] : [] });
    if (error) throw error;
  });
}

// "authenticated" uses the project leader's token: the most privileged browser user.
for (const role of ["anon", "authenticated"]) {
  for (const table of TABLES) {
    record(`${role} cannot SELECT ${table}`, async () => {
      assert.ok((await current(table)).length > 0, "control: rows exist");
      const { data } = await clientFor(role).from(table).select("*");
      assert.equal((data || []).length, 0);
    });
    record(`${role} cannot INSERT ${table}`, async () => {
      const control = await service.from(table).insert(NEW_ROW[table]()).select("id").single();
      assert.equal(control.error, null, `control payload invalid: ${control.error?.message}`);
      await service.from(table).delete().eq("id", control.data.id);
      const before = (await selectAll(table)).length;
      const { error } = await clientFor(role).from(table).insert(NEW_ROW[table]());
      assert.ok(error, "insert was accepted");
      assert.equal((await selectAll(table)).length, before);
    });
    record(`${role} cannot UPDATE ${table}`, async () => {
      const before = await current(table);
      await clientFor(role).from(table).update(UPDATE[table]).eq("id", rows[table].id);
      assert.deepEqual(await current(table), before);
    });
    record(`${role} cannot DELETE ${table}`, async () => {
      const before = await current(table);
      await clientFor(role).from(table).delete().eq("id", rows[table].id);
      assert.deepEqual(await current(table), before);
    });
  }
}

// The invite lookup function is for the server only (migration 20261225_restrict_invite_lookup).
for (const role of ["anon", "authenticated"]) {
  record(`${role} cannot call the invite lookup function directly`, async () => {
    const token = require("node:crypto").randomUUID();
    await insert("memberships", {
      workspace_id: project.id, user_id: null, role: "member", invitation_state: "pending",
      invitation_token: token, invitation_expires_at: new Date(Date.now() + 86400000).toISOString(),
    });
    // Control: the token is valid, so a denial below is due to permissions
    const control = await service.rpc("get_invite_by_token", { p_token: token });
    assert.equal(control.error, null);
    assert.equal(control.data?.workspace_id, project.id);

    const before = await current("memberships");
    const { data, error } = await clientFor(role).rpc("get_invite_by_token", { p_token: token });
    const fullEmailReturned = JSON.stringify(data ?? null).includes(users.leader.email);
    env.writeResults(`rpc-${role}.json`, { role, errorCode: error?.code ?? null, dataReturned: data != null, fullEmailReturned });
    assert.equal(error?.code, "42501", "expected permission denied");
    assert.equal(data, null);
    assert.equal(fullEmailReturned, false);
    assert.deepEqual(await current("memberships"), before);
  });
}
