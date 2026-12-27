/**
 * Extension Entrypoint (方格稿纸 - 原稿用紙エディタ)
 */

import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';

/** 构建时由 esbuild 注入（见 esbuild.js 的 define） */
declare const __APP_VERSION__: string;
import {
  buildWebviewHtml,
  GaozhiEditorProvider,
  readGaozhiConfigFromVscode,
} from './providers/gaozhiEditorProvider';
import { ManuscriptSidebarProvider } from './providers/manuscriptSidebarProvider';
import type { ManuscriptTarget } from './core/sidebarTypes';
import { StatusBarCounterProvider } from './providers/statusBarProvider';
import { WritingClockProvider } from './providers/writingClockProvider';
import { pickStatusUri } from './providers/statusTarget';
import { CompareHostToWebviewMessage, CompareWebviewToHostMessage } from './core/theme';
import { BackupSnapshot, BackupStore, matchesSavedFile } from './services/backupService';
import { generateManuscriptHtml } from './services/exportService';
import { toggleQuoteStyle } from './core/quoteMapping';
import { toggleBlankLines, toggleParagraphIndent } from './core/textTools';
import { computeMinimalEdit } from './core/textDiff';
import { filesInTreeOrder } from './core/manuscriptOrder';
import {
  disableGaozhiInFolder,
  EDITOR_VIEW_TYPE,
  GAOZHI_PROJECT_FILE,
  enableGaozhiInFolder,
  syncGaozhiAssociations,
  getOrderedManuscriptFiles,
  GaozhiProjectManifest,
  isFolderGaozhiEnabled,
  isIgnoredFolderName,
  isManuscriptTreePath,
  listManuscriptFolders,
  readManuscriptTree,
  readProjectManifest,
  writeProjectManifest,
} from './services/workspaceService';

const STATUS_UPDATE_DELAY_MS = 30;
const BACKUP_DELAY_MS = 1500;
const BACKUP_SCHEME = 'gaozhi-backup';

