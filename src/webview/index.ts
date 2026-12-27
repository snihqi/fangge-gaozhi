/**
 * Webview Entrypoint (原稿用紙カスタムエディタ フロントエンドメイン)
 */

import {
  clickOffsetForCell,
  compareGridCoords,
  getSelectAllCoords,
  getSelectedRangeInfo,
  GridCursorCoords,
  gridCoordsToRawOffset,
  rawOffsetToGridCoords,
} from '../core/cursorLogic';
import { DocumentLayoutResult, layoutDocument } from '../core/layoutEngine';
import { IncrementalLayout } from '../core/incrementalLayout';
import { EditPayload, EditSyncClient } from '../core/editSync';
import { computeMinimalEdit, TextEditHint } from '../core/textDiff';
import {
  buildCssVariables,
  DEFAULT_GAOZHI_CONFIG,
  GaozhiConfig,
  HostToWebviewMessage,
  sanitizeGaozhiConfig,
  WebviewToHostMessage,
} from '../core/theme';
import { GaozhiSheetRenderer } from './components/GaozhiPage';
import { GridInputController } from './components/InputController';
import { EditorToolbar } from './components/Toolbar';
import { PaperMenu } from './components/PaperMenu';
import { StatsPanel } from './components/StatsPanel';
import { PomodoroNotice } from './components/PomodoroNotice';
import { FindBar } from './components/FindBar';
import { rangesOverlap, firstOverlappingIndex } from '../core/textRange';
import { PageRect, pickViewAnchor, ViewAnchor } from '../core/viewAnchor';

declare function acquireVsCodeApi(): {
  postMessage(msg: WebviewToHostMessage): void;
};

/** 读取 provider 注入到页面的初始配置（避免首屏先用默认配色再"闪一下"） */
function readInjectedConfig(): Partial<GaozhiConfig> | null {
  const injected = (window as unknown as { __gaozhiInitialConfig?: unknown }).__gaozhiInitialConfig;
  if (!injected || typeof injected !== 'object') {
    return null;
  }
  return injected as Partial<GaozhiConfig>;
}

/**
 * 诊断（不可见、不影响行为）：最近 200 次按键的本地处理耗时与宿主往返耗时。
 * 查看：命令面板「Developer: Open Webview Developer Tools」→ 控制台输入 __gaozhiPerf.summary()
 *   keystroke = 一次按键在 webview 主线程上的同步处理（排版 + 光标 + 渲染/重排 + 发消息）
 *   roundtrip = 编辑从发出到收到宿主确认（webview → 宿主 → webview）
 */
const PERF_KEEP = 200;
const gaozhiPerf = {
  keystroke: [] as number[],
  roundtrip: [] as number[],
  record(kind: 'keystroke' | 'roundtrip', ms: number): void {
    const list = this[kind];
    list.push(ms);
    if (list.length > PERF_KEEP) list.shift();
  },
  summary(): Record<string, string> {
    const fmt = (a: number[]) => {
      if (!a.length) return '（暂无）';
      const s = [...a].sort((x, y) => x - y);
      const q = (p: number) => s[Math.min(s.length - 1, Math.floor(s.length * p))].toFixed(1);
      return `${a.length} 次｜中位 ${q(0.5)} ms｜P90 ${q(0.9)} ms｜最慢 ${s[s.length - 1].toFixed(1)} ms`;
    };
    return { keystroke: fmt(this.keystroke), roundtrip: fmt(this.roundtrip) };
  },
};
(window as unknown as { __gaozhiPerf: typeof gaozhiPerf }).__gaozhiPerf = gaozhiPerf;

class GaozhiWebviewApp {
  private readonly vscode = acquireVsCodeApi();
  private text: string = '';
  /** 与宿主的编辑同步（宿主文本 / 版本号 / 在途请求），见 core/editSync.ts */
  private readonly sync = new EditSyncClient();
  /** 诊断用：在途编辑的发出时刻 */
  private editSentAt: { id: number; at: number } | undefined;
  private fileName: string = '未命名';
  private config: GaozhiConfig = sanitizeGaozhiConfig({
    ...DEFAULT_GAOZHI_CONFIG,
    ...(readInjectedConfig() ?? {}),
  });
  private layout: DocumentLayoutResult = layoutDocument('', 20, 20);
  private findBar!: FindBar;
  private findMatches: Array<{ start: number; end: number }> = [];
  private findIndex = 0;
  private lastSelectionChars: number | null = null;
  private selectionStatsTimer: ReturnType<typeof setTimeout> | undefined;
  private readonly layoutEngine = new IncrementalLayout();
  /** zoom=0（适应窗口）时按视口算出的实际倍率 */
  private fitZoom = 1;
  private fitResizeObserver: ResizeObserver | undefined;
  private cursorRawOffset: number = 0;
  private cursorCoords: GridCursorCoords = { globalLineIndex: 0, cellIndex: 0 };
  private selectionAnchorCoords: GridCursorCoords | null = null;
  private reportedCursorOffset: number | undefined;
  private cursorReportTimer: ReturnType<typeof setTimeout> | undefined;

  private readonly toolbar: EditorToolbar;
  private readonly paperMenu: PaperMenu;
  private readonly statsPanel: StatsPanel;
  private readonly pomodoroNotice: PomodoroNotice;
  private readonly sheetRenderer: GaozhiSheetRenderer;
  private readonly inputController: GridInputController;
  private toolbarHidden = false;
  /** 上次向宿主上报的「禅模式布局」状态，避免尺寸没变时重复发消息 */
  private reportedZenLayout: boolean | null = null;
  private lastReportedPage = '';
  private pageStatusScheduled = false;
  private clipboardRequestId = 0;
  private pendingCut:
    | { id: number; start: number; end: number; expected: string; snapshot: string }
    | undefined;
  private pendingPaste:
    | { id: number; start: number; end: number; snapshot: string }
    | undefined;

