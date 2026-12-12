import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  editAccepted,
  EditPayload,
  EditSyncClient,
  HostDocLike,
  isOwnChange,
  lfLength,
  lfToDocOffset,
  planHostEdit,
} from '../../src/core/editSync';
import { applyEdit, makeRng, randInt, randomEdit, randomText, Rng } from '../reference/randomDocs';

/** 仿 VS Code 文档：插入文本里的任何换行（\r\n / \r / \n）都会被规范成文档的换行符 */
class FakeDoc implements HostDocLike {
  public version = 1;
  constructor(public text: string, public readonly eolLength: 1 | 2) {
    this.text = this.normalize(text);
  }
  get eol(): string {
    return this.eolLength === 2 ? '\r\n' : '\n';
  }
  normalize(s: string): string {
    return s.replace(/\r\n|\r|\n/g, this.eol);
  }
  get length(): number {
    return this.text.length;
  }
  get lineCount(): number {
    return this.text.split(this.eol).length;
  }
  lineStartOffset(line: number): number {
    let at = 0;
    for (let i = 0; i < line; i++) at = this.text.indexOf(this.eol, at) + this.eol.length;
    return at;
  }
  /** 宿主发给 webview 的文本（toWebviewText） */
  toLF(): string {
    return this.eolLength === 2 ? this.text.replace(/\r\n/g, '\n') : this.text;
  }
  /** 应用一次替换，返回 VS Code 风格的改动事件 */
  replace(offset: number, length: number, insert: string) {
    const text = this.normalize(insert);
    this.text = this.text.slice(0, offset) + text + this.text.slice(offset + length);
    this.version++;
    return [{ rangeOffset: offset, rangeLength: length, text }];
  }
}

type HostMsg =
  | { type: 'EDIT_RESULT'; id: number; accepted: boolean; version: number; text?: string }
  | { type: 'DOCUMENT_CHANGED'; text: string; version: number };

/**
 * 宿主处理逻辑——与 gaozhiEditorProvider 的 EDIT_TEXT / onDidChangeTextDocument 一一对应。
 * race：模拟 applyEdit 是异步的——在「规划好编辑」与「VS Code 真正应用」之间，别的扩展先改了一刀。
 * 该改动的事件同样会进 onDidChangeTextDocument：不是我们的 → 广播 DOCUMENT_CHANGED。
 */
function hostHandleEdit(doc: FakeDoc, msg: EditPayload, toWebview: HostMsg[], race?: { at: number; insert: string }): void {
  const plan = planHostEdit(doc, msg);
  if (!plan) {
    toWebview.push({ type: 'EDIT_RESULT', id: msg.id, accepted: false, version: doc.version, text: doc.toLF() });
    return;
  }
  const onChange = (changes: ReturnType<FakeDoc['replace']>) => {
    // 我们自己的改动不广播；其余（包括竞态里插进来的别处改动）照常广播全文
    if (!isOwnChange(plan, doc.version, changes)) {
      toWebview.push({ type: 'DOCUMENT_CHANGED', text: doc.toLF(), version: doc.version });
    }
  };
  if (race) onChange(doc.replace(Math.min(race.at, doc.length), 0, race.insert));
  // WorkspaceEdit 不带版本检查：照原定偏移应用到「当前」文档上
  onChange(doc.replace(Math.min(plan.rangeOffset, doc.length), plan.rangeLength, plan.text));
  toWebview.push(
    editAccepted(plan, true, doc.version)
      ? { type: 'EDIT_RESULT', id: msg.id, accepted: true, version: doc.version }
      : { type: 'EDIT_RESULT', id: msg.id, accepted: false, version: doc.version, text: doc.toLF() }
  );
}

interface SimResult {
  conflicts: number;
  maxPayload: number;
  edits: number;
  finalLocal: string;
  finalHost: string;
}

/**
 * 端到端模拟：webview 本地连续改字、两个方向的消息任意延迟（各自按序）、宿主偶尔被外部改动。
 * webview 侧的处理与 index.ts 的 EDIT_RESULT / DOCUMENT_CHANGED 分支一一对应。
 */
