/**
 * package.json 的 contributes 与代码里实际注册/处理的内容对账。
 *
 * 为什么要有这条：1.0.0 起 package.json 里「用稿纸编辑器打开」的命令 ID 就是 `gaozhi.openAs方格稿纸`
 * （改名时被批量替换成了中文），代码里注册的却是 `gaozhi.openAsGaozhi`——命令面板里点它会报
 * 「command not found」。冒烟测试只数「注册了几个命令」，不核对 package.json 声明的 ID，一直没发现。
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as path from 'path';

const ROOT = path.resolve(__dirname, '..');
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf-8'));
const contributes = pkg.contributes;

function readAllSources(dir: string): string {
  let out = '';
  for (const name of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, name.name);
    if (name.isDirectory()) out += readAllSources(full);
    else if (name.name.endsWith('.ts')) out += fs.readFileSync(full, 'utf-8') + '\n';
  }
  return out;
}
const src = readAllSources(path.join(ROOT, 'src'));

const declared: string[] = contributes.commands.map((c: { command: string }) => c.command);
const registered = [...src.matchAll(/registerCommand\(\s*'([^']+)'/g)].map((m) => m[1]);

describe('package.json contributes 与代码对账', () => {
  it('每个声明的命令都在代码里注册过（否则命令面板里点了会报 command not found）', () => {
    const missing = declared.filter((id) => !registered.includes(id));
    assert.deepEqual(missing, []);
  });

  it('每个注册的命令都在 package.json 里声明过', () => {
    const undeclared = registered.filter((id) => !declared.includes(id));
    assert.deepEqual(undeclared, []);
  });

  it('命令 / 视图 / 编辑器类型的 ID 只含 ASCII（不是显示文字）', () => {
    const ids: string[] = [
      ...declared,
      ...Object.values(contributes.views as Record<string, Array<{ id: string }>>).flat().map((v) => v.id),
      ...(contributes.customEditors as Array<{ viewType: string }>).map((e) => e.viewType),
      ...(contributes.viewsContainers.activitybar as Array<{ id: string }>).map((v) => v.id),
    ];
    for (const id of ids) assert.match(id, /^[A-Za-z0-9._-]+$/, id);
  });

  it('菜单与快捷键引用的命令都已声明（VS Code 内置的 workbench.* 除外）', () => {
    const used: string[] = [];
    for (const items of Object.values(contributes.menus ?? {}) as Array<Array<{ command: string }>>) {
      for (const m of items) used.push(m.command);
    }
    for (const k of (contributes.keybindings ?? []) as Array<{ command: string }>) used.push(k.command);
    const bad = used.filter((id) => !declared.includes(id) && !id.startsWith('workbench.'));
    assert.deepEqual(bad, []);
  });

  it('customEditors 的 viewType 与代码里的 EDITOR_VIEW_TYPE 常量一致', () => {
    const m = /EDITOR_VIEW_TYPE\s*=\s*'([^']+)'/.exec(src);
    assert.ok(m, '找不到 EDITOR_VIEW_TYPE');
    assert.deepEqual(
      (contributes.customEditors as Array<{ viewType: string }>).map((e) => e.viewType),
      [m![1]]
    );
  });

  it('when 子句里用到的 gaozhi.* 上下文键，代码都 setContext 过', () => {
    const keys = new Set<string>();
    const walk = (o: unknown) => {
      if (Array.isArray(o)) o.forEach(walk);
      else if (o && typeof o === 'object') {
        for (const [k, v] of Object.entries(o)) {
          if (k === 'when' && typeof v === 'string') {
            // `view == gaozhi.manuscriptTree` 里的是视图 ID，不是上下文键
            for (const m of v.matchAll(/(?<!==\s)(?<!== )\bgaozhi\.[A-Za-z]+\b/g)) keys.add(m[0]);
          } else walk(v);
        }
      }
    };
    walk(contributes);
    const viewIds = new Set(Object.values(contributes.views as Record<string, Array<{ id: string }>>).flat().map((v) => v.id));
    const set = new Set([...src.matchAll(/'setContext',\s*'([^']+)'/g)].map((m) => m[1]));
    const missing = [...keys].filter((k) => !viewIds.has(k) && !set.has(k));
    assert.deepEqual(missing, []);
  });
});