  constructor(rootContainer: HTMLElement) {
    this.applyThemeVariables();

    this.toolbar = new EditorToolbar(rootContainer, {
      onRequestEditorFocus: () => this.requestEditorFocus(),
      onConfigChange: (partial) => this.changeConfig(partial),
      onToggleQuotes: () => this.vscode.postMessage({ type: 'TOGGLE_QUOTES' }),
      onToggleBlankLines: () => this.vscode.postMessage({ type: 'TOGGLE_BLANK_LINES' }),
      onToggleIndent: () => this.vscode.postMessage({ type: 'TOGGLE_INDENT' }),
    });

    this.sheetRenderer = new GaozhiSheetRenderer(rootContainer, {
      onCellClick: (coords, cell, line, _cellEl, shiftKey, after) => {
        if (shiftKey) {
          if (!this.selectionAnchorCoords) {
            this.selectionAnchorCoords = { ...this.cursorCoords };
          }
        } else {
          this.selectionAnchorCoords = { ...coords };
        }
        this.cursorCoords = coords;
        this.cursorRawOffset = clickOffsetForCell(cell, line, after, this.text.length);
        this.refreshCursorOnly();
        // 用户明确点了格子：无条件把焦点交给稿纸（即使查找条正开着，点了纸面就是要开始写字）
        this.inputController.focusAtCell(this.sheetRenderer.getActiveCellElement());
      },
      onCellDragSelect: (coords, cell, line) => {
        if (!this.selectionAnchorCoords) {
          this.selectionAnchorCoords = { ...this.cursorCoords };
        }
        if (compareGridCoords(this.cursorCoords, coords) === 0) {
          return;
        }
        this.cursorCoords = coords;
        // ドラッグ選択は「文字の前」で固定（選択範囲の起点なので前後半は見ない）
        this.cursorRawOffset = clickOffsetForCell(cell, line, false, this.text.length);
        this.refreshCursorOnly();
      },
    });
    // 滚动/跳转时新建出来的页要重贴查找高亮（派生状态不在页面缓存里）
    this.sheetRenderer.onPagesBuilt = () => {
      if (this.findMatches.length > 0) this.highlightMatches();
    };

    // 窗口尺寸变化时：纸张居中位置会变，输入框要重新贴到当前格；「适应窗口」还要重算倍率
    this.fitResizeObserver = new ResizeObserver(() => {
      requestAnimationFrame(() => {
        this.reportZenLayoutIfChanged();
        const activeCell = this.sheetRenderer.getActiveCellElement();
        if (activeCell) this.inputController.positionAtCell(activeCell);
        if ((this.config.zoom ?? 1) === 0) this.computeFitZoom();
        this.schedulePageStatusUpdate();
      });
    });
    this.fitResizeObserver.observe(this.sheetRenderer.getViewportElement());

    this.inputController = new GridInputController(rootContainer, {
      getText: () => this.text,
      getLayout: () => this.layout,
      getConfig: () => this.config,
      getCursorOffset: () => this.cursorRawOffset,
      getCursorCoords: () => this.cursorCoords,
      getSelectionInfo: () =>
        getSelectedRangeInfo(
          this.layout,
          this.text,
          this.selectionAnchorCoords,
          this.cursorCoords
        ),
      onTextEdited: (newText, newOffset) => {
        this.selectionAnchorCoords = null;
        this.applyLocalTextEdit(newText, newOffset);
      },
      onCursorMoved: (newCoords, extendSelection) => {
        if (extendSelection) {
          if (!this.selectionAnchorCoords) {
            this.selectionAnchorCoords = { ...this.cursorCoords };
          }
        } else {
          this.selectionAnchorCoords = null;
        }
        this.cursorCoords = newCoords;
        this.cursorRawOffset = gridCoordsToRawOffset(this.layout, newCoords);
        this.refreshCursorOnly();
      },
      onSelectAll: () => this.selectAllCells(),
      repositionInput: () => {
        this.inputController?.positionAtCell(this.sheetRenderer.getActiveCellElement());
      },
    });

    this.findBar = new FindBar(rootContainer, {
      onQuery: (query) => this.runFind(query),
      onNext: () => this.moveFind(1),
      onPrev: () => this.moveFind(-1),
      onReplace: (replacement) => this.replaceCurrent(replacement),
      onReplaceAll: (replacement) => this.replaceAll(replacement),
      onClose: () => {
        this.clearFind();
        // 焦点必须回到隐藏输入框：否则后续按键打不进字，方向键还会滚动整个页面
        const activeCell = this.sheetRenderer.getActiveCellElement();
        this.inputController.focusAtCell(activeCell);
      },
    });

    this.paperMenu = new PaperMenu(rootContainer, () => this.config, {
      onConfigChange: (partial) => this.changeConfig(partial),
      onRequestEditorFocus: () => this.requestEditorFocus(),
      onToggleQuotes: () => this.vscode.postMessage({ type: 'TOGGLE_QUOTES' }),
      onToggleBlankLines: () => this.vscode.postMessage({ type: 'TOGGLE_BLANK_LINES' }),
      onToggleIndent: () => this.vscode.postMessage({ type: 'TOGGLE_INDENT' }),
      onExitZen: () => this.vscode.postMessage({ type: 'EXIT_ZEN' }),
      onEnterZen: () => this.vscode.postMessage({ type: 'ENTER_ZEN' }),
      isToolbarHidden: () => this.toolbarHidden,
      hasSelection: () => this.inputController.hasSelection(),
      onUndo: () => this.historyAction('undo'),
      onRedo: () => this.historyAction('redo'),
      onCopy: () => this.copySelection(),
      onCut: () => this.cutSelection(),
      onPaste: () => this.pasteFromClipboard(),
      onSelectAll: () => this.selectAllFromMenu(),
      onFind: () => this.findBar.open(),
    });

    this.statsPanel = new StatsPanel(rootContainer);
    this.pomodoroNotice = new PomodoroNotice(rootContainer, () => {
      this.vscode.postMessage({ type: 'POMODORO_START_NEXT' });
    });

    // 右键纸面打开紧凑菜单（编辑操作 + 稿纸设置子菜单），顶栏是否收起都一样
    this.sheetRenderer.getViewportElement().addEventListener('contextmenu', (event) => {
      event.preventDefault();
      this.statsPanel.close();
      this.paperMenu.openAt(event.clientX, event.clientY);
    });

    window.addEventListener('keydown', (event) => {
      // 菜单管理器等已处理（关闭并 preventDefault）的按键不再连带关下一层
      if (event.defaultPrevented) return;
      // Esc 先关番茄钟提醒条 / 统计浮层
      if (event.key === 'Escape' && this.pomodoroNotice.isOpen && !event.isComposing) {
        event.preventDefault();
        this.pomodoroNotice.close();
        return;
      }
      if (event.key === 'Escape' && this.statsPanel.isOpen && !event.isComposing) {
        event.preventDefault();
        this.statsPanel.close();
        return;
      }
      // Esc 关查找条：原来这句写在「必须按着 Ctrl/Cmd」之后，焦点在稿纸上时单按 Esc 永远不生效。
      // 输入法组字时的 Esc 是取消组字，不能顺带把查找条关掉。
      if (event.key === 'Escape' && this.findBar.isVisible && !event.isComposing) {
        event.preventDefault();
        this.findBar.close();
        return;
      }
      // 顶栏收起时 Esc 退出禅模式；右键菜单开着时菜单管理器已经 preventDefault，不抢它的 Esc
      if (event.key === 'Escape' && this.toolbarHidden && !event.isComposing && !event.defaultPrevented) {
        event.preventDefault();
        this.vscode.postMessage({ type: 'EXIT_ZEN' });
        return;
      }
      const mod = event.metaKey || event.ctrlKey;
      if (!mod) {
        return;
      }
      // Ctrl+Shift+F（VS Code 全局搜索）、AltGr 组合（Windows 上等于 Ctrl+Alt）不能被截走
      if (event.shiftKey || event.altKey) {
        return;
      }
      if (event.key.toLowerCase() === 'f') {
        event.preventDefault();
        this.findBar.open();
      } else if (event.key.toLowerCase() === 'h') {
        // Cmd+H 在 macOS 是隐藏窗口，这里只处理 Ctrl+H
        if (!event.metaKey) {
          event.preventDefault();
          this.findBar.open();
        }
      }
    });

    // 滚动时 textarea 要跟着当前格走（输入法候选框定位用），按帧合并，别每个 scroll 事件都量一次布局
    let scrollFocusScheduled = false;
    this.sheetRenderer.getViewportElement().addEventListener(
      'scroll',
      () => {
        this.schedulePageStatusUpdate();
        if (scrollFocusScheduled) return;
        scrollFocusScheduled = true;
        requestAnimationFrame(() => {
          scrollFocusScheduled = false;
          const activeCell = this.sheetRenderer.getActiveCellElement();
          if (activeCell) {
            // 只定位不聚焦：滚动常常发生在查找条输入、阅读浏览时，抢焦点会让输入法直接上屏到稿纸
            this.inputController.positionAtCell(activeCell);
          }
        });
      },
      { passive: true }
    );

    window.addEventListener('message', (event: MessageEvent<HostToWebviewMessage>) => {
      this.handleHostMessage(event.data);
    });

    // 用户点回稿纸（包括点回当前已激活的章节）时通知宿主重新同步原稿树选中项
    window.addEventListener('focus', () => {
      if (document.hasFocus()) this.vscode.postMessage({ type: 'EDITOR_FOCUSED' });
    });

    this.vscode.postMessage({ type: 'READY' });
  }

