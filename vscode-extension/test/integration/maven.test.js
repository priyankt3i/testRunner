// End-to-end test: activates the extension (with a mocked VS Code API) and runs real
// Maven/TestNG suites from test/fixtures/sample-project. Requires `mvn` and a JDK on PATH;
// the whole file is skipped otherwise. The first run downloads TestNG/Surefire from Maven Central.
const { test, describe, before, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { execSync, spawnSync } = require("child_process");
const { vscode, env, reset, createContext, disposeContext, Uri } = require("../helpers/vscode-mock");
const extension = require("../../dist/extension");

const hasMaven = spawnSync("mvn", ["-v"], { shell: true, stdio: "ignore" }).status === 0;
const isPosix = process.platform !== "win32";
const FIXTURE = path.join(__dirname, "..", "fixtures", "sample-project");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, ms = 60000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await fn()) return true;
    await sleep(100);
  }
  return false;
}
function processRunning(pattern) {
  if (!isPosix) return false;
  try {
    const bracketed = `[${pattern[0]}]${pattern.slice(1)}`;
    return execSync(`ps -eo args | grep -c "${bracketed}"`).toString().trim() !== "0";
  } catch {
    return false;
  }
}

describe("Maven integration", { skip: !hasMaven && "mvn is not on PATH", timeout: 15 * 60_000 }, () => {
  let root;
  let storage;
  let context;
  let passXml;
  let failXml;
  let slowXml;
  const meta = (p) => context.state.suiteMeta?.[p];
  const suiteOutput = (name) => env.outputs[`TestNG: ${name}`]?.text ?? "";
  const run = (cmd, file) => env.commands[cmd](file ? Uri.file(file) : undefined);

  before(async () => {
    // Copy the fixture into a directory whose name contains a space.
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "tng-it-"));
    root = path.join(base, "sample project");
    fs.cpSync(FIXTURE, root, { recursive: true });
    fs.mkdirSync(path.join(root, "target"));
    fs.writeFileSync(path.join(root, "target", "ignored.xml"), '<suite name="ignored"/>');
    storage = fs.mkdtempSync(path.join(os.tmpdir(), "tng-it-store-"));

    const suites = path.join(root, "src", "test", "resources", "my suites");
    passXml = path.join(suites, "pass.xml");
    failXml = path.join(suites, "fail.xml");
    slowXml = path.join(suites, "slow.xml");

    reset(root);
    context = createContext(storage);
    extension.activate(context);
    assert.ok(await until(() => env.contextKeys["testngRunner.scanned"] === true));
  });

  after(() => {
    disposeContext(context);
    fs.rmSync(path.dirname(root), { recursive: true, force: true });
    fs.rmSync(storage, { recursive: true, force: true });
  });

  test("discovers the fixture suites and ignores target/", () => {
    const names = env.contextKeys["testngRunner.suiteUris"].map((u) => path.basename(decodeURI(u)));
    assert.deepEqual(names.sort(), ["fail.xml", "pass.xml", "slow.xml"]);
  });

  test("status bar stays hidden when Maven and Java are available", async () => {
    await sleep(3000); // let the async toolchain check finish
    assert.equal(env.statusBar.visible, false, env.statusBar.text);
  });

  test("runs a passing suite from a folder with spaces", async () => {
    env.messages = [];
    await run("testngRunner.runSuite", passXml);
    assert.match(suiteOutput("pass.xml"), /Exited with code 0/);
    assert.equal(meta(passXml).lastResult, "passed");
    assert.ok(env.messages.some((m) => m.kind === "status"), "quiet status bar message");
    assert.ok(!env.messages.some((m) => m.kind === "error"), "no error popup");
  });

  test("writes a per-suite log containing only the latest run", async () => {
    await run("testngRunner.runSuite", passXml);
    const logs = fs.readdirSync(path.join(storage, "logs"));
    const log = logs.find((f) => f.startsWith("pass-"));
    assert.ok(log, logs.join(", "));
    const text = fs.readFileSync(path.join(storage, "logs", log), "utf8");
    assert.equal((text.match(/Running:/g) || []).length, 1);
  });

  test("reports a failing suite with Show Output / Open Log", async () => {
    env.messages = [];
    await run("testngRunner.runSuite", failXml);
    assert.equal(meta(failXml).lastResult, "failed");
    assert.equal(meta(failXml).lastExitCode, 1);
    assert.ok(env.messages.some((m) => m.kind === "error" && m.items.includes("Open Log")));
  });

  test("stop, then immediate restart, keeps the new run tracked", async () => {
    const first = run("testngRunner.runSuite", slowXml);
    assert.ok(await until(() => env.contextKeys["testngRunner.anyRunning"] === true));
    assert.match(env.statusBar.text, /1 running/);
    await sleep(1500);
    await run("testngRunner.stopSuite", slowXml);
    const second = run("testngRunner.runSuite", slowXml);
    await first;
    await sleep(1500);
    assert.equal(env.contextKeys["testngRunner.anyRunning"], true, "restarted run lost its state");

    await run("testngRunner.stopAllSuites");
    await second;
    assert.equal(meta(slowXml).lastResult, "stopped");
    assert.equal(env.contextKeys["testngRunner.anyRunning"], false);
    await sleep(1500);
    assert.equal(processRunning("surefire"), false, "Surefire JVM left running");
  });

  test("stopping during the first suite of Run All cancels the rest", async () => {
    const before = JSON.stringify([meta(passXml), meta(slowXml)]);
    const batch = run("testngRunner.runAllSuites"); // fail.xml runs first (alphabetical)
    assert.ok(await until(() => env.contextKeys["testngRunner.anyRunning"] === true));
    await sleep(300);
    await run("testngRunner.stopAllSuites");
    await batch;
    assert.equal(JSON.stringify([meta(passXml), meta(slowXml)]), before);
  });

  test("Run All reports a pass/fail/stopped summary", async () => {
    env.messages = [];
    const batch = run("testngRunner.runAllSuites");
    // Wait until the slow suite (last) is running, then stop it.
    const passRunAt = meta(passXml).lastRunAt;
    assert.ok(
      await until(
        () => meta(passXml).lastRunAt !== passRunAt && env.contextKeys["testngRunner.anyRunning"],
        120000
      )
    );
    await sleep(2000);
    await run("testngRunner.stopAllSuites");
    await batch;
    const summary = env.messages.find((m) => /TestNG all suites:/.test(m.msg));
    assert.ok(summary, "no summary message");
    assert.match(summary.msg, /1 passed/);
    assert.match(summary.msg, /1 failed/);
    assert.match(summary.msg, /1 stopped/);
  });

  test("passes the saved test category to Maven", async () => {
    env.settings.testCategoryMode = "value";
    env.settings.testCategory = "smoke";
    try {
      await run("testngRunner.runSuite", passXml);
      assert.match(suiteOutput("pass.xml"), /-DtestCategory=smoke/);
    } finally {
      env.settings.testCategoryMode = "all";
    }
  });

  test("works with a Maven Home path containing spaces", { skip: !isPosix && "uses symlinks" }, async () => {
    const mvn = execSync("command -v mvn").toString().trim();
    const realHome = path.dirname(path.dirname(fs.realpathSync(mvn)));
    const spaced = fs.mkdtempSync(path.join(os.tmpdir(), "maven home "));
    for (const dir of fs.readdirSync(realHome)) {
      fs.symlinkSync(path.join(realHome, dir), path.join(spaced, dir));
    }
    try {
      await vscode.workspace.getConfiguration().update("mavenHome", spaced);
      await sleep(5000);
      assert.equal(env.statusBar.visible, false, env.statusBar.text);
      await run("testngRunner.runSuite", passXml);
      assert.match(suiteOutput("pass.xml"), /Exited with code 0/);
    } finally {
      await vscode.workspace.getConfiguration().update("mavenHome", "");
      fs.rmSync(spaced, { recursive: true, force: true });
    }
  });

  test("closing VS Code (disposing the extension) kills running suites", { skip: !isPosix && "uses ps" }, async () => {
    const pending = run("testngRunner.runSuite", slowXml);
    assert.ok(await until(() => processRunning("surefire")));
    disposeContext(context);
    await pending;
    await sleep(1500);
    assert.equal(processRunning("surefire"), false);
  });
});
