const { test, describe, before, after, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { vscode, env, reset, createContext, disposeContext, Uri } = require("../helpers/vscode-mock");
const extension = require("../../dist/extension");

const until = async (fn, ms = 10000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await fn()) return true;
    await new Promise((r) => setTimeout(r, 50));
  }
  return false;
};

describe("shellQuote", () => {
  const { shellQuote } = extension;

  test("leaves simple arguments alone", () => {
    assert.equal(shellQuote("mvn"), "mvn");
    assert.equal(shellQuote("-Dsurefire.suiteXmlFiles=src/test/testng.xml"), "-Dsurefire.suiteXmlFiles=src/test/testng.xml");
    assert.equal(
      shellQuote("-Dmaven.surefire.debug=-agentlib:jdwp=transport=dt_socket,server=y,suspend=y,address=5005"),
      "-Dmaven.surefire.debug=-agentlib:jdwp=transport=dt_socket,server=y,suspend=y,address=5005"
    );
  });

  test("quotes arguments with spaces or shell characters", () => {
    const quoted = shellQuote("/opt/maven home/bin/mvn");
    if (process.platform === "win32") {
      assert.equal(quoted, '"/opt/maven home/bin/mvn"');
    } else {
      assert.equal(quoted, "'/opt/maven home/bin/mvn'");
      assert.equal(shellQuote("it's $HOME"), "'it'\\''s $HOME'");
    }
    assert.notEqual(shellQuote(""), "");
  });
});

describe("buildEnv", () => {
  const { buildEnv } = extension;
  const sep = path.delimiter;

  test("keeps the existing PATH when it is spelled 'Path' (Windows)", () => {
    const env = buildEnv(path.join("M"), path.join("J"), { Path: "orig", OTHER: "x" });
    const pathKeys = Object.keys(env).filter((k) => k.toUpperCase() === "PATH");
    assert.deepEqual(pathKeys, ["Path"], "must not create a second PATH variable");
    assert.equal(env.Path, [path.join("M", "bin"), path.join("J", "bin"), "orig"].join(sep));
    assert.equal(env.JAVA_HOME, "J");
    assert.equal(env.MAVEN_HOME, "M");
    assert.equal(env.OTHER, "x");
  });

  test("works with an upper-case PATH and with no PATH at all", () => {
    assert.equal(buildEnv("M", "", { PATH: "orig" }).PATH, [path.join("M", "bin"), "orig"].join(sep));
    assert.equal(buildEnv("", "J", {}).PATH, path.join("J", "bin"));
  });

  test("leaves the environment untouched when no homes are set", () => {
    const base = { Path: "orig" };
    assert.deepEqual(buildEnv("", "", base), base);
  });
});

describe("activation", () => {
  let root;
  let storage;
  let context;

  before(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "tng-act-"));
    storage = fs.mkdtempSync(path.join(os.tmpdir(), "tng-store-"));
    fs.writeFileSync(path.join(root, "testng.xml"), '<suite name="s"/>');
    fs.writeFileSync(path.join(root, "pom.xml"), "<project/>");
    const javaDir = path.join(root, "src", "test", "java");
    fs.mkdirSync(javaDir, { recursive: true });
    fs.writeFileSync(
      path.join(javaDir, "ATest.java"),
      'class ATest { @Test(groups = {"smoke", "regression"}) void a() {} @Test(groups = "sanity") void b() {} }'
    );
  });

  beforeEach(() => {
    reset(root);
    context = createContext(storage);
    extension.activate(context);
  });

  afterEach(() => disposeContext(context));

  after(() => {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(storage, { recursive: true, force: true });
  });

  test("registers every command contributed in package.json", () => {
    const pkg = require("../../package.json");
    for (const { command } of pkg.contributes.commands) {
      assert.equal(typeof env.commands[command], "function", `${command} is not registered`);
    }
  });

  test("sets suite context keys used by editor/explorer menus", async () => {
    assert.ok(await until(() => env.contextKeys["testngRunner.scanned"] === true));
    assert.equal(env.contextKeys["testngRunner.hasSuites"], true);
    assert.deepEqual(env.contextKeys["testngRunner.suiteUris"], [
      Uri.file(path.join(root, "testng.xml")).toString()
    ]);
  });

  test("rejects running an XML file that is not a suite", async () => {
    await env.commands["testngRunner.runSuite"](Uri.file(path.join(root, "pom.xml")));
    assert.ok(env.messages.some((m) => m.kind === "warn" && /not a TestNG suite/.test(m.msg)));
  });

  test("Select Test Category saves the chosen group and switches to 'value' mode", async () => {
    env.quickPickAnswer = (items) => items.find((i) => i.label === "smoke");
    await env.commands["testngRunner.selectTestCategory"]();
    assert.equal(env.settings.testCategory, "smoke");
    assert.equal(env.settings.testCategoryMode, "value");
  });

  test("category picker lists detected groups and an 'All tests' option", async () => {
    let labels = [];
    env.quickPickAnswer = (items) => {
      labels = items.map((i) => i.label);
      return items.find((i) => /All tests/.test(i.label));
    };
    await env.commands["testngRunner.selectTestCategory"]();
    for (const group of ["smoke", "regression", "sanity"]) assert.ok(labels.includes(group), group);
    assert.equal(env.settings.testCategoryMode, "all");
  });

  test("cancelling the category picker changes nothing", async () => {
    env.settings.testCategoryMode = "prompt";
    env.quickPickAnswer = () => undefined;
    await env.commands["testngRunner.selectTestCategory"]();
    assert.equal(env.settings.testCategoryMode, "prompt");
  });

  test("debugging without Debugger for Java offers to install it", async () => {
    await env.commands["testngRunner.debugSuite"](Uri.file(path.join(root, "testng.xml")));
    assert.ok(env.messages.some((m) => m.kind === "warn" && /Debugger for Java/.test(m.msg)));
  });

  test("Stop with nothing running just informs the user", async () => {
    await env.commands["testngRunner.stopAllSuites"]();
    assert.ok(env.messages.some((m) => m.kind === "info" && /No TestNG suites are running/.test(m.msg)));
  });

  test("missing Maven shows a status bar warning and blocks runs with a fix-it action", async () => {
    await vscode.workspace.getConfiguration().update("mavenHome", path.join(root, "no-maven"));
    assert.ok(await until(() => env.statusBar.visible && /Maven not found/.test(env.statusBar.text), 30000));
    await env.commands["testngRunner.runSuite"](Uri.file(path.join(root, "testng.xml")));
    assert.ok(env.messages.some((m) => m.kind === "error" && m.items.includes("Open Settings")));
  });
});
