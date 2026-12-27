/**
 * Global Theme Management & Configuration Types
 * すべての色・フォント・余白・サイズ・角丸・影をこのファイルと globalTheme.css で一元管理する。
 */

export type WritingMode = 'vertical-rl' | 'horizontal-tb';
export type GridColorTheme = 'green' | 'red' | 'solarized' | 'dark';
export type BodyFont = 'wenkai' | 'lakeus';

/** 正文字体栈：手写体优先时会逐字回落到霞鹜，缺字不会出现方框 */
export const BODY_FONT_STACKS: Record<BodyFont, string> = {
  // 霞鹜文楷等宽 GB（默认；界面与版心固定用它）
  wenkai:
    '"Gaozhi WenKai Mono", "LXGW WenKai Mono GB", "霞鹜文楷等宽 GB", "LXGW WenKai GB", "Kaiti SC", "STKaiti", "Songti SC", "Noto Serif CJK SC", "SimSun", serif',
  // 851 遠星夜行手寫體（851 系列条款：可商用、可嵌入）
  lakeus:
    '"Gaozhi Lakeus 851", "Gaozhi WenKai Mono", "LXGW WenKai Mono GB", "Kaiti SC", serif',
};

const BODY_FONTS = ['wenkai', 'lakeus'] as const;

function isBodyFont(value: unknown): value is BodyFont {
  return typeof value === 'string' && (BODY_FONTS as readonly string[]).includes(value);
}

export interface GaozhiConfig {
  enabled: boolean;
  writingMode: WritingMode;
  gridColor: GridColorTheme;
  charsPerLine: number;
  linesPerPage: number;
  autoIndent: boolean;
  highlightDialogue: boolean;
  /** 稿纸页面的缩放倍率（1 = 100%） */
  zoom: number;
  /** 番茄钟：专注时长（分钟） */
  pomodoroFocusMinutes: number;
  /** 番茄钟：休息时长（分钟） */
  pomodoroBreakMinutes: number;
  /** 正文字体 */
  bodyFont: BodyFont;
}

export const DEFAULT_GAOZHI_CONFIG: GaozhiConfig = {
  enabled: false,
  // 默认横排：新建 txt / md 打开就是横版，需要竖排时在工具栏切一次（会被记住）
  writingMode: 'horizontal-tb',
  gridColor: 'solarized',
  charsPerLine: 20,
  linesPerPage: 20,
  autoIndent: true,
  highlightDialogue: false,
  zoom: 1,
  pomodoroFocusMinutes: 25,
  pomodoroBreakMinutes: 5,
  bodyFont: 'wenkai',
};

export const CHARS_PER_LINE_RANGE = { min: 5, max: 100 } as const;
export const ZOOM_RANGE = { min: 1, max: 2 } as const;
export const POMODORO_FOCUS_RANGE = { min: 1, max: 180 } as const;
export const POMODORO_BREAK_RANGE = { min: 1, max: 60 } as const;
export const LINES_PER_PAGE_RANGE = { min: 4, max: 100 } as const;

/** 缩放倍率：非法值回落默认值，超范围夹到 [1, 2] */
function clampZoom(value: unknown, fallback: number): number {
  const n = typeof value === 'number' && Number.isFinite(value) ? value : fallback;
  // 0 表示「适应窗口」，由 webview 按视口高度实时计算倍率
  if (n === 0) {
    return 0;
  }
  return Math.max(ZOOM_RANGE.min, Math.min(ZOOM_RANGE.max, Math.round(n * 100) / 100));
}

function clampInt(value: unknown, range: { min: number; max: number }, fallback: number): number {
  const n = typeof value === 'number' && Number.isFinite(value) ? Math.floor(value) : fallback;
  return Math.max(range.min, Math.min(range.max, n));
}

/**
 * ワークスペース設定など信頼できない入力を、許可された値だけを持つ GaozhiConfig に正規化する。
 * 範囲外・型違いの値は既定値（数値は範囲内へ丸め）に置き換える。
 */
