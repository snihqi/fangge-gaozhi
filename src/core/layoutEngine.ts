/**
 * Gaozhi Layout Engine（稿纸格子排版・中文标点禁则引擎）
 * 把 token 序列排入「每行 N 格 × 每页 M 行」的稿纸网格，并按《标点符号用法》(GB/T 15834) 的
 * 避头尾规则处理行首、行末标点：行首禁则字符悬挂在上一行末格，行尾禁则字符回退到下一行行首。
 */

import { GridCellToken, ParsedParagraph, parseDocument } from './parser';

/**
 * 行首禁则（不能出现在行首）：句读点号、收尾括号、收尾引号、连用符号等。
 * 出现在行首时改为悬挂到上一行末格（与末字同居一格）。
 */
export const LINE_START_FORBIDDEN_SET = new Set<string>([
  '。',
  '，',
  '、',
  '；',
  '：',
  '？',
  '！',
  '．',
  '）',
  '］',
  '｝',
  '〕',
  '〉',
  '》',
  '」',
  '』',
  '】',
  '”',
  '’',
  '…',
  '·',
  '～',
  '％',
  '%',
]);

/**
 * 行尾禁则（不能出现在行末）：开括号、开引号。
 * 出现在行末时回退一个字符，把它推到下一行行首。
 */
export const LINE_END_FORBIDDEN_SET = new Set<string>([
  '（',
  '［',
  '｛',
  '〔',
  '〈',
  '《',
  '「',
  '『',
  '【',
  '“',
  '‘',
]);

export function isHangingChar(ch: string): boolean {
  return LINE_START_FORBIDDEN_SET.has(ch);
}

export function isLineEndForbiddenChar(ch: string): boolean {
  return LINE_END_FORBIDDEN_SET.has(ch);
}

export interface GaozhiCell {
  cellIndex: number; // 0 .. charsPerLine - 1
  token: GridCellToken | null;
  hangingTokens: GridCellToken[]; // 20マス目に同居・ぶら下げされた句読点・閉じ括弧
  targetRawOffset: number; // 空セルクリック時などにカーソルを移動するrawオフセット
}

export interface GaozhiLine {
  globalLineIndex: number;
  pageIndex: number;
  lineIndexInPage: number; // 0 .. linesPerPage - 1
  paragraphIndex: number; // 空の余白行の場合は -1
  isParagraphEnd: boolean;
  lineStartRawOffset: number;
  lineEndRawOffset: number;
  cells: GaozhiCell[];
}

export interface GaozhiPageLayout {
  pageIndex: number; // 0-indexed (表示時は +1)
  lines: GaozhiLine[]; // 常に linesPerPage 行を持つ
}

export interface DocumentLayoutResult {
  pages: GaozhiPageLayout[];
  totalLinesUsed: number; // 実際に原稿が存在する行数
  totalPages: number;
  paragraphs: ParsedParagraph[];
}

/**
 * 1つの段落（ParsedParagraph）を 1行 charsPerLine マスの行配列に分割する（禁則ぶら下げ処理込み）
 */
