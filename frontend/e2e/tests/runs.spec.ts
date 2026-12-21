import { readFileSync } from "node:fs";
import path from "node:path";

import { expect, request, test } from "@playwright/test";

import { login, seedProject } from "./helpers";

test("manual run: create from a suite and record results", async ({ page }) => {
  await login(page);
  const { project, suite } = await seedProject(page.request, ["Login works", "Logout works"]);

  await page.goto(`/projects/${project.id}/cases?suite=${suite.id}`);
  await expect(page.getByTestId("case-row")).toHaveCount(2);
  await page.getByRole("button", { name: "Create run" }).click();
  await page.getByLabel("Name").fill("Release smoke");
  await page.getByRole("button", { name: "Create run" }).last().click();

  await expect(page.getByRole("heading", { name: "Release smoke" })).toBeVisible();
  await expect(page.getByText("executed (0/2)")).toBeVisible();

  // Execute the first case from the side panel.
  await page.getByTestId("run-case-row").filter({ hasText: "Login works" }).getByText("Login works").click();
  const sheet = page.getByTestId("execute-sheet");
  await sheet.getByRole("radio", { name: "Failed" }).click();
  await sheet.getByLabel("Comment").fill("Button is hidden on small screens");
  await sheet.getByRole("button", { name: "Add result" }).click();
  await expect(sheet.getByTestId("run-results")).toContainText("Button is hidden on small screens");
  await page.keyboard.press("Escape");
  await expect(sheet).toBeHidden();

  // Quick status from the row menu.
  await page.getByTestId("run-case-row").filter({ hasText: "Logout works" }).getByRole("button", { name: /Status:/ }).click();
  await page.getByRole("menuitem", { name: "Passed" }).click();

  await expect(page.getByText("executed (2/2)")).toBeVisible();
  await expect(page.getByText("50%", { exact: true })).toBeVisible(); // pass rate

  // The case shows the run in its history.
  await page.goto(`/projects/${project.id}/cases?suite=${suite.id}`);
  await page.getByTestId("case-row").filter({ hasText: "Login works" }).getByText("Login works").click();
  await expect(page.getByTestId("case-history")).toContainText("Release smoke");
});

test("a forgotten case is added to an existing run", async ({ page }) => {
  await login(page);
  const { project, cases } = await seedProject(page.request, ["Login works", "Logout works", "Signup works"]);
  const run = await (
    await page.request.post(`/api/projects/${project.id}/runs`, { data: { name: "Smoke", case_ids: [cases[0].id] } })
  ).json();
  await page.goto(`/projects/${project.id}/runs/${run.id}`);
  await expect(page.getByText("executed (0/1)")).toBeVisible();

  await page.getByTestId("add-cases").click();
  const dialog = page.getByTestId("add-cases-dialog");
  // The case already in the run is shown but can't be picked.
  await expect(dialog.getByText("In run", { exact: true })).toHaveCount(1);
  await expect(dialog.getByRole("checkbox", { name: "All cases in Login" })).toBeEnabled();
  await dialog.getByPlaceholder("Search by title, C123 or tag").fill("logout");
  await expect(dialog.getByText("Signup works")).toHaveCount(0);
  await dialog.getByText("Logout works").click();
  await dialog.getByTestId("add-cases-submit").click();

  await expect(dialog).toBeHidden();
  await expect(page.getByText("executed (0/2)")).toBeVisible();
  const added = page.getByTestId("run-case-row").filter({ hasText: "Logout works" });
  await expect(added).toContainText("New");
  // The toast offers to execute it right away.
  await page.getByRole("button", { name: "Execute" }).click();
  await expect(page.getByTestId("execute-sheet")).toContainText("Logout works");
  await page.keyboard.press("Escape");

  // An automated case can be added and run with autotests in one go.
  await page.request.patch(`/api/cases/${cases[2].id}`, {
    data: { automation_status: "automated", automation_key: "t::signup" },
  });
  await page.getByTestId("add-cases").click();
  await dialog.getByText("Signup works").click();
  await expect(dialog.getByTestId("add-cases-summary")).toContainText("1 picked · 1 automated");
  await dialog.getByTestId("add-cases-run").click();
  await expect(page.getByRole("radio", { name: /Just added/ })).toBeChecked();
  await page.getByRole("button", { name: "Run", exact: true }).click();
  const job = await (
    await page.request.post(`/api/projects/${project.id}/automation/claim`, { data: { agent: "e2e-box" } })
  ).json();
  expect(job.run_id).toBe(run.id);
  expect(job.automation_keys).toEqual(["t::signup"]);
  expect((await page.request.post(`/api/automation/jobs/${job.id}/cancel`)).ok()).toBeTruthy();

  // Closed runs can't take more cases.
  await page.getByRole("button", { name: "Close run" }).click();
  await expect(page.getByTestId("add-cases")).toHaveCount(0);
});

