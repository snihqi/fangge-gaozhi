/**
 * 原稿树（自定义侧栏 WebviewView）：数据读取、统计缓存、拖放排序与页面消息处理。
 * 渲染样式与交互在 src/webview/manuscriptSidebar.ts + styles/manuscriptSidebar.css。
 */

import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { countChars } from '../core/counter';
import { buildManuscriptBlocks, folderParent, ManuscriptBlock, filesInTreeOrder } from '../core/manuscriptOrder';
import {
  ManuscriptTarget,
  SidebarDragPayload,
  SidebarDropPosition,
  SidebarFileNode,
  SidebarFolderNode,
  SidebarHostMessage,
  SidebarNode,
  SidebarSnapshot,
  SidebarWebviewMessage,
} from '../core/sidebarTypes';
import {
  isFolderGaozhiEnabled,
  readManuscriptTree,
  readProjectManifest,
  writeProjectManifest,
} from '../services/workspaceService';

interface MovedFile {
  oldRel: string;
  newRel: string;
}

const REFRESH_DELAY_MS = 80;

const ALLOWED_COMMANDS = new Set([
  'gaozhi.openTreeItem',
  'gaozhi.revealTreeItemInOS',
  'gaozhi.copyTreeItemPath',
  'gaozhi.renameTreeItem',
  'gaozhi.deleteTreeItems',
  'gaozhi.newManuscriptFile',
  'gaozhi.newManuscriptFileBelow',
  'gaozhi.newManuscriptFolder',
  'gaozhi.mergeManuscriptFiles',
  'gaozhi.exportFolderMergedText',
]);

function targetKey(t: ManuscriptTarget): string {
  return t.kind === 'file' ? `file:${t.relativePath}` : `folder:${t.folderPath}`;
}

function isSafeRelativePath(rel: string): boolean {
  if (!rel || rel.length > 4096) return false;
  if (rel.startsWith('/') || rel.endsWith('/') || rel.includes('\\') || rel.includes('\0')) return false;
  const segments = rel.split('/');
  return segments.every((seg) => seg.length > 0 && seg !== '.' && seg !== '..' && !/^[A-Za-z]:/.test(seg));
}

function sanitizeTarget(value: unknown): ManuscriptTarget | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const raw = value as { kind?: unknown; relativePath?: unknown; folderPath?: unknown };
  if (
    raw.kind === 'file' &&
    typeof raw.relativePath === 'string' &&
    isSafeRelativePath(raw.relativePath)
  ) {
    return { kind: 'file', relativePath: raw.relativePath };
  }
  if (
    raw.kind === 'folder' &&
    typeof raw.folderPath === 'string' &&
    isSafeRelativePath(raw.folderPath)
  ) {
    return { kind: 'folder', folderPath: raw.folderPath };
  }
  return undefined;
}

/** 当前快照里真实存在的文件 / 文件夹集合，用于校验页面发来的消息 */
function collectSnapshotTargets(
  nodes: readonly SidebarNode[],
  files: Set<string>,
  folders: Set<string>
): void {
  for (const node of nodes) {
    if (node.kind === 'file') files.add(node.relPath);
    else {
      folders.add(node.folderPath);
      collectSnapshotTargets(node.children, files, folders);
    }
  }
}

function sanitizeDropPosition(value: unknown): SidebarDropPosition | undefined {
  return value === 'before' || value === 'after' || value === 'inside' ? value : undefined;
}

export class ManuscriptSidebarProvider implements vscode.WebviewViewProvider, vscode.Disposable {
  public static readonly viewType = 'gaozhi.manuscriptTree';

  public onSelectionChanged?: (selection: ManuscriptTarget[]) => void;
  public onVisibilityChanged?: (visible: boolean) => void;

  private view?: vscode.WebviewView;
  private ready = false;
  private pendingReveal?: string;
  private pendingCollapseAll = false;
  private snapshot: SidebarSnapshot = {
    summary: { count: 0, chars: 0, tooltip: '' },
    nodes: [],
  };
  private selection: ManuscriptTarget[] = [];

