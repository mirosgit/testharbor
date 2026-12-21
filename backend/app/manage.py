"""Server-side account management (run inside the backend container).

    docker compose exec backend python -m app.manage create-admin
    docker compose exec backend python -m app.manage reset-password --email anna@example.com
    docker compose exec backend python -m app.manage unlock --email anna@example.com
    docker compose exec backend python -m app.manage list-users
    docker compose exec backend python -m app.manage create-agent-token   # a token for a test runner
    docker compose exec backend python -m app.manage check-s3             # S3_* settings work
    docker compose exec backend python -m app.manage copy-reports-to-s3   # move reports from the volume to S3

For scripts, pass the password on stdin with `--password-stdin` (use `exec -T`).
"""

from __future__ import annotations

import argparse
import asyncio
import getpass
import sys

from sqlalchemy import select

from app.auth import generate_token, hash_password, hash_token, normalize_email, password_problem
from app.db import SessionLocal, engine
from app.models import ApiToken, Role, User

AGENT_EMAIL = "agent@testharbor.local"


class Abort(Exception):
    pass


def _ask(prompt: str, default: str | None = None) -> str:
    if not sys.stdin.isatty():
        raise Abort(f"{prompt.strip(': ')} is required (pass it as an option when not running interactively)")
    value = input(f"{prompt}{f' [{default}]' if default else ''}: ").strip()
    return value or (default or "")


def _read_password(args: argparse.Namespace, email: str) -> str:
    if args.password_stdin:
        password = sys.stdin.readline().rstrip("\n")
    else:
        if not sys.stdin.isatty():
            raise Abort("No TTY: use --password-stdin (and `docker compose exec -T`)")
        password = getpass.getpass("Password: ")
        if getpass.getpass("Repeat password: ") != password:
            raise Abort("Passwords don't match")
    if problem := password_problem(password, email):
        raise Abort(problem)
    return password


async def create_admin(args: argparse.Namespace) -> None:
    email = normalize_email(args.email or _ask("Email"))
    if "@" not in email:
        raise Abort("A valid email is required")
    async with SessionLocal() as session:
        user = await session.scalar(select(User).where(User.email == email))
        if user is not None and not args.update:
            raise Abort(f"User {email} already exists (use reset-password, or --update to make it an active admin)")
        name = args.name or (user.name if user else None) or _ask("Name", email.split("@")[0])
        password = _read_password(args, email)
        if user is None:
            user = User(email=email, name=name, role=Role.admin, password_hash=hash_password(password))
            session.add(user)
            action = "created"
        else:
            user.name, user.role, user.is_active = name, Role.admin, True
            user.password_hash = hash_password(password)
            user.session_version += 1
            user.failed_logins, user.locked_until = 0, None
            action = "updated"
        await session.commit()
        print(f"Admin {email} {action}. Sign in at your TestHarbor URL.")


async def _get_user(session, email: str) -> User:  # type: ignore[no-untyped-def]
    user = await session.scalar(select(User).where(User.email == normalize_email(email)))
    if user is None:
        raise Abort(f"No user with email {email}")
    return user


async def reset_password(args: argparse.Namespace) -> None:
    async with SessionLocal() as session:
        user = await _get_user(session, args.email)
        user.password_hash = hash_password(_read_password(args, user.email))
        user.session_version += 1  # signs out all sessions
        user.failed_logins, user.locked_until = 0, None
        await session.commit()
        print(f"Password for {user.email} changed; all their sessions were signed out.")


async def unlock(args: argparse.Namespace) -> None:
    async with SessionLocal() as session:
        user = await _get_user(session, args.email)
        user.failed_logins, user.locked_until = 0, None
        await session.commit()
        print(f"{user.email} unlocked.")


async def list_users(_: argparse.Namespace) -> None:
    async with SessionLocal() as session:
        users = list(await session.scalars(select(User).order_by(User.id)))
    if not users:
        print("No users. Create the first admin: python -m app.manage create-admin")
    for u in users:
        state = "active" if u.is_active else "deactivated"
        print(f"{u.id:>4}  {u.email:<40} {u.role.value:<7} {state:<12} {u.name}")


async def create_agent_token(args: argparse.Namespace) -> None:
    """A token for `testcli agent`, owned by a service user nobody signs in as (role Tester)."""
    import secrets

    async with SessionLocal() as session:
        user = await session.scalar(select(User).where(User.email == AGENT_EMAIL))
        if user is None:
            user = User(email=AGENT_EMAIL, name="Autotests agent", role=Role.tester,
                        password_hash=hash_password(secrets.token_urlsafe(48)))  # unknown to anyone
            session.add(user)
            await session.flush()
        token = generate_token()
        session.add(ApiToken(user_id=user.id, name=args.name, token_hash=hash_token(token), prefix=token[:10]))
        await session.commit()
    if args.quiet:
        print(token)
    else:
        print(f"Token for {args.name!r} (user {AGENT_EMAIL}); it is shown only now:\n\n  {token}\n")
        print("Revoke it in Settings › API tokens of that user, or create another one with this command.")


