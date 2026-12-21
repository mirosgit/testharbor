import { Bot, Hand, Hourglass } from "lucide-react";

import {
  automationLabel,
  priorityClass,
  priorityLabel,
  stateClass,
  stateLabel,
  statusLabel,
  statusPill,
} from "@/lib/labels";
import type { AutomationStatus, CaseState, Priority, ResultStatus } from "@/lib/types";
import { cn } from "@/lib/utils";

import { Tooltip, TooltipContent, TooltipTrigger } from "./ui/tooltip";

export function StateBadge({ state, className }: { state: CaseState; className?: string }) {
  return (
    <span className={cn("inline-flex items-center gap-1.5 text-xs whitespace-nowrap", stateClass[state].text, className)}>
      <span className={cn("size-1.5 shrink-0 rounded-full", stateClass[state].dot)} aria-hidden />
      {stateLabel[state]}
    </span>
  );
}

export function PriorityBadge({ priority, className }: { priority: Priority; className?: string }) {
  return (
    <span
      className={cn(
        "inline-flex items-center text-xs whitespace-nowrap",
        priorityClass[priority],
        className,
      )}
    >
      {priorityLabel[priority]}
    </span>
  );
}

const automationIcon = { automated: Bot, manual: Hand, to_be_automated: Hourglass };

export function AutomationIcon({ status, className }: { status: AutomationStatus; className?: string }) {
  const Icon = automationIcon[status];
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <span className={cn("inline-flex text-muted-foreground", className)} aria-label={automationLabel[status]}>
          <Icon className="size-4" />
        </span>
      </TooltipTrigger>
      <TooltipContent>{automationLabel[status]}</TooltipContent>
    </Tooltip>
  );
}

export function StatusBadge({ status, className }: { status: ResultStatus; className?: string }) {
  return (
    <span
      className={cn(
        "inline-flex items-center rounded-full px-2 py-0.5 text-xs font-medium",
        statusPill[status],
        className,
      )}
    >
      {statusLabel[status]}
    </span>
  );
}

export function Tag({ children }: { children: React.ReactNode }) {
  return (
    <span className="inline-flex items-center rounded border bg-background px-1.5 py-px text-[11px] text-muted-foreground">
      {children}
    </span>
  );
}