test("a run's Run autotests can pick single autotests from the catalog", async ({ page }) => {
  await login(page);
  const { project, cases } = await seedProject(page.request, ["Manual check"]);
  const test_ = (key: string, title: string, path: string[]) => ({
    key, title, path, description: "", preconditions: "", steps: [], roles: [], tags: [], case_ids: [],
  });
  const preview = await (
    await page.request.put(`/api/projects/${project.id}/automation/catalog`, {
      data: { agent: "qa-box", tests: [
        test_("t::add", "A discount code is added", ["Checkout"]),
        test_("t::export", "Orders are exported", ["Orders"]),
      ] },
    })
  ).json();
  await page.request.post(`/api/projects/${project.id}/automation/catalog/apply`, { data: { uploaded_at: preview.uploaded_at } });
  const run = await (
    await page.request.post(`/api/projects/${project.id}/runs`, { data: { name: "Nightly", case_ids: [cases[0].id] } })
  ).json();

  await page.goto(`/projects/${project.id}/runs/${run.id}`);
  await page.getByRole("button", { name: "Run autotests" }).click();
  await page.getByRole("radio", { name: /Choose tests/ }).check();
  const picker = page.getByTestId("test-picker");
  await picker.getByPlaceholder("Search tests").fill("export");
  await picker.getByText("Orders are exported").click();
  await page.getByRole("button", { name: "Run 1 test" }).click();

  const job = await (
    await page.request.post(`/api/projects/${project.id}/automation/claim`, { data: { agent: "qa-box" } })
  ).json();
  expect(job.run_id).toBe(run.id);
  expect(job.automation_keys).toEqual(["t::export"]);
  // Its case joined the run.
  await expect(page.getByTestId("run-case-row").filter({ hasText: "Orders are exported" })).toHaveCount(1);
  await page.request.post(`/api/automation/jobs/${job.id}/cancel`);
});

test("JUnit upload with an API token creates a CI run", async ({ page, baseURL }) => {
  await login(page);
  const { project, cases } = await seedProject(page.request, ["Login works"]);
  const token = (await (await page.request.post("/api/tokens", { data: { name: "e2e" } })).json()).token;

  const caseKey = cases[0].key;
  const xml = readFileSync(path.join(__dirname, "fixtures", "sample.xml"), "utf8").replaceAll("C_ID", caseKey);
  const bot = await request.newContext({ baseURL, extraHTTPHeaders: { Authorization: `Bearer ${token}` } });
  const r = await bot.post(`/api/projects/${project.id}/runs/import-junit?run_name=Nightly%20e2e&branch=main&auto_create=true`, {
    multipart: { file: { name: "junit.xml", mimeType: "application/xml", buffer: Buffer.from(xml) } },
  });
  expect(r.ok(), await r.text()).toBeTruthy();
  const body = await r.json();
  expect(body).toMatchObject({ total: 2, matched: 1, created: 1, unmatched: [] });
  await bot.dispose();

  await page.goto(`/projects/${project.id}/runs`);
  const runRow = page.getByTestId("runs-list").getByRole("link", { name: "Nightly e2e" });
  await expect(runRow).toBeVisible();
  await runRow.click();
  await expect(page.getByText("main", { exact: true })).toBeVisible();
  await expect(page.getByTestId("run-case-row").filter({ hasText: "Login works" })).toContainText("expected 200, got 500");
});

