// Minimal mock of the `vscode` API, enough to activate the extension outside VS Code.
// Requiring this file installs a module hook so `require("vscode")` returns the mock.
const Module = require("module");
const path = require("path");
const fs = require("fs");

class EventEmitter {
  constructor() {
    this.listeners = [];
    this.event = (fn) => {
      this.listeners.push(fn);
      return { dispose: () => {} };
    };
  }
  fire(value) {
    for (const fn of this.listeners) fn(value);
  }
  dispose() {}
}

class Uri {
  constructor(p) {
    this.fsPath = path.resolve(p);
    this.scheme = "file";
    this.path = this.fsPath;
  }
  static file(p) {
    return new Uri(p);
  }
  toString() {
    return "file://" + encodeURI(this.fsPath);
  }
}

class ThemeIcon {
  constructor(id, color) {
    this.id = id;
    this.color = color;
  }
}

class ThemeColor {
  constructor(id) {
    this.id = id;
  }
}

class MarkdownString {
  constructor(value = "") {
    this.value = value;
  }
  appendMarkdown(text) {
    this.value += text;
    return this;
  }
}

class TreeItem {
  constructor(label, collapsibleState) {
    this.label = label;
    this.collapsibleState = collapsibleState;
  }
}

function walk(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(p, out);
    else out.push(p);
  }
  return out;
}

/** Mutable state the tests inspect and drive. */
const env = {
  workspaceRoot: undefined,
  settings: {},
  contextKeys: {},
  commands: {},
  messages: [],
  outputs: {},
  statusBar: undefined,
  treeProvider: undefined,
  quickPickAnswer: undefined, // (items) => item
  configListeners: [],
  installedExtensions: new Set()
};

const DEFAULT_SETTINGS = {
  mavenHome: "",
  javaHome: "",
  testCategoryMode: "all",
  testCategory: "",
  headless: "default",
  mavenArgs: [],
  debugPort: 5005,
  useMavenWrapper: true,
  testCategoryProperty: "testCategory"
};

function reset(workspaceRoot) {
  env.workspaceRoot = workspaceRoot;
  env.settings = { ...DEFAULT_SETTINGS };
  env.contextKeys = {};
  env.commands = {};
  env.messages = [];
  env.outputs = {};
  env.statusBar = undefined;
  env.treeProvider = undefined;
  env.quickPickAnswer = undefined;
  env.configListeners = [];
  env.installedExtensions = new Set();
}

const notify = (kind) => (msg, ...items) => {
  env.messages.push({ kind, msg, items });
  return Promise.resolve(undefined);
};

