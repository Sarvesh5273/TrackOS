# TrackOS: engineering audit and verification evidence (Phases 2–5)

Date: 2026-12-26. All data is synthetic. All runs are local against a disposable Supabase instance and a production Next.js build. Nothing here describes production traffic, live deployments, or real users.

Historical Phase 2 baseline and initial fix outputs remain preserved unchanged in [`docs/evidence/PHASE2_REPORT.md`](./PHASE2_REPORT.md), `docs/evidence/raw/baseline/`, and `docs/evidence/raw/final/`. Current Phase 5 raw outputs are in `docs/evidence/raw/phase5/`.

## 1. Commits and milestones compared

| Milestone | Commit | Scope |
|---|---|---|
| Historical baseline (`main`) | `63403c9` (integration baseline run at `efd8a2f`, which adds `.dockerignore` only) | Original 27 API route files (40 HTTP handlers), 6 pure-helper unit tests, no integration suite |
| Phase 2 (core correctness & scale) | `172b8ff` (evidence recorded at `fd2b434`) | Local Supabase integration harness, PostgREST pagination past 1,000 rows, read-only reviewers, scoring/sync/confirmation fixes (P1–P8), Node 22 requirement |
| Phase 3 (public-route & input hardening) | `46cdb5e` → `205f8e8` | Server-only restriction on the invite lookup database function (`20261225_restrict_invite_lookup.sql`), `fetchCache = "force-no-store"` on cookie-free public routes, pre-item request collection bounds (`lib/api/limits.ts`) |
| Phase 4 (status permissions & report clarity) | `3522068` | Task status changes restricted to the project leader or a current assignee; active-member vs. uncredited former-member framing on private and public reports; updated invite sign-in copy |
| Phase 5 (complete task permissions) | `1243ad1` | Server and UI enforcement of task creation, editing, credit-field (`assigneeIds`, `size`, `category`), two-step reassignment bypass closure, and deletion rules (R1–R5) |

## 2. Verification environment

- Apple M4 (10 cores, 24 GiB), macOS, Docker Desktop.
- Node.js `v25.4.0` / npm `11.10.0` (also verified on Node `v22.24.0`; `package.json` requires Node `>=22`).
- Disposable local Supabase via CLI `2.122.1`: Postgres `17.11`, GoTrue `2.197.0`, PostgREST `16.5` with the hosted default `1,000`-row response cap.
- Real `next build` and `next start` server, real cookie-backed auth sessions, real Postgres constraints, triggers, and deny-all Row-Level Security (RLS).
- **Stubbed:** GitHub REST and Gemini HTTP calls (`tests/integration/lib/net-stub.cjs`). All other external network destinations are blocked; `0` blocked external requests occurred.

## 3. Results across Phases 2–5

### Individual recorded scenarios vs. grouped `node --test` runner totals

`tests/integration` reports two distinct numbers that should not be conflated:

1. **Individual recorded scenarios / cases (`448` in `*-results.json`, plus `1` database row-cap control test = `449` checked integration cases):** Every evaluated role × endpoint check, direct table/RPC check, product-rule case, scale point, collection-limit check, and task-authorization scenario.
2. **Grouped `node --test` runner totals (`279` top-level `test(...)` blocks):** In `tests/integration/authz.test.cjs`, the `204` role-matrix checks (`34` endpoint definitions × `6` actors) are grouped into `34` per-endpoint `test(...)` blocks (`204 - 34 = 170` fewer top-level blocks), while `tests/integration/pagination.test.cjs` runs `1` standalone `test(...)` control confirming PostgREST's 1,000-row cap outside `pagination-results.json` (`448 - 170 + 1 = 279`). In addition, multi-step scenarios in `task-status.test.cjs` and `task-authz.test.cjs` execute multiple HTTP assertions with full 10-table before/after database snapshots inside a single `scenario(...)` block.