test("Playwright JSON upload links each case to its test in the HTML report", async ({ page }) => {
  await login(page);
  const { project, cases } = await seedProject(page.request, ["Checkout works"]);
  const report = {
    config: { projects: [{ name: "chromium" }] },
    suites: [{ title: "checkout.spec.ts", specs: [{
      title: `${cases[0].key} checkout works`, id: "abc123-def456", file: "checkout.spec.ts", tags: [],
      tests: [{ status: "expected", projectName: "chromium", annotations: [], results: [{ status: "passed", duration: 1200 }] }],
    }] }],
  };
  const reportUrl = "http://127.0.0.1:8766/lbrjgd/index.html";
  const r = await page.request.post(
    `/api/projects/${project.id}/runs/import-junit?run_name=PW%20json&report_url=${encodeURIComponent(reportUrl)}`,
    { multipart: { file: { name: "results.json", mimeType: "application/json", buffer: Buffer.from(JSON.stringify(report)) } } },
  );
  expect(r.ok(), await r.text()).toBeTruthy();

  await page.goto(`/projects/${project.id}/runs/${(await r.json()).run_id}`);
  await expect(page.getByRole("link", { name: "Report", exact: true })).toHaveAttribute("href", reportUrl);
  const row = page.getByTestId("run-case-row").filter({ hasText: "checkout works" });
  await expect(row.getByRole("link", { name: `Open ${cases[0].key} in the report` })).toHaveAttribute(
    "href",
    `${reportUrl}#?testId=abc123-def456`,
  );
});

test("Run autotests: an agent picks the job up and results land in the run", async ({ page }) => {
  await login(page);
  const { project, cases } = await seedProject(page.request, ["Pay by card", "Pay by invoice"]);
  await page.goto(`/projects/${project.id}/runs`);
  await page.getByRole("link", { name: "Run autotests" }).click();
  await expect(page).toHaveURL(/\/autotests$/);
  await expect(page.getByTestId("agent-status")).toContainText("No agent is online");
  await page.getByRole("button", { name: "Run all" }).click();
  await expect(page).toHaveURL(/\/runs\/\d+$/);
  const runId = Number(page.url().split("/").pop());
  await expect(page.getByTestId("autotests-status")).toHaveText("Autotests: Waiting for an agent");

  // What `testcli agent` does: claim, stream output, upload the report into the run, finish.
  const claim = await page.request.post(`/api/projects/${project.id}/automation/claim`, { data: { agent: "e2e-box" } });
  const job = await claim.json();
  expect(job.run_id).toBe(runId);
  await page.request.post(`/api/automation/jobs/${job.id}/progress`, { data: { log: "Running 2 tests using 1 worker\n" } });
  await expect(page.getByTestId("autotests-status")).toHaveText("Autotests: Running");
  await expect(page.getByTestId("autotests-log")).toContainText("Running 2 tests");

  const report = {
    suites: [{ title: "pay.spec.ts", specs: cases.map((c, i) => ({
      title: `${c.key} pays`, id: `id-${i}`, file: "pay.spec.ts", tags: [],
      tests: [{ status: i ? "unexpected" : "expected", annotations: [],
        results: [{ status: i ? "failed" : "passed", duration: 900, errors: i ? [{ message: "Invoice not sent" }] : [] }] }],
    })) }],
  };
  await page.request.post(`/api/projects/${project.id}/runs/import-junit?run_id=${runId}`, {
    multipart: { file: { name: "results.json", mimeType: "application/json", buffer: Buffer.from(JSON.stringify(report)) } },
  });
  await page.request.post(`/api/automation/jobs/${job.id}/finish`, {
    data: { status: "finished", exit_code: 1, message: "2 tests (1 failed, 1 passed)", log: "1 failed\n" },
  });

  await expect(page.getByTestId("autotests-status")).toHaveText("Autotests: Finished");
  await expect(page.getByTestId("run-case-row").filter({ hasText: cases[1].key })).toContainText("Invoice not sent");

  // Re-run only what failed, into the same run.
  await page.getByRole("button", { name: "Run autotests" }).click();
  await page.getByRole("dialog").getByText("Failed cases").click();
  await page.getByRole("dialog").getByRole("button", { name: "Run", exact: true }).click();
  await expect(page.getByTestId("autotests-status")).toHaveText("Autotests: Waiting for an agent");
  await expect(page.getByTestId("autotests-panel")).toContainText("1 cases");
  await page.getByTestId("autotests-panel").getByRole("button", { name: "Cancel" }).click();
  await expect(page.getByTestId("autotests-status")).toHaveText("Autotests: Cancelled");
});

