/**
 * Workspace Isolation & Project Configuration Service (対象フォルダー限定管理サービス)
 * 指定されたフォルダーの .vscode/settings.json と .gaozhi.json のみを操作し、他のプロジェクトには一切干渉しない。
 */

import { randomUUID } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { applyEdits, modify, parse, ParseError } from 'jsonc-parser';
import { GaozhiConfig } from '../core/theme';

export const GAOZHI_PROJECT_FILE = '.gaozhi.json';
export const EDITOR_VIEW_TYPE = 'gaozhi.editor';

export interface GaozhiProjectManifest {
  version: number;
  title: string;
  files: string[];
  /** 文件夹的显示顺序（相对路径的深度优先序列）；缺省时按稿序里各卷第一次出现排 */
  dirOrder?: string[];
  config?: Partial<GaozhiConfig>;
  enabled?: boolean;
  previousSettings?: { enabled?: unknown; associations: Record<string, unknown> };
  /** 只是读失败时的内存标记（.gaozhi.json 格式有误）；不会写回文件 */
  unreadable?: boolean;
}

const IGNORED_DIRS = new Set([
  'node_modules',
  '.git',
  '.vscode',
  '.memory',
  'dist',
  'out',
  'docs',
]);

/** 原稿树与扫描会跳过的文件夹名（依赖 / 构建 / 文档目录），新建和重命名时不要用它们 */
export function isIgnoredFolderName(name: string): boolean {
  return IGNORED_DIRS.has(name);
}

const IGNORED_FILES = new Set([
  'README.md',
  'CHANGELOG.md',
  'AGENTS.md',
  'CLAUDE.md',
  'LICENSE.md',
]);

/** 判断文件事件是否可能影响原稿树，路径相对于写作文件夹。 */
export function isManuscriptTreePath(relativePath: string, includeMarkdown: boolean): boolean {
  const parts = relativePath.split(path.sep);
  const name = parts.pop() ?? '';
  const ext = path.extname(name).toLowerCase();
  return !name.startsWith('.') && !IGNORED_FILES.has(name) &&
    (ext === '.txt' || (includeMarkdown && ext === '.md')) &&
    parts.every((dir) => !dir.startsWith('.') && !isIgnoredFolderName(dir));
}

/**
 * 稿件在扩展外被移动 / 改名后，判断旧路径是否还算「同一本书」的记录：
 * - 旧路径在当前写作文件夹内：同书内部移动，算；
 * - 旧路径不在当前写作文件夹内：只有沿着旧章节逐级向上，已经找不到仍在原处的
 *   写作文件夹（含 .gaozhi.json 的目录，即整本书被搬走或改名）时才算；
 *   旧写作文件夹还在原处（只删了某章或某卷）时不算，避免把别的书的记录接过来。
 */
export function isSameBookOrMoved(oldPath: string, workspaceRoot: string): boolean {
  const rel = path.relative(workspaceRoot, oldPath);
  const outside = rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel);
  if (rel !== '' && !outside) return true;
  let dir = path.dirname(oldPath);
  while (true) {
    if (fs.existsSync(path.join(dir, GAOZHI_PROJECT_FILE))) return false;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return true;
}

/**
 * 対象ディレクトリ直下に .gaozhi.json が存在するか、または .vscode/settings.json で有効化されているか判定する
 */
export function isFolderGaozhiEnabled(
  workspaceRoot: string,
  manifest?: GaozhiProjectManifest
): boolean {
  const manifestPath = path.join(workspaceRoot, GAOZHI_PROJECT_FILE);
  if (fs.existsSync(manifestPath)) {
    return (manifest ?? readProjectManifest(workspaceRoot)).enabled !== false;
  }
  const settingsPath = path.join(workspaceRoot, '.vscode', 'settings.json');
  if (fs.existsSync(settingsPath)) {
    try {
      const raw = fs.readFileSync(settingsPath, 'utf-8');
      const parsed = parse(raw);
      return Boolean(parsed['gaozhi.enabled']);
    } catch {
      return false;
    }
  }
  return false;
}