  private get effectiveZoom(): number {
    const zoom = this.config.zoom ?? 1;
    return zoom === 0 ? this.fitZoom : zoom;
  }

  private applyThemeVariables(): void {
    document.documentElement.style.cssText = buildCssVariables({
      ...this.config,
      zoom: this.effectiveZoom,
    });
  }

  /** zoom=0 时：按视口可用高度/宽度算出「整页正好一屏」的倍率 */
  private computeFitZoom(): void {
    if ((this.config.zoom ?? 1) !== 0) {
      return;
    }
    const viewport = this.sheetRenderer.getViewportElement();
    const styles = getComputedStyle(viewport);
    const availableHeight =
      viewport.clientHeight - parseFloat(styles.paddingTop) - parseFloat(styles.paddingBottom);
    const availableWidth =
      viewport.clientWidth - parseFloat(styles.paddingLeft) - parseFloat(styles.paddingRight);
    const measuredHeight = parseFloat(
      viewport.style.getPropertyValue('--gaozhi-measured-page-height') || '0'
    );
    const measuredWidth = parseFloat(
      viewport.style.getPropertyValue('--gaozhi-measured-page-width') || '0'
    );
    const current = this.effectiveZoom || 1;
    if (!measuredHeight || !measuredWidth || availableHeight <= 0 || availableWidth <= 0) {
      return;
    }

    // 测量值已包含缩放，先还原成「100% 时的原始尺寸」
    const naturalHeight = measuredHeight / current;
    const naturalWidth = measuredWidth / current;
    const scale = Math.min(availableHeight / naturalHeight, availableWidth / naturalWidth);
    const next = Math.max(0.5, Math.min(2.4, Math.floor(scale * 100) / 100));
    if (Math.abs(next - this.fitZoom) < 0.005) {
      return;
    }
    this.fitZoom = next;
    // 缩放变了，纸张尺寸跟着变：同样按内容锚定，别让视图跳走
    this.applyGeometryChange(() => this.applyThemeVariables());
  }

