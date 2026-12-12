/**
 * 简体中文稿件解析器（Plain Text → 稿纸格子 Token）
 * 纯文本按段落解析为「一格一字」的 token 序列，并标注引号内的对话，供高亮使用。
 * 注音（ルビ）与着重号（傍点）为日文排版特性，简体中文版已移除，原文中的相关符号按普通字符处理。
 */

export interface GridCellToken {
  char: string;
  rawStart: number;
  rawEnd: number;
  isDialogue: boolean;
}

export interface ParsedParagraph {
  paragraphIndex: number;
  rawLineStart: number;
  rawLineEnd: number;
  rawText: string;
  tokens: GridCellToken[];
}

// 现代汉语以 “ ” 为主，兼容「」『』等旧式/日式引号
const DIALOGUE_OPENERS = new Set(['“', '「', '『']);
const DIALOGUE_CLOSERS = new Set(['”', '」', '』']);

/**
 * 1 行（1 段落）的文本解析为 GridCellToken 数组
 */
export function parseLineToTokens(
  lineText: string,
  lineRawOffset: number = 0,
  initialDialogueDepth: number = 0
): { tokens: GridCellToken[]; dialogueDepth: number } {
  const tokens: GridCellToken[] = [];
  let dialogueDepth = initialDialogueDepth;

  let i = 0;
  const len = lineText.length;

  while (i < len) {
    // 通常文字（サロゲートペア対応）
    const codePoint = lineText.codePointAt(i)!;
    const charStr = String.fromCodePoint(codePoint);

    // BOM（U+FEFF）是零宽标记，不该占一格稿纸；跳过但保持后续 offset 不变
    if (charStr === '\uFEFF') {
      i += 1;
      continue;
    }

    if (DIALOGUE_OPENERS.has(charStr)) {
      dialogueDepth++;
    }

    tokens.push({
      char: charStr,
      rawStart: lineRawOffset + i,
      rawEnd: lineRawOffset + i + charStr.length,
      isDialogue: dialogueDepth > 0,
    });

    if (DIALOGUE_CLOSERS.has(charStr) && dialogueDepth > 0) {
      dialogueDepth--;
    }

    i += charStr.length;
  }

  return { tokens, dialogueDepth };
}

/**
 * 整篇文档按段落（换行分隔）解析
 */
export function parseDocument(text: string): ParsedParagraph[] {
  return parseParagraphRange(text, 0, text.length, 0);
}

/**
 * 只解析 text[from, to) 这一段里的段落（偏移仍按全文计），段落号从 firstIndex 起。
 *
 * 增量排版用：from 必须是段首（0 或紧跟在 \n 之后），to 必须是段尾——
 * 即段落正文的结束处，不含其后的换行符（\n 或 \r\n）；to = text.length 时到全文末。
 * parseDocument 就是 from=0、to=全文长度 的特例，所以两者的切段规则完全相同。
 */
export function parseParagraphRange(
  text: string,
  from: number,
  to: number,
  firstIndex: number
): ParsedParagraph[] {
  const paragraphs: ParsedParagraph[] = [];
  let paragraphIndex = firstIndex;

  const lines = text.slice(from, to).split(/\r?\n/);
  let searchPos = from;

  for (const line of lines) {
    const lineStart = searchPos;
    const lineEnd = lineStart + line.length;
    const parsed = parseLineToTokens(line, lineStart, 0);

    paragraphs.push({
      paragraphIndex,
      rawLineStart: lineStart,
      rawLineEnd: lineEnd,
      rawText: line,
      tokens: parsed.tokens,
    });

    paragraphIndex++;
    // 改行コード（\r\n または \n）の長さを進める
    if (text.slice(lineEnd, lineEnd + 2) === '\r\n') {
      searchPos = lineEnd + 2;
    } else if (text.slice(lineEnd, lineEnd + 1) === '\n') {
      searchPos = lineEnd + 1;
    } else {
      searchPos = lineEnd;
    }
  }

  return paragraphs;
}
