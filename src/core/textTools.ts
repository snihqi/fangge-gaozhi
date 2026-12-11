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

/** 是否已有段间空行（连续两个换行） */
export function hasBlankLineBetweenParagraphs(text: string): boolean {
  return /\n[ \t　]*\n/.test(text);
}

/** 段间空行开关：有则清除，无则每个段落之间插入一个空行 */
export function toggleBlankLines(text: string): TextTransformResult {
  if (text.trim() === '') {
    return { text, changed: 0, action: 'none' };
  }

  if (hasBlankLineBetweenParagraphs(text)) {
    let removed = 0;
    const next = text
      .split('\n')
      .filter((line) => {
        if (line.trim() === '') {
          removed += 1;
          return false;
        }
        return true;
      })
      .join('\n');
    return { text: next, changed: removed, action: 'remove' };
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