test("Run autotests with the agent's run options; results per role", async ({ page }) => {
  await login(page);
  const { project, cases } = await seedProject(page.request, ["Discount code is added"]);
  const options = [
    { name: "ENV", label: "Environment", type: "choice", default: "dev", choices: [{ value: "dev", label: "dev" }, { value: "qa", label: "qa" }] },
    { name: "ROLES", label: "Roles", type: "multi", default: [], hint: "None = every role",
      choices: [{ value: "super_admin", label: "Super Admin" }, { value: "admin", label: "Admin" }, { value: "support_agent", label: "Support Agent" }] },
    { name: "HEADED", label: "Show the browser", type: "bool", default: false },
  ];
  // An agent started with --options shows up (nothing queued yet).
  await page.request.post(`/api/projects/${project.id}/automation/claim`, { data: { agent: "qa-box", options } });

  await page.goto(`/projects/${project.id}/autotests`);
  const form = page.getByTestId("run-options");
  await form.getByLabel("Environment").click();
  await page.getByRole("option", { name: "qa" }).click();
  await form.getByRole("button", { name: "Admin", exact: true }).click();
  await form.getByRole("button", { name: "Super Admin" }).click();
  await form.getByText("Show the browser").click();
  await page.getByRole("button", { name: "Run all" }).click();
  await expect(page).toHaveURL(/\/runs\/\d+$/);
  const runId = Number(page.url().split("/").pop());
  await expect(page.getByTestId("autotests-params")).toHaveText("Environment: qa · Roles: Super Admin, Admin · Show the browser");

  const claim = await page.request.post(`/api/projects/${project.id}/automation/claim`, { data: { agent: "qa-box", options } });
  const job = await claim.json();
  expect(job.params).toEqual({ ENV: "qa", ROLES: ["super_admin", "admin"], HEADED: true });

  // One JUnit file per role process, with the role as `config`.
  const junit = (role: string, failed: boolean) =>
    Buffer.from(
      `<testsuites><testsuite name="pytest"><testcase classname="${role}.tests.test_checkout" name="test_discount_code_is_added" time="2.1">` +
        `<properties><property name="case_id" value="${cases[0].key}"/><property name="config" value="${role}"/></properties>` +
        (failed ? `<failure message="The message &quot;Discount Applied&quot; is not shown">trace</failure>` : "") +
        `</testcase></testsuite></testsuites>`,
    );
  await page.request.post(`/api/projects/${project.id}/runs/import-junit?run_id=${runId}`, {
    multipart: { file: { name: "junit.xml", mimeType: "application/xml", buffer: junit("Super Admin", false) } },
  });
  await page.request.post(`/api/projects/${project.id}/runs/import-junit?run_id=${runId}`, {
    multipart: { file: { name: "junit.xml", mimeType: "application/xml", buffer: junit("Admin", true) } },
  });
  await page.request.post(`/api/automation/jobs/${job.id}/finish`, { data: { status: "finished", exit_code: 1 } });
  await expect(page.getByTestId("autotests-status")).toHaveText("Autotests: Finished");

  await page.getByTestId("run-case-row").filter({ hasText: cases[0].key }).click();
  const results = page.getByTestId("run-results").getByRole("listitem");
  await expect(results).toHaveCount(2);
  await expect(results.first()).toContainText("Admin");
  await expect(results.first()).toContainText("Discount Applied");
  await expect(results.nth(1)).toContainText("Super Admin");
});


