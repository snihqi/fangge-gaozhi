/**
 * Cursor Navigation, Multi-Cell Selection & Direct Input Logic
 * (カーソル位置計算・複数マス範囲選択・直接入力編集ロジック)
 */

import { GridCellToken } from './parser';
import { DocumentLayoutResult, GaozhiCell, GaozhiLine, iterLines, lineAt, lineSlotCount } from './layoutEngine';
import { WritingMode } from './theme';

export interface GridCursorCoords {
  globalLineIndex: number;
  cellIndex: number;
}

export interface SelectedRangeInfo {
  hasMultiSelection: boolean;
  rawStart: number;
  rawEnd: number;
  tokens: GridCellToken[];
}

/**
 * 2つのセル座標の前後関係を比較する (-1: a < b, 0: a == b, 1: a > b)
 */
export function compareGridCoords(a: GridCursorCoords, b: GridCursorCoords): number {
  if (a.globalLineIndex !== b.globalLineIndex) {
    return a.globalLineIndex < b.globalLineIndex ? -1 : 1;
  }
  if (a.cellIndex !== b.cellIndex) {
    return a.cellIndex < b.cellIndex ? -1 : 1;
  }
  return 0;
}

/**
 * アンカー座標とフォーカス座標を正規化し、先頭 (start) と末尾 (end) を返す
 */
export function normalizeSelectionCoords(
  anchor: GridCursorCoords | null,
  focus: GridCursorCoords
): { start: GridCursorCoords; end: GridCursorCoords } {
  if (!anchor || compareGridCoords(anchor, focus) === 0) {
    return { start: focus, end: focus };
  }
  return compareGridCoords(anchor, focus) <= 0
    ? { start: anchor, end: focus }
    : { start: focus, end: anchor };
}

/**
 * 指定セルが選択範囲内に含まれるか判定する
 */
export function isCellInSelection(
  cellCoords: GridCursorCoords,
  anchor: GridCursorCoords | null,
  focus: GridCursorCoords
): boolean {
  const { start, end } = normalizeSelectionCoords(anchor, focus);
  return (
    compareGridCoords(cellCoords, start) >= 0 &&
    compareGridCoords(cellCoords, end) <= 0
  );
}

/**
 * 現在の選択範囲（単一マスまたは複数マス）から対象トークン・親文字・rawオフセット範囲を取得する
 */
export function getSelectedRangeInfo(
  layout: DocumentLayoutResult,
  text: string,
  anchor: GridCursorCoords | null,
  focus: GridCursorCoords
): SelectedRangeInfo {
  const { start, end } = normalizeSelectionCoords(anchor, focus);
  const selectedTokens: GridCellToken[] = [];
  // 选区末端的文字偏移。悬挂标点与所在格同居、屏幕上整格都被高亮，所以末格带着悬挂标点时
  // 终点要算到悬挂标点之后；只取格子里的主字会漏掉它——全选后删除会留下末尾那个标点，
  // 复制/剪切整行会少一个标点，状态栏「选中 N 字」也少算。
  let lastEnd = -1;

  for (let l = start.globalLineIndex; l <= end.globalLineIndex; l++) {
    const line = lineAt(layout, l);
    if (!line || line.paragraphIndex === -1) {
      continue;
    }
    const cStart = l === start.globalLineIndex ? start.cellIndex : 0;
    const cEnd =
      l === end.globalLineIndex ? end.cellIndex : line.cells.length - 1;

    for (let c = cStart; c <= cEnd; c++) {
      const cell = line.cells[c];
      if (cell?.token) {
        selectedTokens.push(cell.token);
        const hang = cell.hangingTokens;
        lastEnd = hang.length > 0 ? hang[hang.length - 1].rawEnd : cell.token.rawEnd;
      }
    }
  }

  const hasMultiSelection = compareGridCoords(start, end) !== 0;

  if (selectedTokens.length === 0) {
    const offset = gridCoordsToRawOffset(layout, start);
    return {
      hasMultiSelection: false,
      rawStart: offset,
      rawEnd: offset,
      tokens: [],
    };
  }

  const firstTok = selectedTokens[0];

  let rawStart = firstTok.rawStart;
  let rawEnd = lastEnd;

  // 选区从第 1 格起（= 全选）时，把文首的空行、文末的换行也一并算进来。
  // 原来全选取到「最后一个有字的格子」，于是 "他沿着河岸走。\n" 全选后删掉还剩一个 "\n"，
  // 全选粘贴新稿也会留下几行空行。文首/文末的空白本来就属于「整篇」，不是正文。
  if (start.globalLineIndex === 0 && start.cellIndex === 0) {
    if (text.slice(0, rawStart).trim() === '') rawStart = 0;
    if (text.slice(rawEnd).trim() === '') rawEnd = text.length;
  }

  return {
    hasMultiSelection,
    rawStart: Math.max(0, Math.min(text.length, rawStart)),
    rawEnd: Math.max(0, Math.min(text.length, rawEnd)),
    tokens: selectedTokens,
  };
}

