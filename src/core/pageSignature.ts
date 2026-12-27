/**
 * 页面内容指纹（纯函数，便于单测）。
 *
 * 页面缓存只在「内容指纹」变化时重建 DOM，所以凡是会影响 DOM 外观的内容都必须进指纹；
 * 光标/选区/偏移则一律不进（它们走 updateCursor 与「当前布局」查表，见 GaozhiPage）。
 */

import { GaozhiPageLayout } from './layoutEngine';

export function pageContentKey(page: GaozhiPageLayout, withDialogue: boolean): string {
  let content = '';
  for (const line of page.lines) {
    for (const cell of line.cells) {
      // 区分空格子与原稿里实际存在的 NUL 字符。
      content += cell.token ? `1${cell.token.char}` : '0';
      if (withDialogue && cell.token?.isDialogue) content += '\u0001';
      for (const hanging of cell.hangingTokens) content += hanging.char;
      content += ',';
    }
    content += ';';
  }
  return content;
}
