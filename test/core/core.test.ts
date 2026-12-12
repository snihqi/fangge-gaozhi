import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { parseLineToTokens, parseDocument } from '../../src/core/parser';
import {
  isHangingChar,
  isLineEndForbiddenChar,
  layoutDocument,
} from '../../src/core/layoutEngine';
import { countManuscript } from '../../src/core/counter';
import { getDisplayChar, toggleQuoteStyle } from '../../src/core/quoteMapping';
import { buildCssVariables, DEFAULT_GAOZHI_CONFIG } from '../../src/core/theme';

describe('PlainTextParser（纯文本解析・对话识别）', () => {
  it('一字一格：普通文本按字符逐个生成 token', () => {
    const { tokens } = parseLineToTokens('今天天气很好。');
    assert.equal(tokens.length, 7);
    assert.equal(tokens.map((t) => t.char).join(''), '今天天气很好。');
    assert.equal(tokens[0].rawStart, 0);
    assert.equal(tokens[6].rawEnd, 7);
  });

  it('中文引号 “ ” 内的对话标记为 isDialogue', () => {
    const { tokens } = parseLineToTokens('他说：“你好。”然后走了。');
    const map = tokens.map((t) => [t.char, t.isDialogue] as const);
    assert.deepEqual(
      map.filter(([c]) => c === '“' || c === '”' || c === '好'),
      [
        ['“', true],
        ['好', true],
        ['”', true],
      ]
    );
    // 引号之外的文字不标记
    assert.equal(tokens[1].isDialogue, false);
    assert.equal(tokens[tokens.length - 1].isDialogue, false);
  });

  it('兼容「」『』引号', () => {
    const { tokens } = parseLineToTokens('他说「你好」');
    assert.equal(tokens[1].isDialogue, false);
    assert.equal(tokens[3].isDialogue, true);
    assert.equal(tokens[5].isDialogue, true);
  });

  it('已移除注音与着重号：原青空文库标记按普通字符处理，不再消耗合并格', () => {
    const { tokens } = parseLineToTokens('｜汉字《hanzi》与《《重要》》');
    assert.equal(tokens.map((t) => t.char).join(''), '｜汉字《hanzi》与《《重要》》');
    assert.equal(tokens.length, Array.from('｜汉字《hanzi》与《《重要》》').length);
  });

  it('按换行切分段落并记录原始偏移', () => {
    const paras = parseDocument('第一段。\n第二段。');
    assert.equal(paras.length, 2);
    assert.equal(paras[0].rawLineStart, 0);
    assert.equal(paras[1].rawLineStart, 5);
    assert.equal(paras[1].rawText, '第二段。');
  });
});

describe('LayoutEngine（格子排版・中文标点禁则）', () => {
  it('行首禁则：满 20 格后紧跟句号，句号悬挂在末格而不另起一行', () => {
    const twenty = '一二三四五六七八九十一二三四五六七八九十';
    const layout = layoutDocument(`${twenty}。`, 20, 20);

    assert.equal(layout.totalLinesUsed, 1);
    const cell20 = layout.pages[0].lines[0].cells[19];
    assert.equal(cell20.token?.char, '十');
    assert.deepEqual(
      cell20.hangingTokens.map((t) => t.char),
      ['。']
    );
  });

  it('行首禁则：两个标点连排时改为「末字连同标点下移」，行末留白（WPS 稿纸做法）', () => {
    const twenty = '一二三四五六七八九十一二三四五六七八九十';
    const layout = layoutDocument(`${twenty}。”下一行`, 20, 20);

    const line1 = layout.pages[0].lines[0];
    // 第 20 格留白，不再把两个标点挤进同一格
    assert.equal(line1.cells[19].token, null);
    assert.deepEqual(line1.cells[19].hangingTokens, []);

    // 末字与两个标点整体移到下一行行首
    const line2 = layout.pages[0].lines[1];
    assert.equal(line2.cells[0].token?.char, '十');
    assert.equal(line2.cells[1].token?.char, '。');
    assert.equal(line2.cells[2].token?.char, '”');
    assert.equal(line2.cells[3].token?.char, '下');
  });

  it('行尾禁则：开引号不能留在行末，回退一格推到下一行行首', () => {
    const nineteen = '一二三四五六七八九十一二三四五六七八九';
    const layout = layoutDocument(`${nineteen}“好”`, 20, 20);

    const line1 = layout.pages[0].lines[0];
    assert.equal(line1.cells[19].token, null);
    assert.equal(line1.cells[18].token?.char, '九');
    assert.equal(layout.pages[0].lines[1].cells[0].token?.char, '“');
    assert.equal(layout.pages[0].lines[1].cells[1].token?.char, '好');
  });

  it('行尾禁则不误伤：开引号只是本行最后一字（后面没正文）时保持原位', () => {
    const nineteen = '一二三四五六七八九十一二三四五六七八九';
    // 19 字 + “（共 20 格，段落到此结束）→ 引号应停在第 20 格
    const layout = layoutDocument(`${nineteen}“`, 20, 20);
    assert.equal(layout.totalLinesUsed, 1);
    assert.equal(layout.pages[0].lines[0].cells[19].token?.char, '“');
  });

  it('行尾禁则：开引号正好落在第 20 格且后文还有字时才回退', () => {
    const nineteen = '一二三四五六七八九十一二三四五六七八九';
    const layout = layoutDocument(`${nineteen}“你好`, 20, 20);
    assert.equal(layout.pages[0].lines[0].cells[19].token, null);
    assert.equal(layout.pages[0].lines[1].cells[0].token?.char, '“');
  });

  it('行尾禁则：全角开括号（ 同样不会出现在行末', () => {
    const nineteen = '一二三四五六七八九十一二三四五六七八九';
    const layout = layoutDocument(`${nineteen}（注）`, 20, 20);
    assert.equal(layout.pages[0].lines[0].cells[19].token, null);
    assert.equal(layout.pages[0].lines[1].cells[0].token?.char, '（');
  });

  it('禁则字符集覆盖常用中文标点', () => {
    for (const ch of ['。', '，', '、', '；', '：', '？', '！', '”', '）', '》']) {
      assert.ok(isHangingChar(ch), `${ch} 应属于行首禁则`);
    }
    for (const ch of ['“', '（', '《', '【', '「']) {
      assert.ok(isLineEndForbiddenChar(ch), `${ch} 应属于行尾禁则`);
    }
    // 普通汉字不属于任何禁则
    assert.equal(isHangingChar('字'), false);
    assert.equal(isLineEndForbiddenChar('字'), false);
  });

  it('未输入时也返回 1 页（20 行 × 20 格）的空稿纸', () => {
    const layout = layoutDocument('', 20, 20);
    assert.equal(layout.pages.length, 1);
    assert.equal(layout.pages[0].lines.length, 20);
    assert.equal(layout.pages[0].lines[0].cells.length, 20);
    assert.equal(layout.pages[0].lines[0].cells[0].token, null);
  });

  it('超长单段落不崩（原来 rawLines.push(...) 在 11 万行时抛 RangeError）', () => {
    // 整篇没有换行、每行 5 格：55 万字 = 11 万行，正好越过数组展开的实参上限
    const chars = 550000;
    const layout = layoutDocument('字'.repeat(chars), 5, 20);
    assert.equal(layout.paragraphs.length, 1);
    assert.equal(layout.totalLinesUsed, chars / 5);
    assert.equal(layout.totalPages, Math.ceil(chars / 5 / 20));
  });
});

