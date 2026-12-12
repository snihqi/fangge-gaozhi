import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { layoutDocument } from '../../src/core/layoutEngine';
import { parseDocument } from '../../src/core/parser';
import { rawOffsetToGridCoords } from '../../src/core/cursorLogic';
import { layoutDocument as refLayout } from '../reference/layoutEngine.v102';
import { parseDocument as refParse } from '../reference/parser.v102';
import { rawOffsetToGridCoords as refCoords } from '../reference/cursorLogic.v102';
import { serializeLayout } from '../fixtures/layoutBaseline';
import { coordsOnHangingToken } from '../fixtures/hangingOracle';
import { FORMATS, makeRng, randomText } from '../reference/randomDocs';

const ser = (l: ReturnType<typeof layoutDocument>, cpl: number, lpp: number, len: number) =>
  serializeLayout(l, { caseId: 'random', charsPerLine: cpl, linesPerPage: lpp, textLength: len });

describe('当前实现 ≡ 冻结的 v1.0.2 参照实现（随机稿件）', () => {
  const rng = makeRng(20261213);
  const docs = Array.from({ length: 300 }, () => randomText(rng, 120));
  docs.push('', '\n', '\r\n', '\r', '\uFEFF', '\uFEFF\n', '𠮷', '\n\n\n');

  it('parseDocument 逐字段一致', () => {
    for (const t of docs) assert.deepEqual(parseDocument(t), refParse(t), JSON.stringify(t));
  });

  it('layoutDocument 序列化逐字节一致（三种版式）', () => {
    for (const t of docs) {
      for (const [cpl, lpp] of FORMATS) {
        const a = ser(layoutDocument(t, cpl, lpp), cpl, lpp, t.length);
        const b = ser(refLayout(t, cpl, lpp), cpl, lpp, t.length);
        if (a !== b) assert.fail(`${cpl}×${lpp} 不一致：${JSON.stringify(t)}`);
      }
    }
  });

  it('非法版式参数（0 / NaN / 小数 / 越界）与参照一致', () => {
    const t = docs[7];
    for (const [cpl, lpp] of [[0, 0], [NaN, NaN], [3, 2], [7.9, 10.2], [500, 500], [-4, 9]]) {
      assert.equal(ser(layoutDocument(t, cpl, lpp), cpl, lpp, t.length), ser(refLayout(t, cpl, lpp), cpl, lpp, t.length));
    }
  });

  it('rawOffsetToGridCoords：每个偏移（含 -1 与越界）都与参照一致', () => {
    for (const t of docs.slice(0, 160)) {
      for (const [cpl, lpp] of FORMATS) {
        const cur = layoutDocument(t, cpl, lpp);
        const ref = refLayout(t, cpl, lpp);
        for (let off = -1; off <= t.length + 2; off++) {
          // 落在悬挂标点上的偏移按 1.0.3 的新口径（命中所在格），其余仍逐字节对齐 1.0.2
          const expect = coordsOnHangingToken(cur, off) ?? refCoords(ref, off);
          assert.deepEqual(rawOffsetToGridCoords(cur, off), expect, `${cpl}×${lpp} off=${off} ${JSON.stringify(t)}`);
        }
      }
    }
  });

  it('rawOffsetToGridCoords：长稿（上千行，二分要走很多步）每个偏移都与参照一致', () => {
    const r = makeRng(99);
    let t = '';
    while (t.length < 12000) t += randomText(r, 60) + '\n';
    for (const [cpl, lpp] of FORMATS) {
      const cur = layoutDocument(t, cpl, lpp);
      const ref = refLayout(t, cpl, lpp);
      assert.ok(cur.totalLinesUsed > 500, `${cpl}×${lpp} 行数 ${cur.totalLinesUsed}`);
      for (let off = -1; off <= t.length + 1; off++) {
        const expect = coordsOnHangingToken(cur, off) ?? refCoords(ref, off);
        assert.deepEqual(rawOffsetToGridCoords(cur, off), expect, `${cpl}×${lpp} off=${off}`);
      }
    }
  });

  it('rawOffsetToGridCoords：偏移落在悬挂标点上时停在所在行末格（1.0.2 会甩到全文末尾）', () => {
    // 第 1 行 20 字 + 句号；句号被挤成悬挂，光标偏移正好是悬挂句号
    const tail = Array.from({ length: 30 }, (_, i) => `　　后面的第${i + 1}段。`).join('\n');
    const t = '一二三四五六七八九十甲乙丙丁戊己庚辛壬癸。\n' + tail;
    const cur = layoutDocument(t, 20, 20);
    assert.equal(cur.pages[0].lines[0].cells[19].hangingTokens[0]?.rawStart, 20, '前提：偏移 20 是悬挂句号');
    // 新行为：停在第 1 行第 20 格
    assert.deepEqual(rawOffsetToGridCoords(cur, 20), { globalLineIndex: 0, cellIndex: 19 });
    // 1.0.2 的旧行为是把光标甩到全文最后一格——差距有多大，就在这一行标出来
    const old = refCoords(refLayout(t, 20, 20), 20);
    assert.equal(old.globalLineIndex, cur.totalLinesUsed - 1, '1.0.2 确实甩到了最后一行');
    assert.notDeepEqual(rawOffsetToGridCoords(cur, 20), old);
  });
});
