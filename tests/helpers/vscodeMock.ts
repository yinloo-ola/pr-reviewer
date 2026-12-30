import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import * as path from 'node:path';

export interface MockOptions {
  withComments?: boolean;
  withDiffView?: boolean;
  withTreeVisibility?: boolean;
  withWalkthroughUi?: boolean;
  /** Offers cancellable progress; `state.cancelProgress()` presses Cancel. */
  withProgress?: boolean;
  initialTreeVisible?: boolean;
  appName?: string;
  initialWorkspaceState?: Record<string, unknown>;
  preopenedDocs?: Array<{ fsPath: string; text: string }>;
  onShowTextDocument?: () => void;
  /** Gives the context a working SecretStorage; pass a map to share it between two mocks. */
  secrets?: Map<string, string>;
}

export interface MockState {
  commands: Map<string, (...args: any[]) => any>;
  contexts: Map<string, any>;
  nextInfoButton?: string;
  nextWarningButton?: string;
  nextErrorButton?: string;
  treeProviders: Map<string, any>;
  createdTreeViews: Map<string, any>;
  configListeners: Array<(e: any) => any>;
  openedExternalUrls: string[];
  clipboardWrites: string[];
  codeLensProviders: any[];
  hoverProviders: any[];
  statusBarItems: any[];
  fileWatchers: Array<{
    pattern: any;
    disposed: boolean;
    fireCreate: () => void;
    fireChange: () => void;
    fireDelete: () => void;
  }>;
  decorationsByEditor: WeakMap<any, Map<any, any[]>>;
  createdDecorationTypes: any[];
  inputBoxQueue: Array<string | undefined>;
  /** Options of every input box shown, in order. */
  inputBoxes: any[];
  cancelProgress: () => void;
  /** Items of every quick pick shown, in order. */
  quickPicks: any[][];
  quickPickQueue: Array<(items: any[]) => any>;
  infoMessages: string[];
  warningMessages: string[];
  errorMessages: string[];
  activeTextEditor: any;
  visibleTextEditors: any[];
  openDocuments: Map<string, any>;
  onDidChangeActiveEditorListeners: Array<(e: any) => any>;
  onDidChangeVisibleEditorsListeners: Array<(e: any[]) => any>;
  textChangeListeners: Array<(e: any) => any>;
  settings: { global: Record<string, any>; workspace: Record<string, any> };
  commentController?: any;
  createdThreads: any[];
  diffCalls: Array<{ left: any; right: any; title: string; options?: any }>;
  registeredContentProviders: Map<string, any>;
  treeVisibilityListeners: Array<(e: { visible: boolean }) => any>;
  tabGroups: Array<{ activeTab?: { input: unknown } }>;
  tabChangeListeners: Array<(e?: any) => any>;
}

export function createMemoryMemento(delayMs = 0) {
  const storeMap = new Map<string, any>();
  return {
    storeMap,
    storage: {
      get: <T>(key: string, defaultValue: T): T => (storeMap.has(key) ? storeMap.get(key) : defaultValue),
      update: async (key: string, value: unknown) => {
        if (delayMs > 0) await new Promise((r) => setTimeout(r, delayMs));
        if (value === undefined) storeMap.delete(key);
        else storeMap.set(key, structuredClone(value));
      },
    },
  };
}

export function loadBundledExtension(vscodeMock: any, childProcessOverride?: unknown) {
  const bundlePath = path.resolve(import.meta.dir, '..', '..', 'dist', 'extension.js');
  const baseRequire = createRequire(bundlePath);
  const code = readFileSync(bundlePath, 'utf8');
  const mod = { exports: {} as any };
  const customRequire = (id: string) =>
    id === 'vscode' ? vscodeMock : id === 'node:child_process' && childProcessOverride ? childProcessOverride : baseRequire(id);
  new Function('exports', 'require', 'module', '__filename', '__dirname', code)(
    mod.exports,
    customRequire,
    mod,
    bundlePath,
    path.dirname(bundlePath)
  );
  return mod.exports;
}

