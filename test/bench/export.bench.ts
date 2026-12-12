/**
 * 导出基准（不进 npm test）：node --import tsx test/bench/export.bench.ts
 *
 * 导出整篇 HTML 是最「重」的操作：全量排版 + 每格一个字符串 + 拼接。
 * 量一下 140 万字（约 1400 页）的耗时与内存峰值。
 */

import { generateManuscriptHtml } from '../../src/services/exportService';
import { DEFAULT_GAOZHI_CONFIG } from '../../src/core/theme';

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

const text = makeText(Number(process.argv[2] ?? 1_400_000));
console.log(`字数 ${text.length}`);
for (const [cpl, lpp] of [[20, 20], [30, 40]] as const) {
  const config = { ...DEFAULT_GAOZHI_CONFIG, charsPerLine: cpl, linesPerPage: lpp };
  const times: number[] = [];
  let sizeMb = 0;
  for (let i = 0; i < 3; i++) {
    const t = performance.now();
    const html = generateManuscriptHtml('故乡', text, config);
    times.push(performance.now() - t);
    sizeMb = Buffer.byteLength(html) / 1024 / 1024;
  }
  times.sort((a, b) => a - b);
  console.log(
    `  ${cpl}×${lpp}: 中位 ${times[1].toFixed(0)}ms / 最慢 ${times[2].toFixed(0)}ms，产出 ${sizeMb.toFixed(1)} MB`
  );
}