  private readonly snapshotFiles = new Set<string>();
  private readonly snapshotFolders = new Set<string>();
  private statsCache = new Map<string, {
    mtimeMs: number;
    ctimeMs: number;
    size: number;
    stats: ReturnType<typeof countChars>;
  }>();
  private workspaceRoot: string | undefined;
  private refreshNeeded = true;
  private readonly changedFiles = new Set<string>();
  private refreshTimer: ReturnType<typeof setTimeout> | undefined;
  private viewDisposables: vscode.Disposable[] = [];

  constructor(
    private readonly getWorkspaceRoot: () => string | undefined,
    private readonly extensionUri: vscode.Uri,
    /** 拖放导致文件真正换了路径时通知宿主，把自动备份精确迁走 */
    private readonly onFilesMoved?: (moves: readonly MovedFile[]) => void
  ) {}

  public resolveWebviewView(webviewView: vscode.WebviewView): void {
    this.disposeView();
    this.view = webviewView;
    webviewView.webview.options = {
      enableScripts: true,
      localResourceRoots: [
        vscode.Uri.joinPath(this.extensionUri, 'dist'),
        vscode.Uri.joinPath(this.extensionUri, 'assets'),
      ],
    };
    this.viewDisposables = [
      webviewView.webview.onDidReceiveMessage((raw: unknown) => {
        if (this.view === webviewView) this.handleWebviewMessage(raw);
      }),
      webviewView.onDidChangeVisibility(() => {
        if (this.view !== webviewView) return;
        if (webviewView.visible) {
          if (!this.flushRefresh()) this.postSnapshot();
          if (this.ready && this.selection.length > 0) {
            this.postToWebview({ type: 'SET_SELECTION', selection: this.getSelection() });
          }
          this.sendPendingViewActions();
          this.onVisibilityChanged?.(true);
        } else {
          this.onVisibilityChanged?.(false);
        }
      }),
      webviewView.onDidDispose(() => {
        if (this.view === webviewView) this.disposeView();
      }),
    ];
    webviewView.webview.html = this.getHtmlForWebview(webviewView.webview);
  }

  private disposeView(): void {
    for (const d of this.viewDisposables) d.dispose();
    this.viewDisposables = [];
    this.view = undefined;
    this.ready = false;
    this.pendingReveal = undefined;
  }

  public dispose(): void {
    if (this.refreshTimer) clearTimeout(this.refreshTimer);
    this.refreshTimer = undefined;
    this.disposeView();
    this.statsCache.clear();
    this.changedFiles.clear();
    this.snapshotFiles.clear();
    this.snapshotFolders.clear();
  }

  private invalidate(): void {
    this.refreshNeeded = true;
    this.changedFiles.clear();
    const root = this.getWorkspaceRoot();
    if (root === this.workspaceRoot) return;
    this.workspaceRoot = root;
    this.statsCache.clear();
    this.snapshotFiles.clear();
    this.snapshotFolders.clear();
    this.snapshot = {
      summary: { count: 0, chars: 0, tooltip: '' },
      nodes: [],
    };
    this.pendingReveal = undefined;
    this.pruneSelectionToSnapshot();
  }

  /** 攒齐一次保存、批量移动或清单写入引起的文件事件。 */
  public requestRefresh(): void {
    this.invalidate();
    this.scheduleRefresh();
  }

  /** 已知章节保存时只重读该章，并更新它所属的卷。 */
  public requestFileRefresh(relPath: string): void {
    if (this.getWorkspaceRoot() !== this.workspaceRoot || !this.snapshotFiles.has(relPath)) {
      this.requestRefresh();
      return;
    }
    this.statsCache.delete(relPath);
    if (!this.refreshNeeded) this.changedFiles.add(relPath);
    this.scheduleRefresh();
  }

  private scheduleRefresh(): void {
    if (!this.isVisible() || this.refreshTimer) return;
    this.refreshTimer = setTimeout(() => {
      if (this.flushRefresh()) this.sendPendingViewActions();
    }, REFRESH_DELAY_MS);
  }

  /** 显式刷新和树内操作在可见时立即更新。 */
  public refresh(): void {
    this.invalidate();
    if (this.flushRefresh()) this.sendPendingViewActions();
  }

