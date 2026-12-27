import type {
  ManuscriptTarget,
  SidebarDragPayload,
  SidebarDropPosition,
  SidebarFileNode,
  SidebarFolderNode,
  SidebarHostMessage,
  SidebarNode,
  SidebarSnapshot,
  SidebarWebviewMessage,
} from '../core/sidebarTypes';
import { folderParent } from '../core/manuscriptOrder';

declare function acquireVsCodeApi(): {
  postMessage(msg: SidebarWebviewMessage): void;
};

interface Assets {
  fileLight: string;
  fileDark: string;
  folderLight: string;
  folderDark: string;
}

const assets: Assets = (window as unknown as { __gaozhiSidebarAssets?: Assets }).__gaozhiSidebarAssets ?? {
  fileLight: '',
  fileDark: '',
  folderLight: '',
  folderDark: '',
};

const vscode = acquireVsCodeApi();
const root = document.getElementById('app') as HTMLElement;
const IS_MAC = /Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent || '');

/** ⌘（macOS）或 Ctrl（Windows / Linux）点击多选；macOS 的 Ctrl+点击保留给右键菜单 */
function hasMultiSelectModifier(event: MouseEvent): boolean {
  return IS_MAC ? event.metaKey : event.ctrlKey || event.metaKey;
}

let snapshot: SidebarSnapshot = {
  summary: { count: 0, chars: 0, tooltip: '' },
  nodes: [],
};
let snapshotLoaded = false;
let selection: ManuscriptTarget[] = [];
let selectedKeys = new Set<string>();
let snapshotKeys = new Set<string>();
let pendingReveal: string | null = null;
const collapsed = new Set<string>();
let drag: {
  payload: SidebarDragPayload;
  keys: Set<string>;
  folderParents: Set<string>;
  row: HTMLElement;
} | null = null;
const deferredMessages: SidebarHostMessage[] = [];
let dropIndicator: { targetKey: string; position: SidebarDropPosition; rowKey: string } | null = null;
let selectionAnchorKey: string | null = null;
let suppressedClickKey: string | null = null;
/** 最近一次点击卷箭头的时间：避免后续 dblclick 冒泡到卷行把这次折叠/展开再抵消一次 */
let lastChevronToggle: { key: string; at: number } | undefined;
let currentMenu: HTMLElement | null = null;
let menuAbort: AbortController | null = null;
let currentRowKey: string | null = null;
let sidebarRoot: HTMLElement | null = null;

const rowByKey = new Map<string, HTMLElement>();
const visibleRows: HTMLElement[] = [];
const rowIndexByKey = new Map<string, number>();
const rowMetaByKey = new Map<string, HTMLElement>();
let summaryRow: HTMLElement;
let summaryMeta: HTMLElement;
const nodeByKey = new Map<string, SidebarNode>();
const parentByKey = new Map<string, string>();

function post(msg: SidebarWebviewMessage): void {
  vscode.postMessage(msg);
}

function targetKey(t: ManuscriptTarget): string {
  return t.kind === 'file' ? `file:${t.relativePath}` : `folder:${t.folderPath}`;
}

function nodeKey(node: SidebarNode): string {
  return node.kind === 'file' ? `file:${node.relPath}` : `folder:${node.folderPath}`;
}

function targetOf(node: SidebarNode): ManuscriptTarget {
  return node.kind === 'file'
    ? { kind: 'file', relativePath: node.relPath }
    : { kind: 'folder', folderPath: node.folderPath };
}

function isSelected(target: ManuscriptTarget): boolean {
  return selectedKeys.has(targetKey(target));
}

function focusRow(el: HTMLElement): void {
  const previous = currentRowKey ? rowByKey.get(currentRowKey) : undefined;
  if (previous && previous !== el) previous.tabIndex = -1;
  el.tabIndex = 0;
  currentRowKey = el.dataset.key ?? null;
  el.focus({ preventScroll: true });
  el.scrollIntoView({ block: 'nearest' });
}

function markSelected(row: HTMLElement, selected: boolean): void {
  row.classList.toggle('selected', selected);
  row.setAttribute('aria-selected', String(selected));
}

