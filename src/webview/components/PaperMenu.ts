/**
 * 稿纸右键菜单：顶层是常用编辑操作，较复杂的设定收进「稿纸设置 ▸」分级子菜单。
 * 书写方向 / 格线配色 / 正文字体 / 缩放 / 整理 每一项都是一列紧凑菜单，只显示当前值。
 */

import {
  BodyFont,
  GaozhiConfig,
  GRID_COLOR_NAMES,
  GridColorTheme,
  WritingMode,
} from '../../core/theme';
import { closeOtherMenus, registerMenu } from './menuRegistry';

export interface PaperMenuCallbacks {
  onConfigChange: (partial: Partial<GaozhiConfig>) => void;
  onRequestEditorFocus: () => void;
  onToggleQuotes: () => void;
  onToggleBlankLines: () => void;
  onToggleIndent: () => void;
  onExitZen: () => void;
  onEnterZen: () => void;
  isToolbarHidden: () => boolean;
  hasSelection: () => boolean;
  onUndo: () => void;
  onRedo: () => void;
  onCopy: () => void;
  onCut: () => void;
  onPaste: () => void;
  onSelectAll: () => void;
  onFind: () => void;
}

interface Choice {
  label: string;
  selected?: boolean;
  run: () => void;
}

interface Category {
  key: string;
  label: string;
  value: string;
  choices: Choice[];
}

const IS_MAC = /mac/i.test(navigator.platform) || /Macintosh/i.test(navigator.userAgent);
const KEYS = {
  undo: IS_MAC ? '⌘Z' : 'Ctrl+Z',
  redo: IS_MAC ? '⇧⌘Z' : 'Ctrl+Shift+Z',
  cut: IS_MAC ? '⌘X' : 'Ctrl+X',
  copy: IS_MAC ? '⌘C' : 'Ctrl+C',
  paste: IS_MAC ? '⌘V' : 'Ctrl+V',
  selectAll: IS_MAC ? '⌘A' : 'Ctrl+A',
  find: IS_MAC ? '⌘F' : 'Ctrl+F',
};
const MARGIN = 6;

export class PaperMenu {
  private readonly el: HTMLElement;
  private readonly settingsMenu: HTMLElement;
  private readonly choicesMenu: HTMLElement;
  private trigger: HTMLButtonElement | undefined;
  private activeRow: HTMLButtonElement | undefined;
  private openFlag = false;

  constructor(
    container: HTMLElement,
    private readonly getConfig: () => GaozhiConfig,
    private readonly callbacks: PaperMenuCallbacks
  ) {
    this.el = document.createElement('div');
    this.el.className = 'gaozhi-ctx-menu';
    this.el.setAttribute('role', 'menu');
    this.el.setAttribute('aria-label', '稿件菜单');

    this.settingsMenu = document.createElement('div');
    this.settingsMenu.className = 'gaozhi-ctx-menu gaozhi-ctx-submenu gaozhi-ctx-settings';
    this.settingsMenu.setAttribute('role', 'menu');
    this.settingsMenu.setAttribute('aria-label', '稿纸设置');

    this.choicesMenu = document.createElement('div');
    this.choicesMenu.className = 'gaozhi-ctx-menu gaozhi-ctx-submenu gaozhi-ctx-choices';
    this.choicesMenu.setAttribute('role', 'menu');

    container.appendChild(this.el);
    registerMenu(this.el, () => this.close());
  }

  public openAt(clientX: number, clientY: number): void {
    this.rebuildMain();
    this.closeSubmenus();
    closeOtherMenus(this.el);
    this.el.classList.add('is-open');
    this.openFlag = true;

    const rect = this.el.getBoundingClientRect();
    const left = Math.max(MARGIN, Math.min(clientX, window.innerWidth - rect.width - MARGIN));
    const top = Math.max(MARGIN, Math.min(clientY, window.innerHeight - rect.height - MARGIN));
    this.el.style.left = `${left}px`;
    this.el.style.top = `${top}px`;
  }

  public close(): void {
    if (!this.openFlag) return;
    this.openFlag = false;
    this.closeSubmenus();
    this.el.classList.remove('is-open');
  }

