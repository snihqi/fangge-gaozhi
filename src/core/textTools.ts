/**
 * 文本整理工具（工具栏「整理」菜单用）
 *
 * 三个动作都是「点一下执行 A，再点一下回到 B」的开关式操作，
 * 方向由当前文本内容自动判断，只改结构性空白，不动正文用字。
 */

export interface TextTransformResult {
  text: string;
  changed: number;
  /** 做了什么：add 表示新增，remove 表示清除，none 表示无变化 */
  action: 'add' | 'remove' | 'none';
}

const PARAGRAPH_INDENT = '　　';

/** 判断某行是否非空 */
const isContentLine = (line: string): boolean => line.trim() !== '';

/**
 * 是否已有段间空行（连续两个换行）。
 * 宿主传进来的是 document.getText()，CRLF 文件里空行是 `\r\n\r\n`——两个 \n 之间夹着 \r，
 * 字符类里不带 \r 就匹配不上，CRLF 文件会永远被判成「没有空行」，开关只能加、清不掉。
 */
export function hasBlankLineBetweenParagraphs(text: string): boolean {
  return /\n[ \t　\r]*\n/.test(text);
}

/**
 * CRLF 文件：整理函数只认 LF，进出各转换一次，保证结果仍是纯 CRLF。
 *
 * 宿主传进来的是 document.getText()，CRLF 文件里每行末尾都带 \r。
 * 直接按 \n 切行会把 \r 留在行尾：清除空行时最后那个承载 \n 的空行被过滤掉，
 * 文件结尾就剩一个孤立的 \r；添加空行时插进去的空行又是不带 \r 的，换行符会混用。
 */
function preserveCrlf(text: string, transform: (lf: string) => TextTransformResult): TextTransformResult {
  if (!text.includes('\r\n')) return transform(text);
  const result = transform(text.replace(/\r\n/g, '\n'));
  return result.action === 'none' ? { ...result, text } : { ...result, text: result.text.replace(/\n/g, '\r\n') };
}

/** 段间空行开关：有则清除，无则每个段落之间插入一个空行 */
export function toggleBlankLines(text: string): TextTransformResult {
  return preserveCrlf(text, toggleBlankLinesLf);
}

function toggleBlankLinesLf(text: string): TextTransformResult {
  if (text.trim() === '') {
    return { text, changed: 0, action: 'none' };
  }

  if (hasBlankLineBetweenParagraphs(text)) {
    let removed = 0;
    const lines = text.split('\n');
    // 文件末尾那个换行不是「段间空行」：先把它摘出来，清完再原样补回。
    // 否则「清除空行」会顺手吃掉 EOF 换行（原文 "…丙段。\n" → 结果 "…丙段。"），
    // 而且「清除 N 处」的 N 还会把这个换行算进去。
    let trailingNewlines = 0;
    while (lines.length > 0 && lines[lines.length - 1].trim() === '') {
      lines.pop();
      trailingNewlines++;
    }
    const next = lines
      .filter((line) => {
        if (line.trim() === '') {
          removed += 1;
          return false;
        }
        return true;
      })
      .join('\n');
    return {
      text: next + (trailingNewlines > 0 ? '\n' : ''),
      changed: removed,
      action: 'remove',
    };
  }

  const lines = text.split('\n');
  const out: string[] = [];
  let added = 0;
  lines.forEach((line, index) => {
    out.push(line);
    const next = lines[index + 1];
    if (isContentLine(line) && next !== undefined && isContentLine(next)) {
      out.push('');
      added += 1;
    }
  });
  return { text: out.join('\n'), changed: added, action: 'add' };
}

/** 行首是否已有缩进（两个全角空格，或等量的半角空格） */
export function hasParagraphIndent(text: string): boolean {
  return /^(?:[ \t]*\n)*[ \t　]{2}/.test(text) || /\n(?:[ \t　]{2})/.test(text);
}

/**
 * 首行缩进开关：已有缩进则全部清除；没有则给每个非空行补两个全角空格。
 * 分隔符行（＊＊＊）与纯标点行不加缩进。
 */
export function toggleParagraphIndent(text: string): TextTransformResult {
  if (text.trim() === '') {
    return { text, changed: 0, action: 'none' };
  }

  const lines = text.split('\n');

  if (hasParagraphIndent(text)) {
    let removed = 0;
    const next = lines
      .map((line) => {
        // 一次清掉行首的**全部**空白（全角空格 / 半角空格 / 制表符），
        // 否则行首有四个空格时要连点两次才干净
        const trimmed = line.replace(/^[ \t　]+/, '');
        if (trimmed !== line) {
          removed += 1;
        }
        return trimmed;
      })
      .join('\n');
    return { text: next, changed: removed, action: 'remove' };
  }

  let added = 0;
  const next = lines
    .map((line) => {
      // 只跳过空行；分隔符行也补两格，全篇缩进才统一（换到别的软件排版不会错位）
      if (!isContentLine(line)) {
        return line;
      }
      const rest = line.replace(/^[ \t　]+/, '');
      if (!rest) {
        return line;
      }
      added += 1;
      return PARAGRAPH_INDENT + rest;
    })
    .join('\n');
  return { text: next, changed: added, action: 'add' };
}
