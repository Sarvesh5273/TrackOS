import { NextResponse } from "next/server";
import { HttpError, audit, dbError, handle, loadWorkspace, requireMember } from "@/lib/api/auth";
import { createClient } from "@/lib/supabase/server";
import { GitHubFetchError, GitHubSyncService } from "@/lib/integrations/github";
import { GITHUB_SYNC_VERSION, RECONCILE_COLUMNS, canonicalChanges, toEvidenceRow } from "@/lib/integrations/ingest";
import { fetchAll } from "@/lib/supabase/paginate";
import type { AdminClient } from "@/lib/supabase/admin";
import { applyTaskAutomation } from "@/lib/integrations/taskAutomation";
import { createActorResolver, loadMemberIdentities } from "@/lib/identity";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

async function markFailed(admin: AdminClient, integrationId: string, message: string) {
  const { error } = await admin
    .from("integrations")
    .update({ status: "error", error_message: message.slice(0, 300) })
    .eq("id", integrationId);
  if (error) console.error("Couldn't record the sync failure:", error.message);
}

export async function POST(_request: Request, { params }: { params: { id: string } }) {
  return handle(async () => {
    const { admin, user } = await requireMember(params.id, { edit: true });
    const workspace = await loadWorkspace(admin, params.id);

    const { data: integration, error: intError } = await admin
      .from("integrations")
      .select("*")
      .eq("workspace_id", params.id)
      .eq("provider", "github")
      .order("created_at", { ascending: false })
      .limit(1)
      .maybeSingle();
    if (intError) throw dbError(intError);
    if (!integration) throw new HttpError(400, "Connect a GitHub repository first.");

    const res = (integration.selected_resources || {}) as Record<string, any>;
    const [owner, repo] = res.owner && res.name ? [res.owner, res.name] : String(res.repo || "").split("/");
    if (!owner || !repo) throw new HttpError(400, "The saved repository is invalid. Reconnect GitHub.");

    // Token: saved PAT -> the caller's GitHub sign-in token -> server GITHUB_TOKEN -> none (public repos)
    const {
      data: { session },
    } = await createClient().auth.getSession();
    const token = integration.credential_ref || session?.provider_token || process.env.GITHUB_TOKEN || null;

    let normalized;
    try {
      normalized = await new GitHubSyncService(token).syncRepository({
        owner,
        repo,
        since: workspace.start_date ? new Date(workspace.start_date) : undefined,
        until: workspace.end_date ? new Date(new Date(workspace.end_date).getTime() + 24 * 3600 * 1000) : undefined,
      });
    } catch (err) {
      console.error("GitHub fetch failed:", err);
      const what = err instanceof GitHubFetchError ? err.resources.join(", ") : "the repository";
      const message = `GitHub sync failed while reading ${what}. Nothing was saved. Check repository access or the rate limit, then try again.`;
      await markFailed(admin, integration.id, message);
      throw new HttpError(502, message, "GITHUB_SYNC_FAILED");
    }

    // Writes are not one transaction, so keep count and say so if they stop part way.
    // Every step can safely be repeated by running sync again.
    const saved = { newItems: 0, updatedItems: 0, rematched: 0 };
    try {
      const members = await loadMemberIdentities(admin, params.id);
      const resolve = createActorResolver(members);
      const memberIds = new Set(members.map((m) => m.userId));

      const { data: existing, error: exError } = await fetchAll((from, to) =>
        admin
          .from("evidence_items")
          .select(RECONCILE_COLUMNS, { count: "exact" })
          .eq("workspace_id", params.id)
          .eq("sync_version", GITHUB_SYNC_VERSION)
          .order("id")
          .range(from, to)
      );
      if (exError) throw dbError(exError);

      const existingByKey = new Map<string, any>();
      for (const row of existing as any[]) existingByKey.set(`${row.source}:${row.source_id}`, row);

      const rows = normalized.map((e) => toEvidenceRow(params.id, e, resolve));
      const toInsert = rows.filter((r) => !existingByKey.has(`${r.source}:${r.source_id}`));

      for (let i = 0; i < toInsert.length; i += 200) {
        // Ignore rows a webhook added since we looked
        const { data, error } = await admin
          .from("evidence_items")
          .upsert(toInsert.slice(i, i + 200), {
            onConflict: "workspace_id,source,source_id,sync_version",
            ignoreDuplicates: true,
          })
          .select("id");
        if (error) throw dbError(error);
        saved.newItems += data?.length ?? 0;
      }

      // Bring stored rows up to date (merged PRs, rows a webhook recorded differently)
      for (const r of rows) {
        const prev = existingByKey.get(`${r.source}:${r.source_id}`);
        const changes = prev && canonicalChanges(prev, r);
        if (!changes) continue;
        const { error } = await admin.from("evidence_items").update(changes).eq("id", prev.id);
        if (error) throw dbError(error);
        saved.updatedItems++;
      }

      // Re-match older rows that nobody was matched to (e.g. a teammate joined later)
      const remaps = (existing as any[])
        .filter((row) => !row.actor_id || !memberIds.has(row.actor_id))
        .map((row) => ({ row, match: resolve(row.actor_username, row.actor_email) }))
        .filter((x) => x.match && x.match.userId !== x.row.actor_id);
      for (const { row, match } of remaps) {
        const { error } = await admin
          .from("evidence_items")
          .update({ actor_id: match!.userId, attribution_confidence: match!.confidence, mapping_status: "mapped" })
          .eq("id", row.id);
        if (error) throw dbError(error);
        saved.rematched++;
      }

      const automation = await applyTaskAutomation(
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
        user.id
      );

      const { error: doneError } = await admin
        .from("integrations")
        .update({
          last_synced_at: new Date().toISOString(),
          sync_cursor: GITHUB_SYNC_VERSION,
          status: "active",
          error_message: null,
        })
        .eq("id", integration.id);
      if (doneError) throw dbError(doneError);

      await audit(admin, {
        actorId: user.id,
        workspaceId: params.id,
        action: "integration.synced",
        objectType: "integration",
        objectId: integration.id,
        newValue: {
          repo: `${owner}/${repo}`,
          ...saved,
          tasksStarted: automation.started,
          tasksCompleted: automation.completed,
        },
      });

      const unmatched = rows.filter((r) => !r.actor_id && !r.is_bot_generated).length;
      const parts = [`${saved.newItems} new item${saved.newItems === 1 ? "" : "s"}`];
      if (automation.completed) parts.push(`${automation.completed} task${automation.completed === 1 ? "" : "s"} moved to Done`);
      if (automation.started) parts.push(`${automation.started} started`);

      return NextResponse.json({
        synced: saved.newItems,
        total: rows.length,
        unmatched,
        tasksCompleted: automation.completed,
        tasksStarted: automation.started,
        message: `Sync complete: ${parts.join(", ")}.`,
      });
    } catch (err) {
      console.error("GitHub sync stopped:", err);
      const partial = saved.newItems + saved.updatedItems + saved.rematched > 0;
      const message = partial
        ? `Sync stopped part way after saving ${saved.newItems} new item${saved.newItems === 1 ? "" : "s"}. Run sync again to finish.`
        : "Sync failed and no new activity was saved. Try again.";
      await markFailed(admin, integration.id, message);
      return NextResponse.json({ error: message, code: "SYNC_INCOMPLETE", partial, saved }, { status: 500 });
    }
  });
}
