/**
 * 番茄钟到时提醒条：显示在稿纸顶部，禅模式下也能看到（VS Code 默认会静音禅模式里的系统通知）。
 * 不抢输入焦点，20 秒后自动收起；可直接点按钮开始下一阶段。
 */

const AUTO_HIDE_MS = 20_000;

export class PomodoroNotice {
  private readonly el: HTMLElement;
  private readonly textEl: HTMLElement;
  private readonly actionBtn: HTMLButtonElement;
  private readonly closeBtn: HTMLButtonElement;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private openFlag = false;

  constructor(container: HTMLElement, onAction: () => void) {
    this.el = document.createElement('div');
    this.el.className = 'gaozhi-pomodoro-notice';
    this.el.setAttribute('role', 'status');
    this.el.setAttribute('aria-live', 'polite');

    this.textEl = document.createElement('span');
    this.textEl.className = 'gaozhi-pomodoro-notice-text';

    this.actionBtn = document.createElement('button');
    this.actionBtn.type = 'button';
    this.actionBtn.className = 'gaozhi-pomodoro-notice-action';
    this.actionBtn.addEventListener('click', (event) => {
      event.stopPropagation();
      this.close();
      onAction();
    });

    this.closeBtn = document.createElement('button');
    this.closeBtn.type = 'button';
    this.closeBtn.className = 'gaozhi-pomodoro-notice-close';
    this.closeBtn.textContent = '×';
    this.closeBtn.title = '关闭提醒';
    this.closeBtn.setAttribute('aria-label', '关闭提醒');
    this.closeBtn.addEventListener('click', (event) => {
      event.stopPropagation();
      this.close();
    });

    this.el.append(this.textEl, this.actionBtn, this.closeBtn);
    container.appendChild(this.el);
  }

  public get isOpen(): boolean {
    return this.openFlag;
  }

  public show(text: string, actionLabel: string): void {
    this.textEl.textContent = text;
    this.actionBtn.textContent = actionLabel;
    this.el.classList.add('is-open');
    this.openFlag = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => this.close(), AUTO_HIDE_MS);
  }

  public close(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    if (!this.openFlag) return;
    this.openFlag = false;
    this.el.classList.remove('is-open');
  }
}