| Suite / Check | Baseline (`efd8a2f`) | Phase 2 (`172b8ff`) | Phase 3 (`205f8e8`) | Phase 4 (`3522068`) | Phase 5 (`1243ad1`) |
|---|---|---|---|---|---|
| Endpoint authorization (`authz-results.json`) | 231/237 | 237/237 | 240/240 | 240/240 | **240/240** |
| Direct DB & RPC access (`rls-results.json`) | 80/80 (+2 open `todo`) | 80/80 (+2 open `todo`) | 82/82 | 82/82 | **82/82** |
| Product rules P1–P8 (`business-results.json`) | 12/48 | 48/48 | 48/48 | 48/48 | **48/48** |
| Completeness past 1,000 rows (`pagination-results.json`) | 11/30 | 30/30 | 30/30 | 30/30 | **30/30** |
| Request collection bounds (`limits-results.json`) | — | — | 15/15 (8/15 pre-fix) | 15/15 | **15/15** |
| Task status & report clarity (`task-status-results.json`) | — | — | — | 16/16 (7/16 pre-fix) | **16/16** |
| Task creation, edit, credit & delete (`task-authz-results.json`) | — | — | — | — | **17/17** (7/17 pre-fix) |
| **Total recorded JSON cases** | **334/395** (61 fail) | **395/395** | **415/415** | **431/431** | **448/448** (+1 cap control) |
| **Grouped `node --test` integration blocks** | **165 pass, 61 fail, 2 todo** (228) | **226 pass, 0 fail, 2 todo** (228) | **246/246 pass** | **262/262 pass** | **279/279 pass** (0 fail, 0 todo) |
| Fast unit & rule tests (`npm test`, no DB) | 6/6 | 12/12 | 14/14 | 16/16 | **17/17** |
| Lint (`npm run lint`), type check (`tsc --noEmit`), `npm run build` | Pass (7 lint warnings) | Pass (7 warnings) | Pass (7 warnings) | Pass (7 warnings) | **Pass (0 errors, 7 warnings)** |

## 4. Summary of verified fixes

### Phases 2–4 foundations
- **Completeness beyond PostgREST's 1,000-row cap (`e5e5919`):** `lib/supabase/paginate.ts` pages in deterministic order and batches `.in()` filters. With `3,000` seeded evidence items, report counting increased from `1,000` to `3,000`, project-page reads returned the intended `2,000` newest rows in exact order, repeat GitHub sync went from HTTP `500` (unique-constraint collision on unseen rows) to HTTP `200` with `0` duplicates, and 400-project listing went from HTTP `500` (`URI too long`) to HTTP `200`.
- **Reviewer read-only enforcement & scoring rules P1–P8 (`da7552a`..`4856294`):** Blocked 6 reviewer write paths (sync, task confirm/unconfirm, dispute create/withdraw, manual evidence confirm); weighted teammate-confirmed tasks at `1.0` matching published rules (P1); preserved departed members' task shares as uncredited instead of redistributing them to remaining assignees (P2); excluded reviewer activity from diluting contributor shares (P3); prevented replayed GitHub merges older than a manual status change from re-closing reopened tasks (P4); surfaced upstream GitHub sync failures as HTTP `502` instead of `200` `"0 new items"` (P6); cleared confirmations when assignees, split, size, category, title, description, or link change (P7); and unified merge-commit weighting (`0.2`) across manual sync and webhooks (P8).
- **Invite lookup restriction, uncached public routes & collection bounds (`77ebef7`, `46cdb5e`, `205f8e8`):** Restricted direct execution of `public.get_invite_by_token(text)` to `service_role` (resolving the 2 Phase 2 `todo` checks so `anon` and `authenticated` direct RPC calls fail with Postgres `42501`); added `fetchCache = "force-no-store"` to `/api/invite/[token]` and `/api/verify/[reportId]` so used/revoked invites and deleted workspaces stop resolving immediately; and added pre-item collection size checks (`lib/api/limits.ts`) ahead of per-item Zod 3 validation (`8/15 → 15/15`). After `request.json()` parses the JSON payload (`O(bytes)`), `boundedArray` checks `Array.prototype.length > max` in `O(1)`, whereas `boundedRecord` (used for custom `split` maps) evaluates `Object.keys(input).length > max`, which enumerates all `k` own object keys (`O(k)`) before skipping per-entry Zod key/value schema validation and per-entry issue allocation.
- **Task status authorization & active-member vs. former-member report percentages (`3522068`):** Restricted `PATCH` status transitions to the leader or a current assignee (`7/16 → 16/16`) while keeping peer confirmation open to eligible non-assignees, and clarified how report percentages behave after a member is removed without altering `lib/scoring/engine.ts` or invalidating existing report seals:
  - Active members' `contributionShare` values always normalize to **100% of remaining active-member credit** — **not** 100% of all historical project work when former-member task credit exists.
  - When former members hold `F%` (`formerMemberShare`) of total scored work from done tasks, active members collectively represent `(100 - F)%` (`activeShareOfTotal`) of total scored work; an active member's reported `X%` is `X%` **of active credit** (`X% × (100 - F)%` of total scored work), while raw `taskPoints` stay unchanged and a departed co-assignee's task share is never handed to remaining assignees.
  - Concrete verified fixture (`task-status.test.cjs`, `5.0` pts total): Report v1 scores Alice `2.8` pts (`56%`), Bob `1.2` pts (`24%`), and leader `1.0` pt (`20%`). After Bob is removed, Report v2 preserves `formerMemberShare = 24%` (`1.2` pts uncredited) and `activeShareOfTotal = 76%` (`3.8` pts), reporting Alice at `73.68%` (`2.8 / 3.8`) and leader at `26.32%` (`1.0 / 3.8`), explicitly labeled `"of active credit"` alongside the `"Former member"` `"Uncredited"` (`24% of total scored work`) card on both private and public sealed reports.

