const { test, describe, before, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { env, reset } = require("../helpers/vscode-mock");
const {
  looksLikeTestngSuite,
  isTestngSuite,
  formatRelativeTime,
  formatDuration,
  TestngSuiteProvider,
  FolderNode,
  SuiteItem
} = require("../../dist/testngTree");

describe("looksLikeTestngSuite", () => {
  test("accepts a suite with the TestNG DOCTYPE", () => {
    assert.ok(
      looksLikeTestngSuite(
        '<?xml version="1.0"?>\n<!DOCTYPE suite SYSTEM "https://testng.org/testng-1.0.dtd">\n<suite name="a"/>'
      )
    );
  });

  test("accepts a suite without a DOCTYPE", () => {
    assert.ok(looksLikeTestngSuite('<?xml version="1.0"?>\n<suite name="a"><test/></suite>'));
  });

  test("accepts a BOM, comments and an unrelated DOCTYPE before <suite>", () => {
    assert.ok(
      looksLikeTestngSuite(
        '﻿<?xml version="1.0"?>\n<!-- <project> -->\n<!DOCTYPE suite [ <!ENTITY x "y"> ]>\n<suite>'
      )
    );
  });

  test("rejects pom.xml and other XML", () => {
    assert.equal(looksLikeTestngSuite('<?xml version="1.0"?>\n<project><suite/></project>'), false);
    assert.equal(looksLikeTestngSuite("<suites/>"), false);
    assert.equal(looksLikeTestngSuite(""), false);
  });

  test("ignores a <suite> that only appears inside a comment", () => {
    assert.equal(looksLikeTestngSuite("<!-- <suite> -->\n<project/>"), false);
  });
});

describe("isTestngSuite", () => {
  let dir;
  before(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "tng-unit-"));
  });
  after(() => fs.rmSync(dir, { recursive: true, force: true }));

  test("reads the file from disk", async () => {
    const suite = path.join(dir, "testng.xml");
    const pom = path.join(dir, "pom.xml");
    fs.writeFileSync(suite, '<suite name="s"/>');
    fs.writeFileSync(pom, "<project/>");
    assert.equal(await isTestngSuite(suite), true);
    assert.equal(await isTestngSuite(pom), false);
  });

  test("returns false for a missing file", async () => {
    assert.equal(await isTestngSuite(path.join(dir, "missing.xml")), false);
  });
});

describe("formatRelativeTime", () => {
  const now = Date.UTC(2026, 11, 2, 12, 0, 0);
  test("formats recent times compactly", () => {
    assert.equal(formatRelativeTime(now - 10_000, now), "just now");
    assert.equal(formatRelativeTime(now - 5 * 60_000, now), "5m ago");
    assert.equal(formatRelativeTime(now - 3 * 3_600_000, now), "3h ago");
    assert.equal(formatRelativeTime(now - 2 * 86_400_000, now), "2d ago");
  });
  test("never reports negative times", () => {
    assert.equal(formatRelativeTime(now + 60_000, now), "just now");
  });
});

describe("formatDuration", () => {
  test("formats seconds and minutes", () => {
    assert.equal(formatDuration(4_400), "4s");
    assert.equal(formatDuration(59_000), "59s");
    assert.equal(formatDuration(125_000), "2m 5s");
  });
});

