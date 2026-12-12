/**
 * 录制排版基线：node --import tsx test/fixtures/recordLayoutBaseline.ts [--force]
 *
 * 默认只写「还不存在」的文件；已存在且内容不同时拒绝覆盖并以非零码退出——
 * 基线的意义就是「不随实现变」，改了实现导致不一致应该去修实现，而不是重录。
 * 确需重录（例如有意修改排版规则，且已与用户确认），加 --force。
 */

import * as fs from 'fs';
import * as path from 'path';
import { fixtureFileName, LAYOUT_CASES, LAYOUT_FORMATS, renderCase } from './layoutBaseline';

const force = process.argv.includes('--force');
const dir = __dirname;
let written = 0;
let same = 0;
const conflicts: string[] = [];

for (const c of LAYOUT_CASES) {
  for (const [cpl, lpp] of LAYOUT_FORMATS) {
    const file = path.join(dir, fixtureFileName(c.id, cpl, lpp));
    const content = renderCase(c, cpl, lpp);
    if (fs.existsSync(file)) {
      if (fs.readFileSync(file, 'utf-8') === content) {
        same++;
        continue;
      }
      if (!force) {
        conflicts.push(path.basename(file));
        continue;
      }
    }
    fs.writeFileSync(file, content, 'utf-8');
    written++;
  }
}

console.log(`排版基线：新写入 ${written}，未变 ${same}，冲突 ${conflicts.length}`);
if (conflicts.length) {
  console.error('以下基线与当前实现不一致，未覆盖（确需重录请加 --force）：\n  ' + conflicts.join('\n  '));
  process.exit(1);
}
