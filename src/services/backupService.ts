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
    return normalizeEol(fs.readFileSync(filePath, 'utf-8')) === normalizeEol(text);
  } catch {
    return false;
  }
}

function writeFileAtomic(filePath: string, content: string): void {
  const tmp = `${filePath}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, content, 'utf-8');
  fs.renameSync(tmp, filePath);
}

export class BackupStore {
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

    const snapshots = this.listSnapshotsByKey(key);
    const latest = snapshots[0];
    if (latest && normalizeEol(this.readSnapshot(latest)) === normalizeEol(text)) {
      return false;
    }

    const reuseLatest =
      latest !== undefined &&
      !options.forceNewSnapshot &&
      now - latest.createdAt < options.snapshotIntervalMs;
    let createdAt = reuseLatest ? latest.createdAt : now;
    if (!reuseLatest && latest && createdAt <= latest.createdAt) createdAt = latest.createdAt + 1;
    writeFileAtomic(path.join(dir, `${String(createdAt).padStart(13, '0')}.txt`), text);

    const meta: BackupMeta = { sourceUri, displayName, updatedAt: now };
    writeFileAtomic(path.join(dir, 'meta.json'), JSON.stringify(meta));

    const keep = Math.max(1, Math.floor(options.maxSnapshots));
    for (const old of this.listSnapshotsByKey(key).slice(keep)) {
      fs.rmSync(old.filePath, { force: true });
    }
    return true;
  }

  /** 指定ファイルのスナップショットを新しい順に返す */
  public listSnapshots(sourceUri: string): BackupSnapshot[] {
    return this.listSnapshotsByKey(BackupStore.keyFor(sourceUri));
  }

  public listSnapshotsByKey(key: string): BackupSnapshot[] {
    const dir = this.dirFor(key);
    if (!fs.existsSync(dir)) return [];
    const result: BackupSnapshot[] = [];
    for (const name of fs.readdirSync(dir)) {
      const m = SNAPSHOT_RE.exec(name);
      if (!m) continue;
      const filePath = path.join(dir, name);
      try {
        result.push({ key, filePath, createdAt: Number(m[1]), updatedAt: fs.statSync(filePath).mtimeMs });
      } catch {
        // 削除と競合した場合は無視
      }
    }
    return result.sort((a, b) => b.createdAt - a.createdAt);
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
      candidates.push({ dir, sameName: meta.displayName === displayName });
    }
    if (candidates.length === 0) return false;

    // 多个候选时同名优先，其次取 meta 更新较晚的（通常只有唯一正文匹配）
    candidates.sort((a, b) => {
      if (a.sameName !== b.sameName) return a.sameName ? -1 : 1;
      try {
        const ua = Number(JSON.parse(fs.readFileSync(path.join(a.dir, 'meta.json'), 'utf-8')).updatedAt) || 0;
        const ub = Number(JSON.parse(fs.readFileSync(path.join(b.dir, 'meta.json'), 'utf-8')).updatedAt) || 0;
        return ub - ua;
      } catch {
        return 0;
      }
    });
    const chosen = candidates[0];
    try {
      if (fs.existsSync(targetDir)) {
        if (this.dirHasSnapshots(targetDir)) return false;
        fs.rmSync(targetDir, { recursive: true, force: true });
      }
      fs.mkdirSync(this.rootDir, { recursive: true });
      fs.renameSync(chosen.dir, targetDir);
      writeFileAtomic(
        path.join(targetDir, 'meta.json'),
        JSON.stringify({ sourceUri, displayName, updatedAt: Date.now() } satisfies BackupMeta)
      );
      return true;
    } catch {
      return false;
    }
  }

  /** 重命名/移动稿件（已知旧 URI → 新 URI）时，把旧键下的整组自动备份迁到新键下；目标已有备份则不合并 */
  public moveDocument(oldUri: string, newUri: string, displayName: string): boolean {
    if (oldUri === newUri) return false;
    const oldDir = this.dirFor(BackupStore.keyFor(oldUri));
    if (!fs.existsSync(oldDir) || !this.dirHasSnapshots(oldDir)) return false;
    const targetDir = this.dirFor(BackupStore.keyFor(newUri));
    try {
      if (fs.existsSync(targetDir)) {
        if (this.dirHasSnapshots(targetDir)) return false;
        fs.rmSync(targetDir, { recursive: true, force: true });
      }
      fs.mkdirSync(this.rootDir, { recursive: true });
      fs.renameSync(oldDir, targetDir);
      writeFileAtomic(
        path.join(targetDir, 'meta.json'),
        JSON.stringify({ sourceUri: newUri, displayName, updatedAt: Date.now() } satisfies BackupMeta)
      );
      return true;
    } catch {
      return false;
    }
  }

  public readSnapshot(snapshot: BackupSnapshot): string {
    return fs.readFileSync(snapshot.filePath, 'utf-8');
  }
}
