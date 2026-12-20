/**
 * Grid Direct Input & IME Controller (マス目直接タイピング・IME変換・範囲選択制御コントローラ)
 */

import {
  deleteBackwardAtOffset,
  deleteForwardAtOffset,
  GridCursorCoords,
  insertNewlineAtOffset,
  insertTextAtOffset,
  moveCursorByKey,
  SelectedRangeInfo,
} from '../../core/cursorLogic';
import { DocumentLayoutResult } from '../../core/layoutEngine';
import { GaozhiConfig } from '../../core/theme';

export interface InputControllerCallbacks {
  getText: () => string;
  getLayout: () => DocumentLayoutResult;
  getConfig: () => GaozhiConfig;
  getCursorOffset: () => number;
  getCursorCoords: () => GridCursorCoords;
  getSelectionInfo: () => SelectedRangeInfo;
  onTextEdited: (newText: string, newCursorOffset: number) => void;
  onCursorMoved: (newCoords: GridCursorCoords, extendSelection: boolean) => void;
  onSelectAll: () => void;
  /** 输入 / 组字前把输入框重新贴到当前格（确保输入法拿到最新光标矩形） */
  repositionInput?: () => void;
}

export class GridInputController {
  private readonly textarea: HTMLTextAreaElement;
  private isComposing: boolean = false;

  constructor(
    container: HTMLElement,
    private readonly callbacks: InputControllerCallbacks
  ) {
    this.textarea = document.createElement('textarea');
    this.textarea.className = 'gaozhi-ime-input';
    this.textarea.setAttribute('autocorrect', 'off');
    this.textarea.setAttribute('autocapitalize', 'off');
    this.textarea.setAttribute('spellcheck', 'false');
    container.appendChild(this.textarea);

    this.bindEvents();
  }

  /** 只把隐藏输入框对到格子上，不改焦点归属（滚动时用，绝不能抢查找条的焦点） */
  public positionAtCell(cellElement: HTMLElement | null): void {
    if (!cellElement) {
      return;
    }
    const rect = cellElement.getBoundingClientRect();
    this.textarea.style.left = `${Math.max(0, rect.left)}px`;
    this.textarea.style.top = `${Math.max(0, rect.top)}px`;
  }

  public focusAtCell(
    cellElement: HTMLElement | null,
    options: { onlyIfNeeded?: boolean } = {}
  ): void {
    this.positionAtCell(cellElement);
    // 已经聚焦时不要重复 focus()：会打断输入法组字，也让每次重绘都多一次聚焦开销
    if (options.onlyIfNeeded && document.activeElement === this.textarea) {
      return;
    }
    this.textarea.focus({ preventScroll: true });
  }

