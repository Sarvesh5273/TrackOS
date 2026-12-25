// Completeness beyond the database API's per-response row limit (synthetic data).
// Each size records what was observed, so the same file produces both the
// before and after tables.

const test = require("node:test");
const assert = require("node:assert/strict");
const env = require("./lib/env.cjs");
const {
  api, insert, selectAll, createProject, createTask, taskRow, evidenceRow, githubIntegration,
  setGithub, ghCommit, ghPull, service,
} = env;

const SIZES = [500, 999, 1000, 1001, 1500, 3000];
const WORKSPACE_CAP = 2000; // newest items shown on the project page (existing app behaviour)
const results = [];
const users = {};

test.before(async () => {
  for (const n of ["leader", "member", "member2"]) users[n] = await env.createUser(n);
});
test.after(() => {
  const passed = results.filter((r) => r.pass).length;
  env.writeResults("pagination-results.json", { executed: results.length, passed, failed: results.length - passed, cases: results });
});

function measure(area, size, fn) {
  test(`${area} with ${size} rows`, async () => {
    const observed = {};
    let error = null;
    try { await fn(observed); } catch (err) { error = err; }
    results.push({ area, size, pass: !error, observed, problems: error ? [error.message.split("\n")[0]] : [] });
    if (error) throw error;
  });
}

/** Every third row is by "member". Timestamps repeat in groups of 10 to force ordering ties. */
async function seedEvidence(n) {
  const p = await createProject(users);
  const now = Date.now();
  const rows = Array.from({ length: n }, (_, i) =>
    evidenceRow(p, {
      actor_id: i % 3 === 0 ? users.member.id : users.member2.id,
      timestamp: new Date(now - 3600000 - Math.floor((n - i) / 10) * 60000).toISOString(),
    }));
  return { p, rows: await insert("evidence_items", rows) };
}

test("the local database API returns at most 1000 rows per request", async () => {
  const { p } = await seedEvidence(1001);
  const { data, error } = await service.from("evidence_items").select("id").eq("workspace_id", p.id);
  assert.equal(error, null);
  assert.equal(data.length, 1000);
});

