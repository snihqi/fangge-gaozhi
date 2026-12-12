/**
 * ⚠️ 冻结的参照实现：v1.0.2 原文件（git show v1.0.2:src/core/cursorLogic.ts），只改了 import 路径。
 * 用途：增量排版 / 光标换算的随机对照测试以它为准。不许修改；要改排版规则须先与用户确认并另立参照。
 */
/**
 * Cursor Navigation, Multi-Cell Selection & Direct Input Logic
 * (カーソル位置計算・複数マス範囲選択・直接入力編集ロジック)
 */

import { GridCellToken } from './parser.v102';
import { DocumentLayoutResult, GaozhiCell, GaozhiLine, iterLines, lineAt, lineSlotCount } from './layoutEngine.v102';
import { WritingMode } from '../../src/core/theme';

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

  for (const line of iterLines(layout)) {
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
  const lastLine = lineAt(layout, lastUsedIdx) ?? lineAt(layout, 0)!;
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