/**
 * 全选（Cmd/Ctrl+A）时使用的锚点与焦点坐标：从第 1 行第 1 格到最后一个有字的格子。
 * 稿件全空时返回 undefined。
 */
export function getSelectAllCoords(
  layout: DocumentLayoutResult
): { anchor: GridCursorCoords; focus: GridCursorCoords } | undefined {
  let focus: GridCursorCoords | undefined;

  for (const line of iterLines(layout)) {
    if (line.paragraphIndex === -1) {
      continue;
    }
    const filled = line.cells.filter((c) => c.token !== null).length;
    if (filled > 0) {
      focus = { globalLineIndex: line.globalLineIndex, cellIndex: filled - 1 };
    }
  }

  return focus ? { anchor: { globalLineIndex: 0, cellIndex: 0 }, focus } : undefined;
}

/**
 * rawOffset（プレーンテキスト内の文字位置）から原稿用紙上の (globalLineIndex, cellIndex) を求める
 */
export function rawOffsetToGridCoords(
  layout: DocumentLayoutResult,
  rawOffset: number
): GridCursorCoords {
  if (lineSlotCount(layout) === 0) {
    return { globalLineIndex: 0, cellIndex: 0 };
  }

  // 原来从第一行线性扫到命中为止，140 万字光标在文末时要扫 8 万行（十几到几十 ms）。
  // 段落行（下标 < totalLinesUsed）的 lineStartRawOffset 严格递增，且一行只可能命中
  // [lineStart, 下一行 lineStart) 内的偏移，所以「最后一个 lineStart <= rawOffset 的行」
  // 是唯一可能命中的行：二分找到它，只检查它一行。都不命中则与原来一样走末尾兜底。
  // 除「偏移落在悬挂标点上」（见 matchOffsetInLine，1.0.3 有意改为命中所在格）外，
  // 语义与 v1.0.2 逐偏移一致，由 test/core/referenceParity.test.ts 对照参照实现验证。
  let lo = 0;
  let hi = layout.totalLinesUsed - 1;
  let candidate = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    if (lineAt(layout, mid)!.lineStartRawOffset <= rawOffset) {
      candidate = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  if (candidate >= 0) {
    const hit = matchOffsetInLine(lineAt(layout, candidate)!, rawOffset);
    if (hit) return hit;
  }

  const lastUsedIdx = Math.max(0, layout.totalLinesUsed - 1);
  const lastLine = lineAt(layout, lastUsedIdx) ?? lineAt(layout, 0)!;
  const firstEmptyCell = lastLine.cells.find((c) => c.token === null);
  return {
    globalLineIndex: lastLine.globalLineIndex,
    cellIndex: firstEmptyCell ? firstEmptyCell.cellIndex : lastLine.cells.length - 1,
  };
}

/**
 * 单行内的命中判断（原线性扫描里每一行做的事，逻辑原样搬出）。
 *
 * 悬挂标点（hangingTokens）与所在格同居：偏移落在悬挂标点上时，光标停在该格。
 * 1.0.2 不处理这种情况，会一路走到末尾兜底——在 140 万字的稿子里就是从第 1 行跳到最后一页。
 * 这个场景很常见：一行写满 20 字后，行末的句号/逗号被挤成悬挂，光标正好落在它上面
 * （打完第 20 个字、或从右侧按左方向键都会）。这里是有意修正 1.0.2 的行为。
 */
function matchOffsetInLine(line: GaozhiLine, rawOffset: number): GridCursorCoords | null {
  if (line.paragraphIndex === -1) {
    return null;
  }
  for (const cell of line.cells) {
    if (cell.token) {
      if (rawOffset >= cell.token.rawStart && rawOffset < cell.token.rawEnd) {
        return { globalLineIndex: line.globalLineIndex, cellIndex: cell.cellIndex };
      }
      for (const hanging of cell.hangingTokens) {
        if (rawOffset >= hanging.rawStart && rawOffset < hanging.rawEnd) {
          return { globalLineIndex: line.globalLineIndex, cellIndex: cell.cellIndex };
        }
      }
    } else {
      if (line.isParagraphEnd && rawOffset === line.lineEndRawOffset) {
        return { globalLineIndex: line.globalLineIndex, cellIndex: cell.cellIndex };
      }
      break;
    }
  }
  if (line.isParagraphEnd && rawOffset === line.lineEndRawOffset) {
    return { globalLineIndex: line.globalLineIndex, cellIndex: line.cells.length - 1 };
  }
  return null;
}

/**
 * 原稿用紙上の (globalLineIndex, cellIndex) から rawOffset を求める
 */
export function gridCoordsToRawOffset(
  layout: DocumentLayoutResult,
  coords: GridCursorCoords
): number {
  const clampedLineIdx = Math.max(0, Math.min(lineSlotCount(layout) - 1, coords.globalLineIndex));
  const line = lineAt(layout, clampedLineIdx);
  if (!line || line.paragraphIndex === -1) {
    const lastPara = layout.paragraphs[layout.paragraphs.length - 1];
    return lastPara ? lastPara.rawLineEnd : 0;
  }

  const clampedCellIdx = Math.max(0, Math.min(line.cells.length - 1, coords.cellIndex));
  const cell = line.cells[clampedCellIdx];
  if (cell.token) {
    return cell.token.rawStart;
  }
  return line.lineEndRawOffset;
}

/**
 * クリックしたマスに置く raw オフセットを決める。
 * after=false（マスの前半分をクリック）→ その文字の「前」、after=true（後半分）→「後ろ」。
 * 一文字入ったマスをクリックしたとき常に「前」に置いていたため、行末の最後の一文字を
 * クリックして打つと、その文字が次行へ押し出されていた。
 */
export function clickOffsetForCell(
  cell: GaozhiCell,
  line: GaozhiLine,
  after: boolean,
  textLength: number
): number {
  if (cell.token) {
    if (!after) {
      return cell.token.rawStart;
    }
    // ぶら下げ句読点はこのマスに同居しているので、「後ろ」はぶら下げの末尾
    const hang = cell.hangingTokens[cell.hangingTokens.length - 1];
    return hang ? hang.rawEnd : cell.token.rawEnd;
  }
  // 空マス：未入力の余白行なら文末、段落末なら段落末
  if (line.paragraphIndex === -1) {
    return textLength;
  }
  return line.lineEndRawOffset;
}

/**
 * 矢印キー入力を 書字方向 (vertical-rl / horizontal-tb) に応じた論理移動に変換する
 */
export function moveCursorByKey(
  layout: DocumentLayoutResult,
  currentCoords: GridCursorCoords,
  key: 'ArrowUp' | 'ArrowDown' | 'ArrowLeft' | 'ArrowRight',
  writingMode: WritingMode
): GridCursorCoords {
  // 移動できるのは「実際に書いた行」ではなく「原稿用紙に描かれている行」すべて。
  // totalLinesUsed - 1 で止めていたため、最後の行の末マスで方向キーが効かず、
  // 下の空白行へ進めなかった（マウスでクリックしないと続きが書けない）。
  const maxLine = Math.max(0, lineSlotCount(layout) - 1);
  const charsPerLine = lineAt(layout, 0)?.cells.length ?? 20;

  let { globalLineIndex, cellIndex } = currentCoords;

  let deltaLine = 0;
  let deltaCell = 0;

  if (writingMode === 'vertical-rl') {
    if (key === 'ArrowDown') deltaCell = 1;
    else if (key === 'ArrowUp') deltaCell = -1;
    else if (key === 'ArrowLeft') deltaLine = 1;
    else if (key === 'ArrowRight') deltaLine = -1;
  } else {
    if (key === 'ArrowRight') deltaCell = 1;
    else if (key === 'ArrowLeft') deltaCell = -1;
    else if (key === 'ArrowDown') deltaLine = 1;
    else if (key === 'ArrowUp') deltaLine = -1;
  }

  if (deltaCell !== 0) {
    const nextCell = cellIndex + deltaCell;
    const currentLine = lineAt(layout, globalLineIndex);
    const occupiedCount = currentLine
      ? currentLine.cells.filter((c) => c.token !== null).length
      : 0;
    const maxCellInCurrentLine = Math.min(charsPerLine - 1, occupiedCount);

    if (deltaCell > 0) {
      if (nextCell <= maxCellInCurrentLine) {
        cellIndex = nextCell;
      } else if (globalLineIndex < maxLine) {
        globalLineIndex += 1;
        cellIndex = 0;
      }
    } else {
      if (nextCell >= 0) {
        cellIndex = nextCell;
      } else if (globalLineIndex > 0) {
        globalLineIndex -= 1;
        const prevLine = lineAt(layout, globalLineIndex);
        const prevOccupied = prevLine
          ? prevLine.cells.filter((c) => c.token !== null).length
          : 0;
        cellIndex = Math.min(charsPerLine - 1, prevOccupied);
      }
    }
  }

  if (deltaLine !== 0) {
    const nextLineIdx = Math.max(0, Math.min(maxLine, globalLineIndex + deltaLine));
    globalLineIndex = nextLineIdx;
    const targetLine = lineAt(layout, globalLineIndex);
    const occupiedCount = targetLine
      ? targetLine.cells.filter((c) => c.token !== null).length
      : 0;
    cellIndex = Math.min(cellIndex, Math.min(charsPerLine - 1, occupiedCount));
  }

  return { globalLineIndex, cellIndex };
}

/**
 * テキスト挿入（そのまま挿入する）
 */
export function insertTextAtOffset(
  text: string,
  rawOffset: number,
  inserted: string,
  autoIndent: boolean
): { newText: string; newOffset: number } {
  const safeOffset = Math.max(0, Math.min(text.length, rawOffset));

  // 段首缩进只在「当前行完全空白」时补。
  // 必须按行判断，不能看整篇是否为空：打完一个字再删掉，行里还留着「　　」，
  // 若按「整篇无内容」判断就会再补一次，越打越往右（4 格、6 格……）。
  const prevNewline = safeOffset > 0 ? text.lastIndexOf('\n', safeOffset - 1) : -1;
  const lineStart = prevNewline + 1;
  const rawLineEnd = text.indexOf('\n', safeOffset);
  const lineEnd = rawLineEnd === -1 ? text.length : rawLineEnd;
  const lineText = text.slice(lineStart, lineEnd);
  // 只有「整行没有任何字符」或「整行是空白但还没带段首缩进」时才补
  const lineIsBlank = lineText.length === 0 || (lineText.trim() === '' && !lineText.startsWith(PARAGRAPH_INDENT));
  const caretAtLineStart = safeOffset === lineStart;
  const caretAtEmptyLine = lineIsBlank && caretAtLineStart;
  const needsFirstLineIndent =
    autoIndent &&
    caretAtEmptyLine &&
    inserted.length > 0 &&
    !inserted.includes('\n') &&
    !/^[\s　]/.test(inserted);

  const prefix = needsFirstLineIndent ? PARAGRAPH_INDENT : '';
  const before = text.slice(0, safeOffset);
  const after = text.slice(safeOffset);
  const newText = before + prefix + inserted + after;
  return {
    newText,
    newOffset: safeOffset + prefix.length + inserted.length,
  };
}

/**
 * 改行（Enter）処理。autoIndent 有効時は次段落の行頭に全角空格（2 格）を自動挿入する。
 * 现代汉语规范：每段首行缩进两个字符，对话段落同样缩进。
 */
export const PARAGRAPH_INDENT = '　　';

export function insertNewlineAtOffset(
  text: string,
  rawOffset: number,
  autoIndent: boolean,
  shiftKey: boolean = false
): { newText: string; newOffset: number } {
  const offset = Math.max(0, Math.min(text.length, rawOffset));
  // 光标右边紧跟着的就是这行原有的缩进（行首回车、或点在缩进后面回车）：
  // 再补一串就变成四个空格。作者的缩进是手打的，缩进只该有一份。
  const followedByIndent = /^[ \t　]{2}/.test(text.slice(offset, offset + 2));
  const indent = autoIndent && !shiftKey && !followedByIndent ? `\n${PARAGRAPH_INDENT}` : '\n';
  return insertTextAtOffset(text, rawOffset, indent, false);
}

/** 光标左侧一个字符（码点）的起点：安全地跨过代理对，不复制整段文本 */
function codepointStartAt(text: string, offset: number): number {
  if (offset <= 0) return 0;
  const low = text.charCodeAt(offset - 1);
  // 低位代理前面紧跟高位代理 → 这是一个代理对，整个删掉（2 个码元）
  if (low >= 0xdc00 && low <= 0xdfff && offset >= 2) {
    const high = text.charCodeAt(offset - 2);
    if (high >= 0xd800 && high <= 0xdbff) return offset - 2;
  }
  return offset - 1;
}

/** 光标右侧一个字符（码点）的终点：同理 */
function codepointEndAt(text: string, offset: number): number {
  if (offset >= text.length) return text.length;
  const high = text.charCodeAt(offset);
  if (high >= 0xd800 && high <= 0xdbff && offset + 1 < text.length) {
    const low = text.charCodeAt(offset + 1);
    if (low >= 0xdc00 && low <= 0xdfff) return offset + 2;
  }
  return offset + 1;
}

/**
 * 退格：删掉光标左侧一个字（码点）。
 * 原来用 Array.from(text.slice(0, offset)) 再 pop，等于给整段前缀建一个数组：
 * 140 万字时光标在末尾按一次退格要 70~100ms，现在只读两个码元。
 */
export function deleteBackwardAtOffset(
  text: string,
  rawOffset: number
): { newText: string; newOffset: number } {
  if (rawOffset <= 0 || text.length === 0) {
    return { newText: text, newOffset: 0 };
  }
  const safeOffset = Math.min(text.length, rawOffset);
  const cut = codepointStartAt(text, safeOffset);
  return {
    newText: text.slice(0, cut) + text.slice(safeOffset),
    newOffset: cut,
  };
}

/**
 * Delete キーによる後方1単位削除処理（サロゲートペア対応）
 * 同上：不再把光标之后的整段文本摊成数组。
 */
export function deleteForwardAtOffset(
  text: string,
  rawOffset: number
): { newText: string; newOffset: number } {
  if (rawOffset >= text.length || text.length === 0) {
    return { newText: text, newOffset: rawOffset };
  }
  const safeOffset = Math.max(0, rawOffset);
  const end = codepointEndAt(text, safeOffset);
  return {
    newText: text.slice(0, safeOffset) + text.slice(end),
    newOffset: safeOffset,
  };
}
