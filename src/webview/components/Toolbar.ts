/**
 * Editor Toolbar Component（顶部工具栏）
 * 提供书写方向、格线配色、字体、缩放与「整理」操作；禅模式下整条收起。
 */

import {
  BodyFont,
  GaozhiConfig,
  GRID_COLOR_NAMES,
  GridColorTheme,
  WritingMode,
} from '../../core/theme';
import { closeAllMenus, closeOtherMenus, registerMenu } from './menuRegistry';

/** 构建时由 esbuild 注入（见 esbuild.js 的 define） */
declare const __APP_VERSION__: string;
import { SelectMenu } from './SelectMenu';

export interface ToolbarCallbacks {
  onConfigChange: (partial: Partial<GaozhiConfig>) => void;
  /** 工具栏操作结束后把焦点交回稿纸（否则点完下拉/按钮就打不了字） */
  onRequestEditorFocus: () => void;
  onToggleQuotes: () => void;
  onToggleBlankLines: () => void;
  onToggleIndent: () => void;
}

export class EditorToolbar {
  private readonly root: HTMLElement;
  private modeMenu!: SelectMenu;
  private colorMenu!: SelectMenu;
  private fontMenu!: SelectMenu;
  private zoomMenu!: SelectMenu;
  private cleanupMenu?: HTMLElement;

  constructor(
    container: HTMLElement,
    private readonly callbacks: ToolbarCallbacks
  ) {
    this.root = document.createElement('header');
    this.root.className = 'gaozhi-toolbar';
    this.buildDom();
    container.appendChild(this.root);
  }

  private buildDom(): void {
    const left = document.createElement('div');
    left.className = 'gaozhi-toolbar-left';

    // 書字方向切替
    const modeGroup = document.createElement('label');
    modeGroup.className = 'gaozhi-control-group';
    modeGroup.textContent = '方向：';
    this.modeMenu = new SelectMenu(
      [
        { value: 'vertical-rl', label: '竖排' },
        { value: 'horizontal-tb', label: '横排' },
      ],
      'vertical-rl',
      (value) => {
        this.callbacks.onConfigChange({ writingMode: value as WritingMode });
        this.callbacks.onRequestEditorFocus();
      },
      '书写方向'
    );
    modeGroup.appendChild(this.modeMenu.el);
    left.appendChild(modeGroup);

    // 罫線カラー切替
    const colorGroup = document.createElement('label');
    colorGroup.className = 'gaozhi-control-group';
    colorGroup.textContent = '格线：';
    this.colorMenu = new SelectMenu(
      [
        { value: 'solarized', label: GRID_COLOR_NAMES.solarized },
        { value: 'green', label: GRID_COLOR_NAMES.green },
        { value: 'red', label: GRID_COLOR_NAMES.red },
        { value: 'dark', label: GRID_COLOR_NAMES.dark },
      ],
      'solarized',
      (value) => {
        this.callbacks.onConfigChange({ gridColor: value as GridColorTheme });
        this.callbacks.onRequestEditorFocus();
      },
      '格线配色（暖沙 / 竹影 / 枫笺 / 夜墨）'
    );
    colorGroup.appendChild(this.colorMenu.el);
    left.appendChild(colorGroup);

    // 正文字体
    const fontGroup = document.createElement('label');
    fontGroup.className = 'gaozhi-control-group';
    fontGroup.textContent = '字体：';
    this.fontMenu = new SelectMenu(
      [
        { value: 'wenkai', label: '霞鹜文楷' },
        { value: 'lakeus', label: '远星夜行' },
      ],
      'wenkai',
      (value) => {
        this.callbacks.onConfigChange({ bodyFont: value as BodyFont });
        this.callbacks.onRequestEditorFocus();
      },
      '正文字体'
    );
    fontGroup.appendChild(this.fontMenu.el);
    left.appendChild(fontGroup);

    // 页面缩放
    const zoomGroup = document.createElement('label');
    zoomGroup.className = 'gaozhi-control-group';
    zoomGroup.textContent = '缩放：';
    this.zoomMenu = new SelectMenu(
      [
        { value: '0', label: '适应窗口' },
        { value: '1', label: '100%' },
        { value: '1.25', label: '125%' },
        { value: '1.5', label: '150%' },
        { value: '1.75', label: '175%' },
        { value: '2', label: '200%' },
      ],
      '1',
      (value) => {
        this.callbacks.onConfigChange({ zoom: Number(value) });
        this.callbacks.onRequestEditorFocus();
      },
      '页面缩放'
    );
    zoomGroup.appendChild(this.zoomMenu.el);
    left.appendChild(zoomGroup);

    // 「整理」下拉菜单：把引号、空行、缩进三个开关收进来，顶栏不至于太挤
    left.appendChild(this.buildCleanupMenu());

    this.root.appendChild(left);
  }

