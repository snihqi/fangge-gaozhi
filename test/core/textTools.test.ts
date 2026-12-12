import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  hasBlankLineBetweenParagraphs,
  hasParagraphIndent,
  toggleBlankLines,
  toggleParagraphIndent,
} from '../../src/core/textTools';

describe('段间空行开关', () => {
  it('没有空行时，在每段之间插入一个空行', () => {
    const r = toggleBlankLines('第一段。\n第二段。\n第三段。');
    assert.equal(r.action, 'add');
    assert.equal(r.text, '第一段。\n\n第二段。\n\n第三段。');
    assert.equal(r.changed, 2);
  });

  it('已有空行时，全部清除', () => {
    const r = toggleBlankLines('第一段。\n\n第二段。\n\n\n第三段。');
    assert.equal(r.action, 'remove');
    assert.equal(r.text, '第一段。\n第二段。\n第三段。');
  });

  it('往返一致：加空行再清除回到原文', () => {
    const src = '甲。\n乙。\n丙。';
    const once = toggleBlankLines(src);
    const twice = toggleBlankLines(once.text);
    assert.equal(twice.text, src);
  });

  it('空文本不做改动', () => {
    assert.equal(toggleBlankLines('').action, 'none');
    assert.equal(toggleBlankLines('   \n  ').action, 'none');
  });

  it('识别是否已有空行', () => {
    assert.equal(hasBlankLineBetweenParagraphs('甲。\n\n乙。'), true);
    assert.equal(hasBlankLineBetweenParagraphs('甲。\n乙。'), false);
  });
});

describe('首行缩进开关', () => {
  it('没有缩进时，给每个非空行补两个全角空格', () => {
    const r = toggleParagraphIndent('第一段。\n第二段。');
    assert.equal(r.action, 'add');
    assert.equal(r.text, '　　第一段。\n　　第二段。');
  });

  it('有缩进时全部清除', () => {
    const r = toggleParagraphIndent('　　第一段。\n　　第二段。');
    assert.equal(r.action, 'remove');
    assert.equal(r.text, '第一段。\n第二段。');
  });

  it('行首有多个空格时一次全部清除（不是每次只清两个）', () => {
    const r = toggleParagraphIndent('　　　　第一段。\n　　第二段。\n　第三段。');
    assert.equal(r.action, 'remove');
    assert.equal(r.text, '第一段。\n第二段。\n第三段。');
  });

  it('清除后再点一次，恢复成两个全角空格', () => {
    const cleared = toggleParagraphIndent('　　　　甲。\n　　乙。').text;
    const restored = toggleParagraphIndent(cleared).text;
    assert.equal(restored, '　　甲。\n　　乙。');
  });

  it('往返一致', () => {
    const src = '甲。\n乙。';
    const once = toggleParagraphIndent(src);
    const twice = toggleParagraphIndent(once.text);
    assert.equal(twice.text, src);
  });

  it('空行不加缩进，但分隔符行要加（全篇空格统一）', () => {
    const r = toggleParagraphIndent('第一段。\n\n＊＊＊　　＊＊＊　　＊＊＊\n第二段。');
    assert.equal(r.text, '　　第一段。\n\n　　＊＊＊　　＊＊＊　　＊＊＊\n　　第二段。');
  });

  it('分隔符行行首的空格也会被一次清掉', () => {
    const r = toggleParagraphIndent('　　第一段。\n\n　　　＊＊＊　　＊＊＊　　＊＊＊\n　　第二段。');
    assert.equal(r.action, 'remove');
    assert.equal(r.text, '第一段。\n\n＊＊＊　　＊＊＊　　＊＊＊\n第二段。');
  });

  it('识别是否已有缩进', () => {
    assert.equal(hasParagraphIndent('　　甲。'), true);
    assert.equal(hasParagraphIndent('甲。\n　　乙。'), true);
    assert.equal(hasParagraphIndent('甲。\n乙。'), false);
  });
});

describe('段间空行清除：不吃文件末尾的换行（1.0.3-beta.6）', () => {
  it('原文以换行结尾时，清除后仍以一个换行结尾', () => {
    const r = toggleBlankLines('甲段。\n\n乙段。\n\n丙段。\n');
    assert.equal(r.action, 'remove');
    assert.equal(r.text, '甲段。\n乙段。\n丙段。\n');
    assert.equal(r.changed, 2, '「清除 N 处」不该把 EOF 换行算进去');
  });

  it('原文不以换行结尾时，结果也不补', () => {
    assert.equal(toggleBlankLines('甲段。\n\n乙段。').text, '甲段。\n乙段。');
  });

  it('末尾有多个空行时收敛成一个换行', () => {
    assert.equal(toggleBlankLines('甲。\n\n乙。\n\n\n').text, '甲。\n乙。\n');
  });

  it('带尾换行的稿子：加空行再清除能回到原文', () => {
    const src = '甲。\n乙。\n';
    assert.equal(toggleBlankLines(toggleBlankLines(src).text).text, src);
  });
});