test("Autotests page: pick single tests from the catalog and run them", async ({ page }) => {
  await login(page);
  const { project } = await seedProject(page.request, []);
  const test_ = (key: string, title: string, path: string[]) => ({
    key, title, path, description: "", preconditions: "", steps: [], roles: ["Admin"], tags: ["regression"], case_ids: [],
  });
  await page.request.put(`/api/projects/${project.id}/automation/catalog`, {
    data: { agent: "qa-box", tests: [
      test_("t::add", "A discount code is added", ["Checkout", "Discount codes"]),
      test_("t::del", "A discount code is removed", ["Checkout", "Discount codes"]),
      test_("t::export", "Orders are exported", ["Orders", "Export"]),
    ] },
  });
  await page.goto(`/projects/${project.id}/autotests`);
  const picker = page.getByTestId("test-picker");
  // Not synced yet: nothing can be picked, the sync is offered.
  await expect(picker).toContainText("3 of 3 tests have no case yet");
  await expect(picker.getByTestId("picker-view").getByRole("tab", { name: "No case 3" })).toHaveAttribute("aria-selected", "true");
  await expect(picker.getByRole("checkbox", { name: "All tests in Checkout" })).toBeDisabled();
  await picker.getByRole("button", { name: "Sync autotests" }).click();
  await page.getByTestId("catalog-dialog").getByRole("button", { name: /^Sync \d/ }).click();
  await expect(picker).not.toContainText("have no case yet");
  // Tests with a case and without are apart.
  const views = picker.getByTestId("picker-view");
  await expect(views.getByRole("tab", { name: "With case 3" })).toHaveAttribute("aria-selected", "true");
  await views.getByRole("tab", { name: "No case 0" }).click();
  await expect(picker).toContainText("Every test has a case.");
  await views.getByRole("tab", { name: "With case 3" }).click();

  await picker.getByPlaceholder("Search tests").fill("discount");
  await expect(picker.getByText("Orders are exported")).toHaveCount(0);
  await picker.getByRole("checkbox", { name: "All tests in Discount codes" }).click();
  await expect(page.getByTestId("run-selected")).toHaveText("Run selected (2)");
  await page.getByTestId("run-selected").click();
  await expect(page).toHaveURL(/\/runs\/\d+$/);
  const job = await (await page.request.post(`/api/projects/${project.id}/automation/claim`, { data: { agent: "qa-box" } })).json();
  expect(job.automation_keys.sort()).toEqual(["t::add", "t::del"]);
});

test("Connect autotests: steps for the chosen framework, agent shows its folder and branch", async ({ page }) => {
  await login(page);
  const { project } = await seedProject(page.request, []);
  await page.goto(`/projects/${project.id}/autotests`);
  await page.getByRole("link", { name: "Connect autotests" }).first().click();
  await expect(page).toHaveURL(/\/autotests\/connect$/);
  await page.getByRole("radio", { name: /pytest/ }).click();
  await expect(page.getByText(`testcli init --project ${project.id}`)).toBeVisible();
  await expect(page.getByText('framework = "pytest"')).toBeVisible();
  await page.request.post(`/api/projects/${project.id}/automation/claim`, {
    data: { agent: "laptop", info: { mode: "local", folder: "~/qa", branch: "feature-x", dirty: true } },
  });
  await expect(page.getByTestId("agent-status")).toContainText("local · ~/qa · feature-x (uncommitted changes)");
});

test("Autotests: run on the server, on a chosen branch", async ({ page }) => {
  await login(page);
  const { project } = await seedProject(page.request, []);
  const claim = (data: object) => page.request.post(`/api/projects/${project.id}/automation/claim`, { data });
  await claim({ agent: "laptop", info: { mode: "local", folder: "~/qa", branch: "main" } });
  await claim({ agent: "server", info: { mode: "repo", repo: "bitbucket.org/team/qa", default_branch: "main",
    branches: ["main", "feature/new-flows", "release/1.2"] } });
  await page.goto(`/projects/${project.id}/autotests`);
  const target = page.getByTestId("run-target");
  await target.getByText("Server · server").click();
  await expect(target.getByRole("combobox")).toContainText("main");
  await target.getByRole("combobox").click();
  await page.getByRole("option", { name: "feature/new-flows" }).click();
  await page.getByRole("button", { name: "Run all" }).click();
  await expect(page).toHaveURL(/\/runs\/\d+$/);
  await expect(page.getByTestId("autotests-panel")).toContainText("feature/new-flows · server");
  // The laptop can't take it; the server does, with the branch.
  expect((await claim({ agent: "laptop", info: { mode: "local" } })).status()).toBe(204);
  const job = await (await claim({ agent: "server", info: { mode: "repo" } })).json();
  expect([job.branch, job.target_agent]).toEqual(["feature/new-flows", "server"]);
});