  /** 禅模式下收起整条顶栏；再显示时恢复原来的下拉选择 */
  public setHidden(hidden: boolean): void {
    if (hidden) {
      closeAllMenus();
      this.closeCleanupMenu();
    }
    this.root.classList.toggle('is-hidden', hidden);
  }

  /** 顶栏「整理 ▾」下拉菜单 */
  private buildCleanupMenu(): HTMLElement {
    const menu = document.createElement('div');
    menu.className = 'gaozhi-menu';

    const toggle = document.createElement('button');
    toggle.type = 'button';
    toggle.className = 'gaozhi-btn gaozhi-menu-toggle';
    toggle.textContent = '整理 ▾';
    toggle.title = `文本整理：引号转换 / 段间空行 / 首行缩进（都是开关，再点一次还原）· v${__APP_VERSION__}`;

    const list = document.createElement('div');
    list.className = 'gaozhi-menu-list';

    const items: Array<{ label: string; hint: string; run: () => void }> = [
      {
        label: '引号转换',
        hint: '西式 “”‘’ ⇄ 直角 「」『』',
        run: () => {
          this.callbacks.onToggleQuotes();
          this.callbacks.onRequestEditorFocus();
        },
      },
      {
        label: '段间空行',
        hint: '有则清除，无则每段之间加一空行',
        run: () => {
          this.callbacks.onToggleBlankLines();
          this.callbacks.onRequestEditorFocus();
        },
      },
      {
        label: '首行缩进',
        hint: '有则清除，无则每段补两个全角空格',
        run: () => {
          this.callbacks.onToggleIndent();
          this.callbacks.onRequestEditorFocus();
        },
      },
    ];

    for (const item of items) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'gaozhi-menu-item';
      const name = document.createElement('span');
      name.className = 'gaozhi-menu-item-label';
      name.textContent = item.label;
      const hint = document.createElement('small');
      hint.textContent = item.hint;
      btn.append(name, hint);
      btn.addEventListener('click', () => {
        this.closeCleanupMenu();
        item.run();
      });
      list.appendChild(btn);
    }

    toggle.addEventListener('click', (event) => {
      event.stopPropagation();
      const willOpen = !menu.classList.contains('is-open');
      if (willOpen) {
        closeOtherMenus(menu); // 与其它下拉互斥
      }
      menu.classList.toggle('is-open', willOpen);
    });
    this.cleanupMenu = menu;
    registerMenu(menu, () => this.closeCleanupMenu());


    menu.append(toggle, list);
    return menu;
  }

  private closeCleanupMenu(): void {
    // 必须用保存的引用：顶栏里有五个 .gaozhi-menu，querySelector 会拿到第一个（方向）
    this.cleanupMenu?.classList.remove('is-open');
  }

  public syncConfig(config: GaozhiConfig): void {
    this.modeMenu.setValue(config.writingMode);
    this.colorMenu.setValue(config.gridColor);
    this.fontMenu.setValue(
      config.bodyFont && config.bodyFont === 'lakeus'
        ? config.bodyFont
        : 'wenkai'
    );
    const zoomKey = String(config.zoom ?? 1);
    if (zoomKey === '0') {
      this.zoomMenu.setValue('0');
    } else {
      // 「适应窗口」算出的自定义倍率也要能显示（例如 1.1 → 110%）
      this.zoomMenu.ensureOption(zoomKey, `${Math.round((config.zoom ?? 1) * 100)}%`);
    }
  }

}
