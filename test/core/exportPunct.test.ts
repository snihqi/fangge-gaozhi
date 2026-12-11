import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { needsInkCenter } from '../../src/core/punctFallback';
import { generateManuscriptHtml } from '../../src/services/exportService';
import { DEFAULT_GAOZHI_CONFIG } from '../../src/core/theme';

describe('标点相关导出与判定', () => {
  it('需要墨迹居中的标点集合正确', () => {
    for (const ch of '。，、；：？！') {
      assert.equal(needsInkCenter(ch), true, ch);
    }
    assert.equal(needsInkCenter('…'), false, '省略号用字体竖排字形，不参与位移');
    assert.equal(needsInkCenter('「'), false);
  });

  it('导出 HTML 含破折号旋转所需的类与样式（类名有对应规则才生效）', () => {
    const config = { ...DEFAULT_GAOZHI_CONFIG, writingMode: 'vertical-rl' as const, bodyFont: 'lakeus' as const };
    const html = generateManuscriptHtml('测试', '龙「简单可」……至尊。——结束', config);
    assert.match(html, /gaozhi-char--dash/, '缺少破折号旋转类');
    assert.match(html, /rotate\(90deg\)/, '缺少破折号旋转样式');
    assert.doesNotMatch(html, /gaozhi-char--wk/, '两款字体都不需要借字形，不应再输出 wk 类');
  });
});
