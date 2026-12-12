import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { layoutDocument } from '../../src/core/layoutEngine';
import {
  clickOffsetForCell,
  deleteBackwardAtOffset,
  getSelectAllCoords,
  getSelectedRangeInfo,
  gridCoordsToRawOffset,
  insertNewlineAtOffset,
  insertTextAtOffset,
  isCellInSelection,
  moveCursorByKey,
  rawOffsetToGridCoords,
} from '../../src/core/cursorLogic';

describe('CursorLogic (カーソル座標変換・縦書き矢印キー移動・自動字下げ)', () => {
  it('縦書き (vertical-rl) 時は ArrowDown で次のマス、ArrowLeft で次の行へ移動する', () => {
    const layout = layoutDocument('あいうえお\nかきくけこ', 20, 20);
    const start = { globalLineIndex: 0, cellIndex: 0 };

    // 縦書きで下矢印 → 同じ行の1マス下 (cellIndex: 1)
    const down = moveCursorByKey(layout, start, 'ArrowDown', 'vertical-rl');
    assert.deepEqual(down, { globalLineIndex: 0, cellIndex: 1 });

    // 縦書きで左矢印 → 次の行 (globalLineIndex: 1, cellIndex: 1)
    const left = moveCursorByKey(layout, down, 'ArrowLeft', 'vertical-rl');
    assert.deepEqual(left, { globalLineIndex: 1, cellIndex: 1 });

    // 縦書きで右矢印 → 前の行 (globalLineIndex: 0, cellIndex: 1)
    const right = moveCursorByKey(layout, left, 'ArrowRight', 'vertical-rl');
    assert.deepEqual(right, { globalLineIndex: 0, cellIndex: 1 });
  });

  it('Enter 换行时 autoIndent=true 插入两个全角空格（首行缩进两格）', () => {
    const initial = '　　第一段。';
    const afterEnter = insertNewlineAtOffset(initial, initial.length, true, false);
    assert.equal(afterEnter.newText, '　　第一段。\n　　');

    // 现代汉语规范：对话段落同样缩进两格，输入开引号不取消缩进
    const afterQuote = insertTextAtOffset(
      afterEnter.newText,
      afterEnter.newOffset,
      '“你好。”',
      true
    );
    assert.equal(afterQuote.newText, '　　第一段。\n　　“你好。”');
  });

  it('纯文本下 rawOffset 与 GridCoords 可双向精确转换', () => {
    const text = '第一段测试';
    const layout = layoutDocument(text, 20, 20);

    const coords = rawOffsetToGridCoords(layout, 2);
    assert.deepEqual(coords, { globalLineIndex: 0, cellIndex: 2 });

    const roundTrip = gridCoordsToRawOffset(layout, coords);
    assert.equal(roundTrip, 2);
  });

  it('全选（Cmd/Ctrl+A）覆盖整篇稿件，含跨行内容', () => {
    const text = '　　第一段文字。\n　　第二段文字到此结束。';
    const layout = layoutDocument(text, 20, 20);
    const range = getSelectAllCoords(layout);
    assert.ok(range);
    const sel = getSelectedRangeInfo(layout, text, range!.anchor, range!.focus);
    assert.equal(sel.hasMultiSelection, true);
    assert.equal(sel.rawStart, 0);
    assert.equal(sel.rawEnd, text.length);
    assert.equal(text.slice(sel.rawStart, sel.rawEnd), text);
  });

  it('全空稿件时全选返回 undefined', () => {
    const layout = layoutDocument('', 20, 20);
    assert.equal(getSelectAllCoords(layout), undefined);
  });

  it('Backspace でサロゲートペア文字も1文字単位で安全に削除する', () => {
    const text = 'あ𠮷い';
    const afterDel = deleteBackwardAtOffset(text, 'あ𠮷'.length);
    assert.equal(afterDel.newText, 'あい');
  });

  it('Shift 多格选择返回覆盖的原始文本范围', () => {
    const text = '这是原稿用纸没错';
    const layout = layoutDocument(text, 20, 20);

    // 从「原」(cellIndex: 2) 到「纸」(cellIndex: 5) 选中
    const anchor = { globalLineIndex: 0, cellIndex: 2 };
    const focus = { globalLineIndex: 0, cellIndex: 5 };

    assert.equal(isCellInSelection({ globalLineIndex: 0, cellIndex: 1 }, anchor, focus), false);
    assert.equal(isCellInSelection({ globalLineIndex: 0, cellIndex: 3 }, anchor, focus), true);
    assert.equal(isCellInSelection({ globalLineIndex: 0, cellIndex: 5 }, anchor, focus), true);

    const selInfo = getSelectedRangeInfo(layout, text, anchor, focus);
    assert.equal(selInfo.hasMultiSelection, true);
    assert.equal(text.slice(selInfo.rawStart, selInfo.rawEnd), '原稿用纸');
  });
});

