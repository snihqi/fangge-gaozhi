/**
 * 随机稿件 / 随机编辑生成器（测试专用，固定种子，可复现）。
 * 字符表刻意偏向增量排版与光标换算的危险区：换行（LF / CRLF / 孤立 CR）、BOM、代理对、
 * 行首禁则标点、开引号、对话引号、全角空格。
 */

export type Rng = () => number;

/** 线性同余，返回 [0,1) */
export function makeRng(seed: number): Rng {
  let s = seed >>> 0 || 1;
  return () => {
    s = (Math.imul(s, 1103515245) + 12345) >>> 0;
    return (s >>> 1) / 0x80000000;
  };
}

export function randInt(rng: Rng, lo: number, hi: number): number {
  return lo + Math.floor(rng() * (hi - lo + 1));
}

const PIECES: Array<[string, number]> = [
  ['他', 30], ['的', 20], ['雨', 10], ['A', 3], ['1', 2], [' ', 2], ['　', 3],
  ['。', 8], ['，', 8], ['、', 3], ['！', 2], ['？', 2], ['…', 1], ['”', 3], ['“', 3],
  ['」', 2], ['「', 2], ['』', 1], ['『', 1], ['（', 1], ['）', 1], ['《', 1], ['》', 1],
  ['\n', 7], ['\n\n', 2], ['\r\n', 2], ['\r', 1], ['\uFEFF', 1], ['𠮷', 2], ['😀', 1],
];
const TOTAL_WEIGHT = PIECES.reduce((s, [, w]) => s + w, 0);

export function randomPiece(rng: Rng): string {
  let r = rng() * TOTAL_WEIGHT;
  for (const [p, w] of PIECES) {
    if ((r -= w) < 0) return p;
  }
  return PIECES[0][0];
}

export function randomText(rng: Rng, maxPieces: number): string {
  const n = randInt(rng, 0, maxPieces);
  let out = '';
  for (let i = 0; i < n; i++) out += randomPiece(rng);
  // 偶尔塞一段长的无换行正文，制造「段落超页」
  if (rng() < 0.08) {
    const at = randInt(rng, 0, out.length);
    out = out.slice(0, at) + '他'.repeat(randInt(rng, 300, 900)) + out.slice(at);
  }
  return out;
}

export interface RandomEdit {
  start: number;
  end: number;
  insert: string;
  kind: string;
}

/**
 * 对 text 生成一次随机编辑（模拟打字、退格、回车、粘贴多段、删除跨段选区、整段替换）。
 * 注意：位置可能落在代理对或 CRLF 中间——这正是要测的边界。
 */
export function randomEdit(rng: Rng, text: string): RandomEdit {
  const len = text.length;
  const pos = randInt(rng, 0, len);
  const r = rng();
  if (r < 0.35) return { start: pos, end: pos, insert: randomPiece(rng), kind: '打一个字' };
  if (r < 0.5) return { start: Math.max(0, pos - 1), end: pos, insert: '', kind: '退格' };
  if (r < 0.58) return { start: pos, end: pos, insert: rng() < 0.5 ? '\n　　' : '\n', kind: '回车' };
  if (r < 0.7) return { start: pos, end: pos, insert: randomText(rng, 12), kind: '粘贴' };
  if (r < 0.85) {
    const end = Math.min(len, pos + randInt(rng, 1, 40));
    return { start: pos, end, insert: '', kind: '删除选区' };
  }
  if (r < 0.95) {
    const end = Math.min(len, pos + randInt(rng, 0, 30));
    return { start: pos, end, insert: randomText(rng, 6), kind: '替换' };
  }
  return { start: 0, end: len, insert: randomText(rng, 40), kind: '整篇替换' };
}

export function applyEdit(text: string, e: RandomEdit): string {
  return text.slice(0, e.start) + e.insert + text.slice(e.end);
}

export const FORMATS: ReadonlyArray<readonly [number, number]> = [
  [20, 20],
  [5, 4],
  [7, 10],
];
