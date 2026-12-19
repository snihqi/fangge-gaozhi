/**
 * Manuscript Tree Provider（原稿ツリー：フォルダー表示・全体集計・並び替え・ドラッグ＆ドロップ）
 */

import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { countManuscript, ManuscriptStats } from '../core/counter';
import {
  EDITOR_VIEW_TYPE,
  getOrderedManuscriptFiles,
  isFolderGaozhiEnabled,
  listManuscriptFolders,
  readProjectManifest,
  writeProjectManifest,
} from '../services/workspaceService';

const DRAG_MIME = 'application/vnd.code.tree.gaozhi.manuscripts';

type TreeItemKind = 'summary' | 'folder' | 'file';

interface TreeItemOptions {
  kind: TreeItemKind;
  relativePath?: string;
  fullPath?: string;
  stats?: ManuscriptStats;
  folderPath?: string;
}

interface DragPayload {
  files: string[];
  folders: string[];
}

type BlockNode =
  | { kind: 'file'; rel: string }
  | { kind: 'folder'; dir: string; children: BlockNode[] };

interface MovedFile {
  oldRel: string;
  newRel: string;
}

export class ManuscriptTreeItem extends vscode.TreeItem {
  public readonly kind: TreeItemKind;
  public readonly relativePath?: string;
  public readonly fullPath?: string;
  public stats?: ManuscriptStats;
  public readonly folderPath?: string;

  constructor(
    label: string,
    collapsibleState: vscode.TreeItemCollapsibleState,
    options: TreeItemOptions
  ) {
    super(label, collapsibleState);
    this.kind = options.kind;
    this.relativePath = options.relativePath;
    this.fullPath = options.fullPath;
    this.stats = options.stats;
    this.folderPath = options.folderPath;

    if (this.kind === 'file' && this.relativePath && this.fullPath && this.stats) {
      this.id = `file:${this.relativePath}`;
      this.contextValue = 'manuscriptFile';
      this.applyStats(this.stats);
      this.resourceUri = vscode.Uri.file(this.fullPath);
      this.command = {
        command: 'vscode.openWith',
        title: '用稿纸编辑器打开',
        arguments: [vscode.Uri.file(this.fullPath), EDITOR_VIEW_TYPE],
      };
    } else if (this.kind === 'folder' && this.folderPath) {
      this.id = `folder:${this.folderPath}`;
      this.contextValue = 'manuscriptFolder';
      this.iconPath = new vscode.ThemeIcon('folder');
    } else {
      this.id = 'summary';
      this.contextValue = 'manuscriptSummary';
      this.iconPath = new vscode.ThemeIcon('library');
    }
  }

  /** 字数/页数变化时刷新显示（同一节点对象保留，供原稿树定位选中用） */
  public applyStats(stats: ManuscriptStats): void {
    this.stats = stats;
    if (this.kind !== 'file' || !this.relativePath) return;
    this.description = `${stats.effectiveChars.toLocaleString()} 字 (${stats.sheets400} 页)`;
    this.tooltip = `${this.relativePath}\n实际字数：${stats.effectiveChars.toLocaleString()} 字\n含空白：${stats.charsWithSpaces.toLocaleString()} 字\n400字稿纸换算：${stats.sheets400} 页（实际排版：${stats.layoutPages} 页 / ${stats.layoutLines} 行）`;
  }
}

