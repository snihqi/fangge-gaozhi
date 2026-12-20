/**
 * 稿纸统计浮层：点击底部状态栏的字数统计时，在右下角弹出一块与顶栏下拉同风格的面板。
 */

import { StatsSnapshot } from '../../core/theme';

export class StatsPanel {
  private readonly el: HTMLElement;
  private readonly totalValue: HTMLElement;
  private readonly pageValue: HTMLElement;
  private readonly actualValue: HTMLElement;
  private readonly sheetsValue: HTMLElement;
  private readonly selectionRow: HTMLElement;
  private readonly selectionValue: HTMLElement;
  private openFlag = false;
  private layoutLines = 0;

  constructor(container: HTMLElement) {
    this.el = document.createElement('div');
    this.el.className = 'gaozhi-stats-panel';
    this.el.setAttribute('role', 'dialog');
    this.el.setAttribute('aria-label', '字数统计');

    const title = document.createElement('div');
    title.className = 'gaozhi-stats-title';
    title.textContent = '字数统计';
    this.el.appendChild(title);

    this.totalValue = this.addRow('全文', this.el);
    this.pageValue = this.addRow('当前页', this.el);
    this.actualValue = this.addRow('实际排版', this.el);
    this.sheetsValue = this.addRow('400 字稿纸', this.el);

    const selRow = document.createElement('div');
    selRow.className = 'gaozhi-stats-row';
    selRow.hidden = true;
    const selLabel = document.createElement('span');
    selLabel.className = 'gaozhi-stats-label';
    selLabel.textContent = '选中';
    const selVal = document.createElement('span');
    selVal.className = 'gaozhi-stats-value';
    selRow.append(selLabel, selVal);
    this.el.appendChild(selRow);
    this.selectionRow = selRow;
    this.selectionValue = selVal;

    container.appendChild(this.el);
    document.addEventListener(
      'pointerdown',
      (event) => {
        if (this.openFlag && !this.el.contains(event.target as Node)) {
          this.close();
        }
      },
      true
    );
  }

  private addRow(label: string, parent: HTMLElement): HTMLElement {
    const row = document.createElement('div');
    row.className = 'gaozhi-stats-row';
    const labelEl = document.createElement('span');
    labelEl.className = 'gaozhi-stats-label';
    labelEl.textContent = label;
    const value = document.createElement('span');
    value.className = 'gaozhi-stats-value';
    row.append(labelEl, value);
    parent.appendChild(row);
    return value;
  }

  public get isOpen(): boolean {
    return this.openFlag;
  }

  public toggle(stats: StatsSnapshot, current: number, total: number): void {
    if (this.openFlag) {
      this.close();
    } else {
      this.open(stats, current, total);
    }
  }

  public open(stats: StatsSnapshot, current: number, total: number): void {
    this.layoutLines = stats.layoutLines;
    this.totalValue.textContent = `${stats.effectiveChars.toLocaleString()} 字`;
    this.sheetsValue.textContent = `${stats.sheets400} 页`;
    this.setPage(current, total);
    if (stats.selectionChars !== null && stats.selectionChars > 0) {
      this.selectionValue.textContent = `${stats.selectionChars.toLocaleString()} 字`;
      this.selectionRow.hidden = false;
    } else {
      this.selectionRow.hidden = true;
    }
    this.el.classList.add('is-open');
    this.openFlag = true;
  }

  public close(): void {
    if (!this.openFlag) return;
    this.openFlag = false;
    this.el.classList.remove('is-open');
  }

  public setPage(current: number, total: number): void {
    this.pageValue.textContent = `${current} / ${total} 页`;
    this.actualValue.textContent = `${total} 页 / ${this.layoutLines} 行`;
  }
}
