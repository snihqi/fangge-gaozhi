import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { needsDashRotate, needsInkCenter } from '../../src/core/punctFallback';

describe('标点处理规则', () => {
  it('句读需要在竖排时做墨迹居中', () => {
    for (const ch of '。，、；：？！') {
      assert.equal(needsInkCenter(ch), true, ch);
    }
    assert.equal(needsInkCenter('…'), false, '省略号用字体竖排字形');
    assert.equal(needsInkCenter('「'), false, '引号不参与居中');
  });

  it('破折号需要竖排旋转，其它字符不需要', () => {
    assert.equal(needsDashRotate('—'), true);
    assert.equal(needsDashRotate('―'), true);
    assert.equal(needsDashRotate('─'), true);
    assert.equal(needsDashRotate('。'), false);
    assert.equal(needsDashRotate('…'), false);
  });
});