export function sanitizeGaozhiConfig(input: Partial<Record<keyof GaozhiConfig, unknown>>): GaozhiConfig {
  const d = DEFAULT_GAOZHI_CONFIG;
  const bool = (v: unknown, fallback: boolean) => (typeof v === 'boolean' ? v : fallback);
  return {
    enabled: bool(input.enabled, d.enabled),
    writingMode: input.writingMode === 'horizontal-tb' || input.writingMode === 'vertical-rl' ? input.writingMode : d.writingMode,
    gridColor:
      input.gridColor === 'green' ||
      input.gridColor === 'red' ||
      input.gridColor === 'solarized' ||
      input.gridColor === 'dark'
        ? input.gridColor
        : d.gridColor,
    charsPerLine: clampInt(input.charsPerLine, CHARS_PER_LINE_RANGE, d.charsPerLine),
    linesPerPage: clampInt(input.linesPerPage, LINES_PER_PAGE_RANGE, d.linesPerPage),
    autoIndent: bool(input.autoIndent, d.autoIndent),
    highlightDialogue: bool(input.highlightDialogue, d.highlightDialogue),
    zoom: clampZoom(input.zoom, d.zoom),
    pomodoroFocusMinutes: clampInt(input.pomodoroFocusMinutes, POMODORO_FOCUS_RANGE, d.pomodoroFocusMinutes),
    pomodoroBreakMinutes: clampInt(input.pomodoroBreakMinutes, POMODORO_BREAK_RANGE, d.pomodoroBreakMinutes),
    bodyFont: isBodyFont(input.bodyFont) ? input.bodyFont : d.bodyFont,
  };
}

export interface ColorPaletteTokens {
  paperBg: string;
  canvasBg: string;
  gridPrimary: string;
  gridSub: string;
  textMain: string;
  textDialogue: string;
  textMuted: string;
  cursorBg: string;
  cursorBorder: string;
  activeCellBg: string;
  toolbarBg: string;
  toolbarBorder: string;
  accentColor: string;
  diffChangedBg: string;
}

export interface TypographyTokens {
  uiFontFamily: string;
  cellFontSize: string;
  toolbarFontSize: string;
  fontWeightBold: string;
}

export interface SpacingAndGridTokens {
  cellSize: string;
  rubyGap: string;
  hashiraWidth: string;
  pagePadding: string;
  pageGap: string;
  toolbarHeight: string;
  spacingXs: string;
  spacingSm: string;
  spacingMd: string;
  spacingLg: string;
}

export interface ShapeAndShadowTokens {
  borderRadiusSm: string;
  borderRadiusMd: string;
  pageShadow: string;
  outerBorderWidth: string;
  innerBorderWidth: string;
}

