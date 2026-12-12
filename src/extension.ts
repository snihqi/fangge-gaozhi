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
import {
  ManuscriptTreeItem,
  ManuscriptTreeProvider,
} from './providers/manuscriptTreeProvider';
import { StatusBarCounterProvider } from './providers/statusBarProvider';
import { pickStatusUri } from './providers/statusTarget';
import { CompareHostToWebviewMessage, CompareWebviewToHostMessage } from './core/theme';
import { BackupSnapshot, BackupStore, matchesSavedFile } from './services/backupService';
import { generateManuscriptHtml } from './services/exportService';
import { toggleQuoteStyle } from './core/quoteMapping';
import { toggleBlankLines, toggleParagraphIndent } from './core/textTools';
import { computeMinimalEdit } from './core/textDiff';
import {
  disableGaozhiInFolder,
  EDITOR_VIEW_TYPE,
  enableGaozhiInFolder,
  syncGaozhiAssociations,
  getOrderedManuscriptFiles,
  isFolderGaozhiEnabled,
  readProjectManifest,
} from './services/workspaceService';

const STATUS_UPDATE_DELAY_MS = 300;
const BACKUP_DELAY_MS = 1500;
const BACKUP_SCHEME = 'gaozhi-backup';

function getPrimaryWorkspaceRoot(): string | undefined {
  return vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Markdown 是否也交给稿纸接管（默认否：.md 仍用普通编辑器） */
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
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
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
  const treeProvider = new ManuscriptTreeProvider(getPrimaryWorkspaceRoot);
  const backupStore = new BackupStore(path.join(context.globalStorageUri.fsPath, 'backups'));
  let folderEnabled = false;

  const syncFolderContext = () => {
    const root = getPrimaryWorkspaceRoot();
    folderEnabled = Boolean(root && isFolderGaozhiEnabled(root));
    void vscode.commands.executeCommand(
      'setContext',
      'gaozhi.isFolderEnabled',
      folderEnabled
    );
    statusBar.setFolderEnabled(folderEnabled);
    treeProvider.refresh();
  };

  // ── ステータスバー（入力のたびに全文を数え直さないよう間引く） ──
  let statusTimer: ReturnType<typeof setTimeout> | undefined;

  /**
   * 状态栏要显示哪篇稿子：以「当前活动标签页」为准，不看 activeTextEditor。
   * 点稿纸工具栏（比如横排按钮）时 activeTextEditor 可能被报成另一个文本编辑器，
   * 会造成状态栏显示别的稿子的字数（真机复现过：1.44 万字/144 万字串台）。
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

  const handleDocumentUpdated = (doc: vscode.TextDocument | undefined) => {
    if (statusTimer) clearTimeout(statusTimer);
    statusTimer = setTimeout(() => {
      statusTimer = undefined;
      const cfg = readGaozhiConfigFromVscode();
      statusBar.updateForDocument(doc, cfg.charsPerLine, cfg.linesPerPage);
    }, STATUS_UPDATE_DELAY_MS);
  };

  // ── 自動バックアップ ──
  let editorProvider: GaozhiEditorProvider;
  const backupTimers = new Map<string, ReturnType<typeof setTimeout>>();

  const shouldBackup = (doc: vscode.TextDocument): boolean => {
    if (doc.uri.scheme !== 'file' || !isManuscriptFileName(doc.fileName)) return false;
    if (editorProvider?.isOpenInGaozhi(doc)) return true;
    // .md 未交给稿纸时不做备份（避免给 markdown 笔记堆积快照）
    if (path.extname(doc.fileName).toLowerCase() === '.md' && !includeMarkdownFiles()) return false;
    const root = getPrimaryWorkspaceRoot();
    return Boolean(folderEnabled && root && isInsideFolder(doc.fileName, root));
  };

  /**
   * 这个文件会不会出现在原稿树里（决定保存后要不要刷新树）。
   * 判据与 manuscriptTreeProvider.getChildren 的收录规则对齐：
   * 已启用文件夹内的 .txt，以及（开了 includeMarkdown 时的）.md。
   */
  const isManuscriptInTree = (doc: vscode.TextDocument): boolean => {
    if (doc.uri.scheme !== 'file' || !isManuscriptFileName(doc.fileName)) return false;
    if (path.extname(doc.fileName).toLowerCase() === '.md' && !includeMarkdownFiles()) return false;
    const root = getPrimaryWorkspaceRoot();
    return Boolean(root && isInsideFolder(doc.fileName, root));
  };

  const backupNow = (doc: vscode.TextDocument, forceNewSnapshot = false) => {
    const key = doc.uri.toString();
    const timer = backupTimers.get(key);
    if (timer) {
      clearTimeout(timer);
      backupTimers.delete(key);
    }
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
    for (const key of [...backupTimers.keys()]) {
      const doc = vscode.workspace.textDocuments.find((d) => d.uri.toString() === key);
      if (doc) backupNow(doc);
    }
  };

  // 差分表示用の読み取り専用文書（gaozhi-backup: スキーム）。
  // パスを .txt / .md で終わらせないことで、執筆フォルダーの editorAssociations（*.txt → 原稿用紙エディタ）が
  // 差分画面に適用されず、色付きのテキスト差分で表示されるようにする。
  //   /<key>/<作成時刻ms>   … バックアップ世代
  //   /current/<連番>        … 差分を開いた時点の原稿の内容（メモリ上に保持）
  // query には復元先の原稿 URI（target）と表示名（name）を持たせる。
  const currentTexts = new Map<string, string>();
  let currentSeq = 0;

  const backupContentProvider: vscode.TextDocumentContentProvider = {
    provideTextDocumentContent(uri) {
      const [dir, name] = uri.path.replace(/^\//, '').split('/');
      if (dir === 'current') return currentTexts.get(name) ?? '';
      const snapshot = backupStore.listSnapshotsByKey(dir).find((s) => path.basename(s.filePath) === `${name}.txt`);
      return snapshot ? backupStore.readSnapshot(snapshot) : '';
    },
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
    return target ? { snapshot, target: vscode.Uri.parse(target), displayName: params.get('name') || path.basename(vscode.Uri.parse(target).path) } : undefined;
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
      const text = await backupContentProvider.provideTextDocumentContent(diff.snapshot, new vscode.CancellationTokenSource().token);
      await restoreSnapshotText(diff.target, text ?? '', diff.displayName);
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
      if (msg.type === 'COMPARE_READY') {
        void panel.webview.postMessage(message);
      } else if (msg.type === 'ADOPT') {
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

    const snapshotItems = snapshots.map((s) => {
      let text = '';
      try {
        text = backupStore.readSnapshot(s);
      } catch {
        // 読めないスナップショットは空として表示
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
  const writeExport = async (defaultPath: string, html: string): Promise<string | undefined> => {
    const destination = await vscode.window.showSaveDialog({ defaultUri: vscode.Uri.file(defaultPath), filters: { HTML: ['html'] } });
    if (!destination) return undefined;
    try {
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
    const name = await writeExport(`${doc.fileName}.gaozhi.html`, html);
    if (name) {
      void vscode.window.showInformationMessage(
        `已导出排版 HTML：${name}（可在浏览器中用打印功能另存为 PDF）`
      );
    }
  };

  const exportCombinedProject = async () => {
    const root = getPrimaryWorkspaceRoot();
    if (!root) {
      void vscode.window.showWarningMessage('请先将文件夹作为工作区打开后再执行。');
      return;
    }
    const files = getOrderedManuscriptFiles(root);
    if (files.length === 0) {
      void vscode.window.showWarningMessage(
        '未找到可导出的稿件文件（.txt / .md）。'
      );
      return;
    }
    const manifest = readProjectManifest(root);
    const combinedText = files
      .map((rel) => {
        const full = path.join(root, rel);
        // 開いている原稿は未保存の編集内容を優先する
        const openDoc = vscode.workspace.textDocuments.find((d) => d.uri.scheme === 'file' && d.fileName === full);
        if (openDoc) return openDoc.getText();
        return fs.existsSync(full) ? fs.readFileSync(full, 'utf-8') : '';
      })
      .filter((s) => s.length > 0)
      .join('\n\n');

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

  // 导出只有两条入口：状态栏点击与命令（原来还有一条 webview → 宿主的 REQUEST_EXPORT，
  // webview 从来没发过，已连同构造参数一起删掉）
  editorProvider = new GaozhiEditorProvider(context, handleDocumentUpdated);

  editorProvider.onSelectionStats = (chars) => statusBar.setSelectionChars(chars);

  // ── 原稿ツリー（入力のたびではなく、保存・ファイル増減・設定変更時に更新） ──
  const manuscriptWatcher = vscode.workspace.createFileSystemWatcher('**/*.{txt,md}', false, true, false);
  const manifestWatcher = vscode.workspace.createFileSystemWatcher('**/.gaozhi.json');

  context.subscriptions.push(
    statusBar,
    manuscriptWatcher,
    manifestWatcher,
    manuscriptWatcher.onDidCreate(() => treeProvider.refresh()),
    manuscriptWatcher.onDidDelete(() => treeProvider.refresh()),
    manifestWatcher.onDidCreate(syncFolderContext),
    manifestWatcher.onDidChange(syncFolderContext),
    manifestWatcher.onDidDelete(syncFolderContext),
    vscode.workspace.registerTextDocumentContentProvider(BACKUP_SCHEME, backupContentProvider),
    vscode.window.registerCustomEditorProvider(
      GaozhiEditorProvider.viewType,
      editorProvider,
      {
        webviewOptions: { retainContextWhenHidden: true },
        supportsMultipleEditorsPerDocument: false,
      }
    ),
    vscode.window.registerTreeDataProvider(
      'gaozhi.manuscriptTree',
      treeProvider
    ),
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
      'gaozhi.moveFileUp',
      (item?: ManuscriptTreeItem) => {
        if (item) {
          treeProvider.moveItem(item, 'up');
        }
      }
    ),
    vscode.commands.registerCommand(
      'gaozhi.moveFileDown',
      (item?: ManuscriptTreeItem) => {
        if (item) {
          treeProvider.moveItem(item, 'down');
        }
      }
    ),
    vscode.commands.registerCommand('gaozhi.refreshTree', () => {
      treeProvider.refresh();
    }),
    // 无干扰写作：调用 VS Code 内置的禅模式（隐藏侧栏、活动栏、标签页，可选全屏）
    vscode.commands.registerCommand('gaozhi.toggleZen', async () => {
      await vscode.commands.executeCommand('workbench.action.toggleZenMode');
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
      handleDocumentUpdated(resolveStatusDocument());
    }),
    // 两个稿纸标签之间切换时 activeTextEditor 不会变（都为空），所以标签变化也要刷
    vscode.window.tabGroups.onDidChangeTabs(() => {
      handleDocumentUpdated(resolveStatusDocument());
    }),
    vscode.workspace.onDidChangeTextDocument((e) => {
      if (e.contentChanges.length > 0) scheduleBackup(e.document);
    }),
    vscode.workspace.onDidCloseTextDocument((doc) => {
      if (doc.uri.scheme === BACKUP_SCHEME && doc.uri.path.startsWith('/current/')) {
        currentTexts.delete(doc.uri.path.slice('/current/'.length));
      }
      if (backupTimers.has(doc.uri.toString())) backupNow(doc);
    }),
    vscode.workspace.onDidSaveTextDocument((doc) => {
      if (backupTimers.has(doc.uri.toString())) backupNow(doc);
      // 只有「会出现在原稿树里的文件」保存时才刷新。
      // 原来保存任何文档（.ts、settings.json、README）都把整个树重读重算一遍：
      // 每次刷新同步读盘并统计全部稿件，300 万字约 218ms，扩展宿主线程直接卡住。
      // .txt / .md 的新增与删除另有 fileSystemWatcher 兜着，不会漏掉。
      if (isManuscriptInTree(doc)) treeProvider.refresh();
    }),
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('gaozhi.charsPerLine') || e.affectsConfiguration('gaozhi.linesPerPage')) {
        treeProvider.refresh();
      }
      if (e.affectsConfiguration('gaozhi.includeMarkdown')) {
        const syncRoot = getPrimaryWorkspaceRoot();
        if (syncRoot) {
          syncGaozhiAssociations(syncRoot, includeMarkdownFiles());
        }
        treeProvider.refresh();
      }
    }),
    vscode.workspace.onDidChangeWorkspaceFolders(syncFolderContext),
    { dispose: flushAllBackups },
    {
      dispose: () => {
        if (statusTimer) clearTimeout(statusTimer);
      },
    }
  );

  syncFolderContext();

  // 启动时把「已启用文件夹」的接管范围与当前设置对齐：
  // 老版本会把 *.md 也写进 editorAssociations，若 includeMarkdown 关闭需撤掉
  const bootRoot = getPrimaryWorkspaceRoot();
  const synced =
    Boolean(bootRoot) && isFolderGaozhiEnabled(bootRoot!) && syncGaozhiAssociations(bootRoot!, includeMarkdownFiles());
  void releaseMarkdownTabs().then((released) => {
    if (released > 0) {
      void vscode.window.setStatusBarMessage(`已把 ${released} 个 .md 标签页交回普通编辑器`, 5000);
    } else if (synced) {
      void vscode.window.setStatusBarMessage('稿纸已按设置只接管 .txt（.md 交回普通编辑器）', 5000);
    }
  });
}

export function deactivate(): void {
  // 未書き込みのバックアップは context.subscriptions の dispose で書き出す
}
