/**
 * 状态栏应该统计哪个文档。
 *
 * 只用 `window.activeTextEditor` 判断会出错：稿纸是自定义编辑器，没有 TextEditor，
 * 光标落到稿纸（比如点工具栏的横排按钮）时 activeTextEditor 可能被 VS Code 报成
 * 另一个普通文本编辑器，状态栏于是跳到那篇稿子的字数上——页面还是当前稿子。
 * 真机上复现过：竖排切横排，字数从 5,033 跳到另一篇的 144 万。
 *
 * 所以以「当前活动标签页」为准：
 * - 活动标签页是稿纸 → 只认稿纸自己的文档，别的编辑器变成 active 也不管；
 * - 活动标签页是其他自定义编辑器（设置页、图片预览等）→ 不显示；
 * - 活动标签页是普通文本编辑器 → 用它。
 *
 * 这里只做纯判断（不碰 vscode），便于脱离编辑器环境测试。
 */
export interface StatusTabSnapshot {
  /** 活动标签页是自定义编辑器时的 viewType；不是自定义编辑器则为 undefined */
  customViewType?: string;
  /** 活动标签页对应的 uri 字符串 */
  tabUri?: string;
  /** window.activeTextEditor 的 uri 字符串（自定义编辑器有焦点时通常为空） */
  activeTextEditorUri?: string;
}

export function pickStatusUri(
  snapshot: StatusTabSnapshot,
  gaozhiViewType: string
): string | undefined {
  if (snapshot.customViewType === gaozhiViewType) {
    return snapshot.tabUri;
  }
  if (snapshot.customViewType !== undefined) {
    return undefined;
  }
  // 普通文本标签优先用标签页自己的 uri：焦点移到终端/侧栏时 activeTextEditor 会变空，
  // 只靠它会误判成「没有文档」而把状态栏藏起来
  return snapshot.tabUri ?? snapshot.activeTextEditorUri;
}
