"""API tokens and JUnit XML import."""

from collections import Counter, defaultdict
from datetime import UTC, datetime
from typing import Annotated

from fastapi import APIRouter, Depends, HTTPException, Query, UploadFile, status
from sqlalchemy import delete, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.auth import CurrentPrincipal, Principal, generate_token, hash_token, require_session
from app.db import get_session
from app.junit import STATUS_SEVERITY, JUnitCase, JUnitParseError, parse_junit
from app.playwright_report import looks_like_playwright_json, parse_playwright_json
from app.models import (
    ApiToken,
    AutomationStatus,
    Project,
    RunCase,
    RunSource,
    Section,
    Suite,
    TestCase,
    TestRun,
    User,
)
from app.schemas import (
    check_report_url,
    JUnitImportResult,
    ResultIn,
    TokenCreated,
    TokenIn,
    TokenOut,
    UnmatchedTest,
    unsafe_automation_key,
)
from app.services import ensure_open, get_or_404, in_scope, next_case_position, record_result

router = APIRouter(prefix="/api", tags=["automation"])
Session = Annotated[AsyncSession, Depends(get_session)]

UNSORTED_SUITE = "Unsorted"
AUTOMATED_SECTION = "Automated"
MAX_UPLOAD_BYTES = 50 * 1024 * 1024


# --- Tokens --------------------------------------------------------------------------


SessionPrincipal = Annotated[Principal, Depends(require_session)]


@router.get("/tokens", response_model=list[TokenOut])
async def list_tokens(principal: SessionPrincipal, session: Session) -> list[TokenOut]:
    """Your tokens; admins see everyone's (with the owner's name)."""
    stmt = select(ApiToken, User.name).join(User, User.id == ApiToken.user_id)
    if not principal.is_admin:
        stmt = stmt.where(ApiToken.user_id == principal.user.id)
    rows = await session.execute(stmt.order_by(ApiToken.created_at.desc()))
    return [TokenOut.model_validate(t).model_copy(update={"owner": owner}) for t, owner in rows]


@router.post("/tokens", response_model=TokenCreated, status_code=status.HTTP_201_CREATED)
async def create_token(body: TokenIn, principal: SessionPrincipal, session: Session) -> TokenCreated:
    """Create an API token that acts as you. The plain token is returned once and never stored."""
    token = generate_token()
    api_token = ApiToken(user_id=principal.user.id, name=body.name, token_hash=hash_token(token),
                         prefix=token[:10])
    session.add(api_token)
    await session.commit()
    out = TokenOut.model_validate(api_token).model_copy(update={"owner": principal.user.name})
    return TokenCreated(**out.model_dump(), token=token)


@router.delete("/tokens/revoked")
async def delete_revoked_tokens(principal: SessionPrincipal, session: Session) -> dict[str, int]:
    """Remove revoked tokens from the list: yours, or everyone's for an admin."""
    stmt = delete(ApiToken).where(ApiToken.revoked_at.is_not(None))
    if not principal.is_admin:
        stmt = stmt.where(ApiToken.user_id == principal.user.id)
    result = await session.execute(stmt)
    await session.commit()
    return {"deleted": result.rowcount or 0}


@router.delete("/tokens/{token_id}", status_code=status.HTTP_204_NO_CONTENT)
async def revoke_token(
    token_id: int, principal: SessionPrincipal, session: Session,
    purge: Annotated[bool, Query(description="Delete the token instead of only revoking it")] = False,
) -> None:
    api_token = await get_or_404(session, ApiToken, token_id)
    if api_token.user_id != principal.user.id and not principal.is_admin:
        raise HTTPException(status.HTTP_404_NOT_FOUND, f"ApiToken {token_id} not found")
    if purge:
        await session.delete(api_token)
        await session.commit()
    elif api_token.revoked_at is None:
        api_token.revoked_at = datetime.now(UTC)
        await session.commit()


# --- JUnit import --------------------------------------------------------------------


async def _automated_section(session: AsyncSession, project_id: int) -> Section:
    """The "Unsorted" suite / "Automated" section for auto-created cases (created on demand)."""
    suite = await session.scalar(
        select(Suite).where(Suite.project_id == project_id, Suite.name == UNSORTED_SUITE).limit(1)
    )
    if suite is None:
        suite = Suite(project_id=project_id, name=UNSORTED_SUITE,
                      description="Cases created automatically from test results. Move them where they belong.")
        session.add(suite)
        await session.flush()
    section = await session.scalar(
        select(Section)
        .where(Section.suite_id == suite.id, Section.name == AUTOMATED_SECTION, Section.parent_id.is_(None))
        .limit(1)
    )
    if section is None:
        section = Section(suite_id=suite.id, name=AUTOMATED_SECTION)
        session.add(section)
        await session.flush()
    return section


