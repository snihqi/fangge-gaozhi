/**
 * Status Bar Counter Provider (ステータスバー文字数・原稿用紙枚数リアルタイム表示)
 */

import * as vscode from 'vscode';
import { countManuscript, LineCounter } from '../core/counter';

export class StatusBarCounterProvider implements vscode.Disposable {
  private readonly statusBarItem: vscode.StatusBarItem;
  private isFolderEnabled: boolean = false;
  private lastText = '';
  private selectionChars: number | null = null;
  private lastDims = { charsPerLine: 20, linesPerPage: 20 };
  private lastStats: ReturnType<typeof countManuscript> | undefined;
  /** 复用同一个计数器：停手后重算只重排改动的段落（140 万字 1243ms → 十毫秒级） */
  private readonly counter = new LineCounter();


  constructor() {
    this.statusBarItem = vscode.window.createStatusBarItem(
      vscode.StatusBarAlignment.Right,
      100
    );
    this.statusBarItem.command = 'gaozhi.exportHtml';
    this.statusBarItem.tooltip =
      '稿纸字数统计（点击可导出当前稿件的排版 HTML / PDF 打印文件）';
  }

  public setFolderEnabled(enabled: boolean): void {
    this.isFolderEnabled = enabled;
    if (!enabled) {
      this.statusBarItem.hide();
    }
  }

  public updateForDocument(
    document: vscode.TextDocument | undefined,
    charsPerLine: number = 20,
    linesPerPage: number = 20
  ): void {
    if (!this.isFolderEnabled || !document) {
      this.statusBarItem.hide();
      return;
    }

    const fileName = document.fileName.toLowerCase();
    if (!fileName.endsWith('.txt') && !fileName.endsWith('.md')) {
      this.statusBarItem.hide();
      return;
    }

    this.lastDims = { charsPerLine, linesPerPage };
    this.lastText = document.getText();
    this.lastStats = undefined; // 文本/版式变了，统计作废
    this.selectionChars = null;
    this.render();
  }

  /** 选中文字时显示「选中 N 字」，取消选中（传 null）恢复全文统计 */
  public setSelectionChars(chars: number | null): void {
    this.selectionChars = chars && chars > 0 ? chars : null;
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
    const total = `${stats.effectiveChars.toLocaleString()} 字 | 400字×${stats.sheets400} 页 (实际 ${stats.layoutPages} 页/${stats.layoutLines} 行)`;
    this.statusBarItem.text =
      this.selectionChars === null
        ? `$(book) ${total}`
        : `$(book) 选中 ${this.selectionChars.toLocaleString()} 字 ／ 全文 ${stats.effectiveChars.toLocaleString()} 字`;
    this.statusBarItem.show();
  }

  public dispose(): void {
    this.statusBarItem.dispose();
  }
}
