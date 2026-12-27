/**
 * 方格稿纸 Page Renderer Component (原稿用紙ページ・グリッド描画コンポーネント)
 */

import { isCellInSelection } from '../../core/cursorLogic';
import { DocumentLayoutResult, GaozhiCell, GaozhiLine, lineAt } from '../../core/layoutEngine';
import { getDisplayChar } from '../../core/quoteMapping';
import { GaozhiConfig } from '../../core/theme';
import { pageContentKey } from '../../core/pageSignature';
import { needsDashRotate, needsInkCenter } from '../../core/punctFallback';
import { punctInkShift, resetPunctInkCache } from '../punctMetrics';

export interface CellCoordinates {
  globalLineIndex: number;
  cellIndex: number;
}

export interface SheetViewCallbacks {
  onCellClick: (
    coords: CellCoordinates,
    cell: GaozhiCell,
    line: GaozhiLine,
    cellElement: HTMLElement,
    shiftKey: boolean,
    /** 点击点是否落在格子的后半边（书写方向上的后一半） */
    after: boolean
  ) => void;
  onCellDragSelect: (
    coords: CellCoordinates,
    cell: GaozhiCell,
    line: GaozhiLine,
    cellElement: HTMLElement
  ) => void;
}

export interface SheetRenderOptions {
  /** 比較画面など、カーソル表示とマウス操作を無効にする */
  readOnly?: boolean;
  /** 差分として強調表示する段落番号（paragraphIndex） */
  changedParagraphs?: ReadonlySet<number>;
}

interface PageStamp {
  page: DocumentLayoutResult['pages'][number];
  content: string;
  style: string;
  highlightDialogue: boolean;
}

export class GaozhiSheetRenderer {
  private readonly viewport: HTMLElement;
  private activeCellEl: HTMLElement | null = null;
  private markedCells: HTMLElement[] = [];
  /** 光标 / 选区状态：只由 updateCursor 写入，建页时据此补标记（见 markPage） */
  private lastCursor: CellCoordinates | null = null;
  private lastAnchor: CellCoordinates | null = null;
  private isMouseSelecting: boolean = false;
  private shells: HTMLDivElement[] = [];
  private pageCache = new Map<number, { el: HTMLElement; stamp: PageStamp }>();
  private scrollBound = false;
  private lastLayout: DocumentLayoutResult | undefined;
  private lastConfig: GaozhiConfig | undefined;
  private lastFileName = '';
  private lastOptions: SheetRenderOptions = {};
  /** 已做过标点墨迹校准的元素（字体/字号变了就整体作废重算） */
  private inkDone = new WeakSet<HTMLElement>();
  private inkKey = '';

  /**
   * 滚动/跳转导致新页面被建出来之后的回调。
   * 查找高亮这类「派生状态」不在页面缓存里，需要在这里重贴（铁律 3）。
   * 注意：render() 路径不触发它——render 的调用方自己会在渲染后重贴。
   */
  public onPagesBuilt?: () => void;

  constructor(
    container: HTMLElement,
    private readonly callbacks: SheetViewCallbacks
  ) {
    this.viewport = document.createElement('main');
    this.viewport.className = 'gaozhi-viewport';
    container.appendChild(this.viewport);

    window.addEventListener('mouseup', () => {
      this.isMouseSelecting = false;
    });

    // 鼠标事件委托在 viewport 上：每页 400 格原来各挂 2 个监听器（+800 个闭包），
    // 每次重建一页都要白白创建/销毁它们；且闭包捕获的是建页时的 cell/line，
    // 页面内容没变但文档前面被编辑后，偏移就是过期的（点击落点错位）。
    // 现在点击时按 (行, 格) 到「当前布局」里取最新的 cell/line。
    this.viewport.addEventListener('mousedown', (e) => {
      if (e.button !== 0 || this.lastOptions.readOnly) return;
      const hit = this.resolveCell(e.target);
      if (!hit) return;
      e.preventDefault();
      this.isMouseSelecting = true;
      this.callbacks.onCellClick(
        hit.coords,
        hit.cell,
        hit.line,
        hit.el,
        e.shiftKey,
        this.isAfterHalf(e, hit.el)
      );
    });
    // mouseover 会冒泡（mouseenter 不会）；格内子元素之间移动时坐标不变，回调里已有同坐标去重
    this.viewport.addEventListener('mouseover', (e) => {
      if (!this.isMouseSelecting || (e.buttons & 1) === 0 || this.lastOptions.readOnly) return;
      const hit = this.resolveCell(e.target);
      if (!hit) return;
      this.callbacks.onCellDragSelect(hit.coords, hit.cell, hit.line, hit.el);
    });

    // 字体真正下载完成后，之前按回退字形量出来的标点位移要重算
    (document as Document & { fonts?: FontFaceSet }).fonts?.addEventListener?.('loadingdone', () =>
      this.applyInkCentering(true)
    );
  }

