import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { computeMinimalEdit } from '../src/core/textDiff';
import { generateManuscriptHtml } from '../src/services/exportService';
import { DEFAULT_GAOZHI_CONFIG } from '../src/core/theme';
import { parseDocument } from '../src/core/parser';
import { layoutDocument } from '../src/core/layoutEngine';
import { rawOffsetToGridCoords, gridCoordsToRawOffset } from '../src/core/cursorLogic';

describe('最小编辑（写回文件用）', () => {
  const pairs: [string, string][] = [
    ['', '新文本'],
    ['旧文本', ''],
    ['一二三四五', '一二X四五'],
    ['abc', 'abc'],
    ['　　“引号”测试', '　　「引号」测试'],
    ['a'.repeat(500), 'a'.repeat(499) + 'b'],
  ];
  for (const [i, [a, b]] of pairs.entries()) {
    it(`用例 ${i}: 应用编辑后与目标一致`, () => {
      const edit = computeMinimalEdit(a, b);
      if (!edit) {
        assert.equal(a, b);
        return;
      }
      assert.ok(edit.start >= 0 && edit.end <= a.length && edit.start <= edit.end, '范围越界');
      assert.equal(a.slice(0, edit.start) + edit.text + a.slice(edit.end), b);
    });
  }
});

describe('导出转义', () => {
  it('正文与标题里的 HTML 片段被转义', () => {
    const evil = '<script>alert(1)</script> & "引号"';
    const html = generateManuscriptHtml('标题<script>', evil, DEFAULT_GAOZHI_CONFIG);
    assert.ok(!html.includes('<script>alert(1)</script>'), '正文未转义');
    assert.ok(!html.includes('<title>标题<script>'), '标题未转义');
  });
});

describe('解析器与光标', () => {
  it('CRLF 与 LF 段落数一致', () => {
    assert.equal(
      parseDocument('一。\r\n二。\r\n三。').length,
      parseDocument('一。\n二。\n三。').length
    );
  });

  it('每个字符格的偏移往返一致', () => {
    const layout = layoutDocument('一二三\n　　四五六。', 20, 20);
    for (const page of layout.pages)
      for (const line of page.lines)
        for (const cell of line.cells) {
          if (!cell.token) continue;
          const coords = rawOffsetToGridCoords(layout, cell.token.rawStart);
          assert.equal(gridCoordsToRawOffset(layout, coords), cell.token.rawStart);
        }
  });
});