export function createForkVscodeMock(workspaceRoot?: string, options: MockOptions = {}) {
  const state: MockState = {
    commands: new Map(),
    contexts: new Map(),
    treeProviders: new Map(),
    createdTreeViews: new Map(),
    configListeners: [],
    openedExternalUrls: [],
    clipboardWrites: [],
    codeLensProviders: [],
    hoverProviders: [],
    statusBarItems: [],
    fileWatchers: [],
    decorationsByEditor: new WeakMap(),
    createdDecorationTypes: [],
    inputBoxQueue: [],
    inputBoxes: [],
    cancelProgress: () => {},
    quickPicks: [],
    quickPickQueue: [],
    infoMessages: [],
    warningMessages: [],
    errorMessages: [],
    activeTextEditor: undefined,
    visibleTextEditors: [],
    openDocuments: new Map(),
    onDidChangeActiveEditorListeners: [],
    onDidChangeVisibleEditorsListeners: [],
    textChangeListeners: [],
    settings: { global: {}, workspace: {} },
    createdThreads: [],
    diffCalls: [],
    registeredContentProviders: new Map(),
    treeVisibilityListeners: [],
    tabGroups: [],
    tabChangeListeners: [],
  };

  class Position {
    constructor(
      public readonly line: number,
      public readonly character: number
    ) {}
  }

  class Range {
    public readonly start: Position;
    public readonly end: Position;
    constructor(startOrLine: Position | number, startCharOrEnd?: Position | number, endLine?: number, endChar?: number) {
      if (typeof startOrLine === 'number' && typeof startCharOrEnd === 'number') {
        this.start = new Position(startOrLine, startCharOrEnd);
        this.end = new Position(endLine ?? startOrLine, endChar ?? 0);
      } else {
        this.start = startOrLine as Position;
        this.end = startCharOrEnd as Position;
      }
    }
  }

  class Selection extends Range {
    public readonly anchor: Position;
    public readonly active: Position;
    constructor(anchorOrLine: Position | number, activeOrChar?: Position | number, endLine?: number, endChar?: number) {
      super(anchorOrLine, activeOrChar, endLine, endChar);
      this.anchor = this.start;
      this.active = this.end;
    }
  }

  class EventEmitter<T> {
    private listeners: Array<(e: T) => any> = [];
    readonly event = (listener: (e: T) => any) => {
      this.listeners.push(listener);
      return { dispose: () => {} };
    };
    fire(data: T) {
      for (const l of this.listeners) l(data);
    }
  }

  class TreeItem {
    public description?: string;
    public tooltip?: string;
    public iconPath?: any;
    public command?: any;
    public contextValue?: string;
    constructor(
      public readonly label: string,
      public readonly collapsibleState = 0
    ) {}
  }

  class ThemeIcon {
    constructor(
      public readonly id: string,
      public readonly color?: any
    ) {}
  }

  class ThemeColor {
    constructor(public readonly id: string) {}
  }

  class MarkdownString {
    constructor(public readonly value = '') {}
  }

  const Uri: any = {
    file: (fsPath: string) => ({ scheme: 'file', fsPath, path: fsPath.replace(/\\/g, '/') }),
    parse: (value: string) => ({ toString: () => value }),
  };
  if (options.withDiffView) {
    Uri.from = (parts: { scheme: string; path: string; query?: string }) => ({
      scheme: parts.scheme,
      path: parts.path,
      query: parts.query ?? '',
      fsPath: parts.path,
    });
  }

  function makeDocument(fsPath: string, text: string) {
    const doc = {
      uri: Uri.file(fsPath),
      text,
      get lineCount() {
        return doc.text.split('\n').length;
      },
      getText: () => doc.text,
      lineAt: (line: number) => ({ text: doc.text.split('\n')[line] ?? '' }),
    };
    return doc;
  }

  function makeEditor(doc: any) {
    const editor: any = {
      document: doc,
      selection: new Selection(0, 0, 0, 0),
      selections: [new Selection(0, 0, 0, 0)],
      revealedRanges: [] as any[],
      revealTypes: [] as any[],
      setDecorations(type: any, ranges: any[]) {
        let map = state.decorationsByEditor.get(editor);
        if (!map) {
          map = new Map();
          state.decorationsByEditor.set(editor, map);
        }
        map.set(type, ranges);
      },
      revealRange(range: any, type?: number) {
        editor.revealedRanges.push(range);
        editor.revealTypes.push(type);
      },
    };
    return editor;
  }

  for (const pre of options.preopenedDocs ?? []) {
    state.openDocuments.set(pre.fsPath, makeDocument(pre.fsPath, pre.text));
  }

  const vscodeMock: any = {
    Position,
    Range,
    Selection,
    EventEmitter,
    TreeItem,
    ThemeIcon,
    ThemeColor,
    MarkdownString,
    Uri,
    TreeItemCollapsibleState: { None: 0, Collapsed: 1, Expanded: 2 },
    OverviewRulerLane: { Left: 1, Center: 2, Right: 4, Full: 7 },
    TextEditorRevealType: { Default: 0, InCenter: 1, AtTop: 3 },
    ConfigurationTarget: { Global: 1, Workspace: 2, WorkspaceFolder: 3 },
    commands: {
      registerCommand(name: string, fn: (...args: any[]) => any) {
        state.commands.set(name, fn);
        return { dispose: () => state.commands.delete(name) };
      },
      executeCommand(name: string, ...args: any[]) {
        if (name === 'setContext') {
          state.contexts.set(args[0], args[1]);
          return Promise.resolve(undefined);
        }
        if (options.withDiffView && name === 'vscode.diff') {
          state.diffCalls.push({ left: args[0], right: args[1], title: args[2], options: args[3] });
          return Promise.resolve(undefined);
        }
        const fn = state.commands.get(name);
        if (!fn) throw new Error(`Command not registered: ${name}`);
        return fn(...args);
      },
    },
    window: {
      get activeTextEditor() {
        return state.activeTextEditor;
      },
      set activeTextEditor(editor: any) {
        state.activeTextEditor = editor;
      },
      get visibleTextEditors() {
        return state.visibleTextEditors;
      },
      createTextEditorDecorationType(opts: any) {
        const decType = { id: state.createdDecorationTypes.length, options: opts, dispose: () => {} };
        state.createdDecorationTypes.push(decType);
        return decType;
      },
      createTreeView(viewId: string, opts: { treeDataProvider: any }) {
        state.treeProviders.set(viewId, opts.treeDataProvider);
        const view: any = { options: opts, description: undefined, badge: undefined, dispose: () => {} };
        if (options.withTreeVisibility) {
          view.visible = options.initialTreeVisible ?? true;
          view.onDidChangeVisibility = (listener: (e: { visible: boolean }) => any) => {
            state.treeVisibilityListeners.push(listener);
            return { dispose: () => {} };
          };
          view.selection = [];
          view.revealed = [];
          view.reveal = async (element: any, revealOptions: any) => {
            view.revealed.push({ element, options: revealOptions });
          };
          view.setVisible = (visible: boolean) => {
            view.visible = visible;
            for (const listener of state.treeVisibilityListeners) listener({ visible });
          };
        }
        state.createdTreeViews.set(viewId, view);
        return view;
      },
      onDidChangeActiveTextEditor(listener: (e: any) => any) {
        state.onDidChangeActiveEditorListeners.push(listener);
        return { dispose: () => {} };
      },
      onDidChangeVisibleTextEditors(listener: (e: any[]) => any) {
        state.onDidChangeVisibleEditorsListeners.push(listener);
        return { dispose: () => {} };
      },
      async showTextDocument(doc: any) {
        options.onShowTextDocument?.();
        let editor = state.visibleTextEditors.find((e) => e.document.uri.fsPath === doc.uri.fsPath);
        if (!editor) {
          editor = makeEditor(doc);
          state.visibleTextEditors.push(editor);
        } else if (doc.uri?.scheme && doc.uri.scheme !== 'file') {
          editor.document = doc;
        }
        state.activeTextEditor = editor;
        for (const l of state.onDidChangeActiveEditorListeners) await l(editor);
        return editor;
      },
      async showInputBox(options?: any) {
        state.inputBoxes.push(options);
        return state.inputBoxQueue.shift();
      },
      async showQuickPick(items: any[]) {
        state.quickPicks.push(items);
        const picker = state.quickPickQueue.shift();
        return picker ? picker(items) : items[0];
      },
      showInformationMessage(msg: string) {
        state.infoMessages.push(msg);
        const choice = state.nextInfoButton;
        state.nextInfoButton = undefined;
        return Promise.resolve(choice);
      },
      showWarningMessage(msg: string) {
        state.warningMessages.push(msg);
        const choice = state.nextWarningButton;
        state.nextWarningButton = undefined;
        return Promise.resolve(choice);
      },
      showErrorMessage(msg: string) {
        state.errorMessages.push(msg);
        const choice = state.nextErrorButton;
        state.nextErrorButton = undefined;
        return Promise.resolve(choice);
      },
    },
    env: {
      ...(options.appName !== undefined ? { appName: options.appName } : {}),
      openExternal: async (uri: any) => {
        state.openedExternalUrls.push(String(uri));
        return true;
      },
      ...(options.withWalkthroughUi
        ? {
            clipboard: {
              writeText: async (text: string) => {
                state.clipboardWrites.push(text);
              },
            },
          }
        : {}),
    },
    workspace: {
      getConfiguration(section: string) {
        const full = (k: string) => `${section}.${k}`;
        return {
          get: (k: string, fallback?: any) =>
            state.settings.workspace[full(k)] ?? state.settings.global[full(k)] ?? fallback,
          inspect: (k: string) => ({
            key: full(k),
            globalValue: state.settings.global[full(k)],
            workspaceValue: state.settings.workspace[full(k)],
          }),
          update: async (k: string, value: any, target: number | boolean) => {
            const isGlobal = target === true || target === 1;
            state.settings[isGlobal ? 'global' : 'workspace'][full(k)] = value;
          },
        };
      },
      onDidChangeConfiguration(listener: (e: any) => any) {
        state.configListeners.push(listener);
        return { dispose: () => {} };
      },
      onDidChangeTextDocument(listener: (e: any) => any) {
        state.textChangeListeners.push(listener);
        return { dispose: () => {} };
      },
      workspaceFolders: workspaceRoot
        ? [{ uri: Uri.file(workspaceRoot), name: path.basename(workspaceRoot), index: 0 }]
        : [],
      get textDocuments() {
        return Array.from(state.openDocuments.values());
      },
      getWorkspaceFolder(uri: any) {
        if (workspaceRoot && uri.fsPath.startsWith(workspaceRoot)) {
          return { uri: Uri.file(workspaceRoot), name: path.basename(workspaceRoot), index: 0 };
        }
        return undefined;
      },
      asRelativePath(uriOrPath: any) {
        const fsPath = typeof uriOrPath === 'string' ? uriOrPath : uriOrPath.fsPath;
        return workspaceRoot ? path.relative(workspaceRoot, fsPath).replace(/\\/g, '/') : String(fsPath);
      },
      async openTextDocument(uriOrPath: any) {
        if (typeof uriOrPath === 'object' && uriOrPath?.scheme && uriOrPath.scheme !== 'file') {
          const provider = state.registeredContentProviders.get(uriOrPath.scheme);
          if (provider) {
            const text = await provider.provideTextDocumentContent(uriOrPath);
            const doc = {
              uri: uriOrPath,
              text,
              get lineCount() {
                return doc.text.split('\n').length;
              },
              getText: () => doc.text,
              lineAt: (line: number) => ({ text: doc.text.split('\n')[line] ?? '' }),
            };
            return doc;
          }
        }
        const fsPath = typeof uriOrPath === 'string' ? uriOrPath : uriOrPath.fsPath;
        const existing = state.openDocuments.get(fsPath);
        if (existing) return existing;
        const doc = makeDocument(fsPath, readFileSync(fsPath, 'utf8'));
        state.openDocuments.set(fsPath, doc);
        return doc;
      },
    },
  };

  if (options.withComments) {
    vscodeMock.CommentMode = { Editing: 0, Preview: 1 };
    vscodeMock.CommentThreadCollapsibleState = { Collapsed: 0, Expanded: 1 };
    vscodeMock.comments = {
      createCommentController() {
        return (state.commentController = {
          commentingRangeProvider: undefined,
          createCommentThread(uri: any, range: any, comments: any[]) {
            const thread = {
              uri,
              range,
              comments,
              canReply: true,
              disposed: false,
              dispose: () => {
                thread.comments = [];
                thread.disposed = true;
              },
            };
            state.createdThreads.push(thread);
            return thread;
          },
          dispose: () => {},
        });
      },
    };
  }

  if (options.withDiffView) {
    vscodeMock.workspace.registerTextDocumentContentProvider = (scheme: string, provider: any) => {
      state.registeredContentProviders.set(scheme, provider);
      return { dispose: () => {} };
    };
    vscodeMock.window.tabGroups = {
      get all() {
        return state.tabGroups;
      },
      onDidChangeTabs(listener: (e?: any) => any) {
        state.tabChangeListeners.push(listener);
        return { dispose: () => {} };
      },
    };
  }

  if (options.withWalkthroughUi) {
    vscodeMock.StatusBarAlignment = { Left: 1, Right: 2 };
    vscodeMock.CodeLens = class CodeLens {
      constructor(
        public readonly range: any,
        public readonly command?: any
      ) {}
    };
    vscodeMock.Hover = class Hover {
      constructor(public readonly contents: any) {}
    };
    vscodeMock.languages = {
      registerCodeLensProvider(_selector: any, provider: any) {
        state.codeLensProviders.push(provider);
        return { dispose: () => {} };
      },
      registerHoverProvider(_selector: any, provider: any) {
        state.hoverProviders.push(provider);
        return { dispose: () => {} };
      },
    };
    vscodeMock.window.createStatusBarItem = () => {
      const item = {
        text: '',
        tooltip: '',
        command: undefined as any,
        visible: false,
        disposed: false,
        show() {
          item.visible = true;
        },
        hide() {
          item.visible = false;
        },
        dispose() {
          item.visible = false;
          item.disposed = true;
        },
      };
      state.statusBarItems.push(item);
      return item;
    };
    vscodeMock.workspace.createFileSystemWatcher = (pattern: any) => {
      const onCreate: Array<() => void> = [];
      const onChange: Array<() => void> = [];
      const onDelete: Array<() => void> = [];
      const watcher = {
        pattern,
        disposed: false,
        onDidCreate: (fn: () => void) => {
          onCreate.push(fn);
          return { dispose: () => {} };
        },
        onDidChange: (fn: () => void) => {
          onChange.push(fn);
          return { dispose: () => {} };
        },
        onDidDelete: (fn: () => void) => {
          onDelete.push(fn);
          return { dispose: () => {} };
        },
        fireCreate: () => onCreate.forEach((fn) => fn()),
        fireChange: () => onChange.forEach((fn) => fn()),
        fireDelete: () => onDelete.forEach((fn) => fn()),
        dispose: () => {
          watcher.disposed = true;
        },
      };
      state.fileWatchers.push(watcher);
      return watcher;
    };
  }

  const { storeMap: workspaceStore, storage } = createMemoryMemento();
  for (const [k, v] of Object.entries(options.initialWorkspaceState ?? {})) {
    workspaceStore.set(k, structuredClone(v));
  }
  const { secrets } = options;
  const context = {
    subscriptions: [] as any[],
    workspaceState: storage,
    ...(secrets
      ? {
          secrets: {
            get: async (key: string) => secrets.get(key),
            store: async (key: string, value: string) => void secrets.set(key, value),
            delete: async (key: string) => void secrets.delete(key),
          },
        }
      : {}),
  };

  if (options.withProgress) {
    (vscodeMock as any).ProgressLocation = { Notification: 15 };
    (vscodeMock.window as any).withProgress = async (_options: any, task: any) => {
      const listeners: Array<() => void> = [];
      const token = {
        isCancellationRequested: false,
        onCancellationRequested: (listener: () => void) => {
          listeners.push(listener);
          return { dispose: () => {} };
        },
      };
      state.cancelProgress = () => {
        token.isCancellationRequested = true;
        for (const listener of listeners) listener();
      };
      return task({ report: () => {} }, token);
    };
  }

  return { vscodeMock, context, state, workspaceStore, makeDocument, makeEditor };
}