  /**
   * 版式要变（换书写方向 / 换字号 / 缩放）时的统一入口。
   *
   * 只保住 scrollTop 的像素值是错的：竖排的纸是「宽 > 高」（每列还带 ruby 间距），
   * 横排是「高 > 宽」，同一个 scrollTop 在两种方向下指向的是完全不同的内容，
   * 所以换方向会"随机"跳到别的页。这里改成按内容锚定：
   * 记下「视口上沿压着哪一页、压在这页的什么位置」，改完再把它放回原处。
   */
  private applyGeometryChange(mutate: () => void): void {
    const anchor = this.captureViewAnchor();
    mutate();
    this.refreshLayout(false);
    if (anchor) this.restoreViewAnchor(anchor);
  }

  private captureViewAnchor(): ViewAnchor | null {
    const viewport = this.sheetRenderer.getViewportElement();
    const vp = viewport.getBoundingClientRect();
    const pages: PageRect[] = this.sheetRenderer
      .entries()
      .sort((a, b) => a[0] - b[0])
      .map(([pageIndex, entry]) => {
        const r = entry.el.getBoundingClientRect();
        return { pageIndex, left: r.left, top: r.top, right: r.right, bottom: r.bottom };
      });
    return pickViewAnchor(pages, vp);
  }

  private restoreViewAnchor(anchor: ViewAnchor): void {
    const viewport = this.sheetRenderer.getViewportElement();
    // 锚点那一页可能因为换了方向而不在缓存里，先按需建出来
    const el = this.sheetRenderer.ensurePageElement(anchor.pageIndex);
    if (!el) return;
    const vp = viewport.getBoundingClientRect();
    const r = el.getBoundingClientRect();
    if (!r.height || !r.width) return;
    // 让这页的左上角回到「视口左上角减去同样的相对位置」
    viewport.scrollTop += r.top - vp.top + anchor.fracY * r.height;
    viewport.scrollLeft += r.left - vp.left + anchor.fracX * r.width;
    // scroll 事件是异步的，这里同步补一次，避免第一帧看到空白页
    this.sheetRenderer.syncVisiblePages();
  }

  private handleHostMessage(msg: HostToWebviewMessage): void {
    switch (msg.type) {
      case 'INIT_DOCUMENT': {
        this.text = msg.text;
        this.sync.init(msg.text, msg.version);
        this.fileName = msg.fileName;
        this.config = msg.config;
        this.selectionAnchorCoords = null;
        this.setToolbarHidden(Boolean(msg.toolbarHidden));
        this.applyThemeVariables();
        this.toolbar.syncConfig(this.config);
        // 前回閉じた位置から書き始められるよう、保存されたカーソル位置を復元する
        const restored = msg.cursorOffset ?? this.cursorRawOffset;
        this.cursorRawOffset = Math.max(0, Math.min(restored, this.text.length));
        this.reportedCursorOffset = this.cursorRawOffset;
        this.refreshLayout(true, true);
        this.computeFitZoom();
        const activeCell = this.sheetRenderer.getActiveCellElement();
        activeCell?.scrollIntoView({ block: 'center', inline: 'center' });
        // 滚动 / 居中后格子位置变了，把输入框再贴一次（输入法候选框按它定位）
        if (activeCell) this.inputController.positionAtCell(activeCell);
        this.sheetRenderer.refreshInkAfterFonts();
        break;
      }
      case 'DOCUMENT_CHANGED': {
        this.statsPanel?.close();
        const outcome = this.sync.documentChanged(msg, this.text);
        if (outcome.kind === 'adopt') {
          if (outcome.conflict) {
            this.vscode.postMessage({ type: 'PRESERVE_CONFLICT', text: this.text });
          }
          this.text = msg.text;
          this.selectionAnchorCoords = null;
          this.cursorRawOffset = Math.min(this.cursorRawOffset, this.text.length);
          // 整理/还原等外部改动：保住阅读位置，别把视图拽到光标页
          this.refreshPreservingViewport(true);
        }
        break;
      }
      case 'EDIT_RESULT': {
        if (this.editSentAt?.id === msg.id) {
          gaozhiPerf.record('roundtrip', performance.now() - this.editSentAt.at);
          this.editSentAt = undefined;
        }
        const outcome = this.sync.editResult(msg, this.text);
        if (outcome.kind === 'ignored') break;
        if (outcome.kind === 'conflict') {
          // 本地与宿主确有不同才需要保全；两边恰好相同时不再弹出冲突文档
          if (outcome.preserve) {
            this.vscode.postMessage({ type: 'PRESERVE_CONFLICT', text: this.text });
          }
          this.text = outcome.hostText;
          // 全文被宿主换掉：和 DOCUMENT_CHANGED 一样要折叠选区（铁律 9），且不能抢查找条的焦点
          this.selectionAnchorCoords = null;
          this.cursorRawOffset = Math.min(this.cursorRawOffset, this.text.length);
          this.refreshPreservingViewport(true);
          break;
        }
        // 在途期间本地又改了字：把累计改动一次发出
        this.postEdit(outcome.next);
        break;
      }
      case 'CONFIG_CHANGED': {
        this.statsPanel?.close();
        // 换书写方向时纸张长宽互换：按「视口左上角那一格」还原，而不是保住 scrollTop 像素值
        this.applyGeometryChange(() => {
          this.config = msg.config;
          this.applyThemeVariables();
        });
        this.toolbar.syncConfig(this.config);
        this.computeFitZoom();
        // 焦点还给稿纸，但只定位不滚动（否则等价于"跳到光标页"）
        if (!this.isFindBarFocused()) {
          this.inputController.focusAtCell(this.sheetRenderer.getActiveCellElement());
        }
        break;
      }
      case 'SET_TOOLBAR_HIDDEN': {
        this.setToolbarHidden(msg.hidden);
        break;
      }
      case 'FOCUS_EDITOR': {
        // 点了状态栏的番茄钟后把输入焦点还给稿纸（不滚动，也不抢查找条的焦点）
        this.requestEditorFocus();
        break;
      }
      case 'OPEN_FIND': {
        this.statsPanel.close();
        this.paperMenu.close();
        this.findBar.open();
        break;
      }
      case 'INSERT_PLAIN_TEXT': {
        const pending = this.pendingPaste;
        if (msg.id !== undefined) {
          if (!pending || pending.id !== msg.id) break;
          this.pendingPaste = undefined;
          if (this.text === pending.snapshot) {
            this.inputController.insertPlainTextAt(msg.text, pending.start, pending.end);
          } else {
            this.inputController.insertPlainText(msg.text);
          }
        } else {
          this.inputController.insertPlainText(msg.text);
        }
        this.requestEditorFocus();
        break;
      }
      case 'CLIPBOARD_RESULT': {
        const pending = this.pendingCut;
        if (msg.action === 'cut' && pending && pending.id === msg.id) {
          this.pendingCut = undefined;
          if (
            msg.ok &&
            this.text === pending.snapshot &&
            this.text.slice(pending.start, pending.end) === pending.expected
          ) {
            this.inputController.removeRange(pending.start, pending.end);
          }
        }
        break;
      }
      case 'TOGGLE_STATS_PANEL': {
        const page = this.computePageStatus();
        this.statsPanel.toggle(msg.stats, page.current, page.total);
        break;
      }
      case 'REQUEST_PAGE_STATUS': {
        this.schedulePageStatusUpdate(true);
        break;
      }
      case 'POMODORO_FINISHED': {
        const isBreak = msg.next === 'break';
        this.pomodoroNotice.show(
          isBreak
            ? `专注 ${msg.focusMinutes} 分钟结束，休息 ${msg.breakMinutes} 分钟吧`
            : '休息结束，继续下一轮专注吧',
          isBreak ? '开始休息' : '开始专注'
        );
        break;
      }
      case 'CLEAR_POMODORO_NOTICE': {
        this.pomodoroNotice.close();
        break;
      }
    }
  }

