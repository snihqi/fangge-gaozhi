/**
 * 顶栏用的「值选择」下拉
 *
 * 为什么不用原生 <select>：在 macOS 的 VS Code webview（Electron）里，原生下拉会被系统
 * 渲染成毛玻璃弹窗——半透明、带动画（看起来"卡一下"）、位置由系统决定、样式不受控制，
 * 和「整理 ▾」那种自绘菜单完全不是一个观感。这里统一成自绘菜单。
 *
 * 交互：点击展开 / 再点收起；点外面或按 Esc 收起；上下键在选项间移动；Enter 选中。
 */

import { closeOtherMenus, registerMenu } from './menuRegistry';

export interface SelectOption {
  value: string;
  label: string;
}

export class SelectMenu {
  public readonly el: HTMLElement;
  private readonly toggle: HTMLButtonElement;
  private readonly list: HTMLElement;
  private options: SelectOption[];
  private current: string;

  constructor(
    options: SelectOption[],
    initial: string,
    private readonly onSelect: (value: string) => void,
    title = ''
  ) {
    this.options = [...options];
    this.current = initial;

    this.el = document.createElement('div');
    this.el.className = 'gaozhi-menu gaozhi-menu--select';

    this.toggle = document.createElement('button');
    this.toggle.type = 'button';
    this.toggle.className = 'gaozhi-btn gaozhi-menu-toggle';
    if (title) {
      this.toggle.title = title;
    }
    this.toggle.addEventListener('click', (event) => {
      event.stopPropagation();
      const willOpen = !this.el.classList.contains('is-open');
      if (willOpen) {
        closeOtherMenus(this.el); // 一次只允许一个菜单展开
      }
      this.el.classList.toggle('is-open', willOpen);
      if (willOpen) {
        this.focusSelected();
      }
    });

    this.list = document.createElement('div');
    this.list.className = 'gaozhi-menu-list';
    this.list.setAttribute('role', 'listbox');

    this.el.append(this.toggle, this.list);
    this.render();

    registerMenu(this.el, () => this.close());
    this.el.addEventListener('keydown', (event) => {
      if (event.key === 'Escape') {
        this.close();
        this.toggle.focus();
      }
    });
  }

  get value(): string {
    return this.current;
  }

  /** 同步外部状态（例如设置被外部改掉） */
  public setValue(value: string): void {
    if (this.current === value) {
      return;
    }
    this.current = value;
    this.render();
  }

  /** 补齐一个动态选项（例如「适应窗口」算出来的自定义缩放），并选中它 */
  public ensureOption(value: string, label: string): void {
    if (!this.options.some((option) => option.value === value)) {
      this.options.push({ value, label });
    }
    this.current = value;
    this.render();
  }

  private close(): void {
    this.el.classList.remove('is-open');
  }

  private currentLabel(): string {
    return this.options.find((option) => option.value === this.current)?.label ?? this.current;
  }

  private render(): void {
    // 标签单独包一层 span：宽度固定时才能用省略号截断长字体名，
    // 也避免「切换字体 → 按钮变宽/变窄 → 工具栏折行 → 视口高度变化 → 适应窗口倍率跳变」
    const label = document.createElement('span');
    label.className = 'gaozhi-menu-toggle-label';
    label.textContent = this.currentLabel();
    const caret = document.createElement('span');
    caret.className = 'gaozhi-menu-toggle-caret';
    caret.setAttribute('aria-hidden', 'true');
    caret.textContent = '▾';
    this.toggle.replaceChildren(label, caret);
    this.list.replaceChildren(
      ...this.options.map((option) => {
        const item = document.createElement('button');
        item.type = 'button';
        item.className = 'gaozhi-menu-item gaozhi-menu-option';
        item.dataset.value = option.value;
        item.setAttribute('role', 'option');
        const selected = option.value === this.current;
        item.classList.toggle('is-selected', selected);
        item.setAttribute('aria-selected', String(selected));
        item.textContent = option.label;
        item.addEventListener('click', (event) => {
          event.stopPropagation();
          this.close();
          if (this.current !== option.value) {
            this.current = option.value;
            this.render();
            this.onSelect(option.value);
          }
        });
        item.addEventListener('keydown', (event) => {
          if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
            event.preventDefault();
            const items = Array.from(this.list.querySelectorAll<HTMLButtonElement>('.gaozhi-menu-option'));
            const index = items.indexOf(item);
            const next = event.key === 'ArrowDown' ? index + 1 : index - 1;
            items[(next + items.length) % items.length]?.focus();
          }
        });
        return item;
      })
    );
  }

  private focusSelected(): void {
    const selected = this.list.querySelector<HTMLButtonElement>('.gaozhi-menu-option.is-selected');
    (selected ?? this.list.querySelector<HTMLButtonElement>('.gaozhi-menu-option'))?.focus();
  }
}
