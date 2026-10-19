import * as vscode from "vscode";
import * as path from "path";
import * as fs from "fs";
import * as net from "net";
import { createHash } from "crypto";
import { spawn, exec, spawnSync, execSync } from "child_process";
import {
  FolderNode,
  SuiteItem,
  SuiteMeta,
  TreeNode,
  TestngSuiteProvider
} from "./testngTree";

type RunningProcess = {
  pid: number;
  proc: ReturnType<typeof spawn>;
  debugPort?: number;
};

type RunMode = "run" | "debug";
type CommandTarget = SuiteItem | FolderNode;
type CategorySelection = { cancelled: boolean; value?: string };

export function activate(context: vscode.ExtensionContext) {
  const output = vscode.window.createOutputChannel("TestNG Runner");
  const metaByPath = loadMeta(context);
  const provider = new TestngSuiteProvider(output, metaByPath);
  const running = new Map<string, RunningProcess>();
  const suiteOutputs = new Map<string, vscode.OutputChannel>();
  const statusBar = vscode.window.createStatusBarItem(
    vscode.StatusBarAlignment.Left
  );

  const treeView = vscode.window.createTreeView("testngRunner.suites", {
    treeDataProvider: provider,
    showCollapseAll: false
  });

  context.subscriptions.push(output, treeView, statusBar);

  context.subscriptions.push(
    vscode.debug.onDidTerminateDebugSession((session) => {
      const match = /^Attach TestNG \((\d+)\)$/.exec(session.name);
      if (!match) return;
      const debugPort = Number(match[1]);
      for (const [suitePath, run] of running) {
        if (run.debugPort !== debugPort) continue;
        void stopProcess(run.pid, run.debugPort).then(() => {
          run.proc.kill();
          if (running.get(suitePath) === run) {
            running.delete(suitePath);
            provider.setStatus(suitePath, "idle");
          }
        });
      }
    })
  );

  updateTreeViewMessage();
  updateStatusBar();
  validateSettings(false);
  context.subscriptions.push(
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration("testngRunner")) {
        updateStatusBar();
        validateSettings(false);
      }
    })
  );
  context.subscriptions.push(
    vscode.workspace.onDidChangeWorkspaceFolders(() => {
      updateTreeViewMessage();
      provider.refresh();
    })
  );

  context.subscriptions.push(
    vscode.commands.registerCommand("testngRunner.refreshSuites", () =>
      provider.refresh()
    )
  );

  context.subscriptions.push(
    vscode.commands.registerCommand("testngRunner.debugScan", async () => {
      output.show(true);
      output.appendLine("Debug Scan: searching for TestNG suites...");
      const suites = await provider.getAllSuites();
      if (suites.length === 0) {
        output.appendLine("No TestNG suites found.");
        return;
      }
      output.appendLine(`Found ${suites.length} suite(s):`);
      for (const s of suites) {
        output.appendLine(`- ${s.suitePath}`);
      }
    })
  );

  context.subscriptions.push(
    vscode.commands.registerCommand(
      "testngRunner.selectTestCategory",
      async () => {
        const picked = await pickTestCategory(provider);
        if (!picked) return;
        const config = vscode.workspace.getConfiguration("testngRunner");
        await config.update(
          "testngRunner.testCategory",
          picked,
          vscode.ConfigurationTarget.Workspace
        );
        vscode.window.showInformationMessage(
          `Test Category set to: ${picked}`
        );
      }
    )
  );

  context.subscriptions.push(
    vscode.commands.registerCommand("testngRunner.openSettings", async () => {
      await vscode.commands.executeCommand(
        "workbench.action.openSettings",
        "testngRunner"
      );
    })
  );

  context.subscriptions.push(
    vscode.commands.registerCommand(
      "testngRunner.runSuite",
      async (item?: CommandTarget | vscode.Uri) => {
        const target = await resolveCommandTarget(item);
        if (!target) return;
        await runTarget(target, "run");
      }
    )
  );

  context.subscriptions.push(
    vscode.commands.registerCommand(
      "testngRunner.debugSuite",
      async (item?: CommandTarget | vscode.Uri) => {
        const target = await resolveCommandTarget(item);
        if (!target) return;
        await runTarget(target, "debug");
      }
    )
  );

  context.subscriptions.push(
    vscode.commands.registerCommand("testngRunner.runAllSuites", async () => {
      const suites = await provider.getAllSuites();
      if (suites.length === 0) {
        vscode.window.showInformationMessage("No TestNG suites found.");
        return;
      }
      await runSuitesBatch(suites, "run", "all discovered suites");
    })
  );

  context.subscriptions.push(
    vscode.commands.registerCommand(
      "testngRunner.stopSuite",
      async (item?: CommandTarget) => {
        const target = item ?? (await pickSuite(provider));
        if (!target) return;
        await stopTarget(target);
      }
    )
  );

  context.subscriptions.push(
    vscode.commands.registerCommand(
      "testngRunner.openSuiteLog",
      async (item?: CommandTarget) => {
        const target = item ?? (await pickSuite(provider));
        if (!target) return;
        await openLogForTarget(target);
      }
    )
  );

  async function runTarget(target: CommandTarget, mode: RunMode): Promise<void> {
    if (target instanceof SuiteItem) {
      await runSuiteInternal(target, mode);
      return;
    }

    const suites = await provider.getSuitesInFolder(target);
    if (suites.length === 0) {
      vscode.window.showInformationMessage("No TestNG suites found in this folder.");
      return;
    }

    await runSuitesBatch(
      suites,
      mode,
      `${target.label as string} (${suites.length} suite${suites.length === 1 ? "" : "s"})`
    );
  }

  async function resolveCommandTarget(
    item?: CommandTarget | vscode.Uri
  ): Promise<CommandTarget | undefined> {
    if (item && ("suitePath" in item || "fullPath" in item)) {
      return item as CommandTarget;
    }
    if (item && "fsPath" in item) {
      const suite = await provider.getSuiteForPath(item.fsPath);
      if (!suite) {
        vscode.window.showWarningMessage(
          "This XML file is not a recognized TestNG suite."
        );
        return undefined;
      }
      return suite;
    }
    return pickSuite(provider);
  }

  async function runSuitesBatch(
    suites: SuiteItem[],
    mode: RunMode,
    scopeLabel: string
  ): Promise<void> {
    const category = await resolveBatchTestCategory(provider);
    if (category.cancelled) return;
    let started = 0;

    for (const suite of suites) {
      if (running.has(suite.suitePath)) {
        continue;
      }
      const exitCode = await runSuiteInternal(suite, mode, true, category);
      if (exitCode !== undefined) {
        started += 1;
      }
    }

    if (started === 0) {
      vscode.window.showInformationMessage(
        `No suites started for ${scopeLabel}.`
      );
      return;
    }

    output.appendLine(
      `${mode === "debug" ? "Debugged" : "Ran"} ${started} suite${started === 1 ? "" : "s"} from ${scopeLabel}.`
    );
  }

  async function stopTarget(target: CommandTarget): Promise<void> {
    const suites =
      target instanceof SuiteItem
        ? [target]
        : await provider.getSuitesInFolder(target);

    const activeRuns = suites.filter((suite) => running.has(suite.suitePath));
    if (activeRuns.length === 0) {
      vscode.window.showInformationMessage(
        target instanceof SuiteItem
          ? "Suite is not running."
          : "No running suites found in this folder."
      );
      return;
    }

    for (const suite of activeRuns) {
      const run = running.get(suite.suitePath);
      if (!run) continue;
      await stopProcess(run.pid, run.debugPort);
      run.proc.kill();
      running.delete(suite.suitePath);
      provider.setStatus(suite.suitePath, "idle");
    }

    output.appendLine(
      target instanceof SuiteItem
        ? "Stopped suite."
        : `Stopped ${activeRuns.length} running suite${activeRuns.length === 1 ? "" : "s"} in ${target.label as string}.`
    );
  }

  async function openLogForTarget(target: CommandTarget): Promise<void> {
    const suite =
      target instanceof SuiteItem
        ? target
        : await pickSuiteFromFolder(target, provider);

    if (!suite) return;

    const logPath = getLogFilePath(context, suite.suitePath);
    if (!logPath || !fs.existsSync(logPath)) {
      vscode.window.showInformationMessage("No log file found yet.");
      return;
    }
    const doc = await vscode.workspace.openTextDocument(logPath);
    await vscode.window.showTextDocument(doc, { preview: false });
  }

  async function runSuiteInternal(
    suite: SuiteItem,
    mode: RunMode,
    quiet: boolean = false,
    categoryOverride?: CategorySelection
  ): Promise<number | undefined> {
    if (running.has(suite.suitePath)) {
      if (!quiet) {
        vscode.window.showWarningMessage("Suite is already running.");
      }
      return;
    }

    if (!validateSettings(true)) {
      return;
    }

    const config = vscode.workspace.getConfiguration("testngRunner");
    const mavenHome = (config.get<string>("mavenHome") || "").trim();
    const javaHome = (config.get<string>("javaHome") || "").trim();
    const testCategoryMode =
      (config.get<string>("testCategoryMode") || "prompt").trim();
    const headless =
      (config.get<string>("headless") || "default").trim();
    const extraArgs =
      config.get<string[]>("mavenArgs") || [];
    const debugPort = config.get<number>("debugPort") || 5005;

    if (mode === "debug") {
      const busy = await isPortInUse(debugPort);
      if (busy) {
        vscode.window.showErrorMessage(
          `Debug port ${debugPort} is already in use. Change 'testngRunner.debugPort' and retry.`
        );
        return;
      }
    }

    const categorySelection = categoryOverride !== undefined
      ? categoryOverride
      : await resolveTestCategory(testCategoryMode, provider);
    if (categorySelection.cancelled) return;

    const mvnCmd = getMavenCommand(mavenHome);
    const workDir = provider.findPomDir(
      suite.suitePath,
      suite.workspaceFolder
    );
    const suiteRel = path.relative(workDir, suite.suitePath);
    const suiteRelPosix = suiteRel.split(path.sep).join("/");

    output.show(true);
    output.appendLine(`${mode === "debug" ? "Debugging" : "Running"}: ${suiteRel}`);
    output.appendLine(`Working dir: ${workDir}`);

    const suiteOutput = getSuiteOutput(suite.suitePath);
    suiteOutput.show(true);
    suiteOutput.appendLine(
      `${mode === "debug" ? "Debugging" : "Running"}: ${suiteRel}`
    );
    suiteOutput.appendLine(`Working dir: ${workDir}`);
    appendLog(
      context,
      suite.suitePath,
      `\n${mode === "debug" ? "Debugging" : "Running"}: ${suiteRel}\nWorking dir: ${workDir}\n`
    );

    const env = { ...process.env };
    if (javaHome) {
      env.JAVA_HOME = javaHome;
    }
    if (mavenHome) {
      const bin = path.join(mavenHome, "bin");
      env.PATH = `${bin}${path.delimiter}${env.PATH || ""}`;
      env.MAVEN_HOME = mavenHome;
    }

    const args = ["test", `-Dsurefire.suiteXmlFiles="${suiteRelPosix}"`];

    if (mode === "debug") {
      args.push(
        `-Dmaven.surefire.debug=-agentlib:jdwp=transport=dt_socket,server=y,suspend=y,address=${debugPort}`
      );
      output.appendLine(
        `Starting Surefire in debug mode on port ${debugPort} (suspend=y).`
      );
      suiteOutput.appendLine(
        `Starting Surefire in debug mode on port ${debugPort} (suspend=y).`
      );
    }

    const category = categorySelection.value;
    if (category) {
      args.push(`-DtestCategory=${category}`);
    }

    if (headless === "true" || headless === "false") {
      args.push(`-Dheadless=${headless}`);
    }

    if (extraArgs.length > 0) {
      for (const arg of extraArgs) {
        if (typeof arg === "string" && arg.trim().length > 0) {
          args.push(arg.trim());
        }
      }
    }

    const child = spawn(mvnCmd, args, {
      cwd: workDir,
      env,
      shell: true,
      detached: process.platform !== "win32"
    });

    if (!child.pid) {
      vscode.window.showErrorMessage("Failed to start Maven process.");
      return;
    }

    running.set(suite.suitePath, {
      pid: child.pid,
      proc: child,
      debugPort: mode === "debug" ? debugPort : undefined
    });
    provider.setStatus(suite.suitePath, "running");

    const append = (text: string) => {
      output.append(text);
      suiteOutput.append(text);
      appendLog(context, suite.suitePath, text);
    };

    let debugAttachStarted = false;
    let debugAttachTimer: NodeJS.Timeout | undefined;
    const startAttach = async () => {
      if (mode !== "debug" || debugAttachStarted) return;
      debugAttachStarted = true;

      const started = await startJavaAttachDebugSessionWhenReady(
        debugPort,
        child
      );
      if (!started) {
        output.appendLine(
          `Could not start VS Code Java debugger attach session on port ${debugPort}.`
        );
        suiteOutput.appendLine(
          `Could not start VS Code Java debugger attach session on port ${debugPort}.`
        );
        vscode.window.showWarningMessage(
          "Debug run started, but VS Code debugger did not attach automatically."
        );
      }
    };

    child.stdout.on("data", (data) => {
      const text = data.toString();
      append(text);
      if (
        mode === "debug" &&
        /Listening for transport dt_socket at address:/i.test(text)
      ) {
        void startAttach();
      }
    });
    child.stderr.on("data", (data) => {
      const text = data.toString();
      append(text);
      if (
        mode === "debug" &&
        /Listening for transport dt_socket at address:/i.test(text)
      ) {
        void startAttach();
      }
    });

    if (mode === "debug") {
      debugAttachTimer = setTimeout(() => {
        void startAttach();
      }, 2000);
    }

    const exitCode: number | undefined = await new Promise((resolve) => {
      child.on("exit", (code) => resolve(code ?? undefined));
    });
    if (debugAttachTimer) {
      clearTimeout(debugAttachTimer);
    }

    running.delete(suite.suitePath);
    provider.setStatus(suite.suitePath, "idle");
    output.appendLine(`\nExited with code ${exitCode ?? "unknown"}\n`);
    suiteOutput.appendLine(`\nExited with code ${exitCode ?? "unknown"}\n`);

    const meta: SuiteMeta = {
      lastRunAt: Date.now(),
      lastExitCode: exitCode
    };
    saveMeta(context, suite.suitePath, meta);
    provider.setMeta(suite.suitePath, meta);

    return exitCode;
  }

  function getSuiteOutput(suitePath: string): vscode.OutputChannel {
    const existing = suiteOutputs.get(suitePath);
    if (existing) return existing;
    const name = `TestNG Runner - ${path.basename(suitePath)}`;
    const channel = vscode.window.createOutputChannel(name);
    context.subscriptions.push(channel);
    suiteOutputs.set(suitePath, channel);
    return channel;
  }

  function validateSettings(quiet: boolean): boolean {
    const config = vscode.workspace.getConfiguration("testngRunner");
    const mavenHome = (config.get<string>("mavenHome") || "").trim();
    const javaHome = (config.get<string>("javaHome") || "").trim();

    const problems: string[] = [];
    const mavenCmd = getMavenCommand(mavenHome);
    const javaCmd = getJavaCommand(javaHome);
    if (!canExecute(mavenCmd, ["-v"], buildEnv(mavenHome, javaHome))) {
      problems.push("Maven could not be executed. Check PATH or Maven Home.");
    }
    if (!canExecute(javaCmd, ["-version"], buildEnv(mavenHome, javaHome))) {
      problems.push("Java could not be executed. Check PATH or Java Home.");
    }

    if (problems.length > 0 && !quiet) {
      vscode.window
        .showWarningMessage(
          problems.join(" "),
          "Open Settings"
        )
        .then((choice) => {
          if (choice) {
            vscode.commands.executeCommand(
              "workbench.action.openSettings",
              "testngRunner"
            );
          }
        });
      return false;
    }
    return true;
  }

  function updateStatusBar(): void {
    const config = vscode.workspace.getConfiguration("testngRunner");
    const mavenHome = (config.get<string>("mavenHome") || "").trim();
    const javaHome = (config.get<string>("javaHome") || "").trim();
    const mavenCmd = getMavenCommand(mavenHome);
    const javaCmd = getJavaCommand(javaHome);
    const env = buildEnv(mavenHome, javaHome);

    const mavenOk = canExecute(mavenCmd, ["-v"], env);
    const javaOk = canExecute(javaCmd, ["-version"], env);

    statusBar.text = `TestNG Runner: Maven ${
      mavenOk ? "OK" : "Missing"
    } | Java ${javaOk ? "OK" : "Missing"}`;
    const resolvedMaven =
      mavenHome || resolveOnPath("mvn") || "not found";
    const resolvedJava =
      javaHome || resolveOnPath("java") || "not found";
    statusBar.tooltip = `Maven: ${resolvedMaven}\nJava: ${resolvedJava}`;
    statusBar.command = "testngRunner.openSettings";
    statusBar.show();
  }

  function updateTreeViewMessage(): void {
    const hasWorkspace = (vscode.workspace.workspaceFolders?.length ?? 0) > 0;
    treeView.message = hasWorkspace
      ? undefined
      : "Nothing to run yet. Open a TestNG Maven project, then come back and let's make some tests nervous.";
  }
}

