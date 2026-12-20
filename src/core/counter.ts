/**
 * Manuscript Character & Sheet Counter (文字数・原稿用紙換算枚数カウンター)
 * 统计稿件指标：实际字数、含空白字数、400 字稿纸换算页数、实际使用行数。
 */

import { layoutParagraph, normalizeGrid } from './layoutEngine';
import { parseDocument, parseParagraphRange } from './parser';
import { computeMinimalEdit } from './textDiff';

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

/**
 * JS 里 `\s` 等价的白名单（字符码点）。
 * 原来是对每个 token 跑 /^[\s\u3000]+$/，140 万字要跑 140 万次正则；
 * 这里按码点直接判，结果与正则口径逐码点一致。
 */
const WHITESPACE_CODES = new Set([
  0x09, 0x0a, 0x0b, 0x0c, 0x0d, 0x20, 0xa0, 0x1680, 0x2028, 0x2029, 0x202f, 0x205f, 0x3000, 0xfeff,
]);

function isWhitespaceCodePoint(cp: number): boolean {
  return WHITESPACE_CODES.has(cp) || (cp >= 0x2000 && cp <= 0x200a);
}

/**
 * 单遍扫描全文字数，不生成 token 对象。
 *
 * 口径与「按行切分后逐 token 计数」严格一致：
 * - 一个码点算一个字（代理对算一个）；
 * - `\n` 与 `\r\n` 不计数，孤立的 `\r` 照常计数（parseDocument 用 /\r?\n/ 切分，孤立 \r 会留在行内）；
 * - `\uFEFF`（BOM）不占格，与 parseLineToTokens 一样跳过。
 */
export function countChars(text: string): { effectiveChars: number; charsWithSpaces: number } {
  let effectiveChars = 0;
  let charsWithSpaces = 0;
  for (let i = 0; i < text.length; ) {
    const cp = text.codePointAt(i)!;
    if (cp === 0xfeff) {
      i += 1;
      continue;
    }
    if (cp === 0x0a) {
      i += 1;
      continue;
    }
    if (cp === 0x0d && text.charCodeAt(i + 1) === 0x0a) {
      i += 2;
      continue;
    }
    charsWithSpaces += 1;
    if (!isWhitespaceCodePoint(cp)) effectiveChars += 1;
    i += cp > 0xffff ? 2 : 1;
  }
  return { effectiveChars, charsWithSpaces };
}

/**
 * 段行数的增量计数器：只记「每段占几行」和段首偏移，**不保留任何格子/行对象**。
 *
 * 为什么这样够用：稿纸的总行数 = 各段行数之和，总页数 = ⌈总行数 / 每页行数⌉，
 * 段落数 = 段首个数。这三项都不需要格子内容，所以只要知道每段排几行就能算出全部统计。
 *
 * 一次按键只重排改动涉及的几段（与 IncrementalLayout 同一套定位规则），
 * 内存只有两个数字数组（20 万字的稿子约几 MB，而不是几十万个对象）。
 */
export class LineCounter {
  private text = '';
  /** 调用方传入的原始版式参数（判断版式是否变了） */
  private requestedCpl = Number.NaN;
  private requestedLpp = Number.NaN;
  /** 规整后的版式 */
  private cpl = 20;
  private lpp = 20;
  /** 每段段首偏移（严格递增） */
  private starts: number[] = [];
  /** 每段占几行 */
  private counts: number[] = [];
  private lines = 0;
  private effectiveChars = 0;
  private charsWithSpaces = 0;

  public count(
    text: string,
    charsPerLine: number = 20,
    linesPerPage: number = 20
  ): {
    layoutLines: number;
    layoutPages: number;
    paragraphCount: number;
    effectiveChars: number;
    charsWithSpaces: number;
  } {
    const sameGrid =
      Object.is(charsPerLine, this.requestedCpl) && Object.is(linesPerPage, this.requestedLpp);
    if (this.starts.length > 0 && sameGrid) {
      if (text === this.text) return this.result();
      const edit = computeMinimalEdit(this.text, text);
      if (edit && this.applyEdit(text, edit.start, edit.end, edit.start + edit.text.length)) {
        return this.result();
      }
    }
    this.rebuild(text, charsPerLine, linesPerPage);
    return this.result();
  }

  private result(): {
    layoutLines: number;
    layoutPages: number;
    paragraphCount: number;
    effectiveChars: number;
    charsWithSpaces: number;
  } {
    return {
      layoutLines: this.lines,
      layoutPages: Math.max(1, Math.ceil(this.lines / this.lpp)),
      paragraphCount: this.starts.length,
      effectiveChars: this.effectiveChars,
      charsWithSpaces: this.charsWithSpaces,
    };
  }

