# 方格稿纸 — 写作用的稿纸编辑器 for VS Code

在 VS Code 里铺开稿纸格子直接写作。竖排或横排、中文标点禁则、首行缩进两格、字数与页数统计、排版 HTML 输出。只对指定的写作文件夹生效，不影响其他项目。

![稿纸编辑器竖排界面](assets/editor-preview.png)

画面示例文本：鲁迅《故乡》。

## 主要功能

1. **稿纸格子输入（竖排／横排）**
   20×20＝400 字／页，未写到的格子也会绘制；「柱」显示文件名与页码。工具栏切换竖排/横排，竖排下句读对齐格心、引号方向正确、破折号转竖线。

2. **仅对指定文件夹生效**
   执行「将此文件夹启用为写作项目」后，该文件夹内的 `.txt`、`.md` 才用稿纸打开。

3. **中文排版规则**
   行末开引号、开括号推到下一行；行首句读、闭引号拉回上一行。回车自动插入两个全角空格。
   「整理」菜单提供引号互转、段间空行、首行缩进，均为开关式，再点一次还原。

4. **版面可调**
   每行字数、每页行数、四套格线配色（暖沙／竹影／枫笺／夜墨）；缩放可选「适应窗口」或 100%–200%。

5. **字数与页数**
   状态栏常显字数与 400 字页数；侧栏原稿树调整章节顺序并汇总全书字数。

6. **写作计时**
   工具栏右侧显示当前时间与番茄钟（默认 25 分钟专注、5 分钟休息，可设置）。点一下开始或暂停，右键重置。

7. **长文导航**
   滚动条常显；`PageUp`/`PageDown` 整页翻，`Cmd+Home`/`Cmd+End` 跳首尾。

8. **排版输出（内嵌字体）**
   单篇或合并全书导出排版 HTML，可直接打印或存为 PDF。HTML 里**内嵌霞鹜文楷**，读者机器没装该字体也不会退回宋体（文件因此约 10MB，可用 `gaozhi.exportEmbedFont` 关闭）。

## 快速开始

1. 用 VS Code 打开写作文件夹。
2. `Cmd+Shift+P`，输入 **Gaozhi** 或 **方格稿纸**，执行「将此文件夹启用为写作项目」。
3. 打开该文件夹内的 `.txt` 或 `.md`，稿纸自动出现。
4. 停用：执行「取消写作项目设置」。

## 设置

| 设置项 | 说明 | 默认值 |
| :--- | :--- | :--- |
| `gaozhi.enabled` | 是否在此工作区启用稿纸模式 | `false` |
| `gaozhi.writingMode` | 稿纸的书写方向 | `horizontal-tb` |
| `gaozhi.gridColor` | 稿纸配色方案：暖沙 / 竹影 / 枫笺 / 夜墨 | `solarized` |
| `gaozhi.charsPerLine` | 每行的格数（字数） | `20` |
| `gaozhi.linesPerPage` | 每页的行数 | `20` |
| `gaozhi.autoIndent` | 段落换行（Enter）时是否自动在行首插入两个全角空格（首行缩进两格） | `true` |
| `gaozhi.exportEmbedFont` | 导出 HTML 时内嵌霞鹜文楷（+约 10MB） | `true` |
| `gaozhi.includeMarkdown` | Markdown（.md）是否也用稿纸打开。默认开启；关闭后只有 .txt 由稿纸接管，.md 用普通编辑器。 | `true` |
| `gaozhi.zoom` | 稿纸页面缩放倍率（只放大显示，不影响导出与字数统计） | `1` |
| `gaozhi.bodyFont` | 正文字体：霞鹜文楷（默认）/ 远星夜行（缺字自动回落到霞鹜） | `wenkai` |
| `gaozhi.pomodoro.focusMinutes` | 番茄钟：专注时长（分钟） | `25` |
| `gaozhi.pomodoro.breakMinutes` | 番茄钟：休息时长（分钟） | `5` |
| `gaozhi.highlightDialogue` | 是否给引号内的对话（“…” / 「…」）另行着色（中文版默认关闭：对话与正文统一用墨蓝色，不区分） | `false` |
| `gaozhi.backup.enabled` | 是否将编辑中的稿件（稿纸编辑器打开的文档，以及写作项目内的 .txt / .md）自动备份到扩展专用存储区。不会在项目文件夹内创建文件。 | `true` |
| `gaozhi.backup.intervalMinutes` | 创建新备份版本的间隔（分钟）。间隔内的编辑会覆盖最新版本，输入后约 1.5 秒保存。 | `5` |
| `gaozhi.backup.maxSnapshots` | 每个文件保留的备份版本数，超出后从最旧的开始删除。 | `50` |

## 字体

| 工具栏名称 | 字体 | 来源 | 授权 | 字形 |
| :--- | :--- | :--- | :--- | :--- |
| 霞鹜文楷（默认） | 霞鹜文楷等宽 GB | [lxgw/LxgwWenKai](https://github.com/lxgw/LxgwWenKai) | SIL OFL 1.1 | 46,946 |
| 远星夜行 | 851遠星夜行手寫體 | Lakejason0，[猫啃网发布](https://www.maoken.com/freefonts/27883.html) | 851 系列条款 | 34,332 |

两款均覆盖 GBK 全部 20,902 个汉字，缺字回落到霞鹜；字体随扩展打包，无需系统安装。「柱」上的文件名与页码固定用霞鹜。

## 许可

MIT License。基于 [moha358/genkou_sheet](https://github.com/moha358/genkou_sheet)（MIT）修改，上游版权与许可见 [LICENSE](LICENSE)。

`assets/fonts/` 下的两款字体**不属于上述 MIT 授权范围**，各自遵循原许可：霞鹜文楷为 SIL OFL 1.1，远星夜行为 851 系列条款，
详见同目录的 `LICENSE-OFL-LXGWWenKai.txt` 与 `NOTICE-851Lakeus.txt`。字体随扩展分发，请勿单独提取转售。
