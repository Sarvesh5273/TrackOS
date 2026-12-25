# TrackOS: correctness, authorization and completeness evidence

Date: 2026-12-25. All data is synthetic. All runs are local. Nothing here describes production traffic or users.

## Commits compared

| Name | Application code | Tests |
|---|---|---|
| Baseline | `63403c9` (run at `efd8a2f`, which differs only in `.dockerignore`) | `172b8ff` plus one test added afterwards |
| Final | `172b8ff` | same files, checked byte-identical |

The added test ("syncing unchanged GitHub data rewrites nothing", in `tests/integration/business.test.cjs`) was not yet committed when this was written.

## Environment

- Apple M4, 10 cores, 24 GiB, macOS 26.5.2, Docker 29.6.1.
- Node 22 (the version the dependencies require). The first-pass baseline on Node 25.4.0 passed 6/6 tests, lint, type check and build at `63403c9`.
- Local Supabase via CLI 2.122.1: Postgres 17.11, GoTrue 2.197.0, PostgREST 16.5, response limit 1,000 rows (the hosted default).
- Real Next.js production server, real sign-in sessions and cookies, real database and RLS.
- **Stubbed:** GitHub and Gemini HTTP responses (`tests/integration/lib/net-stub.cjs`). Other external requests are refused; none were attempted.

## Results

| Suite | Baseline | Final |
|---|---|---|
| Authorization cases (204 role × endpoint, 33 scenarios) | 231/237 | 237/237 |
| Direct table access, `anon` and `authenticated`, 10 tables × 4 operations | 80/80 | 80/80 |
| Product-rule scenarios (P1–P8) | 12/48 | 48/48 |
| Completeness scenarios | 11/30 | 30/30 |
| `node --test` totals (role matrix is grouped per endpoint) | 165 pass, 61 fail, 2 todo | 226 pass, 0 fail, 2 todo |
| Unit tests (`npm test`) | 6/6 (original tests) | 12/12 |
| Lint, type check, build | pass, 7 warnings | pass, 7 warnings |

The 2 "todo" tests are one open security finding (see Security triage). They fail in both runs and are excluded from the pass counts.

Raw results: `docs/evidence/raw/`.

### Authorization

The matrix covers the 32 project-scoped handlers with anonymous, outsider, other-project leader, reviewer, member and leader callers. Scenarios cover the 5 global and 3 public handlers, foreign object IDs, and object-level rules. Each denied request is checked for status, unchanged rows and leaked content.

All 6 baseline failures were reviewer writes: GitHub sync, task confirm, task unconfirm, raise issue, withdraw issue, and evidence confirm. No cross-project access was found in either run. This result applies to the cases tested.

### Product rules

| Rule | Baseline | Final | Example at baseline |
|---|---|---|---|
| P1 confirmed tasks weigh 1.0 | 1/2 | 2/2 | 56.25% where 58.82% expected |
| P2 departed shares not transferred | 0/5 | 5/5 | 50% where 23.08% expected |
| P3 reviewers don't dilute | 0/3 | 3/3 | 3.23% where 25% expected |
| P4 reopening is respected | 0/5 | 5/5 | Reopened task closed again by the next sync |
| P5 reviewer cannot sync | 0/1 | 1/1 | 200 and rows written |
| P6 failures are reported | 1/9 | 9/9 | 200 "0 new items" when GitHub failed |
| P7 confirmations invalidated | 5/14 | 14/14 | Confirmation kept after size or title change |
| P8 one canonical weight | 5/9 | 9/9 | Merge commit 1.0 by webhook, 0.2 by sync |

Some baseline P4 failures share one cause: the replayed old merge also overwrote the result of the newer event.

Expected percentages are derived by hand in the test comments. P2 example: with task values 0.84 (member), 1.96 (departed) and 2.8 (leader), the remaining members score 0.84/3.64 = 23.08% and 2.8/3.64 = 76.92%. The report states that 1.96/5.6 = 35% is uncredited.

### Completeness

| Seeded | Project page returned (B → F) | Report counted (B → F) | Second sync (B → F) |
|---|---|---|---|
| 500 | 500 → 500 | 500 → 500 | 200 → 200 |
| 999 | 999 → 999 | 999 → 999 | 200 → 200 |
| 1,000 | 1,000 → 1,000 | 1,000 → 1,000 | 200 → 200 |
| 1,001 | 1,000 → 1,001 | 1,000 → 1,001 | 500 → 200 |
| 1,500 | 1,000 → 1,500 | 1,000 → 1,500 | 500 → 200 |
| 3,000 | 1,000 → 2,000 (intended cap) | 1,000 → 3,000 | 500 → 200 |

- The project page is compared by exact ID and order (newest first, ID as tie-break; seeded timestamps tie in groups of 10).
- Report completeness is shown by counting distinct items (N of N) and matching an independently computed share.
- Weekly digest: 1,000 → the full count at 1,001, 1,500 and 3,000.
- Task board, project list and report with 1,001 and 1,500 tasks: 1,000 → all.
- Project list with 250 and 400 projects: HTTP 500 (`URI too long`) → all returned.
- No duplicate rows in any run.

## What changed and why