  private rebuildMain(): void {
    const hasSel = this.callbacks.hasSelection();
    const parts: HTMLElement[] = [];
    parts.push(this.actionItem('撤销', { shortcut: KEYS.undo }, () => this.callbacks.onUndo()));
    parts.push(this.actionItem('重做', { shortcut: KEYS.redo }, () => this.callbacks.onRedo()));
    parts.push(this.separator());
    parts.push(this.actionItem('剪切', { shortcut: KEYS.cut, disabled: !hasSel }, () => this.callbacks.onCut()));
    parts.push(this.actionItem('复制', { shortcut: KEYS.copy, disabled: !hasSel }, () => this.callbacks.onCopy()));
    parts.push(this.actionItem('粘贴', { shortcut: KEYS.paste }, () => this.callbacks.onPaste()));
    parts.push(this.separator());
    parts.push(this.actionItem('全选', { shortcut: KEYS.selectAll }, () => this.callbacks.onSelectAll()));
    parts.push(this.actionItem('查找 / 替换…', { shortcut: KEYS.find }, () => this.callbacks.onFind()));
    parts.push(this.separator());
    parts.push(this.buildSettingsTrigger());
    parts.push(this.separator());
    if (this.callbacks.isToolbarHidden()) {
      parts.push(this.actionItem('退出禅模式', {}, () => {
        this.close();
        this.callbacks.onExitZen();
      }));
    } else {
      parts.push(this.actionItem('进入禅模式', {}, () => {
        this.close();
        this.callbacks.onEnterZen();
      }));
    }
    this.el.replaceChildren(...parts, this.settingsMenu, this.choicesMenu);
  }

  private separator(): HTMLElement {
    const sep = document.createElement('div');
    sep.className = 'gaozhi-ctx-sep';
    sep.setAttribute('role', 'separator');
    return sep;
  }

  private actionItem(
    label: string,
    options: { shortcut?: string; disabled?: boolean },
    run: () => void
  ): HTMLButtonElement {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'gaozhi-ctx-item';
    btn.setAttribute('role', 'menuitem');
    if (options.disabled) btn.disabled = true;
    const labelEl = document.createElement('span');
    labelEl.className = 'gaozhi-ctx-label';
    labelEl.textContent = label;
    btn.appendChild(labelEl);
    if (options.shortcut) {
      const shortcut = document.createElement('span');
      shortcut.className = 'gaozhi-ctx-shortcut';
      shortcut.textContent = options.shortcut;
      btn.appendChild(shortcut);
    }
    btn.addEventListener('pointerenter', () => this.closeSubmenus());
    btn.addEventListener('click', (event) => {
      event.stopPropagation();
      if (btn.disabled) return;
      this.close();
      run();
    });
    return btn;
  }

  private buildSettingsTrigger(): HTMLButtonElement {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'gaozhi-ctx-item gaozhi-ctx-category';
    btn.setAttribute('role', 'menuitem');
    btn.setAttribute('aria-haspopup', 'true');
    btn.setAttribute('aria-expanded', 'false');
    const label = document.createElement('span');
    label.className = 'gaozhi-ctx-label';
    label.textContent = '稿纸设置';
    const arrow = document.createElement('span');
    arrow.className = 'gaozhi-ctx-arrow';
    arrow.textContent = '▸';
    btn.append(label, arrow);
    btn.addEventListener('click', (event) => {
      event.stopPropagation();
      if (this.settingsMenu.classList.contains('is-open')) {
        this.closeSubmenus();
      } else {
        this.openSettingsMenu();
      }
    });
    btn.addEventListener('pointerenter', () => this.openSettingsMenu());
    this.trigger = btn;
    return btn;
  }

  private positionBeside(menu: HTMLElement, anchor: DOMRect): void {
    const rect = menu.getBoundingClientRect();
    let left = anchor.right + 2;
    if (left + rect.width > window.innerWidth - MARGIN) {
      left = anchor.left - rect.width - 2;
    }
    left = Math.max(MARGIN, Math.min(left, window.innerWidth - rect.width - MARGIN));
    const top = Math.max(MARGIN, Math.min(anchor.top - 4, window.innerHeight - rect.height - MARGIN));
    menu.style.left = `${left}px`;
    menu.style.top = `${top}px`;
  }

  private closeSubmenus(): void {
    this.settingsMenu.classList.remove('is-open');
    this.choicesMenu.classList.remove('is-open');
    this.activeRow?.classList.remove('is-active');
    this.activeRow = undefined;
    this.trigger?.setAttribute('aria-expanded', 'false');
  }

  private openSettingsMenu(): void {
    if (!this.trigger) return;
    this.settingsMenu.replaceChildren(...this.buildCategoryRows());
    this.settingsMenu.classList.add('is-open');
    this.choicesMenu.classList.remove('is-open');
    this.activeRow?.classList.remove('is-active');
    this.activeRow = undefined;
    this.trigger.setAttribute('aria-expanded', 'true');
    this.positionBeside(this.settingsMenu, this.trigger.getBoundingClientRect());
  }

  private openChoices(category: Category, row: HTMLButtonElement): void {
    this.activeRow?.classList.remove('is-active');
    this.activeRow = row;
    row.classList.add('is-active');
    this.choicesMenu.replaceChildren(...category.choices.map((choice) => this.choiceItem(choice)));
    this.choicesMenu.classList.add('is-open');
    this.positionBeside(this.choicesMenu, row.getBoundingClientRect());
  }