export function layoutParagraph(
  paragraph: ParsedParagraph,
  charsPerLine: number,
  startingGlobalLineIndex: number
): Omit<GaozhiLine, 'pageIndex' | 'lineIndexInPage'>[] {
  const { tokens, paragraphIndex, rawLineStart, rawLineEnd } = paragraph;

  // 空行（改行のみの段落）でも原稿用紙上は1行分の空マスを消費する
  if (tokens.length === 0) {
    const emptyCells: GaozhiCell[] = [];
    for (let c = 0; c < charsPerLine; c++) {
      emptyCells.push({
        cellIndex: c,
        token: null,
        hangingTokens: [],
        targetRawOffset: rawLineStart,
      });
    }
    return [
      {
        globalLineIndex: startingGlobalLineIndex,
        paragraphIndex,
        isParagraphEnd: true,
        lineStartRawOffset: rawLineStart,
        lineEndRawOffset: rawLineEnd,
        cells: emptyCells,
      },
    ];
  }

  const lines: Omit<GaozhiLine, 'pageIndex' | 'lineIndexInPage'>[] = [];
  visitParagraphLines(tokens, charsPerLine, (start, take, hangCount) => {
    const end = start + take + hangCount;
    const cells: GaozhiCell[] = [];
    for (let c = 0; c < charsPerLine; c++) {
      const tok = c < take ? tokens[start + c] : null;
      cells.push({
        cellIndex: c,
        token: tok,
        hangingTokens: [],
        targetRawOffset: tok ? tok.rawStart : rawLineEnd,
      });
    }
    if (hangCount === 1) cells[take - 1].hangingTokens.push(tokens[end - 1]);

    lines.push({
      globalLineIndex: startingGlobalLineIndex + lines.length,
      paragraphIndex,
      isParagraphEnd: end === tokens.length,
      lineStartRawOffset: tokens[start].rawStart,
      lineEndRawOffset: tokens[end - 1].rawEnd,
      cells,
    });
  });
  return lines;
}

/** 计数和渲染共用避头尾规则，计数时只遍历换行位置。 */
export function countParagraphLines(paragraph: ParsedParagraph, charsPerLine: number): number {
  return Math.max(1, visitParagraphLines(paragraph.tokens, charsPerLine));
}

function visitParagraphLines(
  tokens: readonly GridCellToken[],
  charsPerLine: number,
  visit?: (start: number, take: number, hangCount: number) => void
): number {
  let tokenIdx = 0;
  let lines = 0;

  while (tokenIdx < tokens.length) {
    let take = Math.min(charsPerLine, tokens.length - tokenIdx);
    let hangCount = 0;

    if (take === charsPerLine && tokenIdx + take < tokens.length) {
      // 紧跟行末的行首禁则标点数量（最多 2 个）
      let punctCount = 0;
      while (
        punctCount < 2 &&
        tokenIdx + take + punctCount < tokens.length &&
        isHangingChar(tokens[tokenIdx + take + punctCount].char)
      ) {
        punctCount++;
      }

      if (punctCount === 1) {
        // 单个标点：悬挂到稿纸格外（不占格、不与末字挤压）
        hangCount = 1;
      } else {
        // 两个标点连排（如 。” ）无法并排放在格外，或行末是开括号・开引号：
        // 把行末的字连同标点一起移到下一行（WPS 稿纸模式的做法），行末留白
        if (punctCount >= 2) {
          take = Math.max(1, take - 1);
        }
        while (take > 1 && isLineEndForbiddenChar(tokens[tokenIdx + take - 1].char)) {
          take--;
        }
      }
    }

    visit?.(tokenIdx, take, hangCount);
    tokenIdx += take + hangCount;
    lines++;
  }
  return lines;
}

/**
 * 按全局行号 O(1) 取行（页内行数固定，页号 = 行号 ÷ 每页行数）。
 * 取代 `pages.flatMap(p => p.lines)[i]`——后者每次都要把全部行拷成新数组，
 * 而光标/选区换算在每次按键、每次方向键都会调用。越界返回 undefined。
 */
export function lineAt(layout: DocumentLayoutResult, globalLineIndex: number): GaozhiLine | undefined {
  const perPage = layout.pages[0]?.lines.length ?? 0;
  if (!perPage || !Number.isInteger(globalLineIndex) || globalLineIndex < 0) return undefined;
  return layout.pages[Math.floor(globalLineIndex / perPage)]?.lines[globalLineIndex % perPage];
}

/** 布局里的总行数（含末页补齐的空白行） */
export function lineSlotCount(layout: DocumentLayoutResult): number {
  return (layout.pages[0]?.lines.length ?? 0) * layout.pages.length;
}

/** 按全局行号顺序遍历所有行（不分配新数组） */
export function* iterLines(layout: DocumentLayoutResult): Generator<GaozhiLine> {
  for (const page of layout.pages) yield* page.lines;
}