  /** 全量：解析全文，逐段只取行数（不保留行对象） */
  private rebuild(text: string, charsPerLine: number, linesPerPage: number): void {
    const grid = normalizeGrid(charsPerLine, linesPerPage);
    const paragraphs = parseDocument(text);
    const starts: number[] = [];
    const counts: number[] = [];
    let lines = 0;
    for (const para of paragraphs) {
      starts.push(para.rawLineStart);
      const n = layoutParagraph(para, grid.charsPerLine, 0).length;
      counts.push(n);
      lines += n;
    }
    const chars = countChars(text);
    this.effectiveChars = chars.effectiveChars;
    this.charsWithSpaces = chars.charsWithSpaces;
    this.text = text;
    this.requestedCpl = charsPerLine;
    this.requestedLpp = linesPerPage;
    this.cpl = grid.charsPerLine;
    this.lpp = grid.linesPerPage;
    this.starts = starts;
    this.counts = counts;
    this.lines = lines;
  }

  /** 最后一个段首 <= pos 的段落下标 */
  private paragraphAt(pos: number): number {
    const S = this.starts;
    let lo = 0;
    let hi = S.length - 1;
    let ans = 0;
    while (lo <= hi) {
      const mid = (lo + hi) >>> 1;
      if (S[mid] <= pos) {
        ans = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    return ans;
  }

  /** 旧文本的 [start, oldEnd) 换成了新文本的 [start, newEnd)。返回 false 表示放弃增量。 */
  private applyEdit(newText: string, start: number, oldEnd: number, newEnd: number): boolean {
    const S = this.starts;
    const C = this.counts;
    const delta = newEnd - oldEnd;

    const first = Math.max(0, this.paragraphAt(start) - 1);
    const last = Math.min(S.length - 1, this.paragraphAt(oldEnd) + 1);
    // 改动波及大半篇（整篇替换、整理全文）：直接全量
    if (S.length > 64 && (last - first + 1) * 2 > S.length) return false;

    const rangeStart = S[first];
    let rangeEnd: number;
    if (last === S.length - 1) {
      rangeEnd = newText.length;
    } else {
      const newline = S[last + 1] + delta - 1;
      if (newText.charCodeAt(newline) !== 10) return false;
      rangeEnd = newline;
      if (rangeEnd > rangeStart && newText.charCodeAt(rangeEnd - 1) === 13) rangeEnd--;
    }

    const paras = parseParagraphRange(newText, rangeStart, rangeEnd, first);
    const newStarts: number[] = [];
    const newCounts: number[] = [];
    let newSum = 0;
    for (const para of paras) {
      newStarts.push(para.rawLineStart);
      const n = layoutParagraph(para, this.cpl, 0).length;
      newCounts.push(n);
      newSum += n;
    }

    let oldSum = 0;
    for (let i = first; i <= last; i++) oldSum += C[i];

    // 尾段整体平移：段首偏移 +delta，行数不变
    const tailStarts: number[] = [];
    for (let i = last + 1; i < S.length; i++) tailStarts.push(S[i] + delta);

    const oldChars = countChars(this.text.slice(start, oldEnd));
    const newChars = countChars(newText.slice(start, newEnd));
    this.effectiveChars += newChars.effectiveChars - oldChars.effectiveChars;
    this.charsWithSpaces += newChars.charsWithSpaces - oldChars.charsWithSpaces;
    this.starts = S.slice(0, first).concat(newStarts, tailStarts);
    this.counts = C.slice(0, first).concat(newCounts, C.slice(last + 1));
    this.lines += newSum - oldSum;
    this.text = newText;
    return true;
  }
}

/**
 * 统计稿件指标。
 *
 * counter 可复用（StatusBarCounterProvider 就复用它）：同一份稿子连续统计时只重排改动的段落，
 * 140 万字从 1243ms 降到十毫秒级。不传则每次全量，结果完全相同。
 */
export function countManuscript(
  text: string,
  charsPerLine: number = 20,
  linesPerPage: number = 20,
  counter: LineCounter = new LineCounter()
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

  const layout = counter.count(text, charsPerLine, linesPerPage);
  const sheets400 = layout.charsWithSpaces === 0 ? 0 : Math.ceil(layout.charsWithSpaces / 400);

  return {
    effectiveChars: layout.effectiveChars,
    charsWithSpaces: layout.charsWithSpaces,
    sheets400,
    layoutPages: layout.layoutPages,
    layoutLines: layout.layoutLines,
    paragraphCount: layout.paragraphCount,
  };
}
