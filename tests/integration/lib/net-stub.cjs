// Preloaded into the Next.js server process during integration tests.
// - api.github.com and Gemini are answered from local fixtures.
// - Every other non-loopback request is refused.
// Nothing here touches the database or authentication; those are real.

const fs = require("node:fs");

const realFetch = globalThis.fetch;
const FIXTURE = process.env.TRACKOS_GITHUB_FIXTURE;
const LOG = process.env.TRACKOS_STUB_LOG;

const record = (line) => LOG && fs.appendFileSync(LOG, line + "\n");

function json(body, status = 200, headers = {}) {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
}

function paged(url, rows) {
  const perPage = Number(url.searchParams.get("per_page") || 30);
  const page = Number(url.searchParams.get("page") || 1);
  const headers = {};
  if (page * perPage < rows.length) {
    const next = new URL(url);
    next.searchParams.set("page", String(page + 1));
    headers.link = `<${next}>; rel="next"`;
  }
  return json(rows.slice((page - 1) * perPage, page * perPage), 200, headers);
}

function github(url) {
  const fixtures = FIXTURE && fs.existsSync(FIXTURE) ? JSON.parse(fs.readFileSync(FIXTURE, "utf8")) : {};
  const m = url.pathname.match(/^\/repos\/([^/]+)\/([^/]+)(\/.*)?$/);
  const repo = m && fixtures[`${m[1]}/${m[2]}`.toLowerCase()];
  if (!repo) return json({ message: "Not Found" }, 404);
  const rest = m[3] || "";

  const kind = rest === "" ? "repo"
    : /^\/pulls\/\d+\/reviews$/.test(rest) ? "reviews"
    : rest.startsWith("/commits") ? "commits"
    : rest.slice(1);
  if (repo.fail === "all" || (repo.fail || []).includes(kind)) {
    return json({ message: "stubbed failure" }, repo.failStatus || 500);
  }

  if (kind === "repo") return json({ full_name: `${m[1]}/${m[2]}`, description: null, default_branch: "main", private: false });
  if (kind === "commits") {
    const all = repo.commits || [];
    const one = rest.match(/^\/commits\/(.+)$/);
    if (one) {
      const hit = all.find((c) => c.sha === one[1]);
      return hit ? json(hit) : json({ message: "Not Found" }, 404);
    }
    // ?sha= starts the listing at that commit, like the real API
    const sha = url.searchParams.get("sha");
    const from = sha ? all.findIndex((c) => c.sha === sha) : 0;
    if (from < 0) return json({ message: "Not Found" }, 404);
    return paged(url, all.slice(from));
  }
  if (kind === "reviews") return paged(url, (repo.reviews || {})[rest.split("/")[2]] || []);
  if (kind === "pulls") return paged(url, repo.pulls || []);
  if (kind === "issues") return paged(url, repo.issues || []);
  return json({ message: "Not Found" }, 404);
}

function gemini(init) {
  const wantsJson = String(init?.body || "").includes("responseSchema");
  const text = wantsJson
    ? JSON.stringify({ tasks: [{ title: "Stubbed suggestion", category: "development", size: "S" }] })
    : "Stubbed summary.";
  return json({ candidates: [{ content: { parts: [{ text }] } }] });
}

globalThis.fetch = async function stubbedFetch(input, init) {
  const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
  if (["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)) return realFetch(input, init);
  if (url.hostname === "api.github.com") {
    record(`STUB github ${url.pathname}`);
    return github(url);
  }
  if (url.hostname === "generativelanguage.googleapis.com") {
    record("STUB gemini");
    return gemini(init);
  }
  record(`BLOCKED ${url.hostname}`);
  throw new Error(`Integration tests block external requests: ${url.hostname}`);
};
