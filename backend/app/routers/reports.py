"""Runs' HTML reports: agents upload them (`api`), browsers open them by a signed link (`public`)."""

import logging
from typing import Annotated
from urllib.parse import quote

from fastapi import APIRouter, Depends, HTTPException, Query, Request, UploadFile, status
from fastapi.responses import FileResponse, RedirectResponse, Response, StreamingResponse
from sqlalchemy.ext.asyncio import AsyncSession
from starlette.concurrency import run_in_threadpool

from app.db import get_session
from app.models import TestRun
from app.reports import (
    REPORTS_ORIGIN_CSP,
    SANDBOX_CSP,
    on_reports_origin,
    reports_origin,
    ReportError,
    StorageError,
    report_file,
    report_url,
    run_of_token,
    store_report,
    with_storage_shim,
)
from app.report_storage import S3Storage, StoredFile, get_storage
from app.routers.runs import run_out
from app.schemas import RunOut
from app.services import get_or_404

log = logging.getLogger("uvicorn.error")
api = APIRouter(prefix="/api", tags=["reports"])
public = APIRouter(tags=["reports"])
Session = Annotated[AsyncSession, Depends(get_session)]


@api.put("/runs/{run_id}/report", response_model=RunOut)
async def upload_report(
    run_id: int,
    file: UploadFile,
    session: Session,
    page: Annotated[str, Query(max_length=500, description="the report's start page inside the zip")] = "index.html",
) -> RunOut:
    """Store the run's HTML report (a zip of its folder); the run then links to it, and its results to their tests."""
    run = await get_or_404(session, TestRun, run_id)
    try:
        rel = await run_in_threadpool(store_report, run_id, file.file, page)
    except ReportError as e:
        raise HTTPException(status.HTTP_422_UNPROCESSABLE_CONTENT, str(e)) from e
    except StorageError as e:
        log.error("%s", e)
        raise HTTPException(status.HTTP_502_BAD_GATEWAY, str(e)) from e
    run.report_url = report_url(run_id, rel)
    await session.commit()
    await session.refresh(run)
    return await run_out(session, run)


@public.get("/r/{token}/{path:path}", include_in_schema=False)
async def open_report(token: str, path: str, request: Request) -> Response:
    run_id = run_of_token(token)
    try:
        target = await run_in_threadpool(report_file, run_id, path or "index.html") if run_id is not None else None
    except StorageError as e:
        log.error("%s", e)
        raise HTTPException(status.HTTP_502_BAD_GATEWAY, "The report storage is unavailable") from e
    if target is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "Not found")
    own_origin = on_reports_origin(request.headers)
    if not own_origin and (origin := reports_origin()):
        # Links saved before REPORTS_URL was set, and the app's own links, open on the reports' origin.
        raw = request.scope.get("raw_path")  # still percent-encoded
        target_path = raw.decode("latin-1") if raw else quote(request.url.path)
        query = f"?{request.url.query}" if request.url.query else ""
        return RedirectResponse(f"{origin}{target_path}{query}", status.HTTP_307_TEMPORARY_REDIRECT,
                                headers={"Referrer-Policy": "no-referrer"})
    headers = {
        "Content-Security-Policy": REPORTS_ORIGIN_CSP if own_origin else SANDBOX_CSP,
        "X-Content-Type-Options": "nosniff",
        "Referrer-Policy": "no-referrer",
        "Cache-Control": "private, max-age=3600",
    }
    storage = get_storage()
    try:
        if target.is_html:
            html = await run_in_threadpool(storage.read, target)
            return Response(with_storage_shim(html), media_type="text/html; charset=utf-8", headers=headers)
        if target.path is not None:
            return FileResponse(target.path, headers=headers)
        assert isinstance(storage, S3Storage)
        return await _from_bucket(storage, target, request.headers.get("range"), headers)
    except StorageError as e:
        log.error("%s", e)
        raise HTTPException(status.HTTP_502_BAD_GATEWAY, "The report storage is unavailable") from e


def byte_range(header: str | None, size: int) -> tuple[int, int] | None:
    """A single `Range: bytes=…` as (start, end) inclusive, clamped to the size; None for no range or one that
    is malformed or for several parts (then the whole file is sent). Raises ValueError when unsatisfiable."""
    if not header or not header.startswith("bytes=") or "," in header:
        return None
    first, sep, last = header[6:].strip().partition("-")
    if not sep or not (first.isdigit() or last.isdigit()) or (first and not first.isdigit()) \
            or (last and not last.isdigit()):
        return None
    if not first:  # the last N bytes
        n = int(last)
        if n == 0 or size == 0:
            raise ValueError("unsatisfiable")
        return max(size - n, 0), size - 1
    start, end = int(first), int(last) if last else size - 1
    if start >= size:
        raise ValueError("unsatisfiable")
    if end < start:
        return None
    return start, min(end, size - 1)


async def _from_bucket(storage: S3Storage, file: StoredFile, range_header: str | None,
                       headers: dict[str, str]) -> Response:
    """Stream a file from the bucket, honouring a single byte range (videos seek with them)."""
    headers = {**headers, "Accept-Ranges": "bytes"}
    try:
        wanted = byte_range(range_header, file.size)
    except ValueError:
        return Response(status_code=status.HTTP_416_RANGE_NOT_SATISFIABLE,
                        headers={**headers, "Content-Range": f"bytes */{file.size}"})
    if file.size == 0:
        return Response(b"", media_type=file.content_type, headers=headers)
    start, end = wanted or (0, file.size - 1)
    chunks = await run_in_threadpool(storage.open_range, file, start, end)
    headers["Content-Length"] = str(end - start + 1)
    if wanted:
        headers["Content-Range"] = f"bytes {start}-{end}/{file.size}"
    return StreamingResponse(chunks, status_code=status.HTTP_206_PARTIAL_CONTENT if wanted else status.HTTP_200_OK,
                             media_type=file.content_type, headers=headers)
