"use client";

import {
  DndContext,
  DragOverlay,
  PointerSensor,
  pointerWithin,
  useSensor,
  useSensors,
  type DragEndEvent,
  type DragStartEvent,
} from "@dnd-kit/core";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  Bot,
  ChevronDown,
  Download,
  FolderPlus,
  FolderTree,
  MoreHorizontal,
  Pencil,
  Plus,
  Trash2,
  Upload,
} from "lucide-react";
import { useParams, usePathname, useRouter, useSearchParams } from "next/navigation";
import { Suspense, useCallback, useEffect, useMemo, useState } from "react";
import { toast } from "sonner";

import { CaseSheet, type SheetState } from "@/components/cases/case-sheet";
import { CaseTable, type CaseGroup } from "@/components/cases/case-table";
import { emptyFilters, FilterBar, isFiltered, toCaseFilter, type Filters } from "@/components/cases/filter-bar";
import { ImportDialog } from "@/components/cases/import-dialog";
import { BulkEditDialog } from "@/components/cases/bulk-edit-dialog";
import { CatalogSyncStrip } from "@/components/cases/catalog-sync";
import { RunAutotestsDialog } from "@/components/runs/autotests";
import { MoveDialog } from "@/components/cases/move-dialog";
import { Pager, SortMenu, type SortOption, type SortState } from "@/components/sort-menu";
import { SectionTree } from "@/components/cases/section-tree";
import { SidebarResizeHandle, sidebarGrid, sidebarGridClass, useSidebarWidth } from "@/components/cases/sidebar-resize";
import { CaseHistory } from "@/components/runs/case-history";
import { CreateRunButton } from "@/components/runs/create-run-dialog";
import { ConfirmDialog, NameDialog } from "@/components/dialogs";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { Skeleton } from "@/components/ui/skeleton";
import { api, ApiError } from "@/lib/api";
import { useMediaQuery, WIDE } from "@/lib/media";
import { buildTree, flatten, type SectionNode } from "@/lib/tree";
import {
  AUTOMATION_PROGRESSES,
  AUTOMATION_STATUSES,
  CASE_STATES,
  PRIORITIES,
  type CaseSort,
  type Suite,
  type TestCase,
} from "@/lib/types";

type Dialog =
  | { kind: "newSuite" }
  | { kind: "renameSuite"; suite: Suite }
  | { kind: "deleteSuite"; suite: Suite }
  | { kind: "newSection"; parentId: number | null }
  | { kind: "renameSection"; section: SectionNode }
  | { kind: "deleteSection"; section: SectionNode }
  | { kind: "import" }
  | { kind: "move" }
  | { kind: "bulkDelete" }
  | { kind: "bulkEdit" }
  | { kind: "autotests" }
  | null;

const CASE_SORT_OPTIONS: SortOption<CaseSort>[] = [
  { key: "manual", label: "Manual order", fixed: true },
  { key: "id", label: "ID" },
  { key: "title", label: "Title" },
  { key: "priority", label: "Priority", defaultOrder: "desc" },
  { key: "state", label: "State" },
  { key: "type", label: "Type" },
  { key: "automation_status", label: "Automation" },
  { key: "owner", label: "Owner" },
  { key: "sprint", label: "Sprint", defaultOrder: "desc" },
  { key: "created_at", label: "Created", defaultOrder: "desc" },
  { key: "updated_at", label: "Updated", defaultOrder: "desc" },
];

/** Per-browser view preferences; storage may be unavailable. */
function readPref<T>(key: string, fallback: T): T {
  try {
    const raw = localStorage.getItem(key);
    return raw ? (JSON.parse(raw) as T) : fallback;
  } catch {
    return fallback;
  }
}
function writePref(key: string, value: unknown) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // ignore
  }
}

export default function CasesPage() {
  return (
    <Suspense>
      <CasesWorkspace />
    </Suspense>
  );
}

const URL_FILTERS = ["state", "automation_status", "priority", "automation_progress"] as const;

