/**
 * Cursor Navigation, Multi-Cell Selection & Direct Input Logic
 * (カーソル位置計算・複数マス範囲選択・直接入力編集ロジック)
 */

import { GridCellToken } from './parser';
import { DocumentLayoutResult } from './layoutEngine';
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
  const allLines = layout.pages.flatMap((p) => p.lines);
  const selectedTokens: GridCellToken[] = [];

  for (let l = start.globalLineIndex; l <= end.globalLineIndex; l++) {
    const line = allLines[l];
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
  const lastTok = selectedTokens[selectedTokens.length - 1];

  const rawStart = firstTok.rawStart;
  const rawEnd = lastTok.rawEnd;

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
  const allLines = layout.pages.flatMap((p) => p.lines);
  let focus: GridCursorCoords | undefined;

  for (const line of allLines) {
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
  const allLines = layout.pages.flatMap((p) => p.lines);
  if (allLines.length === 0) {
    return { globalLineIndex: 0, cellIndex: 0 };
  }

  for (const line of allLines) {
    if (line.paragraphIndex === -1) {
      continue;
    }

    for (const cell of line.cells) {
      if (cell.token) {
        if (rawOffset >= cell.token.rawStart && rawOffset < cell.token.rawEnd) {
          return {
            globalLineIndex: line.globalLineIndex,
            cellIndex: cell.cellIndex,
          };
        }
      } else {
        if (line.isParagraphEnd && rawOffset === line.lineEndRawOffset) {
          return {
            globalLineIndex: line.globalLineIndex,
            cellIndex: cell.cellIndex,
          };
        }
        break;
      }
    }

    if (line.isParagraphEnd && rawOffset === line.lineEndRawOffset) {
      return {
        globalLineIndex: line.globalLineIndex,
        cellIndex: line.cells.length - 1,
      };
    }
  }

  const lastUsedIdx = Math.max(0, layout.totalLinesUsed - 1);
  const lastLine = allLines[lastUsedIdx] ?? allLines[0];
  const firstEmptyCell = lastLine.cells.find((c) => c.token === null);
  return {
    globalLineIndex: lastLine.globalLineIndex,
    cellIndex: firstEmptyCell ? firstEmptyCell.cellIndex : lastLine.cells.length - 1,
  };
}

/**
 * 原稿用紙上の (globalLineIndex, cellIndex) から rawOffset を求める
 */
export function gridCoordsToRawOffset(
  layout: DocumentLayoutResult,
  coords: GridCursorCoords
): number {
  const allLines = layout.pages.flatMap((p) => p.lines);
  const clampedLineIdx = Math.max(0, Math.min(allLines.length - 1, coords.globalLineIndex));
  const line = allLines[clampedLineIdx];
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
 * 矢印キー入力を 書字方向 (vertical-rl / horizontal-tb) に応じた論理移動に変換する
 */
export function moveCursorByKey(
  layout: DocumentLayoutResult,
  currentCoords: GridCursorCoords,
  key: 'ArrowUp' | 'ArrowDown' | 'ArrowLeft' | 'ArrowRight',
  writingMode: WritingMode
): GridCursorCoords {
  const allLines = layout.pages.flatMap((p) => p.lines);
  const maxLine = Math.max(0, layout.totalLinesUsed - 1);
  const charsPerLine = allLines[0]?.cells.length ?? 20;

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
    const currentLine = allLines[globalLineIndex];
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
        const prevLine = allLines[globalLineIndex];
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
    const targetLine = allLines[globalLineIndex];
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

  // 空稿的第一行也补上段首缩进（否则新建文档要先按一次回车才有缩进）
  const hasNoContent = text.replace(/[\s　]/g, '').length === 0;
  const needsFirstLineIndent =
    autoIndent &&
    hasNoContent &&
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
  const indent = autoIndent && !shiftKey ? `\n${PARAGRAPH_INDENT}` : '\n';
  return insertTextAtOffset(text, rawOffset, indent, false);
}

/**
 * Backspace による1単位削除処理（サロゲートペア対応）
 */
export function deleteBackwardAtOffset(
  text: string,
  rawOffset: number
): { newText: string; newOffset: number } {
  if (rawOffset <= 0 || text.length === 0) {
    return { newText: text, newOffset: 0 };
  }
  const safeOffset = Math.min(text.length, rawOffset);
  const before = Array.from(text.slice(0, safeOffset));
  before.pop();
  const newBefore = before.join('');
  const after = text.slice(safeOffset);
  return {
    newText: newBefore + after,
    newOffset: newBefore.length,
  };
}

/**
 * Delete キーによる後方1単位削除処理（サロゲートペア対応）
 */
export function deleteForwardAtOffset(
  text: string,
  rawOffset: number
): { newText: string; newOffset: number } {
  if (rawOffset >= text.length || text.length === 0) {
    return { newText: text, newOffset: rawOffset };
  }
  const safeOffset = Math.max(0, rawOffset);
  const before = text.slice(0, safeOffset);
  const afterChars = Array.from(text.slice(safeOffset));
  afterChars.shift();
  return {
    newText: before + afterChars.join(''),
    newOffset: safeOffset,
  };
}
