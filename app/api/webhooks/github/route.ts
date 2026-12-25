// GitHub webhook: push, pull_request, pull_request_review.
// Requires GITHUB_WEBHOOK_SECRET (the same secret entered in GitHub's webhook settings).

import { NextResponse } from "next/server";
import { createHmac, timingSafeEqual } from "crypto";
import { createAdminClient } from "@/lib/supabase/admin";
import { GitHubFetchError, GitHubSyncService, type NormalizedEvidence } from "@/lib/integrations/github";
import { GITHUB_SYNC_VERSION, isStalePullRequest, toEvidenceRow } from "@/lib/integrations/ingest";
import { fetchAll } from "@/lib/supabase/paginate";
import { applyTaskAutomation } from "@/lib/integrations/taskAutomation";
import { createActorResolver, loadMemberIdentities } from "@/lib/identity";

export const dynamic = "force-dynamic";

function validSignature(rawBody: string, header: string | null, secret: string): boolean {
  if (!header?.startsWith("sha256=")) return false;
  const expected = Buffer.from(createHmac("sha256", secret).update(rawBody).digest("hex"), "hex");
  const actual = Buffer.from(header.slice("sha256=".length), "hex");
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}

export async function POST(request: Request) {
  const secret = process.env.GITHUB_WEBHOOK_SECRET;
  if (!secret) {
    return NextResponse.json(
      { error: "Webhook secret isn't configured on the server (GITHUB_WEBHOOK_SECRET)." },
      { status: 503 }
    );
  }

  const rawBody = await request.text();
  if (!validSignature(rawBody, request.headers.get("x-hub-signature-256"), secret)) {
    return NextResponse.json({ error: "Invalid signature" }, { status: 401 });
  }

  const eventType = request.headers.get("x-github-event");
  if (eventType === "ping") return NextResponse.json({ message: "Webhook connected." });
  if (!eventType || !["push", "pull_request", "pull_request_review"].includes(eventType)) {
    return NextResponse.json({ message: `Ignored event: ${eventType || "unknown"}` });
  }

  let payload: any;
  try {
    payload = JSON.parse(rawBody);
  } catch {
    return NextResponse.json({ error: "Invalid JSON payload" }, { status: 400 });
  }

  const fullName = String(payload.repository?.full_name || "").toLowerCase();
  if (!fullName) return NextResponse.json({ error: "No repository in payload" }, { status: 400 });
  const [owner, repo] = fullName.split("/");

  try {
    const admin = createAdminClient();
    // "error" means the last manual sync failed; deliveries still count
    const { data: integrations, error } = await fetchAll((from, to) =>
      admin
        .from("integrations")
        .select("id, workspace_id, selected_resources, credential_ref", { count: "exact" })
        .eq("provider", "github")
        .in("status", ["active", "error"])
        .order("id")
        .range(from, to)
    );
    if (error) throw error;

    const matching = (integrations as any[]).filter((i) => {
      const res = i.selected_resources || {};
      return String(res.fullName || res.repo || "").toLowerCase() === fullName;
    });
    if (matching.length === 0) return NextResponse.json({ message: "No project uses this repository." });

    const service = new GitHubSyncService();
    const events: NormalizedEvidence[] = [];
    const pushed: string[] =
      eventType === "push" && Array.isArray(payload.commits) ? payload.commits.map((c: any) => String(c.id)) : [];

    if (eventType === "pull_request" && payload.pull_request) {
      events.push(service.normalizePullRequest(payload.pull_request, owner, repo));
    } else if (eventType === "pull_request_review" && payload.review && payload.pull_request) {
      if (payload.review.submitted_at) {
        events.push(
          service.normalizeReview(payload.review, payload.pull_request.number, payload.pull_request.html_url)
        );
      }
    }

    // Each project reads commit details with its own token, never another project's
    const lookups = new Map<string, Promise<NormalizedEvidence[]>>();
    const commitsFor = (token: string | null) => {
      const cacheKey = token || "";
      if (!lookups.has(cacheKey)) {
        const head = String(payload.after || pushed[pushed.length - 1]);
        lookups.set(cacheKey, new GitHubSyncService(token).fetchCommits(owner, repo, head, pushed));
      }
      return lookups.get(cacheKey)!;
    };

    let processed = 0;
    let fetchFailures = 0;
    let saveFailures = 0;
    for (const integration of matching) {
      const workspaceId = integration.workspace_id as string;
      try {
        const { data: workspace, error: wsError } = await admin
          .from("workspaces")
          .select("id, name, task_key, status")
          .eq("id", workspaceId)
          .maybeSingle();
        if (wsError) throw wsError;
        if (!workspace) continue;

        const found =
          pushed.length > 0 ? await commitsFor(integration.credential_ref || process.env.GITHUB_TOKEN || null) : events;
        const resolve = createActorResolver(await loadMemberIdentities(admin, workspaceId));
        let rows = found.map((e) => toEvidenceRow(workspaceId, e, resolve));

        // PRs update in place (e.g. when merged); commits and reviews are insert-once
        if (eventType === "pull_request" && rows.length > 0) {
          const { data: stored, error: storedError } = await admin
            .from("evidence_items")
            .select("source_id, actor_id, attribution_confidence, metadata")
            .eq("workspace_id", workspaceId)
            .eq("source", "github_pr")
            .in("source_id", rows.map((r) => r.source_id));
          if (storedError) throw storedError;
          const bySource = new Map((stored || []).map((r: any) => [r.source_id, r]));
          rows = rows
            .filter((r) => !isStalePullRequest(bySource.get(r.source_id), r))
            .map((r) => {
              const prev = bySource.get(r.source_id);
              return !r.actor_id && prev?.actor_id
                ? { ...r, actor_id: prev.actor_id, attribution_confidence: prev.attribution_confidence, mapping_status: "mapped" }
                : r;
            });
        }
        if (rows.length === 0) continue;

        const { error: upsertError } = await admin.from("evidence_items").upsert(rows, {
          onConflict: "workspace_id,source,source_id,sync_version",
          ignoreDuplicates: eventType !== "pull_request",
        });
        if (upsertError) throw upsertError;

        await applyTaskAutomation(
          admin,
          workspace as any,
          rows.map((r) => ({
            source: r.source,
            summary: r.summary,
            description: r.description,
            metadata: r.metadata as Record<string, any>,
            actorId: r.actor_id,
            timestamp: r.timestamp,
          })),
          null
        );

        const { error: stampError } = await admin
          .from("integrations")
          .update({ last_synced_at: new Date().toISOString(), sync_cursor: GITHUB_SYNC_VERSION })
          .eq("id", integration.id);
        if (stampError) throw stampError;
        processed += rows.length;
      } catch (err) {
        console.error(`GitHub webhook failed for workspace ${workspaceId}:`, err);
        if (err instanceof GitHubFetchError) fetchFailures++;
        else saveFailures++;
      }
    }

    // A failed delivery shows as failed in GitHub and is safe to redeliver
    if (fetchFailures + saveFailures > 0) {
      return NextResponse.json(
        {
          error: fetchFailures
            ? "Couldn't read commit details from GitHub. Redeliver this event or run a manual sync."
            : "Couldn't save this event. Redeliver it or run a manual sync.",
          processed,
        },
        { status: saveFailures ? 500 : 502 }
      );
    }

    return NextResponse.json({ success: true, event: eventType, processed });
  } catch (err) {
    console.error("GitHub webhook error:", err);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}