  /** 当前视口中央落在哪一页：按页面高度与间距直接算，不依赖页面 DOM 是否已建好 */
  private computePageStatus(): { current: number; total: number } {
    const total = Math.max(1, this.layout.totalPages || 1);
    const viewport = this.sheetRenderer.getViewportElement();
    const styles = getComputedStyle(viewport);
    const paddingTop = parseFloat(styles.paddingTop) || 0;
    const gap = parseFloat(styles.rowGap || styles.gap) || 0;
    const measured = parseFloat(
      viewport.style.getPropertyValue('--gaozhi-measured-page-height') || '0'
    );
    if (!Number.isFinite(measured) || measured <= 0) {
      return { current: 1, total };
    }
    const stride = measured + gap;
    const center = viewport.scrollTop + viewport.clientHeight / 2 - paddingTop;
    const current = Math.min(total, Math.max(1, Math.floor(center / stride) + 1));
    return { current, total };
  }

  /** 合并到下一帧上报页码；只有页码真的变了才发消息 */
  private schedulePageStatusUpdate(force = false): void {
    if (force) this.lastReportedPage = '';
    if (this.pageStatusScheduled) return;
    this.pageStatusScheduled = true;
    requestAnimationFrame(() => {
      this.pageStatusScheduled = false;
      const page = this.computePageStatus();
      this.statsPanel?.setPage(page.current, page.total);
      const key = `${page.current}/${page.total}`;
      if (key === this.lastReportedPage) return;
      this.lastReportedPage = key;
      this.vscode.postMessage({ type: 'PAGE_STATUS', current: page.current, total: page.total });
    });
  }

  private copySelection(): void {
    this.inputController.copySelection((text) => {
      this.vscode.postMessage({ type: 'COPY_TEXT', text });
    });
    this.requestEditorFocus();
  }

  private cutSelection(): void {
    if (!this.inputController.hasSelection()) return;
    const range = this.inputController.getSelectionContext();
    const expected = this.text.slice(range.rawStart, range.rawEnd);
    const id = ++this.clipboardRequestId;
    this.pendingCut = {
      id,
      start: range.rawStart,
      end: range.rawEnd,
      expected,
      snapshot: this.text,
    };
    this.vscode.postMessage({ type: 'COPY_TEXT', text: expected, requestId: id, action: 'cut' });
    this.requestEditorFocus();
  }

  private pasteFromClipboard(): void {
    const range = this.inputController.getSelectionContext();
    const id = ++this.clipboardRequestId;
    this.pendingPaste = {
      id,
      start: range.rawStart,
      end: range.rawEnd,
      snapshot: this.text,
    };
    this.vscode.postMessage({ type: 'REQUEST_PASTE', id });
    this.requestEditorFocus();
  }

  private selectAllFromMenu(): void {
    this.selectAllCells();
    this.requestEditorFocus();
  }

