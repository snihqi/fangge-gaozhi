/**
 * Manuscript Auto Backup Service (原稿の自動バックアップ・スナップショット管理)
 * マシンの再起動・クラッシュ・未保存のまま閉じた場合に備え、編集中の原稿を拡張機能専用の保存領域へ
 * 定期的に書き出す。プロジェクトフォルダーには一切ファイルを作らない。
 *
 * 保存形式:
 *   <rootDir>/<key>/meta.json             … 元ファイルの URI と表示名
 *   <rootDir>/<key>/<作成時刻ms>.txt        … スナップショット本文（最新のものは更新され続ける）
 */

import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { fileURLToPath } from 'url';
import { isSameBookOrMoved } from './workspaceService';

export interface BackupOptions {
  /** 1ファイルあたり保持するスナップショット数 */
  maxSnapshots: number;
  /** 最新スナップショットを作成してからこの時間が経つまでは、新規作成せず最新を上書きする */
  snapshotIntervalMs: number;
  /** true の場合は間隔に関係なく新しいスナップショットを作る（復元直前の退避など） */
  forceNewSnapshot?: boolean;
  now?: number;
}

export interface BackupSnapshot {
  key: string;
  filePath: string;
  /** スナップショットの作成時刻 */
  createdAt: number;
  /** 最後に内容を書き込んだ時刻 */
  updatedAt: number;
}

export interface BackupEntry {
  key: string;
  sourceUri: string;
  displayName: string;
  updatedAt: number;
}

interface BackupMeta {
  sourceUri: string;
  displayName: string;
  updatedAt: number;
}

const SNAPSHOT_RE = /^(\d{13})\.txt$/;
/** 跨平台复制 / 换行转换后按内容比较时忽略 CRLF 与 LF 的差异 */
function normalizeEol(text: string): string {
  return text.replace(/\r\n/g, '\n');
}

/**
 * text がディスク上の保存済み内容と同一か。
 * 「保存しない」で閉じた際の revert もテキスト変更として通知されるため、
 * 保存済み内容でバックアップ世代を上書きして未保存の本文を失わないよう、書き込み前に判定する。
 */
export function matchesSavedFile(filePath: string, text: string): boolean {
  try {
    const saved = fs.readFileSync(filePath, 'utf-8');
    if (saved === text) return true;
    const normalizedSaved = normalizeEol(saved);
    const normalizedText = normalizeEol(text);
    return normalizedSaved === normalizedText ||
      (normalizedSaved.startsWith('\uFEFF') && normalizedSaved.slice(1) === normalizedText);
  } catch {
    return false;
  }
}

