import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { buildCssVariables, DEFAULT_GAOZHI_CONFIG, GRID_COLOR_NAMES, COLOR_PALETTES } from '../src/core/theme';
import type { GridColorTheme } from '../src/core/theme';

/** WCAG 相对亮度 */
function luminance(hex: string): number {
  const h = hex.replace('#', '');
  const [r, g, b] = [0, 2, 4].map((i) => {
    const c = parseInt(h.slice(i, i + 2), 16) / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrast(a: string, b: string): number {
  const la = luminance(a);
  const lb = luminance(b);
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
}

const THEMES: GridColorTheme[] = ['solarized', 'green', 'red', 'dark'];

describe('配色', () => {
  it('四套配色都有名字，且没有重名', () => {
    const names = THEMES.map((t) => GRID_COLOR_NAMES[t]);
    assert.equal(names.length, 4);
    assert.equal(new Set(names).size, 4);
    for (const name of names) {
      assert.ok(name.length >= 2, `名字太短：${name}`);
    }
  });

  it('每套配色的正文对比度足够（≥4.5），格线不至于刺眼（≤2.6）', () => {
    for (const theme of THEMES) {
      const p = COLOR_PALETTES[theme];
      assert.ok(contrast(p.textMain, p.paperBg) >= 4.5, `${theme} 正文对比度偏低`);
      const grid = contrast(p.gridPrimary, p.paperBg);
      assert.ok(grid <= 2.6, `${theme} 格线对比度过高（${grid.toFixed(2)}）`);
      assert.ok(grid >= 1.25, `${theme} 格线太淡看不见（${grid.toFixed(2)}）`);
    }
  });

  it('深色（夜墨）格线明显弱于亮色系', () => {
    const darkGrid = contrast(COLOR_PALETTES.dark.gridPrimary, COLOR_PALETTES.dark.paperBg);
    assert.ok(darkGrid < 2.2, `夜墨格线对比度 ${darkGrid.toFixed(2)} 偏高`);
    const darkSub = contrast(COLOR_PALETTES.dark.gridSub, COLOR_PALETTES.dark.paperBg);
    assert.ok(darkSub < darkGrid, '副格应比主格更弱');
  });

  it('四套配色都能生成 CSS 变量，且默认是暖沙', () => {
    for (const theme of THEMES) {
      const css = buildCssVariables({ ...DEFAULT_GAOZHI_CONFIG, gridColor: theme });
      assert.match(css, /--gaozhi-grid-primary: #[0-9a-fA-F]{6};/);
      assert.match(css, /--gaozhi-paper-bg: #[0-9a-fA-F]{6};/);
    }
    assert.equal(DEFAULT_GAOZHI_CONFIG.gridColor, 'solarized');
    assert.equal(GRID_COLOR_NAMES.solarized, '暖沙');
  });
});
