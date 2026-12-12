/**
 * 排版基线（安全网）：用例稿件 + 规范化序列化。
 *
 * 用途：在改 layoutEngine（增量排版等）之前，把 1.0.2 的排版结果原样录成 test/fixtures/layout-*.json，
 * 之后任何改动都必须让 serializeLayout() 的输出与录下的文件逐字节相同。
 *
 * 序列化覆盖 DocumentLayoutResult 的全部字段（页、行、格、悬挂、对话标记、段落），
 * 并检查每个对象的字段集合与 1.0.2 完全一致——对外返回结构多一个或少一个字段都会报错。
 * 输出与对象字段的书写顺序无关（按固定顺序取值），所以只比「内容」，不比构造方式。
 *
 * 录制：node --import tsx test/fixtures/recordLayoutBaseline.ts
 * （已存在且内容不同的文件默认拒绝覆盖，确需重录加 --force，并说明理由）
 */

import { DocumentLayoutResult, layoutDocument } from '../../src/core/layoutEngine';

export interface LayoutCase {
  id: string;
  title: string;
  text: string;
}

export const LAYOUT_FORMATS: ReadonlyArray<readonly [charsPerLine: number, linesPerPage: number]> = [
  [20, 20],
  [5, 4],
  [7, 10],
];

/** 确定性的正文生成（不能用 Math.random，否则基线不可复现） */
const PROSE =
  '他沿着河岸慢慢走着雨后的空气里有泥土的味道远处的灯一盏一盏亮起来' +
  '她想起很多年前那个夏天窗外的蝉一直叫到天黑母亲在院子里收衣服';

function prose(length: number, offset = 0): string {
  let out = '';
  for (let i = 0; i < length; i++) out += PROSE[(i + offset) % PROSE.length];
  return out;
}

/** 每 interval 个字插一个标点（制造正常的句读节奏） */
function punctuated(length: number, interval: number, marks: string, offset = 0): string {
  let out = '';
  let m = 0;
  for (let i = 0; i < length; i++) {
    out += PROSE[(i + offset) % PROSE.length];
    if ((i + 1) % interval === 0) out += marks[m++ % marks.length];
  }
  return out;
}

export const LAYOUT_CASES: LayoutCase[] = [
  // ── 用户指定的 12 种 ──
  {
    id: 'short-sentences',
    title: '短句',
    text: '　　短句。\n他来了。\n好。\n走吧！\n是吗？\n嗯。',
  },
  {
    id: 'long-paragraph',
    title: '长段',
    text: '　　' + punctuated(260, 13, '，，。，；。'),
  },
  {
    id: 'punct-heavy',
    title: '大量标点',
    text: [
      '他说：“什么？！”她答：“……好吧。”（注：此处略。）《书》、〈篇〉、【按】——完。',
      '「一」『二』〔三〕｛四｝［五］，。、；：？！…·～％%．',
      '。。。，，，！！！？？？”””」」」』』』）））',
      '“““「「「『『『（（（《《《【【【',
    ].join('\n').repeat(3),
  },
  {
    id: 'blank-lines',
    title: '连续空行',
    text: '\n\n第一段。\n\n\n\n第二段在三个空行之后。\n\n\n\n\n\n\n第三段。\n\n\n',
  },
  {
    id: 'long-no-punct',
    title: '超长无标点段',
    text: prose(1000, 3),
  },
  {
    id: 'nested-quotes',
    title: '引号嵌套',
    text: [
      '　　他说：“她告诉我‘明天「再说『好不好』」吧’，然后就走了。”',
      '“未闭合的引号，下一段还算对话吗',
      '下一段。”多出来的后引号」』',
      '「外层『内层「再内层」』外层」“甲‘乙’丙”',
    ].join('\n'),
  },
  {
    id: 'mixed-latin',
    title: '中英混排',
    text:
      'VS Code 是一个 editor，版本 1.0.2。Hello, world! 中文English混排ABC123，ＡＢＣ全角１２３。\n' +
      'URL：https://example.com/path?a=1&b=2 —— email@example.com (half-width) [brackets] {braces}.\n' +
      'iPhone 16 Pro Max 的价格是 $1,199.00；温度 36.5°C；比例 3:2。',
  },
  {
    id: 'single-char',
    title: '只有一个字',
    text: '字',
  },
  {
    id: 'empty',
    title: '全空',
    text: '',
  },
  {
    id: 'para-over-page',
    title: '段落超页（单段比整页还长）',
    text: '前一段。\n　　' + punctuated(950, 17, '，。', 5) + '\n后一段。',
  },
  {
    id: 'para-cross-page',
    title: '段落跨页',
    // 20×20 下前 17 段各占一行，第 18 段（100 字 = 5 行）从第 18 行跨到第 2 页
    text:
      Array.from({ length: 17 }, (_, i) => `第${i + 1}段。`).join('\n') +
      '\n　　' + punctuated(96, 11, '，。', 9) + '\n尾段。',
  },
  {
    id: 'last-page-full',
    title: '末页刚好填满',
    // 20 段、每段 ≤5 字且无末尾换行 → 20 行：20×20 正好 1 页、5×4 正好 5 页、7×10 正好 2 页
    text: Array.from({ length: 20 }, (_, i) => `行${String(i + 1).padStart(2, '0')}。`).join('\n'),
  },

  // ── 补充：增量排版最容易出错的边界 ──
  {
    id: 'kinsoku-line-end',
    title: '行末禁则（单标点悬挂 / 两标点回退 / 开引号回退）',
    text: [5, 7, 20]
      .flatMap((n) => [
        prose(n) + '。' + prose(3),
        prose(n) + '。”' + prose(3),
        prose(n - 1) + '“' + prose(3) + '”',
        prose(n - 1) + '“。' + prose(3),
        prose(n * 2) + '，' + prose(n) + '！？' + prose(2),
      ])
      .join('\n'),
  },
  {
    id: 'surrogates',
    title: '代理对（扩展区汉字 / emoji）',
    text: '𠀀𠀁𪚥😀字\u{20BB7}野家。\n' + '𠮷'.repeat(25) + '。\n😀😀😀，“𠀀”',
  },
  {
    id: 'crlf',
    title: 'CRLF 换行',
    text: '第一行\r\n第二行。\r\n\r\n第四行' + prose(30) + '\r\n',
  },
  {
    id: 'bom',
    title: '开头带 BOM',
    text: '\uFEFF带 BOM 的开头。\n第二段\uFEFF中间也有。',
  },
  {
    id: 'trailing-newline',
    title: '末尾换行',
    text: '最后一段。\n',
  },
  {
    id: 'whitespace',
    title: '各种空白字符',
    text: '　　全角缩进。\n  半角空格开头。\n\t制表符\t中间。\n　\n \n末尾空格   ',
  },
];