describe('首行缩进（空稿）', () => {
  it('打字→删除→再打字，不会重复叠加缩进', () => {
    // 第一次输入：空稿补缩进
    const first = insertTextAtOffset('', 0, '春', true);
    assert.equal(first.newText, '　　春');
    // 删掉这个字（缩进仍在）
    const del = deleteBackwardAtOffset(first.newText, first.newOffset);
    assert.equal(del.newText, '　　');
    // 再打一次：不应再补缩进
    const again = insertTextAtOffset(del.newText, del.newOffset, '春', true);
    assert.equal(again.newText, '　　春', '重复输入不应变成 4 格缩进');
    // 第三次、第四次也不叠加
    const del2 = deleteBackwardAtOffset(again.newText, again.newOffset);
    const third = insertTextAtOffset(del2.newText, del2.newOffset, '春', true);
    assert.equal(third.newText, '　　春');
  });

  it('回车后新行的缩进同样不会叠加', () => {
    const first = insertTextAtOffset('', 0, '春', true);
    const nl = insertNewlineAtOffset(first.newText, first.newOffset, true);
    assert.equal(nl.newText, '　　春\n　　');
    const type1 = insertTextAtOffset(nl.newText, nl.newOffset, '眠', true);
    assert.equal(type1.newText, '　　春\n　　眠');
    const del = deleteBackwardAtOffset(type1.newText, type1.newOffset);
    const type2 = insertTextAtOffset(del.newText, del.newOffset, '眠', true);
    assert.equal(type2.newText, '　　春\n　　眠', '新行重复输入不应叠加缩进');
  });

  it('空文档敲第一个字时自动补两个全角空格', () => {
    const r = insertTextAtOffset('', 0, '春', true);
    assert.equal(r.newText, '　　春');
    assert.equal(r.newOffset, 3);
  });

  it('关闭 autoIndent 时不补', () => {
    assert.equal(insertTextAtOffset('', 0, '春', false).newText, '春');
  });

  it('已有内容时不干预', () => {
    assert.equal(insertTextAtOffset('春眠', 2, '不', true).newText, '春眠不');
  });

  it('行首已有缩进（只剩四个空格那种）时不再补', () => {
    assert.equal(insertTextAtOffset('　　', 2, '春', true).newText, '　　春');
    assert.equal(insertTextAtOffset('　　　　', 4, '春', true).newText, '　　　　春');
  });

  it('只有空白或换行的稿子也视作空稿', () => {
    assert.equal(insertTextAtOffset('\n', 0, '春', true).newText, '　　春\n');
    assert.equal(insertTextAtOffset('  ', 0, '春', true).newText, '　　春  ');
  });

  it('多行粘贴 / 以空白开头时不补', () => {
    assert.equal(insertTextAtOffset('', 0, '春\n夏', true).newText, '春\n夏');
    assert.equal(insertTextAtOffset('', 0, '　春', true).newText, '　春');
  });
});