/** 扫描稿件和文件夹，保留空文件夹。不可读的子目录不影响其他卷。 */
function scanManuscriptEntries(workspaceRoot: string, subDir: string, includeMarkdown: boolean) {
  const files: string[] = [];
  const folders: string[] = [];
  const hiddenMarkdown = new Set<string>();
  const unreadableDirs = new Set<string>();
  const visit = (dir: string): void => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(path.join(workspaceRoot, dir), { withFileTypes: true });
    } catch {
      unreadableDirs.add(dir);
      return;
    }
    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue;
      const rel = dir ? `${dir}/${entry.name}` : entry.name;
      if (entry.isDirectory() && !isIgnoredFolderName(entry.name)) {
        folders.push(rel);
        visit(rel);
      } else if (entry.isFile() && !IGNORED_FILES.has(entry.name)) {
        const ext = path.extname(entry.name).toLowerCase();
        if (ext === '.txt' || (includeMarkdown && ext === '.md')) files.push(rel);
        else if (ext === '.md') hiddenMarkdown.add(rel);
      }
    }
  };
  visit(subDir);
  return {
    hiddenMarkdown,
    unreadableDirs,
    files: files.sort((a, b) => a.localeCompare(b, 'ja')),
    folders: folders.sort((a, b) => a.localeCompare(b, 'ja')),
  };
}

export function listManuscriptFolders(workspaceRoot: string, subDir: string = ''): string[] {
  return scanManuscriptEntries(workspaceRoot, subDir, false).folders;
}

/**
 * .gaozhi.json を読み込む（存在しない場合はデフォルト値を返す）
 */
export function readProjectManifest(workspaceRoot: string): GaozhiProjectManifest {
  const manifestPath = path.join(workspaceRoot, GAOZHI_PROJECT_FILE);
  const defaultTitle = path.basename(workspaceRoot);

  if (fs.existsSync(manifestPath)) {
    try {
      if (!fs.lstatSync(manifestPath).isFile()) throw new Error('清单不是普通文件');
      const raw = fs.readFileSync(manifestPath, 'utf-8').replace(/^\uFEFF/, '');
      const parsed: unknown = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('清单不是对象');
      }
      const data = parsed as Partial<GaozhiProjectManifest>;
      return {
        version: data.version ?? 1,
        title: typeof data.title === 'string' ? data.title : defaultTitle,
        files: Array.isArray(data.files) ? data.files.filter((f): f is string => typeof f === 'string') : [],
        dirOrder: Array.isArray(data.dirOrder)
          ? data.dirOrder.filter((p): p is string => typeof p === 'string')
          : undefined,
        config: data.config ?? {},
        enabled: data.enabled,
        previousSettings: data.previousSettings,
      };
    } catch {
      // 格式坏了：给出内存里的默认结构，但标记 unreadable，保证不把原文件覆盖掉
      return {
        version: 1,
        title: defaultTitle,
        files: [],
        config: {},
        unreadable: true,
      };
    }
  }

  return {
    version: 1,
    title: defaultTitle,
    files: [],
    config: {},
  };
}

/**
 * .gaozhi.json を保存する
 */
export function writeProjectManifest(
  workspaceRoot: string,
  manifest: GaozhiProjectManifest
): void {
  if (manifest.unreadable) {
    throw new Error('.gaozhi.json 格式有误，未改写该文件；请先修正它。');
  }
  const manifestPath = path.join(workspaceRoot, GAOZHI_PROJECT_FILE);
  const existing = fs.lstatSync(manifestPath, { throwIfNoEntry: false });
  if (existing && !existing.isFile()) throw new Error('.gaozhi.json 必须是项目中的普通文件。');
  const { unreadable: _ignored, ...clean } = manifest;
  if (existing) fs.accessSync(manifestPath, fs.constants.W_OK);
  const tmp = manifestPath + '.' + randomUUID() + '.tmp';
  const fd = fs.openSync(tmp, 'wx', existing?.mode);
  try {
    try {
      fs.writeFileSync(fd, JSON.stringify(clean, null, 2) + '\n', 'utf-8');
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmp, manifestPath);
  } catch (err) {
    fs.rmSync(tmp, { force: true });
    throw err;
  }
}

