/**
 * 备份路径基准（不进 npm test）：node --import tsx test/bench/backup.bench.ts
 *
 * 每次停止输入 1.5 秒后会走一遍 backupNow：
 *   matchesSavedFile（读整个原稿）→ BackupStore.write（列目录 + 读最新快照比对 + 写整个原稿）
 * 全是同步 IO，跑在扩展宿主线程上。这里量一下 140 万字的实际耗时。
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { BackupStore, matchesSavedFile } from '../../src/services/backupService';

const CHARS =
  '的一是在不了有和人这中大为上个国我以要他时来用们生到作地于出就分对成会可主发年动同工也能下过子说产种面而方后多定行学法所民得经十三之进着等部度家电力里如水化高自二理起小物现实加量都两体制机当使点从业本去把性好应开它合还因由其些然前外天政四日那社义事平形相全表间样与关各重新线内数正心反你明看原又么利比或但质气第向道命此变条只没结问意建月公无系军很情者最立代想已通并提直题党程展五果料象员';

function makeText(total: number): string {
  const lines: string[] = [];
  let len = 0;
  let seed = 12345;
  while (len < total) {
    const n = 20 + (seed % 30);
    let line = '　　';
    for (let i = 0; i < n; i++) {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      line += CHARS[seed % CHARS.length];
    }
    lines.push(line + '。');
    len += line.length + 2;
  }
  return lines.join('\n');
}

function stat(name: string, fn: () => void, runs = 5): void {
  const times: number[] = [];
  for (let i = 0; i < runs; i++) {
    const t = performance.now();
    fn();
    times.push(performance.now() - t);
  }
  times.sort((a, b) => a - b);
  const median = times[Math.floor(times.length / 2)];
  console.log(
    `  ${name}: 中位 ${median.toFixed(1)}ms / 最慢 ${times[times.length - 1].toFixed(1)}ms`
  );
}

const chars = Number(process.argv[2] ?? 1_400_000);
const text = makeText(chars);
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gaozhi-bench-'));
const docPath = path.join(tmp, '故乡.txt');
fs.writeFileSync(docPath, text, 'utf-8');
const store = new BackupStore(path.join(tmp, 'backups'));
const uri = 'file://' + docPath;
const opts = { enabled: true, maxSnapshots: 50, snapshotIntervalMs: 5 * 60_000 };

console.log(`字数 ${text.length}（${(Buffer.byteLength(text) / 1024 / 1024).toFixed(1)} MB），目录 ${tmp}`);
console.log('matchesSavedFile（每次停止输入都要读一遍整个原稿）：');
stat('内容相同', () => matcher(true));
stat('内容不同', () => matcher(false));

function matcher(same: boolean): void {
  if (!same) fs.writeFileSync(docPath, text + '改', 'utf-8');
  matchesSavedFile(docPath, text);
  if (!same) fs.writeFileSync(docPath, text, 'utf-8');
}

console.log('BackupStore.write：');
stat('窗口内改写（复用同一世代）', () => store.write(uri, '故乡.txt', text + Date.now(), opts));
stat('窗口外新建世代', () => {
  const now = Date.now() + Math.random() * 1e6;
  store.write(uri, '故乡.txt', `${now}`, { ...opts, now, forceNewSnapshot: true });
});

console.log('listSnapshots（侧栏刷新一次）：');
stat('50 个世代', () => store.listSnapshots(uri));

fs.rmSync(tmp, { recursive: true, force: true });
