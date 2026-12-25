import { NextResponse } from "next/server";
import {
  HttpError,
  assertWorkspaceOpen,
  audit,
  dbError,
  handle,
  loadWorkspace,
  readJson,
  requireMember,
} from "@/lib/api/auth";
import { assertAssignable, updateTaskSchema } from "@/lib/api/taskInput";
import { loadTask, statusTimestamps } from "@/lib/api/taskStore";
import {
  canChangeTaskCreditFields,
  canEditTask,
  deleteTaskPermissionError,
  formatTaskRef,
  taskKeyOf,
} from "@/lib/tasks";
import type { Task } from "@/types";

export const dynamic = "force-dynamic";

type Params = { params: { id: string; taskId: string } };

const TRACKED: (keyof Task)[] = [
  "title",
  "description",
  "status",
  "category",
  "size",
  "assignee_ids",
  "due_date",
  "link",
  "split",
  "confirmed_by",
];

export async function PATCH(request: Request, { params }: Params) {
  return handle(async () => {
    const { admin, user, isLeader, canEdit } = await requireMember(params.id, { edit: true });
    const workspace = await loadWorkspace(admin, params.id);
    assertWorkspaceOpen(workspace);
    const task = await loadTask(admin, params.id, params.taskId);
    const input = await readJson(request, updateTaskSchema);

    const actor = { userId: user.id, isLeader, canEdit };
    if (!canEditTask(task, actor)) {
      throw new HttpError(403, "Only the project leader or a current assignee can edit this task.");
    }

    let nextAssignees: string[] | undefined;
    if (input.assigneeIds !== undefined) {
      const currentIds = Array.from(new Set(task.assignee_ids || []));
      const requestedIds = Array.from(new Set(input.assigneeIds));
      const assigneesChanged =
        requestedIds.length !== currentIds.length || requestedIds.some((id) => !currentIds.includes(id));
      if (assigneesChanged) {
        if (!canChangeTaskCreditFields(actor)) {
          throw new HttpError(403, "Only the project leader can change a task's assignees.");
        }
        nextAssignees = await assertAssignable(admin, params.id, requestedIds);
      }
    }

    if (input.size !== undefined && input.size !== task.size && !canChangeTaskCreditFields(actor)) {
      throw new HttpError(403, "Only the project leader can change a task's size.");
    }
    if (input.category !== undefined && input.category !== task.category && !canChangeTaskCreditFields(actor)) {
      throw new HttpError(403, "Only the project leader can change a task's category.");
    }

    const patch: Partial<Task> = {};
    if (input.title !== undefined) patch.title = input.title;
    if (input.description !== undefined) patch.description = input.description?.trim() || null;
    if (input.category !== undefined) patch.category = input.category;
    if (input.size !== undefined) patch.size = input.size;
    if (input.dueDate !== undefined) patch.due_date = input.dueDate || null;
    if (input.link !== undefined) patch.link = input.link || null;
    if (input.position !== undefined) patch.position = input.position;

    if (input.status !== undefined && input.status !== task.status) {
      patch.status = input.status;
      Object.assign(patch, statusTimestamps(task, input.status, new Date().toISOString()));
    }

    if (nextAssignees !== undefined) {
      patch.assignee_ids = nextAssignees;
      // A custom split only makes sense for the people it was agreed with
      patch.split = null;
      patch.split_proposal = null;
    }

    // A teammate confirmed the task as it was. If the people or the work change,
    // that confirmation no longer applies. Due date and card order don't matter.
    const text = (value: string | null | undefined) => (value || "").trim();
    const material =
      patch.assignee_ids !== undefined ||
      (patch.title !== undefined && patch.title !== task.title) ||
      (patch.description !== undefined && text(patch.description) !== text(task.description)) ||
      (patch.category !== undefined && patch.category !== task.category) ||
      (patch.size !== undefined && patch.size !== task.size) ||
      (patch.link !== undefined && text(patch.link) !== text(task.link));
    if (material && (task.confirmed_by || []).length > 0) patch.confirmed_by = [];

    if (Object.keys(patch).length === 0) return NextResponse.json({ task });

    const { data, error } = await admin
      .from("tasks")
      .update(patch)
      .eq("id", task.id)
      .eq("workspace_id", params.id)
      .select("*")
      .single();
    if (error) throw dbError(error);

    // Only log meaningful changes (not drag reordering)
    const changedFields = TRACKED.filter(
      (k) => k in patch && JSON.stringify(patch[k]) !== JSON.stringify(task[k])
    );
    if (changedFields.length > 0) {
      const previous: Record<string, unknown> = {};
      const next: Record<string, unknown> = {};
      for (const k of changedFields) {
        previous[k] = task[k];
        next[k] = patch[k];
      }
      await audit(admin, {
        actorId: user.id,
        workspaceId: params.id,
        action: patch.status ? "task.status_changed" : "task.updated",
        objectType: "task",
        objectId: task.id,
        previousValue: previous,
        newValue: { ...next, ref: formatTaskRef(taskKeyOf(workspace), task.number) },
      });
    }

    return NextResponse.json({ task: data as Task });
  });
}

export async function DELETE(_request: Request, { params }: Params) {
  return handle(async () => {
    const { admin, user, isLeader, canEdit } = await requireMember(params.id, { edit: true });
    const workspace = await loadWorkspace(admin, params.id);
    assertWorkspaceOpen(workspace);
    const task = await loadTask(admin, params.id, params.taskId);

    const denied = deleteTaskPermissionError(task, { userId: user.id, isLeader, canEdit });
    if (denied) throw new HttpError(403, denied);

    const { error } = await admin.from("tasks").delete().eq("id", task.id).eq("workspace_id", params.id);
    if (error) throw dbError(error);

    await audit(admin, {
      actorId: user.id,
      workspaceId: params.id,
      action: "task.deleted",
      objectType: "task",
      objectId: task.id,
      previousValue: {
        ref: formatTaskRef(taskKeyOf(workspace), task.number),
        title: task.title,
        status: task.status,
        assignee_ids: task.assignee_ids,
      },
    });

    return NextResponse.json({ success: true });
  });
}
