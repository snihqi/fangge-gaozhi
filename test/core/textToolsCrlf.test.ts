import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { hasBlankLineBetweenParagraphs, toggleBlankLines, toggleParagraphIndent } from '../../src/core/textTools';
import { makeRng, randInt } from '../reference/randomDocs';

const toCrlf = (s: string) => s.replace(/\n/g, '\r\n');
/** 结果里不许出现孤立的 \r（没有紧跟 \n 的 \r） */
const hasLoneCr = (s: string) => /\r(?!\n)/.test(s);

describe('整理工具 × CRLF 文件（宿主传入的是 document.getText()，Windows 新建的 .txt 默认就是 CRLF）', () => {
  it('回归：CRLF 文件里「段间空行」能清除（原来永远判成「没有空行」，只能加、清不掉）', () => {
    const crlf = '甲段。\r\n\r\n乙段。\r\n\r\n丙段。\r\n';
    assert.equal(hasBlankLineBetweenParagraphs(crlf), true);
    const r = toggleBlankLines(crlf);
    assert.equal(r.action, 'remove');
    // 结尾那个换行不是「段间空行」，要保留（见 textTools.test.ts 的同类用例）
    assert.equal(r.text, '甲段。\r\n乙段。\r\n丙段。\r\n', '纯 CRLF，不留孤立 \\r');
    assert.equal(r.changed, 2, '只数真正的段间空行');
    assert.equal(hasLoneCr(r.text), false);
  });

  it('CRLF 文件加空行：插入的空行也是 CRLF，换行符不混用', () => {
    const r = toggleBlankLines('甲段。\r\n乙段。\r\n丙段。\r\n');
    assert.equal(r.action, 'add');
    assert.equal(r.text, '甲段。\r\n\r\n乙段。\r\n\r\n丙段。\r\n');
    assert.equal(r.text.replace(/\r\n/g, '').includes('\n'), false, '没有裸 \\n');
  });

  it('无变化时原样返回（不被转成 LF）', () => {
    const r = toggleBlankLines('  \r\n');
    assert.equal(r.action, 'none');
    assert.equal(r.text, '  \r\n');
  });

  it('LF 文件行为不变（除了不再吃掉文件末尾的换行）', () => {
    assert.equal(toggleBlankLines('甲。\n\n乙。\n').text, '甲。\n乙。\n');
    assert.equal(toggleBlankLines('甲。\n乙。\n').text, '甲。\n\n乙。\n');
  });

  it('随机稿件：CRLF 版的结果 ≡ LF 版结果转成 CRLF（action、changed、文本都一致），且从不产生孤立 \\r', () => {
    const rng = makeRng(8128);
    const pieces = ['甲', '乙。', '「引」', '　', ' ', '\t', '\n', '\n', '\n\n'];
    for (let n = 0; n < 600; n++) {
      let lf = '';
      const k = randInt(rng, 0, 40);
      for (let i = 0; i < k; i++) lf += pieces[randInt(rng, 0, pieces.length - 1)];
      for (const fn of [toggleBlankLines, toggleParagraphIndent]) {
        const a = fn(lf);
        const b = fn(toCrlf(lf));
        assert.equal(b.action, a.action, JSON.stringify(lf));
        assert.equal(b.changed, a.changed, JSON.stringify(lf));
        assert.equal(b.text, a.action === 'none' ? toCrlf(lf) : toCrlf(a.text), JSON.stringify(lf));
        assert.equal(hasLoneCr(b.text), false, `孤立 \\r：${JSON.stringify(lf)}`);
      }
    }
  });
});
