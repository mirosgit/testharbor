"""Where runs' HTML reports are kept: a folder on the server (the default) or an S3 bucket.

Either way TestHarbor serves them itself at `/r/<token>/…` (`routers/reports.py`), with the sandbox CSP; the
bucket is never exposed to browsers. A run's report is the folder `<run id>/`: in REPORTS_DIR, or under
S3_PREFIX in S3_BUCKET (AWS S3 or a compatible store such as MinIO, Cloudflare R2 or Backblaze B2).
"""

from __future__ import annotations

import logging
import mimetypes
import shutil
import tempfile
import uuid
from collections.abc import Iterator
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass
from functools import lru_cache
from pathlib import Path, PurePosixPath
from typing import Any

from app.config import get_settings

log = logging.getLogger("uvicorn.error")

UPLOAD_WORKERS = 16
CHUNK = 1024 * 1024


class StorageError(RuntimeError):
    """The storage couldn't be reached or refused the request."""


@dataclass(frozen=True)
class StoredFile:
    """A file of a report: `path` on disk, or `key` in the bucket."""

    name: str
    size: int
    path: Path | None = None
    key: str | None = None

    @property
    def content_type(self) -> str:
        return mimetypes.guess_type(self.name)[0] or "application/octet-stream"

    @property
    def is_html(self) -> bool:
        return PurePosixPath(self.name).suffix.lower() in (".html", ".htm")


class LocalStorage:
    """Reports in REPORTS_DIR (the `reports-data` volume)."""

    kind = "local"

    @property
    def root(self) -> Path:
        return Path(get_settings().reports_dir)

    def staging_dir(self, run_id: int) -> Path:
        # Next to the reports, so the finished upload is moved into place with one rename.
        self.root.mkdir(parents=True, exist_ok=True)
        path = self.root / f".upload-{run_id}-{uuid.uuid4().hex}"
        path.mkdir()
        return path

    def save(self, run_id: int, folder: Path) -> None:
        final = self.root / str(run_id)
        shutil.rmtree(final, ignore_errors=True)
        folder.rename(final)

    def find(self, run_id: int, rel: PurePosixPath) -> StoredFile | None:
        base = (self.root / str(run_id)).resolve()
        target = base.joinpath(*rel.parts).resolve()
        if not target.is_relative_to(base) or not target.is_file():
            return None
        return StoredFile(name=rel.name, size=target.stat().st_size, path=target)

    def read(self, file: StoredFile) -> bytes:
        assert file.path is not None
        return file.path.read_bytes()

    def delete(self, run_ids: list[int]) -> None:
        for run_id in run_ids:
            shutil.rmtree(self.root / str(int(run_id)), ignore_errors=True)