const vscode = {
  EventEmitter,
  Uri,
  ThemeIcon,
  ThemeColor,
  MarkdownString,
  TreeItem,
  TreeItemCollapsibleState: { None: 0, Collapsed: 1, Expanded: 2 },
  StatusBarAlignment: { Left: 1, Right: 2 },
  ConfigurationTarget: { Global: 1, Workspace: 2, WorkspaceFolder: 3 },
  ProgressLocation: { SourceControl: 1, Window: 10, Notification: 15 },
  QuickPickItemKind: { Separator: -1, Default: 0 },
  window: {
    createOutputChannel: (name) => {
      const channel = {
        name,
        text: "",
        append(t) {
          this.text += t;
        },
        appendLine(t) {
          this.text += t + "\n";
        },
        clear() {
          this.text = "";
        },
        show() {},
        dispose() {}
      };
      env.outputs[name] = channel;
      return channel;
    },
    createStatusBarItem: () => {
      env.statusBar = {
        text: "",
        visible: false,
        show() {
          this.visible = true;
        },
        hide() {
          this.visible = false;
        },
        dispose() {}
      };
      return env.statusBar;
    },
    createTreeView: (_id, options) => {
      env.treeProvider = options.treeDataProvider;
      return { visible: true, message: undefined, dispose() {} };
    },
    showInformationMessage: notify("info"),
    showWarningMessage: notify("warn"),
    showErrorMessage: notify("error"),
    setStatusBarMessage: (msg) => {
      env.messages.push({ kind: "status", msg, items: [] });
      return { dispose() {} };
    },
    showQuickPick: async (items) =>
      env.quickPickAnswer ? env.quickPickAnswer(await items) : undefined,
    showInputBox: async () => undefined,
    withProgress: (_options, task) => task({ report() {} }),
    showTextDocument: async () => undefined,
    activeTextEditor: undefined
  },
  workspace: {
    get workspaceFolders() {
      if (!env.workspaceRoot) return undefined;
      return [{ name: path.basename(env.workspaceRoot), uri: Uri.file(env.workspaceRoot), index: 0 }];
    },
    getConfiguration: () => ({
      get: (key, fallback) => (env.settings[key] !== undefined ? env.settings[key] : fallback),
      update: async (key, value) => {
        env.settings[key] = value;
        const event = {
          affectsConfiguration: (s) => s === `testngRunner.${key}` || s === "testngRunner"
        };
        for (const fn of env.configListeners) fn(event);
      }
    }),
    onDidChangeConfiguration: (fn) => {
      env.configListeners.push(fn);
      return { dispose() {} };
    },
    onDidChangeWorkspaceFolders: () => ({ dispose() {} }),
    createFileSystemWatcher: () => ({
      onDidCreate() {},
      onDidDelete() {},
      onDidChange() {},
      dispose() {}
    }),
    // Supports the "**/*.<ext>" include and "{**/dir/**,...}" exclude globs the extension uses.
    findFiles: async (include, exclude) => {
      if (!env.workspaceRoot) return [];
      const ext = include.replace("**/*", "");
      const excludedDirs = (exclude.match(/\*\*\/([^/{},*]+)\/\*\*/g) || []).map(
        (s) => s.split("/")[1]
      );
      return walk(env.workspaceRoot)
        .filter((f) => f.endsWith(ext))
        .filter(
          (f) =>
            !path
              .relative(env.workspaceRoot, f)
              .split(path.sep)
              .some((part) => excludedDirs.includes(part))
        )
        .map((f) => Uri.file(f));
    },
    fs: { readFile: async (uri) => fs.readFileSync(uri.fsPath) },
    asRelativePath: (p) =>
      path.relative(env.workspaceRoot || "", typeof p === "string" ? p : p.fsPath),
    openTextDocument: async (p) => ({ uri: p })
  },
  commands: {
    registerCommand: (id, fn) => {
      env.commands[id] = fn;
      return { dispose() {} };
    },
    executeCommand: async (id, ...args) => {
      if (id === "setContext") {
        env.contextKeys[args[0]] = args[1];
        return undefined;
      }
      if (env.commands[id]) return env.commands[id](...args);
      return undefined;
    }
  },
  debug: {
    onDidTerminateDebugSession: () => ({ dispose() {} }),
    startDebugging: async () => true
  },
  extensions: {
    getExtension: (id) => (env.installedExtensions.has(id) ? { id } : undefined)
  }
};

const originalLoad = Module._load;
Module._load = function (request, ...rest) {
  if (request === "vscode") return vscode;
  return originalLoad.call(this, request, ...rest);
};

/** Creates an ExtensionContext backed by in-memory state and a temp storage dir. */
function createContext(storageDir) {
  const state = {};
  return {
    subscriptions: [],
    workspaceState: {
      get: (key) => state[key],
      update: async (key, value) => {
        state[key] = value;
      }
    },
    storageUri: Uri.file(storageDir),
    globalStorageUri: Uri.file(storageDir),
    state
  };
}

function disposeContext(context) {
  for (const d of context.subscriptions) {
    try {
      d.dispose();
    } catch {
      // ignore
    }
  }
  context.subscriptions.length = 0;
}

reset(undefined);

module.exports = { vscode, env, reset, createContext, disposeContext, Uri };