function setSelectionFromLocal(next: ManuscriptTarget[], notify: boolean): void {
  const keys = new Set<string>();
  const clean: ManuscriptTarget[] = [];
  for (const target of next) {
    const key = targetKey(target);
    if (keys.has(key)) continue;
    keys.add(key);
    clean.push(target);
    const row = rowByKey.get(key);
    if (row && !selectedKeys.has(key)) markSelected(row, true);
  }
  for (const key of selectedKeys) {
    const row = rowByKey.get(key);
    if (row && !keys.has(key)) markSelected(row, false);
  }
  selection = clean;
  selectedKeys = keys;
  if (notify) post({ type: 'SELECTION_CHANGED', selection });
}

/** 按住 ⌘（Windows / Linux 为 Ctrl）点击：把该项加入 / 移出多选 */
function toggleSelection(target: ManuscriptTarget): void {
  const key = targetKey(target);
  if (isSelected(target)) setSelectionFromLocal(selection.filter((s) => targetKey(s) !== key), true);
  else setSelectionFromLocal([...selection, target], true);
}

/** 按住 Shift 点击：选中锚点与当前项之间可见的所有行 */
function selectRangeTo(target: ManuscriptTarget): void {
  const clickedKey = targetKey(target);
  const from = selectionAnchorKey ? rowIndexByKey.get(selectionAnchorKey) ?? -1 : -1;
  const to = rowIndexByKey.get(clickedKey) ?? -1;
  if (from < 0 || to < 0) {
    selectionAnchorKey = clickedKey;
    setSelectionFromLocal([target], true);
    return;
  }
  const start = Math.min(from, to);
  const end = Math.max(from, to);
  const range: ManuscriptTarget[] = [];
  for (let i = start; i <= end; i += 1) {
    const node = nodeByKey.get(visibleRows[i].dataset.key!);
    if (node) range.push(targetOf(node));
  }
  setSelectionFromLocal(range, true);
}

function collectKeys(nodes: readonly SidebarNode[], keys: Set<string>): void {
  for (const node of nodes) {
    keys.add(nodeKey(node));
    if (node.kind === 'folder') collectKeys(node.children, keys);
  }
}

function createIcon(kind: 'file' | 'folder'): HTMLElement {
  const wrap = document.createElement('span');
  wrap.className = 'row-icon';
  const light = document.createElement('img');
  light.className = 'icon-light';
  light.alt = '';
  light.draggable = false;
  light.src = kind === 'file' ? assets.fileLight : assets.folderLight;
  const dark = document.createElement('img');
  dark.className = 'icon-dark';
  dark.alt = '';
  dark.draggable = false;
  dark.src = kind === 'file' ? assets.fileDark : assets.folderDark;
  wrap.append(light, dark);
  return wrap;
}

function createChevron(expanded: boolean, hasChildren: boolean, label: string): HTMLElement {
  if (!hasChildren) {
    const spacer = document.createElement('span');
    spacer.className = 'c-chev';
    return spacer;
  }
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = `c-chev chev${expanded ? ' expanded' : ''}`;
  btn.tabIndex = -1;
  btn.setAttribute('aria-label', label);
  return btn;
}

function createFileRow(node: SidebarFileNode): HTMLElement {
  const row = document.createElement('div');
  row.className = 'row file-row';
  row.dataset.key = `file:${node.relPath}`;
  row.setAttribute('role', 'treeitem');
  row.tabIndex = -1;
  row.draggable = true;
  row.title = node.tooltip;

  const chev = document.createElement('span');
  chev.className = 'c-chev';
  const title = document.createElement('span');
  title.className = 'c-title';
  title.textContent = node.name;
  const chars = document.createElement('span');
  chars.className = 'c-chars meta';
  chars.textContent = `${node.chars.toLocaleString()} 字`;
  rowMetaByKey.set(nodeKey(node), chars);
  row.append(chev, createIcon('file'), title, chars);
  return row;
}