| Change | Tradeoff |
|---|---|
| `lib/supabase/paginate.ts` pages through results in a stable order; long `.in()` lists are batched | Large reads take several requests; `count: "exact"` adds a count query |
| Reviewers need edit permission for sync, confirmations and issues; buttons hidden | Removes a previously advertised ability: reviewers can no longer confirm work or raise issues |
| Departed shares stay in the category totals and are reported as uncredited | Percentages still sum to 100 across current members |
| Reviewer-only activity is left out of scoring; reviewer co-authors are ignored | |
| GitHub events older than a task's last manual status change are ignored (read from `audit_events`) | No schema change and it covers past reopenings, but depends on the audit write having succeeded |
| Fetch failure: nothing saved, 502. Failure while saving: counts reported, safe to re-run | One failed request now fails the whole sync (see below) |
| Changing assignees, split, size, category, title, description or link clears confirmations. Due date, card order and unchanged saves don't | A typo fix in a title also requires reconfirmation |
| Webhook reads pushed commits from the API and uses the same normaliser as sync; sync corrects differing stored rows | Push events for private repositories now need a saved token or `GITHUB_TOKEN` |
| Node 22 in `Dockerfile` and `package.json` | On Node 20 the Supabase client throws at creation |
| `.dockerignore` excludes env and key files | |

There are no SQL or schema changes.

## Before deploying

- **Sync may start failing for large public repositories without a token.** Sync requests reviews once per pull request (up to 100), and unauthenticated GitHub access is limited to 60 requests an hour. Before this change the same case reported success with missing data.
- Existing generated reports keep their old numbers. Regenerate to apply the new rules.
- Existing confirmations, including ones made by reviewers, still count.
- Rows previously stored with the wrong weight are corrected on the next sync, if that sync still lists them.

## Remaining limitations

- A departed member's **own** commits and reviews are still unattributed, so others' shares in that category rise. Only agreed task shares are preserved. This needs a product decision.
- Sync and webhooks still add activity to published or archived projects.
- Sync writes are not one transaction.
- GitHub sync caps (1,000 commits, 300 PRs, 300 issues, reviews for 100 PRs, one page of reviews per PR) still truncate without saying so.
- Deleting the highest-numbered task frees its number for reuse, so old references can point at a new task.
- Offset paging can miss a row if another is deleted mid-read.
- Issue, report and member lists are not paginated; new-card positions consider only 500 tasks.
- Reviewers can still request the AI digest summary, which stores nothing but uses quota.
- The hidden buttons were not checked in a browser.
- Not measured: latency, throughput, production behaviour or the hosted project's settings. No CI runs these tests.
- The tests and the fixes were written by the same AI assistant and need independent review.

## Security triage

**Docker context.** Before: `.env`, `.env.local` and a `.pem` file (dummies) were copied into an image. After: excluded. The app image built on Node 22 contains no env or key files.

**Open finding.** One database function returns more account information to browser roles than the app's own API does. It requires a valid invite token. A grant change fixes it; details are kept out of this public file.

**Dependencies** (`npm audit --omit=dev`: 1 critical, 3 high). Applicability is judged from the app's configuration, not from exploit tests.

| Package | Assessment |
|---|---|
| `next@14.2.35` | No patched 14.x release. App Router Server Component denial-of-service advisories apply. No Server Actions, rewrites, i18n, Pages Router, CSP nonces or `next/script`, so advisories needing those don't apply. Image optimizer advisories are reachable in principle (`next/image` is used once, for a local logo; there are no uploads or remote patterns). The Windows advisory applies only to Windows hosts. |
| `zod@3.25.76` | Applies to request schemas that accept arrays without a maximum length. Confirmed locally that issue count and memory grow with input size. |
| `postcss`, `source-map-js` (via `next`) | Build-time processing of the project's own CSS; low risk. |

**Migration plan for Next.js** (not performed):

1. Branch and run the Next codemod to 15.5.x (backport line 15.5.31 on the date above); re-check advisories first.
2. Update React to 19 and `eslint-config-next`; make `params` and `cookies()` usage async.
3. Run `npm test`, `npm run test:integration`, lint and build.
4. Check sign-in, invite and report pages in a browser, then deploy to a preview that uses a non-production database.

## Reproduce

Needs Node 22+, Docker, about 4 GB of free disk for images.

```bash
git checkout 172b8ff
npm ci
npm test && npm run lint && npm run build
npm run test:integration
# baseline: run the same tests against the original application code
git worktree add --detach ../trackos-baseline efd8a2f
cd ../trackos-baseline && git checkout 172b8ff -- tests/integration && npm ci && npm run test:integration
```

For the 48th rule scenario, copy the updated `business.test.cjs` into the baseline folder. No random seed is used: user and object IDs vary between runs, and expected values don't depend on them.

## Résumé statements (local, synthetic testing only)

1. "Built integration tests for a Next.js/Supabase app covering all 40 API handlers against a real local database and auth; 237 authorization cases exposed 6 reviewer write-access violations, which I fixed (231/237 → 237/237)."
2. "Fixed silent data truncation past the database API's 1,000-row limit: with 3,000 synthetic records, contribution reports went from counting 1,000 to all 3,000, and repeat GitHub sync went from HTTP 500 to succeeding without duplicates."
3. "Fixed contribution-scoring and GitHub-sync defects, verified by 48 regression scenarios (12 passing before, 48 after), including a departed member's credit being handed to a teammate."

These results were produced with AI assistance. Use a statement only after reviewing the diff and rerunning the tests, and describe your part accurately.