/** 版式参数规整（layoutDocument 与增量排版共用，保证两边夹取规则相同） */
export function normalizeGrid(
  charsPerLine: number,
  linesPerPage: number
): { charsPerLine: number; linesPerPage: number } {
  return {
    charsPerLine: Math.max(5, Math.min(100, Math.floor(charsPerLine || 20))),
    linesPerPage: Math.max(4, Math.min(100, Math.floor(linesPerPage || 20))),
  };
}

/** 段落行 → 带页码/页内行号的行（按 globalLineIndex 定位） */
export function placeLine(
  raw: Omit<GaozhiLine, 'pageIndex' | 'lineIndexInPage'>,
  linesPerPage: number
): GaozhiLine {
  const g = raw.globalLineIndex;
  return {
    ...raw,
    pageIndex: Math.floor(g / linesPerPage),
    lineIndexInPage: g % linesPerPage,
  };
}

/**
 * 把已排好的段落行（lines[i].globalLineIndex === i）装进页，末页不足的部分补空白行。
 * 空白行的偏移取 docEndOffset（全文长度），所以每次文本长度变了都要重新补。
 */
export function paginate(
  lines: GaozhiLine[],
  charsPerLine: number,
  linesPerPage: number,
  docEndOffset: number
): GaozhiPageLayout[] {
  const totalPages = Math.max(1, Math.ceil(lines.length / linesPerPage));
  const pages: GaozhiPageLayout[] = [];

  for (let p = 0; p < totalPages; p++) {
    const pageLines: GaozhiLine[] = [];
    for (let l = 0; l < linesPerPage; l++) {
      const globalIdx = p * linesPerPage + l;
      const existing = lines[globalIdx];
      if (existing) {
        pageLines.push(existing);
      } else {
        // 未入力の余白行（原稿用紙の空マスとして常時描画する）
        const emptyCells: GaozhiCell[] = [];
        for (let c = 0; c < charsPerLine; c++) {
          emptyCells.push({
            cellIndex: c,
            token: null,
            hangingTokens: [],
            targetRawOffset: docEndOffset,
          });
        }
        pageLines.push({
          globalLineIndex: globalIdx,
          pageIndex: p,
          lineIndexInPage: l,
          paragraphIndex: -1,
          isParagraphEnd: false,
          lineStartRawOffset: docEndOffset,
          lineEndRawOffset: docEndOffset,
          cells: emptyCells,
        });
      }
    }
    pages.push({
      pageIndex: p,
      lines: pageLines,
    });
  }
  return pages;
}

/**
 * ドキュメント全体を原稿用紙のページ（charsPerLine × linesPerPage）に割り付ける
 */
export function layoutDocument(
  text: string,
  charsPerLine: number = 20,
  linesPerPage: number = 20
): DocumentLayoutResult {
  const { charsPerLine: safeCharsPerLine, linesPerPage: safeLinesPerPage } = normalizeGrid(
    charsPerLine,
    linesPerPage
  );

  const paragraphs = parseDocument(text);
  const rawLines: Omit<GaozhiLine, 'pageIndex' | 'lineIndexInPage'>[] = [];

  for (const para of paragraphs) {
    const paraLines = layoutParagraph(para, safeCharsPerLine, rawLines.length);
    // 不用 push(...paraLines)：单段行数超过约 11 万时，展开出来的实参个数会超过引擎上限，
    // 抛 RangeError: Maximum call stack size exceeded（整篇没有换行的长稿、每行 5 格时约 50 万字即触发）
    for (let i = 0; i < paraLines.length; i++) rawLines.push(paraLines[i]);
  }

  const totalLinesUsed = rawLines.length;
  const lines = rawLines.map((raw) => placeLine(raw, safeLinesPerPage));
  const pages = paginate(lines, safeCharsPerLine, safeLinesPerPage, text.length);

  return {
    pages,
    totalLinesUsed,
    totalPages: pages.length,
    paragraphs,
  };
}