function createFolderRow(node: SidebarFolderNode): HTMLElement {
  const hasChildren = node.children.length > 0;
  const expanded = hasChildren && !collapsed.has(node.folderPath);
  const row = document.createElement('div');
  row.className = 'row folder-row';
  row.dataset.key = `folder:${node.folderPath}`;
  row.setAttribute('role', 'treeitem');
  row.setAttribute('aria-expanded', String(expanded));
  row.tabIndex = -1;
  row.draggable = true;
  row.title = node.tooltip;

  const chev = createChevron(expanded, hasChildren, expanded ? '折叠' : '展开');
  chev.addEventListener('click', (event) => {
    event.stopPropagation();
    if (!hasChildren) return;
    lastChevronToggle = { key: nodeKey(node), at: Date.now() };
    toggleFolder(node.folderPath);
  });
  chev.addEventListener('dblclick', (event) => {
    event.preventDefault();
    event.stopPropagation();
  });
  const title = document.createElement('span');
  title.className = 'c-title';
  title.textContent = node.name;
  const meta = document.createElement('span');
  meta.className = 'c-folder-meta meta';
  meta.textContent = node.fileCount > 0 ? `${node.fileCount} 篇 · ${node.totalChars.toLocaleString()} 字` : '无章节';
  row.append(chev, createIcon('folder'), title, meta);
  rowMetaByKey.set(nodeKey(node), meta);
  return row;
}

function renderNodes(nodes: readonly SidebarNode[], container: HTMLElement, parentKey?: string): void {
  for (const node of nodes) {
    const key = nodeKey(node);
    nodeByKey.set(key, node);
    const row = node.kind === 'file' ? createFileRow(node) : createFolderRow(node);
    rowByKey.set(key, row);
    rowIndexByKey.set(key, visibleRows.length);
    visibleRows.push(row);
    markSelected(row, selectedKeys.has(key));
    if (parentKey) parentByKey.set(key, parentKey);
    container.append(row);
    if (node.kind === 'folder') {
      if (node.children.length > 0 && !collapsed.has(node.folderPath)) {
        const kids = document.createElement('div');
        kids.className = 'children';
        renderNodes(node.children, kids, key);
        container.append(kids);
      }
    }
  }
}

function render(): void {
  const oldScroller = sidebarRoot;
  const oldScrollTop = oldScroller?.scrollTop ?? 0;
  const focusChain: string[] = [];
  for (let key = currentRowKey; key; key = parentByKey.get(key) ?? null) focusChain.push(key);
  const hadFocus = Boolean(oldScroller && oldScroller.contains(document.activeElement));
  sidebarRoot = document.createElement('div');
  sidebarRoot.className = 'sidebar-root';
  sidebarRoot.setAttribute('role', 'tree');
  sidebarRoot.setAttribute('aria-label', '原稿树');
  sidebarRoot.tabIndex = 0;
  sidebarRoot.addEventListener('contextmenu', (event) => event.preventDefault());

  summaryRow = document.createElement('div');
  summaryRow.className = 'summary-row';
  summaryRow.title = snapshot.summary.tooltip;
  const summaryLabel = document.createElement('span');
  summaryLabel.className = 'summary-label';
  summaryLabel.textContent = '全部原稿';
  summaryMeta = document.createElement('span');
  summaryMeta.className = 'summary-meta';
  summaryMeta.textContent = `${snapshot.summary.count} 篇 · ${snapshot.summary.chars.toLocaleString()} 字`;
  summaryRow.append(summaryLabel, summaryMeta);
  sidebarRoot.append(summaryRow);

  clearDropIndicator();
  rowByKey.clear();
  visibleRows.length = 0;
  rowIndexByKey.clear();
  rowMetaByKey.clear();
  nodeByKey.clear();
  parentByKey.clear();
  const tree = document.createElement('div');
  tree.className = 'tree';
  renderNodes(snapshot.nodes, tree);
  sidebarRoot.append(tree);

  if (snapshot.nodes.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'empty-hint';
    empty.textContent = '还没有章节，点击右上角新建章节';
    sidebarRoot.append(empty);
  }

  root.replaceChildren(sidebarRoot);
  sidebarRoot.scrollTop = oldScrollTop;
  currentRowKey = focusChain.find((key) => rowByKey.has(key)) ?? null;
  const focused = currentRowKey ? rowByKey.get(currentRowKey)! : sidebarRoot;
  focused.tabIndex = 0;
  if (hadFocus) focused.focus({ preventScroll: true });
  bindRows();
}

