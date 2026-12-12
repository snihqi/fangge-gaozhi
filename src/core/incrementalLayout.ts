/**
 * 段落级增量排版。
 *
 * layoutDocument 每次都把全文重新解析、重新排版（140 万字约 300ms）。
 * 但一次按键通常只改动 1~2 个段落：段落之间互不影响——
 * 解析时对话引号深度按段清零（parseLineToTokens 的 initialDialogueDepth=0），
 * 行首/行尾禁则也只在段内生效——所以只需要：
 *
 *   1. 找出改动区间 [start, oldEnd)（computeMinimalEdit），定位它覆盖的段落。
 *      另向两侧各多扩一个段落：按推导并不需要（start 所在段之前的换行符、oldEnd 所在段之后的
 *      换行符都在未改动的前缀/后缀里），变异测试也证实去掉后结果不变；保留只是廉价的保险，
 *      代价是每次多排两段；
 *   2. 只对这几段重新解析（parseParagraphRange）、重新排行（layoutParagraph）；
 *   3. 之后的段落不重建对象，原地平移：字符偏移 +delta、段号 +paraDelta、行号 +lineDelta；
 *   4. 重新分页（paginate），末页空白行按新的全文长度重补。
 *
 * 结果与 layoutDocument(text, …) 完全相同（字段、数值、结构），由
 * test/core/incrementalLayout.test.ts 对照 54 份基线与 v1.0.2 参照实现的随机编辑逐字节验证。
 *
 * ⚠️ 原地平移意味着：update() 会修改上一次返回的布局里的对象。
 *    调用方只能持有「最新一次」的结果，不要把旧布局留着做比较。
 */

import { ParsedParagraph, parseParagraphRange } from './parser';
import {
  DocumentLayoutResult,
  GaozhiLine,
  layoutDocument,
  layoutParagraph,
  normalizeGrid,
  paginate,
  placeLine,
} from './layoutEngine';
import { computeMinimalEdit } from './textDiff';

export type IncrementalLayoutMode = 'cached' | 'full' | 'incremental';

export class IncrementalLayout {
  private text = '';
  /** 调用方传入的原始版式参数（用来判断版式是否变了） */
  private requestedCpl = Number.NaN;
  private requestedLpp = Number.NaN;
  /** 规整后的版式 */
  private cpl = 20;
  private lpp = 20;
  private paragraphs: ParsedParagraph[] = [];
  /** paraLines[i] = 第 i 段的全部行（与 result.pages 里的是同一批对象） */
  private paraLines: GaozhiLine[][] = [];
  private result: DocumentLayoutResult | undefined;

  /** 最近一次 update 走的路径（测试与基准用） */
  public lastMode: IncrementalLayoutMode = 'full';

  public update(text: string, charsPerLine: number, linesPerPage: number): DocumentLayoutResult {
    const sameGrid =
      Object.is(charsPerLine, this.requestedCpl) && Object.is(linesPerPage, this.requestedLpp);
    if (this.result && sameGrid) {
      if (text === this.text) {
        this.lastMode = 'cached';
        return this.result;
      }
      const edit = computeMinimalEdit(this.text, text);
      if (edit) {
        const done = this.applyEdit(text, edit.start, edit.end, edit.start + edit.text.length);
        if (done) return done;
      }
    }
    return this.rebuild(text, charsPerLine, linesPerPage);
  }

  /** 全量排版，并按段落把行分组，供后续增量使用 */
  private rebuild(text: string, charsPerLine: number, linesPerPage: number): DocumentLayoutResult {
    const result = layoutDocument(text, charsPerLine, linesPerPage);
    const grid = normalizeGrid(charsPerLine, linesPerPage);

    const paraLines: GaozhiLine[][] = result.paragraphs.map(() => []);
    let remaining = result.totalLinesUsed;
    outer: for (const page of result.pages) {
      for (const line of page.lines) {
        if (remaining-- <= 0) break outer;
        paraLines[line.paragraphIndex].push(line);
      }
    }

    this.text = text;
    this.requestedCpl = charsPerLine;
    this.requestedLpp = linesPerPage;
    this.cpl = grid.charsPerLine;
    this.lpp = grid.linesPerPage;
    this.paragraphs = result.paragraphs;
    this.paraLines = paraLines;
    this.result = result;
    this.lastMode = 'full';
    return result;
  }