class S3Storage:
    """Reports in an S3 bucket. Uploads are staged in a temporary folder, then copied to the bucket."""

    kind = "s3"

    def __init__(self, bucket: str, prefix: str, endpoint_url: str, region: str, access_key_id: str,
                 secret_access_key: str, force_path_style: bool) -> None:
        import boto3
        from botocore.config import Config

        self.bucket = bucket
        prefix = prefix.strip("/")
        self.prefix = f"{prefix}/" if prefix else ""
        self.client: Any = boto3.client(
            "s3",
            endpoint_url=endpoint_url or None,
            region_name=region or None,
            # Empty: boto3's own lookup (AWS_* variables, a shared config, an instance or task role).
            aws_access_key_id=access_key_id or None,
            aws_secret_access_key=secret_access_key or None,
            config=Config(
                s3={"addressing_style": "path" if force_path_style else "auto"},
                retries={"max_attempts": 5, "mode": "standard"},
                max_pool_connections=UPLOAD_WORKERS * 2,
            ),
        )

    def where(self) -> str:
        return f"s3://{self.bucket}/{self.prefix}"

    def _key(self, run_id: int, rel: str = "") -> str:
        return f"{self.prefix}{int(run_id)}/{rel}"

    def _errors(self) -> tuple[type[Exception], ...]:
        from botocore.exceptions import BotoCoreError, ClientError

        return BotoCoreError, ClientError

    def _keys(self, prefix: str) -> list[str]:
        keys: list[str] = []
        for page in self.client.get_paginator("list_objects_v2").paginate(Bucket=self.bucket, Prefix=prefix):
            keys += [obj["Key"] for obj in page.get("Contents", [])]
        return keys

    def _delete_keys(self, keys: list[str]) -> None:
        for i in range(0, len(keys), 1000):  # DeleteObjects takes up to 1000 keys
            batch = [{"Key": k} for k in keys[i : i + 1000]]
            result = self.client.delete_objects(Bucket=self.bucket, Delete={"Objects": batch, "Quiet": True})
            if errors := result.get("Errors"):
                raise StorageError(f"S3 refused to delete {len(errors)} object(s): {errors[0].get('Message')}")

    def staging_dir(self, run_id: int) -> Path:
        return Path(tempfile.mkdtemp(prefix=f"th-report-{run_id}-"))

    def save(self, run_id: int, folder: Path) -> None:
        """Upload the folder as the run's report, then delete what's left of an earlier one. The new files are
        written over the old ones first, so the report never goes missing in between. The folder is left as it
        is (the caller removes a staging folder)."""
        from boto3.s3.transfer import TransferConfig

        transfer = TransferConfig(use_threads=False)  # the pool below already uploads in parallel
        files = [p for p in folder.rglob("*") if p.is_file()]

        def put(path: Path) -> str:
            rel = path.relative_to(folder).as_posix()
            key = self._key(run_id, rel)
            content_type = mimetypes.guess_type(rel)[0] or "application/octet-stream"
            self.client.upload_file(str(path), self.bucket, key, ExtraArgs={"ContentType": content_type},
                                    Config=transfer)
            return key

        try:
            old = set(self._keys(self._key(run_id)))
            with ThreadPoolExecutor(UPLOAD_WORKERS) as pool:
                new = set(pool.map(put, files))
            self._delete_keys(sorted(old - new))
        except self._errors() as e:
            raise StorageError(f"Couldn't store the report in {self.where()}: {e}") from e

    def has_report(self, run_id: int) -> bool:
        try:
            return bool(self.client.list_objects_v2(Bucket=self.bucket, Prefix=self._key(run_id), MaxKeys=1)
                        .get("KeyCount"))
        except self._errors() as e:
            raise StorageError(f"Couldn't list {self.where()}: {e}") from e

    def find(self, run_id: int, rel: PurePosixPath) -> StoredFile | None:
        from botocore.exceptions import ClientError

        key = self._key(run_id, rel.as_posix())
        try:
            head = self.client.head_object(Bucket=self.bucket, Key=key)
        except ClientError as e:
            if e.response.get("Error", {}).get("Code") in ("404", "NoSuchKey", "NotFound"):
                return None
            raise StorageError(f"Couldn't read the report from {self.where()}: {e}") from e
        except self._errors() as e:
            raise StorageError(f"Couldn't read the report from {self.where()}: {e}") from e
        return StoredFile(name=rel.name, size=int(head["ContentLength"]), key=key)

    def read(self, file: StoredFile) -> bytes:
        try:
            return bytes(self.client.get_object(Bucket=self.bucket, Key=file.key)["Body"].read())
        except self._errors() as e:
            raise StorageError(f"Couldn't read the report from {self.where()}: {e}") from e

    def open_range(self, file: StoredFile, start: int, end: int) -> Iterator[bytes]:
        """Bytes start..end (inclusive) of the file. The request is made here, so errors come before any byte
        is sent; the returned iterator streams the body."""
        try:
            body = self.client.get_object(Bucket=self.bucket, Key=file.key, Range=f"bytes={start}-{end}")["Body"]
        except self._errors() as e:
            raise StorageError(f"Couldn't read the report from {self.where()}: {e}") from e

        def chunks() -> Iterator[bytes]:
            try:
                yield from body.iter_chunks(CHUNK)
            finally:
                body.close()

        return chunks()

    def delete(self, run_ids: list[int]) -> None:
        try:
            for run_id in run_ids:
                self._delete_keys(self._keys(self._key(run_id)))
        except (StorageError, *self._errors()) as e:
            raise StorageError(f"Couldn't delete reports from {self.where()}: {e}") from e

    def check(self) -> None:
        """Write, read and delete a small object: proves the bucket and the credentials work."""
        key = f"{self.prefix}.testharbor-check-{uuid.uuid4().hex}"
        try:
            self.client.put_object(Bucket=self.bucket, Key=key, Body=b"ok", ContentType="text/plain")
            if self.client.get_object(Bucket=self.bucket, Key=key)["Body"].read() != b"ok":
                raise StorageError("The object read back differs from the one written")
            self.client.delete_object(Bucket=self.bucket, Key=key)
        except self._errors() as e:
            raise StorageError(f"{self.where()}: {e}") from e


@lru_cache
def _s3(*args: Any) -> S3Storage:
    return S3Storage(*args)


def get_storage() -> LocalStorage | S3Storage:
    """S3 when S3_BUCKET is set, else the local folder."""
    s = get_settings()
    if not s.s3_bucket.strip():
        return LocalStorage()
    return _s3(s.s3_bucket.strip(), s.s3_prefix, s.s3_endpoint_url.strip(), s.s3_region.strip(),
               s.s3_access_key_id, s.s3_secret_access_key, s.s3_force_path_style)


def delete_reports(run_ids: list[int]) -> None:
    """Delete the runs' reports. Called after the runs are gone, so a storage error is logged, not raised:
    the objects left behind are orphans nothing links to."""
    if not run_ids:
        return
    try:
        get_storage().delete(run_ids)
    except StorageError as e:
        log.error("%s", e)