function getPrimaryWorkspaceRoot(): string | undefined {
  return vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Markdown 是否也交给稿纸接管（默认是；关闭后 .md 仍用普通编辑器） */
function includeMarkdownFiles(): boolean {
  return vscode.workspace.getConfiguration('gaozhi').get<boolean>('includeMarkdown') === true;
}

/**
 * 把已经用稿纸打开的 .md 标签页交回普通编辑器。
 * VS Code 重启会照上次的标签页恢复（viewType 记在会话状态里），
 * 只改 editorAssociations 并不会把已存在的稿纸标签换掉。
 */
async function releaseMarkdownTabs(): Promise<number> {
  if (includeMarkdownFiles()) {
    return 0;
  }
  const tabs = vscode.window.tabGroups.all.flatMap((group) => group.tabs);
  let released = 0;
  for (const tab of tabs) {
    const input = tab.input;
    if (input instanceof vscode.TabInputCustom && input.viewType === EDITOR_VIEW_TYPE) {
      if (!input.uri.fsPath.toLowerCase().endsWith('.md')) {
        continue;
      }
      await vscode.commands.executeCommand('vscode.openWith', input.uri, 'default');
      await vscode.window.tabGroups.close(tab, true);
      released += 1;
    }
  }
  return released;
}

function isManuscriptFileName(fileName: string): boolean {
  const ext = path.extname(fileName).toLowerCase();
  return ext === '.txt' || ext === '.md';
}

function isInsideFolder(filePath: string, folder: string): boolean {
  const rel = path.relative(folder, filePath);
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

/** 新建 / 重命名时检查跨平台（尤其 Windows）不允许的文件名 */
function invalidNameReason(name: string): string | undefined {
  if (/[<>:"|?*\x00-\x1f]/.test(name)) return '名字不能包含 < > : " | ? * 等字符';
  if (/[ .]$/.test(name)) return '名字结尾不能是空格或点';
  if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(name)) return '这个名字在 Windows 上不可用，请换一个';
  return undefined;
}

function readBackupSettings() {
  const cfg = vscode.workspace.getConfiguration('gaozhi.backup');
  const num = (v: unknown, fallback: number, min: number, max: number) =>
    Math.max(min, Math.min(max, typeof v === 'number' && Number.isFinite(v) ? Math.floor(v) : fallback));
  return {
    enabled: cfg.get('enabled') !== false,
    maxSnapshots: num(cfg.get('maxSnapshots'), 50, 1, 500),
    snapshotIntervalMs: num(cfg.get('intervalMinutes'), 5, 1, 120) * 60_000,
  };
}

function activeManuscript(
  provider?: GaozhiEditorProvider
): vscode.TextDocument | undefined {
  const document = provider?.getActiveDocument() ?? vscode.window.activeTextEditor?.document;
  if (!document) {
    void vscode.window.showWarningMessage('请先打开一篇稿子。');
  }
  return document;
}

async function writeManuscript(document: vscode.TextDocument, nextText: string): Promise<void> {
  const current = document.getText();
  if (current === nextText) return;
  const diff = computeMinimalEdit(current, nextText);
  if (!diff) return;
  const edit = new vscode.WorkspaceEdit();
  edit.replace(
    document.uri,
    new vscode.Range(document.positionAt(diff.start), document.positionAt(diff.end)),
    diff.text
  );
  await vscode.workspace.applyEdit(edit);
}

export function activate(context: vscode.ExtensionContext): void {
  const statusBar = new StatusBarCounterProvider();
  const writingClock = new WritingClockProvider(readGaozhiConfigFromVscode());
  let pomodoroStatusMessage: vscode.Disposable | undefined;
  const backupStore = new BackupStore(path.join(context.globalStorageUri.fsPath, 'backups'));

  /** 旧键下有自动备份就迁到新键；返回 false 表示目标已有备份（或读写失败），旧备份未迁移 */
  const moveBackupForPath = (oldUri: string, newUri: string, displayName: string): boolean => {
    try {
      if (backupStore.listSnapshots(oldUri).length === 0) return true;
      return backupStore.moveDocument(oldUri, newUri, displayName);
    } catch {
      return false;
    }
  };

  /** VS Code 资源管理器里改名 / 移动（文件或整个文件夹）时，把自动备份键一并迁到新路径 */
  const migrateBackupsForExternalRename = (oldUri: vscode.Uri, newUri: vscode.Uri, skipped: string[]): void => {
    let stat: fs.Stats | undefined;
    try {
      stat = fs.statSync(newUri.fsPath);
    } catch {
      return;
    }
    if (!stat?.isDirectory()) {
      if (!isManuscriptFileName(newUri.fsPath)) return;
      if (!moveBackupForPath(oldUri.toString(), newUri.toString(), path.basename(newUri.fsPath))) {
        skipped.push(path.basename(newUri.fsPath));
      }
      return;
    }
    const walk = (relDir: string): void => {
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(path.join(newUri.fsPath, relDir), { withFileTypes: true });
      } catch {
        return;
      }
      for (const ent of entries) {
        if (ent.name.startsWith('.')) continue;
        if (ent.isDirectory() && isIgnoredFolderName(ent.name)) continue;
        const rel = relDir ? `${relDir}/${ent.name}` : ent.name;
        if (ent.isDirectory()) {
          walk(rel);
        } else if (ent.isFile() && isManuscriptFileName(ent.name)) {
          const oldFile = vscode.Uri.file(path.join(oldUri.fsPath, rel)).toString();
          const newFile = vscode.Uri.file(path.join(newUri.fsPath, rel)).toString();
          if (!moveBackupForPath(oldFile, newFile, ent.name)) skipped.push(ent.name);
        }
      }
    };
    walk('');
  };

  const manuscriptSidebar = new ManuscriptSidebarProvider(
    getPrimaryWorkspaceRoot,
    context.extensionUri,
    (moves) => {
      const root = getPrimaryWorkspaceRoot();
      if (!root) return;
      const skipped: string[] = [];
      for (const { oldRel, newRel } of moves) {
        const oldUri = vscode.Uri.file(path.join(root, oldRel)).toString();
        const newUri = vscode.Uri.file(path.join(root, newRel)).toString();
        const newName = path.posix.basename(newRel);
        if (!moveBackupForPath(oldUri, newUri, newName)) skipped.push(newName);
      }
      if (skipped.length > 0) {
        void vscode.window.showWarningMessage(
          `目标位置已有自动备份，这些章节的旧备份没有迁移：${skipped.join('、')}`
        );
      }
    }
  );
  let folderEnabled = false;

  /** 当前活动标签页是否是稿纸编辑器（番茄钟只在稿纸页面显示） */
  const activeTabIsGaozhi = (): boolean => {
    const input = vscode.window.tabGroups.activeTabGroup?.activeTab?.input;
    return input instanceof vscode.TabInputCustom && input.viewType === EDITOR_VIEW_TYPE;
  };

  const syncFolderContext = () => {
    const root = getPrimaryWorkspaceRoot();
    folderEnabled = Boolean(root && isFolderGaozhiEnabled(root));
    void vscode.commands.executeCommand(
      'setContext',
      'gaozhi.isFolderEnabled',
      folderEnabled
    );
    statusBar.setFolderEnabled(folderEnabled);
    writingClock.setFolderEnabled(folderEnabled);
    writingClock.setPaperActive(activeTabIsGaozhi());
    manuscriptSidebar.requestRefresh();
  };

  /** 清单写入失败时给出明确提示，返回是否成功（调用方仍应刷新树 / 继续后续步骤） */
  const writeManifestSafely = (root: string, manifest: GaozhiProjectManifest, what: string): boolean => {
    try {
      writeProjectManifest(root, manifest);
      return true;
    } catch (err) {
      void vscode.window.showErrorMessage(
        `${what}，但写入 .gaozhi.json 失败：${errorMessage(err)}。请检查该文件是否只读或被占用；原稿内容不受影响。`
      );
      return false;
    }
  };

  // ── ステータスバー（入力のたびに全文を数え直さないよう間引く） ──
  let statusTimer: ReturnType<typeof setTimeout> | undefined;

  /**
   * 状态栏要显示哪篇稿子：以「当前活动标签页」为准，不看 activeTextEditor。
   * 点稿纸工具栏（比如横排按钮）时 activeTextEditor 可能被报成另一个文本编辑器，
   * 会造成状态栏显示别的稿子的字数。
   */
  const resolveStatusDocument = (): vscode.TextDocument | undefined => {
    const input = vscode.window.tabGroups.activeTabGroup?.activeTab?.input;
    // 正常文本标签也把自己的 uri 取出来：焦点落到终端/侧栏时 activeTextEditor 会变空，
    // 只靠它会把状态栏误判成「没有文档」而藏起来（1.0.3 是保持显示的）
    let tabUri: string | undefined;
    let customViewType: string | undefined;
    if (input instanceof vscode.TabInputCustom) {
      customViewType = input.viewType;
      tabUri = input.uri.toString();
    } else if (input instanceof vscode.TabInputText) {
      tabUri = input.uri.toString();
    } else if (input instanceof vscode.TabInputTextDiff) {
      tabUri = input.modified.toString();
    }
    const uri = pickStatusUri(
      {
        customViewType,
        tabUri,
        activeTextEditorUri: vscode.window.activeTextEditor?.document.uri.toString(),
      },
      EDITOR_VIEW_TYPE
    );
    if (!uri) return undefined;
    return vscode.workspace.textDocuments.find((doc) => doc.uri.toString() === uri);
  };

  const backupAdoptChecked = new Set<string>();
  const ensureBackupFollowed = (doc: vscode.TextDocument | undefined) => {
    if (!doc || doc.uri.scheme !== 'file' || !isManuscriptFileName(doc.fileName)) return;
    const root = getPrimaryWorkspaceRoot();
    if (!root) return;
    const uri = doc.uri.toString();
    if (backupAdoptChecked.has(uri) || !shouldBackup(doc) || !readBackupSettings().enabled) return;
    backupAdoptChecked.add(uri);
    try {
      backupStore.adoptOrphans(uri, path.basename(doc.fileName), doc.getText(), root);
    } catch {
      // 自动备份迁移失败不影响写作；下次打开还有机会
      backupAdoptChecked.delete(uri);
    }
  };

  const handleDocumentUpdated = () => {
    const paperActive = activeTabIsGaozhi();
    writingClock.setPaperActive(paperActive);
    if (paperActive && pomodoroStatusMessage) {
      pomodoroStatusMessage.dispose();
      pomodoroStatusMessage = undefined;
    }
    if (statusTimer) clearTimeout(statusTimer);
    statusTimer = setTimeout(() => {
      statusTimer = undefined;
      const cfg = readGaozhiConfigFromVscode();
      // 到点再按当前活动标签取文档，后台稿纸的改动/配置事件不能改写状态栏归属
      const current = resolveStatusDocument();
      ensureBackupFollowed(current);
      statusBar.updateForDocument(current, cfg.charsPerLine, cfg.linesPerPage);
      editorProvider.requestPageStatus();
    }, STATUS_UPDATE_DELAY_MS);
  };

  // ── 自動バックアップ ──
  let editorProvider: GaozhiEditorProvider;
  const backupTimers = new Map<string, ReturnType<typeof setTimeout>>();

  const shouldBackup = (doc: vscode.TextDocument): boolean => {
    if (doc.uri.scheme !== 'file' || !isManuscriptFileName(doc.fileName)) return false;
    if (editorProvider?.isOpenInGaozhi(doc)) return true;
    // .md 未交给稿纸时不做备份（避免给 markdown 笔记堆积旧版本）
    if (path.extname(doc.fileName).toLowerCase() === '.md' && !includeMarkdownFiles()) return false;
    const root = getPrimaryWorkspaceRoot();
    return Boolean(folderEnabled && root && isInsideFolder(doc.fileName, root));
  };

  const refreshForManuscript = (uri: vscode.Uri, structureChanged = false): void => {
    if (!folderEnabled || uri.scheme !== 'file') return;
    const root = getPrimaryWorkspaceRoot();
    if (!root || !isInsideFolder(uri.fsPath, root)) return;
    const relativePath = path.relative(root, uri.fsPath);
    if (!isManuscriptTreePath(relativePath, includeMarkdownFiles())) return;
    if (structureChanged) manuscriptSidebar.requestRefresh();
    else manuscriptSidebar.requestFileRefresh(relativePath.split(path.sep).join('/'));
  };

  const cancelScheduledBackup = (key: string): void => {
    const timer = backupTimers.get(key);
    if (timer) clearTimeout(timer);
    backupTimers.delete(key);
  };

  const backupNow = (doc: vscode.TextDocument, forceNewSnapshot = false) => {
    const key = doc.uri.toString();
    cancelScheduledBackup(key);
    const settings = readBackupSettings();
    if (!settings.enabled) return;
    const text = doc.getText();
    // 保存済みの内容は原稿ファイル自体に残っている。「保存しない」で閉じた際の revert で
    // 未保存の本文を持つ最新世代を上書きしないよう、ディスクと同じ内容は書き込まない。
    // ただし復元直前の退避（forceNewSnapshot）は、復元後に保存すると失われるため必ず書く。
    if (!forceNewSnapshot && matchesSavedFile(doc.fileName, text)) return;
    try {
      backupStore.write(key, path.basename(doc.fileName), text, { ...settings, forceNewSnapshot });
    } catch (err) {
      if (forceNewSnapshot) throw err;
      console.error('[方格稿纸] backup failed:', err);
    }
  };

  const scheduleBackup = (doc: vscode.TextDocument) => {
    if (!shouldBackup(doc) || !readBackupSettings().enabled) return;
    const key = doc.uri.toString();
    const timer = backupTimers.get(key);
    if (timer) clearTimeout(timer);
    backupTimers.set(key, setTimeout(() => backupNow(doc), BACKUP_DELAY_MS));
  };

  const flushAllBackups = () => {
    for (const doc of vscode.workspace.textDocuments) {
      if (backupTimers.has(doc.uri.toString())) backupNow(doc);
    }
    for (const key of backupTimers.keys()) cancelScheduledBackup(key);
  };

  // 差分表示用の読み取り専用文書（gaozhi-backup: スキーム）。
  // パスを .txt / .md で終わらせないことで、執筆フォルダーの editorAssociations（*.txt → 原稿用紙エディタ）が
  // 差分画面に適用されず、色付きのテキスト差分で表示されるようにする。
  //   /<key>/<作成時刻ms>   … バックアップ世代
  //   /current/<連番>        … 差分を開いた時点の原稿の内容（メモリ上に保持）
  // query には復元先の原稿 URI（target）と表示名（name）を持たせる。
  const currentTexts = new Map<string, string>();
  let currentSeq = 0;

  const readBackupContent = (uri: vscode.Uri): string => {
    const [dir, name] = uri.path.replace(/^\//, '').split('/');
    if (dir === 'current') {
      const text = currentTexts.get(name);
      if (text !== undefined) return text;
      throw new Error('差异视图中的原稿内容已关闭。');
    }
    return backupStore.readSnapshotVersion(dir, name);
  };
  const backupContentProvider: vscode.TextDocumentContentProvider = {
    provideTextDocumentContent: readBackupContent,
  };

  const diffQuery = (target: string, displayName: string) => new URLSearchParams({ target, name: displayName }).toString();

  const snapshotUri = (s: BackupSnapshot, target: string, displayName: string) =>
    vscode.Uri.from({ scheme: BACKUP_SCHEME, path: `/${s.key}/${path.basename(s.filePath, '.txt')}`, query: diffQuery(target, displayName) });

  const currentUri = (text: string, target: string, displayName: string) => {
    const id = String(++currentSeq);
    currentTexts.set(id, text);
    return vscode.Uri.from({ scheme: BACKUP_SCHEME, path: `/current/${id}`, query: diffQuery(target, displayName) });
  };

  /** 原稿をバックアップの内容に置き換える（Undo 可能。置き換え前の内容も新しい世代として退避する） */
  const restoreSnapshotText = async (target: vscode.Uri, text: string, displayName: string): Promise<boolean> => {
    const doc = await vscode.workspace.openTextDocument(target);
    backupNow(doc, true);
    const edit = new vscode.WorkspaceEdit();
    edit.replace(doc.uri, new vscode.Range(doc.positionAt(0), doc.positionAt(doc.getText().length)), text);
    if (!(await vscode.workspace.applyEdit(edit))) return false;
    void vscode.window.showInformationMessage(`已将「${displayName}」恢复为备份内容，请确认后保存。`);
    return true;
  };

  interface BackupDiffInfo {
    snapshot: vscode.Uri;
    target: vscode.Uri;
    displayName: string;
  }

  const diffInfoFrom = (snapshot: vscode.Uri): BackupDiffInfo | undefined => {
    const params = new URLSearchParams(snapshot.query);
    const target = params.get('target');
    if (!target || snapshot.path.split('/')[1] !== BackupStore.keyFor(target)) return undefined;
    try {
      const uri = vscode.Uri.parse(target, true);
      return { snapshot, target: uri, displayName: params.get('name') || path.basename(uri.path) };
    } catch {
      return undefined;
    }
  };

  /** アクティブなタブがバックアップとの差分なら、そのバックアップと復元先を返す */
  const activeBackupDiff = (): BackupDiffInfo | undefined => {
    const input = vscode.window.tabGroups.activeTabGroup.activeTab?.input;
    return input instanceof vscode.TabInputTextDiff && input.original.scheme === BACKUP_SCHEME
      ? diffInfoFrom(input.original)
      : undefined;
  };

  const syncBackupDiffContext = () => {
    void vscode.commands.executeCommand('setContext', 'gaozhi.backupDiffActive', Boolean(activeBackupDiff()));
  };

  const applyBackup = async (diff: BackupDiffInfo) => {
    const choice = await vscode.window.showWarningMessage(
      `确定要用左侧的备份内容替换「${diff.displayName}」的全文吗？（可用撤销 (Undo) 还原）`,
      { modal: true },
      '替换'
    );
    if (choice !== '替换') return;
    try {
      const left = vscode.workspace.textDocuments.find((doc) => doc.uri.toString() === diff.snapshot.toString());
      if (!left) throw new Error('备份差异视图已关闭，请重新打开后再恢复。');
      const text = left.getText();
      await restoreSnapshotText(diff.target, text, diff.displayName);
    } catch (err) {
      void vscode.window.showErrorMessage(`无法恢复备份：${errorMessage(err)}`);
    }
  };

  const applyBackupInDiff = async () => {
    const diff = activeBackupDiff();
    if (!diff) {
      void vscode.window.showWarningMessage('请先打开与备份的差异视图再执行。');
      return;
    }
    await applyBackup(diff);
  };

  /**
   * バックアップと現在の原稿を、原稿用紙2枚の並列表示で比較する。
   * 左右は連動してスクロールし、各ペインの「こちらを採用」で結果を確定する。
   */
  const openComparePanel = (info: { target: vscode.Uri; displayName: string; backupText: string; backupTime: number; currentText: string }) => {
    const panel = vscode.window.createWebviewPanel(
      'gaozhi.compare',
      `${info.displayName}（与备份比较）`,
      vscode.ViewColumn.Active,
      {
        enableScripts: true,
        retainContextWhenHidden: true,
        localResourceRoots: [
          vscode.Uri.joinPath(context.extensionUri, 'dist'),
          vscode.Uri.joinPath(context.extensionUri, 'assets'),
        ],
      }
    );
    panel.webview.html = buildWebviewHtml(panel.webview, context.extensionUri, 'compare.js', '与备份比较');
    const message: CompareHostToWebviewMessage = {
      type: 'INIT_COMPARE',
      config: readGaozhiConfigFromVscode(),
      fileName: info.displayName,
      left: {
        label: '备份',
        detail: new Date(info.backupTime).toLocaleString('ja-JP'),
        text: info.backupText,
        adoptLabel: '采用这一侧（备份）',
      },
      right: {
        label: '当前稿件',
        detail: '打开比较时的内容',
        text: info.currentText,
        adoptLabel: '采用这一侧（当前稿件）',
      },
    };
    panel.webview.onDidReceiveMessage(async (msg: CompareWebviewToHostMessage) => {
      if (!msg || typeof msg !== 'object') return;
      if (msg.type === 'COMPARE_READY') {
        void panel.webview.postMessage(message);
      } else if (msg.type === 'ADOPT' && (msg.side === 'left' || msg.side === 'right')) {
        if (msg.side === 'right') {
          panel.dispose();
          void vscode.window.showInformationMessage(`「${info.displayName}」保持当前内容，未作修改。`);
          return;
        }
        try {
          if (await restoreSnapshotText(info.target, info.backupText, info.displayName)) panel.dispose();
        } catch (err) {
          void vscode.window.showErrorMessage(`无法恢复备份：${errorMessage(err)}`);
        }
      }
    });
  };

  /** 当前活动稿件：优先活动标签页（含稿纸自定义编辑器），其次活动的普通编辑器 */
  const resolveActiveTreeDoc = (): vscode.TextDocument | undefined => {
    const input = vscode.window.tabGroups.activeTabGroup?.activeTab?.input;
    let uri: string | undefined;
    if (input instanceof vscode.TabInputCustom && input.viewType === EDITOR_VIEW_TYPE) {
      uri = input.uri.toString();
    } else if (input instanceof vscode.TabInputText && input.uri.scheme === 'file') {
      uri = input.uri.toString();
    }
    if (!uri) {
      const active = vscode.window.activeTextEditor?.document;
      if (active && active.uri.scheme === 'file') uri = active.uri.toString();
    }
    if (!uri) {
      const active = editorProvider?.getActiveDocument();
      return active && active.uri.scheme === 'file' && isManuscriptFileName(active.fileName)
        ? active
        : undefined;
    }
    const doc = vscode.workspace.textDocuments.find((d) => d.uri.toString() === uri);
    return doc && doc.uri.scheme === 'file' && isManuscriptFileName(doc.fileName) ? doc : undefined;
  };

  /** 让原稿树的选中项跟着当前活动稿件走（像 VS Code 资源管理器「自动定位当前文件」；不抢输入焦点） */
  let treeSelectionTimer: ReturnType<typeof setTimeout> | undefined;
  const syncTreeSelection = (): void => {
    if (!manuscriptSidebar.isVisible()) return;
    const doc = resolveActiveTreeDoc();
    const root = getPrimaryWorkspaceRoot();
    if (!doc || doc.uri.scheme !== 'file' || !root) return;
    const rel = path.relative(root, doc.uri.fsPath).split(path.sep).join('/');
    if (!rel || rel === '..' || rel.startsWith('../') || path.isAbsolute(rel)) return;
    if (rel.toLowerCase().endsWith('.md') && !includeMarkdownFiles()) return;
    const selection = manuscriptSidebar.getSelection();
    // 当前章节已在选中项里（含按住 ⌘ 多选）时不动选择，免得把用户的多选冲成单选
    if (selection.some((i) => i.kind === 'file' && i.relativePath === rel)) {
      return;
    }
    manuscriptSidebar.revealFile(rel);
  };
  manuscriptSidebar.onSelectionChanged = (selection) => {
    void vscode.commands.executeCommand(
      'setContext',
      'gaozhi.treeMultiSelected',
      selection.filter((i) => i.kind === 'file').length > 1
    );
  };
  manuscriptSidebar.onVisibilityChanged = (visible) => {
    if (visible) scheduleTreeSelectionSync();
  };
  const scheduleTreeSelectionSync = (): void => {
    if (treeSelectionTimer) clearTimeout(treeSelectionTimer);
    treeSelectionTimer = setTimeout(() => {
      treeSelectionTimer = undefined;
      syncTreeSelection();
    }, 60);
  };

  const restoreBackup = async () => {
    const activeDoc = editorProvider.getActiveDocument() ?? vscode.window.activeTextEditor?.document;
    let sourceUri = activeDoc?.uri.toString();
    let displayName = activeDoc ? path.basename(activeDoc.fileName) : '';
    let snapshots = sourceUri ? backupStore.listSnapshots(sourceUri) : [];

    if (snapshots.length === 0) {
      const entries = backupStore.listEntries();
      if (entries.length === 0) {
        void vscode.window.showInformationMessage('目前还没有可恢复的备份。');
        return;
      }
      const picked = await vscode.window.showQuickPick(
        entries.map((e) => ({
          label: `$(file) ${e.displayName}`,
          description: new Date(e.updatedAt).toLocaleString('ja-JP'),
          detail: e.sourceUri.startsWith('file:') ? vscode.Uri.parse(e.sourceUri).fsPath : e.sourceUri,
          entry: e,
        })),
        { title: '从备份恢复：选择稿件', matchOnDetail: true }
      );
      if (!picked) return;
      sourceUri = picked.entry.sourceUri;
      displayName = picked.entry.displayName;
      snapshots = backupStore.listSnapshotsByKey(picked.entry.key);
    }

    // 現在の原稿（開いていれば編集中の内容、閉じていればディスク上の内容）と同じ世代を見分けられるようにする
    let currentText: string | undefined;
    if (sourceUri) {
      const openDoc = vscode.workspace.textDocuments.find((d) => d.uri.toString() === sourceUri);
      if (openDoc) currentText = openDoc.getText();
      else {
        const uri = vscode.Uri.parse(sourceUri);
        try {
          if (uri.scheme === 'file') currentText = fs.readFileSync(uri.fsPath, 'utf-8');
        } catch {
          // 削除済みなど
        }
      }
    }

    const snapshotItems = snapshots.flatMap((s) => {
      let text: string;
      try {
        text = backupStore.readSnapshot(s);
      } catch {
        // 读取失败不能作为空稿件参与恢复，真正的空备份仍可选。
        return [];
      }
      const firstLine = text.split(/\r?\n/).find((l) => l.trim()) ?? '';
      return {
        label: `$(history) ${new Date(s.updatedAt).toLocaleString('ja-JP')}`,
        description: `${text.length.toLocaleString()} 字${text === currentText ? '（与当前稿件相同）' : ''}`,
        detail: firstLine.trim().slice(0, 60),
        snapshot: s,
        text,
      };
    });
    if (!snapshotItems.length) {
      void vscode.window.showWarningMessage('没有可读取的备份。');
      return;
    }
    if (snapshotItems.length !== snapshots.length) {
      void vscode.window.showWarningMessage('部分备份无法读取，已跳过这些版本。');
    }
    const pickedSnapshot = await vscode.window.showQuickPick(snapshotItems, {
      title: `从备份恢复：${displayName}（由新到旧）`,
    });
    if (!pickedSnapshot || !sourceUri) return;

    const target = vscode.Uri.parse(sourceUri);
    const targetExists = target.scheme === 'file' && fs.existsSync(target.fsPath);
    const actions = [
      ...(targetExists
        ? [
            { label: '$(book) 以稿纸形式比较并选择一侧', description: '左右联动滚动，标出有变化的段落', id: 'compare' as const },
            { label: '$(diff) 显示文本差异', id: 'diff' as const },
            { label: '$(discard) 将稿件恢复为此内容', description: '可用撤销 (Undo) 还原', id: 'restore' as const },
          ]
        : []),
      { label: '$(new-file) 在新的未保存标签页中打开', id: 'open' as const },
    ];
    const action = await vscode.window.showQuickPick(actions, { title: '选择备份操作' });
    if (!action) return;

    try {
      if (action.id === 'compare') {
        openComparePanel({
          target,
          displayName,
          backupText: pickedSnapshot.text,
          backupTime: pickedSnapshot.snapshot.updatedAt,
          currentText: currentText ?? '',
        });
      } else if (action.id === 'diff') {
        if (pickedSnapshot.text === currentText) {
          void vscode.window.showInformationMessage('此备份与当前稿件内容相同。选择更早的备份即可查看差异。');
          return;
        }
        const left = snapshotUri(pickedSnapshot.snapshot, sourceUri, displayName);
        await vscode.commands.executeCommand(
          'vscode.diff',
          left,
          currentUri(currentText ?? '', sourceUri, displayName),
          `${displayName}（备份 ↔ 当前）`
        );
        syncBackupDiffContext();
        const replace = '用此备份替换全文';
        const picked = await vscode.window.showInformationMessage(
          '左侧是备份，右侧是打开差异时的稿件内容。要还原全文，请点击此按钮或差异视图右上角的按钮；若只想还原部分内容，请从左侧复制所需片段。',
          replace
        );
        if (picked === replace) {
          const info = diffInfoFrom(left);
          if (info) await applyBackup(info);
        }
      } else if (action.id === 'restore') {
        await restoreSnapshotText(target, pickedSnapshot.text, displayName);
      } else {
        const doc = await vscode.workspace.openTextDocument({ content: pickedSnapshot.text, language: 'plaintext' });
        await vscode.window.showTextDocument(doc, { preview: false });
      }
    } catch (err) {
      void vscode.window.showErrorMessage(`无法恢复备份：${errorMessage(err)}`);
    }
  };

  // ── HTML 出力 ──
  /** 保存对话框允许改扩展名，路径也可能通过链接绕回原稿目录。 */
  const checkExportDestination = (destination: vscode.Uri, root?: string, source?: string): void => {
    if (destination.scheme !== 'file') return;
    const output = destination.fsPath;
    const stat = fs.lstatSync(output, { throwIfNoEntry: false });
    if (stat && (!stat.isFile() || stat.nlink > 1)) {
      throw new Error('请选择普通文件，避免通过链接覆盖原稿。');
    }
    const resolved = stat ? fs.realpathSync(output) : path.join(fs.realpathSync(path.dirname(output)), path.basename(output));
    if ((source && fs.existsSync(source) && resolved === fs.realpathSync(source)) ||
      (root && isInsideFolder(resolved, fs.realpathSync(root)) && isManuscriptFileName(resolved))) {
      throw new Error('导出位置与原稿冲突，请另选位置。');
    }
  };

  const writeExport = async (defaultPath: string, html: string, source?: string): Promise<string | undefined> => {
    const destination = await vscode.window.showSaveDialog({ defaultUri: vscode.Uri.file(defaultPath), filters: { HTML: ['html'] } });
    if (!destination) return undefined;
    try {
      checkExportDestination(destination, getPrimaryWorkspaceRoot(), source);
      await vscode.workspace.fs.writeFile(destination, Buffer.from(html, 'utf-8'));
    } catch (err) {
      void vscode.window.showErrorMessage(`无法导出排版 HTML：${errorMessage(err)}`);
      return undefined;
    }
    await vscode.env.openExternal(destination);
    return path.basename(destination.path);
  };

  // 导出用的字体：跟随编辑器里选的正文（霞鹜 / 远星），读成 data URI 内嵌进 HTML，
  // 读者机器没装字体也能正确显示
  const EXPORT_FONTS: Record<string, { file: string; family: string }> = {
    wenkai: { file: 'gaozhi-wenkai-mono-gb.woff2', family: 'Gaozhi WenKai Mono' },
    lakeus: { file: 'lakeus-851.woff2', family: 'Gaozhi Lakeus 851' },
  };
  const fontCache = new Map<string, string | undefined>();

  const exportFontOptions = (
    cfg: ReturnType<typeof readGaozhiConfigFromVscode>
  ): { fontDataUri?: string; fontFamily?: string } => {
    if (!vscode.workspace.getConfiguration('gaozhi').get<boolean>('exportEmbedFont', true)) {
      return {};
    }
    const key = cfg.bodyFont === 'lakeus' ? 'lakeus' : 'wenkai';
    if (!fontCache.has(key)) {
      try {
        const spec = EXPORT_FONTS[key];
        const fontPath = path.join(context.extensionUri.fsPath, 'assets', 'fonts', spec.file);
        fontCache.set(key, `data:font/woff2;base64,${fs.readFileSync(fontPath).toString('base64')}`);
      } catch {
        fontCache.set(key, undefined); // 读不到就退回系统字体栈，不让导出失败
      }
    }
    const fontDataUri = fontCache.get(key);
    return fontDataUri ? { fontDataUri, fontFamily: EXPORT_FONTS[key].family } : {};
  };

  const exportSingleDocument = async (doc: vscode.TextDocument) => {
    const cfg = readGaozhiConfigFromVscode();
    const title = path.basename(doc.fileName, path.extname(doc.fileName));
    const html = generateManuscriptHtml(title, doc.getText(), cfg, {
      ...exportFontOptions(cfg),
      version: __APP_VERSION__,
    });
    const name = await writeExport(`${doc.fileName}.gaozhi.html`, html, doc.fileName);
    if (name) {
      void vscode.window.showInformationMessage(
        `已导出排版 HTML：${name}（可在浏览器中用打印功能另存为 PDF）`
      );
    }
  };

  const readManuscripts = (root: string, files: readonly string[]): string[] | undefined => {
    const openByPath = new Map(
      vscode.workspace.textDocuments
        .filter((doc) => doc.uri.scheme === 'file')
        .map((doc) => [doc.uri.fsPath, doc])
    );
    const texts: string[] = [];
    for (const rel of files) {
      const full = path.join(root, rel);
      try {
        const text = openByPath.get(full)?.getText() ?? fs.readFileSync(full, 'utf-8');
        texts.push(text.replace(/\r\n/g, '\n'));
      } catch (err) {
        void vscode.window.showErrorMessage(`无法读取稿件「${rel}」：${errorMessage(err)}`);
        return undefined;
      }
    }
    return texts;
  };

  const exportCombinedProject = async () => {
    const root = getPrimaryWorkspaceRoot();
    if (!root) {
      void vscode.window.showWarningMessage('请先将文件夹作为工作区打开后再执行。');
      return;
    }
    const files = filesInTreeOrder(getOrderedManuscriptFiles(root, includeMarkdownFiles()));
    if (files.length === 0) {
      void vscode.window.showWarningMessage(
        '未找到可导出的稿件文件（.txt / .md）。'
      );
      return;
    }
    const manifest = readProjectManifest(root);
    const texts = readManuscripts(root, files);
    if (!texts) return;
    const combinedText = texts.filter((text) => text.length > 0).join('\n\n');

    const cfg = readGaozhiConfigFromVscode();
    const html = generateManuscriptHtml(manifest.title, combinedText, cfg, {
      ...exportFontOptions(cfg),
      version: __APP_VERSION__,
    });
    const safeTitle = manifest.title.replace(/[\\/:*?\"<>|\x00-\x1f]/g, '_').replace(/^\.+$/, '_').trim() || 'manuscript';
    const name = await writeExport(path.join(root, `${safeTitle}.combined.gaozhi.html`), html);
    if (name) {
      void vscode.window.showInformationMessage(
        `已导出合并全部 ${files.length} 篇的排版 HTML：${name}`
      );
    }
  };

  // ── 原稿树：新建章节 / 文件夹、合并、合并导出文本 ──
  // 命令也可能由其他扩展直接调用。只接受原稿树中仍然有效的项目。
  const treeCommand = (run: (item?: ManuscriptTarget) => Promise<void>) => (item?: unknown) => {
    if (item !== undefined && !manuscriptSidebar.isCurrentTarget(item)) return;
    return run(item);
  };

  const checkTreeDirectory = (dir: string): boolean => {
    if (!dir || manuscriptSidebar.isCurrentTarget({ kind: 'folder', folderPath: dir })) return true;
    void vscode.window.showWarningMessage('目标目录已变化，请刷新原稿树后重试。');
    return false;
  };

  const resolveTreeDir = (item?: ManuscriptTarget): string => {
    const selection = manuscriptSidebar.getSelection();
    const source = item ?? (selection.length === 1 ? selection[0] : undefined);
    if (source?.kind === 'folder' && source.folderPath) return source.folderPath;
    if (source?.kind === 'file' && source.relativePath) {
      const dir = path.posix.dirname(source.relativePath);
      return dir === '.' ? '' : dir;
    }
    return '';
  };

  const openManuscriptInGaozhi = async (filePath: string): Promise<void> => {
    const uri = vscode.Uri.file(filePath);
    try {
      await vscode.commands.executeCommand('vscode.openWith', uri, EDITOR_VIEW_TYPE);
    } catch {
      await vscode.commands.executeCommand('vscode.open', uri);
    }
  };

  const normalizeNewManuscript = (
    input: string,
    root: string,
    dir: string,
    includeMd: boolean
  ): { relPath: string; abs: string } | string => {
    const trimmed = input.trim();
    if (!trimmed) return '文件名不能为空';
    if (/[\\/]/.test(trimmed)) return '只填文件名，不含文件夹（先选中卷再新建）';
    if (trimmed.startsWith('.')) return '文件名不能以点开头';
    const badName = invalidNameReason(trimmed);
    if (badName) return badName;
    let name = trimmed;
    const ext = path.extname(name).toLowerCase();
    if (!ext) name = `${name}${includeMd ? '.md' : '.txt'}`;
    else if (ext !== '.md' && ext !== '.txt') return '只支持 .md 或 .txt 稿件';
    else if (ext === '.md' && !includeMd) return '当前设置不接收 .md，请用 .txt';
    if (!isManuscriptTreePath(name, includeMd)) return '这个文件名会被原稿树跳过，请换一个名字';
    const relPath = dir ? `${dir}/${name}` : name;
    if (fs.existsSync(path.join(root, relPath))) return `已存在「${relPath}」`;
    return { relPath, abs: path.join(root, relPath) };
  };

  const createManuscriptFile = async (
    item?: ManuscriptTarget,
    insertAfterRel?: string
  ): Promise<void> => {
    const root = getPrimaryWorkspaceRoot();
    if (!root) {
      void vscode.window.showWarningMessage('请先打开写作文件夹。');
      return;
    }
    const dir = resolveTreeDir(item);
    const includeMd = includeMarkdownFiles();
    const input = await vscode.window.showInputBox({
      title: `新建章节${dir ? ` · ${dir}` : ''}`,
      prompt: insertAfterRel
        ? `文件名（会排在「${path.posix.basename(insertAfterRel)}」下方；.md 或 .txt，可省略扩展名）`
        : '文件名（.md 或 .txt，可省略扩展名）',
      value: includeMd ? '新章节.md' : '新章节.txt',
      validateInput: (value) => {
        const result = normalizeNewManuscript(value.trim(), root, dir, includeMd);
        return typeof result === 'string' ? result : undefined;
      },
    });
    if (input === undefined || root !== getPrimaryWorkspaceRoot()) return;
    // 输入框打开期间文件可能被改名/移动/删除：确认时重新核对目录与锚点
    if (!checkTreeDirectory(dir)) return;
    if (insertAfterRel) {
      const anchorDir = path.posix.dirname(insertAfterRel);
      const anchorExists = manuscriptSidebar.isCurrentTarget({ kind: 'file', relativePath: insertAfterRel });
      if (!anchorExists || (anchorDir === '.' ? '' : anchorDir) !== dir) {
        void vscode.window.showWarningMessage('作为锚点的章节已不存在或已移动，请重新选择位置再新建。');
        return;
      }
    }
    const normalized = normalizeNewManuscript(input, root, dir, includeMd);
    if (typeof normalized === 'string') {
      void vscode.window.showWarningMessage(normalized);
      return;
    }
    try {
      fs.writeFileSync(normalized.abs, '', { encoding: 'utf-8', flag: 'wx' });
    } catch (err) {
      void vscode.window.showErrorMessage(`无法新建章节：${errorMessage(err)}`);
      return;
    }
    const manifest = readProjectManifest(root);
    if (!manifest.unreadable) {
      const { manifestFiles } = readManuscriptTree(root, includeMd, manifest);
      const files = manifestFiles.filter((rel) => rel !== normalized.relPath);
      let insertAt = files.length;
      const anchor = insertAfterRel ? files.indexOf(insertAfterRel) : -1;
      if (anchor >= 0) {
        insertAt = anchor + 1;
      } else if (dir) {
        let last = -1;
        files.forEach((rel, index) => {
          if (rel.startsWith(`${dir}/`)) last = index;
        });
        if (last >= 0) insertAt = last + 1;
      }
      files.splice(insertAt, 0, normalized.relPath);
      manifest.files = files;
      writeManifestSafely(root, manifest, `章节「${normalized.relPath}」已创建`);
    }
    manuscriptSidebar.refresh();
    await openManuscriptInGaozhi(normalized.abs);
  };

  const createManuscriptFileBelow = async (item?: ManuscriptTarget): Promise<void> => {
    const root = getPrimaryWorkspaceRoot();
    if (!root) {
      void vscode.window.showWarningMessage('请先打开写作文件夹。');
      return;
    }
    const selection = manuscriptSidebar.getSelection();
    const target =
      item?.kind === 'file'
        ? item
        : selection.length === 1 && selection[0].kind === 'file'
          ? selection[0]
          : undefined;
    if (!target?.relativePath) {
      void vscode.window.showWarningMessage('请在原稿树里选中一个章节，再在它下方新建章节。');
      return;
    }
    await createManuscriptFile(target, target.relativePath);
  };

  const createManuscriptFolder = async (item?: ManuscriptTarget): Promise<void> => {
    const root = getPrimaryWorkspaceRoot();
    if (!root) {
      void vscode.window.showWarningMessage('请先打开写作文件夹。');
      return;
    }
    const parent = resolveTreeDir(item);
    const input = await vscode.window.showInputBox({
      title: `新建文件夹${parent ? ` · ${parent}` : ''}`,
      prompt: '文件夹名（如：第三卷）',
      value: '新文件夹',
      validateInput: (value) => {
        const name = value.trim();
        if (!name) return '名字不能为空';
        if (/[\\/]/.test(name)) return '不含斜杠';
        if (name.startsWith('.')) return '不能以点开头';
        const badName = invalidNameReason(name);
        if (badName) return badName;
        if (isIgnoredFolderName(name)) return `「${name}」会被原稿树当成系统/文档目录跳过，请换一个名字`;
        if (fs.existsSync(path.join(root, parent, name))) return `已有同名文件夹或文件「${name}」`;
        return undefined;
      },
    });
    if (input === undefined || root !== getPrimaryWorkspaceRoot()) return;
    if (!checkTreeDirectory(parent)) return;
    const name = input.trim();
    try {
      fs.mkdirSync(path.join(root, parent, name));
    } catch (err) {
      void vscode.window.showErrorMessage(`无法新建文件夹：${errorMessage(err)}`);
      return;
    }
    manuscriptSidebar.refresh();
  };

  const mergeSelectedManuscripts = async (): Promise<void> => {
    const root = getPrimaryWorkspaceRoot();
    if (!root) return;
    if (readProjectManifest(root).unreadable) {
      void vscode.window.showWarningMessage('.gaozhi.json 格式有误，未合并；请先修正该文件。');
      return;
    }
    const selected = manuscriptSidebar
      .getSelection()
      .filter((i): i is Extract<ManuscriptTarget, { kind: 'file' }> => i.kind === 'file');
    if (selected.length < 2) {
      void vscode.window.showWarningMessage(`请在原稿树里按住 ${process.platform === 'darwin' ? '⌘' : 'Ctrl'} 选中至少两章再合并。`);
      return;
    }
    const includeMd = includeMarkdownFiles();
    const selectedSet = new Set(selected.map((i) => i.relativePath));
    const ordered = getOrderedManuscriptFiles(root, includeMd);
    const picked = filesInTreeOrder(ordered).filter((rel) => selectedSet.has(rel));
    if (picked.length < 2) {
      void vscode.window.showWarningMessage('选中的章节不存在或少于两章。');
      return;
    }
    const dirs = new Set(picked.map((rel) => path.posix.dirname(rel)));
    const targetDir = dirs.size === 1 && !dirs.has('.') ? [...dirs][0] : '';
    const preferredExt = picked.some((rel) => rel.toLowerCase().endsWith('.md')) && includeMd ? '.md' : '.txt';
    const input = await vscode.window.showInputBox({
      title: `合并 ${picked.length} 章`,
      prompt: '新文件名（原章节保留不动）',
      value: `合并${preferredExt}`,
      validateInput: (value) => {
        const result = normalizeNewManuscript(value.trim(), root, targetDir, includeMd);
        return typeof result === 'string' ? result : undefined;
      },
    });
    if (input === undefined || root !== getPrimaryWorkspaceRoot()) return;
    const normalized = normalizeNewManuscript(input, root, targetDir, includeMd);
    if (typeof normalized === 'string') {
      void vscode.window.showWarningMessage(normalized);
      return;
    }
    const manifest = readProjectManifest(root);
    if (manifest.unreadable) {
      void vscode.window.showWarningMessage('.gaozhi.json 格式有误，未合并；请先修正该文件。');
      return;
    }
    if (!picked.every((relativePath) => manuscriptSidebar.isCurrentTarget({ kind: 'file', relativePath }))) {
      void vscode.window.showWarningMessage('所选章节已变化，请刷新原稿树后重新合并。');
      return;
    }
    const texts = readManuscripts(root, picked);
    if (!texts) return;
    try {
      fs.writeFileSync(normalized.abs, texts.join('\n\n'), { encoding: 'utf-8', flag: 'wx' });
    } catch (err) {
      void vscode.window.showErrorMessage(`无法写入合并文件：${errorMessage(err)}`);
      return;
    }
    const { manifestFiles } = readManuscriptTree(root, includeMd, manifest);
    const files = manifestFiles.filter((rel) => rel !== normalized.relPath);
    const after = files.indexOf(picked[picked.length - 1]);
    if (after >= 0) files.splice(after + 1, 0, normalized.relPath);
    else files.push(normalized.relPath);
    manifest.files = files;
    const manifestOk = writeManifestSafely(root, manifest, `合并文件「${normalized.relPath}」已写入`);
    manuscriptSidebar.refresh();
    await openManuscriptInGaozhi(normalized.abs);
    if (manifestOk) {
      void vscode.window.showInformationMessage(`已合并 ${picked.length} 章为「${normalized.relPath}」，原文件保留。`);
    }
  };

  const exportMergedText = async (folderDir?: string): Promise<void> => {
    const root = getPrimaryWorkspaceRoot();
    if (!root) {
      void vscode.window.showWarningMessage('请先打开写作文件夹。');
      return;
    }
    let scope = folderDir;
    if (scope === undefined) {
      const folders = listManuscriptFolders(root);
      const picked = await vscode.window.showQuickPick(
        [
          { label: '$(book) 全书', description: '所有章节按稿序合并', folder: '' },
          ...folders.map((f) => ({ label: `$(folder) ${f}`, description: '这个文件夹里的章节', folder: f })),
        ],
        { title: '合并导出：选择要导出的范围' }
      );
      if (!picked) return;
      scope = picked.folder;
    }
    const includeMd = includeMarkdownFiles();
    const all = filesInTreeOrder(getOrderedManuscriptFiles(root, includeMd));
    const files = scope ? all.filter((rel) => rel.startsWith(`${scope}/`)) : all;
    if (files.length === 0) {
      void vscode.window.showWarningMessage(scope ? `「${scope}」里还没有章节。` : '还没有可导出的章节。');
      return;
    }
    const format = await vscode.window.showQuickPick(
      [
        { label: 'Markdown', description: '.md', ext: '.md' as const },
        { label: '纯文本', description: '.txt', ext: '.txt' as const },
      ],
      { title: '合并导出：选择格式' }
    );
    if (!format) return;
    const manifest = readProjectManifest(root);
    const base = (scope ? path.posix.basename(scope) : manifest.title || path.basename(root))
      .replace(/[\\/:*?"<>|\x00-\x1f]/g, '_')
      .replace(/^\.+$/, '_')
      .trim() || 'export';
    const destination = await vscode.window.showSaveDialog({
      title: '保存合并导出的文本',
      defaultUri: vscode.Uri.file(path.join(root, '..', `${base}${format.ext}`)),
      filters: format.ext === '.md' ? { Markdown: ['md'] } : { 文本: ['txt'] },
      saveLabel: '导出',
    });
    if (!destination) return;
    if (isInsideFolder(destination.fsPath, root) && isManuscriptFileName(destination.fsPath)) {
      void vscode.window.showWarningMessage('导出文件请保存到写作文件夹之外，放到里面会被原稿树当成新章节。');
      return;
    }
    const texts = readManuscripts(root, files);
    if (!texts) return;
    const output = texts.filter((text) => text.length > 0).join('\n\n');
    try {
      checkExportDestination(destination, root);
      await vscode.workspace.fs.writeFile(destination, Buffer.from(`${output}\n`, 'utf-8'));
    } catch (err) {
      void vscode.window.showErrorMessage(`无法导出：${errorMessage(err)}`);
      return;
    }
    void vscode.window.showInformationMessage(`已合并导出 ${files.length} 章：${path.basename(destination.fsPath)}`);
  };

  const sameTreeTarget = (a: ManuscriptTarget, b: ManuscriptTarget): boolean => {
    if (a.kind === 'file' && b.kind === 'file') return a.relativePath === b.relativePath;
    if (a.kind === 'folder' && b.kind === 'folder') return a.folderPath === b.folderPath;
    return false;
  };

  const treeTargets = (item?: ManuscriptTarget): ManuscriptTarget[] => {
    const selectable = (i: ManuscriptTarget) => i.kind === 'file' || i.kind === 'folder';
    const selection = manuscriptSidebar.getSelection().filter(selectable);
    if (selection.length > 0 && (!item || selection.some((t) => sameTreeTarget(t, item)))) return selection;
    if (item && selectable(item)) return [item];
    return selection;
  };

  const targetPathOf = (root: string, item: ManuscriptTarget): string => {
    const rel = item.kind === 'file' ? item.relativePath : item.folderPath;
    return path.join(root, rel ?? '');
  };

  const openTreeItem = async (item?: ManuscriptTarget): Promise<void> => {
    const root = getPrimaryWorkspaceRoot();
    if (!root) return;
    const target = item?.kind === 'file' ? item : (manuscriptSidebar.getSelection()).find((i) => i.kind === 'file');
    if (!target?.relativePath) return;
    await openManuscriptInGaozhi(path.join(root, target.relativePath));
  };

  const revealTreeItemInOS = async (item?: ManuscriptTarget): Promise<void> => {
    const root = getPrimaryWorkspaceRoot();
    if (!root) return;
    const targets = treeTargets(item);
    if (targets.length === 0) {
      void vscode.window.showWarningMessage('请先在原稿树里选中章节或文件夹。');
      return;
    }
    try {
      await vscode.commands.executeCommand('revealFileInOS', vscode.Uri.file(targetPathOf(root, targets[0])));
    } catch (err) {
      void vscode.window.showErrorMessage(`无法在文件管理器中显示：${errorMessage(err)}`);
    }
  };

  const copyTreeItemPath = async (item?: ManuscriptTarget): Promise<void> => {
    const root = getPrimaryWorkspaceRoot();
    if (!root) return;
    const targets = treeTargets(item);
    if (targets.length === 0) return;
    const text = targets.map((t) => targetPathOf(root, t)).join('\n');
    await vscode.env.clipboard.writeText(text);
    void vscode.window.showInformationMessage(targets.length === 1 ? '已复制路径。' : `已复制 ${targets.length} 个路径。`);
  };

  const renameTreeItem = async (item?: ManuscriptTarget): Promise<void> => {
    const root = getPrimaryWorkspaceRoot();
    if (!root) return;
    const selection = (manuscriptSidebar.getSelection()).filter((i) => i.kind === 'file' || i.kind === 'folder');
    const target =
      item && (item.kind === 'file' || item.kind === 'folder')
        ? item
        : selection.length === 1
          ? selection[0]
          : undefined;
    if (!target) {
      void vscode.window.showWarningMessage('请在原稿树里选中一个章节或文件夹（一次改一个）。');
      return;
    }
    if (readProjectManifest(root).unreadable) {
      void vscode.window.showWarningMessage('.gaozhi.json 格式有误，未重命名；请先修正该文件。');
      return;
    }
    const isFolder = target.kind === 'folder';
    const oldRel = isFolder ? target.folderPath! : target.relativePath!;
    const oldName = path.posix.basename(oldRel);
    const parentDir = path.posix.dirname(oldRel);
    const parent = parentDir === '.' ? '' : parentDir;
    const oldAbs = path.join(root, oldRel);

    const input = await vscode.window.showInputBox({
      title: `重命名${isFolder ? '文件夹' : '章节'}`,
      prompt: isFolder ? '新的文件夹名' : '新的文件名（可省略扩展名）',
      value: oldName,
      validateInput: (value) => {
        const trimmed = value.trim();
        if (!trimmed) return '名字不能为空';
        if (/[\\/]/.test(trimmed)) return '只填名字，不含斜杠';
        if (trimmed.startsWith('.')) return '不能以点开头';
        const badName = invalidNameReason(trimmed);
        if (badName) return badName;
        if (isFolder && isIgnoredFolderName(trimmed)) {
          return `「${trimmed}」会被原稿树当成系统/文档目录跳过，请换一个名字`;
        }
        let finalName = trimmed;
        if (!isFolder) {
          const ext = path.extname(finalName).toLowerCase();
          if (!ext) finalName = `${trimmed}${path.posix.extname(oldName)}`;
          else if (ext !== '.md' && ext !== '.txt') return '只支持 .md 或 .txt 稿件';
          else if (ext === '.md' && !includeMarkdownFiles()) return '当前设置不接收 .md，请保留 .txt';
        }
        if (!isFolder && !isManuscriptTreePath(finalName, includeMarkdownFiles())) {
          return '这个文件名会被原稿树跳过，请换一个名字';
        }
        if (finalName === oldName) return undefined;
        const rel = parent ? `${parent}/${finalName}` : finalName;
        // 大小写不敏感的文件系统上允许只改大小写（a.txt → A.txt）
        if (fs.existsSync(path.join(root, rel)) && rel.toLowerCase() !== oldRel.toLowerCase()) {
          return `已存在「${rel}」`;
        }
        return undefined;
      },
    });
    if (input === undefined || root !== getPrimaryWorkspaceRoot()) return;
    let newName = input.trim();
    if (!isFolder && !path.extname(newName)) newName += path.posix.extname(oldName);
    if (newName === oldName) return;
    if (!manuscriptSidebar.isCurrentTarget(target)) return;
    const newRel = parent ? `${parent}/${newName}` : newName;
    const newAbs = path.join(root, newRel);

    const before = readProjectManifest(root);
    if (before.unreadable) {
      void vscode.window.showWarningMessage('.gaozhi.json 格式有误，未重命名；请先修正该文件。');
      return;
    }
    const { manifestFiles: orderedBefore } = readManuscriptTree(root, includeMarkdownFiles(), before);
    try {
      await vscode.workspace.fs.rename(vscode.Uri.file(oldAbs), vscode.Uri.file(newAbs), { overwrite: false });
    } catch (err) {
      void vscode.window.showErrorMessage(`重命名失败：${errorMessage(err)}`);
      return;
    }
    const mapRel = (rel: string): string =>
      rel === oldRel ? newRel : rel.startsWith(`${oldRel}/`) ? `${newRel}${rel.slice(oldRel.length)}` : rel;
    const manifest = readProjectManifest(root);
    const entries = manifest.files.length > 0 ? manifest.files : orderedBefore;
    manifest.files = [...new Set(entries.map(mapRel))];
    if (isFolder && manifest.dirOrder) manifest.dirOrder = manifest.dirOrder.map(mapRel);
    const manifestOk = writeManifestSafely(root, manifest, `「${oldRel}」已重命名为「${newRel}」`);
    let skippedMigration = false;
    if (isFolder) {
      for (const oldFile of orderedBefore) {
        if (oldFile !== oldRel && !oldFile.startsWith(`${oldRel}/`)) continue;
        const newFile = mapRel(oldFile);
        const oldUri = vscode.Uri.file(path.join(root, oldFile)).toString();
        const newUri = vscode.Uri.file(path.join(root, newFile)).toString();
        if (!moveBackupForPath(oldUri, newUri, path.posix.basename(newFile))) skippedMigration = true;
      }
    } else {
      const oldUri = vscode.Uri.file(oldAbs).toString();
      const newUri = vscode.Uri.file(newAbs).toString();
      if (!moveBackupForPath(oldUri, newUri, newName)) skippedMigration = true;
    }
    manuscriptSidebar.refresh();
    if (skippedMigration) {
      void vscode.window.showWarningMessage('目标路径已有自动备份，原位置的备份没有迁移过去。');
    }
    if (manifestOk) {
      void vscode.window.showInformationMessage(`已重命名为「${newRel}」`);
    }
  };

  const deleteTreeItems = async (item?: ManuscriptTarget): Promise<void> => {
    const root = getPrimaryWorkspaceRoot();
    if (!root) return;
    const rawTargets = treeTargets(item);
    const relOf = (t: ManuscriptTarget) => (t.kind === 'folder' ? t.folderPath! : t.relativePath!);
    // 同时选中了文件夹和里面的文件时只留文件夹，避免同一项删两遍
    const targets = rawTargets.filter((t) => {
      const rel = relOf(t);
      return !rawTargets.some(
        (other) => !sameTreeTarget(other, t) && other.kind === 'folder' && rel.startsWith(`${other.folderPath}/`)
      );
    });
    if (targets.length === 0) {
      void vscode.window.showWarningMessage('请先在原稿树里选中要删除的章节或文件夹。');
      return;
    }
    if (readProjectManifest(root).unreadable) {
      void vscode.window.showWarningMessage('.gaozhi.json 格式有误，未删除；请先修正该文件。');
      return;
    }
    const rels = targets.map(relOf);
    const shown = rels.slice(0, 12).map((r) => `· ${r}`).join('\n');
    const more = rels.length > 12 ? `\n…另有 ${rels.length - 12} 项` : '';
    const title = targets.some((t) => t.kind === 'folder')
      ? `删除所选 ${rels.length} 项（含文件夹）？`
      : `删除所选 ${rels.length} 章？`;
    const choice = await vscode.window.showWarningMessage(
      title,
      {
        modal: true,
        detail: `会移到废纸篓 / 回收站（可在系统废纸篓里找回）：\n${shown}${more}`,
      },
      '移到废纸篓'
    );
    if (choice !== '移到废纸篓' || root !== getPrimaryWorkspaceRoot()) return;
    const before = readProjectManifest(root);
    if (before.unreadable) {
      void vscode.window.showWarningMessage('.gaozhi.json 格式有误，未删除；请先修正该文件。');
      return;
    }
    const { manifestFiles: orderedBefore } = readManuscriptTree(root, includeMarkdownFiles(), before);
    const deleted: string[] = [];
    let failed = 0;
    for (const [index, rel] of rels.entries()) {
      try {
        if (root !== getPrimaryWorkspaceRoot() || !manuscriptSidebar.isCurrentTarget(targets[index])) {
          throw new Error('目标已变化，请刷新原稿树后重试。');
        }
        await vscode.workspace.fs.delete(vscode.Uri.file(path.join(root, rel)), {
          recursive: true,
          useTrash: true,
        });
        deleted.push(rel);
      } catch (err) {
        failed += 1;
        void vscode.window.showErrorMessage(`无法删除「${rel}」：${errorMessage(err)}`);
      }
    }
    let manifestOk = true;
    if (deleted.length > 0) {
      const gone = (f: string) => deleted.some((d) => f === d || f.startsWith(`${d}/`));
      const manifest = readProjectManifest(root);
      const entries = manifest.files.length > 0 ? manifest.files : orderedBefore;
      manifest.files = entries.filter((f) => !gone(f));
      if (manifest.dirOrder) manifest.dirOrder = manifest.dirOrder.filter((d) => !gone(d));
      manifestOk = writeManifestSafely(root, manifest, `所选 ${deleted.length} 项已移到废纸篓`);
      manuscriptSidebar.refresh();
    }
    if (failed === 0 && manifestOk) {
      void vscode.window.showInformationMessage(`已移到废纸篓：${deleted.length} 项。`);
    }
  };

  // 导出入口在原稿树菜单、命令面板与合并导出命令；状态栏字数统计点击改为弹出统计浮层
  editorProvider = new GaozhiEditorProvider(context, handleDocumentUpdated);

  editorProvider.onSelectionStats = (chars, docUri) => statusBar.setSelectionChars(chars, docUri);

  editorProvider.onActiveDocumentChanged = () => {
    scheduleTreeSelectionSync();
  };
  editorProvider.onEditorFocused = () => {
    scheduleTreeSelectionSync();
  };

  // 稿纸里按 Esc：恢复顶栏，并退出 VS Code 内置 Zen 模式（若禅模式已关，退出命令是空操作）
  editorProvider.onExitZen = () => {
    editorProvider.setToolbarHidden(false);
    editorProvider.focusActiveEditor();
    void vscode.commands.executeCommand('workbench.action.exitZenMode').then(() => {
      editorProvider.focusActiveEditor();
    });
  };

  const toggleZenMode = async () => {
    editorProvider.setToolbarHidden(!editorProvider.isToolbarHidden());
    await vscode.commands.executeCommand('workbench.action.toggleZenMode');
    editorProvider.focusActiveEditor();
  };

  // 右键菜单「进入禅模式」：走与命令 / 快捷键相同的切换逻辑
  editorProvider.onEnterZen = () => {
    void toggleZenMode();
  };

  // 稿纸滚动 / 重排后上报当前页，状态栏显示「当前/总页数」
  editorProvider.onPageStatus = (docUri, current, total) => {
    statusBar.setPageStatus(docUri, current, total);
  };

  let pomodoroFeedbackSeq = 0;
  /** 清掉旧提醒条、挂起提醒与状态栏兜底，避免旧按钮对新阶段反向暂停 */
  const dismissPomodoroFeedback = () => {
    pomodoroFeedbackSeq++;
    pomodoroStatusMessage?.dispose();
    pomodoroStatusMessage = undefined;
    editorProvider.dismissPomodoroFeedback();
  };

  // 番茄钟一轮结束：稿纸内顶部提醒（禅模式也能看到）；投递失败/非前台时退回状态栏消息
  writingClock.onFinished = (next, focusMin, breakMin) => {
    const seq = ++pomodoroFeedbackSeq;
    const showFallback = () => {
      if (seq !== pomodoroFeedbackSeq) return;
      pomodoroStatusMessage?.dispose();
      pomodoroStatusMessage = vscode.window.setStatusBarMessage(
        next === 'break'
          ? `专注 ${focusMin} 分钟结束，休息 ${breakMin} 分钟`
          : '休息结束，开始下一轮专注',
        15000
      );
    };
    void editorProvider.notifyPomodoroFinished(next, focusMin, breakMin).then(
      (shown) => {
        if (!shown) showFallback();
      },
      () => showFallback()
    );
  };
  editorProvider.onPomodoroStartNext = () => {
    dismissPomodoroFeedback();
    writingClock.startIfIdle();
    editorProvider.focusActiveEditor();
  };

  const syncAssociations = (root: string): boolean => {
    try {
      return syncGaozhiAssociations(root, includeMarkdownFiles());
    } catch (err) {
      void vscode.window.showWarningMessage(`无法同步稿纸编辑器关联：${errorMessage(err)}`);
      return false;
    }
  };

  // ── 原稿ツリー（入力のたびではなく、保存・ファイル増減・設定変更時に更新） ──
  const manuscriptWatcher = vscode.workspace.createFileSystemWatcher('**/*.{[tT][xX][tT],[mM][dD]}');
  const manifestWatcher = vscode.workspace.createFileSystemWatcher('**/.gaozhi.json');
  const onManifestChanged = (uri: vscode.Uri): void => {
    const root = getPrimaryWorkspaceRoot();
    if (root && uri.scheme === 'file' && path.relative(root, uri.fsPath) === GAOZHI_PROJECT_FILE) {
      syncFolderContext();
    }
  };

  context.subscriptions.push(
    manuscriptSidebar,
    statusBar,
    writingClock,
    manuscriptWatcher,
    manifestWatcher,
    manuscriptWatcher.onDidCreate((uri) => refreshForManuscript(uri, true)),
    manuscriptWatcher.onDidChange(refreshForManuscript),
    manuscriptWatcher.onDidDelete((uri) => refreshForManuscript(uri, true)),
    manifestWatcher.onDidCreate(onManifestChanged),
    manifestWatcher.onDidChange(onManifestChanged),
    manifestWatcher.onDidDelete(onManifestChanged),
    vscode.workspace.registerTextDocumentContentProvider(BACKUP_SCHEME, backupContentProvider),
    vscode.window.registerCustomEditorProvider(
      GaozhiEditorProvider.viewType,
      editorProvider,
      {
        webviewOptions: { retainContextWhenHidden: true },
        supportsMultipleEditorsPerDocument: false,
      }
    ),
    vscode.window.registerWebviewViewProvider(ManuscriptSidebarProvider.viewType, manuscriptSidebar, {
      webviewOptions: { retainContextWhenHidden: true },
    }),
    vscode.workspace.onDidRenameFiles((event) => {
      const skipped: string[] = [];
      for (const { oldUri, newUri } of event.files) {
        if (oldUri.scheme !== 'file' || newUri.scheme !== 'file') continue;
        migrateBackupsForExternalRename(oldUri, newUri, skipped);
      }
      if (skipped.length > 0) {
        void vscode.window.showWarningMessage(
          `目标位置已有自动备份，这些章节的旧备份没有迁移：${skipped.join('、')}`
        );
      }
    }),
    vscode.commands.registerCommand('gaozhi.enableFolder', async () => {
      const root = getPrimaryWorkspaceRoot();
      if (!root) {
        void vscode.window.showWarningMessage(
          '请先将文件夹作为工作区打开后再执行。'
        );
        return;
      }
      try {
        enableGaozhiInFolder(root, { includeMarkdown: includeMarkdownFiles() });
      } catch (err) {
        void vscode.window.showErrorMessage(`无法启用为写作项目：${errorMessage(err)}`);
        return;
      }
      syncFolderContext();
      const rootForSync = getPrimaryWorkspaceRoot();
      if (rootForSync) {
        syncGaozhiAssociations(rootForSync, includeMarkdownFiles());
      }
      void vscode.window.showInformationMessage(
        '已将此文件夹启用为稿纸写作项目（不影响其他项目）。'
      );

      const activeEditor = vscode.window.activeTextEditor;
      if (
        activeEditor &&
        isManuscriptFileName(activeEditor.document.fileName) &&
        (path.extname(activeEditor.document.fileName).toLowerCase() !== '.md' || includeMarkdownFiles())
      ) {
        await vscode.commands.executeCommand(
          'vscode.openWith',
          activeEditor.document.uri,
          EDITOR_VIEW_TYPE
        );
      }
    }),
    vscode.commands.registerCommand('gaozhi.disableFolder', () => {
      const root = getPrimaryWorkspaceRoot();
      if (!root) {
        return;
      }
      try {
        disableGaozhiInFolder(root);
      } catch (err) {
        void vscode.window.showErrorMessage(`无法取消写作项目设置：${errorMessage(err)}`);
        return;
      }
      syncFolderContext();
      void vscode.window.showInformationMessage(
        '已取消此文件夹的稿纸写作设置。'
      );
    }),
    vscode.commands.registerCommand('gaozhi.releaseMarkdown', async () => {
      const released = await releaseMarkdownTabs();
      void vscode.window.showInformationMessage(
        released > 0
          ? `已把 ${released} 个 .md 标签页交回普通编辑器。`
          : '没有需要交回的 .md 稿纸标签页。'
      );
    }),
    vscode.commands.registerCommand(
      'gaozhi.openAsGaozhi',
      async (uri?: vscode.Uri) => {
        const targetUri = uri ?? vscode.window.activeTextEditor?.document.uri;
        if (targetUri) {
          await vscode.commands.executeCommand(
            'vscode.openWith',
            targetUri,
            EDITOR_VIEW_TYPE
          );
        }
      }
    ),
    vscode.commands.registerCommand('gaozhi.showWordStats', async () => {
      const snapshot = statusBar.getSnapshot();
      if (!snapshot) return;
      if (!(await editorProvider.showStatsPanel(snapshot))) statusBar.showDetails();
    }),
    vscode.commands.registerCommand('gaozhi.find', () => {
      editorProvider.openFindInActivePanel();
    }),
    vscode.commands.registerCommand('gaozhi.exportHtml', async () => {
      const doc =
        editorProvider.getActiveDocument() ??
        vscode.window.activeTextEditor?.document;
      if (!doc) {
        void vscode.window.showWarningMessage(
          '请先打开要导出的稿件文件再执行。'
        );
        return;
      }
      await exportSingleDocument(doc);
    }),
    vscode.commands.registerCommand(
      'gaozhi.exportCombinedHtml',
      async () => {
        await exportCombinedProject();
      }
    ),
    vscode.commands.registerCommand('gaozhi.restoreBackup', restoreBackup),
    vscode.commands.registerCommand('gaozhi.applyBackupInDiff', applyBackupInDiff),
    vscode.window.tabGroups.onDidChangeTabs(syncBackupDiffContext),
    vscode.window.tabGroups.onDidChangeTabGroups(syncBackupDiffContext),
    vscode.window.onDidChangeActiveTextEditor(syncBackupDiffContext),
    vscode.commands.registerCommand(
      'gaozhi.openTreeItem',
      treeCommand(openTreeItem)
    ),
    vscode.commands.registerCommand(
      'gaozhi.revealTreeItemInOS',
      treeCommand(revealTreeItemInOS)
    ),
    vscode.commands.registerCommand(
      'gaozhi.copyTreeItemPath',
      treeCommand(copyTreeItemPath)
    ),
    vscode.commands.registerCommand(
      'gaozhi.renameTreeItem',
      treeCommand(renameTreeItem)
    ),
    vscode.commands.registerCommand(
      'gaozhi.deleteTreeItems',
      treeCommand(deleteTreeItems)
    ),
    vscode.commands.registerCommand(
      'gaozhi.newManuscriptFile',
      treeCommand(createManuscriptFile)
    ),
    vscode.commands.registerCommand(
      'gaozhi.newManuscriptFileBelow',
      treeCommand(createManuscriptFileBelow)
    ),
    vscode.commands.registerCommand(
      'gaozhi.newManuscriptFolder',
      treeCommand(createManuscriptFolder)
    ),
    vscode.commands.registerCommand('gaozhi.mergeManuscriptFiles', () => mergeSelectedManuscripts()),
    vscode.commands.registerCommand('gaozhi.exportProjectMergedText', () => exportMergedText('')),
    vscode.commands.registerCommand(
      'gaozhi.exportFolderMergedText',
      (item?: ManuscriptTarget) => {
        if (item !== undefined && !manuscriptSidebar.isCurrentTarget(item)) return;
        const selected = manuscriptSidebar.getSelection();
        const folder =
          item?.kind === 'folder'
            ? item.folderPath
            : selected.length === 1 && selected[0].kind === 'folder'
              ? selected[0].folderPath
              : undefined;
        return exportMergedText(folder);
      }
    ),
    vscode.commands.registerCommand('gaozhi.refreshTree', () => {
      manuscriptSidebar.refresh();
    }),
    vscode.commands.registerCommand('gaozhi.collapseAllTree', () => {
      manuscriptSidebar.collapseAll();
    }),
    // 无干扰写作：调用 VS Code 内置的 Zen 模式（隐藏侧栏、活动栏、标签页），同时把稿纸顶栏收起
    vscode.commands.registerCommand('gaozhi.toggleZen', toggleZenMode),

    // 番茄钟：点击状态栏弹出操作菜单；这两条命令保留给快捷键与命令面板
    vscode.commands.registerCommand('gaozhi.pomodoroMenu', async () => {
      dismissPomodoroFeedback();
      await writingClock.openMenu();
      editorProvider.focusActiveEditor();
    }),
    vscode.commands.registerCommand('gaozhi.togglePomodoro', () => {
      dismissPomodoroFeedback();
      writingClock.togglePomodoro();
      editorProvider.focusActiveEditor();
    }),
    vscode.commands.registerCommand('gaozhi.resetPomodoro', () => {
      dismissPomodoroFeedback();
      writingClock.resetPomodoro();
      editorProvider.focusActiveEditor();
    }),

    // 「整理」菜单对应的三个命令（也可自行绑快捷键）
    vscode.commands.registerCommand('gaozhi.toggleQuotes', async () => {
      const document = activeManuscript(editorProvider);
      if (!document) return;
      const result = toggleQuoteStyle(document.getText());
      if (result.changed === 0) {
        void vscode.window.showInformationMessage('这篇稿子里没有可转换的引号。');
        return;
      }
      await writeManuscript(document, result.text);
      const label = result.direction === 'toCorner' ? '直角引号 「」『』' : '西式引号 “”‘’';
      void vscode.window.showInformationMessage(`已转换 ${result.changed} 处引号为${label}。`);
    }),

    vscode.commands.registerCommand('gaozhi.toggleBlankLines', async () => {
      const document = activeManuscript(editorProvider);
      if (!document) return;
      const result = toggleBlankLines(document.getText());
      if (result.action === 'none') return;
      await writeManuscript(document, result.text);
      void vscode.window.showInformationMessage(
        result.action === 'add' ? `已在 ${result.changed} 处段间加入空行。` : `已清除 ${result.changed} 处多余空行。`
      );
    }),

    vscode.commands.registerCommand('gaozhi.toggleIndent', async () => {
      const document = activeManuscript(editorProvider);
      if (!document) return;
      const result = toggleParagraphIndent(document.getText());
      if (result.action === 'none') return;
      await writeManuscript(document, result.text);
      void vscode.window.showInformationMessage(
        result.action === 'add' ? `已给 ${result.changed} 段补上首行缩进。` : `已清除 ${result.changed} 行的首行缩进。`
      );
    }),

    // 状态栏跟着「活动标签页」走，不看 activeTextEditor：
    // 点稿纸工具栏时 activeTextEditor 可能被报成另一个文本编辑器，字数会串台。
    vscode.window.onDidChangeActiveTextEditor(() => {
      handleDocumentUpdated();
      scheduleTreeSelectionSync();
    }),
    // 两个稿纸标签之间切换时 activeTextEditor 不会变（都为空），所以标签变化也要刷
    vscode.window.tabGroups.onDidChangeTabs(() => {
      handleDocumentUpdated();
      scheduleTreeSelectionSync();
    }),
    vscode.workspace.onDidChangeTextDocument((e) => {
      if (e.contentChanges.length === 0) return;
      scheduleBackup(e.document);
      if (vscode.window.activeTextEditor?.document === e.document) handleDocumentUpdated();
    }),
    vscode.workspace.onDidCloseTextDocument((doc) => {
      backupAdoptChecked.delete(doc.uri.toString());
      if (doc.uri.scheme === BACKUP_SCHEME && doc.uri.path.startsWith('/current/')) {
        currentTexts.delete(doc.uri.path.slice('/current/'.length));
      }
      if (backupTimers.has(doc.uri.toString())) backupNow(doc);
    }),
    vscode.workspace.onDidSaveTextDocument((doc) => {
      const key = doc.uri.toString();
      if (doc.isDirty && backupTimers.has(key)) backupNow(doc);
      else cancelScheduledBackup(key);
      refreshForManuscript(doc.uri);
    }),
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('gaozhi.includeMarkdown')) {
        const syncRoot = getPrimaryWorkspaceRoot();
        if (syncRoot) syncAssociations(syncRoot);
        manuscriptSidebar.requestRefresh();
      }
      if (
        e.affectsConfiguration('gaozhi.pomodoro.focusMinutes') ||
        e.affectsConfiguration('gaozhi.pomodoro.breakMinutes')
      ) {
        dismissPomodoroFeedback();
        writingClock.applyConfig(readGaozhiConfigFromVscode());
      }
    }),
    vscode.workspace.onDidChangeWorkspaceFolders(syncFolderContext),
    { dispose: flushAllBackups },
    {
      dispose: () => {
        if (statusTimer) clearTimeout(statusTimer);
        if (treeSelectionTimer) clearTimeout(treeSelectionTimer);
      },
    }
  );

  syncFolderContext();
  scheduleTreeSelectionSync();

  // 启动时把「已启用文件夹」的接管范围与当前设置对齐：
  // 老版本会把 *.md 也写进 editorAssociations，若 includeMarkdown 关闭需撤掉
  const bootRoot = getPrimaryWorkspaceRoot();
  const synced = bootRoot && folderEnabled ? syncAssociations(bootRoot) : false;
  void releaseMarkdownTabs().then((released) => {
    if (released > 0) {
      void vscode.window.setStatusBarMessage(`已把 ${released} 个 .md 标签页交回普通编辑器`, 5000);
    } else if (synced) {
      void vscode.window.setStatusBarMessage('稿纸已按设置只接管 .txt（.md 交回普通编辑器）', 5000);
    }
  }, (err: unknown) => {
    void vscode.window.showErrorMessage(`无法切换 Markdown 编辑器：${errorMessage(err)}`);
  });
}

export function deactivate(): void {
  // 未書き込みのバックアップは context.subscriptions の dispose で書き出す
}