def _s3_storage():  # type: ignore[no-untyped-def]
    from app.report_storage import S3Storage, get_storage

    storage = get_storage()
    if not isinstance(storage, S3Storage):
        raise Abort("S3_BUCKET is not set: reports are kept in the local folder")
    return storage


async def check_s3(_: argparse.Namespace) -> None:
    from app.report_storage import StorageError

    storage = _s3_storage()
    try:
        storage.check()
    except StorageError as e:
        raise Abort(str(e)) from e
    print(f"OK: wrote, read and deleted a test object in {storage.where()}")


async def copy_reports_to_s3(args: argparse.Namespace) -> None:
    """Copy the reports kept in the local folder (REPORTS_DIR) to the bucket, e.g. after turning S3 on. A run whose
    report is already in the bucket is skipped: it was copied before, or uploaded again since the switch."""
    import shutil

    from app.report_storage import LocalStorage, StorageError

    storage = _s3_storage()
    root = LocalStorage().root
    folders = sorted((p for p in root.iterdir() if p.is_dir() and p.name.isdigit()), key=lambda p: int(p.name)) \
        if root.is_dir() else []
    if not folders:
        print(f"No reports in {root}")
        return
    failed = 0
    for i, folder in enumerate(folders, 1):
        try:
            done = "already in the bucket" if storage.has_report(int(folder.name)) else "copied"
            if done == "copied":
                storage.save(int(folder.name), folder)
        except StorageError as e:
            failed += 1
            print(f"[{i}/{len(folders)}] run {folder.name}: {e}", file=sys.stderr)
            continue
        if args.remove_local:
            shutil.rmtree(folder)
        print(f"[{i}/{len(folders)}] run {folder.name}: {done}{', removed locally' if args.remove_local else ''}")
    if failed:
        raise Abort(f"{failed} of {len(folders)} reports were not copied; run the command again to retry")
    print(f"Done: {len(folders)} reports in {storage.where()}")


def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(prog="python -m app.manage", description="TestHarbor account management")
    sub = p.add_subparsers(dest="cmd", required=True)

    c = sub.add_parser("create-admin", help="create an admin account (e.g. the first one)")
    c.add_argument("--email")
    c.add_argument("--name")
    c.add_argument("--password-stdin", action="store_true", help="read the password from stdin")
    c.add_argument("--update", action="store_true",
                   help="if the email exists: make it an active admin and set the password")
    c.set_defaults(func=create_admin)

    r = sub.add_parser("reset-password", help="set a new password and sign out the user everywhere")
    r.add_argument("--email", required=True)
    r.add_argument("--password-stdin", action="store_true")
    r.set_defaults(func=reset_password)

    u = sub.add_parser("unlock", help="clear a login lockout")
    u.add_argument("--email", required=True)
    u.set_defaults(func=unlock)

    sub.add_parser("list-users", help="list accounts").set_defaults(func=list_users)

    t = sub.add_parser("create-agent-token", help="an API token for `testcli agent` (a service user, role Tester)")
    t.add_argument("--name", default="test runner", help="what the token is for (shown in the token list)")
    t.add_argument("--quiet", action="store_true", help="print only the token")
    t.set_defaults(func=create_agent_token)

    sub.add_parser("check-s3", help="check that the S3_* settings can write, read and delete in the bucket"
                   ).set_defaults(func=check_s3)
    c3 = sub.add_parser("copy-reports-to-s3", help="copy the runs' reports from the local folder to the S3 bucket")
    c3.add_argument("--remove-local", action="store_true", help="delete each local report once it is in the bucket")
    c3.set_defaults(func=copy_reports_to_s3)
    return p


async def _run(args: argparse.Namespace) -> None:
    try:
        await args.func(args)
    finally:
        await engine.dispose()


def main(argv: list[str] | None = None) -> int:
    args = build_parser().parse_args(argv)
    try:
        asyncio.run(_run(args))
    except Abort as e:
        print(f"error: {e}", file=sys.stderr)
        return 1
    except (KeyboardInterrupt, EOFError):
        print("\naborted", file=sys.stderr)
        return 130
    return 0


if __name__ == "__main__":
    sys.exit(main())
