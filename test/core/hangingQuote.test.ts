import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { getDisplayChar } from '../../src/core/quoteMapping';

describe('行首禁则悬挂字符的竖排映射', () => {
  it('竖排时后引号要映射成直角引号（否则悬挂处会显示成西式双引号）', () => {
    assert.equal(getDisplayChar('”', 'vertical-rl'), '」');
    assert.equal(getDisplayChar('”', 'vertical-rl'), '」');
    assert.equal(getDisplayChar('’', 'vertical-rl'), '』');
    assert.equal(getDisplayChar('“', 'vertical-rl'), '「');
  });

  it('横排保持原样', () => {
    assert.equal(getDisplayChar('”', 'horizontal-tb'), '”');
  });

  it('非引号字符不受影响', () => {
    assert.equal(getDisplayChar('。', 'vertical-rl'), '。');
  });
});
