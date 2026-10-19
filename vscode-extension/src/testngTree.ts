import * as path from "path";
import * as fs from "fs";
import * as vscode from "vscode";

export type SuiteStatus = "idle" | "running";
export type SuiteMeta = {
  lastRunAt?: number;
  lastExitCode?: number;
};

const TESTNG_DOCTYPE_RE =
  /<!DOCTYPE\s+suite\s+SYSTEM\s+["']https?:\/\/testng\.org\/testng-1\.0\.dtd["']\s*>/i;

export type TreeNode = FolderNode | SuiteItem;

export class SuiteItem extends vscode.TreeItem {
  public status: SuiteStatus;
  public readonly suitePath: string;
  public readonly workspaceFolder: vscode.WorkspaceFolder;
  public meta: SuiteMeta;

  constructor(
    label: string,
    suitePath: string,
    workspaceFolder: vscode.WorkspaceFolder,
    status: SuiteStatus,
    meta: SuiteMeta
  ) {
    super(label, vscode.TreeItemCollapsibleState.None);
    this.suitePath = suitePath;
    this.workspaceFolder = workspaceFolder;
    this.status = status;
    this.meta = meta;
    this.contextValue = "testngSuite";
    this.description = this.buildDescription();
    this.iconPath = new vscode.ThemeIcon(
      status === "running" ? "play-circle" : "circle-outline"
    );
    this.tooltip = this.suitePath;
  }

  buildDescription(): string {
    if (this.status === "running") return "running";
    if (!this.meta.lastRunAt) return "";
    const when = new Date(this.meta.lastRunAt).toLocaleString();
    const code =
      this.meta.lastExitCode === undefined ? "?" : this.meta.lastExitCode;
    return `last: ${when}, code ${code}`;
  }
}

export class FolderNode extends vscode.TreeItem {
  public readonly fullPath: string;
  public readonly children: TreeNode[];
  public readonly isWorkspaceRoot: boolean;

  constructor(label: string, fullPath: string, isWorkspaceRoot: boolean) {
    super(label, vscode.TreeItemCollapsibleState.Collapsed);
    this.fullPath = fullPath;
    this.children = [];
    this.isWorkspaceRoot = isWorkspaceRoot;
    this.contextValue = "testngFolder";
    this.iconPath = new vscode.ThemeIcon(
      isWorkspaceRoot ? "root-folder" : "folder"
    );
  }
}

export class TestngSuiteProvider implements vscode.TreeDataProvider<TreeNode> {
  private readonly _onDidChangeTreeData = new vscode.EventEmitter<
    TreeNode | undefined
  >();
  readonly onDidChangeTreeData = this._onDidChangeTreeData.event;

  private suites: SuiteItem[] = [];
  private roots: FolderNode[] = [];
  private statusByPath = new Map<string, SuiteStatus>();
  private metaByPath = new Map<string, SuiteMeta>();
  private scanned = false;
  private scanVersion = 0;
  private scanPromise?: Promise<void>;

  constructor(
    private readonly output: vscode.OutputChannel,
    metaByPath: Map<string, SuiteMeta>
  ) {
    this.metaByPath = metaByPath;
  }

  refresh(): void {
    this.scanned = false;
    this.scanVersion += 1;
    this._onDidChangeTreeData.fire(undefined);
  }

  setStatus(suitePath: string, status: SuiteStatus): void {
    this.statusByPath.set(suitePath, status);
    const item = this.suites.find((s) => s.suitePath === suitePath);
    if (item) {
      item.status = status;
      item.description = item.buildDescription();
      item.iconPath = new vscode.ThemeIcon(
        status === "running" ? "play-circle" : "circle-outline"
      );
      this._onDidChangeTreeData.fire(item);
    }
  }

  setMeta(suitePath: string, meta: SuiteMeta): void {
    this.metaByPath.set(suitePath, meta);
    const item = this.suites.find((s) => s.suitePath === suitePath);
    if (item) {
      item.meta = meta;
      item.description = item.buildDescription();
      this._onDidChangeTreeData.fire(item);
    }
  }

  getTreeItem(element: TreeNode): vscode.TreeItem {
    return element;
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
    return this.suites.find((suite) => path.resolve(suite.suitePath) === path.resolve(suitePath));
  }

  async getSuitesInFolder(folder: FolderNode): Promise<SuiteItem[]> {
    await this.scanIfNeeded();
    return collectSuites(folder);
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

    const folders = vscode.workspace.workspaceFolders;
    if (!folders || folders.length === 0) {
      if (version === this.scanVersion) {
        this.suites = suites;
        this.roots = roots;
        this.scanned = true;
      }
      return;
    }

    const xmlFiles = await vscode.workspace.findFiles(
      "**/*.xml",
      "{**/node_modules/**,**/target/**}"
    );

    const rootByFolder = new Map<string, FolderNode>();
    for (const ws of folders) {
      const root = new FolderNode(ws.name, ws.uri.fsPath, true);
      rootByFolder.set(ws.uri.fsPath, root);
      roots.push(root);
    }

    for (const file of xmlFiles) {
      const folder = folders
        .filter((candidate) => isPathInside(candidate.uri.fsPath, file.fsPath))
        .sort((a, b) => b.uri.fsPath.length - a.uri.fsPath.length)[0];
      if (!folder) continue;
      if (!(await isTestngSuite(file.fsPath))) continue;

      const rel = path.relative(folder.uri.fsPath, file.fsPath);
      const relDir = path.dirname(rel);
      const root = rootByFolder.get(folder.uri.fsPath);
      if (!root) continue;

      let parent = root;
      if (relDir && relDir !== ".") {
        const parts = relDir.split(path.sep);
        let currentPath = folder.uri.fsPath;
        for (const part of parts) {
          currentPath = path.join(currentPath, part);
          let child = parent.children.find(
            (c) => c instanceof FolderNode && c.fullPath === currentPath
          ) as FolderNode | undefined;
          if (!child) {
            child = new FolderNode(part, currentPath, false);
            parent.children.push(child);
          }
          parent = child;
        }
      }

      const status = this.statusByPath.get(file.fsPath) ?? "idle";
      const meta = this.metaByPath.get(file.fsPath) ?? {};
      const suite = new SuiteItem(
        path.basename(file.fsPath),
        file.fsPath,
        folder,
        status,
        meta
      );
      parent.children.push(suite);
      suites.push(suite);
    }

    sortTree(roots);
    if (version !== this.scanVersion) return;
    this.suites = suites;
    this.roots = roots;
    this.scanned = true;
  }

  findPomDir(suitePath: string, workspaceFolder: vscode.WorkspaceFolder): string {
    let current = path.dirname(suitePath);
    const root = workspaceFolder.uri.fsPath;

    while (true) {
      const pom = path.join(current, "pom.xml");
      if (fs.existsSync(pom)) {
        return current;
      }
      if (current.toLowerCase() === root.toLowerCase()) {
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

function isPathInside(parentPath: string, childPath: string): boolean {
  const relative = path.relative(parentPath, childPath);
  return (
    relative === "" ||
    (relative !== ".." &&
      !relative.startsWith(`..${path.sep}`) &&
      !path.isAbsolute(relative))
  );
}

function collectSuites(node: TreeNode): SuiteItem[] {
  if (node instanceof SuiteItem) {
    return [node];
  }

  const suites: SuiteItem[] = [];
  for (const child of node.children) {
    suites.push(...collectSuites(child));
  }
  return suites;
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
    const childFolders = node.children.filter(
      (c) => c instanceof FolderNode
    ) as FolderNode[];
    sortTree(childFolders);
  }
}

async function isTestngSuite(filePath: string): Promise<boolean> {
  try {
    const data = fs.readFileSync(filePath, "utf8");
    const head = data.slice(0, 16384);
    if (TESTNG_DOCTYPE_RE.test(head)) return true;

    // Accept suites without the optional TestNG DTD. Ignore XML prolog and
    // comments so only the document's first element can identify a suite.
    const withoutProlog = head
      .replace(/^\uFEFF/, "")
      .replace(/<!--[\s\S]*?-->/g, "")
      .replace(/<\?[\s\S]*?\?>/g, "")
      .replace(/<!DOCTYPE(?:[^>\[]|\[[\s\S]*?\])*?>/i, "");
    return /^\s*<suite(?:\s|>)/i.test(withoutProlog);
  } catch {
    return false;
  }
}