test("Admins delete several runs at once", async ({ page }) => {
  await login(page);
  const { project } = await seedProject(page.request, ["A"]);
  for (const name of ["Old run 1", "Old run 2", "Keep me"]) {
    await page.request.post(`/api/projects/${project.id}/runs`, { data: { name } });
  }
  await page.goto(`/projects/${project.id}/runs`);
  await expect(page.getByTestId("run-row")).toHaveCount(3);
  await page.getByRole("checkbox", { name: "Select Old run 1" }).click();
  await page.getByRole("checkbox", { name: "Select Old run 2" }).click();
  await page.getByRole("button", { name: "Delete", exact: true }).click();
  await page.getByRole("alertdialog").getByRole("button", { name: "Delete" }).click();
  await expect(page.getByTestId("run-row")).toHaveCount(1);
  await expect(page.getByTestId("run-row")).toContainText("Keep me");
});

test("Smoke run: each case only in the roles it is a smoke test for", async ({ page }) => {
  await login(page);
  const { project } = await seedProject(page.request, ["Manual check"]);
  const test_ = (key: string, title: string, extra: object) => ({
    key, title, path: ["Orders"], description: "", preconditions: "", steps: [], roles: ["Admin", "Editor"],
    case_ids: [], ...extra,
  });
  const preview = await (
    await page.request.put(`/api/projects/${project.id}/automation/catalog`, {
      data: { agent: "qa-box", tests: [
        test_("t::order", "Order is placed", { tags: ["smoke", "regression"], tag_roles: { smoke: ["Admin"] } }),
        test_("t::export", "Orders are exported", { tags: ["regression"] }),
      ] },
    })
  ).json();
  await page.request.post(`/api/projects/${project.id}/automation/catalog/apply`, { data: { uploaded_at: preview.uploaded_at } });
  const suites: { id: number; name: string }[] = await (await page.request.get(`/api/projects/${project.id}/suites`)).json();
  const autotests = suites.find((s) => s.name === "Autotests")!;

  // The case card says which role the tag is for.
  await page.goto(`/projects/${project.id}/cases?suite=${autotests.id}`);
  await page.getByTestId("case-row").filter({ hasText: "Order is placed" }).getByText("Order is placed").click();
  await expect(page.getByTestId("case-meta")).toContainText("smoke · Admin");
  await page.keyboard.press("Escape");

  // A smoke run of the whole suite takes the smoke case only, in its smoke role.
  await page.getByRole("button", { name: "Create run" }).click();
  await page.getByLabel("Name").fill("Smoke");
  await page.getByRole("radio", { name: /Whole suite/ }).check();
  await page.getByRole("checkbox", { name: "Smoke only" }).check();
  await page.getByRole("button", { name: "Create run" }).last().click();
  await expect(page.getByRole("heading", { name: "Smoke" })).toBeVisible();
  const rows = page.getByTestId("run-case-row");
  await expect(rows).toHaveCount(1);
  await expect(rows.first()).toContainText("Order is placed");
  await expect(rows.first()).toContainText("Admin");

  // Its autotests run the case in that role only.
  await page.getByRole("button", { name: "Run autotests" }).click();
  await page.getByRole("radio", { name: /Untested cases/ }).check();
  await page.getByRole("button", { name: "Run", exact: true }).click();
  const job = await (
    await page.request.post(`/api/projects/${project.id}/automation/claim`, { data: { agent: "qa-box" } })
  ).json();
  expect(job.cases).toEqual([{ id: expect.any(Number), key: "t::order", roles: ["Admin"] }]);
  await page.request.post(`/api/automation/jobs/${job.id}/cancel`);
});
