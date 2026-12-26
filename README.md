# TrackOS

![TrackOS — Who gets credit for shared work? Task cards connect to a contribution report.](docs/media/trackos.webp)

**When Bob leaves the team, who gets his 1.2 points?** In the local Phase 5 demo, nobody does. Alice keeps her 2.8 points, yet her share of **active-member credit** rises from **56% to 73.7%**.

TrackOS helps small teams divide credit for shared tasks. Teammates can confirm completed work or link it to GitHub commits and pull requests. The board turns that evidence into a draft contribution report, so the team can flag missing work or challenge a split before the leader publishes it.

**[Open the live TrackOS app](https://track-os-pearl.vercel.app/)** · Production application code [`63403c9`](https://github.com/Sarvesh5273/TrackOS/tree/63403c9c04e3708af0ea50bc28a0427a89db20c9)

> **Local Phase 5 evidence** · [**1,000 → 3,000 rows counted**](#the-report-stopped-at-1000-rows) in the same 3,000-row synthetic dataset. [448 recorded scenarios passed · 279 grouped test blocks passed](#what-the-tests-count)

The [Phase 5 review branch](https://github.com/Sarvesh5273/TrackOS/tree/phase-5/task-authorization-rules) remains unmerged. The demo and tests ran locally at [`1243ad1`](https://github.com/Sarvesh5273/TrackOS/commit/1243ad161b9e01f12549775bc29b40e2ee854573). Vercel deployed [`3480a6b`](https://github.com/Sarvesh5273/TrackOS/commit/3480a6b7daf75119aa58e3e2a29221d05eb9b49c) to Preview only. That Preview has since been retired.

[Walkthrough](#one-shared-task-two-reports) · [Engineering](#engineering-notes) · [Architecture](#architecture) · [Run locally](#run-locally) · [Evidence report](https://github.com/Sarvesh5273/TrackOS/blob/3480a6b7daf75119aa58e3e2a29221d05eb9b49c/docs/evidence/EVIDENCE_REPORT.md)

## One shared task, two reports

**Local Phase 5 demo** · Synthetic accounts on an isolated Supabase instance. Follow **AUTH-2** in the Done column.

![Local Phase 5 walkthrough from Alice and Bob’s 60/40 split through Maya’s confirmation to the two draft reports.](docs/media/workflow.gif)

Alice and Bob split the three-point **Integration tests** task 60/40. Maya, the project leader, isn’t assigned to this task, so she can select **I confirm this was done**. That raises its [scoring weight](https://github.com/Sarvesh5273/TrackOS/blob/1243ad161b9e01f12549775bc29b40e2ee854573/lib/scoring/engine.ts#L49-L60) from 70% to 100% without changing their split.

Bob confirmed **Implement login**, a two-point task that Alice and Maya split evenly. Alice now has **1.8 + 1.0 = 2.8 points** across the two cards.

[Board](docs/media/board.webp) · [Before confirmation](docs/media/confirm.webp) · [Confirmed split](docs/media/confirmed.webp) · [Report v1](docs/media/report-v1.webp) · [Report v2](docs/media/report-v2.webp)

<details>
<summary><strong>Compare the local reports before and after Bob leaves</strong></summary>

**Version 1** · All five points belong to current teammates.

![Local Phase 5 draft v1 with Alice at 56%, Bob at 24% and Maya at 20%.](docs/media/report-v1.webp)

**Version 2** · Maya removes Bob and regenerates the draft. The former-member row shows 1.2 uncredited points. Read the purple bars against the remaining 3.8 points.

![Local Phase 5 draft v2 with Alice at 73.7% and Maya at 26.3% of active credit. The former member holds 24% of the total.](docs/media/report-v2.webp)

</details>

## Engineering notes

### The report stopped at 1,000 rows

In the [baseline run](https://github.com/Sarvesh5273/TrackOS/blob/3480a6b7daf75119aa58e3e2a29221d05eb9b49c/docs/evidence/EVIDENCE_REPORT.md#1-commits-and-milestones-compared), the database held **3,000 synthetic evidence items**. PostgREST returned a successful response containing only the first 1,000. The report silently skipped the rest. A second GitHub sync also missed rows it had already stored and tried to insert them again.

| Same fixture | [Baseline](https://github.com/Sarvesh5273/TrackOS/blob/3480a6b7daf75119aa58e3e2a29221d05eb9b49c/docs/evidence/raw/baseline/pagination-results.json#L267-L320) | [Phase 5](https://github.com/Sarvesh5273/TrackOS/blob/3480a6b7daf75119aa58e3e2a29221d05eb9b49c/docs/evidence/raw/phase5/pagination-results.json#L247-L294) |
| --- | ---: | ---: |
| Items counted in the report | 1,000 | 3,000 |
| Project page, newest 2,000 requested | 1,000 | 2,000 |
| Second sync | HTTP 500 | HTTP 200, 0 new rows |

The [report query](https://github.com/Sarvesh5273/TrackOS/blob/1243ad161b9e01f12549775bc29b40e2ee854573/lib/reports/build.ts#L81-L88) orders evidence by creation time and then by unique ID, so ties have a stable order. The [pagination helper](https://github.com/Sarvesh5273/TrackOS/blob/1243ad161b9e01f12549775bc29b40e2ee854573/lib/supabase/paginate.ts#L12-L47) advances by the number of rows returned and skips duplicate IDs. A separate helper batches long ID filters. The project page keeps its own display limit.

### Who can change a task?

In the baseline, reviewers had [six ways to change project data](https://github.com/Sarvesh5273/TrackOS/blob/3480a6b7daf75119aa58e3e2a29221d05eb9b49c/docs/evidence/raw/baseline/authz-results.json), including confirming a task and starting a sync. In the [Phase 5 role checks](https://github.com/Sarvesh5273/TrackOS/blob/3480a6b7daf75119aa58e3e2a29221d05eb9b49c/docs/evidence/raw/phase5/authz-results.json), **all six return HTTP 403**. A teammate with edit access can still [confirm a finished task](https://github.com/Sarvesh5273/TrackOS/blob/1243ad161b9e01f12549775bc29b40e2ee854573/app/api/workspaces/%5Bid%5D/tasks/%5BtaskId%5D/confirm/route.ts#L21-L41) they weren’t assigned to.

Restricting who could move a task left a loophole. In [Phase 4](https://github.com/Sarvesh5273/TrackOS/tree/3522068afeda6cb2da61f13ad8280dc41b7e72fa), an unassigned member could add themselves to someone else’s task, then mark it Done. Both requests returned 200. Phase 5 [checks the stored task](https://github.com/Sarvesh5273/TrackOS/blob/1243ad161b9e01f12549775bc29b40e2ee854573/app/api/workspaces/%5Bid%5D/tasks/%5BtaskId%5D/route.ts#L42-L73) before applying edits. [Both requests now return 403](https://github.com/Sarvesh5273/TrackOS/blob/3480a6b7daf75119aa58e3e2a29221d05eb9b49c/docs/evidence/raw/phase5/task-authz-results.json#L1-L16), with no rows changed.

The [same rules](https://github.com/Sarvesh5273/TrackOS/blob/1243ad161b9e01f12549775bc29b40e2ee854573/lib/tasks.ts#L180-L239) drive the board controls. The leader or a current assignee can move a task. Only the leader can change an existing task’s assignees, size or category. The [task-permission suite](https://github.com/Sarvesh5273/TrackOS/blob/3480a6b7daf75119aa58e3e2a29221d05eb9b49c/docs/evidence/EVIDENCE_REPORT.md#4-summary-of-verified-fixes) went from **7/17 passing on Phase 4 to 17/17 on Phase 5**.

<details>
<summary><strong>What can a member create or delete?</strong></summary>

Members can create tasks for themselves or leave open tasks unassigned. Only the leader can directly delete a completed task. A member who created a task and is its sole assignee can reopen it, then delete it. Both steps appear in the audit history.

</details>

### Where Bob’s points go

The [original report](https://github.com/Sarvesh5273/TrackOS/blob/63403c9c04e3708af0ea50bc28a0427a89db20c9/lib/reports/build.ts) dropped departed assignees before scoring a shared task. That could give the remaining assignee credit for both people’s work. Phase 5 [keeps the original split](https://github.com/Sarvesh5273/TrackOS/blob/1243ad161b9e01f12549775bc29b40e2ee854573/lib/reports/build.ts#L186-L239) and [calculates active shares separately](https://github.com/Sarvesh5273/TrackOS/blob/1243ad161b9e01f12549775bc29b40e2ee854573/lib/scoring/engine.ts#L215-L238).

| Contributor | Raw points in both drafts | Before removal | After removal |
| --- | ---: | ---: | ---: |
| Alice | 2.8 | 56% | **73.68% of active credit** |
| Maya | 1.0 | 20% | 26.32% of active credit |
| Bob | 1.2 | 24% | Uncredited · 24% of total |

Both tasks in this demo are confirmed and in one category. **3.8 of 5 points remain active (76%)**, so Alice’s share is **2.8 ÷ 3.8 = 73.68%**. The screen rounds to one decimal place. The [regression test](https://github.com/Sarvesh5273/TrackOS/blob/1243ad161b9e01f12549775bc29b40e2ee854573/tests/integration/task-status.test.cjs#L268-L344) checks raw points, then publishes the second report locally and [verifies its seal](https://github.com/Sarvesh5273/TrackOS/blob/3480a6b7daf75119aa58e3e2a29221d05eb9b49c/docs/evidence/raw/phase5/task-status-results.json#L183-L203).

This treatment covers completed task shares. A former member’s standalone GitHub commits and reviews become unattributed and drop out of their category totals.

## Architecture

```mermaid
flowchart TD
    accTitle: How TrackOS builds and verifies a contribution report
    board["Task board"] --> api["Next.js API routes"]
    git["GitHub · optional"] -. sync or webhook .-> api
    api <-->|Session| auth["Supabase Auth"]
    api <-->|Service role| db[("Supabase PostgreSQL")]
    api -->|Tasks and evidence| score["Scoring engine"]
    score -->|Leader publishes draft| seal["HMAC-sealed report"]
    seal --> publicView["Public verification"]
    classDef accent fill:#231534,stroke:#ad80fa,color:#faf6ff
    class api,score,seal accent
```

[Next.js routes](https://github.com/Sarvesh5273/TrackOS/blob/1243ad161b9e01f12549775bc29b40e2ee854573/lib/api/auth.ts#L43-L90) check the user’s session, membership and permissions. PostgreSQL row-level security denies direct browser table access. The server’s service role bypasses RLS, so the routes must enforce project permissions.

Publishing [seals the results and snapshot with HMAC-SHA256](https://github.com/Sarvesh5273/TrackOS/blob/1243ad161b9e01f12549775bc29b40e2ee854573/lib/reports/seal.ts#L48-L86). The [public route](https://github.com/Sarvesh5273/TrackOS/blob/1243ad161b9e01f12549775bc29b40e2ee854573/app/api/verify/%5BreportId%5D/route.ts) checks the seal when reading a report. A valid seal tells readers the signed content is unchanged. The percentages are estimates. The team still has to judge whether the split was fair.

## Run locally

Use **Node.js 22.x** and npm. From a fresh clone on `main`, the fast tests need no database.

```sh
npm ci
npm test
```

<details>
<summary><strong>Start the board on main</strong></summary>

Use a separate development Supabase instance. Copy its URL and keys into an untracked `.env.local`. Keep the service-role key server-only.

```dotenv
NEXT_PUBLIC_SUPABASE_URL=...
NEXT_PUBLIC_SUPABASE_ANON_KEY=...
SUPABASE_SERVICE_ROLE_KEY=...
NEXT_PUBLIC_APP_URL=http://localhost:3000
```

For a fresh database, apply these files in order.

1. [schema.sql](supabase/schema.sql)
2. [invite_policies.sql](supabase/invite_policies.sql)
3. [20260910_add_project_brief.sql](supabase/migrations/20260910_add_project_brief.sql)
4. [20260930_task_board.sql](supabase/migrations/20260930_task_board.sql)
5. [20260930_lock_down_rls.sql](supabase/migrations/20260930_lock_down_rls.sql)

Configure GitHub sign-in or email magic links in Supabase Auth. Allow `http://localhost:3000/auth/callback`, run `npm run dev` and open `http://localhost:3000`. The board and reports work without GitHub sync or a Gemini key. For code checks, run `npm run lint` and `npm run build`.

</details>

<details>
<summary><strong>Reproduce Phase 5 with Docker in a separate worktree</strong></summary>

The [verified Phase 5 commit](https://github.com/Sarvesh5273/TrackOS/commit/1243ad161b9e01f12549775bc29b40e2ee854573) adds `npm run test:integration`, which is unavailable on `main`. Start Docker and use a full clone with the review branch fetched. The runner **resets the local `trackos-test` database** and rebuilds `.next` with test settings. Use a disposable instance.

```sh
git worktree add --detach ../trackos-check 1243ad161b9e01f12549775bc29b40e2ee854573
cd ../trackos-check
npm ci
npm test
npm run lint
npx tsc --noEmit --incremental false
npm run test:integration
npx --yes supabase@2.122.1 stop --workdir tests/integration --no-backup
```

The [runner](https://github.com/Sarvesh5273/TrackOS/blob/1243ad161b9e01f12549775bc29b40e2ee854573/tests/integration/run.cjs) uses real local Auth, PostgreSQL and a production-mode Next.js build. It [stubs GitHub and Gemini](https://github.com/Sarvesh5273/TrackOS/blob/1243ad161b9e01f12549775bc29b40e2ee854573/tests/integration/lib/net-stub.cjs). The [schema order](https://github.com/Sarvesh5273/TrackOS/blob/1243ad161b9e01f12549775bc29b40e2ee854573/tests/integration/schema-order.txt) includes one additional invite migration. The [evidence report](https://github.com/Sarvesh5273/TrackOS/blob/3480a6b7daf75119aa58e3e2a29221d05eb9b49c/docs/evidence/EVIDENCE_REPORT.md#5-exact-reproduction-commands) includes the earlier failure reproductions.

</details>

### What the tests count

The [seven Phase 5 JSON result files](https://github.com/Sarvesh5273/TrackOS/tree/3480a6b7daf75119aa58e3e2a29221d05eb9b49c/docs/evidence/raw/phase5) record **448 passing scenarios**. The runner reports **279 passing test blocks**. It groups 204 role checks into 34 blocks and adds one separate row-cap control (`448 − 204 + 34 + 1 = 279`). These synthetic checks cover specific rules and regressions. They don’t measure production usage or establish comprehensive security.

<details>
<summary><strong>Migration, deployment and sharing precautions</strong></summary>

- Apply only missing migrations on existing databases. **Never rerun `invite_policies.sql` after RLS lockdown.** It reopens invite access. Rotate any GitHub tokens stored before lockdown.
- Phase 5 requires [20261225_restrict_invite_lookup.sql](https://github.com/Sarvesh5273/TrackOS/blob/1243ad161b9e01f12549775bc29b40e2ee854573/supabase/migrations/20261225_restrict_invite_lookup.sql) after lockdown. It limits invite lookup to the service role. Existing links still work through the server. If the old policies were reapplied, restore lockdown and then the Phase 5 restriction on that version.
- Keep branch previews isolated from production Supabase. Use Node 22.x and build fresh with the target environment. Never deploy the integration runner’s `.next` folder. The Dockerfile runs the development server.
- For remote invites, match `NEXT_PUBLIC_APP_URL` and the Supabase Site URL to the public HTTPS origin and allow its `/auth/callback` redirect. A localhost invite only works on the host machine.
- Configure a stable server-only `REPORT_SIGNING_SECRET` of at least 16 characters. Otherwise the signing key derives from the service-role key. Changing the effective key breaks verification of older seals. Existing reports retain their snapshots until regenerated. Review names, task titles, shares and unresolved issues before publishing.
- Webhooks require `GITHUB_WEBHOOK_SECRET`. For private push events and larger syncs, supply a saved integration token or server-side `GITHUB_TOKEN`. Phase 5 surfaces upstream fetch failures as HTTP 502. Optional AI features use `GEMINI_API_KEY` and `GEMINI_MODEL`.

</details>

[Full evidence at `3480a6b`](https://github.com/Sarvesh5273/TrackOS/blob/3480a6b7daf75119aa58e3e2a29221d05eb9b49c/docs/evidence/EVIDENCE_REPORT.md) · [Known limits and dependency advisories](https://github.com/Sarvesh5273/TrackOS/blob/3480a6b7daf75119aa58e3e2a29221d05eb9b49c/docs/evidence/EVIDENCE_REPORT.md#6-operational-deployment-notes-and-remaining-limitations)
