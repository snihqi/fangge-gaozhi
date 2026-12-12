import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as path from 'path';
import { layoutDocument } from '../../src/core/layoutEngine';
import {
  fixtureFileName,
  LAYOUT_CASES,
  LAYOUT_FORMATS,
  renderCase,
} from '../fixtures/layoutBaseline';

const FIXTURE_DIR = path.join(__dirname, '..', 'fixtures');

/** 找出第一处不同的行，给出可读的失配说明（不把几百 KB 的整串 diff 打出来） */
function firstDifference(expected: string, actual: string): string {
  const e = expected.split('\n');
  const a = actual.split('\n');
  for (let i = 0; i < Math.max(e.length, a.length); i++) {
    if (e[i] !== a[i]) {
      return `第 ${i + 1} 行不同\n  基线：${e[i] ?? '（无此行）'}\n  实际：${a[i] ?? '（无此行）'}`;
    }
  }
  return '内容相同但字节不同（换行或编码差异）';
}

describe('排版基线：结果必须与 1.0.2 录下的文件逐字节相同', () => {
  for (const c of LAYOUT_CASES) {
    for (const [cpl, lpp] of LAYOUT_FORMATS) {
      const name = fixtureFileName(c.id, cpl, lpp);
      it(`${c.title}（${cpl}×${lpp}）`, () => {
        const file = path.join(FIXTURE_DIR, name);
        assert.ok(fs.existsSync(file), `缺少基线文件 ${name}（先运行 recordLayoutBaseline.ts）`);
        const expected = fs.readFileSync(file, 'utf-8');
        const actual = renderCase(c, cpl, lpp);
        if (actual !== expected) {
          assert.fail(`${name} 与基线不一致：${firstDifference(expected, actual)}`);
        }
      });
    }
  }

  it('基线文件不多不少（防止用例被悄悄删掉）', () => {
    const want = LAYOUT_CASES.flatMap((c) =>
      LAYOUT_FORMATS.map(([cpl, lpp]) => fixtureFileName(c.id, cpl, lpp))
    ).sort();
    const got = fs
      .readdirSync(FIXTURE_DIR)
      .filter((f) => /^layout-.*\.json$/.test(f))
      .sort();
    assert.deepEqual(got, want);
  });
});

describe('排版基线：用例本身确实覆盖了声称的结构', () => {
  const byId = (id: string) => LAYOUT_CASES.find((c) => c.id === id)!.text;

  it('末页刚好填满：三种版式下已用行数都是每页行数的整数倍', () => {
    for (const [cpl, lpp] of LAYOUT_FORMATS) {
      const l = layoutDocument(byId('last-page-full'), cpl, lpp);
      assert.equal(l.totalLinesUsed % lpp, 0, `${cpl}×${lpp}`);
      assert.equal(l.totalPages, l.totalLinesUsed / lpp, `${cpl}×${lpp}`);
    }
  });

  it('段落超页：同一段落占满整页以上（三种版式）', () => {
    for (const [cpl, lpp] of LAYOUT_FORMATS) {
      const l = layoutDocument(byId('para-over-page'), cpl, lpp);
      const counts = new Map<number, number>();
      for (const p of l.pages) for (const line of p.lines) {
        if (line.paragraphIndex >= 0) counts.set(line.paragraphIndex, (counts.get(line.paragraphIndex) ?? 0) + 1);
      }
      assert.ok(Math.max(...counts.values()) > lpp, `${cpl}×${lpp}`);
    }
  });

  it('段落跨页：至少一个段落的行落在两页上（三种版式）', () => {
    for (const [cpl, lpp] of LAYOUT_FORMATS) {
      const l = layoutDocument(byId('para-cross-page'), cpl, lpp);
      const pagesOf = new Map<number, Set<number>>();
      for (const p of l.pages) for (const line of p.lines) {
        if (line.paragraphIndex < 0) continue;
        if (!pagesOf.has(line.paragraphIndex)) pagesOf.set(line.paragraphIndex, new Set());
        pagesOf.get(line.paragraphIndex)!.add(line.pageIndex);
      }
      assert.ok([...pagesOf.values()].some((s) => s.size >= 2), `${cpl}×${lpp}`);
    }
  });

  it('行末禁则：用例里同时出现了悬挂标点与「行末留白回退」', () => {
    for (const [cpl, lpp] of LAYOUT_FORMATS) {
      const l = layoutDocument(byId('kinsoku-line-end'), cpl, lpp);
      const lines = l.pages.flatMap((p) => p.lines).filter((x) => x.paragraphIndex >= 0);
      assert.ok(lines.some((x) => x.cells.some((c) => c.hangingTokens.length > 0)), `${cpl}×${lpp} 悬挂`);
      assert.ok(
        lines.some((x) => !x.isParagraphEnd && x.cells[cpl - 1].token === null),
        `${cpl}×${lpp} 回退留白`
      );
    }
  });

  it('用例文本是确定的（两次生成完全相同）', () => {
    for (const c of LAYOUT_CASES) {
      for (const [cpl, lpp] of LAYOUT_FORMATS) {
        assert.equal(renderCase(c, cpl, lpp), renderCase(c, cpl, lpp));
      }
    }
  });
});
