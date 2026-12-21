"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ExternalLink } from "lucide-react";
import Link from "next/link";
import { useEffect, useState } from "react";
import { toast } from "sonner";

import { PriorityBadge, StatusBadge } from "@/components/badges";
import { Markdown } from "@/components/markdown";
import { Button } from "@/components/ui/button";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { Skeleton } from "@/components/ui/skeleton";
import { Textarea } from "@/components/ui/textarea";
import { api, ApiError } from "@/lib/api";
import { statusBg, statusLabel } from "@/lib/labels";
import type { ResultStatus, RunCase, TestResult } from "@/lib/types";
import { cn } from "@/lib/utils";

const SETTABLE: ResultStatus[] = ["passed", "failed", "blocked", "retest", "skipped"];

export function ExecuteSheet({
  runId,
  projectId,
  runCase,
  readOnly,
  onClose,
  onNext,
}: {
  runId: number;
  projectId: number;
  runCase: RunCase | null;
  readOnly: boolean;
  onClose: () => void;
  /** Move on to the next untested case (if any). */
  onNext: () => void;
}) {
  return (
    <Sheet open={!!runCase} onOpenChange={(o) => !o && onClose()}>
      <SheetContent
        className="w-full gap-0 overflow-y-auto sm:max-w-3xl lg:max-w-4xl"
        data-testid="execute-sheet"
      >
        {runCase && (
          <ExecuteBody
            key={runCase.case_id}
            runId={runId}
            projectId={projectId}
            rc={runCase}
            readOnly={readOnly}
            onNext={onNext}
          />
        )}
      </SheetContent>
    </Sheet>
  );
}

function ExecuteBody({
  runId,
  projectId,
  rc,
  readOnly,
  onNext,
}: {
  runId: number;
  projectId: number;
  rc: RunCase;
  readOnly: boolean;
  onNext: () => void;
}) {
  const qc = useQueryClient();
  const { data: testCase } = useQuery({ queryKey: ["case", rc.case_id], queryFn: () => api.case(rc.case_id) });
  const { data: results, isLoading } = useQuery({
    queryKey: ["run-results", runId, rc.case_id],
    queryFn: () => api.caseResultsInRun(runId, rc.case_id),
  });
  const [status, setStatus] = useState<ResultStatus | null>(null);
  const [comment, setComment] = useState("");
  useEffect(() => {
    setStatus(null);
    setComment("");
  }, [rc.case_id]);

  const save = useMutation({
    mutationFn: () => api.addResult(runId, { case_id: rc.case_id, status: status!, comment: comment.trim() || null }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["run", runId] });
      qc.invalidateQueries({ queryKey: ["run-cases", runId] });
      qc.invalidateQueries({ queryKey: ["run-results", runId, rc.case_id] });
      qc.invalidateQueries({ queryKey: ["case-history", rc.case_id] });
      qc.invalidateQueries({ queryKey: ["runs", projectId] });
    },
    onError: (e) => toast.error(e instanceof ApiError ? e.message : "Could not save result"),
  });

  const submit = async (next: boolean) => {
    await save.mutateAsync();
    toast.success(`${rc.key}: ${statusLabel[status!]}`);
    setStatus(null);
    setComment("");
    if (next) onNext();
  };

  return (
    <>
      <SheetHeader className="border-b pr-12">
        <SheetDescription className="flex items-center gap-2 text-xs">
          <span className="font-mono">{rc.key}</span>· {rc.section_path.replaceAll(" > ", " › ")}
        </SheetDescription>
        <SheetTitle className="text-lg leading-snug">{rc.title}</SheetTitle>
        {rc.roles && (
          <p className="text-xs text-muted-foreground">
            This run covers the case as <span className="font-medium text-foreground">{rc.roles.join(", ")}</span>;
            results in other roles stay in the history but don&apos;t change its status.
          </p>
        )}
        <div className="flex items-center gap-2 pt-1 text-sm">
          <span className="text-muted-foreground">Current:</span>
          <StatusBadge status={rc.status} />
          <PriorityBadge priority={rc.priority} />
          <Link
            href={`/projects/${projectId}/cases?suite=${rc.suite_id}&case=${rc.case_id}`}
            className="ml-auto inline-flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground"
          >
            Open case <ExternalLink className="size-3" />
          </Link>
        </div>
      </SheetHeader>

      {/* One column: adding a result, this run's results, then the case's details. */}
      <div className="grid min-w-0 gap-6 p-4 sm:p-6 [&>*]:min-w-0">
        {!readOnly && (
          <section className="grid gap-3 rounded-lg border bg-muted/30 p-4" aria-label="Add result">
            <div className="flex flex-wrap gap-2" role="radiogroup" aria-label="Result status">
              {SETTABLE.map((s) => (
                <button
                  key={s}
                  type="button"
                  role="radio"
                  aria-checked={status === s}
                  onClick={() => setStatus(s)}
                  className={cn(
                    "inline-flex items-center gap-2 rounded-md border bg-background px-3 py-1.5 text-sm font-medium transition-colors hover:bg-muted",
                    status === s && "border-transparent text-white",
                    status === s && statusBg[s],
                  )}
                >
                  <span className={cn("size-2 rounded-full", statusBg[s], status === s && "bg-primary-foreground")} />
                  {statusLabel[s]}
                </button>
              ))}
            </div>
            <Textarea
              value={comment}
              onChange={(e) => setComment(e.target.value)}
              placeholder="Comment (optional, markdown)…"
              rows={2}
              aria-label="Comment"
              onKeyDown={(e) => {
                if (e.key === "Enter" && (e.metaKey || e.ctrlKey) && status) void submit(false);
              }}
            />
            <div className="flex justify-end gap-2">
              <Button variant="outline" size="sm" disabled={!status || save.isPending} onClick={() => void submit(true)}>
                Save &amp; next untested
              </Button>
              <Button size="sm" disabled={!status || save.isPending} onClick={() => void submit(false)}>
                Add result
              </Button>
            </div>
          </section>
        )}

        <Block title="Results in this run">
          {isLoading ? (
            <Skeleton className="h-12" />
          ) : !results?.length ? (
            <p className="text-sm text-muted-foreground">No results yet.</p>
          ) : (
            <ul className="grid gap-2" data-testid="run-results">
              {results.map((r) => (
                <ResultItem key={r.id} r={r} />
              ))}
            </ul>
          )}
        </Block>
        {!testCase ? (
          <Skeleton className="h-32" />
        ) : (
          <>
            {testCase.preconditions.trim() && (
              <Block title="Preconditions">
                <Markdown>{testCase.preconditions}</Markdown>
              </Block>
            )}
            {testCase.steps.length > 0 && (
              <Block title="Steps">
                <ol className="divide-y rounded-md border">
                  {testCase.steps.map((s, i) => (
                    <li
                      key={i}
                      className="grid grid-cols-[1.5rem_minmax(0,1fr)] gap-x-3 gap-y-1 px-3 py-2.5 [overflow-wrap:anywhere] sm:grid-cols-[2rem_minmax(0,1fr)_minmax(0,1fr)]"
                    >
                      <span className="text-sm text-muted-foreground tabular-nums">{i + 1}</span>
                      <Markdown>{s.action}</Markdown>
                      <div className="col-start-2 text-muted-foreground sm:col-start-auto">
                        <Markdown>{s.expected}</Markdown>
                      </div>
                    </li>
                  ))}
                </ol>
              </Block>
            )}
            {testCase.expected_result.trim() && (
              <Block title="Expected result">
                <Markdown>{testCase.expected_result}</Markdown>
              </Block>
            )}
          </>
        )}

      </div>
    </>
  );
}