  private flushRefresh(): boolean {
    if (this.refreshTimer) {
      clearTimeout(this.refreshTimer);
      this.refreshTimer = undefined;
    }
    if ((!this.refreshNeeded && this.changedFiles.size === 0) || !this.isVisible() || !this.ready) return false;
    let partial: SidebarSnapshot | undefined;
    try {
      const root = this.getWorkspaceRoot();
      if (!this.refreshNeeded && root && root === this.workspaceRoot) {
        partial = this.updateFileStatistics(root, this.changedFiles);
      }
      this.snapshot = partial ?? this.computeSnapshot();
    } catch {
      // 临时 I/O 错误时保留上一份快照，下一次刷新再试。
      return false;
    }
    this.refreshNeeded = false;
    this.changedFiles.clear();
    if (partial) {
      this.postSnapshot();
      return true;
    }
    this.snapshotFiles.clear();
    this.snapshotFolders.clear();
    collectSnapshotTargets(this.snapshot.nodes, this.snapshotFiles, this.snapshotFolders);
    const pruned = this.pruneSelectionToSnapshot();
    this.postSnapshot();
    if (pruned) this.postToWebview({ type: 'SET_SELECTION', selection: this.getSelection() });
    return true;
  }

  public isVisible(): boolean {
    return Boolean(this.view?.visible);
  }

  public isCurrentTarget(value: unknown): value is ManuscriptTarget {
    const target = this.sanitizeTargetForSnapshot(value);
    return !!target && this.getWorkspaceRoot() === this.workspaceRoot && this.targetExists(target);
  }

  public getSelection(): ManuscriptTarget[] {
    return this.selection.map((t) => ({ ...t }) as ManuscriptTarget);
  }

  public revealFile(relPath: string): void {
    if (!this.view?.visible) return;
    if (!this.ready || (this.refreshNeeded && !this.snapshotFiles.has(relPath))) {
      this.pendingReveal = relPath;
      return;
    }
    this.pendingReveal = undefined;
    this.postToWebview({ type: 'REVEAL_FILE', relPath });
  }

  private sendPendingViewActions(): void {
    if (!this.ready || !this.isVisible() || this.refreshNeeded) return;
    if (this.pendingCollapseAll) {
      this.pendingCollapseAll = false;
      this.postToWebview({ type: 'COLLAPSE_ALL' });
    }
    if (this.pendingReveal) {
      const relPath = this.pendingReveal;
      this.pendingReveal = undefined;
      this.postToWebview({ type: 'REVEAL_FILE', relPath });
    }
  }

  public collapseAll(): void {
    this.pendingCollapseAll = true;
    this.sendPendingViewActions();
  }