describe('末行末格的方向键与点击落点', () => {
  const fullLine = '一二三四五六七八九十一二三四五六七八九十';

  it('最后一行末格按方向键能进入下一行（横排／竖排都不再卡住）', () => {
    const layout = layoutDocument([fullLine, fullLine, fullLine].join('\n'), 20, 20);
    assert.equal(layout.totalLinesUsed, 3, '前置：只有 3 行有字，后面是余白行');
    const atLast = { globalLineIndex: 2, cellIndex: 19 };

    // 横排：→ 是下一格
    assert.deepEqual(moveCursorByKey(layout, atLast, 'ArrowRight', 'horizontal-tb'), {
      globalLineIndex: 3,
      cellIndex: 0,
    });
    // 竖排：↓ 是下一格
    assert.deepEqual(moveCursorByKey(layout, atLast, 'ArrowDown', 'vertical-rl'), {
      globalLineIndex: 3,
      cellIndex: 0,
    });
    // 横排：↓ 是下一行（余白行没有字，落到行首）
    assert.deepEqual(moveCursorByKey(layout, atLast, 'ArrowDown', 'horizontal-tb'), {
      globalLineIndex: 3,
      cellIndex: 0,
    });
    // 竖排：← 是下一行
    assert.deepEqual(moveCursorByKey(layout, atLast, 'ArrowLeft', 'vertical-rl'), {
      globalLineIndex: 3,
      cellIndex: 0,
    });
  });

  it('可以一路走到本页最后一行，再按就不再动（不会越出稿纸）', () => {
    const layout = layoutDocument([fullLine, fullLine, fullLine].join('\n'), 20, 20);
    let coords = { globalLineIndex: 2, cellIndex: 19 };
    for (let i = 0; i < 40; i++) {
      coords = moveCursorByKey(layout, coords, 'ArrowRight', 'horizontal-tb');
    }
    assert.deepEqual(coords, { globalLineIndex: 19, cellIndex: 0 });
  });

  it('点击格子按前后半决定插入点：前半在字前，后半在字后', () => {
    const text = '一二三四五';
    const layout = layoutDocument(text, 20, 20);
    const line = layout.pages[0].lines[0];
    const lastCell = line.cells[4]; // 「五」

    assert.equal(clickOffsetForCell(lastCell, line, false, text.length), 4);
    assert.equal(clickOffsetForCell(lastCell, line, true, text.length), 5);

    // 行末末字点右半边再打字：接在后面，不把「五」顶到下一行
    const offset = clickOffsetForCell(lastCell, line, true, text.length);
    assert.equal(insertTextAtOffset(text, offset, '六', false).newText, '一二三四五六');
    // 点左半边：插在「五」前面（Word 一样的老行为）
    const before = clickOffsetForCell(lastCell, line, false, text.length);
    assert.equal(insertTextAtOffset(text, before, '零', false).newText, '一二三四零五');
  });

  it('行末空白格点哪一半都落在段落末', () => {
    const text = '一二三';
    const layout = layoutDocument(text, 20, 20);
    const line = layout.pages[0].lines[0];
    const blank = line.cells[10];
    assert.equal(blank.token, null);
    assert.equal(clickOffsetForCell(blank, line, false, text.length), 3);
    assert.equal(clickOffsetForCell(blank, line, true, text.length), 3);
  });

  it('行末末格挂着句读时，点后半边落在悬挂标点之后', () => {
    const text = fullLine + '。';
    const layout = layoutDocument(text, 20, 20);
    const line = layout.pages[0].lines[0];
    const lastCell = line.cells[19];
    assert.equal(lastCell.token?.char, '十');
    assert.equal(lastCell.hangingTokens.length, 1, '前置：「。」应悬挂在末格');

    assert.equal(clickOffsetForCell(lastCell, line, false, text.length), 19);
    assert.equal(clickOffsetForCell(lastCell, line, true, text.length), text.length);
  });

  it('点未输入的余白行落在文末', () => {
    const text = '一二三';
    const layout = layoutDocument(text, 20, 20);
    const filler = layout.pages[0].lines[5];
    assert.equal(filler.paragraphIndex, -1);
    assert.equal(clickOffsetForCell(filler.cells[0], filler, false, text.length), text.length);
    assert.equal(clickOffsetForCell(filler.cells[0], filler, true, text.length), text.length);
  });
});

