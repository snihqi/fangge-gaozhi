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
      content += cell.token ? cell.token.char : '\u0000';
      // 对话高亮按「段内引号深度」算，一个段落可以跨页：
      // 上一页删掉开引号后，本页文字没变、isDialogue 却变了，所以必须进指纹，否则本页高亮过期
      if (withDialogue && cell.token?.isDialogue) content += '\u0001';
      for (const h of cell.hangingTokens) content += h.char;
      content += ',';
    }
    content += ';';
  }
  return content;
}