export function deactivate() {}

async function pickSuite(
  provider: TestngSuiteProvider
): Promise<SuiteItem | undefined> {
  const suites = await provider.getAllSuites();
  if (suites.length === 0) {
    vscode.window.showInformationMessage("No TestNG suites found.");
    return;
  }
  const picked = await vscode.window.showQuickPick(
    suites.map((s) => ({
      label: s.label as string,
      description: s.workspaceFolder.name,
      item: s
    })),
    { placeHolder: "Select a TestNG suite" }
  );
  return picked?.item;
}

async function pickSuiteFromFolder(
  folder: FolderNode,
  provider: TestngSuiteProvider
): Promise<SuiteItem | undefined> {
  const suites = await provider.getSuitesInFolder(folder);
  if (suites.length === 0) {
    vscode.window.showInformationMessage("No TestNG suites found in this folder.");
    return;
  }

  const picked = await vscode.window.showQuickPick(
    suites.map((suite) => ({
      label: suite.label as string,
      description: vscode.workspace.asRelativePath(suite.suitePath),
      item: suite
    })),
    { placeHolder: `Select a suite log from ${folder.label as string}` }
  );
  return picked?.item;
}

async function resolveTestCategory(
  mode: string,
  provider: TestngSuiteProvider
): Promise<CategorySelection> {
  const normalized = mode.toLowerCase();
  if (normalized === "all") return { cancelled: false };
  if (normalized === "value") {
    const config = vscode.workspace.getConfiguration("testngRunner");
    const value = (config.get<string>("testCategory") || "").trim();
    return { cancelled: false, value: value || undefined };
  }
  return pickTestCategory(provider);
}

