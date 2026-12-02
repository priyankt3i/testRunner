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
exports.TestngSuiteProvider = exports.FolderNode = exports.SuiteItem = void 0;
exports.formatRelativeTime = formatRelativeTime;
exports.formatDuration = formatDuration;
exports.collectSuites = collectSuites;
exports.isTestngSuite = isTestngSuite;
exports.looksLikeTestngSuite = looksLikeTestngSuite;
const path = __importStar(require("path"));
const fs = __importStar(require("fs"));
const vscode = __importStar(require("vscode"));
const TESTNG_DOCTYPE_RE = /<!DOCTYPE\s+suite\s+SYSTEM\s+["']https?:\/\/testng\.org\/testng-1\.0\.dtd["']\s*>/i;
const SCAN_EXCLUDE = "{**/node_modules/**,**/target/**,**/build/**,**/out/**,**/bin/**,**/.git/**,**/.idea/**,**/.gradle/**,**/test-output/**}";
const HEAD_BYTES = 16384;
const READ_CONCURRENCY = 32;
class SuiteItem extends vscode.TreeItem {
    constructor(label, uri, workspaceFolder, status, meta) {
        super(label, vscode.TreeItemCollapsibleState.None);
        this.suitePath = uri.fsPath;
        this.resourceUri = uri;
        this.workspaceFolder = workspaceFolder;
        this.status = status;
        this.meta = meta;
        this.command = {
            command: "vscode.open",
            title: "Open Suite",
            arguments: [uri]
        };
        this.render();
    }
    /** Recomputes everything derived from status/meta (icon, description, tooltip, context). */
    render() {
        const running = this.status === "running";
        this.contextValue = running ? "testngSuite.running" : "testngSuite";
        this.iconPath = suiteIcon(this.status, this.meta.lastResult, this.meta.lastExitCode);
        this.description = this.buildDescription();
        this.tooltip = this.buildTooltip();
    }
    buildDescription() {
        if (this.status === "running")
            return "running…";
        if (!this.meta.lastRunAt)
            return "";
        const result = resultLabel(this.meta);
        return `${result} · ${formatRelativeTime(this.meta.lastRunAt)}`;
    }
    buildTooltip() {
        const md = new vscode.MarkdownString(undefined, true);
        md.appendMarkdown(`**${escapeMarkdown(String(this.label))}**\n\n`);
        md.appendMarkdown(`${escapeMarkdown(vscode.workspace.asRelativePath(this.suitePath))}\n\n`);
        if (this.status === "running") {
            md.appendMarkdown(`$(loading~spin) Running…`);
        }
        else if (this.meta.lastRunAt) {
            md.appendMarkdown(`Last run: ${escapeMarkdown(new Date(this.meta.lastRunAt).toLocaleString())}  \n`);
            md.appendMarkdown(`Result: ${escapeMarkdown(resultLabel(this.meta))}`);
            if (this.meta.lastExitCode !== undefined) {
                md.appendMarkdown(` (exit code ${this.meta.lastExitCode})`);
            }
            if (this.meta.lastDurationMs !== undefined) {
                md.appendMarkdown(`  \nDuration: ${formatDuration(this.meta.lastDurationMs)}`);
            }
        }
        else {
            md.appendMarkdown("Not run yet");
        }
        return md;
    }
}
exports.SuiteItem = SuiteItem;
class FolderNode extends vscode.TreeItem {
    constructor(label, fullPath, isWorkspaceRoot) {
        super(label, isWorkspaceRoot
            ? vscode.TreeItemCollapsibleState.Expanded
            : vscode.TreeItemCollapsibleState.Collapsed);
        this.fullPath = fullPath;
        this.children = [];
        this.isWorkspaceRoot = isWorkspaceRoot;
        this.contextValue = "testngFolder";
        this.iconPath = new vscode.ThemeIcon(isWorkspaceRoot ? "root-folder" : "folder");
        this.tooltip = fullPath;
    }
    render() {
        const suites = collectSuites(this);
        const runningCount = suites.filter((s) => s.status === "running").length;
        this.contextValue = runningCount > 0 ? "testngFolder.running" : "testngFolder";
        const total = `${suites.length} suite${suites.length === 1 ? "" : "s"}`;
        this.description = runningCount > 0 ? `${runningCount} running · ${total}` : total;
    }
}
exports.FolderNode = FolderNode;
class TestngSuiteProvider {
    constructor(metaByPath) {
        this._onDidChangeTreeData = new vscode.EventEmitter();
        this.onDidChangeTreeData = this._onDidChangeTreeData.event;
        this._onDidScan = new vscode.EventEmitter();
        /** Fires after each completed workspace scan with the discovered suites. */
        this.onDidScan = this._onDidScan.event;
        this.suites = [];
        this.roots = [];
        this.statusByPath = new Map();
        this.scanned = false;
        this.scanVersion = 0;
        this.metaByPath = metaByPath;
    }
    dispose() {
        this._onDidChangeTreeData.dispose();
        this._onDidScan.dispose();
    }
    refresh() {
        this.scanned = false;
        this.scanVersion += 1;
        this._onDidChangeTreeData.fire(undefined);
    }
    /** Re-renders items (e.g. to update relative times) without rescanning the workspace. */
    rerender() {
        this._onDidChangeTreeData.fire(undefined);
    }
    setStatus(suitePath, status) {
        this.statusByPath.set(suitePath, status);
        const item = this.findLoadedSuite(suitePath);
        if (item) {
            item.status = status;
            // Folder context values depend on descendants, so refresh the whole tree.
            this._onDidChangeTreeData.fire(undefined);
        }
    }
    setMeta(suitePath, meta) {
        this.metaByPath.set(suitePath, meta);
        const item = this.findLoadedSuite(suitePath);
        if (item) {
            item.meta = meta;
            this._onDidChangeTreeData.fire(undefined);
        }
    }
    getSuiteMeta(suitePath) {
        return this.metaByPath.get(suitePath) ?? {};
    }
    getSuiteResult(suitePath) {
        const meta = this.getSuiteMeta(suitePath);
        return meta.lastResult ?? legacyResult(meta.lastExitCode);
    }
    getTreeItem(element) {
        element.render();
        return element;
    }
    getParent(element) {
        return element.parent;
    }
    async getChildren(element) {
        await this.scanIfNeeded();
        if (!element) {
            return this.roots;
        }
        if (element instanceof FolderNode) {
            return element.children;
        }
        return [];
    }
    async getAllSuites() {
        await this.scanIfNeeded();
        return this.suites;
    }
    async getSuiteForPath(suitePath) {
        await this.scanIfNeeded();
        return this.findLoadedSuite(suitePath);
    }
    async getSuitesInFolder(folder) {
        await this.scanIfNeeded();
        return collectSuites(folder);
    }
    findLoadedSuite(suitePath) {
        const wanted = normalizePath(suitePath);
        return this.suites.find((s) => normalizePath(s.suitePath) === wanted);
    }
    async scanIfNeeded() {
        if (this.scanned)
            return;
        if (this.scanPromise) {
            await this.scanPromise;
            if (!this.scanned)
                return this.scanIfNeeded();
            return;
        }
        const version = this.scanVersion;
        const scanPromise = this.scan(version);
        this.scanPromise = scanPromise;
        try {
            await scanPromise;
        }
        finally {
            if (this.scanPromise === scanPromise)
                this.scanPromise = undefined;
        }
        if (!this.scanned)
            return this.scanIfNeeded();
    }
    async scan(version) {
        const suites = [];
        const roots = [];
        const folders = vscode.workspace.workspaceFolders ?? [];
        if (folders.length > 0) {
            const xmlFiles = await vscode.workspace.findFiles("**/*.xml", SCAN_EXCLUDE);
            const suiteFiles = await filterAsync(xmlFiles, (f) => isTestngSuite(f.fsPath));
            const rootByFolder = new Map();
            for (const ws of folders) {
                rootByFolder.set(ws.uri.fsPath, new FolderNode(ws.name, ws.uri.fsPath, true));
            }
            for (const file of suiteFiles) {
                const folder = folders
                    .filter((candidate) => isPathInside(candidate.uri.fsPath, file.fsPath))
                    .sort((a, b) => b.uri.fsPath.length - a.uri.fsPath.length)[0];
                if (!folder)
                    continue;
                const root = rootByFolder.get(folder.uri.fsPath);
                if (!root)
                    continue;
                const relDir = path.dirname(path.relative(folder.uri.fsPath, file.fsPath));
                let parent = root;
                if (relDir && relDir !== ".") {
                    let currentPath = folder.uri.fsPath;
                    for (const part of relDir.split(path.sep)) {
                        currentPath = path.join(currentPath, part);
                        let child = parent.children.find((c) => c instanceof FolderNode && c.fullPath === currentPath);
                        if (!child) {
                            child = new FolderNode(part, currentPath, false);
                            child.parent = parent;
                            parent.children.push(child);
                        }
                        parent = child;
                    }
                }
                const suite = new SuiteItem(path.basename(file.fsPath), file, folder, this.statusByPath.get(file.fsPath) ?? "idle", this.metaByPath.get(file.fsPath) ?? {});
                suite.parent = parent;
                parent.children.push(suite);
                suites.push(suite);
            }
            // Only show workspace folders that actually contain suites, so the
            // welcome view appears when nothing was found.
            for (const ws of folders) {
                const root = rootByFolder.get(ws.uri.fsPath);
                if (root && root.children.length > 0)
                    roots.push(root);
            }
            for (const root of roots)
                compactFolders(root);
            sortTree(roots);
        }
        if (version !== this.scanVersion)
            return;
        this.suites = suites;
        this.roots = roots;
        this.scanned = true;
        this._onDidScan.fire(suites);
    }
    findPomDir(suitePath, workspaceFolder) {
        let current = path.dirname(suitePath);
        const root = normalizePath(workspaceFolder.uri.fsPath);
        while (true) {
            if (fs.existsSync(path.join(current, "pom.xml"))) {
                return current;
            }
            if (normalizePath(current) === root) {
                return path.dirname(suitePath);
            }
            const parent = path.dirname(current);
            if (parent === current) {
                return path.dirname(suitePath);
            }
            current = parent;
        }
    }
}
exports.TestngSuiteProvider = TestngSuiteProvider;
function suiteIcon(status, result, exitCode) {
    if (status === "running")
        return new vscode.ThemeIcon("loading~spin");
    const effective = result ?? legacyResult(exitCode);
    switch (effective) {
        case "passed":
            return new vscode.ThemeIcon("pass", new vscode.ThemeColor("testing.iconPassed"));
        case "failed":
            return new vscode.ThemeIcon("error", new vscode.ThemeColor("testing.iconFailed"));
        case "stopped":
            return new vscode.ThemeIcon("circle-slash", new vscode.ThemeColor("testing.iconSkipped"));
        default:
            return new vscode.ThemeIcon("circle-large-outline");
    }
}
/** Metadata saved by versions <= 0.1.8 only has an exit code. */
function legacyResult(exitCode) {
    if (exitCode === undefined)
        return undefined;
    return exitCode === 0 ? "passed" : "failed";
}
function resultLabel(meta) {
    const result = meta.lastResult ?? legacyResult(meta.lastExitCode);
    switch (result) {
        case "passed":
            return "passed";
        case "failed":
            return meta.lastExitCode !== undefined ? `failed (exit ${meta.lastExitCode})` : "failed";
        case "stopped":
            return "stopped";
        default:
            return "finished";
    }
}
function formatRelativeTime(timestamp, now = Date.now()) {
    const seconds = Math.max(0, Math.round((now - timestamp) / 1000));
    if (seconds < 45)
        return "just now";
    const minutes = Math.round(seconds / 60);
    if (minutes < 60)
        return `${minutes}m ago`;
    const hours = Math.round(minutes / 60);
    if (hours < 24)
        return `${hours}h ago`;
    const days = Math.round(hours / 24);
    if (days < 7)
        return `${days}d ago`;
    return new Date(timestamp).toLocaleDateString();
}
function formatDuration(ms) {
    const totalSeconds = Math.round(ms / 1000);
    if (totalSeconds < 60)
        return `${totalSeconds}s`;
    const minutes = Math.floor(totalSeconds / 60);
    const seconds = totalSeconds % 60;
    return `${minutes}m ${seconds}s`;
}
function escapeMarkdown(text) {
    return text.replace(/[\\`*_{}\[\]()#+\-.!|<>$]/g, "\\$&");
}
function normalizePath(p) {
    const resolved = path.resolve(p);
    return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}
function isPathInside(parentPath, childPath) {
    const relative = path.relative(parentPath, childPath);
    return (relative === "" ||
        (relative !== ".." &&
            !relative.startsWith(`..${path.sep}`) &&
            !path.isAbsolute(relative)));
}
function collectSuites(node) {
    if (node instanceof SuiteItem) {
        return [node];
    }
    const suites = [];
    for (const child of node.children) {
        suites.push(...collectSuites(child));
    }
    return suites;
}
/**
 * Merges chains of folders that only contain a single sub-folder
 * (e.g. `src/test/resources`) into one node, like the Explorer's compact folders.
 */
function compactFolders(node) {
    for (let i = 0; i < node.children.length; i++) {
        let child = node.children[i];
        if (!(child instanceof FolderNode))
            continue;
        while (child.children.length === 1 && child.children[0] instanceof FolderNode) {
            const only = child.children[0];
            child.label = `${child.label}/${only.label}`;
            child.fullPath = only.fullPath;
            child.tooltip = only.fullPath;
            child.children.splice(0, 1, ...only.children);
            for (const grandChild of child.children)
                grandChild.parent = child;
        }
        compactFolders(child);
    }
}
function sortTree(nodes) {
    for (const node of nodes) {
        node.children.sort((a, b) => {
            const aIsFolder = a instanceof FolderNode;
            const bIsFolder = b instanceof FolderNode;
            if (aIsFolder && !bIsFolder)
                return -1;
            if (!aIsFolder && bIsFolder)
                return 1;
            return a.label.localeCompare(b.label);
        });
        sortTree(node.children.filter((c) => c instanceof FolderNode));
    }
}
async function filterAsync(items, predicate) {
    const keep = new Array(items.length).fill(false);
    let next = 0;
    const worker = async () => {
        while (next < items.length) {
            const index = next++;
            keep[index] = await predicate(items[index]);
        }
    };
    await Promise.all(Array.from({ length: Math.min(READ_CONCURRENCY, items.length) }, worker));
    return items.filter((_, i) => keep[i]);
}
async function readHead(filePath) {
    const handle = await fs.promises.open(filePath, "r");
    try {
        const buffer = Buffer.alloc(HEAD_BYTES);
        const { bytesRead } = await handle.read(buffer, 0, HEAD_BYTES, 0);
        return buffer.subarray(0, bytesRead).toString("utf8");
    }
    finally {
        await handle.close();
    }
}
async function isTestngSuite(filePath) {
    try {
        return looksLikeTestngSuite(await readHead(filePath));
    }
    catch {
        return false;
    }
}
function looksLikeTestngSuite(head) {
    if (TESTNG_DOCTYPE_RE.test(head))
        return true;
    // Accept suites without the optional TestNG DTD. Ignore XML prolog and
    // comments so only the document's first element can identify a suite.
    const withoutProlog = head
        .replace(/^﻿/, "")
        .replace(/<!--[\s\S]*?-->/g, "")
        .replace(/<\?[\s\S]*?\?>/g, "")
        .replace(/<!DOCTYPE(?:[^>\[]|\[[\s\S]*?\])*?>/i, "");
    return /^\s*<suite(?:\s|>)/i.test(withoutProlog);
}
//# sourceMappingURL=testngTree.js.map