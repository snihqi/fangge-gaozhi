/**
 * Status Bar Counter Provider (ステータスバー文字数・原稿用紙枚数リアルタイム表示)
 */

import * as vscode from 'vscode';
import { countManuscript, LineCounter } from '../core/counter';
import type { StatsSnapshot } from '../core/theme';

export class StatusBarCounterProvider implements vscode.Disposable {
  private readonly statusBarItem: vscode.StatusBarItem;
  private isFolderEnabled: boolean = false;
  private lastText = '';
  private selectionChars: number | null = null;
  private lastDims = { charsPerLine: 20, linesPerPage: 20 };
  private lastStats: ReturnType<typeof countManuscript> | undefined;
  private docUri = '';
  private document: vscode.TextDocument | undefined;
  private documentVersion = -1;
  private currentPage = 0;
  private totalPages = 0;
  /** 复用同一个计数器：停手后重算只重排改动的段落（140 万字 1243ms → 十毫秒级） */
  private counter = new LineCounter();

  constructor() {
    this.statusBarItem = vscode.window.createStatusBarItem(
      vscode.StatusBarAlignment.Right,
      100
    );
    this.statusBarItem.name = '稿纸字数统计';
    this.statusBarItem.command = 'gaozhi.showWordStats';
    this.statusBarItem.tooltip =
      '稿纸字数统计（点击查看详细统计）';
  }

  public setFolderEnabled(enabled: boolean): void {
    this.isFolderEnabled = enabled;
    if (!enabled) {
      this.clearDocumentState();
      this.statusBarItem.hide();
    }
  }

  /** 隐藏/切换文档时清空文档派生状态，避免延迟消息拿旧数据重新点亮状态栏 */
  private clearDocumentState(): void {
    this.docUri = '';
    this.document = undefined;
    this.documentVersion = -1;
    this.lastText = '';
    this.lastStats = undefined;
    this.selectionChars = null;
    this.currentPage = 0;
    this.totalPages = 0;
    this.counter = new LineCounter();
  }

  public updateForDocument(
    document: vscode.TextDocument | undefined,
    charsPerLine: number = 20,
    linesPerPage: number = 20
  ): void {
    if (!this.isFolderEnabled || !document) {
      this.clearDocumentState();
      this.statusBarItem.hide();
      return;
    }

    const fileName = document.fileName.toLowerCase();
    if (!fileName.endsWith('.txt') && !fileName.endsWith('.md')) {
      this.clearDocumentState();
      this.statusBarItem.hide();
      return;
    }

    const sameDocument = document === this.document;
    const textChanged = !sameDocument || document.version !== this.documentVersion;
    const gridChanged = this.lastDims.charsPerLine !== charsPerLine ||
      this.lastDims.linesPerPage !== linesPerPage;
    if (!textChanged && !gridChanged) return;
    if (!sameDocument) {
      this.clearDocumentState();
      this.document = document;
      this.docUri = document.uri.toString();
    }
    this.lastDims = { charsPerLine, linesPerPage };
    if (textChanged) {
      this.lastText = document.getText();
      this.documentVersion = document.version;
      this.selectionChars = null;
    }
    this.lastStats = undefined;
    this.render();
  }

  /** 选中文字时更新字数；带 docUri 时只接受当前状态栏所属稿件，防止延迟消息串稿 */
  public setSelectionChars(chars: number | null, docUri?: string): void {
    if (docUri !== undefined && docUri !== this.docUri) return;
    const selected = chars && chars > 0 ? chars : null;
    if (selected === this.selectionChars) return;
    this.selectionChars = selected;
    this.render();
  }

  private render(): void {
    if (!this.isFolderEnabled) {
      this.statusBarItem.hide();
      return;
    }
    if (!this.lastText) {
      this.statusBarItem.hide();
      return;
    }
    // 选区字数每次变化都会走到这里；全文统计走增量计数，文本没变就直接复用
    const stats =
      this.lastStats ??
      (this.lastStats = countManuscript(
        this.lastText,
        this.lastDims.charsPerLine,
        this.lastDims.linesPerPage,
        this.counter
      ));
    const pageText =
      this.totalPages > 0 && this.currentPage > 0
        ? `${this.currentPage}/${this.totalPages} 页`
        : `${stats.layoutPages} 页`;
    const count = stats.effectiveChars.toLocaleString();
    const total = `${count} 字 · ${pageText}`;
    const selected = this.selectionChars;
    // 选中时沿用普通样式：选中字数/全文字数 · 当前页/总页数
    this.statusBarItem.text =
      selected === null
        ? `$(book) ${total}`
        : `$(book) ${selected.toLocaleString()} 字/${count} 字 · ${pageText}`;
    const currentLine =
      this.totalPages > 0 && this.currentPage > 0
        ? `当前页：${this.currentPage} / ${this.totalPages} 页\n`
        : '';
    this.statusBarItem.tooltip =
      `${selected === null ? '' : `选中 ${selected.toLocaleString()} 字\n`}` +
      `全文 ${count} 字\n` +
      currentLine +
      `实际排版：${stats.layoutPages} 页 / ${stats.layoutLines} 行\n` +
      `400 字稿纸折算：${stats.sheets400} 页\n` +
      '点击查看统计面板';
    this.statusBarItem.show();
  }

  /** 滚动/重排后由稿纸 webview 上报当前页（只在页码变化时调用） */
  public setPageStatus(docUri: string, current: number, total: number): void {
    if (docUri !== this.docUri) return;
    if (this.currentPage === current && this.totalPages === total) return;
    this.currentPage = current;
    this.totalPages = total;
    if (this.isFolderEnabled && this.lastText) this.render();
  }

  /** 点击状态栏时交给稿纸浮层显示的统计快照 */
  public getSnapshot(): StatsSnapshot | undefined {
    const stats = this.lastStats;
    if (!stats) return undefined;
    return {
      effectiveChars: stats.effectiveChars,
      sheets400: stats.sheets400,
      layoutLines: stats.layoutLines,
      selectionChars: this.selectionChars,
    };
  }

  /** 没有稿纸浮层可用时的兜底：用下拉面板列出同样的统计信息 */
  public showDetails(): void {
    const stats = this.lastStats;
    if (!stats) return;
    const lines: string[] = [];
    if (this.selectionChars !== null) {
      lines.push(`选中 ${this.selectionChars.toLocaleString()} 字`);
    }
    lines.push(`全文 ${stats.effectiveChars.toLocaleString()} 字`);
    if (this.totalPages > 0 && this.currentPage > 0) {
      lines.push(`当前页：${this.currentPage} / ${this.totalPages} 页`);
    }
    lines.push(`实际排版：${stats.layoutPages} 页 / ${stats.layoutLines} 行`);
    lines.push(`400 字稿纸折算：${stats.sheets400} 页`);
    void vscode.window.showQuickPick(
      lines.map((label) => ({ label })),
      { title: '字数统计', placeHolder: '字数与页数统计（按 Esc 关闭）' }
    );
  }

  public dispose(): void {
    this.statusBarItem.dispose();
  }
}