describe('悬挂标点上的光标位置', () => {
  // 1.0.2 的 matchOffsetInLine 只看 cell.token，偏移落在悬挂标点上时一路走到末尾兜底，
  // 结果是在长稿里光标从第 1 行跳到最后一页。下面几条把新行为钉住。
  const fullLine = '一二三四五六七八九十甲乙丙丁戊己庚辛壬癸'; // 20 字
  const tail = Array.from({ length: 40 }, (_, i) => `　　后面的第${i + 1}段。`).join('\n');

  it('偏移落在行末悬挂的句号上时，停在该行末格而不是全文末尾', () => {
    const text = `${fullLine}。\n${tail}`;
    const layout = layoutDocument(text, 20, 20);
    const lastCell = layout.pages[0].lines[0].cells[19];
    assert.equal(lastCell.hangingTokens[0]?.rawStart, 20, '前置：偏移 20 是悬挂句号');

    assert.deepEqual(rawOffsetToGridCoords(layout, 20), { globalLineIndex: 0, cellIndex: 19 });
    assert.equal(rawOffsetToGridCoords(layout, 20).globalLineIndex < layout.totalLinesUsed - 1, true);
  });

  it('中间某一行的悬挂标点也不会把光标甩到末尾', () => {
    // 第 2 段同样 20 字 + 句号，悬挂在第 2 行；后面还有一大堆段落
    const text = `第一段很短。\n${fullLine}。\n${tail}`;
    const layout = layoutDocument(text, 20, 20);
    const line1 = layout.pages[0].lines[1];
    const hanging = line1.cells[19].hangingTokens[0];
    assert.ok(hanging, '前置：第 2 行末格挂着句号');
    assert.deepEqual(rawOffsetToGridCoords(layout, hanging.rawStart), { globalLineIndex: 1, cellIndex: 19 });
  });

  it('整篇每个悬挂标点的偏移都换算回它自己那一格', () => {
    const chars = '一二三四五六七八九十甲乙丙丁戊己庚辛壬癸';
    const text = Array.from({ length: 25 }, (_, i) => `${chars}${i % 2 ? '。' : '」'}`).join('\n');
    const layout = layoutDocument(text, 20, 20);
    let seen = 0;
    for (const page of layout.pages) {
      for (const line of page.lines) {
        for (const cell of line.cells) {
          for (const t of cell.hangingTokens) {
            seen++;
            assert.deepEqual(
              rawOffsetToGridCoords(layout, t.rawStart),
              { globalLineIndex: line.globalLineIndex, cellIndex: cell.cellIndex },
              `偏移 ${t.rawStart}（「${t.char}」）应回到第 ${line.globalLineIndex} 行`
            );
          }
        }
      }
    }
    assert.ok(seen >= 20, `前置：至少有 20 处悬挂标点，实际 ${seen}`);
  });
});

describe('回车缩进不叠加 / 全选覆盖文首文末空白（1.0.3-beta.6）', () => {
  it('段落已有手打缩进时，在行首回车不再补第二串（原来变成四个空格）', () => {
    assert.equal(insertNewlineAtOffset('　　第二段。', 0, true).newText, '\n　　第二段。');
    assert.equal(
      insertNewlineAtOffset('第一段。\n　　第二段。', 5, true).newText,
      '第一段。\n\n　　第二段。'
    );
    // 只有半角缩进时同理
    assert.equal(insertNewlineAtOffset('  第二段。', 0, true).newText, '\n  第二段。');
  });

  it('段中 / 段末回车照旧补两个全角空格', () => {
    assert.equal(insertNewlineAtOffset('第一段。第二段', 4, true).newText, '第一段。\n　　第二段');
    assert.equal(insertNewlineAtOffset('第一段。', 4, true).newText, '第一段。\n　　');
    // 光标右边只有一个空格，不算「已有缩进」
    assert.equal(insertNewlineAtOffset('第一段。 余', 4, true).newText, '第一段。\n　　 余');
  });

  it('Shift+Enter 与关闭自动缩进时不补', () => {
    assert.equal(insertNewlineAtOffset('第一段。', 4, true, true).newText, '第一段。\n');
    assert.equal(insertNewlineAtOffset('第一段。', 4, false).newText, '第一段。\n');
  });

  it('全选后删除不残留文末换行（原来 "他沿着河岸走。\\n" 全选删掉还剩 "\\n"）', () => {
    for (const text of ['他沿着河岸走。\n', '他沿着河岸走。\n\n', '他沿着河岸走。']) {
      const layout = layoutDocument(text, 20, 20);
      const all = getSelectAllCoords(layout)!;
      const sel = getSelectedRangeInfo(layout, text, all.anchor, all.focus);
      assert.equal(text.slice(0, sel.rawStart) + text.slice(sel.rawEnd), '', JSON.stringify(text));
    }
  });

  it('全选也覆盖文首的空行', () => {
    const text = '\n\n他沿着河岸走。\n';
    const layout = layoutDocument(text, 20, 20);
    const all = getSelectAllCoords(layout)!;
    const sel = getSelectedRangeInfo(layout, text, all.anchor, all.focus);
    assert.equal(sel.rawStart, 0);
    assert.equal(sel.rawEnd, text.length);
  });

  it('只选中正文一部分时不扩大范围（不许顺手吃掉相邻段落）', () => {
    const text = '第一段。\n\n第二段。\n';
    const layout = layoutDocument(text, 20, 20);
    const sel = getSelectedRangeInfo(
      layout,
      text,
      { globalLineIndex: 0, cellIndex: 0 },
      { globalLineIndex: 0, cellIndex: 3 }
    );
    assert.equal(text.slice(sel.rawStart, sel.rawEnd), '第一段。');
  });
});