function simulate(
  rng: Rng,
  opts: { eolLength: 1 | 2; externalRate: number; allowLoneCR: boolean; steps: number; raceRate?: number }
): SimResult {
  const doc = new FakeDoc(randomText(rng, 60), opts.eolLength);
  const client = new EditSyncClient();
  let local = doc.toLF();
  client.init(local, doc.version);
  const toHost: EditPayload[] = [];
  const toWebview: HostMsg[] = [];
  let conflicts = 0;
  let maxPayload = 0;
  let edits = 0;

  const send = (p: EditPayload | null) => {
    if (!p) return;
    toHost.push(p);
    edits++;
    maxPayload = Math.max(maxPayload, p.text.length);
  };
  const deliverToWebview = () => {
    const m = toWebview.shift()!;
    if (m.type === 'EDIT_RESULT') {
      const out = client.editResult(m, local);
      if (out.kind === 'conflict') {
        // 只有本地确有不同内容时才算一次「冲突保全」
        assert.equal(out.preserve, out.hostText !== local);
        if (out.preserve) conflicts++;
        local = out.hostText;
      } else if (out.kind === 'accepted') {
        send(out.next);
      }
    } else {
      const out = client.documentChanged(m, local);
      if (out.kind === 'adopt') {
        if (out.conflict) conflicts++;
        local = m.text;
      }
    }
  };

  for (let step = 0; step < opts.steps; step++) {
    const r = rng();
    if (r < 0.45) {
      const e = randomEdit(rng, local);
      if (!opts.allowLoneCR) e.insert = e.insert.replace(/\r\n?/g, '\n');
      local = applyEdit(local, e);
      send(client.localEdited(local));
    } else if (r < 0.7 && toHost.length) {
      const race = rng() < (opts.raceRate ?? 0) ? { at: randInt(rng, 0, doc.length), insert: '扰' } : undefined;
      hostHandleEdit(doc, toHost.shift()!, toWebview, race);
    } else if (r < 0.95 && toWebview.length) {
      deliverToWebview();
    } else if (rng() < opts.externalRate) {
      // 外部改动（整理 / 撤销 / 别的扩展）：宿主直接改文档并广播全文
      const t = doc.toLF();
      const e = randomEdit(rng, t);
      const lfStart = lfToDocOffset(doc, e.start);
      const lfEnd = lfToDocOffset(doc, e.end);
      doc.replace(lfStart, lfEnd - lfStart, e.insert);
      toWebview.push({ type: 'DOCUMENT_CHANGED', text: doc.toLF(), version: doc.version });
    }
  }
  // 排空两个方向的消息
  while (toHost.length || toWebview.length) {
    if (toHost.length) hostHandleEdit(doc, toHost.shift()!, toWebview);
    if (toWebview.length) deliverToWebview();
  }
  return { conflicts, maxPayload, edits, finalLocal: local, finalHost: doc.toLF() };
}

describe('编辑同步：LF ↔ 文档坐标换算', () => {
  it('CRLF / LF 文档里每个 LF 偏移都换算正确（对照逐字暴力换算）', () => {
    const rng = makeRng(31);
    for (let n = 0; n < 120; n++) {
      const lf = randomText(rng, 50).replace(/\r\n?/g, '\n');
      for (const eol of [1, 2] as const) {
        const doc = new FakeDoc(lf, eol);
        assert.equal(lfLength(doc), lf.length);
        let docOff = 0;
        for (let i = 0; i <= lf.length; i++) {
          assert.equal(lfToDocOffset(doc, i), docOff, `eol=${eol} i=${i}`);
          if (i < lf.length) docOff += lf[i] === '\n' && eol === 2 ? 2 : 1;
        }
      }
    }
  });

  it('planHostEdit：版本不符、越界、非整数一律拒绝', () => {
    const doc = new FakeDoc('一二\n三四', 2);
    const ok = { id: 1, version: doc.version, start: 0, end: 0, text: 'x' };
    assert.ok(planHostEdit(doc, ok));
    assert.equal(planHostEdit(doc, { ...ok, version: doc.version - 1 }), null);
    assert.equal(planHostEdit(doc, { ...ok, start: -1 }), null);
    assert.equal(planHostEdit(doc, { ...ok, start: 3, end: 2 }), null);
    assert.equal(planHostEdit(doc, { ...ok, end: 6 }), null, 'LF 长度只有 5');
    assert.ok(planHostEdit(doc, { ...ok, start: 5, end: 5 }));
    assert.equal(planHostEdit(doc, { ...ok, start: 1.5, end: 2 }), null);
    assert.equal(planHostEdit(doc, { ...ok, text: '旧式\r换行' }), null, '含 \\r 一律拒绝');
  });

  it('CRLF 文档：编辑里的换行转成 \\r\\n，范围按文档坐标', () => {
    const doc = new FakeDoc('甲\n乙\n丙', 2); // 文档里是 甲\r\n乙\r\n丙
    const plan = planHostEdit(doc, { id: 1, version: doc.version, start: 2, end: 3, text: '一\n二' })!;
    assert.deepEqual([plan.rangeOffset, plan.rangeLength, plan.text], [3, 1, '一\r\n二']);
  });
});

