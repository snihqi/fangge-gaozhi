import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as path from 'path';
import { IncrementalLayout } from '../../src/core/incrementalLayout';
import { DocumentLayoutResult } from '../../src/core/layoutEngine';
import { rawOffsetToGridCoords } from '../../src/core/cursorLogic';
import { layoutDocument as refLayout } from '../reference/layoutEngine.v102';
import { rawOffsetToGridCoords as refCoords } from '../reference/cursorLogic.v102';
import { fixtureFileName, LAYOUT_CASES, LAYOUT_FORMATS, serializeLayout } from '../fixtures/layoutBaseline';
import { coordsOnHangingToken } from '../fixtures/hangingOracle';
import { applyEdit, FORMATS, makeRng, randInt, randomEdit, randomText } from '../reference/randomDocs';

const FIXTURE_DIR = path.join(__dirname, '..', 'fixtures');

function ser(layout: DocumentLayoutResult, caseId: string, cpl: number, lpp: number, text: string): string {
  return serializeLayout(layout, { caseId, charsPerLine: cpl, linesPerPage: lpp, textLength: text.length });
}

function firstDiff(a: string, b: string): string {
  const x = a.split('\n');
  const y = b.split('\n');
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    if (x[i] !== y[i]) return `第 ${i + 1} 行\n  期望：${x[i]}\n  实际：${y[i]}`;
  }
  return '（逐行相同）';
}

/** 增量结果必须与 v1.0.2 参照实现逐字节相同 */
function assertSameAsReference(inc: DocumentLayoutResult, text: string, cpl: number, lpp: number, note: string): void {
  const want = ser(refLayout(text, cpl, lpp), 'x', cpl, lpp, text);
  const got = ser(inc, 'x', cpl, lpp, text);
  if (want !== got) assert.fail(`${note}\n文本：${JSON.stringify(text)}\n${firstDiff(want, got)}`);
}

describe('增量排版 ≡ 1.0.2 基线（54 份 fixture）', () => {
  for (const [cpl, lpp] of LAYOUT_FORMATS) {
    it(`${cpl}×${lpp}：从空稿逐个用例切换过去，结果与基线逐字节相同`, () => {
      const inc = new IncrementalLayout();
      inc.update('', cpl, lpp);
      for (const c of LAYOUT_CASES) {
        const expected = fs.readFileSync(path.join(FIXTURE_DIR, fixtureFileName(c.id, cpl, lpp)), 'utf-8');
        const actual = ser(inc.update(c.text, cpl, lpp), c.id, cpl, lpp, c.text);
        if (actual !== expected) assert.fail(`${c.title}：${firstDiff(expected, actual)}`);
      }
    });

    it(`${cpl}×${lpp}：逐字「打」出每个用例（全程增量），终稿与基线相同`, () => {
      for (const c of LAYOUT_CASES) {
        const inc = new IncrementalLayout();
        inc.update('', cpl, lpp);
        let text = '';
        let incrementalSteps = 0;
        // 按 code unit 逐个追加（会经过「代理对只打了一半」「\r 后还没来 \n」这类中间态）
        for (let i = 0; i < c.text.length; i++) {
          text += c.text[i];
          inc.update(text, cpl, lpp);
          if (inc.lastMode === 'incremental') incrementalSteps++;
        }
        const expected = fs.readFileSync(path.join(FIXTURE_DIR, fixtureFileName(c.id, cpl, lpp)), 'utf-8');
        const actual = ser(inc.update(c.text, cpl, lpp), c.id, cpl, lpp, c.text);
        if (actual !== expected) assert.fail(`${c.title}：${firstDiff(expected, actual)}`);
        if (c.text.length > 20) assert.ok(incrementalSteps > c.text.length / 2, `${c.title} 应主要走增量路径`);
      }
    });
  }
});

