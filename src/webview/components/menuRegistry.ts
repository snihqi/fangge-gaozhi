/**
 * 顶栏所有下拉菜单的统一管理。
 *
 * 之前每个菜单各自监听 `document.click`，又都在 toggle 上 `stopPropagation`，
 * 结果：点 A 菜单的开关时，B 菜单的监听收不到事件 → 几个菜单能同时展开。
 *
 * 这里改成集中管理：
 *   1. 同一时刻只允许一个菜单展开（打开新的，自动关掉其它）
 *   2. 用 window 捕获阶段的 pointerdown 判「点在外面」，bubbling 被 stopPropagation 也挡不住
 *   3. 失焦（点到编辑器/资源管理器等 webview 之外）时全部收起
 */
interface RegisteredMenu {
  el: HTMLElement;
  close: () => void;
}

const menus = new Set<RegisteredMenu>();
let listening = false;

function ensureGlobalListeners(): void {
  if (listening) {
    return;
  }
  listening = true;

  window.addEventListener(
    'pointerdown',
    (event) => {
      const target = event.target as Node | null;
      if (!target) {
        return;
      }
      for (const menu of [...menus]) {
        if (!menu.el.contains(target)) {
          menu.close();
        }
      }
    },
    true
  );

  window.addEventListener('blur', () => {
    closeAllMenus();
  });
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
      closeAllMenus();
    }
  });
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
      // 有菜单开着时 Esc 只负责关菜单：阻止默认，页面的「按 Esc 退出禅模式」据此让路
      if (closeAllMenus()) {
        event.preventDefault();
      }
    }
  });
}

/** 关掉所有已展开的菜单；返回是否真的关掉了至少一个（给 Esc 判断用） */
export function closeAllMenus(): boolean {
  let closed = false;
  for (const menu of [...menus]) {
    if (menu.el.classList.contains('is-open')) {
      closed = true;
    }
    menu.close();
  }
  return closed;
}

export function registerMenu(el: HTMLElement, close: () => void): void {
  menus.add({ el, close });
  ensureGlobalListeners();
}

/** 打开某个菜单前调用：关掉除它以外的所有菜单 */
export function closeOtherMenus(except: HTMLElement): void {
  for (const menu of [...menus]) {
    if (menu.el !== except) {
      menu.close();
    }
  }
}


