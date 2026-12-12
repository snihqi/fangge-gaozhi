/**
 * 半开区间 [start, end) 的重叠判断。
 *
 * 稿纸里格子与匹配都是 `[起点, 终点)` 形式（终点不含），
 * 直接用 `>=` 比较端点会把「刚好结束在对方起点」的前一格算成重叠——查找高亮多带一格就是这么来的。
 */
export function rangesOverlap(
  aStart: number,
  aEnd: number,
  bStart: number,
  bEnd: number
): boolean {
  // 零宽区间（空格子 / 空匹配）不代表任何字符，一律不算重叠
  if (aEnd <= aStart || bEnd <= bStart) {
    return false;
  }
  return aStart < bEnd && aEnd > bStart;
}

/**
 * 在「按起点升序、互不重叠」的区间列表里，二分找第一个与 [start, end) 重叠的区间下标；没有返回 -1。
 * 查找高亮用：匹配可达数万处，逐格线性扫匹配列表会把长文卡死。
 */
export function firstOverlappingIndex(
  ranges: ReadonlyArray<{ start: number; end: number }>,
  start: number,
  end: number
): number {
  if (end <= start) return -1;
  // 找第一个 end > start 的区间（互不重叠且有序 → end 同样单调）
  let lo = 0;
  let hi = ranges.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (ranges[mid].end > start) hi = mid;
    else lo = mid + 1;
  }
  for (let i = lo; i < ranges.length && ranges[i].start < end; i++) {
    if (rangesOverlap(start, end, ranges[i].start, ranges[i].end)) return i;
  }
  return -1;
}