### Phase 5 task authorization rules (`1243ad1`)

Shared pure helpers in `lib/tasks.ts` (`canEditTask`, `canChangeTaskStatus`, `canChangeTaskCreditFields`, `createTaskPermissionError`, `deleteTaskPermissionError`, `canDeleteTask`) drive both API route guards (`app/api/workspaces/[id]/tasks/route.ts`, `app/api/workspaces/[id]/tasks/[taskId]/route.ts`) and UI controls (`BoardTab.tsx`, `TaskModal.tsx`, `SuggestTasksModal.tsx`). All server checks run against persisted database rows before any write.

| Rule | Enforced behaviour | Pre-fix at `3522068` | At `1243ad1` |
|---|---|---|---|
| **R1: Existing-task reassignment** | Changing `assigneeIds` on an existing task (`PATCH`) is **leader-only** (compared as normalized sets; clears custom split and confirmations on change). Closes the **two-step reassignment bypass** where an unassigned member could first `PATCH` themselves into `assigneeIds` and then `PATCH` `status: "done"`. Non-leaders also cannot self-assign onto an unassigned task via `PATCH`. | Both steps returned `200` and mutated DB | Both steps return `403`, `0` rows changed |
| **R2: Existing-task edits & moves** | Only the **project leader or a current assignee** may `PATCH` or reorder an existing task (`title`, `description`, `status`, `dueDate`, `link`, `position`). Unassigned members and reviewers are view-only on that task (eligible unassigned members can still peer-confirm `done` tasks via `/confirm`). | Unassigned member `PATCH` returned `200` | `403`, `0` rows changed |
| **R3: Task creation (`POST /tasks`)** | Leaders may create any assignable single or bulk task. Non-leader members may create tasks only assigned to **themselves (`[userId]`) or unassigned (`[]`)**, and may create in `status: "done"` only when self-assigned (recorded with `confirmed_by: []`, `self_reported` at 70% weight until verified). Mixed valid/invalid bulk payloads fail atomically before insert. | Member assigned others / shared / unassigned `done` (`201`) | `403`, `0` rows inserted |
| **R4: Credit-affecting fields** | `size` and `category` may be set at creation (`POST`), including AI backlog drafts, but changing `size` or `category` on an existing task (`PATCH`) is **leader-only** (and clears confirmations). Combined payloads mixing valid ordinary edits with unauthorized `size`, `category`, or `assigneeIds` edits fail atomically. | Assignee changed `size`/`category` (`200`) | `403`, `0` rows changed |
| **R5: Task deletion (`DELETE`)** | Leaders may delete any open or `done` task in an active project. Direct `DELETE` on `done` tasks is **leader-only** (`403` for non-leaders); on open (`todo`/`in_progress`) tasks, a non-leader may delete only if `created_by === userId` **and** no other teammate is assigned. *(Note: a member who both created and is sole assignee of a `done` task can still reopen it under R2 and then delete it as an open self-owned task; see Section 6.)* | Creator deleted own `done` task directly and deleted reassigned/shared open tasks (`200`) | `403`, `0` rows changed |

**Alignment of pre-existing tests (no weakened assertions):**
- `tests/integration/authz.test.cjs`: The 6-actor role-matrix `DELETE task` row now targets a member-created sole-assigned open task (`ownOpenTask`) rather than the shared two-assignee task (`openTask`), while shared-task deletion denial (`403`, unchanged DB) is asserted in `tests/integration/task-authz.test.cjs`.
- `tests/integration/business.test.cjs`: Four P7 confirmation-invalidation cases that edit leader-only fields (`assigneeIds`, `size`, `category`) now execute as `leader`, while ordinary-field P7 cases (`title`, `description`, `link`, `position`, `dueDate`, unchanged save) still execute as `member`; all 48 P1–P8 assertions are unchanged.
- `tests/integration/task-status.test.cjs`: Upgraded the Phase 4 temporary non-status edit check from `200` to `403` with a 10-table unchanged-database assertion.