export function ResultItem({ r }: { r: TestResult }) {
  // Automated results with several per case carry the test's name as their comment (e.g. a pytest node id).
  const testName = r.comment && /^\S+$/.test(r.comment) && r.comment.includes("::") ? r.comment : null;
  const hasBody = !!(r.error_message || r.comment || r.stack_trace);
  return (
    <li className="min-w-0 overflow-hidden rounded-md border text-sm">
      <div className={cn("flex flex-wrap items-center gap-x-2 gap-y-1 px-3 py-2", hasBody && "border-b bg-muted/30")}>
        <StatusBadge status={r.status} />
        {r.config && (
          <span className="rounded border bg-background px-1.5 py-px text-xs text-muted-foreground" title="Ran as">
            {r.config}
          </span>
        )}
        {r.duration_ms != null && (
          <span className="text-xs text-muted-foreground tabular-nums">{(r.duration_ms / 1000).toFixed(2)}s</span>
        )}
        {r.report_link && (
          <a
            href={r.report_link}
            target="_blank"
            rel="noreferrer noopener"
            className="inline-flex items-center gap-1 text-xs font-medium text-primary hover:underline"
          >
            <ExternalLink className="size-3" /> Open in report
          </a>
        )}
        <span className="ml-auto text-xs text-muted-foreground">
          {r.recorded_by && <>{r.recorded_by} · </>}
          {new Date(r.created_at).toLocaleString()}
        </span>
      </div>
      {hasBody && (
        <div className="grid min-w-0 gap-2 p-3">
          {r.error_message && <ErrorText text={r.error_message} />}
          {testName ? (
            <p className="truncate font-mono text-xs text-muted-foreground" title={testName}>
              {testName}
            </p>
          ) : (
            r.comment && <Markdown className="min-w-0 [overflow-wrap:anywhere]">{r.comment}</Markdown>
          )}
          {r.stack_trace && (
            <details className="min-w-0">
              <summary className="cursor-pointer text-xs text-muted-foreground">Stack trace / log</summary>
              <pre className="mt-1 max-h-72 overflow-y-auto rounded bg-muted p-2 font-mono text-[11px] leading-relaxed whitespace-pre-wrap [overflow-wrap:anywhere]">
                {r.stack_trace}
              </pre>
            </details>
          )}
        </div>
      )}
    </li>
  );
}

/** A failure message: wrapped (long locators too), collapsed when long. */
function ErrorText({ text }: { text: string }) {
  const long = text.split("\n").length > 8 || text.length > 700;
  const [open, setOpen] = useState(false);
  return (
    <div className="min-w-0 rounded-r-md border-l-2 border-status-failed bg-status-failed/5 px-3 py-2">
      <pre
        className={cn(
          "font-mono text-xs leading-relaxed whitespace-pre-wrap text-status-failed [overflow-wrap:anywhere]",
          long && !open && "max-h-36 overflow-hidden [mask-image:linear-gradient(to_bottom,black_70%,transparent)]",
        )}
      >
        {text}
      </pre>
      {long && (
        <button type="button" className="mt-1 text-xs text-muted-foreground hover:underline" onClick={() => setOpen((o) => !o)}>
          {open ? "Show less" : "Show all"}
        </button>
      )}
    </div>
  );
}

function Block({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section className="min-w-0">
      <h3 className="mb-2 text-xs font-medium text-muted-foreground">{title}</h3>
      {children}
    </section>
  );
}
