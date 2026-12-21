"""Shared query helpers used by several routers."""

from __future__ import annotations

import re
from typing import TypeVar

from fastapi import HTTPException, status
from sqlalchemy import Select, func, or_, select
from sqlalchemy.dialects.postgresql import insert as pg_insert
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from app.models import Base, Project, ResultStatus, RunCase, Section, TestCase, TestResult, TestRun
from app.schemas import (
    CaseFilter,
    ResultIn,
    RunSelection,
    RunStats,
    _clean_roles,
    preferred_role,
    role_key,
)

M = TypeVar("M", bound=Base)

CASE_REF = re.compile(r"^[Cc]?(\d+)$")


async def get_or_404(session: AsyncSession, model: type[M], obj_id: int) -> M:
    obj = await session.get(model, obj_id)
    if obj is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, f"{model.__name__} {obj_id} not found")
    return obj


def parse_case_ref(ref: str | int) -> int:
    """Accept 142, "142" or "C142"."""
    m = CASE_REF.match(str(ref).strip())
    if not m:
        raise HTTPException(422, f"Invalid case id {ref!r}")
    return int(m.group(1))


async def commit_or_409(session: AsyncSession) -> None:
    """Commit, translating constraint violations into a readable 409."""
    try:
        await session.commit()
    except IntegrityError as e:
        await session.rollback()
        msg = str(e.orig)
        if "uq_test_cases_project_automation_key" in msg:
            raise HTTPException(
                status.HTTP_409_CONFLICT, "Another case in this project already has this automation_key"
            ) from e
        raise HTTPException(status.HTTP_409_CONFLICT, "Conflict with existing data") from e


async def suite_sections(session: AsyncSession, suite_id: int) -> list[Section]:
    rows = await session.scalars(
        select(Section).where(Section.suite_id == suite_id).order_by(Section.position, Section.id)
    )
    return list(rows)


def descendant_ids(sections: list[Section], root_id: int) -> set[int]:
    """root_id plus all its descendants."""
    children: dict[int | None, list[int]] = {}
    for s in sections:
        children.setdefault(s.parent_id, []).append(s.id)
    out, stack = set(), [root_id]
    while stack:
        sid = stack.pop()
        if sid in out:
            continue
        out.add(sid)
        stack.extend(children.get(sid, []))
    return out


def section_paths(sections: list[Section]) -> dict[int, str]:
    """section id -> "Parent > Child" path."""
    by_id = {s.id: s for s in sections}
    cache: dict[int, str] = {}

    def path(sid: int) -> str:
        if sid not in cache:
            s = by_id[sid]
            cache[sid] = s.name if s.parent_id is None else f"{path(s.parent_id)} > {s.name}"
        return cache[sid]

    return {s.id: path(s.id) for s in sections}


def tree_order(sections: list[Section]) -> list[int]:
    """Section ids in depth-first display order."""
    children: dict[int | None, list[Section]] = {}
    for s in sections:
        children.setdefault(s.parent_id, []).append(s)
    out: list[int] = []

    def walk(pid: int | None) -> None:
        for s in sorted(children.get(pid, []), key=lambda x: (x.position, x.id)):
            out.append(s.id)
            walk(s.id)

    walk(None)
    return out


async def next_case_position(session: AsyncSession, section_id: int) -> int:
    cur = await session.scalar(
        select(func.max(TestCase.position)).where(TestCase.section_id == section_id)
    )
    return 0 if cur is None else cur + 1


def _escape_like(s: str) -> str:
    return s.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")