  private getHtmlForWebview(webview: vscode.Webview): string {
    const scriptUri = webview.asWebviewUri(
      vscode.Uri.joinPath(this.extensionUri, 'dist', 'manuscriptSidebar.js')
    );
    const styleUri = webview.asWebviewUri(
      vscode.Uri.joinPath(this.extensionUri, 'dist', 'manuscriptSidebar.css')
    );
    const iconBase = vscode.Uri.joinPath(this.extensionUri, 'assets', 'icons');
    const assets = {
      fileLight: webview.asWebviewUri(vscode.Uri.joinPath(iconBase, 'manuscript-light.svg')).toString(),
      fileDark: webview.asWebviewUri(vscode.Uri.joinPath(iconBase, 'manuscript-dark.svg')).toString(),
      folderLight: webview.asWebviewUri(vscode.Uri.joinPath(iconBase, 'folder-light.svg')).toString(),
      folderDark: webview.asWebviewUri(vscode.Uri.joinPath(iconBase, 'folder-dark.svg')).toString(),
    };
    const assetsJson = JSON.stringify(assets).replace(/</g, '\\u003c');
    const nonce = crypto.randomBytes(16).toString('base64');
    return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src ${webview.cspSource}; style-src ${webview.cspSource}; script-src 'nonce-${nonce}';">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <link rel="stylesheet" href="${styleUri}">
  <title>原稿树</title>
</head>
<body>
  <div id="app"></div>
  <script nonce="${nonce}">window.__gaozhiSidebarAssets = ${assetsJson};</script>
  <script nonce="${nonce}" src="${scriptUri}"></script>
</body>
</html>`;
  }

  private postToWebview(message: SidebarHostMessage): void {
    if (!this.ready || !this.view) return;
    void Promise.resolve(this.view.webview.postMessage(message)).catch(() => {
      // 视图销毁时，尚在投递的消息可以丢弃。
    });
  }

  private postSnapshot(): void {
    this.postToWebview({ type: 'SNAPSHOT', snapshot: this.snapshot });
  }

  private handleWebviewMessage(raw: unknown): void {
    if (!raw || typeof raw !== 'object') return;
    const msg = raw as SidebarWebviewMessage;
    if (this.getWorkspaceRoot() !== this.workspaceRoot) this.invalidate();
    switch (msg.type) {
      case 'READY': {
        this.ready = true;
        if (!this.flushRefresh()) this.postSnapshot();
        if (this.selection.length > 0) {
          this.postToWebview({ type: 'SET_SELECTION', selection: this.getSelection() });
        }
        this.sendPendingViewActions();
        if (this.isVisible()) this.onVisibilityChanged?.(true);
        break;
      }
      case 'SELECTION_CHANGED': {
        if (Array.isArray(msg.selection)) {
          this.setSelection(this.filterSelectionForSnapshot(msg.selection));
        }
        break;
      }
      case 'COMMAND': {
        if (typeof msg.command !== 'string' || !ALLOWED_COMMANDS.has(msg.command)) return;
        const target = this.sanitizeTargetForSnapshot(msg.target);
        if (!target || !Array.isArray(msg.selection)) return;
        const selection = this.filterSelectionForSnapshot(msg.selection);
        if (selection.length !== msg.selection.length) return;
        if (!this.targetExists(target) || !selection.every((item) => this.targetExists(item))) {
          this.refresh();
          return;
        }
        this.setSelection(selection);
        void Promise.resolve(vscode.commands.executeCommand(msg.command, target)).catch((err: unknown) => {
          void vscode.window.showErrorMessage(`原稿树操作失败：${err instanceof Error ? err.message : String(err)}`);
        });
        break;
      }
      case 'DROP': {
        const target = this.sanitizeTargetForSnapshot(msg.target);
        const position = sanitizeDropPosition(msg.position);
        const payload = msg.payload;
        if (!target || !position || !payload || !Array.isArray(payload.files) || !Array.isArray(payload.folders)) return;
        if (!payload.files.every((rel) => this.snapshotFiles.has(rel) && isSafeRelativePath(rel)) ||
          !payload.folders.every((dir) => this.snapshotFolders.has(dir) && isSafeRelativePath(dir))) return;
        this.applyDrop(target, position, payload);
        break;
      }
    }
  }

  private setSelection(next: ManuscriptTarget[]): void {
    if (next.length === this.selection.length &&
      next.every((target, i) => targetKey(target) === targetKey(this.selection[i]))) return;
    this.selection = next;
    this.onSelectionChanged?.(this.getSelection());
  }

  private includeMarkdown(): boolean {
    return vscode.workspace.getConfiguration('gaozhi').get<boolean>('includeMarkdown') === true;
  }

  private statsFor(root: string, relPath: string): ReturnType<typeof countChars> | undefined {
    try {
      const fullPath = path.join(root, relPath);
      const stat = fs.lstatSync(fullPath);
      if (!stat.isFile()) {
        this.statsCache.delete(relPath);
        return undefined;
      }
      const cached = this.statsCache.get(relPath);
      if (cached && cached.mtimeMs === stat.mtimeMs && cached.ctimeMs === stat.ctimeMs &&
        cached.size === stat.size) return cached.stats;
      const stats = countChars(fs.readFileSync(fullPath, 'utf-8'));
      this.statsCache.set(relPath, { mtimeMs: stat.mtimeMs, ctimeMs: stat.ctimeMs, size: stat.size, stats });
      return stats;
    } catch {
      this.statsCache.delete(relPath);
      return undefined;
    }
  }

  private fileNode(relPath: string, stats: ReturnType<typeof countChars>): SidebarFileNode {
    const { effectiveChars, charsWithSpaces } = stats;
    return {
      kind: 'file',
      relPath,
      name: path.posix.basename(relPath),
      chars: effectiveChars,
      tooltip: `${relPath}\n实际字数：${effectiveChars.toLocaleString()} 字\n含空白：${charsWithSpaces.toLocaleString()} 字`,
    };
  }

  private folderTooltip(folderPath: string, count: number, chars: number): string {
    return `${folderPath}\n${count} 篇 · ${chars.toLocaleString()} 字`;
  }

  private summary(count: number, chars: number): SidebarSnapshot['summary'] {
    return { count, chars, tooltip: `${count} 篇合计 ${chars.toLocaleString()} 字` };
  }

  private updateFileStatistics(root: string, files: ReadonlySet<string>): SidebarSnapshot | undefined {
    const replacements = new Map<string, SidebarFileNode>();
    const folders = new Set<string>();
    for (const rel of files) {
      if (!this.snapshotFiles.has(rel)) return undefined;
      const stats = this.statsFor(root, rel);
      if (!stats) return undefined;
      replacements.set(rel, this.fileNode(rel, stats));
      for (let dir = folderParent(rel); dir && !folders.has(dir); dir = folderParent(dir)) folders.add(dir);
    }
    const updateNodes = (nodes: readonly SidebarNode[]) => {
      let delta = 0;
      const updated = nodes.map((node): SidebarNode => {
        if (node.kind === 'file') {
          const replacement = replacements.get(node.relPath);
          if (!replacement) return node;
          delta += replacement.chars - node.chars;
          return replacement;
        }
        if (!folders.has(node.folderPath)) return node;
        const child = updateNodes(node.children);
        delta += child.delta;
        const totalChars = node.totalChars + child.delta;
        return {
          ...node,
          totalChars,
          tooltip: this.folderTooltip(node.folderPath, node.fileCount, totalChars),
          children: child.nodes,
        };
      });
      return { nodes: updated, delta };
    };
    const { nodes, delta } = updateNodes(this.snapshot.nodes);
    const { count, chars } = this.snapshot.summary;
    return { ...this.snapshot, nodes, summary: this.summary(count, chars + delta) };
  }

  private computeSnapshot(): SidebarSnapshot {
    const empty: SidebarSnapshot = {
      summary: { count: 0, chars: 0, tooltip: '' },
      nodes: [],
    };
    const root = this.getWorkspaceRoot();
    if (!root) return empty;
    const manifest = readProjectManifest(root);
    if (!isFolderGaozhiEnabled(root, manifest)) {
      this.statsCache.clear();
      return empty;
    }
    const { files, folders } = readManuscriptTree(root, this.includeMarkdown(), manifest);
    const fileSet = new Set(files);
    for (const key of this.statsCache.keys()) {
      if (!fileSet.has(key)) this.statsCache.delete(key);
    }

    const buildNodes = (blocks: readonly ManuscriptBlock[]) => {
      const nodes: SidebarNode[] = [];
      let count = 0;
      let chars = 0;
      for (const block of blocks) {
        if (block.kind === 'file') {
          const stats = this.statsFor(root, block.rel);
          if (!stats) continue;
          const node = this.fileNode(block.rel, stats);
          nodes.push(node);
          chars += node.chars;
          count += 1;
        } else {
          const child = buildNodes(block.children);
          const node: SidebarFolderNode = {
            kind: 'folder',
            folderPath: block.dir,
            name: path.posix.basename(block.dir),
            fileCount: child.count,
            totalChars: child.chars,
            tooltip: this.folderTooltip(block.dir, child.count, child.chars),
            children: child.nodes,
          };
          nodes.push(node);
          count += child.count;
          chars += child.chars;
        }
      }
      return { nodes, count, chars };
    };
    const { nodes, count, chars } = buildNodes(buildManuscriptBlocks(files, folders, manifest.dirOrder ?? []));
    return {
      summary: this.summary(count, chars),
      nodes,
    };
  }

  private sanitizeTargetForSnapshot(value: unknown): ManuscriptTarget | undefined {
    const target = sanitizeTarget(value);
    if (!target) return undefined;
    const exists = target.kind === 'file'
      ? this.snapshotFiles.has(target.relativePath)
      : this.snapshotFolders.has(target.folderPath);
    return exists ? target : undefined;
  }

  /** 快照生成后，目录可能已被移除或被替换为指向项目外的链接。 */
  private targetExists(item: ManuscriptTarget): boolean {
    const root = this.getWorkspaceRoot();
    if (!root) return false;
    const rel = item.kind === 'file' ? item.relativePath : item.folderPath;
    try {
      const parts = rel.split('/');
      let dir = root;
      for (const [index, part] of parts.entries()) {
        dir = path.join(dir, part);
        const stat = fs.lstatSync(dir);
        if (index === parts.length - 1 && item.kind === 'file') return stat.isFile();
        if (!stat.isDirectory()) return false;
      }
      return true;
    } catch {
      return false;
    }
  }

  private filterSelectionForSnapshot(list: unknown[]): ManuscriptTarget[] {
    const clean: ManuscriptTarget[] = [];
    const seen = new Set<string>();
    for (const raw of list) {
      const target = this.sanitizeTargetForSnapshot(raw);
      if (!target) continue;
      const key = targetKey(target);
      if (seen.has(key)) continue;
      seen.add(key);
      clean.push(target);
    }
    return clean;
  }

  private pruneSelectionToSnapshot(): boolean {
    const next = this.filterSelectionForSnapshot(this.selection);
    if (next.length === this.selection.length) return false;
    this.selection = next;
    this.onSelectionChanged?.(this.getSelection());
    return true;
  }

  private folderPathsOf(blocks: readonly ManuscriptBlock[]): string[] {
    const dirs: string[] = [];
    for (const block of blocks) {
      if (block.kind !== 'folder') continue;
      dirs.push(block.dir, ...this.folderPathsOf(block.children));
    }
    return dirs;
  }

  private folderEntriesRange(
    order: readonly string[],
    folderPath: string
  ): { first: number; last: number } {
    const prefix = `${folderPath}/`;
    let first = -1;
    let last = -1;
    for (let i = 0; i < order.length; i += 1) {
      if (!order[i].startsWith(prefix)) continue;
      if (first < 0) first = i;
      last = i;
    }
    return { first, last };
  }

  // ── 拖放 ──
  // 页面按指针位置给出明确落点（before / after / inside）：
  // - 文件：落在某章前/后按插入顺序排列（跨卷会先移动文件）；落在卷中间则移入该卷并排到卷末；
  // - 文件夹：只在同一层级里比较插入位置（before / after），不跨层级移动；
  // - 汇总行与空白处不是有效落点，不会把稿件搬出所在的卷。
  // 以树上显示的稿序计算落点，写回时保留隐藏条目的位置。
  private applyDrop(
    target: ManuscriptTarget,
    position: SidebarDropPosition,
    payload: SidebarDragPayload
  ): void {
    const root = this.getWorkspaceRoot();
    if (!root || !isFolderGaozhiEnabled(root)) return;
    if (payload.files.length === 0 && payload.folders.length === 0) return;

    const includeMarkdown = this.includeMarkdown();
    const manifest = readProjectManifest(root);
    if (manifest.unreadable) {
      void vscode.window.showWarningMessage('.gaozhi.json 格式有误，未移动；请先修正该文件。');
      return;
    }
    const dirOrder = manifest.dirOrder ?? [];
    const { files, folders: allFolders, manifestFiles } = readManuscriptTree(root, includeMarkdown, manifest);
    const allFiles = filesInTreeOrder(files);

    const fileSet = new Set(allFiles);
    const folderSet = new Set(allFolders);
    const targetExists =
      target.kind === 'file'
        ? fileSet.has(target.relativePath)
        : folderSet.has(target.folderPath);
    if (!targetExists || payload.files.some((rel) => !fileSet.has(rel)) ||
      payload.folders.some((dir) => !folderSet.has(dir))) {
      this.refresh();
      return;
    }

    const movedFiles: MovedFile[] = [];
    let order = allFiles.slice();
    let folderReordered = false;

    // 1) 文件拖放
    if (payload.files.length > 0 && target.kind === 'file' && payload.files.includes(target.relativePath)) {
      // 拖到自己身上：忽略
    } else if (payload.files.length > 0) {
      let destDir = '';
      if (target.kind === 'folder') {
        destDir = position === 'inside' ? target.folderPath : folderParent(target.folderPath);
      } else {
        const parent = path.posix.dirname(target.relativePath);
        destDir = parent === '.' ? '' : parent;
      }
      const draggedSet = new Set(payload.files);
      const dragged = allFiles.filter((rel) => draggedSet.has(rel));
      if (dragged.length > 0) {
        interface PlannedMove {
          oldRel: string;
          newRel: string;
          physical: boolean;
        }
        const planned: PlannedMove[] = [];
        const nameKey = (name: string): string => name.normalize('NFC').toLowerCase();
        let existingNames: Set<string>;
        try {
          existingNames = new Set(fs.readdirSync(path.join(root, destDir)).map(nameKey));
        } catch (err) {
          void vscode.window.showErrorMessage(`无法读取拖放目标：${err instanceof Error ? err.message : String(err)}`);
          return;
        }
        const taken = new Set<string>();
        const blocked: string[] = [];
        for (const oldRel of dragged) {
          const base = path.posix.basename(oldRel);
          const newRel = destDir ? `${destDir}/${base}` : base;
          // 按大小写不敏感判重：macOS / Windows 上仅大小写不同的目标会落到同一目录项
          const takenKey = nameKey(base);
          if (taken.has(takenKey)) {
            blocked.push(base);
            continue;
          }
          taken.add(takenKey);
          if (newRel === oldRel) {
            planned.push({ oldRel, newRel, physical: false });
            continue;
          }
          if (existingNames.has(takenKey)) {
            blocked.push(base);
            continue;
          }
          planned.push({ oldRel, newRel, physical: true });
        }
        if (blocked.length > 0) {
          void vscode.window.showWarningMessage(
            `没有移动：目标位置已有同名文件 ${blocked.join('、')}`
          );
        }
        const warnedBlocked = blocked.length;
        const done: PlannedMove[] = [];
        for (const move of planned) {
          if (!move.physical) {
            done.push(move);
            continue;
          }
          const oldAbs = path.join(root, move.oldRel);
          const newAbs = path.join(root, move.newRel);
          try {
            // 批内前一次移动可能已生成大小写不同的同项目标：落盘前再检查一次，绝不覆盖
            if (fs.lstatSync(newAbs, { throwIfNoEntry: false })) {
              blocked.push(path.posix.basename(move.newRel));
              continue;
            }
            fs.renameSync(oldAbs, newAbs);
            done.push(move);
            movedFiles.push({ oldRel: move.oldRel, newRel: move.newRel });
          } catch (err) {
            void vscode.window.showErrorMessage(
              `无法移动「${move.oldRel}」：${err instanceof Error ? err.message : String(err)}`
            );
          }
        }
        if (blocked.length > warnedBlocked) {
          void vscode.window.showWarningMessage(
            `没有移动：目标位置已有同名文件 ${blocked.slice(warnedBlocked).join('、')}`
          );
        }
        if (done.length > 0) {
          const removed = new Set(done.map((m) => m.oldRel));
          order = order.filter((rel) => !removed.has(rel));
          let insertAt = order.length;
          if (target.kind === 'file') {
            const targetIndex = order.indexOf(target.relativePath);
            if (targetIndex >= 0) {
              insertAt = position === 'before' ? targetIndex : targetIndex + 1;
            } else {
              void vscode.window.showWarningMessage('目标位置已变化，已把章节放在稿件顺序末尾。');
            }
          } else if (position === 'inside') {
            const range = this.folderEntriesRange(order, target.folderPath);
            if (range.last >= 0) {
              insertAt = range.last + 1;
            } else {
              const parent = folderParent(target.folderPath);
              if (parent) {
                const parentRange = this.folderEntriesRange(order, parent);
                if (parentRange.last >= 0) insertAt = parentRange.last + 1;
              }
            }
          } else {
            const range = this.folderEntriesRange(order, target.folderPath);
            if (range.first >= 0) {
              insertAt = position === 'before' ? range.first : range.last + 1;
            } else {
              // 空卷没有章节锚点：退回同层父目录末尾（或全书末尾）
              const parent = folderParent(target.folderPath);
              if (parent) {
                const parentRange = this.folderEntriesRange(order, parent);
                if (parentRange.last >= 0) insertAt = parentRange.last + 1;
              }
            }
          }
          order = order.slice(0, insertAt).concat(done.map((m) => m.newRel), order.slice(insertAt));
        }
      }
    }

    // 2) 文件夹拖放：只能在同层按明确落点重排，不能跨层级或拖进另一个文件夹
    if (payload.folders.length > 0 && target.kind === 'folder') {
      let ignored = false;
      if (position === 'inside') {
        ignored = payload.folders.some((dir) => folderSet.has(dir));
      } else {
        const targetParent = folderParent(target.folderPath);
        const valid: string[] = [];
        const seen = new Set<string>();
        for (const dir of payload.folders) {
          if (seen.has(dir)) continue;
          seen.add(dir);
          if (!folderSet.has(dir)) continue;
          if (
            dir === target.folderPath ||
            target.folderPath.startsWith(`${dir}/`) ||
            folderParent(dir) !== targetParent
          ) {
            ignored = true;
            continue;
          }
          valid.push(dir);
        }
        if (valid.length > 0) {
          // 将多选的卷作为一组移动，保持它们在原稿树里的先后顺序。
          const byFolder = new Map(valid.map((dir) => [dir, [] as string[]]));
          const groupOrder = new Set<string>();
          const remaining: string[] = [];
          const prefix = targetParent ? `${targetParent}/` : '';
          for (const rel of order) {
            const rest = rel.startsWith(prefix) ? rel.slice(prefix.length) : '';
            const slash = rest.indexOf('/');
            const dir = slash < 0 ? '' : prefix + rest.slice(0, slash);
            const group = byFolder.get(dir);
            if (group) {
              group.push(rel);
              groupOrder.add(dir);
            } else {
              remaining.push(rel);
            }
          }
          const moving = [...groupOrder].flatMap((dir) => byFolder.get(dir)!);
          if (moving.length > 0) {
            const range = this.folderEntriesRange(remaining, target.folderPath);
            const parentRange = targetParent ? this.folderEntriesRange(remaining, targetParent) : undefined;
            const insertAt = range.first >= 0
              ? (position === 'before' ? range.first : range.last + 1)
              : parentRange && parentRange.last >= 0 ? parentRange.last + 1 : remaining.length;
            order = remaining.slice(0, insertAt).concat(moving, remaining.slice(insertAt));
            folderReordered = true;
          } else {
            // 空卷没有章节可作为锚点，按树上的顺序直接调整 dirOrder。
            const dirs = this.folderPathsOf(buildManuscriptBlocks(order, allFolders, dirOrder));
            const selected = new Set(valid);
            const rest = dirs.filter((dir) => !selected.has(dir));
            const index = rest.indexOf(target.folderPath);
            rest.splice(index + (position === 'after' ? 1 : 0), 0, ...dirs.filter((dir) => selected.has(dir)));
            manifest.dirOrder = rest;
            folderReordered = true;
          }
        }
      }
      if (ignored) {
        void vscode.window.showInformationMessage(
          position === 'inside'
            ? '文件夹不能移进另一个文件夹，只能在同一层级里调整顺序。'
            : '文件夹目前只能在同一个层级里拖动排序。'
        );
      }
    }

    if (movedFiles.length > 0) {
      try {
        this.onFilesMoved?.(movedFiles);
      } catch {
        // 迁移失败不影响文件本身已经移动
      }
    }

    const visibleChanged =
      order.length !== allFiles.length || order.some((rel, index) => rel !== allFiles[index]);
    if (!visibleChanged && !folderReordered) return;

    if (visibleChanged) {
      let index = 0;
      manifest.files = manifestFiles.map((rel) => fileSet.has(rel) ? order[index++] : rel);
      const blocksNow = buildManuscriptBlocks(order, allFolders, dirOrder);
      manifest.dirOrder = this.folderPathsOf(blocksNow);
    }
    try {
      writeProjectManifest(root, manifest);
    } catch (err) {
      void vscode.window.showErrorMessage(
        `更改已生效，但写入 .gaozhi.json 失败：${err instanceof Error ? err.message : String(err)}。请检查该文件是否只读或被占用。`
      );
    }
    this.refresh();
  }
}