@router.post("/projects/{project_id}/runs/import-junit", response_model=JUnitImportResult)
async def import_junit(
    project_id: int,
    file: list[UploadFile],
    session: Session,
    principal: CurrentPrincipal,
    run_name: Annotated[str | None, Query(max_length=300)] = None,
    branch: Annotated[str | None, Query(max_length=300)] = None,
    commit: Annotated[str | None, Query(max_length=100)] = None,
    build_url: Annotated[str | None, Query(max_length=2000)] = None,
    report_url: Annotated[
        str | None,
        Query(max_length=2000, description="HTML report of this run, e.g. Playwright's index.html; tests link into it"),
    ] = None,
    description: str = "",
    auto_create: bool = False,
    run_id: Annotated[int | None, Query(description="Append to this open run instead of creating one")] = None,
) -> JUnitImportResult:
    """Upload one or more JUnit XML files, or Playwright JSON reports (repeat the `file` field), as a CI test run.

    Each test is mapped to a case by, in order: a `case_id` property or `C123` in the test
    name; then `automation_key`; otherwise it is reported as unmatched, or, with
    `auto_create=true`, a new case is created in Unsorted › Automated.
    """
    await get_or_404(session, Project, project_id)
    try:
        report_url = check_report_url(report_url)
    except ValueError as e:
        raise HTTPException(422, str(e)) from e

    tests: list[JUnitCase] = []
    for f in file:
        data = await f.read(MAX_UPLOAD_BYTES + 1)
        if len(data) > MAX_UPLOAD_BYTES:
            raise HTTPException(status.HTTP_413_REQUEST_ENTITY_TOO_LARGE, f"{f.filename}: larger than 50 MB")
        try:
            tests += parse_playwright_json(data) if looks_like_playwright_json(data) else parse_junit(data)
        except JUnitParseError as e:
            raise HTTPException(status.HTTP_400_BAD_REQUEST, f"{f.filename or 'file'}: {e}") from e

    # Run: append to an existing one, or create a new CI run.
    if run_id is not None:
        run = await get_or_404(session, TestRun, run_id)
        if run.project_id != project_id:
            raise HTTPException(status.HTTP_400_BAD_REQUEST, "Run belongs to another project")
        ensure_open(run)
        if report_url:
            run.report_url = report_url
        # Runs started from TestHarbor learn the branch / commit / build from the upload.
        run.branch = run.branch or branch or None
        run.commit = run.commit or commit or None
        run.build_url = run.build_url or build_url or None
    else:
        now = datetime.now(UTC).strftime("%Y-%m-%d %H:%M UTC")
        run = TestRun(
            project_id=project_id,
            name=run_name or f"Automated run {now}",
            description=description,
            source=RunSource.ci,
            branch=branch or None,
            commit=commit or None,
            build_url=build_url or None,
            report_url=report_url or None,
            created_by_id=principal.user.id,
        )
        session.add(run)
        await session.flush()

    # Look up everything we might match in two queries.
    wanted_ids = {i for t in tests for i in t.case_ids()}
    existing_ids = set(
        await session.scalars(
            select(TestCase.id).where(TestCase.project_id == project_id, TestCase.id.in_(wanted_ids))
        )
    ) if wanted_ids else set()
    wanted_keys = {k for t in tests for k in t.candidate_keys()}
    by_key: dict[str, int] = dict(
        (await session.execute(
            select(TestCase.automation_key, TestCase.id).where(
                TestCase.project_id == project_id, TestCase.automation_key.in_(wanted_keys)
            )
        )).tuples().all()
    ) if wanted_keys else {}

    pending: dict[int, list[JUnitCase]] = defaultdict(list)
    unmatched: list[UnmatchedTest] = []
    matched = created = 0
    section: Section | None = None
    position: int | None = None

    for t in tests:
        ids = t.case_ids()
        hit_ids = [i for i in ids if i in existing_ids]
        if hit_ids:
            matched += 1
            for i in hit_ids:
                pending[i].append(t)
            continue
        key_hit = next((by_key[k] for k in t.candidate_keys() if k in by_key), None)
        if key_hit is not None:
            matched += 1
            pending[key_hit].append(t)
            continue
        if auto_create:
            if section is None:
                section = await _automated_section(session, project_id)
                position = await next_case_position(session, section.id)
            assert position is not None
            case = TestCase(
                project_id=project_id,
                suite_id=section.suite_id,
                section_id=section.id,
                title=t.name[:500],
                automation_status=AutomationStatus.automated,
                # A key a runner could read as an option is not stored (the case is still created).
                automation_key=None if unsafe_automation_key(t.default_key()) else t.default_key()[:1000],
                position=position,
            )
            position += 1
            session.add(case)
            await session.flush()
            if case.automation_key:
                by_key[case.automation_key] = case.id
            created += 1
            pending[case.id].append(t)
            continue
        reason = (
            f"{', '.join(f'C{i}' for i in ids)} not found in this project" if ids
            else "no case with a matching case id or automation_key"
        )
        unmatched.append(UnmatchedTest(name=t.name, classname=t.classname, reason=reason))

    # The roles each case covers in this run (a smoke run: only its smoke roles; None: all).
    scopes: dict[int, list[str] | None] = dict(
        (await session.execute(
            select(RunCase.case_id, RunCase.roles).where(RunCase.run_id == run.id, RunCase.case_id.in_(list(pending)))
        )).tuples().all()
    ) if pending else {}
    statuses: Counter[str] = Counter()
    for case_id, results in pending.items():
        roles = scopes.get(case_id)
        # Results in roles the run doesn't cover only go into the history. Of the others the worst comes last,
        # so it becomes the case's current status in the run.
        ordered = sorted(results, key=lambda r: (in_scope(roles, r.config()), STATUS_SEVERITY[r.status]))
        for t in ordered:
            await record_result(session, run.id, ResultIn(
                case_id=case_id,
                status=t.status,
                duration_ms=t.duration_ms(),
                error_message=t.message,
                stack_trace=t.details,
                comment=t.display_name if len(results) > 1 else None,
                report_link=t.report_link(),
                config=t.config(),
            ), principal.user.id, sets_status=in_scope(roles, t.config()))
            statuses[t.status.value] += 1

    await session.commit()
    return JUnitImportResult(
        run_id=run.id,
        run_name=run.name,
        total=len(tests),
        matched=matched,
        created=created,
        unmatched=unmatched,
        statuses=dict(statuses),
    )
