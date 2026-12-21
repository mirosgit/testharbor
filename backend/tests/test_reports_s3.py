"""Runs' HTML reports kept in an S3 bucket (S3_BUCKET), mocked with moto; TestHarbor still serves them."""

import argparse
from pathlib import Path

import boto3
import pytest
from httpx import ASGITransport, AsyncClient
from moto import mock_aws

from app.config import get_settings
from app.report_storage import _s3
from app.routers.reports import byte_range
from tests.test_reports import _upload, make_zip

BUCKET = "th-reports"


@pytest.fixture
def s3(monkeypatch, tmp_path: Path):  # type: ignore[no-untyped-def]
    """A mocked bucket, with the settings pointing at it; yields a client to look inside."""
    settings = get_settings()
    with mock_aws():
        client = boto3.client("s3", region_name="us-east-1", aws_access_key_id="test", aws_secret_access_key="test")
        client.create_bucket(Bucket=BUCKET)
        for name, value in {"s3_bucket": BUCKET, "s3_prefix": "/th/reports/", "s3_region": "us-east-1",
                            "s3_access_key_id": "test", "s3_secret_access_key": "test",
                            "reports_dir": str(tmp_path / "local")}.items():
            monkeypatch.setattr(settings, name, value)
        _s3.cache_clear()
        yield client
        _s3.cache_clear()


def keys(client) -> set[str]:  # type: ignore[no-untyped-def]
    return {o["Key"] for o in client.list_objects_v2(Bucket=BUCKET).get("Contents", [])}


async def _anon():  # type: ignore[no-untyped-def]
    from app.main import app

    return AsyncClient(transport=ASGITransport(app=app), base_url="http://t")


async def test_reports_in_a_bucket(client: AsyncClient, make, s3, tmp_path: Path) -> None:  # type: ignore[no-untyped-def]
    p, s, sec = await make.tree()
    run = (await client.post(f"/api/projects/{p['id']}/runs", json={"name": "R"})).json()
    video = bytes(range(256)) * 40  # 10 240 bytes
    r = await _upload(client, run["id"], make_zip({"index.html": b"<h1>report</h1>", "data/shot.png": b"png",
                                                   "data/video.webm": video, "old.txt": b"x"}))
    assert r.status_code == 200, r.text
    rid = run["id"]
    assert keys(s3) == {f"th/reports/{rid}/index.html", f"th/reports/{rid}/data/shot.png",
                        f"th/reports/{rid}/data/video.webm", f"th/reports/{rid}/old.txt"}
    assert s3.head_object(Bucket=BUCKET, Key=f"th/reports/{rid}/data/shot.png")["ContentType"] == "image/png"
    assert not (tmp_path / "local").exists() or not any((tmp_path / "local").iterdir())  # nothing on disk

    url = r.json()["report_url"]
    async with await _anon() as anon:
        page = await anon.get(url)
        assert page.status_code == 200 and page.text.endswith("<h1>report</h1>")
        assert page.text.startswith("<script>(function(){try{window.localStorage")  # storage shim first
        assert page.headers["content-security-policy"].startswith("sandbox allow-scripts")
        assert "allow-same-origin" not in page.headers["content-security-policy"]
        shot = await anon.get(url.replace("index.html", "data/shot.png"))
        assert shot.content == b"png" and shot.headers["content-type"] == "image/png"
        assert shot.headers["content-security-policy"].startswith("sandbox allow-scripts")

        whole = await anon.get(url.replace("index.html", "data/video.webm"))
        assert whole.status_code == 200 and whole.content == video and whole.headers["accept-ranges"] == "bytes"
        part = await anon.get(url.replace("index.html", "data/video.webm"), headers={"range": "bytes=100-199"})
        assert part.status_code == 206 and part.content == video[100:200]
        assert part.headers["content-range"] == f"bytes 100-199/{len(video)}"
        assert part.headers["content-length"] == "100"
        tail = await anon.get(url.replace("index.html", "data/video.webm"), headers={"range": "bytes=-10"})
        assert tail.status_code == 206 and tail.content == video[-10:]
        out = await anon.get(url.replace("index.html", "data/video.webm"), headers={"range": "bytes=99999-"})
        assert out.status_code == 416 and out.headers["content-range"] == f"bytes */{len(video)}"

        token = url.split("/")[2]
        assert (await anon.get(f"/r/{token}/missing.png")).status_code == 404
        assert (await anon.get(f"/r/{token}/../../etc/passwd")).status_code == 404
        assert (await anon.get(f"/r/{token}x/index.html")).status_code == 404

    # A new upload replaces the report: new files in, files it no longer has out.
    r = await _upload(client, rid, make_zip({"index.html": b"<h1>v2</h1>", "data/shot.png": b"png2"}))
    assert r.status_code == 200, r.text
    assert keys(s3) == {f"th/reports/{rid}/index.html", f"th/reports/{rid}/data/shot.png"}
    async with await _anon() as anon:
        assert (await anon.get(url)).text.endswith("<h1>v2</h1>")

    # Refused reports leave nothing in the bucket.
    run2 = (await client.post(f"/api/projects/{p['id']}/runs", json={"name": "R2"})).json()
    assert (await _upload(client, run2["id"], make_zip({"other.html": b"x"}))).status_code == 422
    assert (await _upload(client, run2["id"], make_zip({"index.html": b"ok", "../../evil.txt": b"x"}))
            ).status_code == 200
    assert {k for k in keys(s3) if f"/{run2['id']}/" in k} == {f"th/reports/{run2['id']}/index.html"}

    # Deleting runs deletes their reports, the single way and in bulk.
    assert (await client.delete(f"/api/runs/{rid}")).status_code == 204
    assert not any(f"/{rid}/" in k for k in keys(s3))
    r = await client.post(f"/api/projects/{p['id']}/runs/delete", json={"ids": [run2["id"]]})
    assert r.status_code == 200 and keys(s3) == set()


