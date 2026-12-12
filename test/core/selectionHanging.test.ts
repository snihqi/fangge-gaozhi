import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { getSelectAllCoords, getSelectedRangeInfo } from '../../src/core/cursorLogic';
import { GaozhiCell, layoutDocument } from '../../src/core/layoutEngine';
import { makeRng, randInt } from '../reference/randomDocs';

describe('选区范围包含「挤在末格里的悬挂标点」', () => {
  // 第 1 行写满 20 字，紧跟一个句号——句号不占格，悬挂在第 20 格旁边
  const full = '一二三四五六七八九十甲乙丙丁戊己庚辛壬癸';

  it('回归：全选后删除，不会留下末尾那个悬挂标点', () => {
    const text = full + '。';
    const L = layoutDocument(text, 20, 20);
    assert.equal(L.pages[0].lines[0].cells[19].hangingTokens[0]?.char, '。', '前提：句号是悬挂');
    const all = getSelectAllCoords(L)!;
    const sel = getSelectedRangeInfo(L, text, all.anchor, all.focus);
    assert.equal(sel.rawStart, 0);
    assert.equal(sel.rawEnd, text.length, '选区要覆盖到悬挂标点之后');
    assert.equal(text.slice(0, sel.rawStart) + text.slice(sel.rawEnd), '', '删除后应为空');
  });

  it('选中整行：选区文本含该行末尾的悬挂标点（复制 / 剪切 / 选中字数）', () => {
    const text = full + '，后面还有很多字的第二行……';
    const L = layoutDocument(text, 20, 20);
    const sel = getSelectedRangeInfo(L, text, { globalLineIndex: 0, cellIndex: 0 }, { globalLineIndex: 0, cellIndex: 19 });
    assert.equal(text.slice(sel.rawStart, sel.rawEnd), full + '，');
  });

  it('选区末格不带悬挂标点时，行为与原来一样', () => {
    const text = full + '，后面还有很多字的第二行……';
    const L = layoutDocument(text, 20, 20);
    const sel = getSelectedRangeInfo(L, text, { globalLineIndex: 0, cellIndex: 0 }, { globalLineIndex: 0, cellIndex: 18 });
    assert.equal(text.slice(sel.rawStart, sel.rawEnd), full.slice(0, 19));
  });

  it('选区跨行、止于下一行中间：行末悬挂标点本来就在连续范围内，不重复也不丢', () => {
    const text = full + '，第二行的内容在这里继续写下去。';
    const L = layoutDocument(text, 20, 20);
    const sel = getSelectedRangeInfo(L, text, { globalLineIndex: 0, cellIndex: 5 }, { globalLineIndex: 1, cellIndex: 3 });
    assert.equal(text.slice(sel.rawStart, sel.rawEnd), text.slice(5, text.indexOf('，') + 1 + 4));
  });

  it('性质（随机稿件 × 随机选区 × 三种版式）：被选中格子里的每个字（含悬挂标点）都落在 [rawStart, rawEnd) 内，且范围不多不少', () => {
    const rng = makeRng(2468);
    const pieces = ['他', '的', '。', '，', '！', '”', '“', '」', '）', '…', '\n', '\n'];
    let withHang = 0;
    for (let n = 0; n < 400; n++) {
      let text = '';
      const k = randInt(rng, 5, 120);
      for (let i = 0; i < k; i++) text += pieces[randInt(rng, 0, pieces.length - 1)];
      for (const [cpl, lpp] of [[5, 4], [7, 10], [20, 20]] as const) {
        const L = layoutDocument(text, cpl, lpp);
        const lines = L.pages.flatMap((p) => p.lines);
        const a = { globalLineIndex: randInt(rng, 0, lines.length - 1), cellIndex: randInt(rng, 0, cpl - 1) };
        const b = { globalLineIndex: randInt(rng, 0, lines.length - 1), cellIndex: randInt(rng, 0, cpl - 1) };
        const sel = getSelectedRangeInfo(L, text, a, b);
        // 独立算一遍：按坐标范围收集被选中的格子，取其主字与悬挂标点的原始区间
        const [s, e] = [a, b].sort((x, y) => x.globalLineIndex - y.globalLineIndex || x.cellIndex - y.cellIndex);
        const cells: GaozhiCell[] = [];
        for (let l = s.globalLineIndex; l <= e.globalLineIndex; l++) {
          const line = lines[l];
          if (!line || line.paragraphIndex === -1) continue;
          const from = l === s.globalLineIndex ? s.cellIndex : 0;
          const to = l === e.globalLineIndex ? e.cellIndex : cpl - 1;
          for (let c = from; c <= to; c++) if (line.cells[c]?.token) cells.push(line.cells[c]);
        }
        if (cells.length === 0) continue;
        const spans = cells.flatMap((c) => [c.token!, ...c.hangingTokens]);
        let lo = Math.min(...spans.map((t) => t.rawStart));
        let hi = Math.max(...spans.map((t) => t.rawEnd));
        // 选区从第 1 格起（= 全选）时，文首/文末的空白也归入选区，见 getSelectedRangeInfo 里的注释
        if (s.globalLineIndex === 0 && s.cellIndex === 0) {
          if (text.slice(0, lo).trim() === '') lo = 0;
          if (text.slice(hi).trim() === '') hi = text.length;
        }
        assert.equal(sel.rawStart, lo, `${cpl}×${lpp} ${JSON.stringify(text)}`);
        assert.equal(sel.rawEnd, hi, `${cpl}×${lpp} ${JSON.stringify(text)}`);
        if (cells.some((c) => c.hangingTokens.length > 0)) withHang++;
      }
    }
    assert.ok(withHang > 100, `用例里要真的包含悬挂标点（${withHang}）`);
  });
});