describe('编辑同步：识别「这是不是自己刚发的改动」', () => {
  const plan = { rangeOffset: 10, rangeLength: 3, text: '一二三', expectedVersion: 8 };

  it('单条改动位置、长度、文字逐项一致 → 是自己的', () => {
    assert.equal(isOwnChange(plan, 8, [{ rangeOffset: 10, rangeLength: 3, text: '一二三' }]), true);
  });

  it('单条改动但位置 / 长度 / 文字任一不同 → 不是', () => {
    assert.equal(isOwnChange(plan, 8, [{ rangeOffset: 11, rangeLength: 3, text: '一二三' }]), false);
    assert.equal(isOwnChange(plan, 8, [{ rangeOffset: 10, rangeLength: 4, text: '一二三' }]), false);
    assert.equal(isOwnChange(plan, 8, [{ rangeOffset: 10, rangeLength: 3, text: '一二四' }]), false);
  });

  it('版本号不是「恰好 +1」→ 不是（期间有别的扩展改过）', () => {
    assert.equal(isOwnChange(plan, 7, [{ rangeOffset: 10, rangeLength: 3, text: '一二三' }]), false);
    assert.equal(isOwnChange(plan, 9, [{ rangeOffset: 10, rangeLength: 3, text: '一二三' }]), false);
  });

  it('没有改动（例如被当成空操作）→ 不是', () => {
    assert.equal(isOwnChange(plan, 8, []), false);
  });

  it('VS Code 把一次替换拆成多条改动 → 仍认得出（净增删相同）', () => {
    // 删 3 个字、插 6 个字的替换，被拆成「删 + 三次插入」
    const split = (cuts: readonly number[]) => {
      const changes = [{ rangeOffset: 10, rangeLength: 3, text: '一二三'.slice(0, cuts[0]) }];
      for (let i = 1; i < cuts.length; i++) {
        changes.push({ rangeOffset: 10 + cuts[i - 1], rangeLength: 0, text: '一二三'.slice(cuts[i - 1], cuts[i]) });
      }
      changes.push({ rangeOffset: 10 + cuts[cuts.length - 1], rangeLength: 0, text: '一二三'.slice(cuts[cuts.length - 1]) });
      return changes;
    };
    for (const cuts of [[1, 2], [1], [2], [0, 1, 2], [0]]) {
      assert.equal(isOwnChange(plan, 8, split(cuts)), true, `cuts=${JSON.stringify(cuts)}`);
    }
  });

  it('拆成多条但净增删对不上（如换行被规范化、文字被改写）→ 不是，退回全文广播', () => {
    // 期望净 +3；拆开后只净 +2（少了一个字）
    assert.equal(
      isOwnChange(plan, 8, [
        { rangeOffset: 10, rangeLength: 3, text: '一二' },
        { rangeOffset: 12, rangeLength: 0, text: '' },
      ]),
      false
    );
    // 期望净 +3；实际净 +1（\r\n 被换成 \n）
    assert.equal(
      isOwnChange({ rangeOffset: 10, rangeLength: 0, text: '甲\r\n乙', expectedVersion: 8 }, 8, [
        { rangeOffset: 10, rangeLength: 0, text: '甲\n' },
        { rangeOffset: 12, rangeLength: 0, text: '乙' },
      ]),
      false
    );
  });
});

