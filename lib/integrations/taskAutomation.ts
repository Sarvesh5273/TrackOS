// Moves tasks when GitHub activity mentions them. Server only.
//  - any commit/PR mentioning KEY-12 moves a "To do" task to "In progress"
//  - a merged PR saying "closes KEY-12" moves the task to "Done"
// A person's status change outranks older GitHub activity, so replaying history
// (every sync, or a redelivered webhook) never undoes it.

import type { AdminClient } from "@/lib/supabase/admin";
import { audit, isMissingSchema } from "@/lib/api/auth";
import { chunk, fetchAll } from "@/lib/supabase/paginate";
import { extractClosingRefs, extractTaskRefs, formatTaskRef, taskKeyOf } from "@/lib/tasks";
import type { Task } from "@/types";

export interface AutomationItem {
  source: string;
  summary?: string | null;
  description?: string | null;
  metadata?: Record<string, any> | null;
  actorId?: string | null;
  timestamp: string;
}

interface Signal {
  at: string;
  actorId: string | null;
}

/** When each task's status was last changed by a person (from the audit log). */
async function lastManualStatusChange(admin: AdminClient, workspaceId: string, taskIds: string[]) {
  const latest = new Map<string, number>();
  for (const batch of chunk(taskIds)) {
    const { data, error } = await fetchAll((from, to) =>
      admin
        .from("audit_events")
        .select("id, object_id, created_at", { count: "exact" })
        .eq("workspace_id", workspaceId)
        .eq("object_type", "task")
        .eq("action", "task.status_changed")
        .in("object_id", batch)
        .order("id")
        .range(from, to)
    );
    // Without this we can't tell old activity from new, so change nothing.
    if (error) throw new Error(`Task history lookup failed: ${error.message}`);
    for (const row of data as { object_id: string; created_at: string }[]) {
      const at = Date.parse(row.created_at);
      if (at > (latest.get(row.object_id) ?? 0)) latest.set(row.object_id, at);
    }
  }
  return latest;
}

export async function applyTaskAutomation(
  admin: AdminClient,
  workspace: { id: string; task_key?: string | null; name?: string | null; status?: string | null },
  items: AutomationItem[],
  fallbackActorId: string | null
): Promise<{ started: number; completed: number }> {
  const result = { started: 0, completed: 0 };
  if (workspace.status === "published" || workspace.status === "archived") return result;

  const key = taskKeyOf(workspace);
  const mentions = new Map<number, Signal[]>();
  const closes = new Map<number, Signal[]>();
  const add = (map: Map<number, Signal[]>, n: number, signal: Signal) => map.set(n, [...(map.get(n) || []), signal]);

  for (const item of items) {
    const text = [item.summary, item.description].filter(Boolean).join("\n");
    const refs = extractTaskRefs(text, key);
    if (refs.length === 0) continue;
    for (const n of refs) add(mentions, n, { at: item.timestamp, actorId: item.actorId || null });
    if (item.source === "github_pr" && item.metadata?.merged === true) {
      const at = item.metadata?.mergedAt || item.timestamp;
      for (const n of extractClosingRefs(text, key)) add(closes, n, { at, actorId: item.actorId || null });
    }
  }

  const numbers = Array.from(new Set(Array.from(mentions.keys()).concat(Array.from(closes.keys()))));
  if (numbers.length === 0) return result;

  const tasks: Task[] = [];
  for (const batch of chunk(numbers)) {
    const { data, error } = await admin.from("tasks").select("*").eq("workspace_id", workspace.id).in("number", batch);
    if (error) {
      if (isMissingSchema(error)) return result;
      throw new Error(`Task automation lookup failed: ${error.message}`);
    }
    tasks.push(...((data || []) as Task[]));
  }

  const open = tasks.filter((t) => t.status !== "done");
  const manual = await lastManualStatusChange(admin, workspace.id, open.map((t) => t.id));

  for (const task of open) {
    const cutoff = manual.get(task.id) ?? Number.NEGATIVE_INFINITY;
    const earliestSince = (signals: Signal[] | undefined) =>
      (signals || []).filter((s) => Date.parse(s.at) > cutoff).sort((a, b) => Date.parse(a.at) - Date.parse(b.at))[0];
    const close = earliestSince(closes.get(task.number));
    const mention = earliestSince(mentions.get(task.number));
    let update: Partial<Task> | null = null;
    let action = "";

    if (close) {
      update = { status: "done", completed_at: close.at, started_at: task.started_at || mention?.at || close.at };
      action = "task.auto_done";
    } else if (mention && task.status === "todo") {
      update = { status: "in_progress", started_at: mention.at };
      action = "task.auto_started";
    }
    if (!update) continue;

    // Skip if someone edited the task since it was read
    const { data: changed, error } = await admin
      .from("tasks")
      .update(update)
      .eq("id", task.id)
      .eq("updated_at", task.updated_at)
      .select("id");
    if (error) throw new Error(`Task automation update failed: ${error.message}`);
    if (!changed || changed.length === 0) continue;

    if (action === "task.auto_done") result.completed++;
    else result.started++;

    const actorId = close?.actorId || mention?.actorId || fallbackActorId;
    if (actorId) {
      await audit(admin, {
        actorId,
        workspaceId: workspace.id,
        action,
        objectType: "task",
        objectId: task.id,
        previousValue: { status: task.status },
        newValue: { status: update.status, ref: formatTaskRef(key, task.number), via: "github" },
      });
    }
  }

  return result;
}
