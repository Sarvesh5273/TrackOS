// Shared helpers: real users and sessions, synthetic project fixtures, row snapshots.

const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { execFileSync } = require("node:child_process");
const { createClient } = require("@supabase/supabase-js");
const { createServerClient } = require("@supabase/ssr");

const required = (name) => {
  if (!process.env[name]) throw new Error(`${name} is not set. Run the tests through tests/integration/run.cjs`);
  return process.env[name];
};

const SUPABASE_URL = required("NEXT_PUBLIC_SUPABASE_URL");
if (new URL(SUPABASE_URL).hostname !== "127.0.0.1") {
  throw new Error("Integration tests only run against a local disposable database.");
}
const ANON_KEY = required("NEXT_PUBLIC_SUPABASE_ANON_KEY");
const SERVICE_KEY = required("SUPABASE_SERVICE_ROLE_KEY");
const APP = required("TRACKOS_APP_ORIGIN");
const FIXTURE_FILE = required("TRACKOS_GITHUB_FIXTURE");
const RESULTS_DIR = required("TRACKOS_RESULTS_DIR");
const WEBHOOK_SECRET = required("GITHUB_WEBHOOK_SECRET");
const DB_CONTAINER = "supabase_db_trackos-test";

const noSession = { auth: { persistSession: false, autoRefreshToken: false } };
const service = createClient(SUPABASE_URL, SERVICE_KEY, noSession);
const anonClient = () => createClient(SUPABASE_URL, ANON_KEY, noSession);

const TABLES = [
  "workspaces", "memberships", "integrations", "evidence_items", "manual_evidence",
  "reports", "disputes", "audit_events", "notifications", "tasks",
];

const run = crypto.randomBytes(3).toString("hex");

function ok({ data, error }, what) {
  if (error) throw new Error(`${what}: ${error.message}`);
  return data;
}

/** Creates a confirmed synthetic user and signs in exactly as the app would, keeping the cookies. */
async function createUser(label, metadata = {}) {
  const email = `${label}-${run}-${crypto.randomBytes(2).toString("hex")}@example.test`;
  const password = crypto.randomBytes(12).toString("hex");
  const { user } = ok(
    await service.auth.admin.createUser({ email, password, email_confirm: true, user_metadata: { name: label, ...metadata } }),
    "createUser"
  );
  const jar = new Map();
  const client = createServerClient(SUPABASE_URL, ANON_KEY, {
    cookies: { get: (n) => jar.get(n), set: (n, v) => jar.set(n, v), remove: (n) => jar.delete(n) },
  });
  const { session } = ok(await client.auth.signInWithPassword({ email, password }), "signIn");
  if (jar.size === 0) throw new Error("No auth cookies were produced");
  const cookie = [...jar].map(([n, v]) => `${n}=${v}`).join("; ");
  return { id: user.id, email, label, cookie, accessToken: session.access_token };
}

async function api(actor, method, url, body) {
  const headers = {};
  if (actor?.cookie) headers.cookie = actor.cookie;
  if (body !== undefined) headers["content-type"] = "application/json";
  const res = await fetch(APP + url, {
    method, headers, body: body === undefined ? undefined : JSON.stringify(body), redirect: "manual",
  });
  const text = await res.text();
  let data = null;
  try { data = JSON.parse(text); } catch { /* non-JSON */ }
  return { status: res.status, data, text };
}

async function webhook(event, payload, { secret = WEBHOOK_SECRET, signature } = {}) {
  const raw = JSON.stringify(payload);
  const sig = signature ?? "sha256=" + crypto.createHmac("sha256", secret).update(raw).digest("hex");
  const res = await fetch(APP + "/api/webhooks/github", {
    method: "POST", body: raw,
    headers: { "content-type": "application/json", "x-github-event": event, "x-hub-signature-256": sig },
  });
  return { status: res.status, data: await res.json().catch(() => null) };
}

async function insert(table, rows) {
  const list = [].concat(rows);
  const out = [];
  for (let i = 0; i < list.length; i += 500) {
    out.push(...ok(await service.from(table).insert(list.slice(i, i + 500)).select("*"), `insert ${table}`));
  }
  return Array.isArray(rows) ? out : out[0];
}

/** Reads every matching row, independently of the application's own pagination code. */
async function selectAll(table, column, value) {
  const rows = [];
  for (;;) {
    let q = service.from(table).select("*").order("id").limit(1000);
    if (column) q = q.eq(column, value);
    if (rows.length) q = q.gt("id", rows[rows.length - 1].id);
    const page = ok(await q, `select ${table}`);
    if (page.length === 0) return rows;
    rows.push(...page);
  }
}

