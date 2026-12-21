"""Tags that hold for some roles of a case only (smoke as Admin, plain for the other roles), and runs that
cover just those roles."""

from httpx import AsyncClient


def _test(key: str, title: str, **kw):  # type: ignore[no-untyped-def]
    return {"key": key, "title": title, "path": ["Orders"], "roles": ["Admin", "Editor"], "tags": [], **kw}


async def _sync(client: AsyncClient, pid: int, tests: list[dict]) -> dict:  # type: ignore[type-arg]
    preview = (await client.put(f"/api/projects/{pid}/automation/catalog",
                                json={"agent": "box", "tests": tests})).json()
    r = await client.post(f"/api/projects/{pid}/automation/catalog/apply", json={"uploaded_at": preview["uploaded_at"]})
    assert r.status_code == 200, r.text
    return preview


async def _cases(client: AsyncClient, pid: int) -> dict[str, dict]:  # type: ignore[type-arg]
    items = (await client.get(f"/api/projects/{pid}/cases", params={"page_size": 100})).json()["items"]
    return {c["automation_key"]: c for c in items}


def _report(results: list[tuple[str, str, bool]]) -> bytes:
    """JUnit with one testcase per (automation key, role, failed)."""
    cases = "".join(
        f'<testcase classname="t" name="{key}-{role}"><properties>'
        f'<property name="automation_key" value="{key}"/><property name="config" value="{role}"/></properties>'
        f'{"<failure message=\"boom\"/>" if failed else ""}</testcase>'
        for key, role, failed in results
    )
    return f'<testsuites><testsuite name="t">{cases}</testsuite></testsuites>'.encode()


async def test_catalog_keeps_tags_per_role(client: AsyncClient, make) -> None:  # type: ignore[no-untyped-def]
    p = await make.project()
    pid = p["id"]
    await client.patch(f"/api/projects/{pid}", json={"roles": ["Admin (A)", "Editor"]})
    await _sync(client, pid, [_test("t::order", "Order is placed", tags=["smoke", "regression"],
                                    tag_roles={"smoke": ["admin"], "regression": ["Editor"]})])
    case = (await _cases(client, pid))["t::order"]
    # Roles take the project's spelling; the case is a smoke case.
    assert case["tag_roles"] == {"smoke": ["Admin (A)"], "regression": ["Editor"]}
    assert case["type"] == "smoke"

    # A reviewed case whose tags per role change follows them and stays reviewed.
    await client.patch(f"/api/cases/{case['id']}", json={"state": "active"})
    preview = await _sync(client, pid, [_test("t::order", "Order is placed", tags=["smoke", "regression"],
                                              tag_roles={"smoke": ["Admin", "Editor"], "regression": ["Editor"]})])
    assert preview["items"][0]["changes"] == ["tag_roles"]
    case = (await _cases(client, pid))["t::order"]
    assert case["tag_roles"]["smoke"] == ["Admin (A)", "Editor"] and case["state"] == "active"

    # Renaming a role renames it in the tags per role too.
    r = await client.post(f"/api/projects/{pid}/roles/rename", json={"old": "Editor", "new": "Author"})
    assert r.status_code == 200, r.text
    case = (await _cases(client, pid))["t::order"]
    assert case["tag_roles"] == {"smoke": ["Admin (A)", "Author"], "regression": ["Author"]}


async def test_smoke_run_covers_the_smoke_roles_only(client: AsyncClient, make) -> None:  # type: ignore[no-untyped-def]
    p = await make.project()
    pid = p["id"]
    await _sync(client, pid, [
        _test("t::order", "Order is placed", tags=["smoke"], tag_roles={"smoke": ["Admin"]}),
        _test("t::refund", "Order is refunded", tags=["smoke"]),  # smoke in every role
        _test("t::export", "Orders are exported", tags=["regression"]),  # not smoke
    ])
    cases = await _cases(client, pid)
    order, refund = cases["t::order"], cases["t::refund"]

    r = await client.post(f"/api/projects/{pid}/runs", json={
        "name": "Smoke", "case_ids": [c["id"] for c in cases.values()], "role_tag": "smoke"})
    assert r.status_code == 201, r.text
    run_id = r.json()["id"]
    listed = {c["case_id"]: c["roles"] for c in (await client.get(f"/api/runs/{run_id}/cases")).json()}
    assert listed == {order["id"]: ["Admin"], refund["id"]: None}

    # Results of a role the run doesn't cover are kept, but don't decide the status.
    report = _report([("t::order", "Admin", False), ("t::order", "Editor", True), ("t::refund", "Editor", True)])
    r = await client.post(f"/api/projects/{pid}/runs/import-junit", params={"run_id": run_id},
                          files=[("file", ("r.xml", report, "application/xml"))])
    assert r.status_code == 200, r.text
    rows = {c["case_id"]: c for c in (await client.get(f"/api/runs/{run_id}/cases")).json()}
    assert rows[order["id"]]["status"] == "passed"
    assert rows[order["id"]]["last_result"]["config"] == "Admin"
    assert rows[refund["id"]]["status"] == "failed"
    hist = (await client.get(f"/api/runs/{run_id}/cases/{order['key']}/results")).json()
    assert sorted(h["config"] for h in hist) == ["Admin", "Editor"]

    # Adding a case again without a tag widens it to all its roles.
    await client.post(f"/api/runs/{run_id}/cases", json={"case_ids": [order["id"]]})
    rows = {c["case_id"]: c["roles"] for c in (await client.get(f"/api/runs/{run_id}/cases")).json()}
    assert rows[order["id"]] is None


async def test_autotests_job_runs_cases_in_their_tagged_roles(client: AsyncClient, make) -> None:  # type: ignore[no-untyped-def]
    p = await make.project()
    pid = p["id"]
    await _sync(client, pid, [
        _test("t::order", "Order is placed", tags=["smoke"], tag_roles={"smoke": ["Admin"]}),
        _test("t::export", "Orders are exported", tags=["regression"]),
    ])
    cases = await _cases(client, pid)
    ids = [c["id"] for c in cases.values()]

    none = await client.post(f"/api/projects/{pid}/automation/jobs", json={"role_tag": "smoke"})
    assert none.status_code == 400
    job = await client.post(f"/api/projects/{pid}/automation/jobs", json={"case_ids": ids, "role_tag": "smoke"})
    assert job.status_code == 201, job.text
    assert job.json()["case_ids"] == [cases["t::order"]["id"]]

    claim = (await client.post(f"/api/projects/{pid}/automation/claim", json={"agent": "box"})).json()
    assert claim["automation_keys"] == ["t::order"]
    assert claim["cases"] == [{"id": cases["t::order"]["id"], "key": "t::order", "roles": ["Admin"]}]
    await client.post(f"/api/automation/jobs/{claim['id']}/finish", json={"status": "finished"})

    # A rerun in the same run, without the tag, keeps the case in its smoke roles.
    rerun = await client.post(f"/api/projects/{pid}/automation/jobs",
                              json={"run_id": claim["run_id"], "case_ids": [cases["t::order"]["id"]]})
    assert rerun.status_code == 201, rerun.text
    claim = (await client.post(f"/api/projects/{pid}/automation/claim", json={"agent": "box"})).json()
    assert claim["cases"][0]["roles"] == ["Admin"]