  private historyAction(action: 'undo' | 'redo'): void {
    this.vscode.postMessage({ type: 'HISTORY_ACTION', action });
    this.requestEditorFocus();
  }

  /** 顶栏内的设置变更（方向 / 格线 / 字体 / 缩放）：锚定内容重排并通知宿主保存 */
  private changeConfig(partial: Partial<GaozhiConfig>): void {
    this.applyGeometryChange(() => {
      this.config = { ...this.config, ...partial };
      this.applyThemeVariables();
    });
    this.vscode.postMessage({
      type: 'UPDATE_CONFIG',
      partialConfig: partial,
    });
  }

  /**
   * 编辑器区域几乎占满整个窗口 = VS Code 禅模式布局（侧栏与活动栏都已隐藏）。
   * 活动栏约 48px：普通模式只收起侧栏时仍有这段宽度，不能用过宽的阈值误判。
   */
  private isZenLayout(): boolean {
    const outer = window.outerWidth;
    const inner = window.innerWidth;
    return outer > 0 && inner > 0 && outer - inner <= 28;
  }

  /** 从 VS Code 自带菜单 / 快捷键进禅模式时扩展收不到命令，用布局变化识别并通知宿主同步顶栏 */
  private reportZenLayoutIfChanged(): void {
    const zen = this.isZenLayout();
    if (this.reportedZenLayout === zen) return;
    this.reportedZenLayout = zen;
    this.vscode.postMessage({ type: 'ZEN_LAYOUT_CHANGED', zen });
  }

  /** 把焦点还给稿纸；查找条开着时不要抢它的焦点 */
  private requestEditorFocus(): void {
    if (this.findBar?.isVisible) {
      return;
    }
    this.inputController.focusAtCell(this.sheetRenderer.getActiveCellElement());
  }

  /** 禅模式收起 / 展开顶栏；顶栏高度变化会改变稿纸可用高度，要同步隐藏输入框位置与「适应窗口」 */
  private setToolbarHidden(hidden: boolean): void {
    if (this.toolbarHidden === hidden) {
      return;
    }
    this.toolbarHidden = hidden;
    this.toolbar.setHidden(hidden);
    this.paperMenu?.close();
    requestAnimationFrame(() => {
      const activeCell = this.sheetRenderer.getActiveCellElement();
      if (activeCell) {
        this.inputController.positionAtCell(activeCell);
      }
      if ((this.config.zoom ?? 1) === 0) {
        this.computeFitZoom();
      }
      this.schedulePageStatusUpdate();
    });
  }

  /** 焦点是否在查找条内（此时任何"自动聚焦稿纸"都必须让路） */
  private isFindBarFocused(): boolean {
    const active = document.activeElement;
    if (!active || !this.findBar?.isVisible) {
      return false;
    }
    return Boolean(active.closest('.gaozhi-find-bar'));
  }

  private applyLocalTextEdit(
    newText: string,
    newCursorOffset: number,
    focusInput: boolean = true
  ): void {
    const started = performance.now();
    this.statsPanel?.close();
    const edit = computeMinimalEdit(this.text, newText);
    const hint = edit ? { previous: this.text, edit } : undefined;
    this.text = newText;
    this.cursorRawOffset = newCursorOffset;
    // 程序化改字（替换、整理等）必须折叠选区：否则锚点还停在点击处，
    // 光标每次跳到下一处匹配，就会画出一段"跟着走"的选区虚线框
    this.selectionAnchorCoords = null;
    this.refreshLayout(focusInput, true, hint);
    // 有在途请求时 localEdited 返回 null：等结果回来再把累计改动一次发出
    this.postEdit(this.sync.localEdited(this.text, hint));
    gaozhiPerf.record('keystroke', performance.now() - started);
  }

  /**
   * 重绘但保住当前阅读位置。
   * 外部改字（整理：引号/段间空行/首行缩进、备份还原等）会让全文重排，
   * 如果顺手把光标所在页滚进视野，正在别处阅读的人就会被拽走。
   */
  private refreshPreservingViewport(recomputeCoordsFromOffset: boolean): void {
    const scroller = this.sheetRenderer.getViewportElement();
    const keepTop = scroller.scrollTop;
    const keepLeft = scroller.scrollLeft;
    this.refreshLayout(false, recomputeCoordsFromOffset);
    scroller.scrollTop = keepTop;
    scroller.scrollLeft = keepLeft;
    // 只把隐形输入框贴到当前格，不改焦点、不滚动
    this.inputController.positionAtCell(this.sheetRenderer.getActiveCellElement());
  }

  /** 只把改动片段发给宿主（不再是全文） */
  private postEdit(edit: EditPayload | null): void {
    if (!edit) return;
    this.editSentAt = { id: edit.id, at: performance.now() };
    this.vscode.postMessage({ type: 'EDIT_TEXT', ...edit });
  }

  /** 光标出了视口就滚回来，并把 textarea 对到当前格、保证它拿着焦点 */
  private revealCursorAndFocus(): void {
    if (this.isFindBarFocused()) {
      // 用户在查找条里操作时，光标移动不代表要回去打字
      return;
    }
    const activeCell = this.sheetRenderer.getActiveCellElement();
    if (activeCell) {
      const rect = activeCell.getBoundingClientRect();
      const vp = this.sheetRenderer.getViewportElement().getBoundingClientRect();
      const offscreen =
        rect.top < vp.top || rect.bottom > vp.bottom || rect.left < vp.left || rect.right > vp.right;
      if (offscreen) {
        activeCell.scrollIntoView({ block: 'nearest', inline: 'nearest' });
      }
    }
    this.inputController.focusAtCell(activeCell, { onlyIfNeeded: true });
  }