describe('ManuscriptCounter（字数・页数统计）', () => {
  it('首行缩进两格（两个全角空格）计入含空白字数，但不计入实际字数', () => {
    const text = '　　春天来了。\n　　花开了。';
    const stats = countManuscript(text, 20, 20);

    // 第 1 行 2 个全角空格 + 5 个字，第 2 行 2 个全角空格 + 4 个字
    assert.equal(stats.effectiveChars, 9);
    assert.equal(stats.charsWithSpaces, 13);
    assert.equal(stats.sheets400, 1);
    assert.equal(stats.layoutLines, 2);
    assert.equal(stats.paragraphCount, 2);
  });
});

describe('GlobalThemeTokens (CSS Variables 生成)', () => {
  it('豆绿・米红・米色・深色主题分别输出对应格线颜色变量', () => {
    const greenCss = buildCssVariables({ ...DEFAULT_GAOZHI_CONFIG, gridColor: 'green' });
    const redCss = buildCssVariables({ ...DEFAULT_GAOZHI_CONFIG, gridColor: 'red' });
    assert.ok(greenCss.includes('--gaozhi-grid-primary: #b3c6a2;'));
    assert.ok(redCss.includes('--gaozhi-grid-primary: #c58a7b;'));
  });
});

describe('引号显示映射（竖排用「」『』）', () => {
  it('竖排：横排引号映射为竖排字形，原文不改', () => {
    assert.equal(getDisplayChar('“', 'vertical-rl'), '「');
    assert.equal(getDisplayChar('”', 'vertical-rl'), '」');
    assert.equal(getDisplayChar('‘', 'vertical-rl'), '『');
    assert.equal(getDisplayChar('’', 'vertical-rl'), '』');
    // 已经是竖排引号的保持不变，普通字也不变
    assert.equal(getDisplayChar('「', 'vertical-rl'), '「');
    assert.equal(getDisplayChar('汉', 'vertical-rl'), '汉');
  });

  it('横排：原样输出', () => {
    for (const ch of ['“', '”', '‘', '’', '「', '」', '『', '』']) {
      assert.equal(getDisplayChar(ch, 'horizontal-tb'), ch);
    }
  });
});

describe('引号互转（工具栏按钮）', () => {
  it('有西式引号时转成直角引号', () => {
    const r = toggleQuoteStyle('他说：“走吧，‘快点’。”');
    assert.equal(r.direction, 'toCorner');
    assert.equal(r.text, '他说：「走吧，『快点』。」');
    assert.equal(r.changed, 4);
  });

  it('再点一次换回西式引号（可往返）', () => {
    const once = toggleQuoteStyle('他说：“走吧。”');
    const twice = toggleQuoteStyle(once.text);
    assert.equal(twice.direction, 'toCurly');
    assert.equal(twice.text, '他说：“走吧。”');
  });

  it('只有直角引号时转成西式', () => {
    const r = toggleQuoteStyle('「甲」和『乙』');
    assert.equal(r.direction, 'toCurly');
    assert.equal(r.text, '“甲”和‘乙’');
  });

  it('没有引号时不做任何改动', () => {
    const r = toggleQuoteStyle('一段没有引号的文字。');
    assert.equal(r.direction, 'none');
    assert.equal(r.changed, 0);
    assert.equal(r.text, '一段没有引号的文字。');
  });

  it('字符数不变（光标偏移不受影响）', () => {
    const src = '“甲”‘乙’';
    assert.equal(toggleQuoteStyle(src).text.length, src.length);
  });
});