function bindRows(): void {
  if (!sidebarRoot) return;
  for (const [key, row] of rowByKey) {
    const node = nodeByKey.get(key);
    if (!node) continue;
    const target = targetOf(node);
    row.addEventListener('mousedown', (event) => {
      if (event.button !== 0) return;
      const multi = hasMultiSelectModifier(event);
      const range = event.shiftKey;
      if (!multi && !range) {
        suppressedClickKey = null;
        return;
      }
      // 在按下时就完成多选：不依赖随后 click 事件里的修饰键，也避免误触发打开文件
      event.preventDefault();
      closeMenu();
      focusRow(row);
      if (range && !multi) {
        // Shift 连选沿用第一次点击的锚点，连续 Shift 点击不应把锚点挪到上一次落点
        selectRangeTo(target);
      } else {
        toggleSelection(target);
        selectionAnchorKey = key;
      }
      suppressedClickKey = key;
    });
    row.addEventListener('click', (event) => {
      if (event.button !== 0) return;
      if (suppressedClickKey === key) {
        suppressedClickKey = null;
        event.preventDefault();
        return;
      }
      closeMenu();
      if (hasMultiSelectModifier(event)) {
        event.preventDefault();
        focusRow(row);
        toggleSelection(target);
        selectionAnchorKey = key;
        return;
      }
      if (event.shiftKey) {
        event.preventDefault();
        focusRow(row);
        selectRangeTo(target);
        return;
      }
      focusRow(row);
      selectionAnchorKey = key;
      setSelectionFromLocal([target], true);
      if (node.kind === 'file') {
        post({ type: 'COMMAND', command: 'gaozhi.openTreeItem', target, selection: selection.slice() });
      }
    });
    if (node.kind === 'folder') {
      row.addEventListener('dblclick', (event) => {
        // 快速点箭头产生的双击不能冒泡到卷行再抵消一次折叠/展开
        if ((event.target as HTMLElement).closest?.('.c-chev')) return;
        if (lastChevronToggle?.key === key && Date.now() - lastChevronToggle.at < 700) return;
        event.preventDefault();
        if (node.children.length > 0) {
          toggleFolder(node.folderPath);
          const again = rowByKey.get(key);
          if (again) focusRow(again);
        }
      });
    }
    row.addEventListener('contextmenu', (event) => {
      event.preventDefault();
      event.stopPropagation();
      focusRow(row);
      if (!isSelected(target)) {
        selectionAnchorKey = key;
        setSelectionFromLocal([target], true);
      }
      openContextMenu(event.clientX, event.clientY, node);
    });
    row.addEventListener('dragstart', (event) => {
      closeMenu();
      const dragTargets = isSelected(target) ? selection : [target];
      const payload: SidebarDragPayload = { files: [], folders: [] };
      for (const t of dragTargets) {
        if (t.kind === 'file') payload.files.push(t.relativePath);
        else payload.folders.push(t.folderPath);
      }
      if (payload.files.length === 0 && payload.folders.length === 0) {
        event.preventDefault();
        return;
      }
      drag = {
        payload,
        keys: new Set(dragTargets.map(targetKey)),
        folderParents: new Set(payload.folders.map(folderParent)),
        row,
      };
      row.classList.add('dragging');
      if (event.dataTransfer) {
        event.dataTransfer.effectAllowed = 'move';
        event.dataTransfer.setData('text/plain', node.kind === 'file' ? node.relPath : node.folderPath);
      }
    });
    row.addEventListener('dragend', () => cleanupDrag());
    row.addEventListener('dragover', (event) => {
      if (!drag) return;
      const position = resolveDropPosition(row, node, event.clientY, drag);
      if (!position) {
        if (event.dataTransfer) event.dataTransfer.dropEffect = 'none';
        if (dropIndicator?.targetKey === key) clearDropIndicator();
        return;
      }
      event.preventDefault();
      if (event.dataTransfer) event.dataTransfer.dropEffect = 'move';
      setDropIndicator(row, key, position, node);
    });
    row.addEventListener('dragleave', (event) => {
      const related = event.relatedTarget as Node | null;
      if (!related || !row.contains(related)) {
        if (dropIndicator?.targetKey === key) clearDropIndicator();
      }
    });
    row.addEventListener('drop', (event) => {
      if (!drag) return;
      event.preventDefault();
      const position = resolveDropPosition(row, node, event.clientY, drag);
      const { payload } = drag;
      cleanupDrag();
      if (position) post({ type: 'DROP', target, position, payload });
    });
  }
  sidebarRoot.onkeydown = (event) => {
    if (event.key === 'Escape') {
      closeMenu();
      return;
    }
    if ((event.metaKey || event.ctrlKey) && !event.altKey && event.key.toLowerCase() === 'a') {
      event.preventDefault();
      const all: ManuscriptTarget[] = [];
      for (const key of rowByKey.keys()) {
        const node = nodeByKey.get(key);
        if (node) all.push(targetOf(node));
      }
      if (all.length > 0) {
        selectionAnchorKey = currentRowKey;
        setSelectionFromLocal(all, true);
      }
      return;
    }
    if (event.metaKey || event.ctrlKey || event.altKey) return;
    if (visibleRows.length === 0) return;
    const active = document.activeElement?.closest<HTMLElement>('.row[data-key]');
    const index = active?.dataset.key ? rowIndexByKey.get(active.dataset.key) ?? -1 : -1;
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      const previousKey = active?.dataset.key ?? currentRowKey;
      let nextIndex: number;
      if (index < 0) {
        nextIndex = event.key === 'ArrowDown' ? 0 : visibleRows.length - 1;
      } else {
        nextIndex =
          event.key === 'ArrowDown'
            ? Math.min(visibleRows.length - 1, index + 1)
            : Math.max(0, index - 1);
      }
      const nextRow = visibleRows[nextIndex];
      const nextKey = nextRow.dataset.key ?? '';
      const nextNode = nodeByKey.get(nextKey);
      if (event.shiftKey && nextNode && previousKey) {
        if (!selectionAnchorKey || !rowByKey.has(selectionAnchorKey)) selectionAnchorKey = previousKey;
        focusRow(nextRow);
        selectRangeTo(targetOf(nextNode));
      } else {
        focusRow(nextRow);
        selectionAnchorKey = nextKey;
      }
      return;
    }
    if (!active) return;
    const key = active.dataset.key ?? '';
    const node = nodeByKey.get(key);
    if (!node) return;
    const target = targetOf(node);
    if (event.key === ' ') {
      event.preventDefault();
      selectionAnchorKey = key;
      setSelectionFromLocal([target], true);
      focusRow(active);
      return;
    }
    if (event.key === 'Enter') {
      event.preventDefault();
      selectionAnchorKey = key;
      if (node.kind === 'file') {
        setSelectionFromLocal([target], true);
        post({ type: 'COMMAND', command: 'gaozhi.openTreeItem', target, selection: selection.slice() });
      } else {
        setSelectionFromLocal([target], true);
        if (node.children.length > 0) {
          toggleFolder(node.folderPath);
          const again = rowByKey.get(key);
          if (again) focusRow(again);
        } else {
          focusRow(active);
        }
      }
      return;
    }
    if (node.kind === 'folder') {
      if (event.key === 'ArrowRight' && node.children.length > 0) {
        event.preventDefault();
        if (collapsed.has(node.folderPath)) {
          collapsed.delete(node.folderPath);
          render();
          const again = rowByKey.get(key);
          if (again) focusRow(again);
        } else {
          const firstChild = node.children[0];
          const childRow = rowByKey.get(targetKey(targetOf(firstChild)));
          if (childRow) focusRow(childRow);
        }
      } else if (event.key === 'ArrowLeft') {
        event.preventDefault();
        if (!collapsed.has(node.folderPath) && node.children.length > 0) {
          collapsed.add(node.folderPath);
          render();
          const again = rowByKey.get(key);
          if (again) focusRow(again);
        } else {
          const parentKey = parentByKey.get(key);
          const parentRow = parentKey ? rowByKey.get(parentKey) : undefined;
          if (parentRow) focusRow(parentRow);
        }
      }
    } else if (event.key === 'ArrowLeft') {
      const parentKey = parentByKey.get(key);
      const parentRow = parentKey ? rowByKey.get(parentKey) : undefined;
      if (parentRow) focusRow(parentRow);
    }
  };
}