async def filtered_cases_query(
    session: AsyncSession, project_id: int, f: CaseFilter
) -> Select[tuple[TestCase]]:
    stmt = select(TestCase).where(TestCase.project_id == project_id)
    if f.suite_id is not None:
        stmt = stmt.where(TestCase.suite_id == f.suite_id)
    if f.section_id is not None:
        if f.include_subsections:
            section = await get_or_404(session, Section, f.section_id)
            ids = descendant_ids(await suite_sections(session, section.suite_id), section.id)
            stmt = stmt.where(TestCase.section_id.in_(ids))
        else:
            stmt = stmt.where(TestCase.section_id == f.section_id)
    if f.q and f.q.strip():
        q = f.q.strip()
        cond = or_(
            TestCase.title.ilike(f"%{_escape_like(q)}%", escape="\\"),
            func.lower(TestCase.external_id) == q.lower(),
        )
        m = CASE_REF.match(q)
        if m:
            cond = or_(cond, TestCase.id == int(m.group(1)))
        stmt = stmt.where(cond)
    if f.tags:
        stmt = stmt.where(TestCase.tags.contains([t.strip().lower() for t in f.tags]))
    if f.priority:
        stmt = stmt.where(TestCase.priority.in_(f.priority))
    if f.type:
        stmt = stmt.where(TestCase.type.in_(f.type))
    if f.automation_status:
        stmt = stmt.where(TestCase.automation_status.in_(f.automation_status))
    if f.state:
        stmt = stmt.where(TestCase.state.in_(f.state))
    if f.automation_complexity:
        stmt = stmt.where(TestCase.automation_complexity.in_(f.automation_complexity))
    if f.automation_progress:
        stmt = stmt.where(TestCase.automation_progress.in_(f.automation_progress))
    if f.owner:
        stmt = stmt.where(TestCase.owner.in_(f.owner))
    if f.sprint:
        stmt = stmt.where(TestCase.sprint.in_(f.sprint))
    if f.roles:
        stmt = stmt.where(TestCase.roles.overlap(f.roles))
    for name, values in f.fields.items():
        if values:
            stmt = stmt.where(or_(*[
                TestCase.custom_fields.contains([{"name": name, "value": v}]) for v in values
            ]))
    return stmt


# --- Project roles -------------------------------------------------------------------


async def remember_roles(session: AsyncSession, project_id: int, roles: list[str]) -> None:
    """Keep the project's Applicable Roles list complete and free of variants.

    Roles used on cases that the list doesn't have are appended. Spellings of one role
    ("admin", "Super Admin" vs "Super Admin (SA)", see role_key) are unified across the list
    and every case of the project, preferring the spelling with the abbreviation.
    """
    if not roles:
        return
    project = await session.get(Project, project_id, with_for_update=True)
    if project is None:
        return
    before = list(project.roles)
    canon: dict[str, str] = {}
    for r in [*before, *roles]:
        k = role_key(r)
        canon[k] = preferred_role(canon[k], r) if k in canon else r
    merged = list(dict.fromkeys(canon[role_key(r)] for r in [*before, *roles]))
    if merged != before:
        project.roles = merged
    # Spellings that lost to another one; cases using them are rewritten.
    stale = sorted({r for r in [*before, *roles] if canon[role_key(r)] != r})
    if stale:
        cases = await session.scalars(
            select(TestCase).where(TestCase.project_id == project_id, TestCase.roles.overlap(stale))
        )
        for case in cases:
            case.roles = _clean_roles([canon.get(role_key(r), r) for r in case.roles])


# --- Runs ----------------------------------------------------------------------------


async def resolve_selection(session: AsyncSession, project_id: int, sel: RunSelection) -> list[int]:
    """Case ids in the project matched by any of the selectors (union)."""
    ids: set[int] = set()
    if sel.case_ids:
        found = set(
            await session.scalars(
                select(TestCase.id).where(
                    TestCase.id.in_(sel.case_ids), TestCase.project_id == project_id
                )
            )
        )
        missing = sorted(set(sel.case_ids) - found)
        if missing:
            raise HTTPException(
                status.HTTP_400_BAD_REQUEST,
                f"Cases not found in this project: {', '.join(f'C{i}' for i in missing)}",
            )
        ids |= found
    if sel.suite_id is not None:
        ids |= set(
            await session.scalars(
                select(TestCase.id).where(
                    TestCase.suite_id == sel.suite_id, TestCase.project_id == project_id
                )
            )
        )
    for section_id in sel.section_ids:
        f = CaseFilter(section_id=section_id, include_subsections=True)
        stmt = await filtered_cases_query(session, project_id, f)
        ids |= set(await session.scalars(stmt.with_only_columns(TestCase.id)))
    if sel.filter is not None:
        stmt = await filtered_cases_query(session, project_id, sel.filter)
        ids |= set(await session.scalars(stmt.with_only_columns(TestCase.id)))
    return sorted(ids)


