import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { rangesOverlap } from '../../src/core/textRange';

describe('半开区间重叠', () => {
  it('相邻（前一格刚好结束在起点）不算重叠', () => {
    // 格子「二」占 [2,3)，匹配「三」占 [3,4)
    assert.equal(rangesOverlap(2, 3, 3, 4), false);
    assert.equal(rangesOverlap(3, 4, 2, 3), false);
  });

  it('真正重叠才算', () => {
    assert.equal(rangesOverlap(3, 4, 3, 4), true);
    assert.equal(rangesOverlap(3, 5, 4, 6), true);
    assert.equal(rangesOverlap(2, 9, 5, 6), true, '完全包含');
  });

  it('零宽区间（空格子）不与任何区间重叠', () => {
    assert.equal(rangesOverlap(5, 5, 4, 6), false);
    assert.equal(rangesOverlap(5, 5, 5, 6), false);
  });
});