async function resolveBatchTestCategory(
  provider: TestngSuiteProvider
): Promise<CategorySelection> {
  const config = vscode.workspace.getConfiguration("testngRunner");
  const mode = (config.get<string>("testCategoryMode") || "prompt").trim();
  return resolveTestCategory(mode, provider);
}

async function pickTestCategory(
  provider: TestngSuiteProvider
): Promise<CategorySelection> {
  const categories = await detectTestCategories();
  const items: vscode.QuickPickItem[] = [];
  for (const c of categories) {
    items.push({ label: c });
  }
  if (items.length === 0) {
    vscode.window.showWarningMessage(
      "No Test Categories detected. Set one in settings or add @Test(groups=...)."
    );
    return { cancelled: true };
  }
  const picked = await vscode.window.showQuickPick(items, {
    placeHolder: "Select a Test Category"
  });
  return picked
    ? { cancelled: false, value: picked.label }
    : { cancelled: true };
}

async function detectTestCategories(): Promise<string[]> {
  const files = await vscode.workspace.findFiles(
    "**/*.java",
    "{**/node_modules/**,**/target/**,**/build/**,**/bin/**}"
  );
  const categories = new Set<string>();
  const groupsArrayRe = /groups\s*=\s*\{([^}]*)\}/gi;
  const groupsSingleRe = /groups\s*=\s*"([^"]+)"/gi;

  for (const file of files) {
    let content = "";
    try {
      const data = await vscode.workspace.fs.readFile(file);
      content = Buffer.from(data).toString("utf8");
    } catch {
      continue;
    }

    let match: RegExpExecArray | null;
    while ((match = groupsArrayRe.exec(content)) !== null) {
      const raw = match[1];
      const parts = raw
        .split(",")
        .map((s) => s.trim().replace(/^"(.*)"$/, "$1"))
        .filter(Boolean);
      for (const p of parts) categories.add(p);
    }
    while ((match = groupsSingleRe.exec(content)) !== null) {
      const value = match[1].trim();
      if (value) categories.add(value);
    }
  }

  return Array.from(categories).sort((a, b) =>
    a.localeCompare(b)
  );
}