  private bindEvents(): void {
    this.textarea.addEventListener('compositionstart', () => {
      this.callbacks.repositionInput?.();
      this.isComposing = true;
      this.textarea.classList.add('is-composing');
    });

    // 组字中途失焦（点了工具栏/切走窗口）时，个别输入法不会补发 compositionend，
    // isComposing 就会一直卡在 true，之后所有按键都被当成组字而忽略——稿纸「打不了字」。
    // 失焦即视为组字结束；若 compositionend 随后补到，它自己的处理逻辑不依赖这个标志，不会重复提交。
    this.textarea.addEventListener('blur', () => {
      this.isComposing = false;
      this.textarea.classList.remove('is-composing');
    });

    this.textarea.addEventListener('compositionend', (e: CompositionEvent) => {
      this.isComposing = false;
      this.textarea.classList.remove('is-composing');
      const committed = e.data || this.textarea.value;
      this.textarea.value = '';
      if (committed) {
        this.commitInputText(committed);
      }
    });

    this.textarea.addEventListener('input', () => {
      if (this.isComposing) {
        return;
      }
      const val = this.textarea.value;
      if (!val) {
        return;
      }
      this.textarea.value = '';
      const cleaned = val.replace(/\r?\n/g, '');
      if (cleaned) {
        this.commitInputText(cleaned);
      }
    });

    this.textarea.addEventListener('paste', (e: ClipboardEvent) => {
      e.preventDefault();
      const pasted = e.clipboardData?.getData('text/plain');
      if (pasted) {
        // 孤立 \r（老式 Mac 换行、个别网页复制出来的文本）也要一并规范化：
        // 编辑协议明确拒收含 \r 的文本（planHostEdit），漏掉它会把一次粘贴变成
        // 「编辑冲突 → 另开一个未保存文档」，稿子还在但流程很难看。
        const normalized = pasted.replace(/\r\n?/g, '\n');
        this.commitInputText(normalized);
      }
    });

    // copy / cut 必须像 Backspace / Delete / Enter / 打字一样检查选区：
    // 光标落在有字的格子上、并没有选中任何东西时，getSelectionInfo 也会返回那一格的字
    // （rawEnd > rawStart），不检查的话无选区按 Cmd+X 会把光标下的字剪走、Cmd+C 会改写剪贴板。
    this.textarea.addEventListener('copy', (e: ClipboardEvent) => {
      this.copySelection((text) => {
        e.preventDefault();
        e.clipboardData?.setData('text/plain', text);
      });
    });

    this.textarea.addEventListener('cut', (e: ClipboardEvent) => {
      this.cutSelection((text) => {
        e.preventDefault();
        e.clipboardData?.setData('text/plain', text);
      });
    });

    this.textarea.addEventListener('keydown', (e: KeyboardEvent) => {
      // 某些输入法在首个组字键按下时就会查询光标矩形，先确保输入框已贴在当前格
      this.callbacks.repositionInput?.();
      if (this.isComposing || e.isComposing) {
        return;
      }

      // Cmd/Ctrl + A: 全选整篇稿件
      if (
        (e.metaKey || e.ctrlKey) &&
        !e.shiftKey &&
        !e.altKey &&
        e.key.toLowerCase() === 'a'
      ) {
        e.preventDefault();
        this.callbacks.onSelectAll();
        return;
      }

      // Cmd/Ctrl + Home / End：跳到文首 / 文末（长文翻页用）
      if ((e.metaKey || e.ctrlKey) && (e.key === 'Home' || e.key === 'End')) {
        e.preventDefault();
        const targetLine =
          e.key === 'Home' ? 0 : Math.max(0, this.callbacks.getLayout().totalLinesUsed - 1);
        this.callbacks.onCursorMoved({ globalLineIndex: targetLine, cellIndex: 0 }, false);
        return;
      }

      if (e.metaKey || e.ctrlKey || e.altKey) {
        return;
      }

      // PageUp / PageDown：整页翻动，光标跟着走一页，视图自动跟随
      if (e.key === 'PageDown' || e.key === 'PageUp') {
        e.preventDefault();
        const layout = this.callbacks.getLayout();
        const coords = this.callbacks.getCursorCoords();
        const step = Math.max(1, this.callbacks.getConfig().linesPerPage - 2);
        const delta = e.key === 'PageDown' ? step : -step;
        const maxLine = Math.max(0, layout.totalLinesUsed - 1);
        const targetLine = Math.min(Math.max(0, coords.globalLineIndex + delta), maxLine);
        this.callbacks.onCursorMoved(
          { globalLineIndex: targetLine, cellIndex: coords.cellIndex },
          e.shiftKey
        );
        return;
      }

      if (
        e.key === 'ArrowUp' ||
        e.key === 'ArrowDown' ||
        e.key === 'ArrowLeft' ||
        e.key === 'ArrowRight'
      ) {
        e.preventDefault();
        const nextCoords = moveCursorByKey(
          this.callbacks.getLayout(),
          this.callbacks.getCursorCoords(),
          e.key,
          this.callbacks.getConfig().writingMode
        );
        this.callbacks.onCursorMoved(nextCoords, e.shiftKey);
        return;
      }

      if (e.key === 'Enter') {
        e.preventDefault();
        const sel = this.callbacks.getSelectionInfo();
        const currentText = this.callbacks.getText();
        if (sel.hasMultiSelection && sel.rawEnd > sel.rawStart) {
          const reduced =
            currentText.slice(0, sel.rawStart) + currentText.slice(sel.rawEnd);
          const { newText, newOffset } = insertNewlineAtOffset(
            reduced,
            sel.rawStart,
            this.callbacks.getConfig().autoIndent,
            e.shiftKey
          );
          this.callbacks.onTextEdited(newText, newOffset);
          return;
        }

        const { newText, newOffset } = insertNewlineAtOffset(
          currentText,
          this.callbacks.getCursorOffset(),
          this.callbacks.getConfig().autoIndent,
          e.shiftKey
        );
        this.callbacks.onTextEdited(newText, newOffset);
        return;
      }

      if (e.key === 'Backspace') {
        e.preventDefault();
        const sel = this.callbacks.getSelectionInfo();
        const currentText = this.callbacks.getText();
        if (sel.hasMultiSelection && sel.rawEnd > sel.rawStart) {
          const newText =
            currentText.slice(0, sel.rawStart) + currentText.slice(sel.rawEnd);
          this.callbacks.onTextEdited(newText, sel.rawStart);
          return;
        }

        const { newText, newOffset } = deleteBackwardAtOffset(
          currentText,
          this.callbacks.getCursorOffset()
        );
        this.callbacks.onTextEdited(newText, newOffset);
        return;
      }

      if (e.key === 'Delete') {
        e.preventDefault();
        const sel = this.callbacks.getSelectionInfo();
        const currentText = this.callbacks.getText();
        if (sel.hasMultiSelection && sel.rawEnd > sel.rawStart) {
          const newText =
            currentText.slice(0, sel.rawStart) + currentText.slice(sel.rawEnd);
          this.callbacks.onTextEdited(newText, sel.rawStart);
          return;
        }

        const { newText, newOffset } = deleteForwardAtOffset(
          currentText,
          this.callbacks.getCursorOffset()
        );
        this.callbacks.onTextEdited(newText, newOffset);
        return;
      }
    });
  }