describe('编辑同步：端到端模拟（仿 VS Code 宿主 + 消息任意延迟）', () => {
  for (const eol of [1, 2] as const) {
    it(`${eol === 2 ? 'CRLF' : 'LF'} 文档：只有本地编辑时，从不冲突、最终两边一致、消息只带改动`, () => {
      const rng = makeRng(eol * 101);
      let totalEdits = 0;
      for (let run = 0; run < 150; run++) {
        const r = simulate(rng, { eolLength: eol, externalRate: 0, allowLoneCR: false, steps: 120 });
        assert.equal(r.conflicts, 0, `run ${run}`);
        assert.equal(r.finalHost, r.finalLocal, `run ${run}`);
        totalEdits += r.edits;
      }
      assert.ok(totalEdits > 2000, `覆盖的编辑数 ${totalEdits}`);
    });

    it(`${eol === 2 ? 'CRLF' : 'LF'} 文档：夹杂外部改动时，最终两边一致（冲突走保全，不丢、不错位）`, () => {
      const rng = makeRng(eol * 977);
      let conflicts = 0;
      for (let run = 0; run < 150; run++) {
        const r = simulate(rng, { eolLength: eol, externalRate: 0.5, allowLoneCR: false, steps: 120 });
        assert.equal(r.finalHost, r.finalLocal, `run ${run}`);
        conflicts += r.conflicts;
      }
      assert.ok(conflicts > 0, '应当真的触发过冲突路径');
    });
  }

  for (const eol of [1, 2] as const) {
    it(`${eol === 2 ? 'CRLF' : 'LF'} 文档：applyEdit 异步窗口里被别的扩展抢先改动（竞态），识别为冲突，最终一致`, () => {
      const rng = makeRng(eol * 4099);
      let conflicts = 0;
      for (let run = 0; run < 150; run++) {
        const r = simulate(rng, { eolLength: eol, externalRate: 0, allowLoneCR: false, steps: 120, raceRate: 0.3 });
        assert.equal(r.finalHost, r.finalLocal, `run ${run}`);
        conflicts += r.conflicts;
      }
      assert.ok(conflicts > 0, '应当真的触发过竞态');
    });
  }

  it('孤立 \\r 被 VS Code 规范成换行：识别为「不是我们的改动」，走冲突保全，最终一致（与原协议行为相同）', () => {
    const rng = makeRng(5150);
    let conflicts = 0;
    for (let run = 0; run < 150; run++) {
      const r = simulate(rng, { eolLength: (run % 2 ? 2 : 1) as 1 | 2, externalRate: 0, allowLoneCR: true, steps: 80 });
      assert.equal(r.finalHost, r.finalLocal, `run ${run}`);
      conflicts += r.conflicts;
    }
    assert.ok(conflicts > 0);
  });

  it('按键消息只携带改动片段（不再是全文）', () => {
    const client = new EditSyncClient();
    const base = '他'.repeat(200000);
    client.init(base, 7);
    const msg = client.localEdited(base.slice(0, 100000) + '字' + base.slice(100000))!;
    assert.deepEqual(msg, { id: 1, version: 7, start: 100000, end: 100000, text: '字' });
    // 在途期间继续打字：不发；结果回来后一次发出累计改动
    const later = base.slice(0, 100000) + '字字字' + base.slice(100000);
    assert.equal(client.localEdited(later), null);
    const out = client.editResult({ id: 1, accepted: true, version: 8 }, later);
    assert.equal(out.kind, 'accepted');
    assert.deepEqual(out.kind === 'accepted' && out.next, { id: 2, version: 8, start: 100001, end: 100001, text: '字字' });
    void randInt;
  });

  it('回归：编辑在途时来了外部改动（如打字中途撤销），旧请求迟到的回复不会被当成新请求的结果', () => {
    const doc = new FakeDoc('一二三', 1);
    const client = new EditSyncClient();
    client.init(doc.toLF(), doc.version);
    const toWebview: HostMsg[] = [];
    // 1) 本地打字，请求 #1 发出（基于 v1）
    let local = '一二三四';
    const e1 = client.localEdited(local)!;
    // 2) 宿主先被外部改动（撤销之类）→ v2，广播全文；再处理 #1：版本不符，拒绝并附全文
    doc.replace(0, 1, '');
    toWebview.push({ type: 'DOCUMENT_CHANGED', text: doc.toLF(), version: doc.version });
    hostHandleEdit(doc, e1, toWebview);
    // 3) webview 先收到外部改动：采用全文（本地在途内容交给冲突保全）
    const dc = toWebview.shift() as Extract<HostMsg, { type: 'DOCUMENT_CHANGED' }>;
    assert.deepEqual(client.documentChanged(dc, local), { kind: 'adopt', conflict: true });
    local = dc.text;
    // 4) 用户接着打字，请求 #2 发出（基于 v2）
    local = local + '五';
    const e2 = client.localEdited(local)!;
    assert.equal(e2.id, 2);
    // 5) 请求 #1 的迟到回复到了：必须忽略（1.0.2 会把它当成 #2 的结果，两边从此错位）
    const stale = toWebview.shift() as Extract<HostMsg, { type: 'EDIT_RESULT' }>;
    assert.equal(stale.id, 1);
    assert.deepEqual(client.editResult(stale, local), { kind: 'ignored' });
    // 6) 宿主处理 #2 并接受；两边一致
    hostHandleEdit(doc, e2, toWebview);
    const r2 = toWebview.shift() as Extract<HostMsg, { type: 'EDIT_RESULT' }>;
    assert.equal(client.editResult(r2, local).kind, 'accepted');
    assert.equal(doc.toLF(), local);
  });
});
