"use strict";
var __createBinding = (this && this.__createBinding) || (Object.create ? (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    var desc = Object.getOwnPropertyDescriptor(m, k);
    if (!desc || ("get" in desc ? !m.__esModule : desc.writable || desc.configurable)) {
      desc = { enumerable: true, get: function() { return m[k]; } };
    }
    Object.defineProperty(o, k2, desc);
}) : (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    o[k2] = m[k];
}));
var __setModuleDefault = (this && this.__setModuleDefault) || (Object.create ? (function(o, v) {
    Object.defineProperty(o, "default", { enumerable: true, value: v });
}) : function(o, v) {
    o["default"] = v;
});
var __importStar = (this && this.__importStar) || (function () {
    var ownKeys = function(o) {
        ownKeys = Object.getOwnPropertyNames || function (o) {
            var ar = [];
            for (var k in o) if (Object.prototype.hasOwnProperty.call(o, k)) ar[ar.length] = k;
            return ar;
        };
        return ownKeys(o);
    };
    return function (mod) {
        if (mod && mod.__esModule) return mod;
        var result = {};
        if (mod != null) for (var k = ownKeys(mod), i = 0; i < k.length; i++) if (k[i] !== "default") __createBinding(result, mod, k[i]);
        __setModuleDefault(result, mod);
        return result;
    };
})();
Object.defineProperty(exports, "__esModule", { value: true });
exports.activate = activate;
exports.deactivate = deactivate;
exports.shellQuote = shellQuote;
exports.buildEnv = buildEnv;
const vscode = __importStar(require("vscode"));
const path = __importStar(require("path"));
const fs = __importStar(require("fs"));
const net = __importStar(require("net"));
const crypto_1 = require("crypto");
const child_process_1 = require("child_process");
const testngTree_1 = require("./testngTree");
const VIEW_ID = "testngRunner.suites";
const JAVA_DEBUGGER_ID = "vscjava.vscode-java-debug";
const DEBUG_SESSION_PREFIX = "Attach TestNG";
const TOOL_CHECK_TIMEOUT_MS = 20000;
function activate(context) {
    const output = vscode.window.createOutputChannel("TestNG Runner");
    const provider = new testngTree_1.TestngSuiteProvider(loadMeta(context));
    const running = new Map();
    const batches = new Set();
    const suiteOutputs = new Map();
    const statusBar = vscode.window.createStatusBarItem("testngRunner.status", vscode.StatusBarAlignment.Left);
    statusBar.name = "TestNG Runner";
    const treeView = vscode.window.createTreeView(VIEW_ID, {
        treeDataProvider: provider,
        showCollapseAll: true
    });
    let toolchain;
    let toolchainCheck;
    context.subscriptions.push(output, treeView, statusBar, provider);
    // Make sure Maven/Surefire processes don't outlive the VS Code window.
    context.subscriptions.push({
        dispose: () => {
            for (const run of running.values()) {
                run.stopped = true;
                void stopProcess(run.pid, run.debugPort);
            }
            running.clear();
        }
    });
    // Keep context keys in sync with discovered suites so editor/explorer menus
    // only offer TestNG actions on actual suite files.
    context.subscriptions.push(provider.onDidScan((suites) => {
        void vscode.commands.executeCommand("setContext", "testngRunner.suiteUris", suites.map((s) => s.resourceUri.toString()));
        void vscode.commands.executeCommand("setContext", "testngRunner.hasSuites", suites.length > 0);
        void vscode.commands.executeCommand("setContext", "testngRunner.scanned", true);
    }));
    // Rescan automatically when XML files change instead of requiring a manual refresh.
    const watcher = vscode.workspace.createFileSystemWatcher("**/*.xml");
    let rescanTimer;
    const scheduleRescan = (uri) => {
        if (/[\\/](node_modules|target|build|out|bin|\.git|test-output)[\\/]/.test(uri.fsPath))
            return;
        if (rescanTimer)
            clearTimeout(rescanTimer);
        rescanTimer = setTimeout(() => {
            provider.refresh();
            void provider.getAllSuites();
        }, 750);
    };
    watcher.onDidCreate(scheduleRescan);
    watcher.onDidDelete(scheduleRescan);
    watcher.onDidChange(scheduleRescan);
    context.subscriptions.push(watcher, {
        dispose: () => rescanTimer && clearTimeout(rescanTimer)
    });
    // Relative "5m ago" descriptions go stale; refresh them while the view is visible.
    const relativeTimeTimer = setInterval(() => {
        if (treeView.visible)
            provider.rerender();
    }, 60000);
    context.subscriptions.push({ dispose: () => clearInterval(relativeTimeTimer) });
    context.subscriptions.push(vscode.debug.onDidTerminateDebugSession((session) => {
        const match = new RegExp(`^${DEBUG_SESSION_PREFIX} \\((\\d+)\\)$`).exec(session.name);
        if (!match)
            return;
        const debugPort = Number(match[1]);
        for (const [suitePath, run] of running) {
            if (run.debugPort !== debugPort)
                continue;
            void stopRun(suitePath, run);
        }
    }));
    context.subscriptions.push(vscode.workspace.onDidChangeConfiguration((e) => {
        if (e.affectsConfiguration("testngRunner.mavenHome") ||
            e.affectsConfiguration("testngRunner.javaHome")) {
            toolchain = undefined;
            toolchainCheck = undefined;
            void refreshToolchain();
        }
    }), vscode.workspace.onDidChangeWorkspaceFolders(() => {
        provider.refresh();
        void provider.getAllSuites();
    }));
    updateStatusBar();
    void refreshToolchain();
    // Scan eagerly so editor/explorer menus work even before the view is opened.
    void provider.getAllSuites();
    const register = (id, fn) => context.subscriptions.push(vscode.commands.registerCommand(id, fn));
    register("testngRunner.refreshSuites", () => {
        provider.refresh();
        void provider.getAllSuites();
    });
    register("testngRunner.debugScan", async () => {
        output.show(true);
        output.appendLine("Searching for TestNG suites...");
        provider.refresh();
        const suites = await provider.getAllSuites();
        if (suites.length === 0) {
            output.appendLine("No TestNG suites found.");
            return;
        }
        output.appendLine(`Found ${suites.length} suite(s):`);
        for (const s of suites) {
            output.appendLine(`- ${s.suitePath}`);
        }
    });
    register("testngRunner.selectTestCategory", async () => {
        const picked = await pickTestCategory({ allowCustom: true, includeAll: true });
        if (picked.cancelled)
            return;
        const config = vscode.workspace.getConfiguration("testngRunner");
        const target = vscode.workspace.workspaceFolders?.length
            ? vscode.ConfigurationTarget.Workspace
            : vscode.ConfigurationTarget.Global;
        if (picked.value) {
            await config.update("testCategory", picked.value, target);
            await config.update("testCategoryMode", "value", target);
            vscode.window.showInformationMessage(`TestNG Runner will now run only the "${picked.value}" test category.`);
        }
        else {
            await config.update("testCategoryMode", "all", target);
            vscode.window.showInformationMessage("TestNG Runner will now run all tests.");
        }
    });
    register("testngRunner.openSettings", () => vscode.commands.executeCommand("workbench.action.openSettings", "@ext:KumarPriyank.testng-runner-vscode"));
    register("testngRunner.runSuite", async (item) => {
        const target = await resolveCommandTarget(item);
        if (target)
            await runTarget(target, "run");
    });
    register("testngRunner.debugSuite", async (item) => {
        const target = await resolveCommandTarget(item);
        if (target)
            await runTarget(target, "debug");
    });
    register("testngRunner.runAllSuites", async () => {
        const suites = await provider.getAllSuites();
        if (suites.length === 0) {
            vscode.window.showInformationMessage("No TestNG suites found in this workspace.");
            return;
        }
        await runSuitesBatch(suites, "run", "all suites");
    });
    register("testngRunner.stopSuite", async (item) => {
        const target = item instanceof vscode.Uri
            ? await provider.getSuiteForPath(item.fsPath)
            : item ?? (await pickRunningSuite());
        if (target)
            await stopTarget(target);
    });
    register("testngRunner.stopAllSuites", async () => {
        for (const batch of batches)
            batch.cancelled = true;
        const runs = Array.from(running.entries());
        if (runs.length === 0) {
            vscode.window.showInformationMessage("No TestNG suites are running.");
            return;
        }
        await Promise.all(runs.map(([suitePath, run]) => stopRun(suitePath, run)));
        output.appendLine(`Stopped ${runs.length} running suite${runs.length === 1 ? "" : "s"}.`);
    });
    register("testngRunner.openSuiteLog", async (item) => {
        const target = item instanceof vscode.Uri
            ? await provider.getSuiteForPath(item.fsPath)
            : item ?? (await pickSuite(provider, "Select a suite to open its log"));
        if (target)
            await openLogForTarget(target);
    });
    register("testngRunner.showOutput", () => output.show(true));
    async function runTarget(target, mode) {
        if (target instanceof testngTree_1.SuiteItem) {
            const exitCode = await runSuiteInternal(target, mode);
            if (exitCode !== null)
                reportSingleResult(target);
            return;
        }
        const suites = await provider.getSuitesInFolder(target);
        if (suites.length === 0) {
            vscode.window.showInformationMessage("No TestNG suites found in this folder.");
            return;
        }
        await runSuitesBatch(suites, mode, String(target.label));
    }
    async function resolveCommandTarget(item) {
        if (item instanceof testngTree_1.SuiteItem || item instanceof testngTree_1.FolderNode) {
            return item;
        }
        if (item instanceof vscode.Uri) {
            const suite = await provider.getSuiteForPath(item.fsPath);
            if (!suite) {
                vscode.window.showWarningMessage(`${path.basename(item.fsPath)} is not a TestNG suite (its root element must be <suite>).`);
            }
            return suite;
        }
        // Invoked from the Command Palette: prefer the active editor's suite.
        const active = vscode.window.activeTextEditor?.document.uri;
        if (active?.scheme === "file") {
            const suite = await provider.getSuiteForPath(active.fsPath);
            if (suite)
                return suite;
        }
        return pickSuite(provider, "Select a TestNG suite");
    }
    async function runSuitesBatch(suites, mode, scopeLabel) {
        const category = await resolveTestCategory();
        if (category.cancelled)
            return;
        if (mode === "debug" && !(await ensureJavaDebugger()))
            return;
        const batch = {
            cancelled: false,
            suitePaths: new Set(suites.map((s) => s.suitePath))
        };
        batches.add(batch);
        const results = { passed: 0, failed: 0, stopped: 0 };
        let started = 0;
        try {
            for (const suite of suites) {
                if (batch.cancelled)
                    break;
                if (running.has(suite.suitePath))
                    continue;
                const exitCode = await runSuiteInternal(suite, mode, {
                    quiet: true,
                    category,
                    skipDebuggerCheck: true
                });
                if (exitCode === null) {
                    // Could not start (e.g. Maven missing); don't keep failing for every suite.
                    if (started === 0)
                        break;
                    continue;
                }
                started += 1;
                const result = provider.getSuiteResult(suite.suitePath);
                if (result)
                    results[result] += 1;
            }
        }
        finally {
            batches.delete(batch);
        }
        if (started === 0)
            return;
        const summary = [
            results.passed ? `${results.passed} passed` : "",
            results.failed ? `${results.failed} failed` : "",
            results.stopped ? `${results.stopped} stopped` : ""
        ]
            .filter(Boolean)
            .join(", ");
        const notStarted = suites.length - started;
        const message = `TestNG ${scopeLabel}: ${summary || `${started} finished`}${notStarted > 0 && batch.cancelled ? ` (${notStarted} not run)` : ""}.`;
        output.appendLine(message);
        if (results.failed > 0) {
            void vscode.window
                .showErrorMessage(message, "Show Output")
                .then((choice) => choice && output.show(true));
        }
        else {
            void vscode.window.showInformationMessage(message);
        }
    }
    function reportSingleResult(suite) {
        // Read from the provider: the tree may have been rescanned while the suite ran.
        const meta = provider.getSuiteMeta(suite.suitePath);
        const name = String(suite.label);
        const duration = meta.lastDurationMs !== undefined ? ` in ${(0, testngTree_1.formatDuration)(meta.lastDurationMs)}` : "";
        if (meta.lastResult === "passed") {
            void vscode.window.setStatusBarMessage(`$(pass) TestNG: ${name} passed${duration}`, 8000);
        }
        else if (meta.lastResult === "failed") {
            void vscode.window
                .showErrorMessage(`TestNG suite ${name} failed${meta.lastExitCode !== undefined ? ` (exit code ${meta.lastExitCode})` : ""}${duration}.`, "Show Output", "Open Log")
                .then((choice) => {
                if (choice === "Show Output")
                    getSuiteOutput(suite.suitePath).show(true);
                if (choice === "Open Log")
                    void openLogForTarget(suite);
            });
        }
    }
    async function stopRun(suitePath, run) {
        run.stopped = true;
        await stopProcess(run.pid, run.debugPort);
        run.proc.kill();
        if (running.get(suitePath) === run) {
            running.delete(suitePath);
            provider.setStatus(suitePath, "idle");
            updateRunningState();
        }
    }
    async function stopTarget(target) {
        const suites = target instanceof testngTree_1.SuiteItem ? [target] : await provider.getSuitesInFolder(target);
        const paths = new Set(suites.map((s) => s.suitePath));
        // Cancel any batch that is working through these suites, otherwise it would
        // just move on to the next suite after this one is stopped.
        let cancelledBatch = false;
        for (const batch of batches) {
            if ([...paths].some((p) => batch.suitePaths.has(p))) {
                batch.cancelled = true;
                cancelledBatch = true;
            }
        }
        const activeRuns = suites.filter((suite) => running.has(suite.suitePath));
        if (activeRuns.length === 0) {
            if (!cancelledBatch) {
                vscode.window.showInformationMessage(target instanceof testngTree_1.SuiteItem
                    ? "This suite is not running."
                    : "No running suites found in this folder.");
            }
            return;
        }
        await Promise.all(activeRuns.map((suite) => {
            const run = running.get(suite.suitePath);
            return run ? stopRun(suite.suitePath, run) : undefined;
        }));
        output.appendLine(target instanceof testngTree_1.SuiteItem
            ? `Stopped ${String(target.label)}.`
            : `Stopped ${activeRuns.length} running suite${activeRuns.length === 1 ? "" : "s"} in ${String(target.label)}.`);
    }
    async function openLogForTarget(target) {
        const suite = target instanceof testngTree_1.SuiteItem ? target : await pickSuiteFromFolder(target, provider);
        if (!suite)
            return;
        const logPath = getLogFilePath(context, suite.suitePath);
        if (!logPath || !fs.existsSync(logPath)) {
            vscode.window.showInformationMessage(`No log for ${String(suite.label)} yet. Run the suite first.`);
            return;
        }
        const doc = await vscode.workspace.openTextDocument(logPath);
        await vscode.window.showTextDocument(doc, { preview: false });
    }
    async function pickRunningSuite() {
        const suites = (await provider.getAllSuites()).filter((s) => running.has(s.suitePath));
        if (suites.length === 0) {
            vscode.window.showInformationMessage("No TestNG suites are running.");
            return undefined;
        }
        if (suites.length === 1)
            return suites[0];
        return pickFrom(suites, "Select a running suite to stop");
    }
    /**
     * Runs one suite to completion. Resolves with the exit code, `undefined` if the
     * process ended without one (killed), or `null` if the run never started.
     */
    async function runSuiteInternal(suite, mode, options = {}) {
        if (running.has(suite.suitePath)) {
            if (!options.quiet) {
                vscode.window.showWarningMessage(`${String(suite.label)} is already running.`);
            }
            return null;
        }
        const config = vscode.workspace.getConfiguration("testngRunner");
        const mavenHome = (config.get("mavenHome") || "").trim();
        const javaHome = (config.get("javaHome") || "").trim();
        const headless = (config.get("headless") || "default").trim();
        const extraArgs = config.get("mavenArgs") || [];
        const debugPort = config.get("debugPort") || 5005;
        const categoryProperty = (config.get("testCategoryProperty") || "testCategory").trim() || "testCategory";
        const workDir = provider.findPomDir(suite.suitePath, suite.workspaceFolder);
        const wrapper = config.get("useMavenWrapper", true) ? findMavenWrapper(workDir) : undefined;
        if (!wrapper && !(await ensureMavenAvailable()))
            return null;
        if (mode === "debug") {
            if (!options.skipDebuggerCheck && !(await ensureJavaDebugger()))
                return null;
            if (await isPortInUse(debugPort)) {
                void vscode.window
                    .showErrorMessage(`Debug port ${debugPort} is already in use. Stop the other debug session or change the port.`, "Change Port")
                    .then((choice) => {
                    if (choice) {
                        void vscode.commands.executeCommand("workbench.action.openSettings", "testngRunner.debugPort");
                    }
                });
                return null;
            }
        }
        const categorySelection = options.category ?? (await resolveTestCategory());
        if (categorySelection.cancelled)
            return null;
        const mvnCmd = wrapper ?? getMavenCommand(mavenHome);
        const suiteRel = path.relative(workDir, suite.suitePath);
        const suiteRelPosix = suiteRel.split(path.sep).join("/");
        const verb = mode === "debug" ? "Debugging" : "Running";
        const args = ["test", `-Dsurefire.suiteXmlFiles=${suiteRelPosix}`];
        if (mode === "debug") {
            args.push(`-Dmaven.surefire.debug=-agentlib:jdwp=transport=dt_socket,server=y,suspend=y,address=${debugPort}`);
        }
        if (categorySelection.value) {
            args.push(`-D${categoryProperty}=${categorySelection.value}`);
        }
        if (headless === "true" || headless === "false") {
            args.push(`-Dheadless=${headless}`);
        }
        const quotedArgs = args.map(shellQuote);
        // User-provided args are passed through verbatim so they can contain their own quoting.
        for (const arg of extraArgs) {
            if (typeof arg === "string" && arg.trim().length > 0)
                quotedArgs.push(arg.trim());
        }
        const suiteOutput = getSuiteOutput(suite.suitePath);
        suiteOutput.clear();
        suiteOutput.show(true);
        const logStream = openLogStream(context, suite.suitePath);
        const header = `${verb}: ${suiteRel}\n` +
            `Working dir: ${workDir}\n` +
            `Command: ${shellQuote(mvnCmd)} ${quotedArgs.join(" ")}\n` +
            (mode === "debug" ? `Surefire will wait for a debugger on port ${debugPort}.\n` : "");
        output.appendLine(`\n${header}`);
        suiteOutput.appendLine(header);
        logStream?.write(`${header}\n`);
        const startedAt = Date.now();
        let child;
        try {
            child = (0, child_process_1.spawn)(shellQuote(mvnCmd), quotedArgs, {
                cwd: workDir,
                env: buildEnv(mavenHome, javaHome),
                shell: true,
                detached: process.platform !== "win32"
            });
        }
        catch (err) {
            logStream?.end();
            vscode.window.showErrorMessage(`Failed to start Maven: ${String(err)}`);
            return null;
        }
        if (!child.pid) {
            logStream?.end();
            vscode.window.showErrorMessage("Failed to start the Maven process.");
            return null;
        }
        const run = {
            pid: child.pid,
            proc: child,
            debugPort: mode === "debug" ? debugPort : undefined,
            stopped: false
        };
        running.set(suite.suitePath, run);
        provider.setStatus(suite.suitePath, "running");
        updateRunningState();
        let debugAttachStarted = false;
        const startAttach = async () => {
            if (mode !== "debug" || debugAttachStarted)
                return;
            debugAttachStarted = true;
            const started = await startJavaAttachDebugSessionWhenReady(debugPort, child, suite.workspaceFolder);
            if (!started && !run.stopped && child.exitCode === null) {
                const message = `The VS Code Java debugger did not attach automatically. Attach manually to port ${debugPort}.`;
                suiteOutput.appendLine(message);
                vscode.window.showWarningMessage(message);
            }
        };
        const onData = (data) => {
            const text = data.toString();
            output.append(text);
            suiteOutput.append(text);
            logStream?.write(text);
            if (mode === "debug" && /Listening for transport dt_socket at address:/i.test(text)) {
                void startAttach();
            }
        };
        child.stdout?.on("data", onData);
        child.stderr?.on("data", onData);
        const debugAttachTimer = mode === "debug" ? setTimeout(() => void startAttach(), 2000) : undefined;
        const exitPromise = new Promise((resolve) => {
            child.on("error", (err) => {
                onData(Buffer.from(`\nFailed to run Maven: ${err.message}\n`));
            });
            child.on("close", (code) => resolve(code ?? undefined));
        });
        void vscode.window.withProgress({ location: { viewId: VIEW_ID } }, () => exitPromise);
        const exitCode = await exitPromise;
        if (debugAttachTimer)
            clearTimeout(debugAttachTimer);
        // Only clear state if this run still owns it; the suite may already have been
        // stopped and restarted while this process was shutting down.
        if (running.get(suite.suitePath) === run) {
            running.delete(suite.suitePath);
            provider.setStatus(suite.suitePath, "idle");
            updateRunningState();
        }
        const durationMs = Date.now() - startedAt;
        const result = run.stopped ? "stopped" : exitCode === 0 ? "passed" : "failed";
        const footer = `\n${result === "stopped" ? "Stopped" : `Exited with code ${exitCode ?? "unknown"}`} after ${(0, testngTree_1.formatDuration)(durationMs)}\n`;
        output.appendLine(footer);
        suiteOutput.appendLine(footer);
        logStream?.end(footer);
        const meta = {
            lastRunAt: Date.now(),
            lastExitCode: exitCode,
            lastResult: result,
            lastDurationMs: durationMs
        };
        saveMeta(context, suite.suitePath, meta);
        provider.setMeta(suite.suitePath, meta);
        return exitCode;
    }
    function getSuiteOutput(suitePath) {
        const existing = suiteOutputs.get(suitePath);
        if (existing)
            return existing;
        const channel = vscode.window.createOutputChannel(`TestNG: ${path.basename(suitePath)}`);
        context.subscriptions.push(channel);
        suiteOutputs.set(suitePath, channel);
        return channel;
    }
    async function ensureJavaDebugger() {
        if (vscode.extensions.getExtension(JAVA_DEBUGGER_ID))
            return true;
        const choice = await vscode.window.showWarningMessage("Debugging TestNG suites requires the Debugger for Java extension.", "Install", "Cancel");
        if (choice === "Install") {
            await vscode.commands.executeCommand("workbench.extensions.search", JAVA_DEBUGGER_ID);
        }
        return false;
    }
    async function ensureMavenAvailable() {
        const status = await refreshToolchain();
        if (status.maven.ok)
            return true;
        const choice = await vscode.window.showErrorMessage("Maven could not be found. Add mvn to your PATH or set TestNG Runner: Maven Home.", "Open Settings", "Run Anyway");
        if (choice === "Open Settings") {
            void vscode.commands.executeCommand("workbench.action.openSettings", "testngRunner.mavenHome");
        }
        return choice === "Run Anyway";
    }
    function refreshToolchain() {
        if (toolchain)
            return Promise.resolve(toolchain);
        if (!toolchainCheck) {
            const config = vscode.workspace.getConfiguration("testngRunner");
            const mavenHome = (config.get("mavenHome") || "").trim();
            const javaHome = (config.get("javaHome") || "").trim();
            const check = checkToolchain(mavenHome, javaHome).then((result) => {
                if (toolchainCheck === check) {
                    toolchain = result;
                    updateStatusBar();
                }
                return result;
            });
            toolchainCheck = check;
        }
        return toolchainCheck;
    }
    function updateRunningState() {
        void vscode.commands.executeCommand("setContext", "testngRunner.anyRunning", running.size > 0);
        updateStatusBar();
    }
    function updateStatusBar() {
        const count = running.size;
        if (count > 0) {
            statusBar.text = `$(loading~spin) TestNG: ${count} running`;
            statusBar.tooltip = "Show TestNG Runner output";
            statusBar.command = "testngRunner.showOutput";
            statusBar.backgroundColor = undefined;
            statusBar.show();
            return;
        }
        if (toolchain && (!toolchain.maven.ok || !toolchain.java.ok)) {
            const missing = [!toolchain.maven.ok && "Maven", !toolchain.java.ok && "Java"]
                .filter(Boolean)
                .join(" & ");
            statusBar.text = `$(warning) TestNG: ${missing} not found`;
            statusBar.tooltip = new vscode.MarkdownString(`Maven: ${toolchain.maven.resolved ?? "not found"}  \n` +
                `Java: ${toolchain.java.resolved ?? "not found"}  \n\n` +
                "Projects with a Maven wrapper (mvnw) can still run. Click to configure.");
            statusBar.command = "testngRunner.openSettings";
            statusBar.backgroundColor = new vscode.ThemeColor("statusBarItem.warningBackground");
            statusBar.show();
            return;
        }
        statusBar.hide();
    }
}
function deactivate() { }
async function pickFrom(suites, placeHolder) {
    const picked = await vscode.window.showQuickPick(suites.map((suite) => ({
        label: `$(file-code) ${String(suite.label)}`,
        description: vscode.workspace.asRelativePath(path.dirname(suite.suitePath)),
        item: suite
    })), { placeHolder, matchOnDescription: true });
    return picked?.item;
}
async function pickSuite(provider, placeHolder) {
    const suites = await provider.getAllSuites();
    if (suites.length === 0) {
        vscode.window.showInformationMessage("No TestNG suites found in this workspace.");
        return;
    }
    return pickFrom(suites, placeHolder);
}
async function pickSuiteFromFolder(folder, provider) {
    const suites = await provider.getSuitesInFolder(folder);
    if (suites.length === 0) {
        vscode.window.showInformationMessage("No TestNG suites found in this folder.");
        return;
    }
    if (suites.length === 1)
        return suites[0];
    return pickFrom(suites, `Select a suite log from ${String(folder.label)}`);
}
async function resolveTestCategory() {
    const config = vscode.workspace.getConfiguration("testngRunner");
    const mode = (config.get("testCategoryMode") || "all").trim().toLowerCase();
    if (mode === "value") {
        const value = (config.get("testCategory") || "").trim();
        return { cancelled: false, value: value || undefined };
    }
    if (mode === "prompt") {
        return pickTestCategory({ allowCustom: false, includeAll: true, runIfNone: true });
    }
    return { cancelled: false };
}
async function pickTestCategory(options) {
    const categories = await vscode.window.withProgress({ location: vscode.ProgressLocation.Window, title: "Detecting TestNG groups…" }, () => detectTestCategories());
    // Nothing to choose from: don't block the run (this used to cancel it).
    if (categories.length === 0 && options.runIfNone) {
        return { cancelled: false };
    }
    const items = [];
    if (options.includeAll) {
        items.push({ label: "$(list-flat) All tests", description: "Don't filter by group" });
    }
    if (categories.length > 0) {
        items.push({ label: "Detected groups", kind: vscode.QuickPickItemKind.Separator });
        for (const c of categories)
            items.push({ label: c, value: c });
    }
    if (options.allowCustom) {
        items.push({ label: "$(edit) Enter a group name…", custom: true });
    }
    const picked = await vscode.window.showQuickPick(items, {
        placeHolder: "Select the TestNG group (test category) to run"
    });
    if (!picked)
        return { cancelled: true };
    if (picked.custom) {
        const value = (await vscode.window.showInputBox({ prompt: "TestNG group / test category name" }))?.trim();
        return value ? { cancelled: false, value } : { cancelled: true };
    }
    return { cancelled: false, value: picked.value };
}
async function detectTestCategories() {
    const files = await vscode.workspace.findFiles("**/*.java", "{**/node_modules/**,**/target/**,**/build/**,**/bin/**,**/out/**}");
    const categories = new Set();
    const groupsArrayRe = /groups\s*=\s*\{([^}]*)\}/g;
    const groupsSingleRe = /groups\s*=\s*"([^"]+)"/g;
    for (const file of files) {
        let content = "";
        try {
            content = Buffer.from(await vscode.workspace.fs.readFile(file)).toString("utf8");
        }
        catch {
            continue;
        }
        if (!content.includes("groups"))
            continue;
        let match;
        while ((match = groupsArrayRe.exec(content)) !== null) {
            for (const literal of match[1].matchAll(/"([^"]+)"/g)) {
                const value = literal[1].trim();
                if (value)
                    categories.add(value);
            }
        }
        while ((match = groupsSingleRe.exec(content)) !== null) {
            const value = match[1].trim();
            if (value)
                categories.add(value);
        }
    }
    return Array.from(categories).sort((a, b) => a.localeCompare(b));
}
function findMavenWrapper(dir) {
    const name = process.platform === "win32" ? "mvnw.cmd" : "mvnw";
    const candidate = path.join(dir, name);
    return fs.existsSync(candidate) ? candidate : undefined;
}
function getMavenCommand(mavenHome) {
    if (!mavenHome)
        return "mvn";
    if (process.platform === "win32") {
        for (const name of ["mvn.cmd", "mvn.bat"]) {
            const candidate = path.join(mavenHome, "bin", name);
            if (fs.existsSync(candidate))
                return candidate;
        }
    }
    return path.join(mavenHome, "bin", "mvn");
}
function getJavaCommand(javaHome) {
    if (!javaHome)
        return "java";
    return path.join(javaHome, "bin", process.platform === "win32" ? "java.exe" : "java");
}
/**
 * Quotes an argument for the platform shell used by `spawn(..., { shell: true })`.
 * Without this, paths such as `C:\Program Files\Apache\maven` break the command.
 */