export const COLOR_PALETTES: Record<GridColorTheme, ColorPaletteTokens> = {
  green: {
    // 竹影：豆绿纸 #cbe4c7 + 浅豆绿画布 #d3e7d4 + 赭红线格
    paperBg: '#cbe4c7',
    canvasBg: '#d3e7d4',
    gridPrimary: '#b3c6a2',
    gridSub: '#c6d5b8',
    textMain: '#2e3b32',
    textDialogue: '#2e3b32',
    textMuted: '#6b8266',
    cursorBg: 'rgba(120, 155, 105, 0.22)',
    cursorBorder: '#7d9a72',
    activeCellBg: 'rgba(120, 155, 105, 0.13)',
    toolbarBg: '#dcebd8',
    toolbarBorder: '#c2d5bb',
    accentColor: '#5f7f56',
    diffChangedBg: 'rgba(214, 158, 46, 0.24)',
  },
  red: {
    // 枫笺：暖米纸 #f2ecdd + 画布 #ece5d6（纸/画布 1.06，融合但有阴影分层）
    paperBg: '#f2ecdd',
    canvasBg: '#ece5d6',
    gridPrimary: '#c58a7b',
    gridSub: '#ddb9ae',
    textMain: '#463a2e',
    textDialogue: '#463a2e',
    textMuted: '#86705f',
    cursorBg: 'rgba(197, 138, 123, 0.20)',
    cursorBorder: '#a96755',
    activeCellBg: 'rgba(197, 138, 123, 0.12)',
    toolbarBg: '#ece6d8',
    toolbarBorder: '#d8c9b2',
    accentColor: '#a2614f',
    diffChangedBg: 'rgba(214, 158, 46, 0.22)',
  },

  solarized: {
    // 暖沙（Solarized Light 基调）：纸 #FDF6E3 / 画布 #EEE8D5 / 字 #586E75（对比度 5.0，满足 AA）
    paperBg: '#FDF6E3',
    canvasBg: '#EEE8D5',
    gridPrimary: '#CDD5CE',
    gridSub: '#DCE3DE',
    textMain: '#586E75',
    textDialogue: '#586E75',
    textMuted: '#93A1A1',
    cursorBg: 'rgba(101, 123, 131, 0.18)',
    cursorBorder: '#657B83',
    activeCellBg: 'rgba(101, 123, 131, 0.10)',
    toolbarBg: '#EEE8D5',
    toolbarBorder: '#DDD6C1',
    accentColor: '#268BD2',
    diffChangedBg: 'rgba(203, 75, 22, 0.16)',
  },

  dark: {
    // 夜墨：纸面 #1e2022，格线刻意压低（主格 2.06、副格 1.44，与亮色的 1.39 同一量级），
    // 深色底上密集格线才不会"一片白栅栏"；正文 8.8:1，够清楚但不刺眼。
    paperBg: '#1e2022',
    canvasBg: '#141617',
    gridPrimary: '#4a525b',
    gridSub: '#343b43',
    textMain: '#b9bfc7',
    textDialogue: '#c9bda7',
    textMuted: '#6f777f',
    cursorBg: 'rgba(150, 158, 168, 0.20)',
    cursorBorder: '#78838d',
    activeCellBg: 'rgba(150, 158, 168, 0.10)',
    toolbarBg: '#191c1e',
    toolbarBorder: '#2a3034',
    accentColor: '#6f7d8a',
    diffChangedBg: 'rgba(200, 160, 80, 0.18)',
  },
};

/** 配色方案的名字（不给用户看色号，只用名字） */
export const GRID_COLOR_NAMES: Record<GridColorTheme, string> = {
  solarized: '暖沙',
  green: '竹影',
  red: '枫笺',
  dark: '夜墨',
};

export const TYPOGRAPHY_TOKENS: TypographyTokens = {
  uiFontFamily: '-apple-system, BlinkMacSystemFont, "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", "Noto Sans CJK SC", "Segoe UI", sans-serif',
  cellFontSize: '18px',
  toolbarFontSize: '12px',
  fontWeightBold: '600',
};

export const SPACING_AND_GRID_TOKENS: SpacingAndGridTokens = {
  cellSize: '30px',
  rubyGap: '13px',
  hashiraWidth: '28px',
  pagePadding: '34px',
  pageGap: '32px',
  toolbarHeight: '42px',
  spacingXs: '4px',
  spacingSm: '8px',
  spacingMd: '12px',
  spacingLg: '20px',
};

export const SHAPE_AND_SHADOW_TOKENS: ShapeAndShadowTokens = {
  borderRadiusSm: '4px',
  borderRadiusMd: '6px',
  pageShadow: '0 4px 18px rgba(0, 0, 0, 0.12)',
  outerBorderWidth: '2px',
  innerBorderWidth: '1px',
};

/**
 * 指定されたテーマと設定から CSS カスタムプロパティ宣言文字列を生成する
 */
/** 把 "30px" 这类尺寸按缩放倍率换算 */
function scalePx(value: string, factor: number): string {
  const n = parseFloat(value);
  if (!Number.isFinite(n)) {
    return value;
  }
  return `${Math.round(n * factor * 100) / 100}px`;
}