  private choiceItem(choice: Choice): HTMLButtonElement {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'gaozhi-ctx-item gaozhi-ctx-choice';
    btn.setAttribute('role', 'menuitemradio');
    btn.setAttribute('aria-checked', String(Boolean(choice.selected)));
    const check = document.createElement('span');
    check.className = 'gaozhi-ctx-check';
    check.textContent = choice.selected ? '✓' : '';
    const label = document.createElement('span');
    label.className = 'gaozhi-ctx-label';
    label.textContent = choice.label;
    btn.append(check, label);
    btn.addEventListener('click', (event) => {
      event.stopPropagation();
      this.close();
      choice.run();
    });
    return btn;
  }

  private applyConfig(partial: Partial<GaozhiConfig>): void {
    this.callbacks.onConfigChange(partial);
    this.callbacks.onRequestEditorFocus();
  }

  private buildCategories(): Category[] {
    const cfg = this.getConfig();
    const mode = cfg.writingMode;
    const color = cfg.gridColor;
    const font = cfg.bodyFont === 'lakeus' ? 'lakeus' : 'wenkai';
    const zoom = cfg.zoom ?? 1;
    const zoomText = zoom === 0 ? '适应窗口' : `${Math.round(zoom * 100)}%`;
    const zoomValues = [0, 1, 1.25, 1.5, 1.75, 2];
    const zoomChoices: Choice[] = zoomValues.map((value) => ({
      label: value === 0 ? '适应窗口' : `${Math.round(value * 100)}%`,
      selected: zoom === value,
      run: () => this.applyConfig({ zoom: value }),
    }));
    if (!zoomChoices.some((choice) => choice.selected)) {
      zoomChoices.push({ label: zoomText, selected: true, run: () => undefined });
    }
    const modeChoices: Choice[] = [
      { label: '竖排', selected: mode === 'vertical-rl', run: () => this.applyConfig({ writingMode: 'vertical-rl' as WritingMode }) },
      { label: '横排', selected: mode === 'horizontal-tb', run: () => this.applyConfig({ writingMode: 'horizontal-tb' as WritingMode }) },
    ];
    const colorKeys: GridColorTheme[] = ['solarized', 'green', 'red', 'dark'];
    const colorChoices: Choice[] = colorKeys.map((key) => ({
      label: GRID_COLOR_NAMES[key],
      selected: color === key,
      run: () => this.applyConfig({ gridColor: key }),
    }));
    const fontChoices: Choice[] = [
      { label: '霞鹜文楷', selected: font === 'wenkai', run: () => this.applyConfig({ bodyFont: 'wenkai' as BodyFont }) },
      { label: '远星夜行', selected: font === 'lakeus', run: () => this.applyConfig({ bodyFont: 'lakeus' as BodyFont }) },
    ];
    const cleanupChoices: Choice[] = [
      { label: '引号转换', run: () => { this.callbacks.onToggleQuotes(); this.callbacks.onRequestEditorFocus(); } },
      { label: '段间空行', run: () => { this.callbacks.onToggleBlankLines(); this.callbacks.onRequestEditorFocus(); } },
      { label: '首行缩进', run: () => { this.callbacks.onToggleIndent(); this.callbacks.onRequestEditorFocus(); } },
    ];
    return [
      { key: 'mode', label: '书写方向', value: mode === 'vertical-rl' ? '竖排' : '横排', choices: modeChoices },
      { key: 'color', label: '格线配色', value: GRID_COLOR_NAMES[color], choices: colorChoices },
      { key: 'font', label: '正文字体', value: font === 'lakeus' ? '远星夜行' : '霞鹜文楷', choices: fontChoices },
      { key: 'zoom', label: '缩放', value: zoomText, choices: zoomChoices },
      { key: 'cleanup', label: '整理', value: '', choices: cleanupChoices },
    ];
  }

  private buildCategoryRows(): HTMLElement[] {
    return this.buildCategories().map((category) => {
      const row = document.createElement('button');
      row.type = 'button';
      row.className = 'gaozhi-ctx-item gaozhi-ctx-category';
      row.setAttribute('role', 'menuitem');
      row.setAttribute('aria-haspopup', 'true');
      const label = document.createElement('span');
      label.className = 'gaozhi-ctx-label';
      label.textContent = category.label;
      const value = document.createElement('span');
      value.className = 'gaozhi-ctx-value';
      value.textContent = category.value;
      const arrow = document.createElement('span');
      arrow.className = 'gaozhi-ctx-arrow';
      arrow.textContent = '▸';
      row.append(label, value, arrow);
      const open = () => this.openChoices(category, row);
      row.addEventListener('pointerenter', open);
      row.addEventListener('click', (event) => {
        event.stopPropagation();
        open();
      });
      return row;
    });
  }
}