/** A project with leader, two members and a reviewer. All content is synthetic. */
async function createProject(users, over = {}) {
  const marker = `SECRET-${crypto.randomBytes(5).toString("hex")}`;
  const now = Date.now();
  const workspace = await insert("workspaces", {
    name: `${marker} project`, task_key: "APP", status: "active",
    start_date: new Date(now - 60 * 86400000).toISOString(),
    end_date: new Date(now + 30 * 86400000).toISOString(),
    ...over,
  });
  const roles = [["leader", "leader"], ["member", "member"], ["member2", "member"], ["reviewer", "reviewer"]];
  const memberships = {};
  let i = 0;
  for (const [name, role] of roles) {
    if (!users[name]) continue;
    memberships[name] = await insert("memberships", {
      workspace_id: workspace.id, user_id: users[name].id, role, invitation_state: "accepted",
      joined_at: new Date(now - 50 * 86400000 + i++ * 1000).toISOString(),
    });
  }
  return { id: workspace.id, workspace, marker, memberships, repo: `audit/${marker.toLowerCase()}` };
}

let taskNumber = 0;
function taskRow(project, over = {}) {
  taskNumber += 1;
  const done = (over.status ?? "done") === "done";
  return {
    workspace_id: project.id, number: taskNumber, title: `${project.marker} task ${taskNumber}`,
    status: "done", category: "development", size: "M", assignee_ids: [], position: taskNumber * 1000,
    started_at: done ? new Date(Date.now() - 2 * 86400000).toISOString() : null,
    completed_at: done ? new Date(Date.now() - 86400000).toISOString() : null,
    ...over,
  };
}
const createTask = (project, over) => insert("tasks", taskRow(project, over));

let evidenceNumber = 0;
function evidenceRow(project, over = {}) {
  evidenceNumber += 1;
  return {
    workspace_id: project.id, source: "github_commit", source_id: `ev-${run}-${evidenceNumber}`,
    event_type: "commit", timestamp: new Date(Date.now() - 86400000).toISOString(),
    summary: `${project.marker} work ${evidenceNumber}`, category: "development", work_type: "created",
    base_weight: 1, impact_factor: 1, sync_version: "v1", verification_state: "provider_verified",
    ...over,
  };
}

async function githubIntegration(project, over = {}) {
  const [owner, name] = project.repo.split("/");
  return insert("integrations", {
    workspace_id: project.id, provider: "github", status: "active",
    selected_resources: { owner, name, repo: project.repo, fullName: project.repo, isPrivate: false },
    ...over,
  });
}

/** Controls what the stubbed GitHub returns for one repository. */
function setGithub(repo, data) {
  const all = fs.existsSync(FIXTURE_FILE) ? JSON.parse(fs.readFileSync(FIXTURE_FILE, "utf8")) : {};
  all[repo.toLowerCase()] = data;
  fs.writeFileSync(FIXTURE_FILE, JSON.stringify(all));
}

function ghCommit(sha, message, { email = "someone@example.test", parents = 1, date } = {}) {
  return {
    sha, html_url: `https://github.com/audit/repo/commit/${sha}`, author: null,
    parents: Array.from({ length: parents }, (_, i) => ({ sha: `${sha}-p${i}` })),
    commit: { message, author: { name: "dev", email, date: date || new Date(Date.now() - 86400000).toISOString() } },
  };
}

function ghPull(number, title, { mergedAt = null, createdAt, body = null, login = "dev" } = {}) {
  return {
    number, node_id: `PR_${run}_${number}_${title.length}`, title, body, state: mergedAt ? "closed" : "open",
    html_url: `https://github.com/audit/repo/pull/${number}`, user: { login },
    created_at: createdAt || new Date(Date.now() - 3 * 86400000).toISOString(),
    merged_at: mergedAt, merge_commit_sha: null,
  };
}

/** All rows belonging to the given projects, for before/after comparison. */
async function snapshot(projects) {
  const state = {};
  for (const table of TABLES) {
    const column = table === "workspaces" ? "id" : "workspace_id";
    const rows = [];
    for (const p of projects) rows.push(...(await selectAll(table, column, p.id)));
    state[table] = rows.sort((a, b) => a.id.localeCompare(b.id));
  }
  return state;
}

/** Runs SQL as the database superuser. Used only to inject failures in tests. */
function psql(sql) {
  return execFileSync("docker", ["exec", "-i", DB_CONTAINER, "psql", "-q", "-v", "ON_ERROR_STOP=1", "-At", "-U", "postgres", "-d", "postgres"], {
    input: sql, encoding: "utf8",
  });
}

function writeResults(name, data) {
  fs.mkdirSync(RESULTS_DIR, { recursive: true });
  fs.writeFileSync(path.join(RESULTS_DIR, name), JSON.stringify(data, null, 2) + "\n");
}

module.exports = {
  APP, SUPABASE_URL, ANON_KEY, TABLES, service, anonClient, ok, createUser, api, webhook, insert, selectAll,
  createProject, createTask, taskRow, evidenceRow, githubIntegration, setGithub, ghCommit, ghPull,
  snapshot, psql, writeResults,
};
