/**
 * 按键性能基准（不进 npm test）：node --import tsx test/bench/keystroke.bench.ts
 *
 * 模拟 webview 里一次按键的纯计算路径（不含 DOM 渲染与宿主往返）：
 *   插字 → 排版（全量 layoutDocument 或增量 IncrementalLayout）→ 光标换算 → 可见 7 页指纹
 * 在开头 / 中间 / 末尾各连打 15 个字，取中位数与最慢值。
 * 用法：node --import tsx test/bench/keystroke.bench.ts 1400000 inc   （或 full；可写多个字数）
 * 正文用固定种子生成，数字可复现；与 bench-layout.ts 的区别：不把 parse 重复计一次，
 * 也不算 app 并不会做的「全页指纹」。
 */

import { layoutDocument } from '../../src/core/layoutEngine';
import { IncrementalLayout } from '../../src/core/incrementalLayout';
import { insertTextAtOffset, rawOffsetToGridCoords } from '../../src/core/cursorLogic';
import { pageContentKey } from '../../src/core/pageSignature';

const CHARS =
  '的一是在不了有和人这中大为上个国我以要他时来用们生到作地于出就分对成会可主发年动同工也能下过子说产种面而方后多定行学法所民得经十三之进着等部度家电力里如水化高自二理起小物现实加量都两体制机当使点从业本去把性好应开它合还因由其些然前外天政四日那社义事平形相全表间样与关各重新线内数正心反你明看原又么利比或但质气第向道命此变条只没结解问意建月公无系军很情者最立代想已通并提直题党程展五果料象员';

function makeText(total: number): string {
  const out: string[] = [];
  let n = 0;
  let s = 1;
  while (n < total) {
    s = (Math.imul(s, 1103515245) + 12345) >>> 0;
    const len = 40 + (s % 60);
    let p = '　　';
    for (let i = 0; i < len; i++) p += CHARS[(i * 7 + n) % CHARS.length];
    p += '。';
    out.push(p);
    n += p.length;
    if (out.length % 6 === 0) out.push('');
  }
  return out.join('\n');
}

const stats = (a: number[]) => {
  const s = [...a].sort((x, y) => x - y);
  return `中位 ${s[s.length >> 1].toFixed(1)} / 最慢 ${s[s.length - 1].toFixed(1)}`;
};

const args = process.argv.slice(2);
const sizes = args.map(Number).filter((n) => n > 0);
// 全量与增量请分两个进程跑（加 full / inc 参数）：同一进程里先跑全量会留下大量垃圾，
// 增量的测量会被大 GC 污染（实测会把 16ms 测成 60ms 以上）
const engines = (['全量 layoutDocument', '增量 IncrementalLayout'] as const).filter(
  (e) => !(args.includes('full') || args.includes('inc')) || args.includes(e.startsWith('全量') ? 'full' : 'inc')
);
for (const size of sizes.length ? sizes : [200000, 1400000]) {
  const base = makeText(size);
  for (const engine of engines) {
    for (const where of ['开头', '中间', '末尾'] as const) {
      let text = base;
      const inc = new IncrementalLayout();
      inc.update(text, 20, 20);
      let offset = where === '开头' ? 10 : where === '中间' ? text.length >> 1 : text.length - 1;
      const layoutT: number[] = [];
      const coordsT: number[] = [];
      const totalT: number[] = [];
      for (let k = 0; k < 15; k++) {
        const t0 = performance.now();
        const edit = insertTextAtOffset(text, offset, '字', true);
        text = edit.newText;
        offset = edit.newOffset;
        const t1 = performance.now();
        const layout = engine.startsWith('全量') ? layoutDocument(text, 20, 20) : inc.update(text, 20, 20);
        const t2 = performance.now();
        const c = rawOffsetToGridCoords(layout, offset);
        const t3 = performance.now();
        const p0 = Math.floor(c.globalLineIndex / 20);
        for (let p = Math.max(0, p0 - 3); p <= Math.min(layout.pages.length - 1, p0 + 3); p++) {
          pageContentKey(layout.pages[p], true);
        }
        const t4 = performance.now();
        layoutT.push(t2 - t1);
        coordsT.push(t3 - t2);
        totalT.push(t4 - t0);
      }
      console.log(
        `${size / 10000}万字 ${engine} 插在${where}：排版 ${stats(layoutT)} | 光标换算 ${stats(coordsT)} | 合计 ${stats(totalT)} ms`
      );
    }
  }
}
