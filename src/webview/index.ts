/**
 * Webview Entrypoint (原稿用紙カスタムエディタ フロントエンドメイン)
 */

import {
  compareGridCoords,
  getSelectAllCoords,
  getSelectedRangeInfo,
  GridCursorCoords,
  gridCoordsToRawOffset,
  rawOffsetToGridCoords,
} from '../core/cursorLogic';
import { DocumentLayoutResult, layoutDocument } from '../core/layoutEngine';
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

declare function acquireVsCodeApi(): {
  postMessage(msg: WebviewToHostMessage): void;
  getState(): unknown;
  setState(state: unknown): void;
};

/** 读取 provider 注入到页面的初始配置（避免首屏先用默认配色再"闪一下"） */
function readInjectedConfig(): Partial<GaozhiConfig> | null {
  const injected = (window as unknown as { __gaozhiInitialConfig?: unknown }).__gaozhiInitialConfig;
  if (!injected || typeof injected !== 'object') {
    return null;
  }
  return injected as Partial<GaozhiConfig>;
}

class GaozhiWebviewApp {
  private readonly vscode = acquireVsCodeApi();
  private text: string = '';
  private version: number = 0;
  private pendingEdit: string | null = null;
  private fileName: string = '未命名';
  private config: GaozhiConfig = sanitizeGaozhiConfig({
    ...DEFAULT_GAOZHI_CONFIG,
    ...(readInjectedConfig() ?? {}),
  });
  private layout: DocumentLayoutResult = layoutDocument('', 20, 20);
  private layoutKey: string | undefined;
  /** zoom=0（适应窗口）时按视口算出的实际倍率 */
  private fitZoom = 1;
  private fitResizeObserver: ResizeObserver | undefined;
  private cursorRawOffset: number = 0;
  private cursorCoords: GridCursorCoords = { globalLineIndex: 0, cellIndex: 0 };
  private selectionAnchorCoords: GridCursorCoords | null = null;
  private reportedCursorOffset: number | undefined;
  private cursorReportTimer: ReturnType<typeof setTimeout> | undefined;

  private readonly toolbar: EditorToolbar;
  private readonly sheetRenderer: GaozhiSheetRenderer;
  private readonly inputController: GridInputController;

  constructor(rootContainer: HTMLElement) {
    this.applyThemeVariables();

    this.toolbar = new EditorToolbar(rootContainer, {
      onConfigChange: (partial) => {
        this.config = { ...this.config, ...partial };
        this.applyThemeVariables();
        this.refreshLayout(false);
        this.vscode.postMessage({
          type: 'UPDATE_CONFIG',
          partialConfig: partial,
        });
      },
      onNotify: (message) => this.vscode.postMessage({ type: 'NOTIFY', message }),
      onToggleQuotes: () => this.vscode.postMessage({ type: 'TOGGLE_QUOTES' }),
      onToggleBlankLines: () => this.vscode.postMessage({ type: 'TOGGLE_BLANK_LINES' }),
      onToggleIndent: () => this.vscode.postMessage({ type: 'TOGGLE_INDENT' }),
    });

    this.sheetRenderer = new GaozhiSheetRenderer(rootContainer, {
      onCellClick: (coords, cell, line, _cellEl, shiftKey) => {
        if (shiftKey) {
          if (!this.selectionAnchorCoords) {
            this.selectionAnchorCoords = { ...this.cursorCoords };
          }
        } else {
          this.selectionAnchorCoords = { ...coords };
        }
        this.cursorCoords = coords;
        this.cursorRawOffset = cell.token
          ? cell.token.rawStart
          : line.paragraphIndex === -1
            ? this.text.length
            : line.lineEndRawOffset;
        this.refreshLayout(true);
      },
      onCellDragSelect: (coords, cell, line) => {
        if (!this.selectionAnchorCoords) {
          this.selectionAnchorCoords = { ...this.cursorCoords };
        }
        if (compareGridCoords(this.cursorCoords, coords) === 0) {
          return;
        }
        this.cursorCoords = coords;
        this.cursorRawOffset = cell.token
          ? cell.token.rawStart
          : line.paragraphIndex === -1
            ? this.text.length
            : line.lineEndRawOffset;
        this.refreshLayout(true);
      },
    });

    // 窗口尺寸变化时，若处于「适应窗口」模式则重新计算倍率
    this.fitResizeObserver = new ResizeObserver(() => {
      if ((this.config.zoom ?? 1) !== 0) {
        return;
      }
      requestAnimationFrame(() => this.computeFitZoom());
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
        this.refreshLayout(true);
      },
      onSelectAll: () => this.selectAllCells(),
    });