function shellQuote(arg) {
    if (arg.length > 0 && /^[\w@%+=:,./\\-]+$/.test(arg))
        return arg;
    if (process.platform === "win32") {
        return `"${arg.replace(/"/g, '""')}"`;
    }
    return `'${arg.replace(/'/g, `'\\''`)}'`;
}
function buildEnv(mavenHome, javaHome, base = process.env) {
    const env = { ...base };
    if (javaHome) {
        env.JAVA_HOME = javaHome;
        prependToPath(env, path.join(javaHome, "bin"));
    }
    if (mavenHome) {
        prependToPath(env, path.join(mavenHome, "bin"));
        env.MAVEN_HOME = mavenHome;
    }
    return env;
}
/**
 * Prepends a directory to PATH. On Windows the variable is usually spelled `Path`,
 * and a copied env object is case-sensitive, so writing `env.PATH` would create a
 * second variable that hides the user's real PATH from the child process.
 */
function prependToPath(env, dir) {
    const key = Object.keys(env).find((k) => k.toUpperCase() === "PATH") ?? "PATH";
    const current = env[key];
    env[key] = current ? `${dir}${path.delimiter}${current}` : dir;
}
function execAsync(command, env) {
    return new Promise((resolve) => {
        (0, child_process_1.exec)(command, { env, timeout: TOOL_CHECK_TIMEOUT_MS, windowsHide: true }, (error, stdout) => {
            resolve({ ok: !error, stdout: String(stdout ?? "") });
        });
    });
}
async function checkToolchain(mavenHome, javaHome) {
    const env = buildEnv(mavenHome, javaHome);
    const mavenCmd = getMavenCommand(mavenHome);
    const javaCmd = getJavaCommand(javaHome);
    const which = process.platform === "win32" ? "where" : "command -v";
    const [mavenOk, javaOk, mavenPath, javaPath] = await Promise.all([
        execAsync(`${shellQuote(mavenCmd)} -v`, env),
        execAsync(`${shellQuote(javaCmd)} -version`, env),
        mavenHome ? Promise.resolve({ ok: true, stdout: mavenCmd }) : execAsync(`${which} mvn`, env),
        javaHome ? Promise.resolve({ ok: true, stdout: javaCmd }) : execAsync(`${which} java`, env)
    ]);
    const firstLine = (s) => s.trim().split(/\r?\n/)[0] || undefined;
    return {
        maven: { ok: mavenOk.ok, resolved: mavenPath.ok ? firstLine(mavenPath.stdout) : undefined },
        java: { ok: javaOk.ok, resolved: javaPath.ok ? firstLine(javaPath.stdout) : undefined }
    };
}
function loadMeta(context) {
    const stored = context.workspaceState.get("suiteMeta") || {};
    return new Map(Object.entries(stored));
}
function saveMeta(context, suitePath, meta) {
    const stored = context.workspaceState.get("suiteMeta") || {};
    void context.workspaceState.update("suiteMeta", { ...stored, [suitePath]: meta });
}
function getLogFilePath(context, suitePath) {
    const storageUri = context.storageUri ?? context.globalStorageUri;
    if (!storageUri)
        return;
    const logsDir = path.join(storageUri.fsPath, "logs");
    const base = path.basename(suitePath, path.extname(suitePath));
    const hash = (0, crypto_1.createHash)("sha1").update(suitePath).digest("hex").slice(0, 8);
    return path.join(logsDir, `${base}-${hash}.log`);
}
/** Opens the suite's log file for the current run (each run replaces the previous log). */
function openLogStream(context, suitePath) {
    const logPath = getLogFilePath(context, suitePath);
    if (!logPath)
        return;
    try {
        fs.mkdirSync(path.dirname(logPath), { recursive: true });
        const stream = fs.createWriteStream(logPath, { flags: "w", encoding: "utf8" });
        stream.on("error", () => undefined);
        return stream;
    }
    catch {
        return undefined;
    }
}
async function startJavaAttachDebugSession(port, folder) {
    const config = {
        type: "java",
        name: `${DEBUG_SESSION_PREFIX} (${port})`,
        request: "attach",
        hostName: "localhost",
        port
    };
    try {
        return await vscode.debug.startDebugging(folder, config);
    }
    catch {
        return false;
    }
}
async function startJavaAttachDebugSessionWhenReady(port, proc, folder) {
    // Maven may need to download dependencies and compile before Surefire starts.
    const deadline = Date.now() + 120000;
    while (Date.now() < deadline) {
        if (proc.killed || proc.exitCode !== null) {
            return false;
        }
        if (await canConnectToPort(port)) {
            return startJavaAttachDebugSession(port, folder);
        }
        await sleep(300);
    }
    return false;
}
function canConnectToPort(port) {
    return new Promise((resolve) => {
        const socket = new net.Socket();
        const done = (ok) => {
            socket.destroy();
            resolve(ok);
        };
        socket.setTimeout(500);
        socket.once("connect", () => done(true));
        socket.once("timeout", () => done(false));
        socket.once("error", () => done(false));
        socket.connect(port, "127.0.0.1");
    });
}
function isPortInUse(port) {
    return new Promise((resolve) => {
        const server = net.createServer();
        server.once("error", (err) => {
            resolve(err.code === "EADDRINUSE");
        });
        server.once("listening", () => {
            server.close(() => resolve(false));
        });
        server.listen(port, "127.0.0.1");
    });
}
function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}
function stopProcess(pid, debugPort) {
    return new Promise((resolve) => {
        if (process.platform === "win32") {
            (0, child_process_1.exec)(`taskkill /PID ${pid} /T /F`, async () => {
                // Surefire can fork javaw.exe in a way that lets it survive taskkill
                // against Maven's process tree. On a debug stop, also terminate the
                // process still listening on this run's JDWP port.
                if (debugPort !== undefined) {
                    await stopProcessListeningOnPort(debugPort);
                }
                resolve();
            });
        }
        else {
            try {
                process.kill(-pid, "SIGTERM");
            }
            catch {
                try {
                    process.kill(pid, "SIGTERM");
                }
                catch {
                    // already gone
                }
            }
            resolve();
        }
    });
}
function stopProcessListeningOnPort(port) {
    return new Promise((resolve) => {
        (0, child_process_1.exec)("netstat -ano -p tcp", (error, stdout) => {
            if (error) {
                resolve();
                return;
            }
            const pids = new Set();
            for (const line of stdout.split(/\r?\n/)) {
                const columns = line.trim().split(/\s+/);
                if (columns.length < 5 ||
                    columns[0].toUpperCase() !== "TCP" ||
                    !columns[1].endsWith(`:${port}`) ||
                    columns[3].toUpperCase() !== "LISTENING") {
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
                (0, child_process_1.exec)(`taskkill /PID ${listenerPid} /T /F`, () => {
                    remaining -= 1;
                    if (remaining === 0)
                        resolve();
                });
            }
        });
    });
}
//# sourceMappingURL=extension.js.map