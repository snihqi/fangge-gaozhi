/**
 * 写作计时状态栏：当前时间与番茄钟（放在 VS Code 底部状态栏，禅模式下也不占稿纸顶栏）。
 *
 * 番茄钟状态由扩展宿主统一持有：切章节、切换标签页都只有同一个计时器。
 */

import * as vscode from 'vscode';
import { GaozhiConfig } from '../core/theme';

interface PomodoroMenuItem extends vscode.QuickPickItem {
  action?: 'toggle' | 'reset' | 'focus' | 'break';
}

const CLOCK_BOUNDARY_MARGIN_MS = 20;
const TICK_MS = 250;

export class WritingClockProvider implements vscode.Disposable {
  private readonly pomodoroItem: vscode.StatusBarItem;
  private readonly sepBetween: vscode.StatusBarItem;
  private readonly clockItem: vscode.StatusBarItem;
  private readonly sepAfterClock: vscode.StatusBarItem;

  private enabled = false;
  /** 当前活动标签页是不是稿纸编辑器：不是时只隐藏番茄钟，不在后台暂停计时 */
  private paperActive = false;
  private focusSeconds = 25 * 60;
  private breakSeconds = 5 * 60;
  private mode: 'focus' | 'break' = 'focus';
  private remaining = this.focusSeconds;
  /** 本轮结束的时刻（毫秒时间戳）；按它和当前时间算剩余秒数，不按 tick 次数扣 */
  private endAt = 0;
  /** 暂停时保留毫秒精度，恢复后不丢不补 */
  private pausedRemainingMs = 0;
  private running = false;
  private tickTimer: ReturnType<typeof setInterval> | undefined;
  private clockTimer: ReturnType<typeof setTimeout> | undefined;

  /** 一轮结束时通知（参数是接下来要进行的阶段），用于在稿纸里弹提醒条 */
  public onFinished?: (next: 'focus' | 'break', focusMinutes: number, breakMinutes: number) => void;