  /** 每页行数（取自布局本身，不受配置里未规整的值影响） */
  private linesPerPageOfLayout(): number {
    return this.lastLayout?.pages[0]?.lines.length ?? 0;
  }

  /** 按全局行号取「当前布局」里的行 */
  private lookupLine(globalLineIndex: number): GaozhiLine | undefined {
    if (!this.lastLayout) return undefined;
    const line = lineAt(this.lastLayout, globalLineIndex);
    return line && line.globalLineIndex === globalLineIndex ? line : undefined;
  }

  /** 事件目标 → 格子元素 + 当前布局里的 cell/line */
  private resolveCell(
    target: EventTarget | null
  ): { el: HTMLElement; coords: CellCoordinates; cell: GaozhiCell; line: GaozhiLine } | null {
    const el = (target as Element | null)?.closest?.<HTMLElement>('.gaozhi-cell') ?? null;
    if (!el || !this.viewport.contains(el)) return null;
    const line = this.lookupLine(Number(el.dataset.globalLine));
    const cell = line?.cells[Number(el.dataset.cellIndex)];
    if (!line || !cell) return null;
    return { el, coords: { globalLineIndex: line.globalLineIndex, cellIndex: cell.cellIndex }, cell, line };
  }

  /**
   * クリック点がマスの「後半分」か。
   * 横書きは左右、縦書きは上下（書き進む向き）で判定する。
   */
  private isAfterHalf(e: MouseEvent, el: HTMLElement): boolean {
    const rect = el.getBoundingClientRect();
    if (!rect.width || !rect.height) return false;
    const vertical = (this.lastConfig?.writingMode ?? 'vertical-rl') === 'vertical-rl';
    const ratio = vertical
      ? (e.clientY - rect.top) / rect.height
      : (e.clientX - rect.left) / rect.width;
    return ratio > 0.5;
  }

  /** 按需建出第 index 页并返回它的元素（版式变化后还原滚动位置用） */
  public ensurePageElement(pageIndex: number): HTMLElement | null {
    if (this.ensurePageAt(pageIndex)) {
      this.applyInkCentering();
      this.onPagesBuilt?.();
    }
    return this.pageCache.get(pageIndex)?.el ?? null;
  }

  /** 外部改了滚动位置之后，立刻补齐该出现的页（否则要等 scroll 事件，会闪一帧空白） */
  public syncVisiblePages(): void {
    if (this.fillVisiblePages()) {
      this.applyInkCentering();
      this.onPagesBuilt?.();
    }
  }

  public getViewportElement(): HTMLElement {
    return this.viewport;
  }

  /** 字体真正加载完后重算一次标点墨迹（首帧可能量的是回退字形） */
  public refreshInkAfterFonts(): void {
    const fonts = (document as Document & { fonts?: FontFaceSet }).fonts;
    void fonts?.ready.then(() => this.applyInkCentering(true));
  }

  public getActiveCellElement(): HTMLElement | null {
    return this.activeCellEl;
  }

  /** 已渲染的页（查找高亮时遍历用） */
  public entries(): Array<[number, { el: HTMLElement }]> {
    return [...this.pageCache.entries()];
  }