export class ManuscriptTreeProvider
  implements
    vscode.TreeDataProvider<ManuscriptTreeItem>,
    vscode.TreeDragAndDropController<ManuscriptTreeItem>
{
  private _onDidChangeTreeData = new vscode.EventEmitter<
    ManuscriptTreeItem | undefined | void
  >();
  readonly onDidChangeTreeData = this._onDidChangeTreeData.event;

  readonly dragMimeTypes = [DRAG_MIME];
  readonly dropMimeTypes = [DRAG_MIME];

  /** 字数缓存：按文件 mtime + 大小失效，保存一章时只重读那一章 */
  private statsCache = new Map<string, { mtimeMs: number; size: number; stats: ManuscriptStats }>();
  private statsCacheKey = '';
  /** 节点对象缓存：TreeView.reveal 需要与 getChildren 返回同一个对象 */
  private fileItems = new Map<string, ManuscriptTreeItem>();
  private folderItems = new Map<string, ManuscriptTreeItem>();
  /** 节点缓存所属的工作区根目录：换书 / 换根后旧节点路径会过期，整批丢弃 */
  private itemsRoot = '';

  constructor(
    private readonly getWorkspaceRoot: () => string | undefined,
    private readonly extensionUri?: vscode.Uri,
    /** 拖放导致文件真正换了路径时通知宿主，把自动备份精确迁走 */
    private readonly onFilesMoved?: (moves: readonly MovedFile[]) => void
  ) {}

  private customIcon(name: 'folder' | 'manuscript'): { light: vscode.Uri; dark: vscode.Uri } | undefined {
    if (!this.extensionUri) return undefined;
    const base = vscode.Uri.joinPath(this.extensionUri, 'assets', 'icons');
    return {
      light: vscode.Uri.joinPath(base, `${name}-light.svg`),
      dark: vscode.Uri.joinPath(base, `${name}-dark.svg`),
    };
  }

  public refresh(): void {
    this._onDidChangeTreeData.fire();
  }

  public getTreeItem(element: ManuscriptTreeItem): vscode.TreeItem {
    return element;
  }

  private readConfig(): { charsPerLine: number; linesPerPage: number; includeMarkdown: boolean } {
    const config = vscode.workspace.getConfiguration('gaozhi');
    return {
      charsPerLine: config.get<number>('charsPerLine', 20),
      linesPerPage: config.get<number>('linesPerPage', 20),
      includeMarkdown: config.get<boolean>('includeMarkdown') === true,
    };
  }

  private statsFor(
    root: string,
    relPath: string,
    cacheKey: string,
    charsPerLine: number,
    linesPerPage: number
  ): ManuscriptStats | undefined {
    if (this.statsCacheKey !== cacheKey) {
      this.statsCache.clear();
      this.statsCacheKey = cacheKey;
    }
    try {
      const fullPath = path.join(root, relPath);
      const stat = fs.statSync(fullPath);
      const cached = this.statsCache.get(relPath);
      if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) return cached.stats;
      const content = fs.readFileSync(fullPath, 'utf-8');
      const stats = countManuscript(content, charsPerLine, linesPerPage);
      this.statsCache.set(relPath, { mtimeMs: stat.mtimeMs, size: stat.size, stats });
      return stats;
    } catch {
      this.statsCache.delete(relPath);
      return undefined;
    }
  }

  private syncItemsRoot(root: string): void {
    if (this.itemsRoot === root) return;
    this.itemsRoot = root;
    this.fileItems.clear();
    this.folderItems.clear();
  }

  private getFileItem(relPath: string, stats: ManuscriptStats): ManuscriptTreeItem {
    let item = this.fileItems.get(relPath);
    if (!item) {
      item = new ManuscriptTreeItem(path.posix.basename(relPath), vscode.TreeItemCollapsibleState.None, {
        kind: 'file',
        relativePath: relPath,
        fullPath: path.join(this.getWorkspaceRoot() ?? '', relPath),
        stats,
      });
      const icon = this.customIcon('manuscript');
      if (icon) item.iconPath = icon;
      this.fileItems.set(relPath, item);
    } else {
      item.applyStats(stats);
    }
    return item;
  }

  private getFolderItem(folderPath: string): ManuscriptTreeItem {
    let item = this.folderItems.get(folderPath);
    if (!item) {
      item = new ManuscriptTreeItem(
        path.posix.basename(folderPath),
        vscode.TreeItemCollapsibleState.Expanded,
        { kind: 'folder', folderPath }
      );
      const icon = this.customIcon('folder');
      if (icon) item.iconPath = icon;
      this.folderItems.set(folderPath, item);
    }
    return item;
  }

  /** 供 TreeView.reveal 用：确保文件节点及其祖先对象存在；节点都来自缓存，能被树识别 */
  public ensureFileItem(relPath: string): ManuscriptTreeItem | undefined {
    const root = this.getWorkspaceRoot();
    if (!root) return undefined;
    this.syncItemsRoot(root);
    const cfg = this.readConfig();
    const cacheKey = `${root}|${cfg.charsPerLine}|${cfg.linesPerPage}|${cfg.includeMarkdown}`;
    const stats = this.statsFor(root, relPath, cacheKey, cfg.charsPerLine, cfg.linesPerPage);
    if (!stats) {
      this.fileItems.delete(relPath);
      return undefined;
    }
    return this.getFileItem(relPath, stats);
  }

  /** 原稿树使用可折叠层级，VS Code 定位文件节点时需要父节点 */
  public getParent(element: ManuscriptTreeItem): ManuscriptTreeItem | undefined {
    const root = this.getWorkspaceRoot();
    if (root) this.syncItemsRoot(root);
    if (element.kind === 'file' && element.relativePath) {
      const dir = path.posix.dirname(element.relativePath);
      return dir === '.' ? undefined : this.getFolderItem(dir);
    }
    if (element.kind === 'folder' && element.folderPath) {
      const dir = path.posix.dirname(element.folderPath);
      return dir === '.' ? undefined : this.getFolderItem(dir);
    }
    return undefined;
  }

  /**
   * 按稿件顺序把当前目录拆成「文件块 / 文件夹块」的显示序列：
   * 根下的序章、后记保持它们在稿序里的位置，不会被统一推到卷后面；
   * 还没有章节的空文件夹按 dirOrder / 名字排在后面。
   */
  private buildBlocks(
    dir: string,
    files: readonly string[],
    allFolders: readonly string[],
    dirOrder: readonly string[]
  ): BlockNode[] {
    const prefix = dir ? `${dir}/` : '';
    const seen = new Set<string>();
    const blocks: BlockNode[] = [];
    for (const rel of files) {
      if (prefix && !rel.startsWith(prefix)) continue;
      const rest = prefix ? rel.slice(prefix.length) : rel;
      if (!rest) continue;
      const slash = rest.indexOf('/');
      if (slash < 0) {
        blocks.push({ kind: 'file', rel });
      } else {
        const childName = rest.slice(0, slash);
        const childDir = dir ? `${dir}/${childName}` : childName;
        if (!seen.has(childDir)) {
          seen.add(childDir);
          blocks.push({
            kind: 'folder',
            dir: childDir,
            children: this.buildBlocks(childDir, files, allFolders, dirOrder),
          });
        }
      }
    }
    const parentKey = dir || '.';
    const rank = new Map<string, number>();
    dirOrder.forEach((p, i) => {
      if (!rank.has(p)) rank.set(p, i);
    });
    const unseen = allFolders
      .filter((f) => path.posix.dirname(f) === parentKey && !seen.has(f))
      .sort(
        (a, b) =>
          (rank.get(a) ?? Number.MAX_SAFE_INTEGER) - (rank.get(b) ?? Number.MAX_SAFE_INTEGER) ||
          a.localeCompare(b, 'zh')
      );
    for (const childDir of unseen) {
      blocks.push({
        kind: 'folder',
        dir: childDir,
        children: this.buildBlocks(childDir, files, allFolders, dirOrder),
      });
    }
    return blocks;
  }

  private flattenBlocks(blocks: readonly BlockNode[]): string[] {
    const files: string[] = [];
    for (const block of blocks) {
      if (block.kind === 'file') files.push(block.rel);
      else files.push(...this.flattenBlocks(block.children));
    }
    return files;
  }

  private folderPathsOf(blocks: readonly BlockNode[]): string[] {
    const dirs: string[] = [];
    for (const block of blocks) {
      if (block.kind !== 'folder') continue;
      dirs.push(block.dir, ...this.folderPathsOf(block.children));
    }
    return dirs;
  }

  private findFolderBlock(blocks: readonly BlockNode[], dir: string): BlockNode | undefined {
    for (const block of blocks) {
      if (block.kind !== 'folder') continue;
      if (block.dir === dir) return block;
      if (dir.startsWith(`${block.dir}/`)) {
        const inner = this.findFolderBlock(block.children, dir);
        if (inner) return inner;
      }
    }
    return undefined;
  }

  /** 在同一层的块序列里把 source 文件夹移动到 target 前 / 后（跟随拖动方向） */
  private reorderFolderBlock(blocks: BlockNode[], sourceDir: string, targetDir: string): boolean {
    const parent = path.posix.dirname(sourceDir);
    const parentDir = parent === '.' ? '' : parent;
    let siblings: BlockNode[];
    if (!parentDir) {
      siblings = blocks;
    } else {
      const parentBlock = this.findFolderBlock(blocks, parentDir);
      if (!parentBlock || parentBlock.kind !== 'folder') return false;
      siblings = parentBlock.children;
    }
    const si = siblings.findIndex((b) => b.kind === 'folder' && b.dir === sourceDir);
    const ti = siblings.findIndex((b) => b.kind === 'folder' && b.dir === targetDir);
    if (si < 0 || ti < 0 || si === ti) return false;
    const [node] = siblings.splice(si, 1);
    const newTarget = siblings.findIndex((b) => b.kind === 'folder' && b.dir === targetDir);
    if (newTarget < 0) {
      siblings.splice(si, 0, node);
      return false;
    }
    // 从上往下拖落在目标后面；从下往上拖落在目标前面
    const insertAt = si < ti ? newTarget + 1 : newTarget;
    siblings.splice(insertAt, 0, node);
    return true;
  }

  private makeFolderItem(
    folderPath: string,
    allFolders: readonly string[],
    allFiles: readonly string[],
    statsFor: (relPath: string) => ManuscriptStats | undefined
  ): ManuscriptTreeItem {
    const prefix = `${folderPath}/`;
    const hasChildren =
      allFiles.some((rel) => rel.startsWith(prefix)) ||
      allFolders.some((dir) => dir.startsWith(prefix));
    let fileCount = 0;
    let totalChars = 0;
    let totalSheets = 0;
    for (const rel of allFiles) {
      if (!rel.startsWith(prefix)) continue;
      const stats = statsFor(rel);
      if (!stats) continue;
      fileCount += 1;
      totalChars += stats.effectiveChars;
      totalSheets += stats.sheets400;
    }
    const item = this.getFolderItem(folderPath);
    // 已有子项时不再每次刷新都重设展开状态，避免把用户手动折叠的卷重新展开
    if (!hasChildren) {
      item.collapsibleState = vscode.TreeItemCollapsibleState.None;
    } else if (item.collapsibleState === vscode.TreeItemCollapsibleState.None) {
      item.collapsibleState = vscode.TreeItemCollapsibleState.Expanded;
    }
    item.description = fileCount > 0 ? `${fileCount} 篇 · ${totalChars.toLocaleString()} 字` : '无章节';
    item.tooltip = `${folderPath}\n${fileCount} 篇 · ${totalChars.toLocaleString()} 字 · ${totalSheets} 页（400 字稿纸）`;
    return item;
  }

  private blocksToItems(
    blocks: readonly BlockNode[],
    allFolders: readonly string[],
    files: readonly string[],
    statsFor: (relPath: string) => ManuscriptStats | undefined
  ): ManuscriptTreeItem[] {
    const items: ManuscriptTreeItem[] = [];
    for (const block of blocks) {
      if (block.kind === 'file') {
        const stats = statsFor(block.rel);
        if (stats) items.push(this.getFileItem(block.rel, stats));
      } else {
        items.push(this.makeFolderItem(block.dir, allFolders, files, statsFor));
      }
    }
    return items;
  }

  public async getChildren(element?: ManuscriptTreeItem): Promise<ManuscriptTreeItem[]> {
    const root = this.getWorkspaceRoot();
    if (!root || !isFolderGaozhiEnabled(root)) {
      return [];
    }
    this.syncItemsRoot(root);
    const cfg = this.readConfig();
    const cacheKey = `${root}|${cfg.charsPerLine}|${cfg.linesPerPage}|${cfg.includeMarkdown}`;
    const files = getOrderedManuscriptFiles(root, cfg.includeMarkdown);
    const allFolders = listManuscriptFolders(root);
    const dirOrder = readProjectManifest(root).dirOrder ?? [];
    const statsFor = (relPath: string) =>
      this.statsFor(root, relPath, cacheKey, cfg.charsPerLine, cfg.linesPerPage);

    if (element) {
      if (element.kind !== 'folder' || !element.folderPath) return [];
      const blocks = this.buildBlocks(element.folderPath, files, allFolders, dirOrder);
      return this.blocksToItems(blocks, allFolders, files, statsFor);
    }

    // 根节点：清掉已不存在文件的缓存节点；字数只重读 mtime / 大小有变化的稿件
    const fileSet = new Set(files);
    const folderSet = new Set(allFolders);
    for (const key of [...this.fileItems.keys()]) {
      if (!fileSet.has(key)) this.fileItems.delete(key);
    }
    for (const key of [...this.folderItems.keys()]) {
      if (!folderSet.has(key)) this.folderItems.delete(key);
    }
    for (const key of [...this.statsCache.keys()]) {
      if (!fileSet.has(key)) this.statsCache.delete(key);
    }
    let totalEffective = 0;
    let totalWithSpaces = 0;
    let totalLayoutLines = 0;
    let presentCount = 0;
    for (const rel of files) {
      const stats = statsFor(rel);
      if (!stats) continue;
      presentCount += 1;
      totalEffective += stats.effectiveChars;
      totalWithSpaces += stats.charsWithSpaces;
      totalLayoutLines += stats.layoutLines;
    }
    const totalSheets400 = totalWithSpaces === 0 ? 0 : Math.ceil(totalWithSpaces / 400);
    const summaryItem = new ManuscriptTreeItem(
      `${presentCount} 篇 · ${totalEffective.toLocaleString()} 字 · ${totalSheets400} 页`,
      vscode.TreeItemCollapsibleState.None,
      { kind: 'summary' }
    );
    summaryItem.tooltip = `${presentCount} 篇合计 ${totalEffective.toLocaleString()} 字（400 字稿纸 ${totalSheets400} 页 / 实际排版 ${totalLayoutLines} 行）`;

    const blocks = this.buildBlocks('', files, allFolders, dirOrder);
    return [summaryItem, ...this.blocksToItems(blocks, allFolders, files, statsFor)];
  }

  // ── 拖放 ──
  // 文件：拖到别的卷＝把文件移进该卷并排到卷末；拖到同卷某章上＝按方向排到它前/后
  // 文件夹：同层里拖到另一个文件夹上＝按方向排到它前/后（顺序写入稿件顺序）
  // 汇总行与空白处不是有效落点，不会把稿件搬出所在的卷。
  public handleDrag(source: readonly ManuscriptTreeItem[], dataTransfer: vscode.DataTransfer): void {
    const payload: DragPayload = { files: [], folders: [] };
    for (const item of source) {
      if (item.kind === 'file' && item.relativePath) payload.files.push(item.relativePath);
      else if (item.kind === 'folder' && item.folderPath) payload.folders.push(item.folderPath);
    }
    if (payload.files.length === 0 && payload.folders.length === 0) return;
    dataTransfer.set(DRAG_MIME, new vscode.DataTransferItem(payload));
  }

  private parseDragPayload(dataTransfer: vscode.DataTransfer): DragPayload {
    const raw = dataTransfer.get(DRAG_MIME)?.value;
    const result: DragPayload = { files: [], folders: [] };
    if (Array.isArray(raw)) {
      result.files = raw.filter((x): x is string => typeof x === 'string');
    } else if (raw && typeof raw === 'object') {
      const obj = raw as Partial<DragPayload>;
      if (Array.isArray(obj.files)) result.files = obj.files.filter((x): x is string => typeof x === 'string');
      if (Array.isArray(obj.folders)) result.folders = obj.folders.filter((x): x is string => typeof x === 'string');
    }
    return result;
  }

  public async handleDrop(
    target: ManuscriptTreeItem | undefined,
    dataTransfer: vscode.DataTransfer
  ): Promise<void> {
    const root = this.getWorkspaceRoot();
    if (!root || !isFolderGaozhiEnabled(root)) return;
    // 汇总行、空白处不是落点；只有落在章节或文件夹上才处理
    if (!target || (target.kind !== 'file' && target.kind !== 'folder')) return;
    const payload = this.parseDragPayload(dataTransfer);
    if (payload.files.length === 0 && payload.folders.length === 0) return;

    const cfg = this.readConfig();
    const manifest = readProjectManifest(root);
    if (manifest.unreadable) {
      void vscode.window.showWarningMessage('.gaozhi.json 格式有误，未移动；请先修正该文件。');
      return;
    }
    const dirOrder = manifest.dirOrder ?? [];
    let changed = false;

    // 1) 文件拖放
    if (payload.files.length > 0 && (target.kind === 'folder' || target.kind === 'file')) {
      const allFiles = getOrderedManuscriptFiles(root, cfg.includeMarkdown);
      let targetDir = '';
      let targetFileRel: string | undefined;
      if (target.kind === 'folder' && target.folderPath) {
        targetDir = target.folderPath;
      } else if (target.kind === 'file' && target.relativePath) {
        targetDir = path.posix.dirname(target.relativePath);
        if (targetDir === '.') targetDir = '';
        targetFileRel = target.relativePath;
      }

      interface Move {
        oldRel: string;
        newRel: string;
        physical: boolean;
      }
      const planned: Move[] = [];
      const taken = new Set<string>();
      const blocked: string[] = [];
      for (const oldRel of payload.files) {
        if (!allFiles.includes(oldRel)) continue;
        const base = path.posix.basename(oldRel);
        const newRel = targetDir ? `${targetDir}/${base}` : base;
        if (taken.has(newRel)) continue;
        taken.add(newRel);
        if (newRel === oldRel) {
          if (targetFileRel && targetFileRel !== oldRel) planned.push({ oldRel, newRel, physical: false });
          continue;
        }
        if (fs.existsSync(path.join(root, newRel))) {
          blocked.push(base);
          continue;
        }
        planned.push({ oldRel, newRel, physical: true });
      }
      if (blocked.length > 0) {
        void vscode.window.showWarningMessage(`没有移动：目标位置已有同名文件 ${blocked.join('、')}`);
      }
      const done: Move[] = [];
      for (const move of planned) {
        if (!move.physical) {
          done.push(move);
          continue;
        }
        try {
          fs.mkdirSync(path.dirname(path.join(root, move.newRel)), { recursive: true });
          fs.renameSync(path.join(root, move.oldRel), path.join(root, move.newRel));
          done.push(move);
        } catch (err) {
          void vscode.window.showErrorMessage(
            `无法移动「${move.oldRel}」：${err instanceof Error ? err.message : String(err)}`
          );
        }
      }
      if (done.length > 0) {
        const movedOld = new Set(done.map((m) => m.oldRel));
        const order = allFiles.filter((f) => !movedOld.has(f));
        const targetIdxOriginal = targetFileRel ? allFiles.indexOf(targetFileRel) : -1;
        let insertedAfterTarget = 0;
        for (const move of done) {
          let insertAt = -1;
          if (targetFileRel && targetIdxOriginal >= 0 && order.includes(targetFileRel)) {
            const targetNow = order.indexOf(targetFileRel);
            const sourceOriginal = allFiles.indexOf(move.oldRel);
            if (sourceOriginal >= 0 && sourceOriginal < targetIdxOriginal) {
              insertAt = targetNow + 1 + insertedAfterTarget;
              insertedAfterTarget += 1;
            } else {
              insertAt = targetNow;
            }
          } else if (move.physical && targetDir) {
            let last = -1;
            order.forEach((f, i) => {
              if (f.startsWith(`${targetDir}/`)) last = i;
            });
            insertAt = last >= 0 ? last + 1 : order.length;
          } else if (move.physical) {
            insertAt = order.length;
          }
          if (insertAt < 0) insertAt = order.length;
          order.splice(insertAt, 0, move.newRel);
        }
        manifest.files = order;
        changed = true;
        const physical = done.filter((m) => m.physical).map(({ oldRel, newRel }) => ({ oldRel, newRel }));
        if (physical.length > 0) {
          try {
            this.onFilesMoved?.(physical);
          } catch {
            // 迁移失败不影响文件本身已经移动
          }
        }
      }
    }

    // 2) 文件夹拖放（同层重排，保留根下散篇的位置）
    if (payload.folders.length > 0 && target.kind === 'folder' && target.folderPath) {
      const allFolders = listManuscriptFolders(root);
      const filesNow = getOrderedManuscriptFiles(root, cfg.includeMarkdown);
      const blocks = this.buildBlocks('', filesNow, allFolders, dirOrder);
      const targetFolder = target.folderPath;
      let reordered = false;
      let ignored = false;
      for (const sourceFolder of payload.folders) {
        if (!allFolders.includes(sourceFolder)) continue;
        if (
          path.posix.dirname(sourceFolder) !== path.posix.dirname(targetFolder) ||
          sourceFolder === targetFolder ||
          targetFolder.startsWith(`${sourceFolder}/`)
        ) {
          ignored = true;
          continue;
        }
        if (this.reorderFolderBlock(blocks, sourceFolder, targetFolder)) reordered = true;
      }
      if (reordered) {
        manifest.files = this.flattenBlocks(blocks);
        manifest.dirOrder = this.folderPathsOf(blocks);
        changed = true;
      }
      if (ignored) {
        void vscode.window.showInformationMessage('文件夹目前只能在同一个层级里拖动排序。');
      }
    }

    if (!changed) return;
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
