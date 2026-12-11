import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { parse } from 'jsonc-parser';
import {
  enableGaozhiInFolder,
  syncGaozhiAssociations,
  disableGaozhiInFolder,
  isFolderGaozhiEnabled,
  getOrderedManuscriptFiles,
  moveManuscriptFileOrder,
} from '../../src/services/workspaceService';
import { generateManuscriptHtml } from '../../src/services/exportService';
import { DEFAULT_GAOZHI_CONFIG } from '../../src/core/theme';

describe('WorkspaceService (対象フォルダー限定の有効化・解除・順序管理)', () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gaozhi-test-'));
    fs.writeFileSync(path.join(tempDir, 'chapter1.txt'), '　第一章の本文です。', 'utf-8');
    fs.writeFileSync(path.join(tempDir, 'chapter2.md'), '　第二章の本文です。', 'utf-8');
    fs.writeFileSync(path.join(tempDir, 'README.md'), '# Ignored README', 'utf-8');
  });

  afterEach(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it('コメント付き設定と既存の関連付けを有効化・解除後も保持する', () => {
    const dir = path.join(tempDir, '.vscode');
    fs.mkdirSync(dir);
    const settingsPath = path.join(dir, 'settings.json');
    fs.writeFileSync(settingsPath, '{\n  // ユーザー設定\n  "editor.tabSize": 4,\n  "workbench.editorAssociations": { "*.txt": "other.editor", "*.log": "log.editor" },\n}');
    enableGaozhiInFolder(tempDir);
    const enabled = fs.readFileSync(settingsPath, 'utf-8');
    assert.ok(enabled.includes('// ユーザー設定'));
    assert.equal(parse(enabled)['workbench.editorAssociations']['*.txt'], 'gaozhi.editor');
    disableGaozhiInFolder(tempDir);
    const restored = fs.readFileSync(settingsPath, 'utf-8');
    assert.ok(restored.includes('// ユーザー設定'));
    assert.equal(parse(restored)['editor.tabSize'], 4);
    assert.deepEqual(parse(restored)['workbench.editorAssociations'], { '*.txt': 'other.editor', '*.log': 'log.editor' });
    assert.equal(isFolderGaozhiEnabled(tempDir), false);
  });

  it('不正な設定ファイルを上書きしない', () => {
    const dir = path.join(tempDir, '.vscode');
    fs.mkdirSync(dir);
    const settingsPath = path.join(dir, 'settings.json');
    const original = '{ "editor.tabSize": ';
    fs.writeFileSync(settingsPath, original);
    assert.throws(() => enableGaozhiInFolder(tempDir));
    assert.equal(fs.readFileSync(settingsPath, 'utf-8'), original);
  });

  it('初期状態では対象フォルダーは無効（他プロジェクト非干渉）である', () => {
    assert.equal(isFolderGaozhiEnabled(tempDir), false);
  });

  it('enableGaozhiInFolder 実行時のみ .vscode/settings.json と .gaozhi.json を構成し、解除で元に戻る', () => {
    enableGaozhiInFolder(tempDir);
    assert.equal(isFolderGaozhiEnabled(tempDir), true);

    const settingsPath = path.join(tempDir, '.vscode', 'settings.json');
    const settings = JSON.parse(fs.readFileSync(settingsPath, 'utf-8'));
    assert.equal(settings['gaozhi.enabled'], true);
    // 默认只接管 .txt；.md 交回普通编辑器
    assert.equal(settings['workbench.editorAssociations']['*.txt'], 'gaozhi.editor');
    assert.equal(settings['workbench.editorAssociations']['*.md'], undefined);

    // 未接管 .md 时，原稿列表只有 .txt
    const files = getOrderedManuscriptFiles(tempDir);
    assert.deepEqual(files, ['chapter1.txt']);

    // 开关打开后 .md 也接管，列表随之包含 .md
    enableGaozhiInFolder(tempDir, { includeMarkdown: true });
    const settings2 = JSON.parse(fs.readFileSync(settingsPath, 'utf-8'));
    assert.equal(settings2['workbench.editorAssociations']['*.md'], 'gaozhi.editor');
    assert.deepEqual(getOrderedManuscriptFiles(tempDir, true), ['chapter1.txt', 'chapter2.md']);

    // 再关掉：*.md 关联应被撤销
    assert.equal(syncGaozhiAssociations(tempDir, false), true);
    const settings3 = JSON.parse(fs.readFileSync(settingsPath, 'utf-8'));
    assert.equal(settings3['workbench.editorAssociations']['*.md'], undefined);

    // 順序の入れ替え検証（.md 接管时）
    enableGaozhiInFolder(tempDir, { includeMarkdown: true });
    const reordered = moveManuscriptFileOrder(tempDir, 'chapter2.md', 'up', true);
    assert.deepEqual(reordered, ['chapter2.md', 'chapter1.txt']);

    // 解除検証
    disableGaozhiInFolder(tempDir);
    assert.equal(isFolderGaozhiEnabled(tempDir), false);
  });
});

describe('ExportService（排版 HTML / PDF 打印导出）', () => {
  it('生成的 HTML 含标题、主题变量与行首禁则悬挂标记，且不再包含注音元素', () => {
    const twenty = '一二三四五六七八九十一二三四五六七八九十';
    const html = generateManuscriptHtml(
      '测试小说',
      `${twenty}。`,
      DEFAULT_GAOZHI_CONFIG
    );
    assert.ok(html.includes('测试小说'));
    assert.ok(html.includes('--gaozhi-grid-primary'));
    assert.ok(html.includes('class="gaozhi-hanging"'));
    assert.equal(html.includes('class="gaozhi-ruby"'), false);
    assert.equal(html.includes('gaozhi-bouten'), false);
    assert.ok(html.includes('打印 / 保存为 PDF'));
  });
});