def roles_for_tag(case: TestCase, tag: str) -> list[str] | None:
    """The roles of a case a tag holds for: None when it holds for all of them (a plain tag), [] when the case
    doesn't have the tag. Roles the case no longer has are left out; the case's spelling wins."""
    want = tag.strip().casefold()
    for name, roles in (case.tag_roles or {}).items():
        if name.casefold() == want:
            mine = {role_key(r): r for r in case.roles}
            picked = [mine.get(role_key(r), r) for r in roles if not mine or role_key(r) in mine]
            return list(dict.fromkeys(picked))
    return None if any(t.casefold() == want for t in case.tags) else []


async def scope_by_tag(
    session: AsyncSession, case_ids: list[int], tag: str | None
) -> dict[int, list[str] | None]:
    """case id -> the roles to cover in a run (None: all). With a tag, cases without it are left out."""
    if not tag:
        return dict.fromkeys(case_ids)
    cases = await session.scalars(select(TestCase).where(TestCase.id.in_(case_ids)))
    scopes = {c.id: roles_for_tag(c, tag) for c in cases}
    return {cid: scopes[cid] for cid in case_ids if scopes.get(cid) != []}


def _merge_roles(old: list[str] | None, new: list[str] | None) -> list[str] | None:
    if old is None or new is None:
        return None
    seen = {role_key(r) for r in old}
    return [*old, *(r for r in new if role_key(r) not in seen)]


async def add_cases_to_run(
    session: AsyncSession, run_id: int, cases: list[int] | dict[int, list[str] | None]
) -> int:
    """Add memberships: case ids (all their roles), or case id -> roles to cover. A case already in the run
    keeps its status and gains the roles. Returns how many cases were new."""
    scopes = cases if isinstance(cases, dict) else dict.fromkeys(cases)
    if not scopes:
        return 0
    existing = {
        rc.case_id: rc
        for rc in await session.scalars(
            select(RunCase).where(RunCase.run_id == run_id, RunCase.case_id.in_(list(scopes)))
        )
    }
    for case_id, rc in existing.items():
        merged = _merge_roles(rc.roles, scopes[case_id])
        if merged != rc.roles:
            rc.roles = merged
    new = [{"run_id": run_id, "case_id": cid, "roles": roles} for cid, roles in scopes.items() if cid not in existing]
    if new:
        await session.execute(pg_insert(RunCase).values(new).on_conflict_do_nothing())
    await session.flush()
    return len(new)


def in_scope(roles: list[str] | None, config: str | None) -> bool:
    """Whether a result in this configuration counts for a run case covering these roles."""
    return roles is None or not config or role_key(config) in {role_key(r) for r in roles}


async def record_result(
    session: AsyncSession, run_id: int, data: ResultIn, user_id: int | None = None, *, sets_status: bool = True
) -> TestResult:
    """Append a result and make it the case's current status in the run. With sets_status=False (a role the
    run doesn't cover) the result is only kept in the history."""
    result = TestResult(run_id=run_id, user_id=user_id, **data.model_dump())
    session.add(result)
    stmt = pg_insert(RunCase).values(
        run_id=run_id, case_id=data.case_id, status=data.status if sets_status else ResultStatus.untested
    )
    if sets_status:
        stmt = stmt.on_conflict_do_update(
            index_elements=[RunCase.run_id, RunCase.case_id],
            set_={"status": stmt.excluded.status, "updated_at": func.now()},
        )
    else:
        stmt = stmt.on_conflict_do_nothing()
    await session.execute(stmt)
    await session.flush()
    return result


async def run_stats(session: AsyncSession, run_ids: list[int]) -> dict[int, RunStats]:
    out = {rid: RunStats() for rid in run_ids}
    if not run_ids:
        return out
    rows = await session.execute(
        select(RunCase.run_id, RunCase.status, func.count())
        .where(RunCase.run_id.in_(run_ids))
        .group_by(RunCase.run_id, RunCase.status)
    )
    for rid, st, n in rows:
        stats = out[rid]
        setattr(stats, st.value, n)
        stats.total += n
    return out


def ensure_open(run: TestRun) -> None:
    if run.closed:
        raise HTTPException(status.HTTP_409_CONFLICT, "Run is closed; reopen it to change results")