  /** 当前是否真的选中了多格（不是光标所在的那一格） */
  public hasSelection(): boolean {
    const sel = this.callbacks.getSelectionInfo();
    return sel.hasMultiSelection && sel.rawEnd > sel.rawStart;
  }

  /** 当前选区范围；没有选区时返回光标所在的原始偏移范围 */
  public getSelectionContext(): { rawStart: number; rawEnd: number } {
    const sel = this.callbacks.getSelectionInfo();
    if (sel.hasMultiSelection && sel.rawEnd > sel.rawStart) {
      return { rawStart: sel.rawStart, rawEnd: sel.rawEnd };
    }
    const offset = this.callbacks.getCursorOffset();
    return { rawStart: offset, rawEnd: offset };
  }

  /** 菜单剪切：只在宿主确认写剪贴板成功后删除指定范围；校验范围仍在 */
  public removeRange(rawStart: number, rawEnd: number): boolean {
    const fullText = this.callbacks.getText();
    if (rawStart < 0 || rawEnd <= rawStart || rawEnd > fullText.length) return false;
    const newText = fullText.slice(0, rawStart) + fullText.slice(rawEnd);
    this.callbacks.onTextEdited(newText, rawStart);
    return true;
  }

  /** 菜单「复制」：把选中原文交给 sink；无选区时返回 false */
  public copySelection(sink: (text: string) => void): boolean {
    const sel = this.callbacks.getSelectionInfo();
    if (!sel.hasMultiSelection || sel.rawEnd <= sel.rawStart) {
      return false;
    }
    sink(this.callbacks.getText().slice(sel.rawStart, sel.rawEnd));
    return true;
  }

  /** 菜单「剪切」：先交原文给 sink，再从稿纸删掉选区；无选区时不动 */
  public cutSelection(sink: (text: string) => void): boolean {
    const sel = this.callbacks.getSelectionInfo();
    if (!sel.hasMultiSelection || sel.rawEnd <= sel.rawStart) {
      return false;
    }
    const fullText = this.callbacks.getText();
    sink(fullText.slice(sel.rawStart, sel.rawEnd));
    const newText = fullText.slice(0, sel.rawStart) + fullText.slice(sel.rawEnd);
    this.callbacks.onTextEdited(newText, sel.rawStart);
    return true;
  }

  /** 菜单「粘贴」：与键盘粘贴相同，规范化换行后插到选区 / 光标处 */
  public insertPlainText(text: string): void {
    const normalized = text.replace(/\r\n?/g, '\n');
    if (normalized) {
      this.commitInputText(normalized);
    }
  }

  /** 菜单粘贴按请求时捕获的范围插入（等待剪贴板期间只移动了光标也不应改落点） */
  public insertPlainTextAt(text: string, rawStart: number, rawEnd: number): void {
    const normalized = text.replace(/\r\n?/g, '\n');
    if (!normalized) return;
    const currentText = this.callbacks.getText();
    if (rawStart < 0 || rawEnd < rawStart || rawEnd > currentText.length) {
      this.insertPlainText(text);
      return;
    }
    const reduced = currentText.slice(0, rawStart) + currentText.slice(rawEnd);
    const { newText, newOffset } = insertTextAtOffset(
      reduced,
      rawStart,
      normalized,
      this.callbacks.getConfig().autoIndent
    );
    this.callbacks.onTextEdited(newText, newOffset);
  }

  private commitInputText(inserted: string): void {
    const sel = this.callbacks.getSelectionInfo();
    const currentText = this.callbacks.getText();

    if (sel.hasMultiSelection && sel.rawEnd > sel.rawStart) {
      const reduced =
        currentText.slice(0, sel.rawStart) + currentText.slice(sel.rawEnd);
      const { newText, newOffset } = insertTextAtOffset(
        reduced,
        sel.rawStart,
        inserted,
        this.callbacks.getConfig().autoIndent
      );
      this.callbacks.onTextEdited(newText, newOffset);
      return;
    }

    const { newText, newOffset } = insertTextAtOffset(
      currentText,
      this.callbacks.getCursorOffset(),
      inserted,
      this.callbacks.getConfig().autoIndent
    );
    this.callbacks.onTextEdited(newText, newOffset);
  }
}