  /** 按「全局行 + 格号」找当前 DOM 里的格子（只查该行所在页，不再扫全部已渲染页） */
  public findCellElement(globalLineIndex: number, cellIndex: number): HTMLElement | null {
    const lpp = this.linesPerPageOfLayout();
    if (!lpp) return null;
    const entry = this.pageCache.get(Math.floor(globalLineIndex / lpp));
    return (
      entry?.el.querySelector<HTMLElement>(
        `.gaozhi-cell[data-global-line="${globalLineIndex}"][data-cell-index="${cellIndex}"]`
      ) ?? null
    );
  }

  /**
   * 同 findCellElement，但目标页已被回收（远离视口）时会就地重建该页。
   * 之前跳到远处（Ctrl+End、全选、查找下一个）时目标页不在 DOM 里，
   * 找不到格子就既不滚动、光标也看不见。
   */
  public ensureCellElement(globalLineIndex: number, cellIndex: number): HTMLElement | null {
    const found = this.findCellElement(globalLineIndex, cellIndex);
    if (found) return found;
    const lpp = this.linesPerPageOfLayout();
    if (!lpp) return null;
    if (this.ensurePageAt(Math.floor(globalLineIndex / lpp))) {
      this.applyInkCentering();
      this.onPagesBuilt?.();
    }
    return this.findCellElement(globalLineIndex, cellIndex);
  }

  /** 遍历当前已渲染的格子，连同「当前布局」里对应的 cell/line（DOM 里不存偏移，避免缓存页过期） */
  public forEachRenderedCell(
    callback: (el: HTMLElement, cell: GaozhiCell, line: GaozhiLine) => void
  ): void {
    const layout = this.lastLayout;
    if (!layout) return;
    for (const [index, entry] of this.pageCache) {
      const page = layout.pages[index];
      if (!page) continue;
      // 页内 .gaozhi-line 的 DOM 顺序 = page.lines 顺序（前半、版心、后半；版心里没有 .gaozhi-line）
      entry.el.querySelectorAll<HTMLElement>('.gaozhi-line').forEach((lineEl, i) => {
        const line = page.lines[i];
        if (!line) return;
        const cellEls = lineEl.children;
        for (let c = 0; c < cellEls.length; c++) {
          const cell = line.cells[c];
          if (cell) callback(cellEls[c] as HTMLElement, cell, line);
        }
      });
    }
  }

  /**
   * 只更新光标与选区高亮，不重建任何 DOM。
   * 之前光标位置参与页面缓存签名，点一下格子就要重建整页（400 格），既卡又会在点击途中换掉节点，
   * 造成「点了没反应」。现在光标与内容渲染解耦。
   *
   * 光标与选区的状态（lastCursor / lastAnchor）只在这里写入（铁律 3：单一写入者）。
   * 页面是按需建出来的：被回收后再滚回来重建时，建页逻辑会用这里记下的状态把标记补回去（markPage），
   * 否则全选后翻几页再翻回来，选区和光标的高亮就都没了。
   */
  public updateCursor(cursor: CellCoordinates, anchor: CellCoordinates | null): void {
    this.lastCursor = cursor;
    this.lastAnchor = anchor;

    // 只清上一次标记过的格子（原来是每次遍历所有已渲染格子的 dataset，动辄上千个）
    for (const el of this.markedCells) {
      el.classList.remove('is-cursor', 'is-selected');
    }
    this.markedCells = [];
    this.activeCellEl = null;

    // 光标所在页必须在 DOM 里（被回收了会就地重建，建页时已经按上面的状态标好）
    this.ensureCellElement(cursor.globalLineIndex, cursor.cellIndex);
    for (const index of this.pageCache.keys()) {
      this.markPage(index);
    }
  }