  /**
   * 只有光标/选区变了（文字、布局都没变）：不必走 render()。
   * 点击、拖选、方向键、全选都走这里——原来点击/拖选每挪一格都完整跑一遍 render
   * （给每个可见页重算内容指纹），查找条打开时还会把整篇重新搜索并滚动到匹配处，
   * 导致点一下格子视图就被拽走。
   */
  private refreshCursorOnly(): void {
    this.statsPanel?.close();
    this.sheetRenderer.updateCursor(this.cursorCoords, this.selectionAnchorCoords);
    this.reportSelectionStats();
    this.scheduleCursorReport();
    this.revealCursorAndFocus();
  }

  private refreshLayout(
    focusInput: boolean,
    recomputeCoordsFromOffset: boolean = false,
    hint?: TextEditHint
  ): void {
    const oldLines = this.layout.pages[0]?.lines;
    const gridChanged = oldLines?.length !== this.config.linesPerPage ||
      oldLines[0]?.cells.length !== this.config.charsPerLine;
    const anchorOffset = gridChanged && this.selectionAnchorCoords
      ? gridCoordsToRawOffset(this.layout, this.selectionAnchorCoords)
      : undefined;
    // 增量排版只重排改动段落。布局里的旧行可能原地移动，只保留最新结果。
    this.layout = this.layoutEngine.update(
      this.text,
      this.config.charsPerLine,
      this.config.linesPerPage,
      hint
    );
    if (gridChanged || recomputeCoordsFromOffset) {
      this.cursorCoords = rawOffsetToGridCoords(this.layout, this.cursorRawOffset);
    }
    if (anchorOffset !== undefined) {
      this.selectionAnchorCoords = rawOffsetToGridCoords(this.layout, anchorOffset);
    }

    this.sheetRenderer.render(
      this.layout,
      this.config,
      this.cursorCoords,
      this.fileName
    );
    // 未重建的页面不会带最新光标/选区，这里统一再刷一遍（只改类，不动 DOM）
    this.sheetRenderer.updateCursor(this.cursorCoords, this.selectionAnchorCoords);
    this.reportSelectionStats();
    // 重绘会重建页面 DOM：查找高亮要重贴；文字变了匹配数也可能变，计数一并刷新。
    // 注意不能只在「原本有命中」时才重算——把最后一个匹配删掉后也该显示「无结果」。
    // scroll=false：这是重绘，不是用户在翻查找结果，不能把视图从光标处拽走。
    if (this.findBar?.isVisible && this.findBar.queryText) {
      const status = this.runFind(this.findBar.queryText, true, false);
      this.findBar.setStatus(status);
    }

    this.scheduleCursorReport();
    this.schedulePageStatusUpdate();

    if (focusInput) {
      this.revealCursorAndFocus();
    }
  }

  /** 计算匹配并高亮；返回总数与当前位置（从 1 开始，便于界面显示） */
  private runFind(
    query: string,
    keepIndex = false,
    scroll = true
  ): { total: number; current: number } {
    const previousIndex = this.findIndex;
    this.findMatches = [];
    this.findIndex = 0;
    if (!query) {
      this.clearFindHighlight();
      return { total: 0, current: 0 };
    }
    // toLowerCase 对个别字符（如 İ）会改变长度，偏移就和原文对不上了——长度变了就退回区分大小写
    const lowerText = this.text.toLowerCase();
    const lowerQuery = query.toLowerCase();
    const haystack = lowerText.length === this.text.length ? lowerText : this.text;
    const needle = lowerQuery.length === query.length ? lowerQuery : query;
    let from = 0;
    while (from <= haystack.length) {
      const at = haystack.indexOf(needle, from);
      if (at === -1) break;
      this.findMatches.push({ start: at, end: at + needle.length });
      from = at + Math.max(1, needle.length);
    }
    if (keepIndex && this.findMatches.length > 0) {
      this.findIndex = Math.min(previousIndex, this.findMatches.length - 1);
    }
    this.highlightMatches();
    if (scroll) this.scrollToMatch(this.findIndex);
    return this.findStatus();
  }

  private findStatus(): { total: number; current: number } {
    return {
      total: this.findMatches.length,
      current: this.findMatches.length ? this.findIndex + 1 : 0,
    };
  }

  /**
   * 查找条关闭后匹配会被清空，再次打开时查询框里还留着上次的词：
   * 此时按 Enter/替换，应当先重新搜索，而不是报「无结果」。
   */
  private ensureFindMatches(): void {
    if (this.findMatches.length === 0 && this.findBar.queryText) {
      this.runFind(this.findBar.queryText);
    }
  }

  private moveFind(delta: number): { total: number; current: number } {
    this.ensureFindMatches();
    if (this.findMatches.length === 0) {
      return { total: 0, current: 0 };
    }
    this.findIndex = (this.findIndex + delta + this.findMatches.length) % this.findMatches.length;
    this.highlightMatches();
    this.scrollToMatch(this.findIndex);
    return this.findStatus();
  }

  /**
   * 把匹配区间映射成格子，加 is-found / is-found-current 类。
   * 偏移取自「当前布局」而不是 DOM（缓存页内容没变时 DOM 里的偏移会过期）；
   * 匹配按起点有序，二分查找——原来每处匹配调两次 rawOffsetToGridCoords（各扫一遍全文），
   * 20 万字里搜「的」（约 2.5 万处）要卡十几秒，且打开查找条后每次按键、点击都会重来一遍。
   */
  private highlightMatches(): void {
    this.clearFindHighlight();
    const matches = this.findMatches;
    if (matches.length === 0) return;
    const current = matches[this.findIndex];

    this.sheetRenderer.forEachRenderedCell((el, cell) => {
      const token = cell.token;
      if (!token) return;
      // 悬挂标点与本格同居：本格的区间延伸到悬挂字符末尾，匹配到悬挂标点时本格也亮
      const hang = cell.hangingTokens[cell.hangingTokens.length - 1];
      const start = token.rawStart;
      const end = hang ? hang.rawEnd : token.rawEnd;
      if (firstOverlappingIndex(matches, start, end) === -1) return;
      el.classList.add('is-found');
      if (current && rangesOverlap(start, end, current.start, current.end)) {
        el.classList.add('is-found-current');
      }
    });
  }

