import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { PageRect, pickViewAnchor } from '../../src/core/viewAnchor';

const VIEWPORT = { left: 0, top: 0, right: 1000, bottom: 800 };

/** 造一页 */
function page(pageIndex: number, left: number, top: number, w: number, h: number): PageRect {
  return { pageIndex, left, top, right: left + w, bottom: top + h };
}

describe('版式变化后的视口锚点', () => {
  it('取视口上沿压着的那一页，并算出视口左上角在页内的相对位置', () => {
    // 第 2 页从 -200 开始、高 600：视口上沿在页内 200/600 处；横向在页内 100/800 处
    const pages = [
      page(0, -100, -1440, 800, 600),
      page(1, -100, -820, 800, 600),
      page(2, -100, -200, 800, 600),
      page(3, -100, 420, 800, 600),
    ];
    const anchor = pickViewAnchor(pages, VIEWPORT);
    assert.equal(anchor?.pageIndex, 2);
    assert.ok(Math.abs((anchor?.fracY ?? 0) - 200 / 600) < 1e-9);
    assert.ok(Math.abs((anchor?.fracX ?? 0) - 100 / 800) < 1e-9);
  });

  it('横竖排纸张长宽互换时，相对位置能直接换算成同一处（不跳页的关键）', () => {
    // 竖排：一页 1013×672，视口上沿压在页内 224/672 处
    const a = pickViewAnchor([page(4, 68, -224, 1013, 672)], VIEWPORT);
    assert.equal(a?.pageIndex, 4);

    // 换横排：一页 672×1013，按同样的 fracY 还原，落点仍是同一页的同一处
    const h = 1013;
    const top = -(a!.fracY * h);
    const b = pickViewAnchor([page(4, 0, top, 672, h)], VIEWPORT);
    assert.equal(b?.pageIndex, 4);
    assert.ok(Math.abs((b?.fracY ?? 0) - (a?.fracY ?? 0)) < 1e-9, 'fracY 应保持不变');
  });

  it('视口正好落在页间距里时，退而取第一张露出来的页', () => {
    // 第 0 页到 -20 结束，第 1 页从 20 开始：视口上沿（0）落在缝里
    const pages = [page(0, 0, -700, 600, 680), page(1, 0, 20, 600, 680)];
    const anchor = pickViewAnchor(pages, VIEWPORT);
    assert.equal(anchor?.pageIndex, 1);
    assert.equal(anchor?.fracY, 0);
  });

  it('视口上沿在页面上方时，相对位置夹到 0（不会算成负数）', () => {
    const pages = [page(1, -100, 30, 800, 680)];
    const anchor = pickViewAnchor(pages, VIEWPORT);
    assert.equal(anchor?.pageIndex, 1);
    assert.equal(anchor?.fracY, 0);
  });

  it('一页都没有（或全在视口外）时返回 null，调用方按原样保留滚动位置', () => {
    assert.equal(pickViewAnchor([], VIEWPORT), null);
    assert.equal(pickViewAnchor([page(0, 0, -900, 600, 100)], VIEWPORT), null);
    assert.equal(pickViewAnchor([page(0, 1200, 0, 600, 680)], VIEWPORT), null);
  });
});
