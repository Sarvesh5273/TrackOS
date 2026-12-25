// Shapes stored in reports.scoring_logic (safe to import in the browser).

import type { ContributionCategory, TaskSize } from "@/types";

export interface SnapshotTask {
  id: string;
  ref: string;
  title: string;
  category: ContributionCategory;
  size: TaskSize;
  points: number;
  /** `former`: no longer on the project; their share is credited to nobody */
  assignees: { userId: string; name: string; share: number; former?: boolean }[];
  completedAt: string | null;
  verified: boolean;
  verification: "github" | "teammate" | "self_reported";
  linkedCount: number;
}

export interface IntegrityCheck {
  id: "attribution" | "self_reported" | "timing" | "balance" | "inactive" | "reviewers" | "former_members";
  label: string;
  status: "ok" | "warn" | "info";
  detail: string;
}

export interface ReportSummary {
  text: string;
  aiAssisted: boolean;
  updatedAt: string;
  updatedBy: string;
}

export interface ReportScoringLogic {
  formula?: string;
  categoryWeightsApplied?: Record<string, number>;
  totalEvidenceItems?: number;
  excludedItems?: number;
  botItems?: number;
  rules?: string[];
  taskKey?: string;
  tasks?: SnapshotTask[];
  integrity?: IntegrityCheck[];
  counts?: {
    githubItems: number;
    doneTasks: number;
    openTasks: number;
    unattributedItems: number;
    manualItems: number;
    /** Activity by reviewers only: listed, not scored */
    reviewerItems?: number;
  };
  /** Percent of scored weight held by former members and credited to nobody */
  formerMemberShare?: number;
  period?: { start: string | null; end: string | null };
  generatedBy?: string;
  summary?: ReportSummary | null;
  /** Review issues still open when the report was published */
  openIssues?: {
    type: string;
    reason: string;
    requestedChange: string;
    raisedBy: string;
    raisedAt: string;
  }[];
  seal?: {
    algorithm: string;
    version?: 2;
    contentHash: string;
    signature: string;
    sealedAt: string;
  };
}

export interface FormerMemberCreditSummary {
  hasFormerCredit: boolean;
  /** Percent of total scored work held by former members (0-100). */
  formerMemberShare: number;
  /** Percent of total scored work divided among active members (0-100). */
  activeShareOfTotal: number;
  /** Distinct former-member user IDs present in snapshot tasks. */
  formerMemberCount: number;
  /** Number of done tasks with at least one former-member assignee. */
  formerTasksCount: number;
  /** Sum of done-task points held by former members in snapshot tasks (1 decimal place). */
  formerTaskPoints: number;
}

/** Summarizes uncredited former-member work strictly from stored report snapshot data. */
export function summarizeFormerMemberCredit(logic: ReportScoringLogic | null | undefined): FormerMemberCreditSummary {
  const formerShareRaw = Number(logic?.formerMemberShare) || 0;
  const formerMemberShare = Math.max(0, Math.min(100, Math.round(formerShareRaw * 100) / 100));
  const tasks = logic?.tasks || [];
  const formerIds = new Set<string>();
  let formerTasksCount = 0;
  let rawPoints = 0;

  for (const task of tasks) {
    let hasFormerOnTask = false;
    for (const assignee of task.assignees || []) {
      if (assignee.former) {
        hasFormerOnTask = true;
        if (assignee.userId) formerIds.add(assignee.userId);
        rawPoints += ((Number(task.points) || 0) * (Number(assignee.share) || 0)) / 100;
      }
    }
    if (hasFormerOnTask) formerTasksCount++;
  }

  const formerTaskPoints = Math.round(rawPoints * 10) / 10;
  const activeShareOfTotal = Math.max(0, Math.round((100 - formerMemberShare) * 100) / 100);
  return {
    hasFormerCredit: formerMemberShare > 0 || formerTasksCount > 0,
    formerMemberShare,
    activeShareOfTotal,
    formerMemberCount: formerIds.size,
    formerTasksCount,
    formerTaskPoints,
  };
}

export const CREDIT_RULES: string[] = [
  "A done task is worth its size (Small 1, Medium 2, Large 3), split between the people on it. Equal by default.",
  "Tasks linked to GitHub activity or confirmed by a teammate count fully. Self-reported tasks count at 70%.",
  "Commits, pull requests and reviews count for their author. Co-authored commits are shared equally.",
  "Commits and PRs that mention a task are shared the same way as the task when the author is on it.",
  "Each type of work has a weight, so design, docs and presentation work are recognized, not just code.",
  "Activity that can't be matched to a teammate, bots and duplicates count for no one.",
  "Reviewers aren't scored. Their activity is listed but doesn't change anyone's share.",
  "A former member's share of a task stays uncredited and isn't given to anyone else; active-member percentages divide the remaining credited work.",
];