  /** 最后一个 rawLineStart <= pos 的段落下标 */
  private paragraphAt(pos: number): number {
    const P = this.paragraphs;
    let lo = 0;
    let hi = P.length - 1;
    let ans = 0;
    while (lo <= hi) {
      const mid = (lo + hi) >>> 1;
      if (P[mid].rawLineStart <= pos) {
        ans = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    return ans;
  }

  /**
   * 旧文本的 [start, oldEnd) 被换成了新文本的 [start, newEnd)。
   * 返回 undefined 表示放弃增量（由调用方走全量），只在不变量被破坏时发生。
   */
  private applyEdit(
    newText: string,
    start: number,
    oldEnd: number,
    newEnd: number
  ): DocumentLayoutResult | undefined {
    const P = this.paragraphs;
    const PL = this.paraLines;
    const delta = newEnd - oldEnd;

    const first = Math.max(0, this.paragraphAt(start) - 1);
    const last = Math.min(P.length - 1, this.paragraphAt(oldEnd) + 1);

    // 大稿里改动波及大半篇（整篇替换、整理全文等）：直接全量，省得平移。
    // 小稿（≤64 段）不走这条捷径——增量本来就便宜，也让随机对照测试真正覆盖增量路径。
    if (P.length > 64 && (last - first + 1) * 2 > P.length) return undefined;

    // 新文本里要重新解析的区间 [rangeStart, rangeEnd)：从 first 段段首到 last 段段尾（不含换行符）。
    // first 段段首 <= start，位于未改动的前缀里，新旧坐标相同。
    const rangeStart = P[first].rawLineStart;
    let rangeEnd: number;
    if (last === P.length - 1) {
      rangeEnd = newText.length;
    } else {
      // last+1 段段首前一位是换行符 \n，它位于未改动的后缀里（位置 >= oldEnd），新旧内容相同；
      // 万一不是（不变量被破坏），放弃增量走全量
      const newline = P[last + 1].rawLineStart + delta - 1;
      if (newText.charCodeAt(newline) !== 10) return undefined;
      rangeEnd = newline;
      // 与全量解析的 split(/\r?\n/) 保持一致：紧贴 \n 的一个 \r 属于换行符
      if (rangeEnd > rangeStart && newText.charCodeAt(rangeEnd - 1) === 13) rangeEnd--;
    }

    const newParas = parseParagraphRange(newText, rangeStart, rangeEnd, first);

    const firstLine = PL[first][0].globalLineIndex;
    let nextLine = firstLine;
    const newParaLines: GaozhiLine[][] = [];
    for (const para of newParas) {
      const placed = layoutParagraph(para, this.cpl, nextLine).map((raw) => placeLine(raw, this.lpp));
      newParaLines.push(placed);
      nextLine += placed.length;
    }

    let oldLineCount = 0;
    for (let i = first; i <= last; i++) oldLineCount += PL[i].length;
    const lineDelta = nextLine - firstLine - oldLineCount;
    const paraDelta = newParas.length - (last - first + 1);

    if (delta !== 0 || paraDelta !== 0 || lineDelta !== 0) {
      this.shiftTail(last + 1, delta, paraDelta, lineDelta);
    }

    this.paragraphs = P.slice(0, first).concat(newParas, P.slice(last + 1));
    this.paraLines = PL.slice(0, first).concat(newParaLines, PL.slice(last + 1));

    const lines: GaozhiLine[] = [];
    for (const group of this.paraLines) {
      for (let k = 0; k < group.length; k++) lines.push(group[k]);
    }
    const pages = paginate(lines, this.cpl, this.lpp, newText.length);

    this.text = newText;
    this.result = {
      pages,
      totalLinesUsed: lines.length,
      totalPages: pages.length,
      paragraphs: this.paragraphs,
    };
    this.lastMode = 'incremental';
    return this.result;
  }

  /** 第 from 段起（旧下标）全部原地平移：偏移 +delta、段号 +paraDelta、全局行号 +lineDelta */
  private shiftTail(from: number, delta: number, paraDelta: number, lineDelta: number): void {
    const P = this.paragraphs;
    const PL = this.paraLines;
    const lpp = this.lpp;
    for (let i = from; i < P.length; i++) {
      const para = P[i];
      if (delta !== 0) {
        para.rawLineStart += delta;
        para.rawLineEnd += delta;
        // 段落的 tokens 与格子里的 token / hangingTokens 是同一批对象，只在这里平移一次
        const tokens = para.tokens;
        for (let k = 0; k < tokens.length; k++) {
          tokens[k].rawStart += delta;
          tokens[k].rawEnd += delta;
        }
      }
      if (paraDelta !== 0) para.paragraphIndex += paraDelta;

      const lines = PL[i];
      for (let j = 0; j < lines.length; j++) {
        const line = lines[j];
        if (delta !== 0) {
          line.lineStartRawOffset += delta;
          line.lineEndRawOffset += delta;
          const cells = line.cells;
          for (let c = 0; c < cells.length; c++) cells[c].targetRawOffset += delta;
        }
        if (paraDelta !== 0) line.paragraphIndex += paraDelta;
        if (lineDelta !== 0) {
          const g = line.globalLineIndex + lineDelta;
          line.globalLineIndex = g;
          line.pageIndex = Math.floor(g / lpp);
          line.lineIndexInPage = g % lpp;
        }
      }
    }
  }
}