function toggleFolder(folderPath: string): void {
  if (collapsed.has(folderPath)) collapsed.delete(folderPath);
  else collapsed.add(folderPath);
  render();
}

function clearDropIndicator(): void {
  if (!dropIndicator) return;
  const row = rowByKey.get(dropIndicator.rowKey);
  row?.classList.remove('drop-before', 'drop-after', 'drop-inside');
  dropIndicator = null;
}

/** 展开的卷：返回它最后一个可见后代行（折叠的卷或没有子项时返回 null） */
function lastVisibleDescendantRow(node: SidebarFolderNode): HTMLElement | null {
  if (node.children.length === 0 || collapsed.has(node.folderPath)) return null;
  let last = node.children[node.children.length - 1];
  while (last.kind === 'folder' && last.children.length > 0 && !collapsed.has(last.folderPath)) {
    last = last.children[last.children.length - 1];
  }
  return rowByKey.get(nodeKey(last)) ?? null;
}

function setDropIndicator(
  row: HTMLElement,
  key: string,
  position: SidebarDropPosition,
  node: SidebarNode
): void {
  if (dropIndicator && dropIndicator.targetKey === key && dropIndicator.position === position) return;
  clearDropIndicator();
  let indicatorRow = row;
  if (position === 'after' && node.kind === 'folder') {
    // 展开卷的「后面」实际落在整个卷的末尾：横线画在最后一个可见后代下方
    const last = lastVisibleDescendantRow(node);
    if (last) indicatorRow = last;
  }
  indicatorRow.classList.add(`drop-${position}`);
  dropIndicator = {
    targetKey: key,
    position,
    rowKey: indicatorRow.dataset.key ?? key,
  };
}

