import type { DocumentLayoutResult } from '../../src/core/layoutEngine';

/**
 * 光标换算的对照口径（和冻结的 1.0.2 参照实现比对时用）。
 *
 * 1.0.2 的 matchOffsetInLine 只看 cell.token，偏移落在悬挂标点（hangingTokens）上时
 * 匹配不到任何一格，一路走到末尾兜底，返回全文最后一格——长稿里就是从第 1 行跳到最后一页。
 * 1.0.3 起改为命中悬挂标点所在的那一格。
 *
 * 所以和参照实现逐偏移对照时，要先把「落在悬挂标点上的偏移」按新口径算出来，
 * 剩下的偏移仍旧一个字节一个字节地跟 v1.0.2 对齐。
 *
 * 这不是拿自己的答案给自己判卷：悬挂标点在哪个位置完全由 layoutDocument 决定，
 * 而 layoutDocument 有独立的逐字节基线（test/fixtures/layout-*.json）盯着，
 * 这里只是把「已经验证过的布局」翻译成「新口径下应有的光标位置」。
 */
export interface GridCoords {
  globalLineIndex: number;
  cellIndex: number;
}

interface HangingSpan {
  start: number;
  end: number;
  coords: GridCoords;
}

// 一个 layout 只建一次索引：个别对照测试会对同一份 layout 扫每一个偏移。
const indexCache = new WeakMap<DocumentLayoutResult, HangingSpan[]>();

function buildIndex(layout: DocumentLayoutResult): HangingSpan[] {
  const spans: HangingSpan[] = [];
  for (const page of layout.pages) {
    for (const line of page.lines) {
      for (const cell of line.cells) {
        for (const hanging of cell.hangingTokens) {
          spans.push({
            start: hanging.rawStart,
            end: hanging.rawEnd,
            coords: { globalLineIndex: line.globalLineIndex, cellIndex: cell.cellIndex },
          });
        }
      }
    }
  }
  spans.sort((a, b) => a.start - b.start);
  return spans;
}

/**
 * 偏移落在某个悬挂标点上时，返回它应当落到的格子；否则返回 undefined
 * （undefined 表示这一偏移该交给参照实现去判）。
 */
export function coordsOnHangingToken(
  layout: DocumentLayoutResult,
  rawOffset: number
): GridCoords | undefined {
  let spans = indexCache.get(layout);
  if (!spans) {
    spans = buildIndex(layout);
    indexCache.set(layout, spans);
  }
  // 悬挂标点数量很少（每行最多一两个），直接线性扫也够；用二分是为了 140 万字的对照测试。
  let lo = 0;
  let hi = spans.length - 1;
  let found = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (spans[mid].start <= rawOffset) {
      found = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  if (found < 0) return undefined;
  const span = spans[found];
  return rawOffset < span.end ? span.coords : undefined;
}
