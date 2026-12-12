/**
 * 查找基准（不进 npm test）：node --import tsx test/bench/find.bench.ts
 *
 * 查找条每敲一个字母都会跑一遍 runFind：整篇 toLowerCase + indexOf 扫全篇建匹配表。
 * 量一下 140 万字里搜「的」（约 2.5 万处）的成本。
 */

const CHARS =
  '的一是在不了有和人这中大为上个国我以要他时来用们生到作地于出就分对成会可主发年动同工也能下过子说产种面而方后多定行学法所民得经十三之进着等部度家电力里如水化高自二理起小物现实加量都两体制机当使点从业本去把性好应开它合还因由其些然前外天政四日那社义事平形相全表间样与关各重新线内数正心反你明看原又么利比或但质气第向道命此变条只没结问意建月公无系军很情者最立代想已通并提直题党程展五果料象员';

function makeText(total: number): string {
  const lines: string[] = [];
  let len = 0;
  let seed = 12345;
  while (len < total) {
    const n = 20 + (seed % 30);
    let line = '　　';
    for (let i = 0; i < n; i++) {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      line += CHARS[seed % CHARS.length];
    }
    lines.push(line + '。');
    len += line.length + 2;
  }
  return lines.join('\n');
}

function stat(name: string, fn: () => number, runs = 5): void {
  const times: number[] = [];
  let out = 0;
  for (let i = 0; i < runs; i++) {
    const t = performance.now();
    out = fn();
    times.push(performance.now() - t);
  }
  times.sort((a, b) => a - b);
  console.log(
    `  ${name}: 中位 ${times[Math.floor(times.length / 2)].toFixed(1)}ms / 最慢 ${times[times.length - 1].toFixed(1)}ms（${out} 处）`
  );
}

const text = makeText(Number(process.argv[2] ?? 1_400_000));
console.log(`字数 ${text.length}`);

function findOld(query: string): number {
  const lowerText = text.toLowerCase();
  const lowerQuery = query.toLowerCase();
  const haystack = lowerText.length === text.length ? lowerText : text;
  const needle = lowerQuery.length === query.length ? lowerQuery : query;
  const out: { start: number; end: number }[] = [];
  let from = 0;
  while (from <= haystack.length) {
    const at = haystack.indexOf(needle, from);
    if (at === -1) break;
    out.push({ start: at, end: at + needle.length });
    from = at + Math.max(1, needle.length);
  }
  return out.length;
}

// 只算匹配数：用 indexOf 递进，不建对象数组（对照组，看对象分配占多少）
function findNoObjects(query: string): number {
  const haystack = text.toLowerCase();
  const needle = query.toLowerCase();
  let n = 0;
  let from = 0;
  while (from <= haystack.length) {
    const at = haystack.indexOf(needle, from);
    if (at === -1) break;
    n++;
    from = at + Math.max(1, needle.length);
  }
  return n;
}

console.log('toLowerCase 整篇：');
stat('1.4M 字', () => text.toLowerCase().length);
console.log('查找（含每键重算 toLowerCase）：');
stat('搜「的」', () => findOld('的'));
stat('搜「他」', () => findOld('他'));
stat('搜罕见词', () => findOld('觊觎'));
console.log('去掉对象分配：');
stat('搜「的」纯计数', () => findNoObjects('的'));