export function buildCssVariables(config: GaozhiConfig): string {
  const palette = COLOR_PALETTES[config.gridColor] ?? COLOR_PALETTES.solarized;
  const zoom = config.zoom ?? 1;
  const px = (value: string) => scalePx(value, zoom);
  return [
    `--gaozhi-paper-bg: ${palette.paperBg};`,
    `--gaozhi-canvas-bg: ${palette.canvasBg};`,
    `--gaozhi-grid-primary: ${palette.gridPrimary};`,
    `--gaozhi-grid-sub: ${palette.gridSub};`,
    `--gaozhi-text-main: ${palette.textMain};`,
    `--gaozhi-text-dialogue: ${palette.textDialogue};`,
    `--gaozhi-text-muted: ${palette.textMuted};`,
    `--gaozhi-cursor-bg: ${palette.cursorBg};`,
    `--gaozhi-cursor-border: ${palette.cursorBorder};`,
    `--gaozhi-active-cell-bg: ${palette.activeCellBg};`,
    `--gaozhi-toolbar-bg: ${palette.toolbarBg};`,
    `--gaozhi-toolbar-border: ${palette.toolbarBorder};`,
    `--gaozhi-accent-color: ${palette.accentColor};`,
    `--gaozhi-diff-changed-bg: ${palette.diffChangedBg};`,
    `--gaozhi-font-family: ${BODY_FONT_STACKS[config.bodyFont ?? 'wenkai']};`,
    `--gaozhi-font-wenkai: ${BODY_FONT_STACKS.wenkai};`,
    `--gaozhi-ui-font-family: ${TYPOGRAPHY_TOKENS.uiFontFamily};`,
    `--gaozhi-cell-font-size: ${px(TYPOGRAPHY_TOKENS.cellFontSize)};`,
    `--gaozhi-toolbar-font-size: ${TYPOGRAPHY_TOKENS.toolbarFontSize};`,
    `--gaozhi-font-weight-bold: ${TYPOGRAPHY_TOKENS.fontWeightBold};`,
    `--gaozhi-cell-size: ${px(SPACING_AND_GRID_TOKENS.cellSize)};`,
    `--gaozhi-ruby-gap: ${px(SPACING_AND_GRID_TOKENS.rubyGap)};`,
    `--gaozhi-hashira-width: ${px(SPACING_AND_GRID_TOKENS.hashiraWidth)};`,
    `--gaozhi-page-padding: ${px(SPACING_AND_GRID_TOKENS.pagePadding)};`,
    `--gaozhi-page-gap: ${px(SPACING_AND_GRID_TOKENS.pageGap)};`,
    `--gaozhi-toolbar-height: ${SPACING_AND_GRID_TOKENS.toolbarHeight};`,
    `--gaozhi-spacing-xs: ${SPACING_AND_GRID_TOKENS.spacingXs};`,
    `--gaozhi-spacing-sm: ${SPACING_AND_GRID_TOKENS.spacingSm};`,
    `--gaozhi-spacing-md: ${SPACING_AND_GRID_TOKENS.spacingMd};`,
    `--gaozhi-spacing-lg: ${SPACING_AND_GRID_TOKENS.spacingLg};`,
    `--gaozhi-border-radius-sm: ${SHAPE_AND_SHADOW_TOKENS.borderRadiusSm};`,
    `--gaozhi-border-radius-md: ${SHAPE_AND_SHADOW_TOKENS.borderRadiusMd};`,
    `--gaozhi-page-shadow: ${SHAPE_AND_SHADOW_TOKENS.pageShadow};`,
    `--gaozhi-outer-border-width: ${SHAPE_AND_SHADOW_TOKENS.outerBorderWidth};`,
    `--gaozhi-inner-border-width: ${SHAPE_AND_SHADOW_TOKENS.innerBorderWidth};`,
  ].join('\n');
}

/**
 * Host ⇔ Webview メッセージングプロトコル
 */
export interface StatsSnapshot {
  effectiveChars: number;
  sheets400: number;
  layoutLines: number;
  selectionChars: number | null;
}