  /**
   * 按 lastCursor / lastAnchor 给第 index 页的格子贴 is-cursor / is-selected（幂等，可重复调用）。
   * 选区只在涉及的行里找，并且只查落在该页范围内的行：
   * 原来每页都把 [from,to] 全部行查一遍，全选 500 页的稿子要做上万次 querySelectorAll。
   */
  private markPage(index: number): void {
    const cursor = this.lastCursor;
    const entry = this.pageCache.get(index);
    const lpp = this.linesPerPageOfLayout();
    if (!cursor || !entry || !lpp) return;

    const pageFirst = index * lpp;
    const pageLast = pageFirst + lpp - 1;

    const anchor = this.lastAnchor;
    const samePoint =
      !anchor ||
      (anchor.globalLineIndex === cursor.globalLineIndex && anchor.cellIndex === cursor.cellIndex);

    // 这一页跟光标、选区都不沾边就直接走人：按键时每帧都会把所有缓存页走一遍，
    // 没这道闸门的话，7 页稿纸每敲一个字都要做 7 次 querySelector。
    const cursorInPage = cursor.globalLineIndex >= pageFirst && cursor.globalLineIndex <= pageLast;
    const selLo = samePoint ? pageLast + 1 : Math.min(anchor!.globalLineIndex, cursor.globalLineIndex);
    const selHi = samePoint ? pageFirst - 1 : Math.max(anchor!.globalLineIndex, cursor.globalLineIndex);
    if (!cursorInPage && (selHi < pageFirst || selLo > pageLast)) return;

    let active: HTMLElement | null = null;

    if (cursorInPage) {
      active = entry.el.querySelector<HTMLElement>(
        `.gaozhi-cell[data-global-line="${cursor.globalLineIndex}"][data-cell-index="${cursor.cellIndex}"]`
      );
      if (active) {
        this.activeCellEl = active;
        if (!active.classList.contains('is-cursor')) {
          active.classList.add('is-cursor');
          this.markedCells.push(active);
        }
      }
    }

    if (samePoint) return;

    const lo = Math.max(selLo, pageFirst);
    const hi = Math.min(selHi, pageLast);
    for (let l = lo; l <= hi; l++) {
      const cells = entry.el.querySelectorAll<HTMLElement>(`[data-global-line="${l}"] .gaozhi-cell`);
      cells.forEach((el) => {
        if (el === active || el.classList.contains('is-selected')) return;
        const cellIndex = Number(el.dataset.cellIndex);
        if (isCellInSelection({ globalLineIndex: l, cellIndex }, anchor, cursor)) {
          el.classList.add('is-selected');
          this.markedCells.push(el);
        }
      });
    }
  }

  /** 页面 DOM 被丢弃（回收或被新内容替换）时，把它里面的格子从「已标记」清单里摘掉，免得滚动时泄漏已脱离的节点 */
  private forgetMarks(root: HTMLElement): void {
    if (this.activeCellEl && root.contains(this.activeCellEl)) this.activeCellEl = null;
    if (this.markedCells.length === 0) return;
    this.markedCells = this.markedCells.filter((el) => !root.contains(el));
  }

  /** 回收第 index 页的 DOM（远离视口 / 页数变少 / 内容已过期） */
  private dropPage(index: number, entry: { el: HTMLElement }): void {
    entry.el.remove();
    this.pageCache.delete(index);
    this.forgetMarks(entry.el);
  }

  /**
   * 重绘稿纸。
   *
   * 第 4 个参数原本是 selectionAnchorCoords，但 render 从来不读它——
   * 选区一律由紧随其后的 updateCursor(coords, anchor) 贴类，重绘阶段拿到锚点也没用。
   * 留着只会让调用方以为「传了锚点就会画出选区」。1.0.3 已移除。
   */
  public render(
    layout: DocumentLayoutResult,
    config: GaozhiConfig,
    cursorCoords: CellCoordinates,
    fileName: string,
    options: SheetRenderOptions = {}
  ): void {
    this.lastLayout = layout;
    this.lastConfig = config;
    this.lastFileName = fileName;
    this.lastOptions = options;

    const pageCount = layout.pages.length;
    const activePage = Math.min(
      pageCount - 1,
      Math.floor(cursorCoords.globalLineIndex / config.linesPerPage)
    );

    // 骨架（页面容器）只在页数变化时增删，绝不整体清空 —— 这是避免「上一页闪烁」的关键
    while (this.shells.length < pageCount) {
      const shell = document.createElement('div');
      shell.className = 'gaozhi-page-placeholder';
      this.viewport.appendChild(shell);
      this.shells.push(shell);
    }
    while (this.shells.length > pageCount) {
      this.shells.pop()?.remove();
    }
    for (const [index, entry] of this.pageCache) {
      if (index >= pageCount) {
        this.dropPage(index, entry);
      }
    }

    // 先同步画出当前页，用于测量纸张尺寸（缩放「适应窗口」依赖它）
    this.ensurePageAt(activePage);
    const activeEl = this.pageCache.get(activePage)?.el;
    if (activeEl) {
      const rect = activeEl.getBoundingClientRect();
      this.viewport.style.setProperty('--gaozhi-measured-page-height', `${rect.height}px`);
      this.viewport.style.setProperty('--gaozhi-measured-page-width', `${rect.width}px`);
    }

    // 同步补齐视口附近几页，避免出现「先空白、下一帧才出现」的闪烁
    this.fillVisiblePages();

    // 只在这里校准一次（fillVisiblePages 不再自己校准，原来每次渲染要整套跑两遍）
    this.applyInkCentering();

    if (!this.scrollBound) {
      this.scrollBound = true;
      let scheduled = false;
      this.viewport.addEventListener(
        'scroll',
        () => {
          if (scheduled) return;
          scheduled = true;
          requestAnimationFrame(() => {
            scheduled = false;
            // 只有真的建出新页才需要校准标点、重贴查找高亮；纯滚动不做任何多余工作
            if (this.fillVisiblePages()) {
              this.applyInkCentering();
              this.onPagesBuilt?.();
            }
          });
        },
        { passive: true }
      );
    }
  }

