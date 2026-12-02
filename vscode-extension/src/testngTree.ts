import * as path from "path";
import * as fs from "fs";
import * as vscode from "vscode";

export type SuiteStatus = "idle" | "running";
export type SuiteResult = "passed" | "failed" | "stopped";
export type SuiteMeta = {
  lastRunAt?: number;
  lastExitCode?: number;
  lastResult?: SuiteResult;
  lastDurationMs?: number;
};

const TESTNG_DOCTYPE_RE =
  /<!DOCTYPE\s+suite\s+SYSTEM\s+["']https?:\/\/testng\.org\/testng-1\.0\.dtd["']\s*>/i;

const SCAN_EXCLUDE =
  "{**/node_modules/**,**/target/**,**/build/**,**/out/**,**/bin/**,**/.git/**,**/.idea/**,**/.gradle/**,**/test-output/**}";
const HEAD_BYTES = 16384;
const READ_CONCURRENCY = 32;

export type TreeNode = FolderNode | SuiteItem;

export class SuiteItem extends vscode.TreeItem {
  public status: SuiteStatus;
  public readonly suitePath: string;
  public readonly workspaceFolder: vscode.WorkspaceFolder;
  public meta: SuiteMeta;
  public parent?: FolderNode;

  constructor(
    label: string,
    uri: vscode.Uri,
    workspaceFolder: vscode.WorkspaceFolder,
    status: SuiteStatus,
    meta: SuiteMeta
  ) {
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
  render(): void {
    const running = this.status === "running";
    this.contextValue = running ? "testngSuite.running" : "testngSuite";
    this.iconPath = suiteIcon(this.status, this.meta.lastResult, this.meta.lastExitCode);
    this.description = this.buildDescription();
    this.tooltip = this.buildTooltip();
  }

  buildDescription(): string {
    if (this.status === "running") return "running…";
    if (!this.meta.lastRunAt) return "";
    const result = resultLabel(this.meta);
    return `${result} · ${formatRelativeTime(this.meta.lastRunAt)}`;
  }

  private buildTooltip(): vscode.MarkdownString {
    const md = new vscode.MarkdownString(undefined, true);
    md.appendMarkdown(`**${escapeMarkdown(String(this.label))}**\n\n`);
    md.appendMarkdown(`${escapeMarkdown(vscode.workspace.asRelativePath(this.suitePath))}\n\n`);
    if (this.status === "running") {
      md.appendMarkdown(`$(loading~spin) Running…`);
    } else if (this.meta.lastRunAt) {
      md.appendMarkdown(
        `Last run: ${escapeMarkdown(new Date(this.meta.lastRunAt).toLocaleString())}  \n`
      );
      md.appendMarkdown(`Result: ${escapeMarkdown(resultLabel(this.meta))}`);
      if (this.meta.lastExitCode !== undefined) {
        md.appendMarkdown(` (exit code ${this.meta.lastExitCode})`);
      }
      if (this.meta.lastDurationMs !== undefined) {
        md.appendMarkdown(`  \nDuration: ${formatDuration(this.meta.lastDurationMs)}`);
      }
    } else {
      md.appendMarkdown("Not run yet");
    }
    return md;
  }
}

export class FolderNode extends vscode.TreeItem {
  public fullPath: string;
  public readonly children: TreeNode[];
  public readonly isWorkspaceRoot: boolean;
  public parent?: FolderNode;

  constructor(label: string, fullPath: string, isWorkspaceRoot: boolean) {
    super(
      label,
      isWorkspaceRoot
        ? vscode.TreeItemCollapsibleState.Expanded
        : vscode.TreeItemCollapsibleState.Collapsed
    );
    this.fullPath = fullPath;
    this.children = [];
    this.isWorkspaceRoot = isWorkspaceRoot;
    this.contextValue = "testngFolder";
    this.iconPath = new vscode.ThemeIcon(isWorkspaceRoot ? "root-folder" : "folder");
    this.tooltip = fullPath;
  }

  render(): void {
    const suites = collectSuites(this);
    const runningCount = suites.filter((s) => s.status === "running").length;
    this.contextValue = runningCount > 0 ? "testngFolder.running" : "testngFolder";
    const total = `${suites.length} suite${suites.length === 1 ? "" : "s"}`;
    this.description = runningCount > 0 ? `${runningCount} running · ${total}` : total;
  }
}

export class TestngSuiteProvider implements vscode.TreeDataProvider<TreeNode> {
  private readonly _onDidChangeTreeData = new vscode.EventEmitter<
    TreeNode | undefined
  >();
  readonly onDidChangeTreeData = this._onDidChangeTreeData.event;

  private readonly _onDidScan = new vscode.EventEmitter<SuiteItem[]>();
  /** Fires after each completed workspace scan with the discovered suites. */
  readonly onDidScan = this._onDidScan.event;

  private suites: SuiteItem[] = [];
  private roots: FolderNode[] = [];
  private statusByPath = new Map<string, SuiteStatus>();
  private metaByPath: Map<string, SuiteMeta>;
  private scanned = false;
  private scanVersion = 0;
  private scanPromise?: Promise<void>;

  constructor(metaByPath: Map<string, SuiteMeta>) {
    this.metaByPath = metaByPath;
  }

  dispose(): void {
    this._onDidChangeTreeData.dispose();
    this._onDidScan.dispose();
  }

  refresh(): void {
    this.scanned = false;
    this.scanVersion += 1;
    this._onDidChangeTreeData.fire(undefined);
  }

  /** Re-renders items (e.g. to update relative times) without rescanning the workspace. */
  rerender(): void {
    this._onDidChangeTreeData.fire(undefined);
  }

  setStatus(suitePath: string, status: SuiteStatus): void {
    this.statusByPath.set(suitePath, status);
    const item = this.findLoadedSuite(suitePath);
    if (item) {
      item.status = status;
      // Folder context values depend on descendants, so refresh the whole tree.
      this._onDidChangeTreeData.fire(undefined);
    }
  }

  setMeta(suitePath: string, meta: SuiteMeta): void {
    this.metaByPath.set(suitePath, meta);
    const item = this.findLoadedSuite(suitePath);
    if (item) {
      item.meta = meta;
      this._onDidChangeTreeData.fire(undefined);
    }
  }

  getSuiteMeta(suitePath: string): SuiteMeta {
    return this.metaByPath.get(suitePath) ?? {};
  }

  getSuiteResult(suitePath: string): SuiteResult | undefined {
    const meta = this.getSuiteMeta(suitePath);
    return meta.lastResult ?? legacyResult(meta.lastExitCode);
  }

  getTreeItem(element: TreeNode): vscode.TreeItem {
    element.render();
    return element;
  }

  getParent(element: TreeNode): TreeNode | undefined {
    return element.parent;
  }

  async getChildren(element?: TreeNode): Promise<TreeNode[]> {
    await this.scanIfNeeded();
    if (!element) {
      return this.roots;
    }
    if (element instanceof FolderNode) {
      return element.children;
    }
    return [];
  }

  async getAllSuites(): Promise<SuiteItem[]> {
    await this.scanIfNeeded();
    return this.suites;
  }

  async getSuiteForPath(suitePath: string): Promise<SuiteItem | undefined> {
    await this.scanIfNeeded();
    return this.findLoadedSuite(suitePath);
  }

  async getSuitesInFolder(folder: FolderNode): Promise<SuiteItem[]> {
    await this.scanIfNeeded();
    return collectSuites(folder);
  }

  private findLoadedSuite(suitePath: string): SuiteItem | undefined {
    const wanted = normalizePath(suitePath);
    return this.suites.find((s) => normalizePath(s.suitePath) === wanted);
  }

  private async scanIfNeeded(): Promise<void> {
    if (this.scanned) return;
    if (this.scanPromise) {
      await this.scanPromise;
      if (!this.scanned) return this.scanIfNeeded();
      return;
    }

    const version = this.scanVersion;
    const scanPromise = this.scan(version);
    this.scanPromise = scanPromise;
    try {
      await scanPromise;
    } finally {
      if (this.scanPromise === scanPromise) this.scanPromise = undefined;
    }
    if (!this.scanned) return this.scanIfNeeded();
  }

  private async scan(version: number): Promise<void> {
    const suites: SuiteItem[] = [];
    const roots: FolderNode[] = [];

    const folders = vscode.workspace.workspaceFolders ?? [];
    if (folders.length > 0) {
      const xmlFiles = await vscode.workspace.findFiles("**/*.xml", SCAN_EXCLUDE);
      const suiteFiles = await filterAsync(xmlFiles, (f) => isTestngSuite(f.fsPath));

      const rootByFolder = new Map<string, FolderNode>();
      for (const ws of folders) {
        rootByFolder.set(ws.uri.fsPath, new FolderNode(ws.name, ws.uri.fsPath, true));
      }

      for (const file of suiteFiles) {
        const folder = folders
          .filter((candidate) => isPathInside(candidate.uri.fsPath, file.fsPath))
          .sort((a, b) => b.uri.fsPath.length - a.uri.fsPath.length)[0];
        if (!folder) continue;
        const root = rootByFolder.get(folder.uri.fsPath);
        if (!root) continue;

        const relDir = path.dirname(path.relative(folder.uri.fsPath, file.fsPath));
        let parent = root;
        if (relDir && relDir !== ".") {
          let currentPath = folder.uri.fsPath;
          for (const part of relDir.split(path.sep)) {
            currentPath = path.join(currentPath, part);
            let child = parent.children.find(
              (c) => c instanceof FolderNode && c.fullPath === currentPath
            ) as FolderNode | undefined;
            if (!child) {
              child = new FolderNode(part, currentPath, false);
              child.parent = parent;
              parent.children.push(child);
            }
            parent = child;
          }
        }

        const suite = new SuiteItem(
          path.basename(file.fsPath),
          file,
          folder,
          this.statusByPath.get(file.fsPath) ?? "idle",
          this.metaByPath.get(file.fsPath) ?? {}
        );
        suite.parent = parent;
        parent.children.push(suite);
        suites.push(suite);
      }

      // Only show workspace folders that actually contain suites, so the
      // welcome view appears when nothing was found.
      for (const ws of folders) {
        const root = rootByFolder.get(ws.uri.fsPath);
        if (root && root.children.length > 0) roots.push(root);
      }
      for (const root of roots) compactFolders(root);
      sortTree(roots);
    }

    if (version !== this.scanVersion) return;
    this.suites = suites;
    this.roots = roots;
    this.scanned = true;
    this._onDidScan.fire(suites);
  }

  findPomDir(suitePath: string, workspaceFolder: vscode.WorkspaceFolder): string {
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

function suiteIcon(
  status: SuiteStatus,
  result: SuiteResult | undefined,
  exitCode: number | undefined
): vscode.ThemeIcon {
  if (status === "running") return new vscode.ThemeIcon("loading~spin");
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
function legacyResult(exitCode: number | undefined): SuiteResult | undefined {
  if (exitCode === undefined) return undefined;
  return exitCode === 0 ? "passed" : "failed";
}

function resultLabel(meta: SuiteMeta): string {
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

export function formatRelativeTime(timestamp: number, now: number = Date.now()): string {
  const seconds = Math.max(0, Math.round((now - timestamp) / 1000));
  if (seconds < 45) return "just now";
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.round(hours / 24);
  if (days < 7) return `${days}d ago`;
  return new Date(timestamp).toLocaleDateString();
}

export function formatDuration(ms: number): string {
  const totalSeconds = Math.round(ms / 1000);
  if (totalSeconds < 60) return `${totalSeconds}s`;
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${minutes}m ${seconds}s`;
}

function escapeMarkdown(text: string): string {
  return text.replace(/[\\`*_{}\[\]()#+\-.!|<>$]/g, "\\$&");
}

function normalizePath(p: string): string {
  const resolved = path.resolve(p);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function isPathInside(parentPath: string, childPath: string): boolean {
  const relative = path.relative(parentPath, childPath);
  return (
    relative === "" ||
    (relative !== ".." &&
      !relative.startsWith(`..${path.sep}`) &&
      !path.isAbsolute(relative))
  );
}

export function collectSuites(node: TreeNode): SuiteItem[] {
  if (node instanceof SuiteItem) {
    return [node];
  }
  const suites: SuiteItem[] = [];
  for (const child of node.children) {
    suites.push(...collectSuites(child));
  }
  return suites;
}

/**
 * Merges chains of folders that only contain a single sub-folder
 * (e.g. `src/test/resources`) into one node, like the Explorer's compact folders.
 */
function compactFolders(node: FolderNode): void {
  for (let i = 0; i < node.children.length; i++) {
    let child = node.children[i];
    if (!(child instanceof FolderNode)) continue;
    while (child.children.length === 1 && child.children[0] instanceof FolderNode) {
      const only = child.children[0] as FolderNode;
      child.label = `${child.label as string}/${only.label as string}`;
      child.fullPath = only.fullPath;
      child.tooltip = only.fullPath;
      child.children.splice(0, 1, ...only.children);
      for (const grandChild of child.children) grandChild.parent = child;
    }
    compactFolders(child);
  }
}

function sortTree(nodes: FolderNode[]): void {
  for (const node of nodes) {
    node.children.sort((a, b) => {
      const aIsFolder = a instanceof FolderNode;
      const bIsFolder = b instanceof FolderNode;
      if (aIsFolder && !bIsFolder) return -1;
      if (!aIsFolder && bIsFolder) return 1;
      return (a.label as string).localeCompare(b.label as string);
    });
    sortTree(node.children.filter((c) => c instanceof FolderNode) as FolderNode[]);
  }
}

async function filterAsync<T>(
  items: T[],
  predicate: (item: T) => Promise<boolean>
): Promise<T[]> {
  const keep: boolean[] = new Array(items.length).fill(false);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const index = next++;
      keep[index] = await predicate(items[index]);
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(READ_CONCURRENCY, items.length) }, worker)
  );
  return items.filter((_, i) => keep[i]);
}

async function readHead(filePath: string): Promise<string> {
  const handle = await fs.promises.open(filePath, "r");
  try {
    const buffer = Buffer.alloc(HEAD_BYTES);
    const { bytesRead } = await handle.read(buffer, 0, HEAD_BYTES, 0);
    return buffer.subarray(0, bytesRead).toString("utf8");
  } finally {
    await handle.close();
  }
}

export async function isTestngSuite(filePath: string): Promise<boolean> {
  try {
    return looksLikeTestngSuite(await readHead(filePath));
  } catch {
    return false;
  }
}

export function looksLikeTestngSuite(head: string): boolean {
  if (TESTNG_DOCTYPE_RE.test(head)) return true;

  // Accept suites without the optional TestNG DTD. Ignore XML prolog and
  // comments so only the document's first element can identify a suite.
  const withoutProlog = head
    .replace(/^﻿/, "")
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<\?[\s\S]*?\?>/g, "")
    .replace(/<!DOCTYPE(?:[^>\[]|\[[\s\S]*?\])*?>/i, "");
  return /^\s*<suite(?:\s|>)/i.test(withoutProlog);
}