function getMavenCommand(mavenHome: string): string {
  if (!mavenHome) return "mvn";
  return path.join(mavenHome, "bin", "mvn");
}

function getJavaCommand(javaHome: string): string {
  if (!javaHome) return "java";
  return path.join(javaHome, "bin", "java");
}

function buildEnv(mavenHome: string, javaHome: string): NodeJS.ProcessEnv {
  const env = { ...process.env };
  if (javaHome) {
    env.JAVA_HOME = javaHome;
  }
  if (mavenHome) {
    const bin = path.join(mavenHome, "bin");
    env.PATH = `${bin}${path.delimiter}${env.PATH || ""}`;
    env.MAVEN_HOME = mavenHome;
  }
  return env;
}

function canExecute(
  cmd: string,
  args: string[],
  env: NodeJS.ProcessEnv
): boolean {
  try {
    const result = spawnSync(cmd, args, {
      env,
      shell: true,
      stdio: "ignore"
    });
    return result.status === 0;
  } catch {
    return false;
  }
}

function resolveOnPath(cmd: string): string | undefined {
  try {
    if (process.platform === "win32") {
      const out = execSync(`where ${cmd}`, { stdio: ["ignore", "pipe", "ignore"] })
        .toString()
        .trim()
        .split(/\r?\n/)[0];
      return out || undefined;
    }
    const out = execSync(`which ${cmd}`, { stdio: ["ignore", "pipe", "ignore"] })
      .toString()
      .trim();
    return out || undefined;
  } catch {
    return undefined;
  }
}