  /** 竖排标点：用 Canvas 实测墨迹，把标点对到参考汉字的中心 */
  private applyInkCentering(force = false): void {
    const els = this.viewport.querySelectorAll<HTMLElement>('.gaozhi-char--center');
    if (els.length === 0) return;

    // 同一批标点共用同一套字体与字号：只读一次计算样式，避免每个元素都触发样式计算
    const first = getComputedStyle(els[0]);
    const fontFamily = first.fontFamily;
    const fontSize = parseFloat(first.fontSize);

    // 字体/字号（缩放）变了，之前量的位移全部作废；已量过的元素跳过，
    // 原来每次渲染、每个滚动帧都把视口里所有标点重算并比对一遍
    const key = `${fontSize}|${fontFamily}`;
    if (force || key !== this.inkKey) {
      this.inkKey = key;
      this.inkDone = new WeakSet();
      // force = 字体刚加载完：之前可能是用回退字形量的，缓存里的数值也要作废
      if (force) resetPunctInkCache();
    }

    // 两趟：先集中读取，再统一写入 transform，避免「读-写-读-写」交替造成布局抖动
    const pending: Array<{ el: HTMLElement; css: string }> = [];
    els.forEach((el) => {
      if (this.inkDone.has(el)) return;
      const shift = punctInkShift(el.textContent ?? '', fontFamily, fontSize);
      const css =
        shift && (Math.abs(shift.dx) > 0.05 || Math.abs(shift.dy) > 0.05)
          ? `translate(${shift.dx.toFixed(2)}px, ${shift.dy.toFixed(2)}px)`
          : '';
      pending.push({ el, css });
    });
    for (const { el, css } of pending) {
      if (el.style.transform !== css) {
        el.style.transform = css;
      }
      this.inkDone.add(el);
    }
  }

  /** 视口（含上下预取一屏）内需要真实渲染的页；返回这次是否新建了页面 */
  private fillVisiblePages(): boolean {
    const layout = this.lastLayout;
    const config = this.lastConfig;
    if (!layout || !config) return false;

    const measured = parseFloat(
      this.viewport.style.getPropertyValue('--gaozhi-measured-page-height')
    );
    const pageStride = Number.isFinite(measured) && measured > 0 ? measured + this.pageGapPx() : 600;
    const startIndex = Math.max(0, Math.floor(this.viewport.scrollTop / pageStride) - 1);
    const endIndex = Math.min(
      layout.pages.length - 1,
      Math.ceil((this.viewport.scrollTop + this.viewport.clientHeight) / pageStride) + 1
    );

    let built = false;
    for (let i = startIndex; i <= endIndex; i++) {
      if (this.ensurePageAt(i)) built = true;
    }
    // 远离视口的页释放 DOM，保持长文滚动流畅
    for (const [index, entry] of this.pageCache) {
      if (index < startIndex - 1 || index > endIndex + 1) {
        this.dropPage(index, entry);
      } else if (index < startIndex || index > endIndex) {
        // 边缘缓冲页本轮没有重新校验：内容已过期的直接丢掉（滚到时会按新内容重建），
        // 免得陈旧 DOM 被光标定位/查找当成真实页
        const page = layout.pages[index];
        if (!page) {
          this.dropPage(index, entry);
          continue;
        }
        const stamp = this.pageStamp(layout, page, config, entry.stamp);
        if (entry.stamp.style !== stamp.style || entry.stamp.content !== stamp.content) {
          this.dropPage(index, entry);
        } else {
          entry.stamp = stamp;
        }
      }
    }
    return built;
  }