describe('增量排版 ≡ v1.0.2 参照实现（随机编辑）', () => {
  for (const [cpl, lpp] of FORMATS) {
    it(`${cpl}×${lpp}：随机稿件 × 随机编辑（打字/退格/回车/粘贴/删选区/替换/整篇替换），每步逐字节对照`, () => {
      const rng = makeRng(cpl * 1000 + lpp);
      const modes = { incremental: 0, full: 0, cached: 0 };
      for (let doc = 0; doc < 25; doc++) {
        let text = randomText(rng, 150);
        const inc = new IncrementalLayout();
        assertSameAsReference(inc.update(text, cpl, lpp), text, cpl, lpp, '初次排版');
        for (let step = 0; step < 50; step++) {
          const e = randomEdit(rng, text);
          text = applyEdit(text, e);
          const out = inc.update(text, cpl, lpp);
          modes[inc.lastMode]++;
          assertSameAsReference(out, text, cpl, lpp, `第 ${doc} 篇第 ${step} 步（${e.kind} @${e.start}-${e.end} 插入 ${JSON.stringify(e.insert)}）`);
        }
      }
      // 防止「其实全走了全量」导致测试形同虚设
      assert.ok(modes.incremental > modes.full * 3, `增量 ${modes.incremental} / 全量 ${modes.full}`);
    });
  }

  it('光标换算在增量布局上与参照一致（每个偏移）', () => {
    const rng = makeRng(777);
    for (const [cpl, lpp] of FORMATS) {
      let text = randomText(rng, 100);
      const inc = new IncrementalLayout();
      inc.update(text, cpl, lpp);
      for (let step = 0; step < 40; step++) {
        text = applyEdit(text, randomEdit(rng, text));
        const layout = inc.update(text, cpl, lpp);
        const ref = refLayout(text, cpl, lpp);
        for (let off = -1; off <= text.length + 1; off++) {
          const expect = coordsOnHangingToken(layout, off) ?? refCoords(ref, off);
          assert.deepEqual(rawOffsetToGridCoords(layout, off), expect, `${cpl}×${lpp} off=${off}`);
        }
      }
    }
  });

  it('长稿（约 6 万字、上百页）在开头/中间/末尾编辑', () => {
    const rng = makeRng(4242);
    let text = '';
    while (text.length < 60000) text += '　　' + '他'.repeat(randInt(rng, 10, 90)) + (rng() < 0.3 ? '。”' : '。') + '\n';
    const inc = new IncrementalLayout();
    inc.update(text, 20, 20);
    for (const at of [0, 1, 5, text.length >> 1, text.length - 3, text.length]) {
      for (const insert of ['字', '\n　　', '', '。']) {
        const end = insert ? at : Math.min(text.length, at + 7);
        const before = text;
        text = text.slice(0, at) + insert + text.slice(end);
        const out = inc.update(text, 20, 20);
        if (text !== before) assert.equal(inc.lastMode, 'incremental', `@${at} ${JSON.stringify(insert)}`);
        assertSameAsReference(out, text, 20, 20, `@${at} ${JSON.stringify(insert)}`);
      }
    }
  });
});

describe('增量排版：版式与缓存', () => {
  it('版式变了走全量，结果正确；文本与版式都没变时直接返回同一对象', () => {
    const text = LAYOUT_CASES.find((c) => c.id === 'punct-heavy')!.text;
    const inc = new IncrementalLayout();
    const a = inc.update(text, 20, 20);
    assert.equal(inc.update(text, 20, 20), a);
    assert.equal(inc.lastMode, 'cached');
    for (const [cpl, lpp] of [[5, 4], [7, 10], [0, 0], [Number.NaN, Number.NaN], [7.5, 10.9], [999, 999]]) {
      assertSameAsReference(inc.update(text, cpl, lpp), text, cpl, lpp, `${cpl}×${lpp}`);
      assert.equal(inc.lastMode, 'full');
      // 同一（含非法）版式下继续编辑仍走增量
      const edited = text.slice(0, 30) + '字' + text.slice(30);
      assertSameAsReference(inc.update(edited, cpl, lpp), edited, cpl, lpp, `${cpl}×${lpp} 编辑后`);
      assert.equal(inc.lastMode, 'incremental');
      inc.update(text, cpl, lpp);
    }
  });
});
