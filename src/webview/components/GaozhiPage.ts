/**
 * 方格稿纸 Page Renderer Component (原稿用紙ページ・グリッド描画コンポーネント)
 */

import { compareGridCoords, isCellInSelection } from '../../core/cursorLogic';
import { DocumentLayoutResult, GaozhiCell, GaozhiLine } from '../../core/layoutEngine';
import { getDisplayChar } from '../../core/quoteMapping';
import { GaozhiConfig } from '../../core/theme';
import { needsDashRotate, needsInkCenter } from '../../core/punctFallback';
import { punctInkShift } from '../punctMetrics';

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
    shiftKey: boolean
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

export class GaozhiSheetRenderer {
  private readonly viewport: HTMLElement;
  private activeCellEl: HTMLElement | null = null;
  private isMouseSelecting: boolean = false;
  private shells: HTMLDivElement[] = [];
  private pageCache = new Map<number, { el: HTMLElement; sig: string }>();
  private scrollBound = false;
  private lastLayout: DocumentLayoutResult | undefined;
  private lastConfig: GaozhiConfig | undefined;
  private lastCursor: CellCoordinates = { globalLineIndex: 0, cellIndex: 0 };
  private lastAnchor: CellCoordinates | null = null;
  private lastFileName = '';
  private lastOptions: SheetRenderOptions = {};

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
  }

  public getViewportElement(): HTMLElement {
    return this.viewport;
  }

  public getActiveCellElement(): HTMLElement | null {
    return this.activeCellEl;
  }

  public render(
    layout: DocumentLayoutResult,
    config: GaozhiConfig,
    cursorCoords: CellCoordinates,
    selectionAnchorCoords: CellCoordinates | null,
    fileName: string,
    options: SheetRenderOptions = {}
  ): void {
    this.lastLayout = layout;
    this.lastConfig = config;
    this.lastCursor = cursorCoords;
    this.lastAnchor = selectionAnchorCoords;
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
        entry.el.remove();
        this.pageCache.delete(index);
      }
    }

    const ensurePage = (index: number): HTMLElement | null => {
      const page = layout.pages[index];
      const shell = this.shells[index];
      if (!page || !shell) return null;
      const sig = this.pageSignature(layout, page, index, config, cursorCoords, selectionAnchorCoords, fileName);
      const cached = this.pageCache.get(index);
      if (cached && cached.sig === sig) {
        if (cached.el.parentElement !== shell) shell.replaceChildren(cached.el);
        return cached.el;
      }
      const el = this.buildPageElement(page);
      shell.replaceChildren(el);
      this.pageCache.set(index, { el, sig });
      return el;
    };

    // 先同步画出当前页，用于测量纸张尺寸（缩放「适应窗口」依赖它）
    ensurePage(activePage);
    const activeEl = this.pageCache.get(activePage)?.el;
    if (activeEl) {
      const rect = activeEl.getBoundingClientRect();
      this.viewport.style.setProperty('--gaozhi-measured-page-height', `${rect.height}px`);
      this.viewport.style.setProperty('--gaozhi-measured-page-width', `${rect.width}px`);
    }

    // 同步补齐视口附近几页，避免出现「先空白、下一帧才出现」的闪烁
    this.fillVisiblePages();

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
            this.fillVisiblePages();
          });
        },
        { passive: true }
      );
    }
  }

  /** 竖排标点：用 Canvas 实测墨迹，把标点对到参考汉字的中心 */
  private applyInkCentering(): void {
    const els = this.viewport.querySelectorAll<HTMLElement>('.gaozhi-char--center');
    if (els.length === 0) return;

    // 两趟：先集中读取（getComputedStyle 会触发样式计算），再统一写入 transform，
    // 避免「读-写-读-写」交替造成布局抖动。
    const pending: Array<{ el: HTMLElement; css: string }> = [];
    els.forEach((el) => {
      const cs = getComputedStyle(el);
      const shift = punctInkShift(el.textContent ?? '', cs.fontFamily, parseFloat(cs.fontSize));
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
    }
  }

  /** 视口（含上下预取一屏）内需要真实渲染的页 */
  private fillVisiblePages(): void {
    const layout = this.lastLayout;
    const config = this.lastConfig;
    if (!layout || !config) return;

    const measured = parseFloat(
      this.viewport.style.getPropertyValue('--gaozhi-measured-page-height')
    );
    const pageStride = Number.isFinite(measured) && measured > 0 ? measured + this.pageGapPx() : 600;
    const startIndex = Math.max(0, Math.floor(this.viewport.scrollTop / pageStride) - 1);
    const endIndex = Math.min(
      layout.pages.length - 1,
      Math.ceil((this.viewport.scrollTop + this.viewport.clientHeight) / pageStride) + 1
    );

    for (let i = startIndex; i <= endIndex; i++) {
      this.ensurePageAt(i);
    }
    // 远离视口的页释放 DOM，保持长文滚动流畅
    for (const [index, entry] of this.pageCache) {
      if (index < startIndex - 1 || index > endIndex + 1) {
        entry.el.remove();
        this.pageCache.delete(index);
      }
    }

    // 新加载的页也要做标点校准（否则滚动出来的页标点不居中）
    this.applyInkCentering();
  }

  private pageGapPx(): number {
    const value = getComputedStyle(this.viewport).rowGap || getComputedStyle(this.viewport).gap;
    const parsed = parseFloat(value);
    return Number.isFinite(parsed) ? parsed : 0;
  }

  private ensurePageAt(index: number): void {
    const layout = this.lastLayout;
    const config = this.lastConfig;
    const shell = this.shells[index];
    const page = layout?.pages[index];
    if (!layout || !config || !shell || !page) return;

    const sig = this.pageSignature(
      layout,
      page,
      index,
      config,
      this.lastCursor,
      this.lastAnchor,
      this.lastFileName
    );
    const cached = this.pageCache.get(index);
    if (cached && cached.sig === sig) {
      if (cached.el.parentElement !== shell) shell.replaceChildren(cached.el);
      return;
    }
    this.shells[index].replaceChildren();
    const el = this.buildPageElement(page);
    shell.appendChild(el);
    this.pageCache.set(index, { el, sig });
  }

  /** 构造一页稿纸 DOM（内容与当前光标/选区状态一致） */
  private buildPageElement(page: DocumentLayoutResult['pages'][number]): HTMLElement {
    const config = this.lastConfig!;
    const halfLines = Math.floor(config.linesPerPage / 2);

    const pageEl = document.createElement('section');
    pageEl.className = 'gaozhi-sheet-page';
    pageEl.dataset.mode = config.writingMode;

    const frameEl = document.createElement('div');
    frameEl.className = 'gaozhi-sheet-frame';

    frameEl.appendChild(
      this.renderHalfBlock(
        page.lines.slice(0, halfLines),
        config,
        this.lastCursor,
        this.lastAnchor,
        this.lastOptions
      )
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
      this.renderHalfBlock(
        page.lines.slice(halfLines),
        config,
        this.lastCursor,
        this.lastAnchor,
        this.lastOptions
      )
    );

    pageEl.appendChild(frameEl);
    return pageEl;
  }

  /** 页面内容指纹：内容/光标/选区没变就不重建 DOM */
  private pageSignature(
    layout: DocumentLayoutResult,
    page: DocumentLayoutResult['pages'][number],
    index: number,
    config: GaozhiConfig,
    cursor: CellCoordinates,
    anchor: CellCoordinates | null,
    fileName: string
  ): string {
    let content = '';
    for (const line of page.lines) {
      for (const cell of line.cells) {
        content += cell.token ? cell.token.char : '\u0000';
        for (const h of cell.hangingTokens) content += h.char;
        content += ',';
      }
      content += ';';
    }

    const linesPerPage = Math.max(1, config.linesPerPage);
    const cursorPage = Math.floor(cursor.globalLineIndex / linesPerPage);
    const cursorMark = cursorPage === index ? `C${cursor.cellIndex}` : '';

    let selectionMark = '';
    if (anchor) {
      const aPage = Math.floor(anchor.globalLineIndex / linesPerPage);
      if (index >= Math.min(aPage, cursorPage) && index <= Math.max(aPage, cursorPage)) {
        selectionMark = `S${aPage === index ? anchor.cellIndex : 'x'}`;
      }
    }

    return [
      config.writingMode,
      // 字体影响标点是否借霞鹜字形（gaozhi-char--wk 类），必须参与缓存指纹，
      // 否则切换字体后已渲染的页不会重建，标点字形不跟随。
      config.bodyFont,
      config.charsPerLine,
      linesPerPage,
      config.highlightDialogue ? 1 : 0,
      fileName,
      index,
      layout.totalPages,
      cursorMark,
      selectionMark,
      content,
    ].join('|');
  }

  private renderHalfBlock(
    lines: GaozhiLine[],
    config: GaozhiConfig,
    cursorCoords: CellCoordinates,
    selectionAnchorCoords: CellCoordinates | null,
    options: SheetRenderOptions
  ): HTMLElement {
    const halfEl = document.createElement('div');
    halfEl.className = 'gaozhi-half';

    const hasMultiSelection =
      selectionAnchorCoords !== null &&
      compareGridCoords(selectionAnchorCoords, cursorCoords) !== 0;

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

        const coords: CellCoordinates = {
          globalLineIndex: line.globalLineIndex,
          cellIndex: cell.cellIndex,
        };

        const isCursor =
          line.globalLineIndex === cursorCoords.globalLineIndex &&
          cell.cellIndex === cursorCoords.cellIndex;

        if (isChangedLine) {
          cellEl.classList.add('is-diff-changed');
        }

        if (isCursor && !options.readOnly) {
          cellEl.classList.add('is-cursor');
          this.activeCellEl = cellEl;
        }

        if (
          hasMultiSelection &&
          isCellInSelection(coords, selectionAnchorCoords, cursorCoords)
        ) {
          cellEl.classList.add('is-selected');
        }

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

        if (options.readOnly) {
          lineEl.appendChild(cellEl);
          continue;
        }

        cellEl.addEventListener('mousedown', (e) => {
          if (e.button !== 0) {
            return;
          }
          e.preventDefault();
          this.isMouseSelecting = true;
          this.callbacks.onCellClick(coords, cell, line, cellEl, e.shiftKey);
        });

        cellEl.addEventListener('mouseenter', (e) => {
          if (!this.isMouseSelecting || (e.buttons & 1) === 0) {
            return;
          }
          this.callbacks.onCellDragSelect(coords, cell, line, cellEl);
        });

        lineEl.appendChild(cellEl);
      }

      halfEl.appendChild(lineEl);
    }

    return halfEl;
  }
}