function writeFileAtomic(filePath: string, content: string): void {
  const tmp = `${filePath}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(tmp, content, 'utf-8');
    fs.renameSync(tmp, filePath);
  } catch (err) {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      // 保留原始写入错误。
    }
    throw err;
  }
}

export class BackupStore {
  // 恢复后的首次自动备份不能在同一间隔内覆盖恢复前暂存的稿件。
  private readonly protectedLatest = new Set<string>();

  constructor(private readonly rootDir: string) {}

  public static keyFor(sourceUri: string): string {
    return crypto.createHash('sha256').update(sourceUri).digest('hex').slice(0, 32);
  }

  private dirFor(key: string): string {
    return path.join(this.rootDir, key);
  }

  /**
   * 原稿の内容をバックアップする。直前のスナップショットと同一内容なら何もしない。
   * @returns 書き込みを行った場合 true
   */
  public write(sourceUri: string, displayName: string, text: string, options: BackupOptions): boolean {
    const now = options.now ?? Date.now();
    const key = BackupStore.keyFor(sourceUri);
    const dir = this.dirFor(key);
    fs.mkdirSync(dir, { recursive: true });

    const names = this.snapshotNames(dir);
    const latest = names[0];
    if (latest) {
      const previous = fs.readFileSync(path.join(dir, latest), 'utf-8');
      if (previous === text || normalizeEol(previous) === normalizeEol(text)) {
        if (options.forceNewSnapshot) this.protectedLatest.add(key);
        return false;
      }
    }

    const latestTime = latest ? Number(latest.slice(0, -4)) : undefined;
    const reuseLatest =
      latestTime !== undefined && !options.forceNewSnapshot && !this.protectedLatest.has(key) &&
      now - latestTime < options.snapshotIntervalMs;
    const createdAt = latestTime === undefined ? now : reuseLatest ? latestTime : Math.max(now, latestTime + 1);
    writeFileAtomic(path.join(dir, `${String(createdAt).padStart(13, '0')}.txt`), text);

    if (options.forceNewSnapshot) this.protectedLatest.add(key);
    else this.protectedLatest.delete(key);
    const meta: BackupMeta = { sourceUri, displayName, updatedAt: now };
    writeFileAtomic(path.join(dir, 'meta.json'), JSON.stringify(meta));

    const keep = Math.max(1, Math.floor(options.maxSnapshots));
    for (const name of names.slice(reuseLatest ? keep : keep - 1)) {
      fs.rmSync(path.join(dir, name), { force: true });
    }
    return true;
  }

  /** 指定ファイルのスナップショットを新しい順に返す */
  public listSnapshots(sourceUri: string): BackupSnapshot[] {
    return this.listSnapshotsByKey(BackupStore.keyFor(sourceUri));
  }

  public listSnapshotsByKey(key: string): BackupSnapshot[] {
    const dir = this.dirFor(key);
    const result: BackupSnapshot[] = [];
    for (const name of this.snapshotNames(dir)) {
      const filePath = path.join(dir, name);
      try {
        result.push({
          key,
          filePath,
          createdAt: Number(name.slice(0, -4)),
          updatedAt: fs.statSync(filePath).mtimeMs,
        });
      } catch {
        // 删除或迁移时已不存在的版本可以跳过。
      }
    }
    return result;
  }

  private snapshotNames(dir: string): string[] {
    try {
      return fs.readdirSync(dir).filter((name) => SNAPSHOT_RE.test(name)).sort().reverse();
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw err;
    }
  }

  public readSnapshotVersion(key: string, version: string): string {
    if (!/^[a-f0-9]{32}$/.test(key) || !/^\d{13}$/.test(version)) {
      throw new Error('备份版本无效。');
    }
    return fs.readFileSync(path.join(this.dirFor(key), `${version}.txt`), 'utf-8');
  }

  /** バックアップが存在する全ファイルを、最終更新の新しい順に返す */
  public listEntries(): BackupEntry[] {
    if (!fs.existsSync(this.rootDir)) return [];
    const entries: BackupEntry[] = [];
    for (const key of fs.readdirSync(this.rootDir)) {
      try {
        const meta = JSON.parse(fs.readFileSync(path.join(this.dirFor(key), 'meta.json'), 'utf-8')) as BackupMeta;
        if (typeof meta.sourceUri !== 'string') continue;
        entries.push({ key, sourceUri: meta.sourceUri, displayName: String(meta.displayName ?? meta.sourceUri), updatedAt: Number(meta.updatedAt) || 0 });
      } catch {
        // meta.json が無い・壊れているディレクトリは無視
      }
    }
    return entries.sort((a, b) => b.updatedAt - a.updatedAt);
  }

  private dirHasSnapshots(dir: string): boolean {
    try {
      return fs.readdirSync(dir).some((name) => SNAPSHOT_RE.test(name));
    } catch {
      return false;
    }
  }

  /**
   * 自动接续：扩展外移动 / 改名（旧路径已不在、旧目录在当前工作区内）时，
   * 只有「孤儿备份里至少一版正文与当前正文一致（≥24 字，忽略 CRLF / LF）」才接管；
   * 目标位置已有备份时不合并，避免把本章自己的备份挤出上限。
   */
  public adoptOrphans(
    sourceUri: string,
    displayName: string,
    currentText: string | undefined,
    workspaceRoot?: string
  ): boolean {
    if (!workspaceRoot || !currentText || currentText.trim().length < 24) return false;
    let sourceIsFile = false;
    try {
      sourceIsFile = new URL(sourceUri).protocol === 'file:';
    } catch {
      sourceIsFile = false;
    }
    if (!sourceIsFile) return false;
    if (!fs.existsSync(this.rootDir)) return false;
    const currentNorm = normalizeEol(currentText);
    const targetKey = BackupStore.keyFor(sourceUri);
    const targetDir = this.dirFor(targetKey);
    if (this.dirHasSnapshots(targetDir)) return false;

    interface Candidate {
      dir: string;
      sameName: boolean;
      updatedAt: number;
    }
    const candidates: Candidate[] = [];
    for (const dirent of fs.readdirSync(this.rootDir, { withFileTypes: true })) {
      if (!dirent.isDirectory() || dirent.name === targetKey) continue;
      const dir = path.join(this.rootDir, dirent.name);
      let meta: BackupMeta;
      try {
        meta = JSON.parse(fs.readFileSync(path.join(dir, 'meta.json'), 'utf-8')) as BackupMeta;
      } catch {
        continue;
      }
      if (!meta || typeof meta.sourceUri !== 'string') continue;
      let oldPath: string | undefined;
      try {
        const url = new URL(meta.sourceUri);
        oldPath = url.protocol === 'file:' ? fileURLToPath(url) : undefined;
      } catch {
        oldPath = undefined;
      }
      if (!oldPath || fs.existsSync(oldPath)) continue;
      if (!isSameBookOrMoved(oldPath, workspaceRoot)) continue;

      let contentMatch = false;
      try {
        for (const name of fs.readdirSync(dir)) {
          if (!SNAPSHOT_RE.test(name)) continue;
          if (normalizeEol(fs.readFileSync(path.join(dir, name), 'utf-8')) === currentNorm) {
            contentMatch = true;
            break;
          }
        }
      } catch {
        contentMatch = false;
      }
      if (!contentMatch) continue;
      candidates.push({
        dir,
        sameName: meta.displayName === displayName,
        updatedAt: Number(meta.updatedAt) || 0,
      });
    }
    if (candidates.length === 0) return false;

    // 多个候选时同名优先，其次取 meta 更新较晚的（通常只有唯一正文匹配）
    candidates.sort((a, b) => Number(b.sameName) - Number(a.sameName) || b.updatedAt - a.updatedAt);
    const chosen = candidates[0];
    return this.moveSnapshots(chosen.dir, sourceUri, displayName);
  }

  /** 重命名/移动稿件（已知旧 URI → 新 URI）时，把旧键下的整组自动备份迁到新键下；目标已有备份则不合并 */
  public moveDocument(oldUri: string, newUri: string, displayName: string): boolean {
    if (oldUri === newUri) return false;
    const oldDir = this.dirFor(BackupStore.keyFor(oldUri));
    if (!fs.existsSync(oldDir) || !this.dirHasSnapshots(oldDir)) return false;
    return this.moveSnapshots(oldDir, newUri, displayName);
  }

  private moveSnapshots(oldDir: string, sourceUri: string, displayName: string): boolean {
    const key = BackupStore.keyFor(sourceUri);
    const targetDir = this.dirFor(key);
    try {
      if (fs.existsSync(targetDir)) {
        // 只清理上次遗留的元数据，读取失败或存在其他文件时保留整个目录。
        if (fs.readdirSync(targetDir).some((name) => name !== 'meta.json')) return false;
        fs.rmSync(path.join(targetDir, 'meta.json'), { force: true });
        fs.rmdirSync(targetDir);
      }
      fs.renameSync(oldDir, targetDir);
      try {
        writeFileAtomic(
          path.join(targetDir, 'meta.json'),
          JSON.stringify({ sourceUri, displayName, updatedAt: Date.now() } satisfies BackupMeta)
        );
      } catch {
        // 元数据仍指向旧 URI，恢复旧键以便继续查找原有备份。
        fs.renameSync(targetDir, oldDir);
        return false;
      }
      if (this.protectedLatest.delete(path.basename(oldDir))) this.protectedLatest.add(key);
      return true;
    } catch {
      return false;
    }
  }

  public readSnapshot(snapshot: BackupSnapshot): string {
    return fs.readFileSync(snapshot.filePath, 'utf-8');
  }
}
