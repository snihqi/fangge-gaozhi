/**
 * 冒烟测试：用极简的 vscode 桩真实执行 activate()
 * 目的：捕获「命令重复注册」「启动即抛错」这类会让整个扩展静默失效的问题。
 * 运行：npm run test:smoke（会先构建）
 */
const Module = require('module');
const path = require('path');

const disposables = [];
const events = [];
function disp() { return { dispose() {} }; }

class EventEmitter { constructor(){ this.event = () => disp(); } fire(){} dispose(){} }
class Range { constructor(a,b,c,d){ Object.assign(this,{a,b,c,d}); } }
class Position { constructor(l,c){ this.line=l; this.character=c; } }
class Uri {
  constructor(p){ this.fsPath=p; this.path=p; this.scheme='file'; }
  static file(p){ return new Uri(p); }
  static parse(p){ return new Uri(p); }
  static joinPath(u,...parts){ return new Uri(path.join(u.fsPath,...parts)); }
  toString(){ return 'file://'+this.fsPath; }
}
class TreeItem { constructor(label, state){ this.label=label; this.collapsibleState=state; } }
class MarkdownString { constructor(v){ this.value=v; } }
class ThemeIcon { constructor(id){ this.id=id; } }
class ThemeColor { constructor(id){ this.id=id; } }

const vscode = {
  EventEmitter, Range, Position, Uri, TreeItem, MarkdownString, ThemeIcon, ThemeColor,
  StatusBarAlignment: { Left: 1, Right: 2 },
  ViewColumn: { Active: -1, Beside: -2, One: 1 },
  TreeItemCollapsibleState: { None: 0, Collapsed: 1, Expanded: 2 },
  ConfigurationTarget: { Global: 1, Workspace: 2, WorkspaceFolder: 3 },
  TreeItemCheckboxState: { Checked: 1, Unchecked: 0 },
  UIKind: { Desktop: 1 },
  version: '1.85.0',
  commands: {
    _registered: new Map(),
    registerCommand(id, cb) {
      if (this._registered.has(id)) throw new Error(`command '${id}' already exists`);
      this._registered.set(id, cb);
      return disp();
    },
    executeCommand: async () => undefined,
    getCommands: async () => [],
  },
  window: {
    tabGroups: { onDidChangeTabs: () => disp(), onDidChangeTabGroups: () => disp(), all: [], activeTabGroup: { activeTab: undefined, tabs: [] } },
    createStatusBarItem: () => ({ text:'', tooltip:'', command:'', show(){}, hide(){}, dispose(){} }),
    createOutputChannel: () => ({ appendLine(){}, show(){}, dispose(){} }),
    createTreeView: () => ({ dispose(){}, onDidChangeSelection: () => disp(), onDidChangeVisibility: () => disp() }),
    registerTreeDataProvider: () => disp(),
    registerWebviewViewProvider: () => disp(),
    registerCustomEditorProvider: () => disp(),
    registerWebviewPanelSerializer: () => disp(),
    showInformationMessage: async () => undefined,
    showWarningMessage: async () => undefined,
    showErrorMessage: async () => undefined,
    showSaveDialog: async () => undefined,
    showOpenDialog: async () => undefined,
    showTextDocument: async () => ({ document: {} }),
    onDidChangeActiveTextEditor: () => disp(),
    onDidChangeVisibleTextEditors: () => disp(),
    activeTextEditor: undefined,
    visibleTextEditors: [],
    createWebviewPanel: () => ({ webview: { asWebviewUri: (u)=>u, onDidReceiveMessage: () => disp(), postMessage: async()=>true, cspSource:'', options:{} }, onDidDispose: () => disp(), onDidChangeViewState: () => disp(), reveal(){}, dispose(){}, title:'' }),
    setStatusBarMessage: () => disp(),
    createTextEditorDecorationType: () => ({ dispose(){} }),
  },
  workspace: {
    workspaceFolders: [{ uri: new Uri('/tmp/fake-workspace'), name: 'fake', index: 0 }],
    getConfiguration: () => ({ get: (k, d) => d, update: async () => undefined, inspect: () => undefined, has: () => false }),
    onDidChangeConfiguration: () => disp(),
    onDidChangeTextDocument: () => disp(),
    onDidChangeWorkspaceFolders: () => disp(),
    onDidSaveTextDocument: () => disp(),
    onDidCloseTextDocument: () => disp(),
    onDidOpenTextDocument: () => disp(),
    onDidRenameFiles: () => disp(),
    onDidDeleteFiles: () => disp(),
    onWillSaveTextDocument: () => disp(),
    createFileSystemWatcher: () => ({ onDidCreate: () => disp(), onDidChange: () => disp(), onDidDelete: () => disp(), dispose(){} }),
    openTextDocument: async () => ({ getText: () => '', fileName: '/tmp/x.txt', uri: new Uri('/tmp/x.txt'), version: 1, positionAt: () => new Position(0,0), languageId: 'plaintext', lineCount: 1 }),
    applyEdit: async () => true,
    fs: { readFile: async () => Buffer.from(''), writeFile: async () => undefined, stat: async () => ({}) },
    findFiles: async () => [],
    registerTextDocumentContentProvider: () => disp(),
    onDidChangeTextDocument: () => disp(),
    textDocuments: [],
    getWorkspaceFolder: () => ({ uri: new Uri('/tmp/fake-workspace'), name: 'fake', index: 0 }),
    asRelativePath: (p) => p,
  },
  extensions: { getExtension: () => undefined, all: [] },
  env: { clipboard: { writeText: async () => undefined, readText: async () => '' }, openExternal: async () => true },
  languages: { registerCodeActionsProvider: () => disp() },
  l10n: { t: (s) => s },
  tabGroups: { onDidChangeTabs: () => disp(), onDidChangeTabGroups: () => disp(), all: [], activeTabGroup: { activeTab: undefined, tabs: [] } },
  Disposable: class { constructor(fn){ this.fn = fn; } dispose(){ this.fn && this.fn(); } },
  CancellationTokenSource: class { constructor(){ this.token = { isCancellationRequested:false, onCancellationRequested: () => disp() }; } cancel(){} dispose(){} },
  WorkspaceEdit: class { replace(){} },
};

const origLoad = Module._load;
Module._load = function (request, parent, isMain) {
  if (request === 'vscode') return vscode;
  return origLoad.apply(this, arguments);
};

const ext = require(require('path').join(__dirname, '..', '..', 'dist', 'extension.js'));
const context = {
  subscriptions: [],
  extensionUri: Uri.file(require('path').join(__dirname, '..', '..')),
  globalStorageUri: Uri.file('/tmp/fake-storage'),
  workspaceState: { get: (k, d) => d, update: async () => undefined, keys: () => [] },
  globalState: { get: (k, d) => d, update: async () => undefined, keys: () => [] },
  extensionPath: require('path').join(__dirname, '..', '..'),
  secrets: { get: async () => undefined, store: async () => undefined },
};

(async () => {
  try {
    await ext.activate(context);
    console.log('✅ activate() 成功，注册命令', vscode.commands._registered.size, '个');
    const ids = [...vscode.commands._registered.keys()].sort();
    console.log(ids.join(', '));
  } catch (e) {
    console.error('❌ activate() 抛错:', e.message);
    process.exitCode = 1;
  }
})();