## 5. Exact reproduction commands

Requires Node.js `>=22`, npm, Docker Desktop (running), and ~4 GB of free disk space for local Supabase container images. None of these commands touch `.env.local`, hosted Supabase, GitHub, or Gemini.

### Verify current Phase 5 commit (`1243ad1`)

```bash
cd TrackOS
git checkout 1243ad1
npm ci
npm test
npm run lint
npx tsc --noEmit --incremental false
NEXT_TELEMETRY_DISABLED=1 npm run build
npm run test:integration
npx --yes supabase@2.122.1 stop --workdir tests/integration --no-backup
```

### Reproduce Phase 5 pre-fix failures (`7/17` pass, `10/17` fail at `3522068`)

```bash
cd TrackOS
git worktree add --detach ../trackos-phase4 3522068
cp tests/integration/task-authz.test.cjs ../trackos-phase4/tests/integration/
cd ../trackos-phase4
npm ci
npm run test:integration -- task-authz
npx --yes supabase@2.122.1 stop --workdir tests/integration --no-backup
cd ../TrackOS && git worktree remove --force ../trackos-phase4
```

### Reproduce historical baseline (`63403c9` / `efd8a2f`)

```bash
cd TrackOS
git worktree add --detach ../trackos-baseline efd8a2f
cd ../trackos-baseline
git checkout 172b8ff -- tests/integration
git checkout fd2b434 -- tests/integration/business.test.cjs
npm ci
npm run test:integration
npx --yes supabase@2.122.1 stop --workdir tests/integration --no-backup
cd ../TrackOS && git worktree remove --force ../trackos-baseline
```

## 6. Operational deployment notes and remaining limitations

### Before deploying to an existing environment
- **Isolate branch previews from production Supabase:** Because API routes authenticate in application code and query Postgres with `SUPABASE_SERVICE_ROLE_KEY` (which bypasses RLS by design), never attach unreviewed branch or pull-request preview deployments to production Supabase credentials. Point preview environments to a separate non-production Supabase project or disable preview builds until database and route changes are reviewed.
- **Runtime version:** Configure the hosting platform to use **Node.js 22.x** (`package.json` enforces `>=22`; `@supabase/supabase-js` does not initialize on Node 20).
- **Database migration:** Apply `supabase/migrations/20261225_restrict_invite_lookup.sql` in the Supabase SQL editor (idempotent; existing invite links and tokens remain valid through the server route). Do not re-run `supabase/invite_policies.sql` after RLS lockdown migrations.
- **Clean production build:** `npm run test:integration` builds `.next` against disposable local settings (`127.0.0.1` / `trackos.example.test`). Always build fresh with production environment variables (or deploy from Git) rather than uploading a local `.next` folder.
- **GitHub API tokens & existing reports:** Because failed GitHub fetches now return HTTP `502` instead of succeeding with missing items, large public repositories (>60 unauthenticated requests/hour) and private-repository push webhooks need a saved integration token or `GITHUB_TOKEN`. Previously generated reports keep their stored snapshots until regenerated.