export function fixtureFileName(caseId: string, charsPerLine: number, linesPerPage: number): string {
  return `layout-${caseId}-${charsPerLine}x${linesPerPage}.json`;
}

// ── 字段集合守卫：对外返回结构（pages/lines/cells 的形状）不许变 ──

const SHAPES = {
  result: ['pages', 'paragraphs', 'totalLinesUsed', 'totalPages'],
  page: ['lines', 'pageIndex'],
  line: [
    'cells',
    'globalLineIndex',
    'isParagraphEnd',
    'lineEndRawOffset',
    'lineIndexInPage',
    'lineStartRawOffset',
    'pageIndex',
    'paragraphIndex',
  ],
  cell: ['cellIndex', 'hangingTokens', 'targetRawOffset', 'token'],
  token: ['char', 'isDialogue', 'rawEnd', 'rawStart'],
  paragraph: ['paragraphIndex', 'rawLineEnd', 'rawLineStart', 'rawText', 'tokens'],
} as const;

function checkShape(obj: object, kind: keyof typeof SHAPES, where: string): void {
  const got = Object.keys(obj).sort().join(',');
  const want = [...SHAPES[kind]].join(',');
  if (got !== want) {
    throw new Error(`${where}: ${kind} 的字段变了。期望 [${want}]，实际 [${got}]`);
  }
}

type TokenLike = { char: string; rawStart: number; rawEnd: number; isDialogue: boolean };

function tok(t: TokenLike, where: string): [string, number, number, 0 | 1] {
  checkShape(t, 'token', where);
  return [t.char, t.rawStart, t.rawEnd, t.isDialogue ? 1 : 0];
}

/**
 * 规范化序列化。每个段落、每一行各占一行文本，失配时能直接定位到「第几行」。
 */
export function serializeLayout(
  layout: DocumentLayoutResult,
  meta: { caseId: string; charsPerLine: number; linesPerPage: number; textLength: number }
): string {
  checkShape(layout, 'result', 'result');

  const paragraphRows = layout.paragraphs.map((p, i) => {
    const where = `paragraphs[${i}]`;
    checkShape(p, 'paragraph', where);
    return JSON.stringify([
      p.paragraphIndex,
      p.rawLineStart,
      p.rawLineEnd,
      p.rawText,
      p.tokens.map((t, k) => tok(t, `${where}.tokens[${k}]`)),
    ]);
  });

  const pageRows: string[] = [];
  const lineRows: string[] = [];
  layout.pages.forEach((page, pi) => {
    checkShape(page, 'page', `pages[${pi}]`);
    pageRows.push(JSON.stringify([pi, page.pageIndex, page.lines.length]));
    page.lines.forEach((line, li) => {
      const where = `pages[${pi}].lines[${li}]`;
      checkShape(line, 'line', where);
      lineRows.push(
        JSON.stringify([
          pi,
          li,
          line.globalLineIndex,
          line.pageIndex,
          line.lineIndexInPage,
          line.paragraphIndex,
          line.isParagraphEnd ? 1 : 0,
          line.lineStartRawOffset,
          line.lineEndRawOffset,
          line.cells.map((cell, ci) => {
            const cw = `${where}.cells[${ci}]`;
            checkShape(cell, 'cell', cw);
            return [
              cell.cellIndex,
              cell.token ? tok(cell.token, `${cw}.token`) : null,
              cell.hangingTokens.map((h, hi) => tok(h, `${cw}.hangingTokens[${hi}]`)),
              cell.targetRawOffset,
            ];
          }),
        ])
      );
    });
  });

  const head = JSON.stringify({
    case: meta.caseId,
    charsPerLine: meta.charsPerLine,
    linesPerPage: meta.linesPerPage,
    textLength: meta.textLength,
    totalPages: layout.totalPages,
    totalLinesUsed: layout.totalLinesUsed,
  });

  const block = (rows: string[]) => (rows.length ? `[\n${rows.join(',\n')}\n]` : '[]');
  return (
    `{\n"meta": ${head},\n` +
    `"paragraphs": ${block(paragraphRows)},\n` +
    `"pages": ${block(pageRows)},\n` +
    `"lines": ${block(lineRows)}\n}\n`
  );
}

/** 用当前 layoutDocument 排一遍并序列化 */
export function renderCase(c: LayoutCase, charsPerLine: number, linesPerPage: number): string {
  return serializeLayout(layoutDocument(c.text, charsPerLine, linesPerPage), {
    caseId: c.id,
    charsPerLine,
    linesPerPage,
    textLength: c.text.length,
  });
}