  private clearFindHighlight(): void {
    for (const [, entry] of this.sheetRenderer.entries()) {
      entry.el
        .querySelectorAll<HTMLElement>('.gaozhi-cell.is-found, .gaozhi-cell.is-found-current')
        .forEach((el) => el.classList.remove('is-found', 'is-found-current'));
    }
  }

  private clearFind(): void {
    this.findMatches = [];
    this.findIndex = 0;
    this.clearFindHighlight();
  }

  private scrollToMatch(index: number): void {
    const match = this.findMatches[index];
    if (!match) return;
    const coords = rawOffsetToGridCoords(this.layout, match.start);
    // 匹配所在页若已被回收（离视口远），ensureCellElement 会就地重建，否则「下一个」在长文里会没反应
    const el = this.sheetRenderer.ensureCellElement(coords.globalLineIndex, coords.cellIndex);
    el?.scrollIntoView({ block: 'center', inline: 'center' });
  }

  private replaceCurrent(replacement: string): { total: number; current: number } {
    this.ensureFindMatches();
    const match = this.findMatches[this.findIndex];
    if (!match) {
      return { total: 0, current: 0 };
    }
    const next = this.text.slice(0, match.start) + replacement + this.text.slice(match.end);
    // focusInput=false：焦点必须留在查找条，否则连按 Enter 替换时，第二下回车会落进稿纸变成换行。
    // 重绘时 refreshLayout 已按新文本重新搜索（保留序号，等于停在下一处），这里只需滚到那里。
    this.applyLocalTextEdit(next, match.start + replacement.length, false);
    this.scrollToMatch(this.findIndex);
    return this.findStatus();
  }

  private replaceAll(replacement: string): { total: number; current: number } {
    this.ensureFindMatches();
    if (this.findMatches.length === 0) {
      return { total: 0, current: 0 };
    }
    let result = '';
    let cursor = 0;
    for (const m of this.findMatches) {
      result += this.text.slice(cursor, m.start) + replacement;
      cursor = m.end;
    }
    result += this.text.slice(cursor);
    const firstStart = this.findMatches[0].start;
    // 同 replaceCurrent：不抢查找条焦点。重绘会按新文本重新搜索——
    // 替换内容若仍含查询词，高亮与计数据实反映剩余命中，而不是清空匹配却留着高亮。
    this.applyLocalTextEdit(result, firstStart, false);
    return this.findStatus();
  }

  /** Cmd/Ctrl+A：选中整篇稿件的全部文字格 */
  private selectAllCells(): void {
    const range = getSelectAllCoords(this.layout);
    if (!range) {
      return;
    }
    this.selectionAnchorCoords = range.anchor;
    this.cursorCoords = range.focus;
    this.cursorRawOffset = this.text.length;
    this.refreshCursorOnly();
  }

  /** カーソル位置を Host に知らせ、次回開いた時にその位置から表示できるようにする */
  /** 上报选区字数：有选区时报「选中 N 字」，无选区时报 null（状态栏恢复全文统计） */
  private reportSelectionStats(): void {
    const anchor = this.selectionAnchorCoords;
    const cursor = this.cursorCoords;
    if (!anchor || (anchor.globalLineIndex === cursor.globalLineIndex && anchor.cellIndex === cursor.cellIndex)) {
      this.postSelectionStats(null);
      return;
    }
    // 用现成的选区范围函数：它按「整格」取区间（含最后一格），
    // 之前自己用格子的起点算端点，会把选中的最后一个字漏掉（选4个字显示3）
    const info = getSelectedRangeInfo(this.layout, this.text, anchor, cursor);
    if (!info.hasMultiSelection || info.rawEnd <= info.rawStart) {
      this.postSelectionStats(null);
      return;
    }
    const picked = this.text.slice(info.rawStart, info.rawEnd).replace(/[\s　]/g, '');
    this.postSelectionStats(picked.length ? Array.from(picked).length : null);
  }

  private postSelectionStats(chars: number | null): void {
    if (chars === this.lastSelectionChars) {
      return;
    }
    this.lastSelectionChars = chars;
    if (this.selectionStatsTimer) {
      clearTimeout(this.selectionStatsTimer);
    }
    this.selectionStatsTimer = setTimeout(() => {
      this.selectionStatsTimer = undefined;
      this.vscode.postMessage({ type: 'SELECTION_STATS', chars: this.lastSelectionChars });
    }, 120);
  }

  private scheduleCursorReport(): void {
    if (this.cursorRawOffset === this.reportedCursorOffset) return;
    if (this.cursorReportTimer) clearTimeout(this.cursorReportTimer);
    this.cursorReportTimer = setTimeout(() => {
      this.cursorReportTimer = undefined;
      if (this.cursorRawOffset === this.reportedCursorOffset) return;
      this.reportedCursorOffset = this.cursorRawOffset;
      this.vscode.postMessage({ type: 'CURSOR_CHANGED', offset: this.cursorRawOffset });
    }, 500);
  }
}

window.addEventListener('DOMContentLoaded', () => {
  const appRoot = document.getElementById('gaozhi-root');
  if (appRoot) {
    new GaozhiWebviewApp(appRoot);
  }
});