function loadMeta(
  context: vscode.ExtensionContext
): Map<string, SuiteMeta> {
  const stored =
    (context.workspaceState.get<Record<string, SuiteMeta>>(
      "suiteMeta"
    ) as Record<string, SuiteMeta>) || {};
  return new Map(Object.entries(stored));
}

function saveMeta(
  context: vscode.ExtensionContext,
  suitePath: string,
  meta: SuiteMeta
): void {
  const stored =
    (context.workspaceState.get<Record<string, SuiteMeta>>(
      "suiteMeta"
    ) as Record<string, SuiteMeta>) || {};
  stored[suitePath] = meta;
  context.workspaceState.update("suiteMeta", stored);
}

function getLogFilePath(
  context: vscode.ExtensionContext,
  suitePath: string
): string | undefined {
  const storageUri = context.storageUri ?? context.globalStorageUri;
  if (!storageUri) return;
  const logsDir = path.join(storageUri.fsPath, "logs");
  if (!fs.existsSync(logsDir)) {
    fs.mkdirSync(logsDir, { recursive: true });
  }
  const base = path.basename(suitePath, path.extname(suitePath));
  const hash = createHash("sha1").update(suitePath).digest("hex").slice(0, 8);
  return path.join(logsDir, `${base}-${hash}.log`);
}

