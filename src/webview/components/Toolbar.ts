/**
 * Editor Toolbar Component（顶部工具栏）
 * 提供书写方向、格线配色、缩放操作，右侧显示当前时间与番茄钟。
 */

import {
  BodyFont,
  GaozhiConfig,
  GRID_COLOR_NAMES,
  GridColorTheme,
  WritingMode,
} from '../../core/theme';
import { closeOtherMenus, registerMenu } from './menuRegistry';

/** 构建时由 esbuild 注入（见 esbuild.js 的 define） */
declare const __APP_VERSION__: string;
import { SelectMenu } from './SelectMenu';

export interface ToolbarCallbacks {
  onConfigChange: (partial: Partial<GaozhiConfig>) => void;
  /** 工具栏操作结束后把焦点交回稿纸（否则点完下拉/按钮就打不了字） */
  onRequestEditorFocus: () => void;
  onNotify: (message: string) => void;
  onToggleQuotes: () => void;
  onToggleBlankLines: () => void;
  onToggleIndent: () => void;
}

/** 番茄钟时长（秒） */
const POMODORO_FOCUS_SECONDS = 25 * 60;
const POMODORO_BREAK_SECONDS = 5 * 60;

export class EditorToolbar {
  private readonly root: HTMLElement;
  private modeMenu!: SelectMenu;
  private colorMenu!: SelectMenu;
  private fontMenu!: SelectMenu;
  private zoomMenu!: SelectMenu;
  private clockEl!: HTMLElement;
  private cleanupMenu?: HTMLElement;
  private pomodoroEl!: HTMLButtonElement;
  private pomodoroMode: 'focus' | 'break' = 'focus';
  private focusSeconds = POMODORO_FOCUS_SECONDS;
  private breakSeconds = POMODORO_BREAK_SECONDS;
  private pomodoroRemaining = POMODORO_FOCUS_SECONDS;
  /** 本轮结束的时刻（毫秒时间戳）：剩余时间按它和当前时间算，不按 tick 次数扣 */
  private pomodoroEndAt = 0;
  private pomodoroTimer: ReturnType<typeof setInterval> | undefined;
  private clockTimer: ReturnType<typeof setInterval> | undefined;