    this.sheetRenderer.getViewportElement().addEventListener('scroll', () => {
      const activeCell = this.sheetRenderer.getActiveCellElement();
      if (activeCell) {
        this.inputController.focusAtCell(activeCell);
      }
    });

    window.addEventListener('message', (event: MessageEvent<HostToWebviewMessage>) => {
      this.handleHostMessage(event.data);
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
    this.applyThemeVariables();
    this.refreshLayout(false);
  }

  private handleHostMessage(msg: HostToWebviewMessage): void {
    switch (msg.type) {
      case 'INIT_DOCUMENT': {
        this.text = msg.text;
        this.version = msg.version;
        this.fileName = msg.fileName;
        this.config = msg.config;
        this.selectionAnchorCoords = null;
        this.applyThemeVariables();
        this.toolbar.syncConfig(this.config);
        // 前回閉じた位置から書き始められるよう、保存されたカーソル位置を復元する
        const restored = msg.cursorOffset ?? this.cursorRawOffset;
        this.cursorRawOffset = Math.max(0, Math.min(restored, this.text.length));
        this.reportedCursorOffset = this.cursorRawOffset;
        this.refreshLayout(true, true);
        this.computeFitZoom();
        this.sheetRenderer.getActiveCellElement()?.scrollIntoView({ block: 'center', inline: 'center' });
        break;
      }
      case 'DOCUMENT_CHANGED': {
        if (msg.text !== this.text) {
          if (this.pendingEdit !== null) {
            this.vscode.postMessage({ type: 'PRESERVE_CONFLICT', text: this.text });
            this.pendingEdit = null;
          }
          this.text = msg.text;
          this.version = msg.version;
          this.selectionAnchorCoords = null;
          this.cursorRawOffset = Math.min(this.cursorRawOffset, this.text.length);
          this.refreshLayout(true, true);
        } else this.version = msg.version;
        break;
      }
      case 'EDIT_RESULT': {
        if (this.pendingEdit === null) break;
        const sent = this.pendingEdit;
        this.pendingEdit = null;
        if (!msg.accepted || msg.text !== sent) {
          this.vscode.postMessage({ type: 'PRESERVE_CONFLICT', text: this.text });
          this.text = msg.text;
          this.version = msg.version;
          this.cursorRawOffset = Math.min(this.cursorRawOffset, this.text.length);
          this.refreshLayout(true, true);
          break;
        }
        this.version = msg.version;
        if (this.text !== sent) this.sendPendingEdit();
        break;
      }
      case 'CONFIG_CHANGED': {
        this.config = msg.config;
        this.applyThemeVariables();
        this.toolbar.syncConfig(this.config);
        this.refreshLayout(false);
        this.computeFitZoom();
        break;
      }
    }
  }

  private applyLocalTextEdit(newText: string, newCursorOffset: number): void {
    this.text = newText;
    this.cursorRawOffset = newCursorOffset;
    this.refreshLayout(true, true);
    if (this.pendingEdit === null) this.sendPendingEdit();
  }

  private sendPendingEdit(): void {
    this.pendingEdit = this.text;
    this.vscode.postMessage({ type: 'EDIT_TEXT', text: this.text, version: this.version });
  }

  private refreshLayout(focusInput: boolean, recomputeCoordsFromOffset: boolean = false): void {
    const key = `${this.config.charsPerLine}:${this.config.linesPerPage}:${this.text}`;
    if (key !== this.layoutKey) {
      this.layout = layoutDocument(this.text, this.config.charsPerLine, this.config.linesPerPage);
      this.layoutKey = key;
    }
    if (recomputeCoordsFromOffset) {
      this.cursorCoords = rawOffsetToGridCoords(this.layout, this.cursorRawOffset);
    }

    this.sheetRenderer.render(
      this.layout,
      this.config,
      this.cursorCoords,
      this.selectionAnchorCoords,
      this.fileName
    );

    this.scheduleCursorReport();

    if (focusInput) {
      const activeCell = this.sheetRenderer.getActiveCellElement();
      if (activeCell) {
        activeCell.scrollIntoView({ block: 'nearest', inline: 'nearest' });
      }
      this.inputController.focusAtCell(activeCell);
    }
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
    this.refreshLayout(true);
  }

  /** カーソル位置を Host に知らせ、次回開いた時にその位置から表示できるようにする */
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