function appendLog(
  context: vscode.ExtensionContext,
  suitePath: string,
  text: string
): void {
  const logPath = getLogFilePath(context, suitePath);
  if (!logPath) return;
  fs.appendFileSync(logPath, text, "utf8");
}

async function startJavaAttachDebugSession(port: number): Promise<boolean> {
  const config: vscode.DebugConfiguration = {
    type: "java",
    name: `Attach TestNG (${port})`,
    request: "attach",
    hostName: "localhost",
    port
  };

  try {
    return await vscode.debug.startDebugging(undefined, config);
  } catch {
    return false;
  }
}

async function startJavaAttachDebugSessionWhenReady(
  port: number,
  proc: ReturnType<typeof spawn>
): Promise<boolean> {
  const deadline = Date.now() + 20000;
  while (Date.now() < deadline) {
    if (proc.killed || proc.exitCode !== null) {
      return false;
    }
    const ready = await canConnectToPort(port);
    if (ready) {
      return startJavaAttachDebugSession(port);
    }
    await sleep(300);
  }
  return false;
}

async function canConnectToPort(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = new net.Socket();
    socket.setTimeout(500);
    socket.once("connect", () => {
      socket.destroy();
      resolve(true);
    });
    socket.once("timeout", () => {
      socket.destroy();
      resolve(false);
    });
    socket.once("error", () => {
      socket.destroy();
      resolve(false);
    });
    socket.connect(port, "127.0.0.1");
  });
}

