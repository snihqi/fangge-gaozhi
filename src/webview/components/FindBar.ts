/**
 * 稿纸内的查找 / 替换条
 *
 * VS Code 自带的 Cmd+F 只对普通文本编辑器生效，自定义编辑器（稿纸）拿不到，
 * 所以这里自己实现一条：输入即高亮、Enter 下一个、Shift+Enter 上一个、Esc 关闭。
 */
export interface FindStatus {
  total: number;
  current: number;
}

export interface FindBarCallbacks {
  onQuery: (query: string) => FindStatus;
  onNext: () => FindStatus;
  onPrev: () => FindStatus;
  onReplace: (replacement: string) => FindStatus;
  onReplaceAll: (replacement: string) => FindStatus;
  onClose: () => void;
}

export class FindBar {
  private readonly root: HTMLDivElement;
  private readonly queryInput: HTMLInputElement;
  private readonly replaceInput: HTMLInputElement;
  private readonly counter: HTMLSpanElement;
  private visible = false;

  constructor(container: HTMLElement, private readonly callbacks: FindBarCallbacks) {
    this.root = document.createElement('div');
    this.root.className = 'gaozhi-find-bar';
    this.root.hidden = true;

    const queryWrap = document.createElement('div');
    queryWrap.className = 'gaozhi-find-row';
    this.queryInput = document.createElement('input');
    this.queryInput.type = 'text';
    this.queryInput.placeholder = '查找';
    this.queryInput.className = 'gaozhi-find-input';
    this.counter = document.createElement('span');
    this.counter.className = 'gaozhi-find-counter';

    const prevBtn = document.createElement('button');
    prevBtn.type = 'button';
    prevBtn.textContent = '↑';
    prevBtn.title = '上一个（Shift+Enter）';
    const nextBtn = document.createElement('button');
    nextBtn.type = 'button';
    nextBtn.textContent = '↓';
    nextBtn.title = '下一个（Enter）';
    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.textContent = '✕';
    closeBtn.title = '关闭（Esc）';

    queryWrap.append(this.queryInput, this.counter, prevBtn, nextBtn, closeBtn);

    const replaceWrap = document.createElement('div');
    replaceWrap.className = 'gaozhi-find-row';
    this.replaceInput = document.createElement('input');
    this.replaceInput.type = 'text';
    this.replaceInput.placeholder = '替换为';
    this.replaceInput.className = 'gaozhi-find-input';
    const replaceBtn = document.createElement('button');
    replaceBtn.type = 'button';
    replaceBtn.textContent = '替换';
    const replaceAllBtn = document.createElement('button');
    replaceAllBtn.type = 'button';
    replaceAllBtn.textContent = '全部替换';
    replaceWrap.append(this.replaceInput, replaceBtn, replaceAllBtn);

    this.root.append(queryWrap, replaceWrap);
    container.appendChild(this.root);

    const showStatus = (status: FindStatus) => this.setStatus(status);
    const refresh = () => showStatus(this.callbacks.onQuery(this.queryInput.value));

    this.queryInput.addEventListener('input', refresh);
    this.queryInput.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') {
        event.preventDefault();
        // 注意：只移动、不再触发一次搜索，否则索引会被重置回第一个
        showStatus(event.shiftKey ? this.callbacks.onPrev() : this.callbacks.onNext());
      } else if (event.key === 'Escape') {
        event.preventDefault();
        this.close();
      }
    });
    this.replaceInput.addEventListener('keydown', (event) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        this.close();
      } else if (event.key === 'Enter') {
        event.preventDefault();
        showStatus(this.callbacks.onReplace(this.replaceInput.value));
      }
    });
    prevBtn.addEventListener('click', () => showStatus(this.callbacks.onPrev()));
    nextBtn.addEventListener('click', () => showStatus(this.callbacks.onNext()));
    closeBtn.addEventListener('click', () => this.close());
    replaceBtn.addEventListener('click', () =>
      showStatus(this.callbacks.onReplace(this.replaceInput.value))
    );
    replaceAllBtn.addEventListener('click', () =>
      showStatus(this.callbacks.onReplaceAll(this.replaceInput.value))
    );
  }

  public get queryText(): string {
    return this.queryInput.value;
  }

  public get isVisible(): boolean {
    return this.visible;
  }

  public open(): void {
    this.visible = true;
    this.root.hidden = false;
    this.queryInput.focus();
    this.queryInput.select();
  }

  public close(): void {
    this.visible = false;
    this.root.hidden = true;
    this.callbacks.onClose();
  }

  /** 外部（编辑/重绘）导致匹配变化后，只更新计数，不重新搜索 */
  public setStatus(status: FindStatus): void {
    this.counter.textContent =
      status.total === 0 && this.queryInput.value ? '无结果' : `${status.current}/${status.total}`;
  }
}
