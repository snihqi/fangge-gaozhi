/**
 * HTML / PDF Print Export Service (組版・原稿用紙HTML/PDF出力サービス)
 * 単一原稿または原稿ツリー全体の結合原稿を、印刷・PDF保存用の自己完結型HTMLとして生成する。
 */

import { layoutDocument } from '../core/layoutEngine';
import { countManuscript } from '../core/counter';
import { getDisplayChar } from '../core/quoteMapping';
import { needsDashRotate, needsInkCenter } from '../core/punctFallback';
import { buildCssVariables, GaozhiConfig, sanitizeGaozhiConfig } from '../core/theme';

function escapeHtml(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export interface HtmlExportOptions {
  /** 正文字体的 data URI（woff2 base64）。传入后会内嵌进 HTML，任何机器打开都是这个字体 */
  fontDataUri?: string;
  /** 内嵌字体对应的 CSS 字体族名（需与主题里的 bodyFont 栈首项一致） */
  fontFamily?: string;
  /** 导出用的版本号，写进 HTML 注释与页头，便于确认用了哪一版 */
  version?: string;
}

export function generateManuscriptHtml(
  title: string,
  text: string,
  rawConfig: GaozhiConfig,
  options: HtmlExportOptions = {}
): string {
  // 設定値はワークスペースから任意に書き換えられるため、HTML に埋め込む前に必ず正規化する
  // 导出始终按 100% 输出，缩放只影响编辑器里的显示
  // 字体跟随编辑器里的选择（霞鹜 / 远星），由调用方决定内嵌哪一款
  const config = { ...sanitizeGaozhiConfig(rawConfig), zoom: 1 };
  const layout = layoutDocument(text, config.charsPerLine, config.linesPerPage);
  const stats = countManuscript(text, config.charsPerLine, config.linesPerPage);
  const version = options.version ?? 'unknown';
  const cssVars = buildCssVariables(config);
  const fontFace = options.fontDataUri
    ? `@font-face {
        font-family: "${options.fontFamily ?? 'Gaozhi WenKai Mono'}";
        src: url("${options.fontDataUri}") format("woff2");
        font-weight: normal;
        font-style: normal;
        font-display: swap;
      }`
    : '';
  const halfLines = Math.floor(config.linesPerPage / 2);

  const pagesHtml = layout.pages
    .map((page) => {
      const firstHalf = page.lines.slice(0, halfLines);
      const secondHalf = page.lines.slice(halfLines);

      const renderLines = (lines: typeof page.lines) =>
        lines
          .map((line) => {
            const cellsHtml = line.cells
              .map((cell) => {
                const tok = cell.token;
                const displayChar = tok ? getDisplayChar(tok.char, config.writingMode) : '';
                const charHtml = tok ? escapeHtml(displayChar) : '';
                const dashClass =
                  config.writingMode === 'vertical-rl' && displayChar && needsDashRotate(displayChar)
                    ? ' gaozhi-char--dash'
                    : '';
                const centerClass =
                  config.writingMode === 'vertical-rl' && displayChar && needsInkCenter(displayChar)
                    ? ' gaozhi-char--center'
                    : '';
                const hangChars = cell.hangingTokens.map((h) =>
                  getDisplayChar(h.char, config.writingMode)
                );
                const hangText = hangChars.join('');
                const hangDash =
                  config.writingMode === 'vertical-rl' && hangText && needsDashRotate(hangText)
                    ? ' gaozhi-char--dash'
                    : '';
                const hangCenter =
                  config.writingMode === 'vertical-rl' && hangChars.length > 0 && hangChars.every(needsInkCenter)
                    ? ' gaozhi-char--center'
                    : '';
                const hangingHtml =
                  cell.hangingTokens.length > 0
                    ? `<span class="gaozhi-hanging${hangDash}${hangCenter}">${escapeHtml(hangText)}</span>`
                    : '';
                const dialogueClass =
                  config.highlightDialogue && tok?.isDialogue ? ' is-dialogue' : '';

                // 不要在这段里换行缩进：模板里每多一个空格、一个换行，都会原样写进导出文件
                // 并被乘以「格子数」。140 万字的稿子有 140 万个格子，缩进一度让 HTML 涨到 200MB。
                // .gaozhi-line / .gaozhi-cell 都是 display:flex，纯空白文本节点不参与排版，去掉是安全的。
                const charSpan =
                  charHtml === ''
                    ? ''
                    : `<span class="gaozhi-char${dashClass}${centerClass}">${charHtml}</span>`;
                return `<div class="gaozhi-cell${dialogueClass}">${charSpan}${hangingHtml}</div>`;
              })
              .join('');

            return `<div class="gaozhi-line">${cellsHtml}</div>`;
          })
          .join('');

      return `
      <section class="gaozhi-sheet-page" data-mode="${escapeHtml(config.writingMode)}">
        <div class="gaozhi-sheet-frame">
          <div class="gaozhi-half">${renderLines(firstHalf)}</div>
          <div class="gaozhi-hashira">
            <div class="gaozhi-gyobi-top">【</div>
            <div class="gaozhi-hashira-title">${escapeHtml(title)}</div>
            <div class="gaozhi-page-num">${page.pageIndex + 1} / ${layout.totalPages}</div>
            <div class="gaozhi-gyobi-bottom">】</div>
          </div>
          <div class="gaozhi-half">${renderLines(secondHalf)}</div>
        </div>
      </section>`;
    })
    .join('\n');

  return `<!DOCTYPE html>
<!-- gaozhi-export v${version} -->
<html lang="zh-CN">
<head>
  <meta charset="UTF-8" />
  <title>${escapeHtml(title)} - 稿纸导出</title>
  <style>
    ${fontFace}
    :root {
      ${cssVars}
    }
    * {
      box-sizing: border-box;
    }
    body {
      margin: 0;
      padding: var(--gaozhi-spacing-lg);
      background: var(--gaozhi-canvas-bg);
      color: var(--gaozhi-text-main);
      font-family: var(--gaozhi-font-family);
    }
    .export-header {
      max-width: 960px;
      margin: 0 auto var(--gaozhi-spacing-lg) auto;
      padding: var(--gaozhi-spacing-md) var(--gaozhi-spacing-lg);
      background: var(--gaozhi-toolbar-bg);
      border: 1px solid var(--gaozhi-toolbar-border);
      border-radius: var(--gaozhi-border-radius-md);
      font-family: var(--gaozhi-ui-font-family);
      display: flex;
      justify-content: space-between;
      align-items: center;
    }
    .export-print-btn {
      background: var(--gaozhi-accent-color);
      color: #fff;
      border: none;
      padding: 8px 16px;
      border-radius: var(--gaozhi-border-radius-sm);
      cursor: pointer;
      font-size: 13px;
    }
    .gaozhi-pages-container {
      display: flex;
      flex-direction: column;
      align-items: flex-start;
      gap: var(--gaozhi-page-gap);
      overflow-x: auto;
    }
    .gaozhi-sheet-page {
      background: var(--gaozhi-paper-bg);
      padding: var(--gaozhi-page-padding);
      box-shadow: var(--gaozhi-page-shadow);
      border-radius: var(--gaozhi-border-radius-sm);
      width: max-content;
      margin-left: auto;
      margin-right: auto;
    }
    .gaozhi-sheet-frame {
      border: var(--gaozhi-outer-border-width) solid var(--gaozhi-grid-primary);
      display: flex;
    }
    .gaozhi-sheet-page[data-mode="vertical-rl"] .gaozhi-sheet-frame {
      flex-direction: row-reverse;
    }
    .gaozhi-sheet-page[data-mode="horizontal-tb"] .gaozhi-sheet-frame {
      flex-direction: column;
    }
    .gaozhi-half {
      display: flex;
    }
    .gaozhi-sheet-page[data-mode="vertical-rl"] .gaozhi-half {
      flex-direction: row-reverse;
    }
    .gaozhi-sheet-page[data-mode="horizontal-tb"] .gaozhi-half {
      flex-direction: column;
    }
    .gaozhi-line {
      display: flex;
      position: relative;
    }
    .gaozhi-sheet-page[data-mode="vertical-rl"] .gaozhi-line {
      flex-direction: column;
      margin-left: var(--gaozhi-ruby-gap);
      border-left: var(--gaozhi-inner-border-width) solid var(--gaozhi-grid-primary);
      border-right: var(--gaozhi-inner-border-width) solid var(--gaozhi-grid-primary);
    }
    .gaozhi-sheet-page[data-mode="horizontal-tb"] .gaozhi-line {
      flex-direction: row;
      margin-top: var(--gaozhi-ruby-gap);
      border-top: var(--gaozhi-inner-border-width) solid var(--gaozhi-grid-primary);
      border-bottom: var(--gaozhi-inner-border-width) solid var(--gaozhi-grid-primary);
    }
    .gaozhi-cell {
      width: var(--gaozhi-cell-size);
      height: var(--gaozhi-cell-size);
      display: flex;
      align-items: center;
      justify-content: center;
      position: relative;
      font-size: var(--gaozhi-cell-font-size);
      border: 0.5px solid var(--gaozhi-grid-sub);
    }
    .gaozhi-char {
      line-height: 1;
    }
    /* 导出时网格由 flex 排好，字形不需要竖排模式：
       用 vertical-rl 会让字形在部分浏览器里偏离格心，这里统一按水平字形居中摆放 */
    .gaozhi-sheet-page[data-mode="vertical-rl"] .gaozhi-char {
      writing-mode: horizontal-tb;
      text-orientation: mixed;
    }
    /* 竖排标点：改为水平排布，再由脚本实测墨迹对到格心（与编辑器同一套逻辑） */
    .gaozhi-sheet-page[data-mode="vertical-rl"] .gaozhi-char--center {
      writing-mode: horizontal-tb;
      text-orientation: mixed;
    }
    .gaozhi-sheet-page[data-mode="vertical-rl"] .gaozhi-hanging.gaozhi-char--center {
      writing-mode: horizontal-tb;
      text-orientation: mixed;
    }
    .gaozhi-sheet-page[data-mode="vertical-rl"] .gaozhi-char--dash {
      display: inline-block;
      transform: rotate(90deg);
    }
    .gaozhi-cell.is-dialogue .gaozhi-char {
      color: var(--gaozhi-text-dialogue);
    }
    .gaozhi-hanging {
      position: absolute;
      width: var(--gaozhi-cell-size);
      height: var(--gaozhi-cell-size);
      display: flex;
      align-items: center;
      justify-content: center;
      font-size: var(--gaozhi-cell-font-size);
      color: var(--gaozhi-text-main);
      line-height: 1;
    }
    .gaozhi-sheet-page[data-mode="horizontal-tb"] .gaozhi-hanging {
      left: 100%;
      top: 0;
    }
    .gaozhi-sheet-page[data-mode="vertical-rl"] .gaozhi-hanging {
      top: 100%;
      left: 0;
      writing-mode: vertical-rl;
      text-orientation: upright;
    }
    .gaozhi-hashira {
      display: flex;
      align-items: center;
      justify-content: space-between;
      color: var(--gaozhi-grid-primary);
      font-size: 11px;
      padding: 8px 0;
      overflow: hidden;
      flex-shrink: 0;
      border-left: var(--gaozhi-inner-border-width) solid var(--gaozhi-grid-primary);
      border-right: var(--gaozhi-inner-border-width) solid var(--gaozhi-grid-primary);
    }
    .gaozhi-sheet-page[data-mode="vertical-rl"] .gaozhi-hashira {
      width: var(--gaozhi-hashira-width);
      flex-direction: column;
      writing-mode: horizontal-tb;
      margin-left: var(--gaozhi-ruby-gap);
    }
    .gaozhi-sheet-page[data-mode="vertical-rl"] .gaozhi-hashira > * {
      writing-mode: vertical-rl;
      text-orientation: upright;
      white-space: nowrap;
      line-height: 1;
    }
    .gaozhi-sheet-page[data-mode="vertical-rl"] .gaozhi-hashira-title {
      overflow: hidden;
      text-overflow: ellipsis;
      max-height: 45%;
    }
    .gaozhi-sheet-page[data-mode="horizontal-tb"] .gaozhi-hashira {
      height: var(--gaozhi-hashira-width);
      flex-direction: row;
      padding: 0 8px;
      border-left: none;
      border-right: none;
      border-top: var(--gaozhi-inner-border-width) solid var(--gaozhi-grid-primary);
      border-bottom: var(--gaozhi-inner-border-width) solid var(--gaozhi-grid-primary);
      margin-top: var(--gaozhi-ruby-gap);
    }
    .gaozhi-sheet-page[data-mode="horizontal-tb"] .gaozhi-hashira > * {
      white-space: nowrap;
      line-height: 1;
    }
    @media print {
      body {
        background: #fff;
        padding: 0;
      }
      .export-header {
        display: none;
      }
      .gaozhi-sheet-page {
        box-shadow: none;
        page-break-after: always;
        break-after: page;
      }
    }
  </style>
</head>
<body>
  <header class="export-header">
    <div>
      <strong>${escapeHtml(title)}</strong> — 实际字数：${stats.effectiveChars.toLocaleString()} 字 / 含空白：${stats.charsWithSpaces.toLocaleString()} 字 / 400字稿纸换算：${stats.sheets400} 页（实际排版：${stats.layoutPages} 页·${stats.layoutLines} 行）
    </div>
    <button class="export-print-btn" onclick="window.print()">打印 / 保存为 PDF</button>
  </header>
  <main class="gaozhi-pages-container">
    ${pagesHtml}
  </main>

  <script>
    // 竖排标点墨迹校准：用 Canvas 量「标点」与参考汉字「国」的墨迹中心差，平移到格心。
    // 与编辑器运行时同一套算法，导出文件独立可用。
    (function () {
      var REF = '国';
      var cv = document.createElement('canvas'); cv.width = 8; cv.height = 8;
      var ctx = cv.getContext('2d');
      function inkCenter(ch, font) {
        ctx.font = font;
        var m = ctx.measureText(ch);
        var l = m.actualBoundingBoxLeft || 0, r = m.actualBoundingBoxRight || 0;
        var a = m.actualBoundingBoxAscent || 0, d = m.actualBoundingBoxDescent || 0;
        if (!l && !r && !a && !d) return null;
        return { x: (r - l) / 2, y: (d - a) / 2 };
      }
      function apply() {
        var els = document.querySelectorAll('.gaozhi-char--center');
        for (var i = 0; i < els.length; i++) {
          var el = els[i];
          var cs = getComputedStyle(el);
          var font = parseFloat(cs.fontSize) + 'px ' + cs.fontFamily;
          var t = inkCenter(el.textContent || '', font);
          var r = inkCenter(REF, font);
          if (!t || !r) continue;
          el.style.transform = 'translate(' + (r.x - t.x).toFixed(2) + 'px,' + (r.y - t.y).toFixed(2) + 'px)';
        }
      }
      function boot() { apply(); document.fonts && document.fonts.ready.then(apply); }
      if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot); else boot();
    })();
  </script>
</body>
</html>`;
}
