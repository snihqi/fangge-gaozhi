/**
 * Workspace Isolation & Project Configuration Service (対象フォルダー限定管理サービス)
 * 指定されたフォルダーの .vscode/settings.json と .gaozhi.json のみを操作し、他のプロジェクトには一切干渉しない。
 */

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
export function isFolderGaozhiEnabled(workspaceRoot: string): boolean {
  const manifestPath = path.join(workspaceRoot, GAOZHI_PROJECT_FILE);
  if (fs.existsSync(manifestPath)) {
    return readProjectManifest(workspaceRoot).enabled !== false;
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

/**
 * ワークスペース内の原稿対象ファイル (.txt / .md) をスキャンする
 */
export function scanManuscriptFiles(
  workspaceRoot: string,
  subDir: string = '',
  includeMarkdown: boolean = false
): string[] {
  const fullDir = path.join(workspaceRoot, subDir);
  if (!fs.existsSync(fullDir)) {
    return [];
  }

  const results: string[] = [];
  const entries = fs.readdirSync(fullDir, { withFileTypes: true });

  for (const entry of entries) {
    if (entry.name.startsWith('.')) {
      continue;
    }
    const relPath = subDir ? path.posix.join(subDir, entry.name) : entry.name;

    if (entry.isDirectory()) {
      if (!IGNORED_DIRS.has(entry.name)) {
        results.push(...scanManuscriptFiles(workspaceRoot, relPath, includeMarkdown));
      }
    } else if (entry.isFile()) {
      if (IGNORED_FILES.has(entry.name)) {
        continue;
      }
      const ext = path.extname(entry.name).toLowerCase();
      if (ext === '.txt' || (includeMarkdown && ext === '.md')) {
        results.push(relPath);
      }
    }
  }

  return results.sort((a, b) => a.localeCompare(b, 'ja'));
}

/**
 * ワークスペース内のディレクトリ一覧（相対 POSIX 路径）。
 * 原稿树用它显示文件夹（包括刚建好、还没有章节的空文件夹）；跳过隐藏目录与常见非稿件目录。
 */
export function listManuscriptFolders(workspaceRoot: string, subDir: string = ''): string[] {
  const fullDir = path.join(workspaceRoot, subDir);
  if (!fs.existsSync(fullDir)) return [];
  const results: string[] = [];
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(fullDir, { withFileTypes: true });
  } catch {
    return [];
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    if (entry.name.startsWith('.') || IGNORED_DIRS.has(entry.name)) continue;
    const relPath = subDir ? `${subDir}/${entry.name}` : entry.name;
    results.push(relPath);
    results.push(...listManuscriptFolders(workspaceRoot, relPath));
  }
  return results.sort((a, b) => a.localeCompare(b, 'ja'));
}

/**
 * .gaozhi.json を読み込む（存在しない場合はデフォルト値を返す）
 */
export function readProjectManifest(workspaceRoot: string): GaozhiProjectManifest {
  const manifestPath = path.join(workspaceRoot, GAOZHI_PROJECT_FILE);
  const defaultTitle = path.basename(workspaceRoot);

  if (fs.existsSync(manifestPath)) {
    try {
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
  const { unreadable: _ignored, ...clean } = manifest;
  fs.writeFileSync(manifestPath, JSON.stringify(clean, null, 2) + '\n', 'utf-8');
}

/**
 * ワークスペース内の原稿ファイル一覧を .gaozhi.json の順序に従って取得・同期する
 */
export function getOrderedManuscriptFiles(workspaceRoot: string, includeMarkdown: boolean = false): string[] {
  const actualFiles = scanManuscriptFiles(workspaceRoot, '', includeMarkdown);
  const actualSet = new Set(actualFiles);
  const manifest = readProjectManifest(workspaceRoot);

  const ordered: string[] = [];
  for (const f of manifest.files) {
    if (actualSet.has(f)) {
      ordered.push(f);
      actualSet.delete(f);
    }
  }
  for (const remaining of actualFiles) {
    if (actualSet.has(remaining)) {
      ordered.push(remaining);
    }
  }

  if (
    !manifest.unreadable &&
    fs.existsSync(path.join(workspaceRoot, GAOZHI_PROJECT_FILE)) &&
    JSON.stringify(ordered) !== JSON.stringify(manifest.files)
  ) {
    manifest.files = ordered;
    try {
      writeProjectManifest(workspaceRoot, manifest);
    } catch {
      // 清单只读 / 被占用时不能让读取和原稿树一起失败；磁盘内容本身照常返回
    }
  }

  return ordered;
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
  manifest.files = mergeManuscriptOrder(
    manifest.files,
    scanManuscriptFiles(workspaceRoot, '', includeMarkdown)
  );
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

/**
 * 计算 workbench.editorAssociations：.txt 始终由稿纸接管；.md 按 includeMarkdown 决定。
 * 取消接管 .md 时要还原成启用前的值（若原来没设置则删掉该键）。
 */
/** 保留原有顺序，把新扫到的文件追加到末尾（切换 .md 接管范围时用） */
function mergeManuscriptOrder(previous: string[], scanned: string[]): string[] {
  const set = new Set(scanned);
  const kept = previous.filter((file) => set.has(file));
  const added = scanned.filter((file) => !kept.includes(file));
  return [...kept, ...added];
}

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
  const merged = mergeManuscriptOrder(manifest.files, scanManuscriptFiles(workspaceRoot, '', includeMarkdown));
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