async function isPortInUse(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.once("error", (err: NodeJS.ErrnoException) => {
      resolve(err.code === "EADDRINUSE");
    });
    server.once("listening", () => {
      server.close(() => resolve(false));
    });
    server.listen(port, "127.0.0.1");
  });
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isValidMavenHome(mavenHome: string): boolean {
  if (!fs.existsSync(mavenHome)) return false;
  const mvn = process.platform === "win32" ? "mvn.cmd" : "mvn";
  return fs.existsSync(path.join(mavenHome, "bin", mvn));
}

function isValidJavaHome(javaHome: string): boolean {
  if (!fs.existsSync(javaHome)) return false;
  const java = process.platform === "win32" ? "java.exe" : "java";
  return fs.existsSync(path.join(javaHome, "bin", java));
}

function stopProcess(pid: number, debugPort?: number): Promise<void> {
  return new Promise((resolve) => {
    if (process.platform === "win32") {
      exec(`taskkill /PID ${pid} /T /F`, async () => {
        // Surefire can fork javaw.exe in a way that lets it survive taskkill
        // against Maven's process tree. On a debug stop, also terminate the
        // process still listening on this run's JDWP port.
        if (debugPort !== undefined) {
          await stopProcessListeningOnPort(debugPort);
        }
        resolve();
      });
    } else {
      try {
        process.kill(-pid, "SIGTERM");
      } catch {
        try {
          process.kill(pid, "SIGTERM");
        } catch {
          // ignore
        }
      }
      resolve();
    }
  });
}

function stopProcessListeningOnPort(port: number): Promise<void> {
  return new Promise((resolve) => {
    exec("netstat -ano -p tcp", (error, stdout) => {
      if (error) {
        resolve();
        return;
      }

      const pids = new Set<number>();
      for (const line of stdout.split(/\r?\n/)) {
        const columns = line.trim().split(/\s+/);
        if (
          columns.length < 5 ||
          columns[0].toUpperCase() !== "TCP" ||
          !columns[1].endsWith(`:${port}`) ||
          columns[3].toUpperCase() !== "LISTENING"
        ) {
          continue;
        }
        const pid = Number(columns[4]);
        if (Number.isInteger(pid) && pid > 0 && pid !== process.pid) {
          pids.add(pid);
        }
      }

      if (pids.size === 0) {
        resolve();
        return;
      }

      let remaining = pids.size;
      for (const listenerPid of pids) {
        exec(`taskkill /PID ${listenerPid} /T /F`, () => {
          remaining -= 1;
          if (remaining === 0) resolve();
        });
      }
    });
  });
}
