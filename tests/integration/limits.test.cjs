// Request collections are rejected by size before their items are validated
// (Zod 3 validates every item of an over-long array even when .max() fails).
// Legitimate sizes the app sends keep working. Durations are recorded, not asserted.

const test = require("node:test");
const assert = require("node:assert/strict");
const env = require("./lib/env.cjs");
const { api, createProject, createTask, snapshot } = env;

const N = 100000;
const results = [];
const users = {};
let p;
let task;

test.before(async () => {
  for (const n of ["leader", "member", "member2"]) users[n] = await env.createUser(n);
  p = await createProject(users);
  task = await createTask(p, { status: "todo", assignee_ids: [users.member.id, users.member2.id] });
});
test.after(() => {
  const passed = results.filter((r) => r.pass).length;
  env.writeResults("limits-results.json", { executed: results.length, passed, failed: results.length - passed, oversizedItems: N, cases: results });
});

function check(name, fn) {
  test(name, async () => {
    const observed = {};
    let error = null;
    try { await fn(observed); } catch (err) { error = err; }
    results.push({ case: name, pass: !error, observed, problems: error ? [error.message.split("\n")[0]] : [] });
    if (error) throw error;
  });
}

async function timed(actor, method, url, body) {
  const started = performance.now();
  const res = await api(actor, method, url, body);
  return { ...res, ms: Math.round(performance.now() - started), bytes: JSON.stringify(body).length };
}

const many = (item) => Array.from({ length: N }, () => item);
const manyKeys = () => Object.fromEntries(Array.from({ length: N }, (_, i) => [`k${i}`, 1]));
const base = () => `/api/workspaces/${p.id}`;
const dates = { startDate: "2026-01-01", endDate: "2026-02-01" };

const OVERSIZED = [
  ["new project categories", "leader", "POST", () => "/api/workspaces", () => ({ name: "x", ...dates, categories: many({}) }), "categories: Up to 6 categories"],
  ["project settings categories", "leader", "PUT", base, () => ({ categories: many({}) }), "categories: Up to 6 categories"],
  ["task split", "member", "POST", () => `${base()}/tasks/${task.id}/split`, () => ({ action: "propose", split: manyKeys() }), "split: Up to 10 people per task"],
  ["task assignees", "member", "PATCH", () => `${base()}/tasks/${task.id}`, () => ({ assigneeIds: many("x") }), "assigneeIds: Up to 10 people per task"],
  ["bulk task creation", "member", "POST", () => `${base()}/tasks`, () => ({ tasks: many({}) }), "tasks: Add up to 30 tasks at once"],
  ["profile roles", "member", "PUT", () => "/api/user/profile", () => ({ declaredRoles: many("") }), "declaredRoles: Up to 5 roles"],
];

for (const [name, actor, method, url, body, message] of OVERSIZED) {
  check(`oversized ${name} is rejected without validating each item`, async (observed) => {
    const before = await snapshot([p]);
    const { data } = await env.service.auth.admin.getUserById(users[actor].id);
    const res = await timed(users[actor], method, url(), body());
    Object.assign(observed, { status: res.status, ms: res.ms, requestBytes: res.bytes, error: res.data?.error });
    assert.equal(res.status, 400);
    assert.deepEqual(await snapshot([p]), before);
    const after = await env.service.auth.admin.getUserById(users[actor].id);
    assert.deepEqual(after.data.user.user_metadata, data.user.user_metadata);
    assert.equal(res.data.error, message);
  });
}

const uuid = () => crypto.randomUUID();
check("eleven assignees get the existing message", async (observed) => {
  const res = await api(users.member, "PATCH", `${base()}/tasks/${task.id}`, { assigneeIds: Array.from({ length: 11 }, uuid) });
  Object.assign(observed, { status: res.status, error: res.data?.error });
  assert.equal(res.status, 400);
  assert.equal(res.data.error, "assigneeIds: Up to 10 people per task");
});
check("thirty-one tasks get the existing message", async () => {
  const res = await api(users.member, "POST", `${base()}/tasks`, { tasks: Array.from({ length: 31 }, (_, i) => ({ title: `t${i}` })) });
  assert.equal(res.status, 400);
  assert.equal(res.data.error, "tasks: Add up to 30 tasks at once");
});
check("an empty task list is still rejected", async () => {
  assert.equal((await api(users.member, "POST", `${base()}/tasks`, { tasks: [] })).status, 400);
});
check("oversized categories of the wrong type get a 400, not a 500", async () => {
  const res = await api(users.leader, "PUT", base(), { categories: Array.from({ length: N }, () => null) });
  assert.equal(res.status, 400);
  assert.equal(res.data.error, "categories: Up to 6 categories");
});
check("seven categories are rejected", async () => {
  const seven = Array.from({ length: 7 }, () => ({ id: "design", name: "d", weight: 1 / 7 }));
  const res = await api(users.leader, "PUT", base(), { categories: seven });
  assert.equal(res.status, 400);
  assert.equal(res.data.error, "categories: Up to 6 categories");
});
check("all six categories are accepted", async () => {
  const categories = [
    ["development", 0.3], ["design", 0.2], ["documentation_research", 0.15],
    ["quality_testing", 0.15], ["coordination_review", 0.1], ["presentation_delivery", 0.1],
  ].map(([id, weight]) => ({ id, name: id, weight }));
  const created = await api(users.leader, "POST", "/api/workspaces", { name: "Limits", ...dates, categories });
  assert.equal(created.status, 201);
  await env.service.from("workspaces").delete().eq("id", created.data.workspace.id);
  assert.equal((await api(users.leader, "PUT", base(), { categories })).status, 200);
});
check("thirty tasks can be created at once", async () => {
  const res = await api(users.member, "POST", `${base()}/tasks`, { tasks: Array.from({ length: 30 }, (_, i) => ({ title: `bulk ${i}` })) });
  assert.equal(res.status, 201);
  assert.equal(res.data.tasks.length, 30);
});
check("a two-person split can be proposed", async () => {
  const res = await api(users.member, "POST", `${base()}/tasks/${task.id}/split`, {
    action: "propose", split: { [users.member.id]: 60, [users.member2.id]: 40 },
  });
  assert.equal(res.status, 200);
});
check("five profile roles are accepted", async () => {
  const res = await api(users.member2, "PUT", "/api/user/profile", { declaredRoles: ["a", "b", "c", "d", "e"] });
  assert.equal(res.status, 200);
});
