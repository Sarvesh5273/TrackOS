// Shared by manual sync and the webhook: turns normalized GitHub events
// into evidence rows with members matched. Server only.

import type { ActorResolver } from "@/lib/identity";
import { isBotActor, resolveCoAuthors } from "@/lib/identity";
import type { NormalizedEvidence } from "@/lib/integrations/github";
import { canonicalJson } from "@/lib/reports/seal";

export const GITHUB_SYNC_VERSION = "v1";

export function toEvidenceRow(workspaceId: string, e: NormalizedEvidence, resolve: ActorResolver) {
  const match = resolve(e.actorUsername, e.actorEmail);
  const isBot = isBotActor(e.actorUsername);
  const coAuthorIds = resolveCoAuthors(resolve, (e.metadata as any)?.coAuthors);

  return {
    workspace_id: workspaceId,
    source: e.source,
    source_id: e.sourceId,
    source_url: e.sourceUrl,
    event_type: e.eventType,
    actor_id: match?.userId || null,
    actor_username: e.actorUsername,
    actor_email: e.actorEmail || null,
    attribution_confidence: match ? match.confidence : 0.5,
    mapping_status: match || coAuthorIds.length > 0 ? "mapped" : "unmapped",
    timestamp: e.timestamp.toISOString(),
    summary: e.summary,
    description: e.description || null,
    category: e.category,
    work_type: e.workType,
    metadata: e.metadata,
    base_weight: e.baseWeight,
    impact_factor: e.impactFactor ?? 1.0,
    quality_factor: 1.0,
    duplication_factor: 1.0,
    calculated_value: e.baseWeight,
    sync_version: GITHUB_SYNC_VERSION,
    verification_state: "provider_verified",
    is_duplicate: false,
    is_bot_generated: isBot,
    is_excluded: isBot,
    exclusion_reason: isBot ? "Automated bot activity" : null,
  };
}

export type EvidenceRow = ReturnType<typeof toEvidenceRow>;

/** Columns needed to compare a stored row with what GitHub says now. */
export const RECONCILE_COLUMNS =
  "id, source, source_id, actor_id, actor_username, actor_email, source_url, summary, description, category, work_type, base_weight, impact_factor, timestamp, metadata";

/** A delayed "not merged" delivery must not undo a recorded merge. */
export function isStalePullRequest(stored: Record<string, any> | undefined, incoming: EvidenceRow): boolean {
  return incoming.source === "github_pr" && stored?.metadata?.merged === true && (incoming.metadata as any)?.merged !== true;
}

/** Fields derived from GitHub that differ from what's stored, or null if none do. */
export function canonicalChanges(stored: Record<string, any>, incoming: EvidenceRow) {
  if (isStalePullRequest(stored, incoming)) return null;
  const same =
    ["source_url", "summary", "description", "category", "work_type", "actor_username", "actor_email"].every(
      (k) => (stored[k] ?? null) === ((incoming as Record<string, any>)[k] ?? null)
    ) &&
    Number(stored.base_weight) === Number(incoming.base_weight) &&
    Number(stored.impact_factor) === Number(incoming.impact_factor) &&
    Date.parse(stored.timestamp) === Date.parse(incoming.timestamp) &&
    canonicalJson(stored.metadata ?? null) === canonicalJson(incoming.metadata ?? null);
  if (same) return null;
  const { source_url, summary, description, category, work_type, actor_username, actor_email } = incoming;
  const { base_weight, impact_factor, calculated_value, timestamp, metadata } = incoming;
  return {
    source_url, summary, description, category, work_type, actor_username, actor_email,
    base_weight, impact_factor, calculated_value, timestamp, metadata,
  };
}
