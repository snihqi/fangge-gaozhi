import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { buildCssVariables, DEFAULT_GAOZHI_CONFIG, sanitizeGaozhiConfig } from '../../src/core/theme';
import { generateManuscriptHtml } from '../../src/services/exportService';

describe('設定値の正規化と出力HTMLの安全性', () => {
  it('不正な設定値を既定値・範囲内に置き換える', () => {
    const cfg = sanitizeGaozhiConfig({ writingMode: '"><script>', gridColor: '__proto__', charsPerLine: 0, linesPerPage: 1e9, autoIndent: 'yes' });
    assert.equal(cfg.writingMode, DEFAULT_GAOZHI_CONFIG.writingMode);
    assert.equal(cfg.gridColor, DEFAULT_GAOZHI_CONFIG.gridColor);
    assert.equal(cfg.charsPerLine, 5);
    assert.equal(cfg.linesPerPage, 100);
    assert.equal(cfg.autoIndent, true);
  });

  it('ワークスペース設定から HTML を注入できない', () => {
    const html = generateManuscriptHtml('t', 'あ', { ...DEFAULT_GAOZHI_CONFIG, writingMode: '"><img src=x onerror=alert(1)>' as never });
    assert.ok(!html.includes('<img'));
    assert.ok(html.includes('data-mode="horizontal-tb"'), '非法方向应回落到默认横排');
  });
});

describe('缩放倍率 (zoom)', () => {
  it('非法值回落 100%，超范围夹到 [1, 2]', () => {
    assert.equal(sanitizeGaozhiConfig({ zoom: 'big' }).zoom, 1);
    assert.equal(sanitizeGaozhiConfig({ zoom: 0.2 }).zoom, 1);
    assert.equal(sanitizeGaozhiConfig({ zoom: 8 }).zoom, 2);
    assert.equal(sanitizeGaozhiConfig({ zoom: 1.5 }).zoom, 1.5);
  });

  it('CSS 尺寸变量随倍率缩放，颜色与字号以外的不受影响', () => {
    const base = buildCssVariables({ ...DEFAULT_GAOZHI_CONFIG, gridColor: 'green', zoom: 1 });
    const big = buildCssVariables({ ...DEFAULT_GAOZHI_CONFIG, gridColor: 'green', zoom: 2 });
    assert.ok(base.includes('--gaozhi-cell-size: 30px;'));
    assert.ok(big.includes('--gaozhi-cell-size: 60px;'));
    assert.ok(base.includes('--gaozhi-cell-font-size: 18px;'));
    assert.ok(big.includes('--gaozhi-cell-font-size: 36px;'));
    assert.ok(big.includes('--gaozhi-page-padding: 68px;'));
    // 颜色不受缩放影响
    assert.ok(big.includes('--gaozhi-grid-primary: #b3c6a2;'));
  });
});

describe('番茄钟时长设置', () => {
  it('默认 25 / 5，非法值回落，超范围夹到 [1,180] 与 [1,60]', () => {
    const d = sanitizeGaozhiConfig({});
    assert.equal(d.pomodoroFocusMinutes, 25);
    assert.equal(d.pomodoroBreakMinutes, 5);

    assert.equal(sanitizeGaozhiConfig({ pomodoroFocusMinutes: 'x' }).pomodoroFocusMinutes, 25);
    assert.equal(sanitizeGaozhiConfig({ pomodoroFocusMinutes: 999 }).pomodoroFocusMinutes, 180);
    assert.equal(sanitizeGaozhiConfig({ pomodoroFocusMinutes: 0 }).pomodoroFocusMinutes, 1);

    assert.equal(sanitizeGaozhiConfig({ pomodoroBreakMinutes: 999 }).pomodoroBreakMinutes, 60);
    assert.equal(sanitizeGaozhiConfig({ pomodoroBreakMinutes: 10 }).pomodoroBreakMinutes, 10);
  });
});

describe('正文字体切换 (bodyFont)', () => {
  it('默认霞鹜，非法值回落，三款合法值都生效', () => {
    assert.equal(sanitizeGaozhiConfig({}).bodyFont, 'wenkai');
    assert.equal(sanitizeGaozhiConfig({ bodyFont: 'comic' }).bodyFont, 'wenkai');
    assert.equal(sanitizeGaozhiConfig({ bodyFont: 'lakeus' }).bodyFont, 'lakeus');
    assert.equal(sanitizeGaozhiConfig({ bodyFont: 'lakeus' }).bodyFont, 'lakeus');
    // 已移除的字体值要回落到默认
    assert.equal(sanitizeGaozhiConfig({ bodyFont: 'kose' }).bodyFont, 'wenkai');
    assert.equal(sanitizeGaozhiConfig({ bodyFont: 'handwriting' }).bodyFont, 'wenkai');
  });

  it('字体栈随设置切换，三款都保留霞鹜作回落', () => {
    const wenkai = buildCssVariables({ ...DEFAULT_GAOZHI_CONFIG, bodyFont: 'wenkai' });
    const lakeus = buildCssVariables({ ...DEFAULT_GAOZHI_CONFIG, bodyFont: 'lakeus' });
    assert.ok(wenkai.includes("--gaozhi-font-family: \"Gaozhi WenKai Mono\""));
    assert.ok(lakeus.includes("Gaozhi Lakeus 851"));
    assert.ok(lakeus.includes("Gaozhi WenKai Mono"), '缺字时回落到霞鹜');
  });
});
