/**
 * ⚠️ 冻结的参照实现：v1.0.2 原文件（git show v1.0.2:src/core/layoutEngine.ts），只改了 import 路径。
 * 用途：增量排版 / 光标换算的随机对照测试以它为准。不许修改；要改排版规则须先与用户确认并另立参照。
 */
/**
 * Gaozhi Layout Engine（稿纸格子排版・中文标点禁则引擎）
 * 把 token 序列排入「每行 N 格 × 每页 M 行」的稿纸网格，并按《标点符号用法》(GB/T 15834) 的
 * 避头尾规则处理行首、行末标点：行首禁则字符悬挂在上一行末格，行尾禁则字符回退到下一行行首。
 */

import { GridCellToken, ParsedParagraph, parseDocument } from './parser.v102';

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
  let tokenIdx = 0;
  let currentGlobalLine = startingGlobalLineIndex;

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

    const lineTokens = tokens.slice(tokenIdx, tokenIdx + take);
    tokenIdx += lineTokens.length;

    const cells: GaozhiCell[] = [];
    for (let c = 0; c < charsPerLine; c++) {
      const tok = lineTokens[c] ?? null;
      cells.push({
        cellIndex: c,
        token: tok,
        hangingTokens: [],
        targetRawOffset: tok ? tok.rawStart : rawLineEnd,
      });
    }

    // 单个行首禁则标点悬挂到格外（不占格、不挤压末字）
    if (hangCount === 1 && tokenIdx < tokens.length) {
      cells[charsPerLine - 1].hangingTokens.push(tokens[tokenIdx]);
      tokenIdx++;
    }

    const firstToken = lineTokens[0];
    const lastCellWithToken = cells[lineTokens.length - 1];
    const lastHanging =
      lastCellWithToken.hangingTokens[lastCellWithToken.hangingTokens.length - 1];
    const lineEndOffset = lastHanging
      ? lastHanging.rawEnd
      : lastCellWithToken.token
        ? lastCellWithToken.token.rawEnd
        : rawLineEnd;

    lines.push({
      globalLineIndex: currentGlobalLine++,
      paragraphIndex,
      isParagraphEnd: tokenIdx >= tokens.length,
      lineStartRawOffset: firstToken ? firstToken.rawStart : rawLineStart,
      lineEndRawOffset: lineEndOffset,
      cells,
    });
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

/**
 * ドキュメント全体を原稿用紙のページ（charsPerLine × linesPerPage）に割り付ける
 */
export function layoutDocument(
  text: string,
  charsPerLine: number = 20,
  linesPerPage: number = 20
): DocumentLayoutResult {
  const safeCharsPerLine = Math.max(5, Math.min(100, Math.floor(charsPerLine || 20)));
  const safeLinesPerPage = Math.max(4, Math.min(100, Math.floor(linesPerPage || 20)));

  const paragraphs = parseDocument(text);
  const rawLines: Omit<GaozhiLine, 'pageIndex' | 'lineIndexInPage'>[] = [];

  for (const para of paragraphs) {
    const paraLines = layoutParagraph(para, safeCharsPerLine, rawLines.length);
    rawLines.push(...paraLines);
  }

  const totalLinesUsed = rawLines.length;
  const totalPages = Math.max(1, Math.ceil(totalLinesUsed / safeLinesPerPage));
  const pages: GaozhiPageLayout[] = [];
  const docEndOffset = text.length;

  for (let p = 0; p < totalPages; p++) {
    const pageLines: GaozhiLine[] = [];
    for (let l = 0; l < safeLinesPerPage; l++) {
      const globalIdx = p * safeLinesPerPage + l;
      const existing = rawLines[globalIdx];
      if (existing) {
        pageLines.push({
          ...existing,
          pageIndex: p,
          lineIndexInPage: l,
        });
      } else {
        // 未入力の余白行（原稿用紙の空マスとして常時描画する）
        const emptyCells: GaozhiCell[] = [];
        for (let c = 0; c < safeCharsPerLine; c++) {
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

  return {
    pages,
    totalLinesUsed,
    totalPages,
    paragraphs,
  };
}