  constructor(
    container: HTMLElement,
    private readonly callbacks: ToolbarCallbacks
  ) {
    this.root = document.createElement('header');
    this.root.className = 'gaozhi-toolbar';
    this.buildDom();
    container.appendChild(this.root);
    this.startClock();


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

    // 右侧：当前时间 + 番茄钟（位于 webview 内，禅模式下同样可见）
    const right = document.createElement('div');
    right.className = 'gaozhi-toolbar-right';

    this.clockEl = document.createElement('span');
    this.clockEl.className = 'gaozhi-clock';
    this.clockEl.title = '当前时间';

    this.pomodoroEl = document.createElement('button');
    this.pomodoroEl.type = 'button';
    this.pomodoroEl.className = 'gaozhi-btn gaozhi-pomodoro';
    this.pomodoroEl.addEventListener('click', () => this.togglePomodoro());
    this.pomodoroEl.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      this.resetPomodoro();
    });

    right.append(this.clockEl, this.pomodoroEl);
    this.root.appendChild(right);

    this.renderPomodoro();
  }

  public dispose(): void {
    if (this.clockTimer) {
      clearInterval(this.clockTimer);
      this.clockTimer = undefined;
    }
    if (this.pomodoroTimer) {
      clearInterval(this.pomodoroTimer);
      this.pomodoroTimer = undefined;
    }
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

  // ── 当前时间 ──
  private startClock(): void {
    this.updateClock();
    this.clockTimer = setInterval(() => this.updateClock(), 10_000);
  }

  private updateClock(): void {
    const now = new Date();
    const hh = String(now.getHours()).padStart(2, '0');
    const mm = String(now.getMinutes()).padStart(2, '0');
    this.clockEl.textContent = `${hh}:${mm}`;
  }

  // ── 番茄钟 ──
  private togglePomodoro(): void {
    if (this.pomodoroTimer) {
      this.stopPomodoro();
      return;
    }
    this.pomodoroEndAt = Date.now() + this.pomodoroRemaining * 1000;
    // 轮询比 1 秒密一点，只为了显示跟着真实时钟走；剩余秒数按时间戳算，不是每响一次减一
    this.pomodoroTimer = setInterval(() => this.tickPomodoro(), 250);
    this.renderPomodoro();
  }

  /** 剩余秒数：按真实时间算（向上取整，刚按下时仍是整分） */
  private pomodoroRemainingFromClock(): number {
    return Math.max(0, Math.ceil((this.pomodoroEndAt - Date.now()) / 1000));
  }

  private stopPomodoro(): void {
    if (this.pomodoroTimer) {
      clearInterval(this.pomodoroTimer);
      this.pomodoroTimer = undefined;
      this.pomodoroRemaining = this.pomodoroRemainingFromClock();
    }
    this.renderPomodoro();
  }

  private resetPomodoro(): void {
    this.stopPomodoro();
    this.pomodoroMode = 'focus';
    this.pomodoroRemaining = this.focusSeconds;
    this.renderPomodoro();
  }

  private tickPomodoro(): void {
    const remaining = this.pomodoroRemainingFromClock();
    if (remaining > 0) {
      if (remaining !== this.pomodoroRemaining) {
        this.pomodoroRemaining = remaining;
        this.renderPomodoro();
      }
      return;
    }

    this.pomodoroRemaining = 0;
    const finishedFocus = this.pomodoroMode === 'focus';
    if (this.pomodoroTimer) {
      clearInterval(this.pomodoroTimer);
      this.pomodoroTimer = undefined;
    }
    this.pomodoroMode = finishedFocus ? 'break' : 'focus';
    this.pomodoroRemaining = finishedFocus ? this.breakSeconds : this.focusSeconds;
    this.renderPomodoro();
    this.callbacks.onNotify(
      finishedFocus
        ? `专注 ${Math.round(this.focusSeconds / 60)} 分钟结束，休息 ${Math.round(this.breakSeconds / 60)} 分钟吧（点番茄钟开始计时）`
        : '休息结束，可以继续写了（点番茄钟开始下一轮）'
    );
  }

  private renderPomodoro(): void {
    const total = this.pomodoroMode === 'focus' ? this.focusSeconds : this.breakSeconds;
    const mm = String(Math.floor(this.pomodoroRemaining / 60)).padStart(2, '0');
    const ss = String(this.pomodoroRemaining % 60).padStart(2, '0');
    const label = this.pomodoroMode === 'focus' ? '专注' : '休息';
    this.pomodoroEl.textContent = `${label} ${mm}:${ss}`;
    this.pomodoroEl.classList.toggle('is-running', Boolean(this.pomodoroTimer));
    this.pomodoroEl.classList.toggle('is-break', this.pomodoroMode === 'break');
    this.pomodoroEl.title = `番茄钟：点击${this.pomodoroTimer ? '暂停' : '开始'}，右键重置（${Math.round(total / 60)} 分钟）`;
  }

  public syncConfig(config: GaozhiConfig): void {
    this.applyPomodoroConfig(config);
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

  /** 设置里的番茄钟时长变化时同步；未在计时则立即按新时长重置显示 */
  private applyPomodoroConfig(config: GaozhiConfig): void {
    const focusSec = Math.round((config.pomodoroFocusMinutes ?? 25) * 60);
    const breakSec = Math.round((config.pomodoroBreakMinutes ?? 5) * 60);
    if (focusSec === this.focusSeconds && breakSec === this.breakSeconds) {
      return;
    }
    this.focusSeconds = Math.max(60, focusSec);
    this.breakSeconds = Math.max(60, breakSec);
    if (!this.pomodoroTimer) {
      this.pomodoroMode = 'focus';
      this.pomodoroRemaining = this.focusSeconds;
      this.renderPomodoro();
    }
  }
}