for (const n of SIZES) {
  measure("project page", n, async (observed) => {
    const { p, rows } = await seedEvidence(n);
    const res = await api(users.leader, "GET", `/api/workspaces/${p.id}`);
    assert.equal(res.status, 200);
    // Independent ordering: newest first, id as the tie-break
    const expected = [...rows]
      .sort((a, b) => Date.parse(b.timestamp) - Date.parse(a.timestamp) || (a.id < b.id ? 1 : -1))
      .slice(0, WORKSPACE_CAP).map((r) => r.id);
    const got = res.data.evidence.map((e) => e.id);
    observed.expectedItems = expected.length;
    observed.returnedItems = got.length;
    observed.missing = expected.filter((id) => !new Set(got).has(id)).length;
    observed.duplicates = got.length - new Set(got).size;
    assert.deepEqual(got, expected);
  });

  measure("report", n, async (observed) => {
    const { p } = await seedEvidence(n);
    const res = await api(users.leader, "POST", `/api/workspaces/${p.id}/reports`);
    assert.equal(res.status, 201);
    const r = res.data.report;
    const share = (who) => r.member_results.find((m) => m.userId === users[who].id).contributionShare;
    // More than 50 items in a category are damped by 1 + 0.1·log10(count/50)
    const damped = (c) => c / (1 + 0.1 * Math.log10(c / 50));
    const mine = Math.ceil(n / 3);
    const expectedShare = Math.round((damped(mine) / (damped(mine) + damped(n - mine))) * 10000) / 100;
    Object.assign(observed, {
      expectedItems: n, countedItems: r.scoring_logic.counts.githubItems,
      expectedMemberShare: expectedShare, memberShare: share("member"),
    });
    assert.equal(r.scoring_logic.counts.githubItems, n);
    assert.equal(r.scoring_logic.totalEvidenceItems, n);
    assert.ok(Math.abs(share("member") - expectedShare) <= 0.01);
  });

  measure("weekly digest", n, async (observed) => {
    const { p } = await seedEvidence(n);
    const res = await api(users.leader, "GET", `/api/workspaces/${p.id}/digest?days=30`);
    assert.equal(res.status, 200);
    Object.assign(observed, { expectedItems: Math.min(n, 3000), countedItems: res.data.digest.totals.commits });
    assert.equal(res.data.digest.totals.commits, Math.min(n, 3000));
  });

  measure("repeated sync", n, async (observed) => {
    const p = await createProject(users);
    await githubIntegration(p);
    // The sync service caps commits at 1000 and PRs and issues at 300 each; reviews make up the rest.
    const tag = p.marker;
    const nCommits = Math.min(n, 1000);
    const nPulls = Math.min(n - nCommits, 300);
    const nIssues = Math.min(n - nCommits - nPulls, 300);
    const nReviews = n - nCommits - nPulls - nIssues;
    const reviews = {};
    for (let i = 0; i < nReviews; i++) {
      const pr = (i % Math.min(nPulls, 100)) + 1;
      (reviews[pr] ||= []).push({ id: `${tag}-${i}`, state: "COMMENTED", body: "ok", submitted_at: new Date(Date.now() - 86400000).toISOString(), user: { login: "dev" } });
    }
    setGithub(p.repo, {
      commits: Array.from({ length: nCommits }, (_, i) => ghCommit(`${tag}-${i}`, `work ${i}`)),
      pulls: Array.from({ length: nPulls }, (_, i) => ({ ...ghPull(i + 1, `pr ${i + 1}`), node_id: `${tag}-pr-${i}` })),
      issues: Array.from({ length: nIssues }, (_, i) => ({
        id: `${tag}-issue-${i}`, number: 5000 + i, title: `issue ${i}`, body: null, state: "open", labels: [], comments: 0,
        user: { login: "dev" }, created_at: new Date(Date.now() - 86400000).toISOString(), html_url: "https://github.com/audit/repo/issues/1",
      })),
      reviews,
    });
    const first = await api(users.leader, "POST", `/api/workspaces/${p.id}/sync`);
    const second = await api(users.leader, "POST", `/api/workspaces/${p.id}/sync`);
    const stored = await selectAll("evidence_items", "workspace_id", p.id);
    Object.assign(observed, {
      firstStatus: first.status, firstNew: first.data?.synced, secondStatus: second.status, secondNew: second.data?.synced,
      storedRows: stored.length, duplicateRows: stored.length - new Set(stored.map((r) => `${r.source}:${r.source_id}`)).size,
    });
    assert.equal(first.status, 200);
    assert.equal(first.data.synced, n);
    assert.equal(second.status, 200);
    assert.equal(second.data.synced, 0);
    assert.equal(stored.length, n);
    assert.equal(observed.duplicateRows, 0);
  });
}

for (const n of [1001, 1500]) {
  measure("tasks (board, project list, report)", n, async (observed) => {
    // A fresh leader, so the project list holds only this project
    const owner = await env.createUser("tasks-leader");
    const team = { leader: owner, member: users.member };
    const p = await createProject(team);
    const rows = await insert("tasks", Array.from({ length: n }, () => taskRow(p, { assignee_ids: [users.member.id] })));
    const board = await api(owner, "GET", `/api/workspaces/${p.id}/tasks`);
    const list = await api(owner, "GET", "/api/workspaces");
    const report = await api(owner, "POST", `/api/workspaces/${p.id}/reports`);
    const got = board.data.tasks.map((t) => t.id);
    Object.assign(observed, {
      expectedTasks: n, boardTasks: got.length, projectListDone: list.data.workspaces[0].done_task_count,
      reportDone: report.data.report.scoring_logic.counts.doneTasks, duplicates: got.length - new Set(got).size,
    });
    assert.deepEqual([...got].sort(), rows.map((r) => r.id).sort());
    assert.equal(list.data.workspaces[0].done_task_count, n);
    assert.equal(report.data.report.scoring_logic.counts.doneTasks, n);
  });
}

for (const n of [100, 150, 250, 400]) {
  measure("project list (number of projects)", n, async (observed) => {
    const owner = await env.createUser("many");
    const projects = await insert("workspaces", Array.from({ length: n }, (_, i) => ({
      name: `p${i}`, start_date: "2026-01-01", end_date: "2027-01-01", status: "active",
    })));
    await insert("memberships", projects.map((w) => ({ workspace_id: w.id, user_id: owner.id, role: "leader" })));
    const res = await api(owner, "GET", "/api/workspaces");
    Object.assign(observed, { status: res.status, returned: res.data?.workspaces?.length ?? 0 });
    assert.equal(res.status, 200);
    assert.equal(res.data.workspaces.length, n);
  });
}
