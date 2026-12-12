import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { firstOverlappingIndex, rangesOverlap } from '../../src/core/textRange';
import { layoutDocument } from '../../src/core/layoutEngine';
import { pageContentKey } from '../../src/core/pageSignature';

/** 与旧实现等价的线性参照：第一个重叠的区间下标 */
function linear(ranges: Array<{ start: number; end: number }>, s: number, e: number): number {
  return ranges.findIndex((r) => rangesOverlap(s, e, r.start, r.end));
}

describe('firstOverlappingIndex（查找高亮二分）', () => {
  it('与线性扫描结果一致（随机区间 × 随机格子）', () => {
    // 伪随机，固定种子，保证可复现
    let seed = 12345;
    const rnd = (n: number) => {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      return seed % n;
    };
    for (let round = 0; round < 200; round++) {
      const needleLen = 1 + rnd(3);
      const ranges: Array<{ start: number; end: number }> = [];
      for (let pos = rnd(5); pos < 400; pos += needleLen + rnd(6)) {
        ranges.push({ start: pos, end: pos + needleLen });
      }
      for (let k = 0; k < 100; k++) {
        const s = rnd(420);
        const e = s + rnd(4); // 含零宽
        assert.equal(firstOverlappingIndex(ranges, s, e), linear(ranges, s, e), `[${s},${e})`);
      }
    }
  });

  it('半开：相邻不算；空列表/零宽返回 -1', () => {
    assert.equal(firstOverlappingIndex([{ start: 3, end: 4 }], 2, 3), -1);
    assert.equal(firstOverlappingIndex([{ start: 3, end: 4 }], 4, 5), -1);
    assert.equal(firstOverlappingIndex([{ start: 3, end: 4 }], 3, 4), 0);
    assert.equal(firstOverlappingIndex([], 0, 10), -1);
    assert.equal(firstOverlappingIndex([{ start: 3, end: 4 }], 3, 3), -1);
  });
});

describe('页面内容指纹', () => {
  const page = (text: string, i = 0) => layoutDocument(text, 5, 4).pages[i];

  it('同样内容 → 同样指纹；偏移平移（前文被编辑）不影响指纹', () => {
    // 两篇文字相同的第 0 页，但第二篇整体后移（前面多了一个空段落）→ rawStart 不同
    const a = layoutDocument('一二三四五', 5, 4).pages[0];
    const b = layoutDocument('\n一二三四五', 5, 4).pages[0];
    assert.notEqual(a.lines[0].cells[0].token?.rawStart, b.lines[1].cells[0].token?.rawStart);
    assert.equal(
      pageContentKey(page('一二三四五'), true).split(';')[0],
      pageContentKey(b, true).split(';')[1]
    );
  });

  it('对话高亮开启时：isDialogue 变化要体现在指纹里（段落跨页的场景）', () => {
    // 5 格一行、4 行一页：开引号在第 1 页，引号内的字落到第 2 页，第 2 页 isDialogue 全为 true
    const text = '“一二三四五六七八九十甲乙丙丁戊己庚辛壬癸子丑寅卯”';
    const p2 = layoutDocument(text, 5, 4).pages[1];
    assert.ok(p2.lines.some((l) => l.cells.some((c) => c.token?.isDialogue)), '前提：第 2 页在引号内');
    // 构造「字面相同、isDialogue 不同」的页：相当于上一页的开引号被删掉
    const edited = JSON.parse(JSON.stringify(p2));
    for (const line of edited.lines) for (const c of line.cells) if (c.token) c.token.isDialogue = false;
    assert.notEqual(pageContentKey(p2, true), pageContentKey(edited, true));
    // 关闭对话高亮时不应该因此重建
    assert.equal(pageContentKey(p2, false), pageContentKey(edited, false));
  });
});
