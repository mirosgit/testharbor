import type {
  AutomationComplexity,
  AutomationProgress,
  AutomationStatus,
  CaseState,
  CaseType,
  Priority,
  ResultStatus,
} from "./types";

export const priorityLabel: Record<Priority, string> = {
  critical: "Critical",
  high: "High",
  medium: "Medium",
  low: "Low",
};

/** Priority is quiet text: only critical and high stand out, so the urgent rows read first. */
export const priorityClass: Record<Priority, string> = {
  critical: "font-medium text-destructive",
  high: "font-medium text-foreground",
  medium: "text-muted-foreground",
  low: "text-muted-foreground",
};

export const typeLabel: Record<CaseType, string> = {
  functional: "Functional",
  regression: "Regression",
  smoke: "Smoke",
  acceptance: "Acceptance",
  performance: "Performance",
  security: "Security",
  other: "Other",
};

export const automationLabel: Record<AutomationStatus, string> = {
  manual: "Manual",
  automated: "Automated",
  to_be_automated: "To be automated",
};

export const stateLabel: Record<CaseState, string> = {
  draft: "Draft",
  active: "Active",
  pending_review: "Pending review",
  outdated: "Outdated",
  rejected: "Rejected",
};

/** State is a dot in the dashboard's state colors plus text; only states that need a person are in full text color. */
export const stateClass: Record<CaseState, { dot: string; text: string }> = {
  draft: { dot: "bg-chart-draft", text: "text-muted-foreground" },
  active: { dot: "bg-chart-active", text: "text-muted-foreground" },
  pending_review: { dot: "bg-chart-review", text: "text-foreground" },
  outdated: { dot: "bg-chart-outdated", text: "text-muted-foreground line-through" },
  rejected: { dot: "bg-chart-rejected", text: "text-foreground" },
};

export const complexityLabel: Record<AutomationComplexity, string> = {
  not_applicable: "Not applicable",
  low: "Low",
  medium: "Medium",
  high: "High",
};

export const progressLabel: Record<AutomationProgress, string> = {
  not_automated: "Not automated",
  in_progress: "In progress",
  automated: "Automated",
  cannot_be_automated: "Can't be automated",
};

export const statusLabel: Record<ResultStatus, string> = {
  passed: "Passed",
  failed: "Failed",
  blocked: "Blocked",
  skipped: "Skipped",
  retest: "Retest",
  untested: "Untested",
};

/** Solid background per status (progress bars, dots). */
export const statusBg: Record<ResultStatus, string> = {
  passed: "bg-status-passed",
  failed: "bg-status-failed",
  blocked: "bg-status-blocked",
  skipped: "bg-status-skipped",
  retest: "bg-status-retest",
  untested: "bg-status-untested",
};

/** Soft pill style per status. */
export const statusPill: Record<ResultStatus, string> = {
  passed: "bg-status-passed/15 text-status-passed",
  failed: "bg-status-failed/15 text-status-failed",
  blocked: "bg-status-blocked/15 text-status-blocked",
  skipped: "bg-status-skipped/20 text-amber-700 dark:text-amber-400",
  retest: "bg-status-retest/15 text-status-retest",
  untested: "bg-muted text-muted-foreground",
};
