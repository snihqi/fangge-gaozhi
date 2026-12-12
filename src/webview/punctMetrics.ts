/**
 * 竖排标点的运行时自校准
 *
 * 思路：不预设任何数值，让浏览器自己量。
 * 用 Canvas 的 `actualBoundingBox*` 取标点与参考汉字（「国」）的**墨迹包围盒中心**，
 * 两者相减即为需要平移的量（同一字体、同一字号、同一行高下，这个差值就是视觉偏差）。
 * 参考汉字在格内本来就被浏览器摆正，所以对齐到它 = 对齐到格心。
 *
 * 这样换字体、换字号、缩放都不需要重新调参。
 */

interface InkShift {
  dx: number;
  dy: number;
}

const REFERENCE_CHAR = '国';
const cache = new Map<string, InkShift | null>();
let canvasCtx: CanvasRenderingContext2D | null = null;

function getCtx(): CanvasRenderingContext2D | null {
  if (canvasCtx) return canvasCtx;
  if (typeof document === 'undefined') return null;
  const canvas = document.createElement('canvas');
  canvas.width = 8;
  canvas.height = 8;
  canvasCtx = canvas.getContext('2d');
  return canvasCtx;
}

/** 墨迹中心（相对文字原点，单位 px；y 向下为正） */
function inkCenter(ch: string, font: string): { x: number; y: number } | null {
  const ctx = getCtx();
  if (!ctx) return null;
  ctx.font = font;
  const m = ctx.measureText(ch);
  const left = m.actualBoundingBoxLeft ?? 0;
  const right = m.actualBoundingBoxRight ?? 0;
  const asc = m.actualBoundingBoxAscent ?? 0;
  const desc = m.actualBoundingBoxDescent ?? 0;
  if (left === 0 && right === 0 && asc === 0 && desc === 0) {
    return null;
  }
  return { x: (right - left) / 2, y: (desc - asc) / 2 };
}

/** 字体加载完成后调用：缓存里的位移可能是按回退字形量的，需要重新测 */
export function resetPunctInkCache(): void {
  cache.clear();
}

/** 该字符相对参考汉字需要的位移（px）；不需要则返回 null */
export function punctInkShift(ch: string, fontFamily: string, fontSizePx: number): InkShift | null {
  if (!ch || !Number.isFinite(fontSizePx) || fontSizePx <= 0) return null;
  const font = `${fontSizePx}px ${fontFamily}`;
  const key = `${ch}|${font}`;
  const hit = cache.get(key);
  if (hit !== undefined) return hit;

  const target = inkCenter(ch, font);
  const ref = inkCenter(REFERENCE_CHAR, font);
  const result =
    target && ref ? { dx: ref.x - target.x, dy: ref.y - target.y } : null;
  cache.set(key, result);
  return result;
}