/** 根据指针在行内的位置决定落点：文件行分上下两半；文件夹行上下边缘排在前/后，中间移入文件夹 */
function resolveDropPosition(
  row: HTMLElement,
  node: SidebarNode,
  clientY: number,
  { payload, keys, folderParents }: NonNullable<typeof drag>
): SidebarDropPosition | null {
  if (keys.has(nodeKey(node))) return null;
  const hasFiles = payload.files.length > 0;
  if (node.kind === 'file' && !hasFiles) return null;
  if (node.kind === 'folder' && !hasFiles &&
    (folderParents.size !== 1 || !folderParents.has(folderParent(node.folderPath)))) return null;

  const rect = row.getBoundingClientRect();
  if (rect.height <= 0) return null;
  const y = Math.max(0, Math.min(rect.height, clientY - rect.top));
  if (node.kind === 'folder' && hasFiles) {
    if (node.children.length === 0) return 'inside';
    const edge = Math.min(8, Math.max(5, rect.height * 0.28));
    if (y < edge) return 'before';
    if (y > rect.height - edge) return 'after';
    return 'inside';
  }
  return y < rect.height / 2 ? 'before' : 'after';
}

function cleanupDrag(): void {
  drag?.row.classList.remove('dragging');
  drag = null;
  clearDropIndicator();
  for (const msg of deferredMessages.splice(0)) handleHostMessage(msg);
}

function closeMenu(): void {
  menuAbort?.abort();
  menuAbort = null;
  currentMenu?.remove();
  currentMenu = null;
}

interface MenuItem {
  label?: string;
  separator?: boolean;
  command?: string;
}