async def test_a_broken_bucket_is_a_clear_error(client: AsyncClient, make, s3, monkeypatch) -> None:  # type: ignore[no-untyped-def]
    p, s, sec = await make.tree()
    run = (await client.post(f"/api/projects/{p['id']}/runs", json={"name": "R"})).json()
    url = (await _upload(client, run["id"], make_zip({"index.html": b"<h1>r</h1>"}))).json()["report_url"]

    monkeypatch.setattr(get_settings(), "s3_bucket", "no-such-bucket")
    r = await _upload(client, run["id"], make_zip({"index.html": b"x"}))
    assert r.status_code == 502 and "s3://no-such-bucket/th/reports/" in r.json()["detail"]
    async with await _anon() as anon:
        assert (await anon.get(url)).status_code == 502
    # Deleting the run still works; the objects left behind are only logged.
    assert (await client.delete(f"/api/runs/{run['id']}")).status_code == 204


def test_byte_ranges() -> None:
    assert byte_range(None, 100) is None
    assert byte_range("bytes=0-9", 100) == (0, 9)
    assert byte_range("bytes=90-", 100) == (90, 99)
    assert byte_range("bytes=90-500", 100) == (90, 99)
    assert byte_range("bytes=-10", 100) == (90, 99)
    assert byte_range("bytes=-500", 100) == (0, 99)
    for ignored in ("items=0-1", "bytes=0-1,5-6", "bytes=5-1", "bytes=-", "bytes=a-b", "bytes=1"):
        assert byte_range(ignored, 100) is None, ignored
    for bad in ("bytes=100-", "bytes=-0"):
        with pytest.raises(ValueError):
            byte_range(bad, 100)


async def test_manage_check_and_copy_to_s3(s3, tmp_path: Path, capsys, monkeypatch) -> None:  # type: ignore[no-untyped-def]
    from app.manage import Abort, check_s3, copy_reports_to_s3

    await check_s3(argparse.Namespace())
    assert "OK: wrote, read and deleted" in capsys.readouterr().out
    assert keys(s3) == set()  # the test object is gone

    local = tmp_path / "local"
    for run_id, files in {7: {"index.html": b"seven", "data/a.png": b"a"}, 12: {"index.html": b"twelve"}}.items():
        for name, data in files.items():
            (local / str(run_id) / name).parent.mkdir(parents=True, exist_ok=True)
            (local / str(run_id) / name).write_bytes(data)
    (local / ".upload-3-abc").mkdir()  # an unfinished upload is not a report

    await copy_reports_to_s3(argparse.Namespace(remove_local=False))
    assert keys(s3) == {"th/reports/7/index.html", "th/reports/7/data/a.png", "th/reports/12/index.html"}
    assert (local / "7" / "index.html").read_bytes() == b"seven"  # kept

    # Run again after run 12 got a newer report in the bucket: it isn't overwritten by the local copy.
    s3.put_object(Bucket=BUCKET, Key="th/reports/12/index.html", Body=b"newer")
    capsys.readouterr()
    await copy_reports_to_s3(argparse.Namespace(remove_local=True))
    assert "run 12: already in the bucket, removed locally" in capsys.readouterr().out
    assert not (local / "7").exists() and not (local / "12").exists()
    assert s3.get_object(Bucket=BUCKET, Key="th/reports/12/index.html")["Body"].read() == b"newer"

    monkeypatch.setattr(get_settings(), "s3_bucket", "")
    with pytest.raises(Abort, match="S3_BUCKET is not set"):
        await check_s3(argparse.Namespace())
