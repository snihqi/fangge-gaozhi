import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { iterLines, layoutDocument, lineAt, lineSlotCount } from '../../src/core/layoutEngine';

describe('lineAt / lineSlotCount / iterLines（取代 pages.flatMap）', () => {
  const texts = ['', '一', '一二三四五六七八九十\n\n第二段很长很长很长很长很长很长。', '字'.repeat(130)];

  for (const [cpl, lpp] of [[5, 4], [20, 20], [7, 10]]) {
    it(`与 flatMap 逐行一致（${cpl}×${lpp}）`, () => {
      for (const t of texts) {
        const layout = layoutDocument(t, cpl, lpp);
        const flat = layout.pages.flatMap((p) => p.lines);
        assert.equal(lineSlotCount(layout), flat.length);
        assert.deepEqual([...iterLines(layout)], flat);
        for (let i = 0; i < flat.length; i++) assert.equal(lineAt(layout, i), flat[i]);
      }
    });
  }

  it('越界、负数、小数返回 undefined', () => {
    const layout = layoutDocument('一二三', 5, 4);
    assert.equal(lineAt(layout, -1), undefined);
    assert.equal(lineAt(layout, lineSlotCount(layout)), undefined);
    assert.equal(lineAt(layout, 1.5), undefined);
    assert.equal(lineAt(layout, Number.NaN), undefined);
  });
});