function buildMenuItems(node: SidebarNode): MenuItem[] {
  const selectedFiles = selection.filter((t) => t.kind === 'file');
  if (node.kind === 'file') {
    const items: MenuItem[] = [
      { label: '打开章节', command: 'gaozhi.openTreeItem' },
      { separator: true },
      { label: '在下方新建章节', command: 'gaozhi.newManuscriptFileBelow' },
      { separator: true },
      { label: '在文件管理器中显示', command: 'gaozhi.revealTreeItemInOS' },
      { label: '复制路径', command: 'gaozhi.copyTreeItemPath' },
      { separator: true },
      { label: '重命名…', command: 'gaozhi.renameTreeItem' },
      { label: '删除', command: 'gaozhi.deleteTreeItems' },
    ];
    if (selectedFiles.length > 1) {
      items.push({ separator: true }, { label: '合并所选章节…', command: 'gaozhi.mergeManuscriptFiles' });
    }
    return items;
  }
  return [
    { label: '在文件管理器中显示', command: 'gaozhi.revealTreeItemInOS' },
    { label: '复制路径', command: 'gaozhi.copyTreeItemPath' },
    { separator: true },
    { label: '新建章节', command: 'gaozhi.newManuscriptFile' },
    { label: '新建文件夹', command: 'gaozhi.newManuscriptFolder' },
    { separator: true },
    { label: '重命名…', command: 'gaozhi.renameTreeItem' },
    { label: '删除', command: 'gaozhi.deleteTreeItems' },
    { separator: true },
    { label: '合并导出为 TXT / MD…', command: 'gaozhi.exportFolderMergedText' },
  ];
}

function openContextMenu(x: number, y: number, node: SidebarNode): void {
  closeMenu();
  const menu = document.createElement('div');
  menu.className = 'context-menu';
  menu.setAttribute('role', 'menu');
  const target = targetOf(node);
  for (const item of buildMenuItems(node)) {
    if (item.separator) {
      const sep = document.createElement('div');
      sep.className = 'menu-separator';
      menu.append(sep);
      continue;
    }
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'menu-item';
    btn.setAttribute('role', 'menuitem');
    btn.textContent = item.label ?? '';
    btn.addEventListener('click', () => {
      const command = item.command;
      closeMenu();
      if (!command) return;
      post({ type: 'COMMAND', command, target, selection: selection.slice() });
    });
    menu.append(btn);
  }
  menu.addEventListener('contextmenu', (event) => event.preventDefault());
  document.body.append(menu);
  currentMenu = menu;
  const rect = menu.getBoundingClientRect();
  const left = Math.max(4, Math.min(x, window.innerWidth - rect.width - 4));
  const top = Math.max(4, Math.min(y, window.innerHeight - rect.height - 4));
  menu.style.left = `${left}px`;
  menu.style.top = `${top}px`;

  menuAbort = new AbortController();
  const opts = { capture: true, signal: menuAbort.signal };
  document.addEventListener(
    'pointerdown',
    (event) => {
      if (!menu.contains(event.target as Node)) closeMenu();
    },
    opts
  );
  // 不捕获：行元素失焦的 blur 也会冒泡到 window 的捕获阶段，会误把菜单关掉
  window.addEventListener(
    'blur',
    (event) => {
      if (event.target === window) closeMenu();
    },
    { signal: menuAbort.signal }
  );
  document.addEventListener('scroll', () => closeMenu(), opts);
}

/** 稿序与结构相同的快照只更新统计，避免重建滚动区和正在交互的行。 */
function collectStatisticChanges(
  before: readonly SidebarNode[],
  after: readonly SidebarNode[],
  changed: SidebarNode[]
): boolean {
  if (before.length !== after.length) return false;
  for (let i = 0; i < before.length; i++) {
    const a = before[i];
    const b = after[i];
    if (nodeKey(a) !== nodeKey(b) || a.name !== b.name) return false;
    if (a.kind === 'folder' && b.kind === 'folder') {
      if (a.fileCount !== b.fileCount || !collectStatisticChanges(a.children, b.children, changed)) return false;
      if (a.totalChars !== b.totalChars || a.tooltip !== b.tooltip) changed.push(b);
    } else if (a.kind === 'file' && b.kind === 'file') {
      if (a.chars !== b.chars || a.tooltip !== b.tooltip) changed.push(b);
    }
  }
  return true;
}