  private pageGapPx(): number {
    const styles = getComputedStyle(this.viewport);
    const parsed = parseFloat(styles.rowGap || styles.gap);
    return Number.isFinite(parsed) ? parsed : 0;
  }

  /** 保证第 index 页的 DOM 与当前布局一致；返回是否新建了 DOM */
  private ensurePageAt(index: number): boolean {
    const layout = this.lastLayout;
    const config = this.lastConfig;
    const shell = this.shells[index];
    const page = layout?.pages[index];
    if (!layout || !config || !shell || !page) return false;

    const cached = this.pageCache.get(index);
    const stamp = this.pageStamp(layout, page, config, cached?.stamp);
    if (cached && cached.stamp.style === stamp.style && cached.stamp.content === stamp.content) {
      cached.stamp = stamp;
      if (cached.el.parentElement !== shell) shell.replaceChildren(cached.el);
      return false;
    }
    const el = this.buildPageElement(page);
    // 被新内容替换掉的旧页：它里面标记过的格子要从清单里摘掉
    if (cached) this.forgetMarks(cached.el);
    shell.replaceChildren(el);
    this.pageCache.set(index, { el, stamp });
    // 新建的页不带光标/选区类名：按 updateCursor 记下的状态补上（滚动/跳转建出的页没人会再调 updateCursor）
    this.markPage(index);
    return true;
  }

  /** 构造一页稿纸 DOM（只含内容；光标/选区标记由 markPage 另行贴上） */
  private buildPageElement(page: DocumentLayoutResult['pages'][number]): HTMLElement {
    const config = this.lastConfig!;
    const halfLines = Math.floor(config.linesPerPage / 2);

    const pageEl = document.createElement('section');
    pageEl.className = 'gaozhi-sheet-page';
    pageEl.dataset.mode = config.writingMode;

    const frameEl = document.createElement('div');
    frameEl.className = 'gaozhi-sheet-frame';

    frameEl.appendChild(
      this.renderHalfBlock(page.lines.slice(0, halfLines), config, this.lastOptions)
    );

    const hashiraEl = document.createElement('div');
    hashiraEl.className = 'gaozhi-hashira';

    const topGyobi = document.createElement('span');
    topGyobi.className = 'gaozhi-gyobi';
    topGyobi.textContent = '【';

    const hashiraTitle = document.createElement('span');
    hashiraTitle.className = 'gaozhi-hashira-title';
    hashiraTitle.textContent = this.lastFileName;

    const pageNumber = document.createElement('span');
    pageNumber.className = 'gaozhi-page-num';
    pageNumber.textContent = `${page.pageIndex + 1}/${this.lastLayout!.totalPages}`;

    const bottomGyobi = document.createElement('span');
    bottomGyobi.className = 'gaozhi-gyobi';
    bottomGyobi.textContent = '】';

    hashiraEl.append(topGyobi, hashiraTitle, pageNumber, bottomGyobi);
    frameEl.appendChild(hashiraEl);

    frameEl.appendChild(
      this.renderHalfBlock(page.lines.slice(halfLines), config, this.lastOptions)
    );

    pageEl.appendChild(frameEl);
    return pageEl;
  }

