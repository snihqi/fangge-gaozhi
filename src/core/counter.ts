/**
 * Manuscript Character & Sheet Counter (文字数・原稿用紙換算枚数カウンター)
 * 统计稿件指标：实际字数、含空白字数、400 字稿纸换算页数、实际使用行数。
 */

import { layoutDocument } from './layoutEngine';

export interface ManuscriptStats {
  /** 去除空白与换行后的纯字数 */
  effectiveChars: number;
  /** 含空白（全角缩进等）、不含换行的字数 */
  charsWithSpaces: number;
  /** 400字詰め原稿用紙換算枚数（空白込み文字数 ÷ 400 の切り上げ） */
  sheets400: number;
  /** 実組版上の使用ページ数 */
  layoutPages: number;
  /** 実組版上の使用総行数 */
  layoutLines: number;
  /** 段落数 */
  paragraphCount: number;
}

const WHITESPACE_REGEX = /^[\s\u3000]+$/;

export function countManuscript(
  text: string,
  charsPerLine: number = 20,
  linesPerPage: number = 20
): ManuscriptStats {
  if (!text || text.length === 0) {
    return {
      effectiveChars: 0,
      charsWithSpaces: 0,
      sheets400: 0,
      layoutPages: 1,
      layoutLines: 0,
      paragraphCount: 0,
    };
  }

  const layout = layoutDocument(text, charsPerLine, linesPerPage);
  let effectiveChars = 0;
  let charsWithSpaces = 0;

  for (const para of layout.paragraphs) {
    for (const token of para.tokens) {
      charsWithSpaces += 1;
      if (!WHITESPACE_REGEX.test(token.char)) {
        effectiveChars += 1;
      }
    }
  }

  const sheets400 = charsWithSpaces === 0 ? 0 : Math.ceil(charsWithSpaces / 400);

  return {
    effectiveChars,
    charsWithSpaces,
    sheets400,
    layoutPages: layout.totalPages,
    layoutLines: layout.totalLinesUsed,
    paragraphCount: layout.paragraphs.length,
  };
}