function applySnapshot(next: SidebarSnapshot): void {
  const changed: SidebarNode[] = [];
  const keepRows = snapshotLoaded && collectStatisticChanges(snapshot.nodes, next.nodes, changed);
  const oldSummary = snapshot.summary;
  snapshot = next;
  snapshotLoaded = true;
  if (keepRows) {
    const { count, chars, tooltip } = snapshot.summary;
    if (oldSummary.tooltip !== tooltip) summaryRow.title = tooltip;
    if (oldSummary.count !== count || oldSummary.chars !== chars) {
      summaryMeta.textContent = `${count} 篇 · ${chars.toLocaleString()} 字`;
    }
    for (const node of changed) {
      const key = nodeKey(node);
      const row = rowByKey.get(key);
      const meta = rowMetaByKey.get(key);
      if (!row || !meta) continue;
      row.title = node.tooltip;
      meta.textContent = node.kind === 'file'
        ? `${node.chars.toLocaleString()} 字`
        : node.fileCount > 0 ? `${node.fileCount} 篇 · ${node.totalChars.toLocaleString()} 字` : '无章节';
    }
  } else {
    closeMenu();
    snapshotKeys = new Set();
    collectKeys(snapshot.nodes, snapshotKeys);
    for (const dir of collapsed) {
      if (!snapshotKeys.has(`folder:${dir}`)) collapsed.delete(dir);
    }
    const valid = selection.filter((target) => snapshotKeys.has(targetKey(target)));
    if (valid.length !== selection.length) setSelectionFromLocal(valid, true);
    render();
  }
  if (pendingReveal) applyReveal(pendingReveal);
}

function applyReveal(relPath: string): void {
  if (!snapshotLoaded) {
    pendingReveal = relPath;
    return;
  }
  pendingReveal = null;
  const target: ManuscriptTarget = { kind: 'file', relativePath: relPath };
  const key = targetKey(target);
  if (!snapshotKeys.has(key)) return;
  if (!rowByKey.has(key)) {
    for (let dir = folderParent(relPath); dir; dir = folderParent(dir)) {
      collapsed.delete(dir);
    }
    render();
  }
  selectionAnchorKey = key;
  if (!isSelected(target)) setSelectionFromLocal([target], true);
  rowByKey.get(key)?.scrollIntoView({ block: 'nearest' });
}

window.addEventListener('message', (event: MessageEvent<SidebarHostMessage>) => {
  const msg = event.data;
  if (!msg || typeof msg !== 'object') return;
  if (drag) {
    // 重建行会中断拖放。保留选择与定位的消息顺序，连续快照只取最新一份。
    if (msg.type === 'SNAPSHOT' && deferredMessages.at(-1)?.type === 'SNAPSHOT') deferredMessages.pop();
    deferredMessages.push(msg);
    return;
  }
  handleHostMessage(msg);
});

function handleHostMessage(msg: SidebarHostMessage): void {
  switch (msg.type) {
    case 'SNAPSHOT': {
      applySnapshot(msg.snapshot);
      break;
    }
    case 'SET_SELECTION': {
      selectionAnchorKey = msg.selection.length === 1 ? targetKey(msg.selection[0]) : null;
      setSelectionFromLocal(msg.selection.filter((t) => snapshotKeys.has(targetKey(t))), false);
      break;
    }
    case 'REVEAL_FILE': {
      applyReveal(msg.relPath);
      break;
    }
    case 'COLLAPSE_ALL': {
      for (const key of snapshotKeys) {
        if (key.startsWith('folder:')) collapsed.add(key.slice('folder:'.length));
      }
      render();
      break;
    }
  }
}

document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape' && currentMenu) {
    event.preventDefault();
    closeMenu();
  }
});

render();
post({ type: 'READY' });