  constructor(config: GaozhiConfig) {
    this.applyDurations(config);
    this.remaining = this.focusSeconds;

    const makeSeparator = (priority: number): vscode.StatusBarItem => {
      const item = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, priority);
      item.name = '稿纸状态分隔';
      item.text = '·';
      item.color = new vscode.ThemeColor('descriptionForeground');
      return item;
    };
    this.pomodoroItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 110);
    this.pomodoroItem.name = '稿纸番茄钟';
    this.pomodoroItem.command = 'gaozhi.pomodoroMenu';
    this.sepBetween = makeSeparator(109);

    this.clockItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 108);
    this.clockItem.name = '稿纸时钟';
    this.clockItem.tooltip = '当前时间';
    this.sepAfterClock = makeSeparator(106);

    this.renderClock();
    this.renderPomodoro();
  }

  /** 与写作项目启用状态同步（未启用时全部隐藏，时钟定时器也停下） */
  public setFolderEnabled(enabled: boolean): void {
    this.enabled = enabled;
    if (!enabled) {
      // 已到期但 tick 还没跑：先结算完成，不能当普通暂停停在 0
      this.finishIfDue();
      if (this.running) {
        this.pausedRemainingMs = Math.max(0, this.endAt - Date.now());
        this.remaining = Math.ceil(this.pausedRemainingMs / 1000);
        this.running = false;
        this.stopTickTimer();
      }
      this.pomodoroItem.hide();
      this.sepBetween.hide();
      this.clockItem.hide();
      this.sepAfterClock.hide();
      this.stopClockTimer();
      return;
    }
    this.renderClock();
    this.startClockTimer();
    this.renderPomodoro();
  }

  /** 活动标签页切换：只有稿纸页面显示番茄钟，切走时隐藏但计时继续 */
  public setPaperActive(active: boolean): void {
    if (this.paperActive === active) return;
    this.paperActive = active;
    if (!this.enabled) return;
    this.renderClock();
    this.renderPomodoro();
  }

  /** 设置里的番茄钟时长变化时同步；未在计时则按当前模式调整剩余时长 */
  public applyConfig(config: GaozhiConfig): void {
    this.finishIfDue();
    const prevFocus = this.focusSeconds;
    const prevBreak = this.breakSeconds;
    const changed = this.applyDurations(config);
    if (!changed) return;
    if (!this.running) {
      const prevTotal = this.mode === 'focus' ? prevFocus : prevBreak;
      const nextTotal = this.mode === 'focus' ? this.focusSeconds : this.breakSeconds;
      if (nextTotal !== prevTotal) {
        if (this.pausedRemainingMs > 0) {
          // 暂停中的毫秒余量保留，只在新时长更短时夹紧
          this.pausedRemainingMs = Math.min(this.pausedRemainingMs, nextTotal * 1000);
          this.remaining = Math.ceil(this.pausedRemainingMs / 1000);
        } else if (this.remaining >= prevTotal) {
          this.remaining = nextTotal;
        } else {
          this.remaining = Math.min(this.remaining, nextTotal);
        }
      }
    }
    if (this.enabled) this.renderPomodoro();
  }

  public togglePomodoro(): void {
    if (!this.enabled) return;
    if (this.running) {
      // 已经到点、tick 还没赶到时点暂停：按本轮已结束结算并通知
      if (this.finishIfDue()) return;
      this.pausedRemainingMs = Math.max(0, this.endAt - Date.now());
      this.remaining = Math.ceil(this.pausedRemainingMs / 1000);
      this.running = false;
      this.stopTickTimer();
    } else {
      if (this.remaining <= 0) {
        this.remaining = this.mode === 'focus' ? this.focusSeconds : this.breakSeconds;
        this.pausedRemainingMs = 0;
      }
      const resumeMs = this.pausedRemainingMs > 0 ? this.pausedRemainingMs : this.remaining * 1000;
      this.endAt = Date.now() + resumeMs;
      this.pausedRemainingMs = 0;
      this.running = true;
      this.startTickTimer();
    }
    this.renderPomodoro();
  }

  /** 提醒条「开始下一阶段」：只在空闲时开始，重复点击不会把已开始的下一阶段暂停 */
  public startIfIdle(): void {
    if (!this.enabled || this.running) return;
    this.togglePomodoro();
  }

  public resetPomodoro(): void {
    if (!this.enabled) return;
    this.stopTickTimer();
    this.running = false;
    this.pausedRemainingMs = 0;
    this.mode = 'focus';
    this.remaining = this.focusSeconds;
    this.renderPomodoro();
  }

  /** 点击状态栏番茄钟：弹出操作菜单（开始/暂停、重置、时长设置） */
  public async openMenu(): Promise<void> {
    if (!this.enabled || !this.paperActive) return;
    this.finishIfDue();
    const focused = this.mode === 'focus';
    const label = focused ? '专注' : '休息';
    const totalSec = focused ? this.focusSeconds : this.breakSeconds;
    const mm = String(Math.floor(this.remaining / 60)).padStart(2, '0');
    const ss = String(this.remaining % 60).padStart(2, '0');
    const paused = !this.running && (this.pausedRemainingMs > 0 || this.remaining < totalSec);
    const toggleLabel = this.running ? `暂停${label}` : paused ? `继续${label}` : `开始${label}`;
    const items: PomodoroMenuItem[] = [
      {
        label: toggleLabel,
        description: this.running || paused ? `剩余 ${mm}:${ss}` : `${Math.round(totalSec / 60)} 分钟`,
        action: 'toggle',
      },
      {
        label: '重置番茄钟',
        description: `回到专注 ${Math.round(this.focusSeconds / 60)} 分钟`,
        action: 'reset',
      },
      { label: '时长设置', kind: vscode.QuickPickItemKind.Separator },
      {
        label: '设置专注时长…',
        description: `当前 ${Math.round(this.focusSeconds / 60)} 分钟`,
        action: 'focus',
      },
      {
        label: '设置休息时长…',
        description: `当前 ${Math.round(this.breakSeconds / 60)} 分钟`,
        action: 'break',
      },
    ];
    const picked = await vscode.window.showQuickPick(items, {
      title: '番茄钟',
      placeHolder: '选择操作（Esc 取消）',
    });
    if (!picked?.action) return;
    if (picked.action === 'toggle') {
      this.togglePomodoro();
    } else if (picked.action === 'reset') {
      this.resetPomodoro();
    } else if (picked.action === 'focus') {
      await this.promptDuration('pomodoro.focusMinutes', '专注时长', Math.round(this.focusSeconds / 60), 1, 180);
    } else {
      await this.promptDuration('pomodoro.breakMinutes', '休息时长', Math.round(this.breakSeconds / 60), 1, 60);
    }
  }

  private async promptDuration(
    field: string,
    label: string,
    current: number,
    min: number,
    max: number
  ): Promise<void> {
    const input = await vscode.window.showInputBox({
      title: `番茄钟：${label}`,
      prompt: `输入 ${label}（${min}–${max} 分钟）`,
      value: String(current),
      validateInput: (text) => {
        const trimmed = text.trim();
        if (!/^\d+$/.test(trimmed)) return '请输入整数分钟';
        const n = Number(trimmed);
        if (n < min || n > max) return `请输入 ${min}–${max} 之间的整数`;
        return undefined;
      },
    });
    if (input === undefined) return;
    const minutes = Number(input.trim());
    const target = vscode.workspace.workspaceFolders?.length
      ? vscode.ConfigurationTarget.Workspace
      : vscode.ConfigurationTarget.Global;
    try {
      await vscode.workspace.getConfiguration('gaozhi').update(field, minutes, target);
    } catch (err) {
      void vscode.window.showErrorMessage(
        `保存番茄钟时长失败：${err instanceof Error ? err.message : String(err)}`
      );
    }
  }

  public dispose(): void {
    this.stopTickTimer();
    this.stopClockTimer();
    this.pomodoroItem.dispose();
    this.sepBetween.dispose();
    this.clockItem.dispose();
    this.sepAfterClock.dispose();
  }

  private applyDurations(config: GaozhiConfig): boolean {
    const nextFocus = Math.max(60, Math.round((config.pomodoroFocusMinutes ?? 25) * 60));
    const nextBreak = Math.max(60, Math.round((config.pomodoroBreakMinutes ?? 5) * 60));
    if (nextFocus === this.focusSeconds && nextBreak === this.breakSeconds) {
      return false;
    }
    this.focusSeconds = nextFocus;
    this.breakSeconds = nextBreak;
    return true;
  }

  private remainingFromClock(): number {
    return Math.max(0, Math.ceil((this.endAt - Date.now()) / 1000));
  }

  // ── 时钟 ──

  private startClockTimer(): void {
    if (this.clockTimer) return;
    this.scheduleClockTick();
  }

  /** 对齐到下一个整分钟刷新，避免定时器漂移后「分钟」晚好几秒才跳 */
  private scheduleClockTick(): void {
    const delay = 60_000 - (Date.now() % 60_000) + CLOCK_BOUNDARY_MARGIN_MS;
    this.clockTimer = setTimeout(() => {
      this.clockTimer = undefined;
      this.renderClock();
      if (this.enabled) this.scheduleClockTick();
    }, delay);
  }

  private stopClockTimer(): void {
    if (this.clockTimer) {
      clearTimeout(this.clockTimer);
      this.clockTimer = undefined;
    }
  }

  private renderClock(): void {
    if (!this.enabled) {
      this.clockItem.hide();
      this.sepAfterClock.hide();
      return;
    }
    const now = new Date();
    const hh = String(now.getHours()).padStart(2, '0');
    const mm = String(now.getMinutes()).padStart(2, '0');
    this.clockItem.text = `$(clock) ${hh}:${mm}`;
    this.clockItem.show();
    if (this.paperActive) this.sepAfterClock.show();
    else this.sepAfterClock.hide();
  }

  // ── 番茄钟 ──

  private startTickTimer(): void {
    if (this.tickTimer) return;
    // 比 1 秒密一点，只为了让显示跟着真实时钟走；剩余秒数按时间戳算
    this.tickTimer = setInterval(() => this.tick(), TICK_MS);
  }

  private stopTickTimer(): void {
    if (this.tickTimer) {
      clearInterval(this.tickTimer);
      this.tickTimer = undefined;
    }
  }

  private tick(): void {
    const remaining = this.remainingFromClock();
    if (remaining > 0) {
      if (remaining !== this.remaining) {
        this.remaining = remaining;
        this.renderPomodoro();
      }
      return;
    }
    this.completeRound();
  }

  /** 已到结束时刻但 tick 延迟时，先幂等结算本轮（切阶段并只通知一次） */
  private finishIfDue(): boolean {
    if (!this.running || Date.now() < this.endAt) return false;
    this.completeRound();
    return true;
  }

  private completeRound(): void {
    const finishedFocus = this.mode === 'focus';
    this.stopTickTimer();
    this.running = false;
    this.mode = finishedFocus ? 'break' : 'focus';
    this.pausedRemainingMs = 0;
    this.remaining = finishedFocus ? this.breakSeconds : this.focusSeconds;
    if (this.enabled) this.renderPomodoro();
    if (!this.enabled) return;
    const focusMin = Math.round(this.focusSeconds / 60);
    const breakMin = Math.round(this.breakSeconds / 60);
    this.onFinished?.(this.mode, focusMin, breakMin);
  }

  private renderPomodoro(): void {
    if (!this.enabled || !this.paperActive) {
      this.pomodoroItem.hide();
      this.sepBetween.hide();
      return;
    }
    const mm = String(Math.floor(this.remaining / 60)).padStart(2, '0');
    const ss = String(this.remaining % 60).padStart(2, '0');
    this.sepBetween.show();
    const focused = this.mode === 'focus';
    const label = focused ? '专注' : '休息';
    const minutes = Math.round((focused ? this.focusSeconds : this.breakSeconds) / 60);
    const total = focused ? this.focusSeconds : this.breakSeconds;
    const paused = !this.running && (this.pausedRemainingMs > 0 || this.remaining < total);
    this.pomodoroItem.text = `$(watch) ${label} ${mm}:${ss}`;
    this.pomodoroItem.tooltip = this.running
      ? `${label}中… 点击打开菜单（${minutes} 分钟一轮）`
      : paused
        ? `已暂停（剩 ${mm}:${ss}）· 点击打开菜单`
        : `番茄钟：点击打开菜单（${label} ${minutes} 分钟）`;
    this.pomodoroItem.show();
  }
}
