/**
 * webview ↔ 宿主的编辑同步协议（纯逻辑，便于测试）。
 *
 * 原来每次按键：webview 把全文发给宿主（140 万字 ≈ 2.8MB），宿主再把全文回传，
 * 两个方向都要序列化/拷贝整篇。现在：
 *
 *   webview → 宿主  EDIT_TEXT  { version, start, end, text }
 *       相对「宿主在 version 时的文本」的最小替换，偏移按 LF 计（webview 一律用 LF）。
 *   宿主 → webview  EDIT_RESULT { accepted: true, version }
 *       宿主确认：版本号恰好 +1，且 VS Code 报告的改动与我们发出的逐字相同。
 *       任一不满足（版本冲突、期间被别的扩展改过、VS Code 规范化了换行符……）
 *       → { accepted: false, version, text: 全文 }，webview 走与原来相同的冲突处理。
 *
 * 外部改动（整理、撤销、别处编辑）仍走 DOCUMENT_CHANGED 全文，不在按键路径上。
 */

import { computeMinimalEdit } from './textDiff';

/** 相对宿主文本的一次替换（LF 坐标，半开区间 [start, end)） */
export interface EditPayload {
  /** 请求编号：宿主在 EDIT_RESULT 里原样带回，webview 只认与在途请求编号相同的回复 */
  id: number;
  version: number;
  start: number;
  end: number;
  text: string;
}

// ───────────────────────── webview 侧 ─────────────────────────

export type EditResultOutcome =
  /** 不是在途请求的回复（过期回复，或没有在途请求）：忽略 */
  | { kind: 'ignored' }
  /**
   * 宿主拒绝：采用宿主全文。preserve = 本地文本与宿主不同、需要把本地内容交给冲突保全；
   * 两边恰好相同时不必再弹出冲突文档。
   */
  | { kind: 'conflict'; hostText: string; preserve: boolean }
  /** 宿主已接受；若期间本地又改了字，next 是紧接着要发的编辑 */
  | { kind: 'accepted'; next: EditPayload | null };

export type DocumentChangedOutcome =
  | { kind: 'same' }
  /** 外部改了字：采用宿主全文；conflict = 本地有在途编辑被覆盖，需要保全 */
  | { kind: 'adopt'; conflict: boolean };

/**
 * 跟踪「宿主在 version 时的文本」与在途请求，保证同一时刻最多一个编辑在路上
 * （与原来 pendingEdit 的节奏相同：在途期间本地继续改，结果回来后把累计改动一次发出）。
 *
 * 1.0.2 的协议里 EDIT_RESULT 不带请求编号：编辑在途时来了外部改动（例如打字中途按撤销），
 * webview 采用全文、清掉在途标记，接着又发出新请求——旧请求迟到的回复会被当成新请求的结果，
 * 两边就此错位（要到下一次按键触发冲突才纠正）。这里用请求编号把回复与请求一一对应。
 */
export class EditSyncClient {
  /** 宿主在 version 时的文本（LF） */
  private hostText = '';
  private version = 0;
  /** 在途编辑应用后宿主应有的文本；null = 没有在途请求 */
  private pending: string | null = null;
  private pendingId = 0;
  private nextId = 1;

  public get currentVersion(): number {
    return this.version;
  }

  public get hasPending(): boolean {
    return this.pending !== null;
  }

  /** INIT_DOCUMENT */
  public init(text: string, version: number): void {
    this.hostText = text;
    this.version = version;
    this.pending = null;
  }

  /** 本地改了字之后调用；没有在途请求且确有差异时，返回要发给宿主的编辑 */
  public localEdited(localText: string): EditPayload | null {
    if (this.pending !== null) return null;
    const edit = computeMinimalEdit(this.hostText, localText);
    if (!edit) return null;
    this.pending = localText;
    this.pendingId = this.nextId++;
    return { id: this.pendingId, version: this.version, start: edit.start, end: edit.end, text: edit.text };
  }

  /** EDIT_RESULT */
  public editResult(
    msg: { id: number; accepted: boolean; version: number; text?: string },
    localText: string
  ): EditResultOutcome {
    if (this.pending === null || msg.id !== this.pendingId) return { kind: 'ignored' };
    const sent = this.pending;
    this.pending = null;
    // 与原协议相同的判定：被拒绝，或宿主附带的全文与预期不同 → 冲突
    if (!msg.accepted || (typeof msg.text === 'string' && msg.text !== sent)) {
      // 被拒绝时宿主一定附带全文；万一没带（协议错误），按冲突处理并沿用已知文本
      const hostText = typeof msg.text === 'string' ? msg.text : this.hostText;
      this.hostText = hostText;
      this.version = msg.version;
      return { kind: 'conflict', hostText, preserve: hostText !== localText };
    }
    this.hostText = sent;
    this.version = msg.version;
    return { kind: 'accepted', next: localText !== sent ? this.localEdited(localText) : null };
  }

