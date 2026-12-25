#!/usr/bin/env node
// Integration test runner: disposable local Supabase + production build of the app.
//
//   npm run test:integration                 all integration tests
//   npm run test:integration -- rls          only files whose name contains "rls"
//   TRACKOS_SKIP_BUILD=1 ...                 reuse the existing .next build
//
// Needs Node 22+ and a running Docker daemon. The database is wiped on every run.

const { spawn, spawnSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");

const ROOT = path.resolve(__dirname, "../..");
const HERE = __dirname;
const CLI = "supabase@2.122.1";
const PORT = 3100;
const APP = `http://127.0.0.1:${PORT}`;
const RESULTS = path.resolve(process.env.TRACKOS_RESULTS_DIR || path.join(HERE, "results"));
const DB_CONTAINER = "supabase_db_trackos-test";

function fail(message) {
  console.error(message);
  process.exit(1);
}
if (Number(process.versions.node.split(".")[0]) < 22) fail(`Node 22+ is required (found ${process.version}).`);

function sh(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, { cwd: ROOT, encoding: "utf8", maxBuffer: 1 << 26, ...opts });
  if (r.status !== 0) fail(`${cmd} ${args.join(" ")} failed:\n${r.stderr || r.stdout || r.error}`);
  return r.stdout;
}
const cliEnv = { ...process.env, SUPABASE_TELEMETRY_DISABLED: "1", DO_NOT_TRACK: "1" };
const supabase = (...args) => sh("npx", ["--yes", CLI, ...args, "--workdir", "tests/integration"], { env: cliEnv });

// ---------- Fresh database ----------
const running = spawnSync("docker", ["inspect", "-f", "{{.State.Running}}", DB_CONTAINER], { encoding: "utf8" });
if (running.stdout.trim() !== "true") {
  console.log("Starting local Supabase...");
  supabase("start", "-x", "studio,realtime,storage-api,imgproxy,edge-runtime,logflare,vector,postgres-meta,supavisor,mailpit");
}
console.log("Resetting database...");
supabase("db", "reset");
for (const line of fs.readFileSync(path.join(HERE, "schema-order.txt"), "utf8").split("\n")) {
  const file = line.trim();
  if (!file || file.startsWith("#")) continue;
  sh("docker", ["exec", "-i", DB_CONTAINER, "psql", "-q", "-v", "ON_ERROR_STOP=1", "-U", "postgres", "-d", "postgres"], {
    input: fs.readFileSync(path.join(ROOT, file), "utf8"),
  });
}
// PostgREST caches the schema; ask it to reload.
sh("docker", ["exec", "-i", DB_CONTAINER, "psql", "-q", "-U", "postgres", "-d", "postgres", "-c", "notify pgrst, 'reload schema'"]);

const keys = Object.fromEntries(
  supabase("status", "-o", "env").split("\n").map((l) => l.match(/^([A-Z_]+)="?(.*?)"?$/)).filter(Boolean).map((m) => [m[1], m[2]])
);
if (!keys.API_URL?.startsWith("http://127.0.0.1:")) fail("Refusing to run: the database is not local.");

// ---------- App environment ----------
// Every variable the app reads is set here, so values in a local .env file are never used.
fs.rmSync(RESULTS, { recursive: true, force: true });
fs.mkdirSync(RESULTS, { recursive: true });
const fixtureFile = path.join(RESULTS, "github-fixture.json");
const stubLog = path.join(RESULTS, "external-requests.log");
fs.writeFileSync(fixtureFile, "{}");
fs.writeFileSync(stubLog, "");

const appEnv = {
  ...process.env,
  NEXT_TELEMETRY_DISABLED: "1",
  NEXT_PUBLIC_SUPABASE_URL: keys.API_URL,
  NEXT_PUBLIC_SUPABASE_ANON_KEY: keys.ANON_KEY,
  SUPABASE_SERVICE_ROLE_KEY: keys.SERVICE_ROLE_KEY,
  NEXT_PUBLIC_APP_URL: "https://trackos.example.test",
  GITHUB_WEBHOOK_SECRET: "integration-test-webhook-secret",
  REPORT_SIGNING_SECRET: "integration-test-signing-secret",
  GITHUB_TOKEN: "",
  GEMINI_API_KEY: "stubbed-not-a-real-key",
  GEMINI_MODEL: "",
  TRACKOS_APP_ORIGIN: APP,
  TRACKOS_GITHUB_FIXTURE: fixtureFile,
  TRACKOS_STUB_LOG: stubLog,
  TRACKOS_RESULTS_DIR: RESULTS,
};

const next = path.join(ROOT, "node_modules/next/dist/bin/next");
if (!process.env.TRACKOS_SKIP_BUILD) {
  console.log("Building the app...");
  fs.writeFileSync(path.join(RESULTS, "build.log"), sh(process.execPath, [next, "build"], { env: appEnv }));
}

async function main() {
  const serverLog = fs.openSync(path.join(RESULTS, "server.log"), "w");
  const server = spawn(process.execPath, ["--require", path.join(HERE, "lib/net-stub.cjs"), next, "start", "-p", String(PORT), "-H", "127.0.0.1"], {
    cwd: ROOT, env: appEnv, stdio: ["ignore", serverLog, serverLog],
  });
  let code = 1;
  try {
    for (let i = 0; ; i++) {
      if (server.exitCode !== null) throw new Error("The app server exited early; see server.log");
      try {
        await fetch(`${APP}/login`);
        break;
      } catch {
        if (i > 60) throw new Error("The app server did not start");
        await new Promise((r) => setTimeout(r, 500));
      }
    }
    const filters = process.argv.slice(2);
    const files = fs.readdirSync(HERE)
      .filter((f) => f.endsWith(".test.cjs") && (filters.length === 0 || filters.some((x) => f.includes(x))))
      .map((f) => path.join(HERE, f));
    code = await new Promise((resolve) => {
      spawn(process.execPath, ["--test", "--test-concurrency=1", "--test-reporter=spec", ...files], {
        cwd: ROOT, env: appEnv, stdio: "inherit",
      }).on("exit", resolve);
    });
  } finally {
    server.kill();
  }
  const blocked = fs.readFileSync(stubLog, "utf8").split("\n").filter((l) => l.startsWith("BLOCKED"));
  if (blocked.length) console.log(`Blocked external requests: ${[...new Set(blocked)].join(", ")}`);
  console.log(`Results written to ${path.relative(ROOT, RESULTS) || RESULTS}`);
  process.exit(code);
}

main().catch((err) => fail(err.stack || String(err)));