function collectManuscripts(workspaceRoot: string, includeMarkdown: boolean, manifest: GaozhiProjectManifest) {
  const { files, folders, hiddenMarkdown, unreadableDirs } = scanManuscriptEntries(workspaceRoot, '', includeMarkdown);
  const remaining = new Set(files);
  const ordered: string[] = [];
  const manifestFiles: string[] = [];
  // 扫描失败不等于章节已删除。只保留原位置，不把不可读的条目交给打开或导出命令。
  const inaccessible = (rel: string): boolean => {
    if (!unreadableDirs.size) return false;
    if (!/\.(txt|md)$/i.test(rel) || rel.includes('\\') || /^[A-Za-z]:/.test(rel)) return false;
    if (rel.split('/').some((part) => !part || part.startsWith('.'))) return false;
    if (unreadableDirs.has('')) return true;
    for (let i = rel.indexOf('/'); i >= 0; i = rel.indexOf('/', i + 1)) {
      if (unreadableDirs.has(rel.slice(0, i))) return true;
    }
    return false;
  };
  for (const rel of new Set(manifest.files)) {
    if (remaining.delete(rel)) ordered.push(rel);
    else if (!hiddenMarkdown.has(rel) && !inaccessible(rel)) continue;
    manifestFiles.push(rel);
  }
  for (const rel of remaining) {
    ordered.push(rel);
    manifestFiles.push(rel);
  }
  return { files: ordered, folders, manifestFiles };
}

/**
 * 取出当前设置下可见的稿件（按 .gaozhi.json 的稿序，新增的排在末尾）。
 * 写回清单时保留当前设置下暂不显示的合法 .md 条目及其相对位置，
 * 避免关闭 .md 接管或启动刷新时丢掉它们原来的稿序。
 */
export function getOrderedManuscriptFiles(workspaceRoot: string, includeMarkdown: boolean = false): string[] {
  return readManuscriptTree(workspaceRoot, includeMarkdown).files;
}

export function readManuscriptTree(
  workspaceRoot: string,
  includeMarkdown: boolean,
  manifest = readProjectManifest(workspaceRoot)
): { files: string[]; folders: string[]; manifestFiles: string[] } {
  const tree = collectManuscripts(workspaceRoot, includeMarkdown, manifest);
  const { manifestFiles } = tree;
  if (!manifest.unreadable && fs.existsSync(path.join(workspaceRoot, GAOZHI_PROJECT_FILE))) {
    if (manifestFiles.length !== manifest.files.length || manifestFiles.some((rel, i) => rel !== manifest.files[i])) {
      try {
        writeProjectManifest(workspaceRoot, { ...manifest, files: manifestFiles });
      } catch {
        // 清单只读 / 被占用时不能让读取和原稿树一起失败；磁盘内容本身照常返回
      }
    }
  }

  return tree;
}

/**
 * 対象フォルダーを原稿執筆プロジェクトとして有効化する
 * (.vscode/settings.json の workbench.editorAssociations と .gaozhi.json を構成)
 */
function readSettings(settingsPath: string): { text: string; settings: Record<string, unknown> } {
  const text = fs.existsSync(settingsPath) ? fs.readFileSync(settingsPath, 'utf-8') : '{}';
  const errors: ParseError[] = [];
  const settings: unknown = parse(text, errors, { allowTrailingComma: true });
  if (errors.length || !settings || typeof settings !== 'object' || Array.isArray(settings)) {
    throw new Error('无法读取 settings.json。请修正该配置文件后重试。');
  }
  return { text, settings: settings as Record<string, unknown> };
}

function updateSetting(text: string, key: string, value: unknown): string {
  return applyEdits(text, modify(text, [key], value, {
    formattingOptions: { insertSpaces: true, tabSize: 2 },
  }));
}

export function enableGaozhiInFolder(
  workspaceRoot: string,
  options: { includeMarkdown?: boolean } = {}
): void {
  const includeMarkdown = options.includeMarkdown === true;
  const vscodeDir = path.join(workspaceRoot, '.vscode');
  const settingsPath = path.join(vscodeDir, 'settings.json');
  const { text, settings } = readSettings(settingsPath);
  const manifest = readProjectManifest(workspaceRoot);
  if (manifest.unreadable) {
    throw new Error('.gaozhi.json 格式有误，请先修正该文件，再启用写作项目。');
  }
  const associations = settings['workbench.editorAssociations'];
  if (associations !== undefined && (!associations || typeof associations !== 'object' || Array.isArray(associations))) {
    throw new Error('请检查 workbench.editorAssociations 的格式。');
  }
  const existing = (associations ?? {}) as Record<string, unknown>;
  if (!manifest.previousSettings) {
    const previous: Record<string, unknown> = {};
    for (const key of ['*.txt', '*.md']) {
      if (Object.hasOwn(existing, key)) previous[key] = existing[key];
    }
    manifest.previousSettings = { enabled: settings['gaozhi.enabled'], associations: previous };
  }
  manifest.files = collectManuscripts(workspaceRoot, includeMarkdown, manifest).manifestFiles;
  manifest.enabled = true;
  const nextAssociations = applyAssociations(existing, manifest, includeMarkdown);
  const updated = updateSetting(
    updateSetting(text, 'gaozhi.enabled', true),
    'workbench.editorAssociations',
    Object.keys(nextAssociations).length ? nextAssociations : undefined
  );
  fs.mkdirSync(vscodeDir, { recursive: true });
  writeProjectManifest(workspaceRoot, manifest);
  fs.writeFileSync(settingsPath, updated, 'utf-8');
}