### Remaining technical, dependency, and deployment limitations
- **Task permission boundary nuances (including allowed reopen-then-delete path):**
  - **Allowed two-step reopen-then-delete on sole self-created tasks:** Direct `DELETE` of any `done` task by a non-leader returns HTTP `403` (R5), and the UI hides `"Delete"` while a task is `done`. However, because current assignees are permitted to reopen tasks they are assigned to (`PATCH` `done → in_progress` or `todo` under R2 — which writes `task.status_changed` to `audit_events`, clears `confirmed_by`, and excludes the task from subsequent reports), a non-leader member who **both created a task (`created_by === userId`) and is its sole assignee (`assignee_ids` has only `userId`)** can legitimately reopen their own task and then `DELETE` that open self-owned task (writing `task.deleted` to `audit_events`). This path remains strictly bounded to a member's own self-created sole work: it **cannot** delete leader-created tasks (`created_by !== userId`), shared tasks (`assignee_ids` includes another teammate, and non-leaders cannot remove co-assignees under R1), or tasks assigned to someone else.
  - **Unassigned backlog tasks created by a non-leader:** A member who creates an open unassigned task (`assignee_ids = []`) can delete it (R5) but cannot edit or self-assign it via `PATCH` (R1/R2); the leader assigns backlog tasks, or the creator can delete and recreate it self-assigned.
  - **GitHub PR status automation:** Merging a PR mentioning `closes KEY-12` (newer than the task's last manual status change) moves open tasks to `done` based on connected repository activity without checking whether the PR merger is listed in `task.assignee_ids` (verification weight linkage still requires an assigned author).
- **Active-member percentage normalization & standalone GitHub items:**
  - Active-member report percentages sum to `100%` of **remaining active credit** (`100% - formerMemberShare` of total scored work), not `100%` of total historical work when former-member task shares exist. Consumers must read `member_results[].contributionShare` together with `scoring_logic.formerMemberShare` (as the private and public report UIs now display).
  - Only done-task shares (and commits linked to shared tasks) are preserved in `formerMemberShare`. A departed member's standalone non-task GitHub commits and reviews become unattributed and drop out of category denominators, so remaining contributors' relative shares in those GitHub categories still increase.
  - GitHub sync caps (`1,000` commits, `300` PRs, `300` issues, reviews for `100` PRs, one review page per PR) and non-transactional multi-step sync writes remain unchanged. Deleting the highest-numbered task allows its number to be reused.
- **Dependency advisories (`npm audit --omit=dev`: 1 critical, 3 high at audit time):**
  - `next@14.2.35` has open upstream App Router advisories (including Server Component denial-of-service advisories, plus image-optimizer advisories reachable in principle via the single local logo usage) with no patched `14.x` release. **Managed hosting such as Vercel does not eliminate all risk:** any provider-level edge mitigations apply only to specific vendor-covered advisories on that host, offer zero protection for self-hosted deployments, and do not substitute for upgrading the application to a patched Next.js `15.5.x` + React `19` release line (migration outline in `PHASE2_REPORT.md`).
  - `zod` (`3.x`, installed below `4.6.6`): unbounded collection issue-amplification is mitigated only on schemas wrapped with `boundedArray` / `boundedRecord` (`lib/api/limits.ts`). Furthermore, while `boundedArray` checks `value.length` in `O(1)`, `boundedRecord` still performs `O(k)` `Object.keys()` enumeration over parsed keys, and `readJson` (`lib/api/auth.ts`) parses the full request body via `request.json()` (`O(bytes)`) with no application-level byte-size cap before JSON parsing.
  - Transitive `postcss` / `source-map-js` advisories via `next` apply to build-time CSS processing of repository source files.
- **Deployment & operational posture:**
  - `Dockerfile` runs `CMD ["npm", "run", "dev"]` for local development only and is not a hardened production container image.
  - GitHub webhook signature checks use a single server-level `GITHUB_WEBHOOK_SECRET` across connected workspaces rather than per-integration secrets.
  - Member, dispute, and report lists are not paginated; new-card default positioning inspects up to 500 tasks; reviewers can trigger stateless AI digest text generation (consumes AI quota without mutating DB state); and no CI pipeline runs unit, lint, type-check, build, or Docker integration checks automatically on push/PR.
- **Measurement boundaries:** All evidence is local and synthetic. Latency, throughput, concurrency under load, and live production traffic were not measured and must not be claimed. TrackOS enforces access control in Next.js API routes using the service-role client behind deny-all browser RLS — do not describe this architecture as per-role Postgres RLS policies.

## 7. Defensible résumé claims (local, synthetic verification only)

1. *"Audited and hardened a Next.js / Supabase team contribution platform across 27 API route files (40 HTTP handlers), building an isolated local Postgres + Auth integration suite of 448 recorded scenarios (279 `node --test` blocks) with stubbed external APIs."*
2. *"Closed role-based and object-level authorization gaps — including 6 reviewer write violations, direct browser execution of a server-only invite RPC, a two-step task self-assignment status bypass, and non-leader credit-field/completed-task tampering — verified across 273 endpoint and task-permission cases plus 82 deny-all RLS and RPC checks."*
3. *"Eliminated silent PostgREST 1,000-row truncation via deterministic range pagination and batched `.in()` queries; in 3,000-row synthetic tests, contribution reports counted all 3,000 items (up from 1,000) and repeat GitHub syncs went from HTTP 500 constraint failures to idempotent HTTP 200 updates."*
4. *"Resolved 8 contribution-scoring, confirmation-invalidation, and GitHub-sync defects (verified by 48 deterministic regression scenarios, 12/48 → 48/48), preserving departed teammates' task shares as uncredited rather than redistributing their credit to remaining members."*

Use these statements only for the work you personally review, rerun, and can explain end-to-end.
