import logging
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager

from fastapi import Depends, FastAPI
from fastapi.responses import JSONResponse
from starlette.concurrency import run_in_threadpool
from starlette.datastructures import Headers
from starlette.types import ASGIApp, Receive, Scope, Send

from app.auth import current_principal
from app.config import get_settings
from app.report_storage import S3Storage, StorageError, get_storage
from app.reports import on_reports_origin, reports_origin
from app.routers import (
    auth,
    automation,
    cases,
    catalog,
    dashboard,
    io,
    jobs,
    projects,
    reports,
    runs,
    sections,
    suites,
    users,
)

log = logging.getLogger("uvicorn.error")


@asynccontextmanager
async def lifespan(_: FastAPI) -> AsyncIterator[None]:
    s = get_settings()
    reports_origin()  # fails the start on a malformed REPORTS_URL
    if s.secret_key == "change-me-please":
        log.warning("SECRET_KEY is the default value - set it to a random string in production")
    storage = get_storage()
    if isinstance(storage, S3Storage):
        try:
            await run_in_threadpool(storage.check)
            log.info("Reports are stored in %s", storage.where())
        except StorageError as e:  # not fatal: everything but reports works, and the error says what to fix
            log.error("Reports can't be stored in S3, uploads will fail: %s", e)
    from sqlalchemy import func, select

    from app.db import SessionLocal
    from app.models import User

    try:
        async with SessionLocal() as session:
            if not await session.scalar(select(func.count()).select_from(User)):
                log.warning(
                    "No users yet. Create the first admin with: "
                    "docker compose exec backend python -m app.manage create-admin"
                )
    except Exception:  # DB not migrated yet etc. - not fatal for startup
        pass
    yield


app = FastAPI(
    lifespan=lifespan,
    title="TestHarbor API",
    version="0.1.0",
    description=(
        "Self-hosted test case management.\n\n"
        "Authenticate with `Authorization: Bearer <token>` (create tokens in Settings › API tokens), "
        "or with the session cookie set by `POST /api/auth/login`. A token acts as the user who "
        "created it. Managing users and tokens requires a signed-in session.\n\n"
        "Case ids are accepted as `142` or `C142` wherever a case is referenced in a path."
    ),
)


@app.get("/api/health", tags=["meta"])
async def health() -> dict[str, str]:
    return {"status": "ok"}


UNSAFE_METHODS = {"POST", "PUT", "PATCH", "DELETE"}


class OriginGuard:
    """Two checks before any route (a plain ASGI middleware, so large uploads still stream):

    - On the reports' origin (REPORTS_URL) only reports are served: no API, so a report can't call it.
    - The API refuses changes a browser sends from another site, or from a sibling subdomain such as the
      reports' (`Sec-Fetch-Site`); SameSite=Lax cookies would go along from there. Clients that aren't
      browsers don't send the header.
    """

    def __init__(self, app: ASGIApp) -> None:
        self.app = app

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] == "http":
            headers = Headers(scope=scope)
            path: str = scope["path"]
            refuse = None
            if on_reports_origin(headers) and not path.startswith("/r/"):
                refuse = JSONResponse({"detail": "Not found"}, status_code=404)
            elif (path.startswith("/api/") and scope["method"] in UNSAFE_METHODS
                  and headers.get("sec-fetch-site") in ("cross-site", "same-site")):
                refuse = JSONResponse({"detail": "Cross-site request refused"}, status_code=403)
            if refuse is not None:
                await refuse(scope, receive, send)
                return
        await self.app(scope, receive, send)


app.add_middleware(OriginGuard)
app.include_router(auth.router)
app.include_router(users.router)  # mixes admin-only and public (accept invite) endpoints
protected = [Depends(current_principal)]
for module in (projects, suites, sections, cases, io, runs, automation, jobs, catalog, dashboard):
    app.include_router(module.router, dependencies=protected)
app.include_router(reports.api, dependencies=protected)
app.include_router(reports.public)  # a signed link is the access: reports' files load without the cookie
