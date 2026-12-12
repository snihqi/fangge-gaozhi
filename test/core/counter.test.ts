import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { countChars, countManuscript, LineCounter } from '../../src/core/counter';
import { layoutDocument } from '../../src/core/layoutEngine';
import { parseDocument } from '../../src/core/parser';
import { applyEdit, FORMATS, makeRng, randomEdit, randomText } from '../reference/randomDocs';

/** 口径基准：照 1.0.2 的做法（切行 → 逐 token 跑正则）算一遍 */
function countByTokens(text: string): { effectiveChars: number; charsWithSpaces: number } {
  const WS = /^[\s\u3000]+$/;
  let effectiveChars = 0;
  let charsWithSpaces = 0;
  for (const para of parseDocument(text)) {
    for (const token of para.tokens) {
      charsWithSpaces += 1;
      if (!WS.test(token.char)) effectiveChars += 1;
    }
  }
  return { effectiveChars, charsWithSpaces };
}

describe('字数统计：单遍扫描 ≡ 逐 token 计数', () => {
  const cases = [
    '',
    '春天来了。',
    '　　春天来了。\n　　花开了。',
    'a\r\nb\r\n',
    'a\rb\rc', // 孤立 \r（老式 Mac 换行）在行内照常计字
    '\uFEFF开头带 BOM\n第二段',
    '\uFEFF',
    '中间\uFEFF夹一个 BOM',
    '𠮷野家の𠮷\n𠮷𠮷𠮷', // 代理对：一个码点算一个字
    '　\t \u00a0\u3000全角空格与制表符',
    '\u2000\u200a\u2028\u2029\u202f\u205f 各种空白',
    '​零宽\u200b字符',
    '行末没有换行',
    '末尾有换行\n',
    '\n\n\n',
    '\r\n\r\n',
    '半角 space and ASCII',
  ];
  for (const t of cases) {
    it(`逐字一致：${JSON.stringify(t).slice(0, 40)}`, () => {
      assert.deepEqual(countChars(t), countByTokens(t));
    });
  }

  it('随机稿 300 篇逐字一致', () => {
    const rng = makeRng(20261213);
    for (let i = 0; i < 300; i++) {
      const t = randomText(rng, 80);
      assert.deepEqual(countChars(t), countByTokens(t), JSON.stringify(t));
    }
  });
});

describe('段行数增量计数 ≡ layoutDocument', () => {
  const check = (counter: LineCounter, text: string, cpl: number, lpp: number, note: string) => {
    const want = layoutDocument(text, cpl, lpp);
    const got = counter.count(text, cpl, lpp);
    assert.equal(got.layoutLines, want.totalLinesUsed, `${note}｜行数 ${cpl}×${lpp}`);
    assert.equal(got.layoutPages, want.totalPages, `${note}｜页数 ${cpl}×${lpp}`);
    assert.equal(got.paragraphCount, want.paragraphs.length, `${note}｜段数 ${cpl}×${lpp}`);
  };

  it('随机稿 200 篇 × 3 版式：全量结果一致', () => {
    const rng = makeRng(4242);
    for (let i = 0; i < 200; i++) {
      const t = randomText(rng, 120);
      for (const [cpl, lpp] of FORMATS) {
        check(new LineCounter(), t, cpl, lpp, `随机稿 #${i} ${JSON.stringify(t).slice(0, 30)}`);
      }
    }
  });

  it('随机编辑 400 次：每次都和重新全量算的一致', () => {
    const rng = makeRng(777);
    for (const [cpl, lpp] of FORMATS) {
      const counter = new LineCounter();
      let text = randomText(rng, 200);
      check(counter, text, cpl, lpp, '起点');
      for (let step = 0; step < 400; step++) {
        const e = randomEdit(rng, text);
        text = applyEdit(text, e);
        check(counter, text, cpl, lpp, `第 ${step} 次编辑`);
      }
    }
  });

  it('版式变化后自动重算（不沿用旧版式的行数）', () => {
    const rng = makeRng(31);
    const counter = new LineCounter();
    let text = randomText(rng, 150);
    check(counter, text, 20, 20, '20×20');
    check(counter, text, 5, 4, '换成 5×4');
    check(counter, text, 7, 10, '换成 7×10');
    const e = randomEdit(rng, text);
    text = applyEdit(text, e);
    check(counter, text, 7, 10, '换版式后继续编辑');
  });

  it('整篇替换（改动波及大半）走全量，结果仍一致', () => {
    const rng = makeRng(9);
    const counter = new LineCounter();
    let text = randomText(rng, 200);
    check(counter, text, 20, 20, '起点');
    text = '　　完全换掉的一篇新稿子。\n'.repeat(30);
    check(counter, text, 20, 20, '整篇替换');
  });
});

describe('countManuscript 复用计数器后数字不变', () => {
  it('连续统计同一稿子：每次都等于重新全量统计', () => {
    const rng = makeRng(55);
    const counter = new LineCounter();
    let text = '　　春天来了。\n　　花开了。';
    for (let step = 0; step < 60; step++) {
      const a = countManuscript(text, 20, 20, counter);
      const b = countManuscript(text, 20, 20);
      assert.deepEqual(a, b, `第 ${step} 步 ${JSON.stringify(text)}`);
      const e = randomEdit(rng, text);
      text = applyEdit(text, e);
    }
  });

  it('空稿仍然是 0 字 / 1 页 / 0 段（保持原行为）', () => {
    assert.deepEqual(countManuscript(''), {
      effectiveChars: 0,
      charsWithSpaces: 0,
      sheets400: 0,
      layoutPages: 1,
      layoutLines: 0,
      paragraphCount: 0,
    });
  });
});