export type HostToWebviewMessage =
  | {
      type: 'INIT_DOCUMENT';
      text: string;
      config: GaozhiConfig;
      version: number;
      fileName: string;
      /** 前回閉じた時のカーソル位置（LF 基準の文字オフセット） */
      cursorOffset?: number;
      /** 禅模式（或手动收起顶栏）时为 true */
      toolbarHidden?: boolean;
    }
  | {
      type: 'DOCUMENT_CHANGED';
      text: string;
      version: number;
    }
  /**
   * 对 EDIT_TEXT（id 相同）的答复。接受时不带全文（按键路径上不再回传整篇）；
   * 拒绝时附带宿主全文，webview 据此走冲突保全。
   */
  | { type: 'EDIT_RESULT'; id: number; version: number; accepted: boolean; text?: string }
  | {
      type: 'CONFIG_CHANGED';
      config: GaozhiConfig;
    }
  | { type: 'SET_TOOLBAR_HIDDEN'; hidden: boolean }
  | { type: 'FOCUS_EDITOR' }
  | { type: 'OPEN_FIND' }
  | { type: 'TOGGLE_STATS_PANEL'; stats: StatsSnapshot }
  | { type: 'REQUEST_PAGE_STATUS' }
  | { type: 'POMODORO_FINISHED'; next: 'focus' | 'break'; focusMinutes: number; breakMinutes: number }
  | { type: 'CLEAR_POMODORO_NOTICE' }
  /** 宿主读到剪贴板后回传给 webview；id 对应请求的原光标/选区位置 */
  | { type: 'INSERT_PLAIN_TEXT'; text: string; id?: number }
  /** 菜单剪切：宿主确认写入剪贴板成功后才允许删除选区 */
  | { type: 'CLIPBOARD_RESULT'; id: number; ok: boolean; action: 'copy' | 'cut' };

export type WebviewToHostMessage =
  | { type: 'READY' }
  | { type: 'EDITOR_FOCUSED' }
  | {
      /** 相对「宿主在 version 时的文本」的一次替换，LF 坐标（见 core/editSync.ts） */
      type: 'EDIT_TEXT';
      id: number;
      version: number;
      start: number;
      end: number;
      text: string;
    }
  | { type: 'PRESERVE_CONFLICT'; text: string }
  | {
      type: 'UPDATE_CONFIG';
      partialConfig: Partial<GaozhiConfig>;
    }
  | { type: 'CURSOR_CHANGED'; offset: number }
  | { type: 'SELECTION_STATS'; chars: number | null }
  | { type: 'TOGGLE_QUOTES' }
  | { type: 'TOGGLE_BLANK_LINES' }
  | { type: 'TOGGLE_INDENT' }
  | { type: 'EXIT_ZEN' }
  | { type: 'ENTER_ZEN' }
  | { type: 'ZEN_LAYOUT_CHANGED'; zen: boolean }
  | { type: 'COPY_TEXT'; text: string; requestId?: number; action?: 'copy' | 'cut' }
  | { type: 'REQUEST_PASTE'; id?: number }
  | { type: 'HISTORY_ACTION'; action: 'undo' | 'redo' }
  | { type: 'PAGE_STATUS'; current: number; total: number }
  | { type: 'POMODORO_START_NEXT' };

/**
 * 比較画面（原稿用紙2枚の並列表示） Host ⇔ Webview メッセージングプロトコル
 */
export interface ComparePaneData {
  /** 見出し（例: 「バックアップ」「現在の原稿」） */
  label: string;
  /** 補足（例: バックアップの日時） */
  detail: string;
  text: string;
  /** 「こちらを採用」ボタンの文言 */
  adoptLabel: string;
}

export type CompareHostToWebviewMessage = {
  type: 'INIT_COMPARE';
  config: GaozhiConfig;
  fileName: string;
  left: ComparePaneData;
  right: ComparePaneData;
};

export type CompareWebviewToHostMessage =
  | { type: 'COMPARE_READY' }
  | { type: 'ADOPT'; side: 'left' | 'right' };