describe("TestngSuiteProvider", () => {
  let root;
  before(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "tng-tree-"));
    const suites = path.join(root, "src", "test", "resources", "my suites");
    fs.mkdirSync(suites, { recursive: true });
    fs.mkdirSync(path.join(root, "target"));
    fs.writeFileSync(path.join(suites, "b.xml"), '<suite name="b"/>');
    fs.writeFileSync(path.join(suites, "a.xml"), '<suite name="a"/>');
    fs.writeFileSync(path.join(root, "testng.xml"), '<suite name="root"/>');
    fs.writeFileSync(path.join(root, "pom.xml"), "<project/>");
    fs.writeFileSync(path.join(root, "target", "copied.xml"), '<suite name="copy"/>');
    reset(root);
  });
  after(() => fs.rmSync(root, { recursive: true, force: true }));

  test("builds a compacted, sorted tree and skips build output", async () => {
    const provider = new TestngSuiteProvider(new Map());
    const roots = await provider.getChildren();
    assert.equal(roots.length, 1);
    assert.equal(roots[0].collapsibleState, 2, "workspace root starts expanded");

    const children = await provider.getChildren(roots[0]);
    assert.deepEqual(
      children.map((c) => c.label),
      ["src/test/resources/my suites", "testng.xml"],
      "folders first, single-child chains compacted"
    );
    assert.ok(children[0] instanceof FolderNode);

    const suites = await provider.getChildren(children[0]);
    assert.deepEqual(suites.map((s) => s.label), ["a.xml", "b.xml"]);
    assert.equal((await provider.getAllSuites()).length, 3);
  });

  test("hides workspace folders without suites so the welcome view shows", async () => {
    const empty = fs.mkdtempSync(path.join(os.tmpdir(), "tng-empty-"));
    try {
      reset(empty);
      const provider = new TestngSuiteProvider(new Map());
      assert.deepEqual(await provider.getChildren(), []);
    } finally {
      reset(root);
      fs.rmSync(empty, { recursive: true, force: true });
    }
  });

  test("suite icon, context value and description follow status and result", async () => {
    const provider = new TestngSuiteProvider(new Map());
    const [suite] = (await provider.getAllSuites()).filter((s) => s.label === "a.xml");
    assert.ok(suite instanceof SuiteItem);

    provider.getTreeItem(suite);
    assert.equal(suite.iconPath.id, "circle-large");
    assert.equal(suite.contextValue, "testngSuite");
    assert.equal(suite.command.command, "vscode.open");

    provider.setStatus(suite.suitePath, "running");
    provider.getTreeItem(suite);
    assert.equal(suite.iconPath.id, "loading~spin");
    assert.equal(suite.contextValue, "testngSuite.running");
    assert.equal(suite.description, "running…");
    const folder = suite.parent;
    provider.getTreeItem(folder);
    assert.equal(folder.contextValue, "testngFolder.running");
    assert.match(folder.description, /1 running/);

    provider.setStatus(suite.suitePath, "idle");
    provider.setMeta(suite.suitePath, {
      lastRunAt: Date.now(),
      lastExitCode: 1,
      lastResult: "failed",
      lastDurationMs: 3000
    });
    provider.getTreeItem(suite);
    assert.equal(suite.iconPath.id, "error");
    assert.equal(suite.iconPath.color.id, "testing.iconFailed");
    assert.equal(suite.description, "failed (exit 1) · just now");

    provider.setMeta(suite.suitePath, { lastRunAt: Date.now(), lastResult: "stopped" });
    provider.getTreeItem(suite);
    assert.equal(suite.iconPath.id, "circle-slash");
  });

  test("understands metadata saved by 0.1.x (exit code only)", async () => {
    const provider = new TestngSuiteProvider(new Map());
    const [suite] = (await provider.getAllSuites()).filter((s) => s.label === "b.xml");
    provider.setMeta(suite.suitePath, { lastRunAt: Date.now(), lastExitCode: 0 });
    provider.getTreeItem(suite);
    assert.equal(suite.iconPath.id, "pass");
    assert.equal(provider.getSuiteResult(suite.suitePath), "passed");
  });

  test("finds the nearest pom.xml directory", async () => {
    const provider = new TestngSuiteProvider(new Map());
    const [suite] = (await provider.getAllSuites()).filter((s) => s.label === "a.xml");
    assert.equal(provider.findPomDir(suite.suitePath, suite.workspaceFolder), root);
  });

  test("looks up suites by path", async () => {
    const provider = new TestngSuiteProvider(new Map());
    assert.ok(await provider.getSuiteForPath(path.join(root, "testng.xml")));
    assert.equal(await provider.getSuiteForPath(path.join(root, "pom.xml")), undefined);
  });

  test("onDidScan reports discovered suites", async () => {
    const provider = new TestngSuiteProvider(new Map());
    let reported;
    provider.onDidScan((suites) => (reported = suites));
    await provider.getAllSuites();
    assert.equal(reported.length, 3);
    assert.ok(env.workspaceRoot);
  });
});
