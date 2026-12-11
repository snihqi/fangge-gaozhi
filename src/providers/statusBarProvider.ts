/**
 * Status Bar Counter Provider (ステータスバー文字数・原稿用紙枚数リアルタイム表示)
 */

import * as vscode from 'vscode';
import { countManuscript } from '../core/counter';

export class StatusBarCounterProvider implements vscode.Disposable {
  private readonly statusBarItem: vscode.StatusBarItem;
  private isFolderEnabled: boolean = false;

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

    const stats = countManuscript(document.getText(), charsPerLine, linesPerPage);
    this.statusBarItem.text = `$(book) ${stats.effectiveChars.toLocaleString()} 字 | 400字×${stats.sheets400} 页 (实际 ${stats.layoutPages} 页/${stats.layoutLines} 行)`;
    this.statusBarItem.show();
  }

  public dispose(): void {
    this.statusBarItem.dispose();
  }
}