/** 取消接管 .md 时恢复启用前的编辑器关联。 */
function applyAssociations(
  existing: Record<string, unknown>,
  manifest: GaozhiProjectManifest,
  includeMarkdown: boolean
): Record<string, unknown> {
  const next: Record<string, unknown> = { ...existing, '*.txt': EDITOR_VIEW_TYPE };
  if (includeMarkdown) {
    next['*.md'] = EDITOR_VIEW_TYPE;
    return next;
  }
  if (next['*.md'] === EDITOR_VIEW_TYPE) {
    const previous = manifest.previousSettings?.associations?.['*.md'];
    if (previous !== undefined) {
      next['*.md'] = previous;
    } else {
      delete next['*.md'];
    }
  }
  return next;
}

/**
 * 让「已启用的文件夹」的关联与当前设置对齐（例如用户把 .md 关掉了，之前写进
 * settings.json 的 *.md 关联需要撤掉，否则 .md 仍会被稿纸接管）。
 */
export function syncGaozhiAssociations(workspaceRoot: string, includeMarkdown: boolean): boolean {
  const settingsPath = path.join(workspaceRoot, '.vscode', 'settings.json');
  if (!fs.existsSync(settingsPath)) {
    return false;
  }
  const manifest = readProjectManifest(workspaceRoot);
  if (manifest.unreadable || !manifest.enabled) {
    return false;
  }
  const { text, settings } = readSettings(settingsPath);
  const current = settings['workbench.editorAssociations'];
  if (current !== undefined && (!current || typeof current !== 'object' || Array.isArray(current))) {
    return false;
  }
  const existing = (current ?? {}) as Record<string, unknown>;
  const next = applyAssociations(existing, manifest, includeMarkdown);
  if (JSON.stringify(next) === JSON.stringify(existing)) {
    return false;
  }
  const updated = updateSetting(text, 'workbench.editorAssociations', Object.keys(next).length ? next : undefined);
  fs.writeFileSync(settingsPath, updated, 'utf-8');
  const merged = collectManuscripts(workspaceRoot, includeMarkdown, manifest).manifestFiles;
  if (JSON.stringify(merged) !== JSON.stringify(manifest.files)) {
    manifest.files = merged;
    try {
      writeProjectManifest(workspaceRoot, manifest);
    } catch {
      // 清单只读 / 被占用时不让关联同步失败；原文件保持不变
    }
  }
  return true;
}

export function disableGaozhiInFolder(workspaceRoot: string): void {
  const settingsPath = path.join(workspaceRoot, '.vscode', 'settings.json');
  const manifest = readProjectManifest(workspaceRoot);
  if (manifest.unreadable) {
    throw new Error('.gaozhi.json 格式有误，请先修正该文件，再取消写作项目设置。');
  }
  if (fs.existsSync(settingsPath)) {
    const { text, settings } = readSettings(settingsPath);
    const current = settings['workbench.editorAssociations'];
    if (current !== undefined && (!current || typeof current !== 'object' || Array.isArray(current))) {
      throw new Error('请检查 workbench.editorAssociations 的格式。');
    }
    const associations = { ...(current as Record<string, unknown> | undefined) };
    for (const key of ['*.txt', '*.md']) {
      if (associations[key] === EDITOR_VIEW_TYPE) {
        if (manifest.previousSettings && Object.hasOwn(manifest.previousSettings.associations, key)) {
          associations[key] = manifest.previousSettings.associations[key];
        } else delete associations[key];
      }
    }
    const enabled = settings['gaozhi.enabled'] === true ? manifest.previousSettings?.enabled : settings['gaozhi.enabled'];
    const updated = updateSetting(updateSetting(text, 'gaozhi.enabled', enabled), 'workbench.editorAssociations', Object.keys(associations).length ? associations : undefined);
    fs.writeFileSync(settingsPath, updated, 'utf-8');
  }
  manifest.enabled = false;
  delete manifest.previousSettings;
  writeProjectManifest(workspaceRoot, manifest);
}