  /** DOCUMENT_CHANGED（外部改动，携带全文） */
  public documentChanged(msg: { text: string; version: number }, localText: string): DocumentChangedOutcome {
    this.hostText = msg.text;
    this.version = msg.version;
    if (msg.text === localText) return { kind: 'same' };
    const conflict = this.pending !== null;
    this.pending = null;
    return { kind: 'adopt', conflict };
  }
}

// ───────────────────────── 宿主侧 ─────────────────────────

/** 宿主文档的最小抽象（vscode.TextDocument 的一个子集，测试里用字符串模拟） */
export interface HostDocLike {
  readonly version: number;
  /** 换行符长度：LF = 1，CRLF = 2 */
  readonly eolLength: 1 | 2;
  readonly lineCount: number;
  /** 第 line 行行首在文档里的偏移 */
  lineStartOffset(line: number): number;
  /** 文档总长度（文档坐标） */
  readonly length: number;
}

/** LF 坐标 → 文档坐标（CRLF 文档里每跨过一行要多算 1） */
export function lfToDocOffset(doc: HostDocLike, lfOffset: number): number {
  if (doc.eolLength === 1) return lfOffset;
  // 二分：最后一个 LF 行首 <= lfOffset 的行。LF 行首 = 文档行首 − 行号
  let lo = 0;
  let hi = doc.lineCount - 1;
  let line = 0;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    if (doc.lineStartOffset(mid) - mid <= lfOffset) {
      line = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return lfOffset + line;
}

export function lfLength(doc: HostDocLike): number {
  return doc.length - (doc.lineCount - 1) * (doc.eolLength - 1);
}

/** 宿主要执行的替换（文档坐标），以及事后用来核对 VS Code 改动事件的期望值 */
export interface HostEditPlan {
  rangeOffset: number;
  rangeLength: number;
  text: string;
  /** 应用后文档应有的版本号 */
  expectedVersion: number;
}

/**
 * 校验并换算 webview 发来的编辑；版本不符、越界或含 \r 时返回 null（宿主回复 accepted:false + 全文）。
 *
 * 含 \r 一律拒绝：webview 约定只用 LF，\r 只可能来自粘贴的旧式换行。若照单全收，
 * CRLF 文档里 webview 文本的 \r\n 会被宿主的 LF 视角读成 \n，两边从此不一致而无人察觉
 * （原协议靠回传全文比对发现它，再走冲突保全）。拒绝后同样走冲突保全，结果与原协议相同。
 */
export function planHostEdit(doc: HostDocLike, msg: EditPayload): HostEditPlan | null {
  if (msg.version !== doc.version) return null;
  const max = lfLength(doc);
  if (
    !Number.isInteger(msg.start) ||
    !Number.isInteger(msg.end) ||
    msg.start < 0 ||
    msg.start > msg.end ||
    msg.end > max ||
    typeof msg.text !== 'string' ||
    msg.text.includes('\r')
  ) {
    return null;
  }
  const start = lfToDocOffset(doc, msg.start);
  const end = lfToDocOffset(doc, msg.end);
  return {
    rangeOffset: start,
    rangeLength: end - start,
    text: doc.eolLength === 2 ? msg.text.replace(/\r?\n/g, '\r\n') : msg.text,
    expectedVersion: msg.version + 1,
  };
}

/**
 * applyEdit 完成后，这次编辑是否可以回复 accepted:true。
 * 只看版本号是否恰好 +1（= 期间只发生了我们这一次改动）；不依赖改动事件何时到达。
 * （原协议回传 document.getText() 时同样依赖「applyEdit 完成时文档已更新」，时序假设与原来相同。）
 */
export function editAccepted(plan: HostEditPlan, applied: boolean, versionAfter: number): boolean {
  return applied && versionAfter === plan.expectedVersion;
}

/**
 * VS Code 的改动事件是否正是我们这次的编辑（用于不再把它当作外部改动广播全文）。
 *
 * 版本号是首要依据：只有「恰好 +1」才说明期间只发生了我们这一次改动，别的扩展插进来就会更大。
 * 只要版本号对上，内容核对只是纵深防御——换行符被规范化（\r\n → \n）这类「VS Code 改写了我们的文字」
 * 会改变长度差，仍能被发现并走回全文广播，避免两边偏移悄悄错开。
 */
export function isOwnChange(
  plan: HostEditPlan,
  version: number,
  changes: ReadonlyArray<{ rangeOffset: number; rangeLength: number; text: string }>
): boolean {
  if (version !== plan.expectedVersion || changes.length === 0) return false;
  if (changes.length === 1) {
    const c = changes[0];
    return c.rangeOffset === plan.rangeOffset && c.rangeLength === plan.rangeLength && c.text === plan.text;
  }
  // VS Code 把一次替换拆成多条改动（不同版本/平台可能如此）：没法逐条对照，
  // 退一步核对「净增删多少字」是否与规划一致。拆成几条不影响这个总量。
  let inserted = 0;
  let removed = 0;
  for (const c of changes) {
    inserted += c.text.length;
    removed += c.rangeLength;
  }
  return inserted - removed === plan.text.length - plan.rangeLength;
}
