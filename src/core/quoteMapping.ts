/**
 * 引号显示映射（只在渲染 / 导出时生效，绝不改写原文）
 *
 * 现代汉语规范里，横排双引号是 “ ”，竖排双引号则是 『 』。
 * 本扩展按用户习惯来：竖排时双引号用「」，单引号用『』。
 * 因此在竖排模式下把横排引号换成对应的竖排字形，横排模式保持原样。
 */

import { WritingMode } from './theme';

const VERTICAL_QUOTE_MAP: Record<string, string> = {
  '“': '「',
  '”': '」',
  '‘': '『',
  '’': '』',
};

/** 取得某个字在当前书写方向下应该显示的字符 */
export function getDisplayChar(char: string, writingMode: WritingMode): string {
  if (writingMode !== 'vertical-rl') {
    return char;
  }
  return VERTICAL_QUOTE_MAP[char] ?? char;
}

/** 引号互转结果 */
export interface QuoteToggleResult {
  text: string;
  direction: 'toCorner' | 'toCurly' | 'none';
  changed: number;
}

const TO_CORNER: Record<string, string> = { '“': '「', '”': '」', '‘': '『', '’': '』' };
const TO_CURLY: Record<string, string> = { '「': '“', '」': '”', '『': '‘', '』': '’' };

/**
 * 全文引号互转（西式 “”‘’ ⇄ 直角 「」『』）
 *
 * 方向自动判断：文里还有西式引号 → 转成直角；否则若只有直角引号 → 转回西式。
 * 两种引号都是单字符，替换后字符偏移不变，光标位置无需调整。
 */
export function toggleQuoteStyle(text: string): QuoteToggleResult {
  const curlyCount = (text.match(/[“”‘’]/g) ?? []).length;
  const cornerCount = (text.match(/[「」『』]/g) ?? []).length;

  if (curlyCount === 0 && cornerCount === 0) {
    return { text, direction: 'none', changed: 0 };
  }

  const toCorner = curlyCount > 0;
  const map = toCorner ? TO_CORNER : TO_CURLY;
  let changed = 0;
  const next = Array.from(text)
    .map((ch) => {
      const mapped = map[ch];
      if (mapped) {
        changed += 1;
        return mapped;
      }
      return ch;
    })
    .join('');

  return { text: next, direction: toCorner ? 'toCorner' : 'toCurly', changed };
}
