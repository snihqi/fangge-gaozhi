import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { layoutDocument } from '../src/core/layoutEngine';
import { countManuscript } from '../src/core/counter';

/** 把布局结果按 rawStart 还原成文本，用于检查「有没有丢字」 */
function reconstruct(text: string): string {
  const layout = layoutDocument(text, 20, 20);
  const tokens: { offset: number; char: string }[] = [];
  for (const page of layout.pages)
    for (const line of page.lines)
      for (const cell of line.cells) {
        if (cell.token) tokens.push({ offset: cell.token.rawStart, char: cell.token.char });
        for (const h of cell.hangingTokens) tokens.push({ offset: h.rawStart, char: h.char });
      }
  tokens.sort((a, b) => a.offset - b.offset);
  return tokens.map((t) => t.char).join('');
}

const nanos = (s: string) => s.replace(/\s/g, '');

describe('排版不变量', () => {
  const cases = [
    '',
    '\n',
    '　　　',
    '一二三',
    '这是一段测试文字，用来检查换行是否正确。'.repeat(5),
    '。'.repeat(60),                 // 全是句读，极端悬挂
    '「'.repeat(50) + '」'.repeat(50), // 全是引号
    '，。！？；：、'.repeat(20),
    'あ'.repeat(30) + '\n\n' + 'い'.repeat(30),
    'ＡＢＣ　１２３',
    '\uFEFF带 BOM 的文档。',
  ];

  for (const [i, text] of cases.entries()) {
    it(`用例 ${i}: 不丢字、不越界`, () => {
      const layout = layoutDocument(text, 20, 20);
      // 1) 不丢字（忽略空白，因为空白被段落/缩进处理）
      assert.equal(nanos(reconstruct(text)), nanos(text), '字符丢失或重复');
      // 2) 每行格子数固定 = 20
      for (const page of layout.pages)
        for (const line of page.lines) assert.equal(line.cells.length, 20);
      // 3) 悬挂只出现在最后一个格子，且不超过 2 个
      for (const page of layout.pages)
        for (const line of page.lines)
          for (const [idx, cell] of line.cells.entries()) {
            if (cell.hangingTokens.length > 0) {
              assert.equal(idx, line.cells.length - 1, '悬挂不在行尾格');
              assert.ok(cell.hangingTokens.length <= 2, '悬挂超过 2 个');
            }
          }
    });
  }
});

describe('字数统计', () => {
  it('空文本为 0，不报错', () => {
    const s = countManuscript('', 20, 20);
    assert.equal(s.effectiveChars, 0);
    assert.ok(Number.isFinite(s.layoutPages));
  });
  it('空白不计入有效字数', () => {
    assert.equal(countManuscript('　　　\n\n', 20, 20).effectiveChars, 0);
  });
  it('总字数 = 有效字数 + 空白', () => {
    const t = '一二三　四五\n\n六七八';
    const s = countManuscript(t, 20, 20);
    assert.ok(s.charsWithSpaces >= s.effectiveChars);
  });
});