  /** 行对象复用时沿用其内容指纹，偏移加减时格子内容保持相同。 */
  private pageStamp(
    layout: DocumentLayoutResult,
    page: DocumentLayoutResult['pages'][number],
    config: GaozhiConfig,
    previous?: PageStamp
  ): PageStamp {
    const highlightDialogue = config.highlightDialogue;
    const canReuse = previous?.highlightDialogue === highlightDialogue &&
      (previous.page === page ||
        (previous.page.lines.length === page.lines.length &&
          page.lines.every((line, index) => line === previous.page.lines[index])));
    const content = canReuse ? previous.content : pageContentKey(page, highlightDialogue);
    const changed = this.lastOptions.changedParagraphs;
    const diff = changed ? page.lines.map((line) => Number(changed.has(line.paragraphIndex))).join('') : '';
    const style = JSON.stringify([
      config.writingMode, config.bodyFont, config.charsPerLine, config.linesPerPage,
      highlightDialogue, this.lastFileName, layout.totalPages, diff,
    ]);
    return { page, content, style, highlightDialogue };
  }

  private renderHalfBlock(
    lines: GaozhiLine[],
    config: GaozhiConfig,
    options: SheetRenderOptions
  ): HTMLElement {
    const halfEl = document.createElement('div');
    halfEl.className = 'gaozhi-half';

    for (const line of lines) {
      const lineEl = document.createElement('div');
      lineEl.className = 'gaozhi-line';
      lineEl.dataset.globalLine = String(line.globalLineIndex);
      const isChangedLine = options.changedParagraphs?.has(line.paragraphIndex) ?? false;

      for (const cell of line.cells) {
        const cellEl = document.createElement('div');
        cellEl.className = 'gaozhi-cell';
        cellEl.dataset.globalLine = String(line.globalLineIndex);
        cellEl.dataset.cellIndex = String(cell.cellIndex);
        // 注意：这里不再往 DOM 里存 rawStart/rawEnd。缓存页在文档前部被编辑后内容没变、
        // 偏移却整体平移，存在 DOM 里的偏移会过期；需要偏移的地方一律按 (行,格) 查当前布局。

        if (isChangedLine) {
          cellEl.classList.add('is-diff-changed');
        }
        // 注意：光标与选区**不在这里标记**。建页时标记的话，页面重建后这些类不在
        // `markedCells` 里，下一次 updateCursor 清不掉，会越积越多（连续替换时满屏虚线框）。
        // 唯一来源是 updateCursor()。

        if (config.highlightDialogue && cell.token?.isDialogue) {
          cellEl.classList.add('is-dialogue');
        }

        if (cell.token) {
          const charSpan = document.createElement('span');
          charSpan.className = 'gaozhi-char';
          const displayChar = getDisplayChar(cell.token.char, config.writingMode);
          charSpan.textContent = displayChar;
          // 竖排标点：改为水平排布，运行时用 Canvas 实测墨迹后对到格心
          if (config.writingMode === 'vertical-rl' && needsInkCenter(displayChar)) {
            charSpan.classList.add('gaozhi-char--center');
          }
          if (config.writingMode === 'vertical-rl' && needsDashRotate(displayChar)) {
            charSpan.classList.add('gaozhi-char--dash');
          }
          cellEl.appendChild(charSpan);
        }

        if (cell.hangingTokens.length > 0) {
          const hangSpan = document.createElement('span');
          hangSpan.className = 'gaozhi-hanging';
          // 关键修正：悬挂字符同样要按书写方向映射（竖排下 ” → 」），
          // 否则后引号落到格外时会显示成西式双引号。
          const hangText = cell.hangingTokens
            .map((t) => getDisplayChar(t.char, config.writingMode))
            .join('');
          hangSpan.textContent = hangText;
          // 悬挂处同样是竖排字形，需应用相同的旋转/居中校正
          const hangChars = cell.hangingTokens.map((t) =>
            getDisplayChar(t.char, config.writingMode)
          );
          if (config.writingMode === 'vertical-rl' && hangChars.every(needsInkCenter)) {
            hangSpan.classList.add('gaozhi-char--center');
          }
          if (config.writingMode === 'vertical-rl' && needsDashRotate(hangText)) {
            hangSpan.classList.add('gaozhi-char--dash');
          }
          cellEl.appendChild(hangSpan);
        }

        lineEl.appendChild(cellEl);
      }

      halfEl.appendChild(lineEl);
    }

    return halfEl;
  }
}
