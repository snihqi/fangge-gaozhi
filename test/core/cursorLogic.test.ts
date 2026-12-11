import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { layoutDocument } from '../../src/core/layoutEngine';
import {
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

  it('只有空白或换行的稿子也视作空稿', () => {
    assert.equal(insertTextAtOffset('\n', 0, '春', true).newText, '　　春\n');
    assert.equal(insertTextAtOffset('  ', 0, '春', true).newText, '　　春  ');
  });

  it('多行粘贴 / 以空白开头时不补', () => {
    assert.equal(insertTextAtOffset('', 0, '春\n夏', true).newText, '春\n夏');
    assert.equal(insertTextAtOffset('', 0, '　春', true).newText, '　春');
  });
});
