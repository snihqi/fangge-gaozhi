/**
 * 版式变化（换书写方向 / 换字号 / 缩放）后用来「钉住视口位置」的锚点。
 *
 * 为什么不能直接保住 scrollTop 的像素值：竖排的纸是「宽 > 高」（每列还带 ruby 间距），
 * 横排是「高 > 宽」，同一个 scrollTop 在两种方向下指向的是完全不同的内容，
 * 换方向就会"随机"跳到别的页。
 *
 * 也不能锚在某一格上：同一格在两种方向里代表的纵向位置不一样
 * （横排看「行号」，竖排看「格号」），来回切会一点点漂。
 * 所以锚「哪一页 + 视口左上角在这一页里的相对位置」：
 * 每格占的宽/高比例两种方向都一样（都是一页 20 格），所以相对位置可以直接换算。
 */

export interface AnchorRect {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

export interface PageRect extends AnchorRect {
  pageIndex: number;
}

export interface ViewAnchor {
  pageIndex: number;
  /** 视口左上角在这一页里的相对位置（0~1） */
  fracX: number;
  fracY: number;
}

function clamp01(v: number): number {
  if (!Number.isFinite(v)) return 0;
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

/**
 * 挑出「视口上沿压着的那一页」以及视口左上角在页内的相对位置。
 * pages 需按 pageIndex 升序。
 */
export function pickViewAnchor(pages: PageRect[], viewport: AnchorRect): ViewAnchor | null {
  const visible = pages.filter(
    (p) =>
      p.right - p.left > 0 &&
      p.bottom - p.top > 0 &&
      p.right > viewport.left &&
      p.left < viewport.right &&
      p.bottom > viewport.top &&
      p.top < viewport.bottom
  );
  if (visible.length === 0) return null;

  // 优先取上沿压在视口里的那一页；都压不住（正好落在页间距里）就取第一张露出来的
  const target =
    visible.find((p) => p.top <= viewport.top + 4 && p.bottom > viewport.top + 4) ?? visible[0];

  const width = target.right - target.left;
  const height = target.bottom - target.top;
  return {
    pageIndex: target.pageIndex,
    fracX: clamp01((viewport.left - target.left) / width),
    fracY: clamp01((viewport.top - target.top) / height),
  };
}