function filtersFromUrl(search: { get(key: string): string | null }): Filters {
  const list = <T extends string>(key: string, allowed: readonly T[]): T[] =>
    (search.get(key) ?? "").split(",").filter((v): v is T => (allowed as readonly string[]).includes(v));
  return {
    ...emptyFilters,
    state: list("state", CASE_STATES),
    automation_status: list("automation_status", AUTOMATION_STATUSES),
    priority: list("priority", PRIORITIES),
    automation_progress: list("automation_progress", AUTOMATION_PROGRESSES),
  };
}

function CasesWorkspace() {
  const { projectId: pid } = useParams<{ projectId: string }>();
  const [sidebarWidth, setSidebarWidth] = useSidebarWidth();
  const columns = sidebarGrid(sidebarWidth);
  const projectId = Number(pid);
  // Below `lg` the sections panel is a drawer; it closes by itself when the window gets wide.
  const wide = useMediaQuery(WIDE, true);
  const [drawer, setDrawer] = useState(false);
  useEffect(() => {
    if (wide) setDrawer(false);
  }, [wide]);
  const router = useRouter();
  const pathname = usePathname();
  const search = useSearchParams();
  const qc = useQueryClient();

  const setParams = useCallback(
    (patch: Record<string, string | number | null>) => {
      const next = new URLSearchParams(search.toString());
      for (const [k, v] of Object.entries(patch)) {
        if (v === null) next.delete(k);
        else next.set(k, String(v));
      }
      router.replace(`${pathname}?${next}`, { scroll: false });
    },
    [search, router, pathname],
  );

  // --- Data ---------------------------------------------------------------------------
  const suitesQ = useQuery({ queryKey: ["suites", projectId], queryFn: () => api.suites(projectId) });
  const suites = suitesQ.data ?? [];
  const suiteId = Number(search.get("suite")) || suites[0]?.id;
  const suite = suites.find((s) => s.id === suiteId);
  const rawSectionId = search.get("section") ? Number(search.get("section")) : null;
  const openCaseId = search.get("case") ? Number(search.get("case")) : null;

  const sectionsQ = useQuery({
    queryKey: ["sections", suiteId],
    queryFn: () => api.sections(suiteId!),
    enabled: !!suiteId,
  });
  const tree = useMemo(() => buildTree(sectionsQ.data ?? []), [sectionsQ.data]);
  const flat = useMemo(() => flatten(tree), [tree]);
  // Ignore a section from another suite (e.g. a stale link) once sections are known.
  const sectionId =
    rawSectionId !== null && (!sectionsQ.data || flat.some((s) => s.id === rawSectionId)) ? rawSectionId : null;
  const paths = useMemo(() => {
    const m = new Map<number, string>();
    const byId = new Map(flat.map((s) => [s.id, s]));
    for (const s of flat) {
      const parts = [s.name];
      let p = s.parent_id != null ? byId.get(s.parent_id) : undefined;
      while (p) {
        parts.unshift(p.name);
        p = p.parent_id != null ? byId.get(p.parent_id) : undefined;
      }
      m.set(s.id, parts.join(" › "));
    }
    return m;
  }, [flat]);

  // Links (from the dashboard) can open the list filtered: ?state=pending_review&priority=critical,high.
  const [filters, setFilters] = useState<Filters>(() => filtersFromUrl(search));
  useEffect(() => {
    if (URL_FILTERS.some((k) => search.has(k))) setParams(Object.fromEntries(URL_FILTERS.map((k) => [k, null])));
  }, []); // once: the filter bar owns them from here
  const filtered = isFiltered(filters);
  const [sort, setSortState] = useState<SortState<CaseSort>>({ sort: "manual", order: "asc" });
  const [pageSize, setPageSizeState] = useState(100);
  const [page, setPage] = useState(0);
  useEffect(() => {
    // Remembered per browser; read after mount so server and client render the same.
    const saved = readPref<SortState<CaseSort>>("testharbor-case-sort", { sort: "manual", order: "asc" });
    if (CASE_SORT_OPTIONS.some((o) => o.key === saved.sort) && ["asc", "desc"].includes(saved.order)) setSortState(saved);
    const size = readPref("testharbor-case-page-size", 100);
    if ([50, 100, 200, 500].includes(size)) setPageSizeState(size);
  }, []);
  // Back to the first page whenever what is listed changes.
  useEffect(() => setPage(0), [suiteId, sectionId, filters, sort, pageSize]);
  const setSort = (v: SortState<CaseSort>) => {
    setSortState(v);
    writePref("testharbor-case-sort", v);
  };
  const setPageSize = (n: number) => {
    setPageSizeState(n);
    writePref("testharbor-case-page-size", n);
  };
  const casesQ = useQuery({
    queryKey: ["cases", projectId, suiteId, sectionId, filters, sort, page, pageSize],
    queryFn: () =>
      api.cases(
        projectId,
        { suite_id: suiteId, section_id: sectionId ?? undefined, ...toCaseFilter(filters) },
        { sort: sort.sort, order: sort.order, limit: pageSize, offset: page * pageSize },
      ),
    enabled: !!suiteId,
    placeholderData: (prev) => prev,
  });
  const total = casesQ.data?.total ?? 0;
  const lastPage = (page + 1) * pageSize >= total;
  const { data: tags = [] } = useQuery({ queryKey: ["tags", projectId], queryFn: () => api.tags(projectId) });
  const { data: fieldOptions = [] } = useQuery({
    queryKey: ["custom-fields", projectId],
    queryFn: () => api.customFields(projectId),
  });
  const { data: caseValues } = useQuery({
    queryKey: ["case-values", projectId],
    queryFn: () => api.caseValues(projectId),
  });

  // Group cases by section in tree order. Without filters show every section in scope
  // (so empty sections are visible drop targets); with filters only sections with hits.
  const groups: CaseGroup[] = useMemo(() => {
    const cases = casesQ.data?.items ?? [];
    const bySection = new Map<number, TestCase[]>();
    for (const c of cases) {
      if (!bySection.has(c.section_id)) bySection.set(c.section_id, []);
      bySection.get(c.section_id)!.push(c);
    }
    let scope = flat;
    if (sectionId !== null) {
      const root = flat.find((s) => s.id === sectionId);
      scope = root ? flatten([root]) : [];
    }
    // With several pages, empty sections are shown on the page where they fall in tree order.
    let lo = 0;
    let hi = scope.length - 1;
    const hit = scope.map((s, i) => (bySection.has(s.id) ? i : -1)).filter((i) => i >= 0);
    if (hit.length) {
      if (page > 0) lo = hit[0];
      if (!lastPage) hi = hit[hit.length - 1];
    }
    return scope
      .filter((_, i) => i >= lo && i <= hi)
      // Parent sections with no direct cases only add noise; their children are listed.
      .filter((s) => (filtered ? bySection.has(s.id) : bySection.has(s.id) || s.children.length === 0))
      .map((s) => ({
        section: s,
        path: paths.get(s.id) ?? s.name,
        cases: bySection.get(s.id) ?? [], // already in the server's order
      }));
  }, [casesQ.data, flat, sectionId, filtered, paths, page, lastPage]);
  const visibleCases = useMemo(() => groups.flatMap((g) => g.cases), [groups]);

  // --- Selection ----------------------------------------------------------------------
  const [selected, setSelected] = useState<Set<number>>(new Set());
  const toggle = (id: number) =>
    setSelected((prev) => {
      const n = new Set(prev);
      if (n.has(id)) n.delete(id);
      else n.add(id);
      return n;
    });
  const toggleMany = (ids: number[], on: boolean) =>
    setSelected((prev) => {
      const n = new Set(prev);
      ids.forEach((id) => (on ? n.add(id) : n.delete(id)));
      return n;
    });

  // --- Mutations ----------------------------------------------------------------------
  const refresh = () => {
    qc.invalidateQueries({ queryKey: ["cases"] });
    qc.invalidateQueries({ queryKey: ["sections"] });
    qc.invalidateQueries({ queryKey: ["suites", projectId] });
    qc.invalidateQueries({ queryKey: ["projects"] });
    qc.invalidateQueries({ queryKey: ["custom-fields", projectId] });
    qc.invalidateQueries({ queryKey: ["case-values", projectId] });
    qc.invalidateQueries({ queryKey: ["tags", projectId] });
  };
  const fail = (e: unknown) => toast.error(e instanceof ApiError ? e.message : "Something went wrong");

  const moveCases = async (ids: number[], targetSection: number, position?: number) => {
    try {
      await api.moveCases(ids, targetSection, position);
      const label = ids.length === 1 ? visibleCases.find((c) => c.id === ids[0])?.key ?? "1 case" : `${ids.length} cases`;
      toast.success(`Moved ${label} to ${paths.get(targetSection)}`);
      refresh();
    } catch (e) {
      fail(e);
    }
  };

  // --- Drag and drop ------------------------------------------------------------------
  const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 5 } }));
  const [dragIds, setDragIds] = useState<number[]>([]);
  const onDragStart = (e: DragStartEvent) => {
    const id = e.active.data.current?.caseId as number;
    setDragIds(selected.has(id) ? visibleCases.filter((c) => selected.has(c.id)).map((c) => c.id) : [id]);
  };
  const onDragEnd = (e: DragEndEvent) => {
    const ids = dragIds;
    setDragIds([]);
    const over = e.over?.data.current as { sectionId: number; caseId?: number } | undefined;
    if (!over || ids.length === 0) return;
    if (over.caseId !== undefined) {
      if (ids.includes(over.caseId)) return;
      // Insert before the target case: its index among the section's remaining cases.
      const remaining = visibleCases.filter((c) => c.section_id === over.sectionId && !ids.includes(c.id));
      const index = remaining.findIndex((c) => c.id === over.caseId);
      void moveCases(ids, over.sectionId, index);
    } else {
      const alreadyThere = ids.every((id) => visibleCases.find((c) => c.id === id)?.section_id === over.sectionId);
      if (!alreadyThere) void moveCases(ids, over.sectionId);
    }
  };

  // --- Dialogs / sheet ------------------------------------------------------------------
  const [dialog, setDialog] = useState<Dialog>(null);
  const close = () => setDialog(null);
  const [createIn, setCreateIn] = useState<number | null>(null);
  const sheet: SheetState =
    createIn !== null
      ? { mode: "create", sectionId: createIn }
      : openCaseId !== null
        ? { mode: "view", caseId: openCaseId }
        : null;
  const addCase = (sid?: number) => {
    const target = sid ?? sectionId ?? flat[0]?.id;
    if (target === undefined) {
      setDialog({ kind: "newSection", parentId: null });
      toast.info("Create a section first");
      return;
    }
    setCreateIn(target);
  };

  const sectionTitle = sectionId !== null ? paths.get(sectionId) : "All cases";
  const selectedIds = visibleCases.filter((c) => selected.has(c.id)).map((c) => c.id);

  // --- Render -------------------------------------------------------------------------
  if (suitesQ.isLoading) {
    return (
      <div className={`${sidebarGridClass} h-full`} style={columns}>
        <div className="hidden border-r p-3 lg:block">
          <Skeleton className="h-8" />
        </div>
        <div className="p-4 lg:p-6">
          <Skeleton className="h-64" />
        </div>
      </div>
    );
  }

  if (suites.length === 0) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-3 text-center">
        <FolderPlus className="size-10 text-muted-foreground" />
        <p className="text-muted-foreground">This project has no test suites yet.</p>
        <Button onClick={() => setDialog({ kind: "newSuite" })}>
          <Plus /> Create a suite
        </Button>
        <SuiteDialogs dialog={dialog} close={close} projectId={projectId} onDone={refresh} setParams={setParams} />
      </div>
    );
  }

  // Actions from the drawer close it first, so their dialog or sheet isn't stacked on top of it.
  const fromPanel = (f: () => void) => () => {
    setDrawer(false);
    f();
  };
  const sectionsPanel = (
    <>
      <div className="flex items-center gap-1 border-b p-2">
        <Select
          value={suiteId ? String(suiteId) : undefined}
          onValueChange={(v) => {
            setSelected(new Set());
            setParams({ suite: v, section: null, case: null });
          }}
        >
          <SelectTrigger size="sm" className="min-w-0 flex-1 bg-background" aria-label="Suite">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {suites.map((s) => (
              <SelectItem key={s.id} value={String(s.id)}>
                {s.name} <span className="text-muted-foreground">({s.case_count})</span>
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button variant="ghost" size="icon-sm" aria-label="Suite actions">
              <MoreHorizontal />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="w-48">
            <DropdownMenuItem onSelect={fromPanel(() => setDialog({ kind: "newSuite" }))}>
              <Plus /> New suite
            </DropdownMenuItem>
            {suite && (
              <>
                <DropdownMenuItem onSelect={fromPanel(() => setDialog({ kind: "renameSuite", suite }))}>
                  Edit suite
                </DropdownMenuItem>
                <DropdownMenuSeparator />
                <DropdownMenuItem onSelect={fromPanel(() => setDialog({ kind: "import" }))}>
                  <Upload /> Import cases…
                </DropdownMenuItem>
                <DropdownMenuItem asChild>
                  <a href={api.exportUrl(suite.id, "csv")} download>
                    <Download /> Export CSV
                  </a>
                </DropdownMenuItem>
                <DropdownMenuItem asChild>
                  <a href={api.exportUrl(suite.id, "json")} download>
                    <Download /> Export JSON
                  </a>
                </DropdownMenuItem>
                <DropdownMenuSeparator />
                <DropdownMenuItem
                  variant="destructive"
                  onSelect={fromPanel(() => setDialog({ kind: "deleteSuite", suite }))}
                >
                  <Trash2 /> Delete suite
                </DropdownMenuItem>
              </>
            )}
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
      <CatalogSyncStrip projectId={projectId} onApplied={refresh} />
      <div className="min-h-0 flex-1 overflow-y-auto p-2">
        {sectionsQ.isLoading ? (
          <div className="grid gap-2">
            {[0, 1, 2, 3].map((i) => (
              <Skeleton key={i} className="h-6" />
            ))}
          </div>
        ) : (
          <SectionTree
            tree={tree}
            totalCases={suite?.case_count ?? 0}
            selectedId={sectionId}
            onSelect={(id) => {
              setParams({ section: id });
              setDrawer(false);
            }}
            actions={{
              onAddSection: (parentId) => fromPanel(() => setDialog({ kind: "newSection", parentId }))(),
              onAddCase: (id) => fromPanel(() => addCase(id))(),
              onRename: (section) => fromPanel(() => setDialog({ kind: "renameSection", section }))(),
              onDelete: (section) => fromPanel(() => setDialog({ kind: "deleteSection", section }))(),
            }}
          />
        )}
      </div>
      <div className="border-t p-2">
        <Button
          variant="ghost"
          size="sm"
          className="w-full justify-start"
          onClick={fromPanel(() => setDialog({ kind: "newSection", parentId: null }))}
        >
          <FolderPlus /> New section
        </Button>
      </div>
    </>
  );

  return (
    <DndContext sensors={sensors} collisionDetection={pointerWithin} onDragStart={onDragStart} onDragEnd={onDragEnd} onDragCancel={() => setDragIds([])}>
      <div className={`${sidebarGridClass} h-full`} style={columns}>
        {/* Left: suite picker + section tree (a drawer below lg, see the Sheet further down) */}
        <aside className="relative hidden min-h-0 flex-col border-r bg-muted/20 lg:flex">
          {wide && sectionsPanel}
          <SidebarResizeHandle width={sidebarWidth} onResize={setSidebarWidth} />
        </aside>

        {/* Right: toolbar + case list */}
        {/* Short screens (a phone on its side): the toolbar scrolls away with the list instead of staying. */}
        <main className="flex min-h-0 flex-col [@media(max-height:500px)]:overflow-y-auto">
          <div className="grid grid-cols-1 gap-3 border-b px-4 py-3 lg:px-6">
            <div className="flex items-center gap-2 sm:gap-3">
              {/* Below lg the title opens the sections drawer. */}
              <button
                type="button"
                onClick={() => setDrawer(true)}
                className="-mx-2 flex min-w-0 items-center gap-2 rounded-md px-2 py-1 text-left hover:bg-muted lg:hidden"
                aria-label="Choose a section"
                data-testid="sections-drawer-trigger"
              >
                <FolderTree className="size-4 shrink-0 text-muted-foreground" />
                <span className="min-w-0">
                  <span className="block truncate text-[11px] leading-tight text-muted-foreground">{suite?.name}</span>
                  <span className="block truncate text-base leading-tight font-medium">{sectionTitle}</span>
                </span>
                <ChevronDown className="size-4 shrink-0 text-muted-foreground" />
              </button>
              <h1 className="hidden truncate text-lg font-medium lg:block">{sectionTitle}</h1>
              <span className="shrink-0 text-sm whitespace-nowrap text-muted-foreground">
                {casesQ.data ? `${casesQ.data.total} cases` : ""}
              </span>
              <div className="ml-auto flex shrink-0 items-center gap-2">
                <CreateRunButton
                  projectId={projectId}
                  suiteId={suiteId}
                  sectionId={sectionId}
                  filters={filters}
                  selectedIds={selectedIds}
                  visibleCount={casesQ.data?.total ?? 0}
                />
                <Button size="sm" onClick={() => addCase()} aria-label="Add case">
                  <Plus /> <span className="hidden sm:inline">Add case</span>
                  <span className="sm:hidden">Add</span>
                </Button>
              </div>
            </div>
            <FilterBar
              value={filters}
              onChange={setFilters}
              tags={tags}
              fields={fieldOptions}
              values={caseValues}
              trailing={
                <SortMenu options={CASE_SORT_OPTIONS} value={sort} onChange={setSort} hint="Within each section" />
              }
            />
            {selectedIds.length > 0 && (
              <div className="flex flex-wrap items-center gap-2 rounded-md bg-primary/5 px-3 py-1.5 text-sm">
                <span className="font-medium">{selectedIds.length} selected</span>
                <Button variant="outline" size="xs" onClick={() => setDialog({ kind: "bulkEdit" })}>
                  <Pencil /> Edit
                </Button>
                <Button variant="outline" size="xs" onClick={() => setDialog({ kind: "autotests" })}>
                  <Bot /> Run autotests
                </Button>
                <Button variant="outline" size="xs" onClick={() => setDialog({ kind: "move" })}>
                  Move to…
                </Button>
                <Button variant="outline" size="xs" onClick={() => setDialog({ kind: "bulkDelete" })}>
                  <Trash2 className="text-destructive" /> Delete
                </Button>
                <Button variant="ghost" size="xs" className="ml-auto" onClick={() => setSelected(new Set())}>
                  Clear selection
                </Button>
              </div>
            )}
          </div>

          <div className="min-h-0 flex-1 overflow-y-auto px-4 py-4 lg:px-6 [@media(max-height:500px)]:flex-none [@media(max-height:500px)]:overflow-visible">
            {casesQ.isLoading || sectionsQ.isLoading ? (
              <div className="grid gap-2">
                {[0, 1, 2, 3, 4, 5].map((i) => (
                  <Skeleton key={i} className="h-9" />
                ))}
              </div>
            ) : flat.length === 0 ? (
              <div className="flex flex-col items-center gap-3 py-16 text-center">
                <FolderPlus className="size-10 text-muted-foreground" />
                <p className="text-muted-foreground">This suite has no sections yet.</p>
                <Button onClick={() => setDialog({ kind: "newSection", parentId: null })}>
                  <Plus /> Create a section
                </Button>
              </div>
            ) : groups.length === 0 ? (
              <p className="py-16 text-center text-muted-foreground">No cases match the filters.</p>
            ) : (
              <CaseTable
                groups={groups}
                selected={selected}
                onToggle={toggle}
                onToggleMany={toggleMany}
                onOpen={(c) => {
                  setCreateIn(null);
                  setParams({ case: c.id });
                }}
                onAddCase={addCase}
                activeCaseId={openCaseId ?? undefined}
                draggingIds={new Set(dragIds)}
              />
            )}
            {casesQ.data && (
              <div className="mt-4">
                <Pager page={page} pageSize={pageSize} total={total} onPage={setPage} onPageSize={setPageSize} />
              </div>
            )}
          </div>
        </main>
      </div>

      <DragOverlay dropAnimation={null}>
        {dragIds.length > 0 && (
          <div className="w-max max-w-md truncate rounded-md border bg-background px-3 py-1.5 text-sm whitespace-nowrap shadow-lg">
            {dragIds.length === 1
              ? `${visibleCases.find((c) => c.id === dragIds[0])?.key} ${visibleCases.find((c) => c.id === dragIds[0])?.title}`
              : `${dragIds.length} cases`}
          </div>
        )}
      </DragOverlay>

      {!wide && (
        <Sheet open={drawer} onOpenChange={setDrawer}>
          <SheetContent side="left" className="w-[85vw] max-w-sm gap-0 p-0 sm:max-w-sm">
            <SheetHeader className="border-b pr-12">
              <SheetTitle>Sections</SheetTitle>
              <SheetDescription className="sr-only">Pick a suite and a section to list its cases.</SheetDescription>
            </SheetHeader>
            <div className="flex min-h-0 flex-1 flex-col pb-[env(safe-area-inset-bottom)]">{sectionsPanel}</div>
          </SheetContent>
        </Sheet>
      )}

      <CaseSheet
        state={sheet}
        onClose={() => {
          setCreateIn(null);
          if (openCaseId !== null) setParams({ case: null });
        }}
        onCreated={(c) => {
          setCreateIn(null);
          setParams({ case: c.id });
        }}
        projectId={projectId}
        sections={flat}
        paths={paths}
        extra={(c) => <CaseHistory caseId={c.id} projectId={projectId} />}
      />

      <SuiteDialogs dialog={dialog} close={close} projectId={projectId} onDone={refresh} setParams={setParams} />
      {suiteId && (
        <>
          <NameDialog
            open={dialog?.kind === "newSection"}
            onOpenChange={(o) => !o && close()}
            title={
              dialog?.kind === "newSection" && dialog.parentId !== null
                ? `New subsection in “${paths.get(dialog.parentId)}”`
                : "New section"
            }
            submitLabel="Create"
            onSubmit={async ({ name }) => {
              const parentId = dialog?.kind === "newSection" ? dialog.parentId : null;
              try {
                const s = await api.createSection(suiteId, { name, parent_id: parentId });
                refresh();
                setParams({ section: s.id });
              } catch (e) {
                fail(e);
                throw e;
              }
            }}
          />
          <NameDialog
            open={dialog?.kind === "renameSection"}
            onOpenChange={(o) => !o && close()}
            title="Rename section"
            initialName={dialog?.kind === "renameSection" ? dialog.section.name : ""}
            onSubmit={async ({ name }) => {
              if (dialog?.kind !== "renameSection") return;
              await api.updateSection(dialog.section.id, { name });
              refresh();
            }}
          />
          <ConfirmDialog
            open={dialog?.kind === "deleteSection"}
            onOpenChange={(o) => !o && close()}
            title={dialog?.kind === "deleteSection" ? `Delete section “${dialog.section.name}”?` : ""}
            description={
              dialog?.kind === "deleteSection"
                ? `This deletes ${flatten([dialog.section]).length - 1} subsections and ${dialog.section.totalCases} cases, including their results in test runs. This cannot be undone.`
                : ""
            }
            onConfirm={async () => {
              if (dialog?.kind !== "deleteSection") return;
              const deletingSelected =
                sectionId !== null && flatten([dialog.section]).some((s) => s.id === sectionId);
              await api.deleteSection(dialog.section.id).catch(fail);
              if (deletingSelected) setParams({ section: null });
              refresh();
            }}
          />
          <ImportDialog
            key={`import-${dialog?.kind === "import"}`}
            open={dialog?.kind === "import"}
            onOpenChange={(o) => !o && close()}
            suiteId={suiteId}
            sections={flat}
            paths={paths}
            onImported={(r) => {
              refresh();
              if (r.section_id) setParams({ section: r.section_id, case: null });
            }}
          />
          <RunAutotestsDialog
            open={dialog?.kind === "autotests"}
            onOpenChange={(o) => !o && close()}
            projectId={projectId}
            target={{ kind: "new", caseIds: selectedIds }}
          />
          <BulkEditDialog
            open={dialog?.kind === "bulkEdit"}
            onOpenChange={(o) => !o && close()}
            projectId={projectId}
            caseIds={selectedIds}
            onDone={refresh}
          />
          <MoveDialog
            open={dialog?.kind === "move"}
            onOpenChange={(o) => !o && close()}
            sections={flat}
            paths={paths}
            count={selectedIds.length}
            onMove={async (target) => {
              await moveCases(selectedIds, target);
              setSelected(new Set());
            }}
          />
          <ConfirmDialog
            open={dialog?.kind === "bulkDelete"}
            onOpenChange={(o) => !o && close()}
            title={`Delete ${selectedIds.length} cases?`}
            description="The cases and all of their results in test runs will be deleted."
            onConfirm={async () => {
              await Promise.all(selectedIds.map((id) => api.deleteCase(id))).catch(fail);
              toast.success(`Deleted ${selectedIds.length} cases`);
              setSelected(new Set());
              refresh();
            }}
          />
        </>
      )}
    </DndContext>
  );
}

function SuiteDialogs({
  dialog,
  close,
  projectId,
  onDone,
  setParams,
}: {
  dialog: Dialog;
  close: () => void;
  projectId: number;
  onDone: () => void;
  setParams: (p: Record<string, string | number | null>) => void;
}) {
  return (
    <>
      <NameDialog
        open={dialog?.kind === "newSuite"}
        onOpenChange={(o) => !o && close()}
        title="New suite"
        description="A suite groups related test cases, e.g. “Web app” or “Public API”."
        initialDescription=""
        submitLabel="Create"
        onSubmit={async (v) => {
          const s = await api.createSuite(projectId, v);
          onDone();
          setParams({ suite: s.id, section: null, case: null });
        }}
      />
      <NameDialog
        open={dialog?.kind === "renameSuite"}
        onOpenChange={(o) => !o && close()}
        title="Edit suite"
        initialName={dialog?.kind === "renameSuite" ? dialog.suite.name : ""}
        initialDescription={dialog?.kind === "renameSuite" ? dialog.suite.description : ""}
        onSubmit={async (v) => {
          if (dialog?.kind !== "renameSuite") return;
          await api.updateSuite(dialog.suite.id, v);
          onDone();
        }}
      />
      <ConfirmDialog
        open={dialog?.kind === "deleteSuite"}
        onOpenChange={(o) => !o && close()}
        title={dialog?.kind === "deleteSuite" ? `Delete suite “${dialog.suite.name}”?` : ""}
        description={
          dialog?.kind === "deleteSuite"
            ? `All ${dialog.suite.case_count} cases in this suite and their results will be deleted.`
            : ""
        }
        onConfirm={async () => {
          if (dialog?.kind !== "deleteSuite") return;
          await api.deleteSuite(dialog.suite.id);
          setParams({ suite: null, section: null, case: null });
          onDone();
        }}
      />
    </>
  );
}
