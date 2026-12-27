/**
 * Custom Text Editor Provider (原稿用紙カスタムエディタプロバイダー)
 */

import * as crypto from 'crypto';
import * as path from 'path';
import * as vscode from 'vscode';
import { computeMinimalEdit } from '../core/textDiff';
import { editAccepted, HostDocLike, HostEditPlan, isOwnChange, planHostEdit } from '../core/editSync';
import { toggleQuoteStyle } from '../core/quoteMapping';
import { toggleBlankLines, toggleParagraphIndent } from '../core/textTools';
import {
  GaozhiConfig,
  HostToWebviewMessage,
  sanitizeGaozhiConfig,
  StatsSnapshot,
  WebviewToHostMessage,
} from '../core/theme';
import { EDITOR_VIEW_TYPE } from '../services/workspaceService';

export function readGaozhiConfigFromVscode(): GaozhiConfig {
  const cfg = vscode.workspace.getConfiguration('gaozhi');
  // 設定値はワークスペースの settings.json から任意の値を書き込めるため、必ず正規化してから使う
  return sanitizeGaozhiConfig({
    enabled: cfg.get('enabled'),
    writingMode: cfg.get('writingMode'),
    gridColor: cfg.get('gridColor'),
    charsPerLine: cfg.get('charsPerLine'),
    linesPerPage: cfg.get('linesPerPage'),
    autoIndent: cfg.get('autoIndent'),
    highlightDialogue: cfg.get('highlightDialogue'),
    zoom: cfg.get('zoom'),
    pomodoroFocusMinutes: cfg.get('pomodoro.focusMinutes'),
    pomodoroBreakMinutes: cfg.get('pomodoro.breakMinutes'),
    bodyFont: cfg.get('bodyFont'),
  });
}

const WEBVIEW_CONFIG_KEYS: ReadonlyArray<keyof GaozhiConfig> = [
  'writingMode',
  'gridColor',
  'charsPerLine',
  'linesPerPage',
  'autoIndent',
  'highlightDialogue',
  'zoom',
  'pomodoroFocusMinutes',
  'pomodoroBreakMinutes',
  'bodyFont',
];

const CURSOR_POSITIONS_KEY = 'gaozhi.cursorPositions';
const MAX_CURSOR_POSITIONS = 200;

type CursorPositions = Record<string, { offset: number; at: number }>;

/** Webview 側は常に LF で扱い、CRLF 文書との間で改行コードを相互変換する */
function toWebviewText(document: vscode.TextDocument): string {
  const text = document.getText();
  return document.eol === vscode.EndOfLine.CRLF ? text.replace(/\r\n/g, '\n') : text;
}

/** vscode.TextDocument → 编辑同步协议用的最小文档视图（见 core/editSync.ts） */
function asHostDoc(document: vscode.TextDocument): HostDocLike {
  return {
    version: document.version,
    eolLength: document.eol === vscode.EndOfLine.CRLF ? 2 : 1,
    lineCount: document.lineCount,
    lineStartOffset: (line) => document.offsetAt(new vscode.Position(line, 0)),
    length: document.offsetAt(document.lineAt(document.lineCount - 1).range.end),
  };
}

async function applyTextTransform(document: vscode.TextDocument, nextText: string): Promise<void> {
  const current = document.getText();
  if (current === nextText) {
    return;
  }
  const diff = computeMinimalEdit(current, nextText);
  if (!diff) {
    return;
  }
  const edit = new vscode.WorkspaceEdit();
  edit.replace(
    document.uri,
    new vscode.Range(document.positionAt(diff.start), document.positionAt(diff.end)),
    diff.text
  );
  await vscode.workspace.applyEdit(edit);
}

export class GaozhiEditorProvider implements vscode.CustomTextEditorProvider {
  public static readonly viewType = EDITOR_VIEW_TYPE;
  private activeDocument: vscode.TextDocument | undefined;
  private activePanel: vscode.WebviewPanel | undefined;
  private readonly openDocuments = new Map<string, number>();
  private readonly panels = new Set<vscode.WebviewPanel>();
  /** 已经完成 HTML 初始化握手的稿纸；未就绪前投递的消息会丢 */
  private readonly readyPanels = new WeakSet<vscode.WebviewPanel>();
  /** 禅模式收起顶栏时记住状态：新打开的稿纸或重新加载 webview 也要保持收起 */
  private toolbarHidden = false;
  /** 到时提醒：稿纸不在活动标签时先存着，切回稿纸再显示（10 分钟内有效） */
  private pendingPomodoroNotice:
    | { next: 'focus' | 'break'; focusMinutes: number; breakMinutes: number; at: number }
    | undefined;
  /** 提醒清理代次：异步投递失败回来时若已被新操作清掉，就不再重新挂起 */
  private pomodoroNoticeEpoch = 0;
  private noticeDeliveryInFlight = false;

  /** 选区字数变化时通知外部（用于状态栏显示「选中 N 字」）；带文档 URI 防串稿 */
  public onSelectionStats?: (chars: number | null, docUri: string) => void;

  /** 活动稿纸标签变化时通知外部（切标签 / 切到别的编辑器）；参数是当前活动文档 */
  public onActiveDocumentChanged?: (document: vscode.TextDocument | undefined) => void;

  /** 用户点回稿纸编辑器（焦点回到页面） */
  public onEditorFocused?: () => void;

  /** webview 里按 Esc 要求退出禅模式并恢复顶栏 */
  public onExitZen?: () => void;

  /** 右键菜单「进入禅模式」 */
  public onEnterZen?: () => void;

  /** 当前页 / 总页数变化（来自正在显示的稿纸） */
  public onPageStatus?: (docUri: string, current: number, total: number) => void;

  /** 稿纸里的番茄钟提醒条点了「开始休息 / 开始专注」 */
  public onPomodoroStartNext?: () => void;

  constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly onDocumentUpdated: (doc: vscode.TextDocument) => void
  ) {}

  /** 現在フォーカスされている原稿用紙エディタの文書（無ければ undefined） */
  public getActiveDocument(): vscode.TextDocument | undefined {
    return this.activeDocument;
  }

  /** 原稿用紙エディタで開かれている文書か */
  public isOpenInGaozhi(document: vscode.TextDocument): boolean {
    return this.openDocuments.has(document.uri.toString());
  }

  public isToolbarHidden(): boolean {
    return this.toolbarHidden;
  }

  /** 禅模式切换时通知所有已打开的稿纸（包括后台保留的标签页） */
  public setToolbarHidden(hidden: boolean): void {
    this.toolbarHidden = hidden;
    for (const panel of this.panels) {
      void panel.webview.postMessage({ type: 'SET_TOOLBAR_HIDDEN', hidden });
    }
  }

  /** 状态栏的番茄钟点击后，把输入焦点还给当前稿纸（不抢查找条） */
  public focusActiveEditor(): void {
    if (this.activePanel?.active) {
      void this.activePanel.webview.postMessage({ type: 'FOCUS_EDITOR' });
    }
  }

  /** Cmd/Ctrl+F 被 VS Code 自带命令截获时，由宿主命令通知当前稿纸打开查找条 */
  public openFindInActivePanel(): boolean {
    const panel = this.activePanel;
    if (!panel?.active || !this.readyPanels.has(panel)) return false;
    void panel.webview.postMessage({ type: 'OPEN_FIND' });
    return true;
  }

  /** 点击状态栏字数统计：让当前就绪的活动稿纸弹出统计浮层；投递失败返回 false 走兜底 */
  public async showStatsPanel(stats: StatsSnapshot): Promise<boolean> {
    const panel = this.activePanel;
    if (!panel?.active || !this.readyPanels.has(panel)) return false;
    try {
      return await panel.webview.postMessage({ type: 'TOGGLE_STATS_PANEL', stats });
    } catch {
      return false;
    }
  }

  /** 切换稿件 / 状态栏就绪后，请当前稿纸上报一次页码 */
  public requestPageStatus(): void {
    if (this.activePanel?.active) {
      void this.activePanel.webview.postMessage({ type: 'REQUEST_PAGE_STATUS' });
    }
  }

  /** 番茄钟一轮结束：在当前稿纸顶部弹出提醒条；未展示成功则挂起，切回稿纸再补发 */
  public async notifyPomodoroFinished(
    next: 'focus' | 'break',
    focusMinutes: number,
    breakMinutes: number
  ): Promise<boolean> {
    const notice = { next, focusMinutes, breakMinutes, at: Date.now() };
    const epoch = this.pomodoroNoticeEpoch;
    const panel = this.activePanel;
    if (!panel?.active || !this.readyPanels.has(panel)) {
      this.pendingPomodoroNotice = notice;
      return false;
    }
    let delivered = false;
    try {
      delivered = await panel.webview.postMessage({
        type: 'POMODORO_FINISHED',
        next,
        focusMinutes,
        breakMinutes,
      });
    } catch {
      delivered = false;
    }
    if (this.pomodoroNoticeEpoch !== epoch) return false;
    if (delivered) {
      this.pendingPomodoroNotice = undefined;
      return true;
    }
    this.pendingPomodoroNotice = notice;
    return false;
  }

  /** 用户重新操作番茄钟后：清掉挂起提醒，并向所有就绪稿纸广播关闭提醒条（状态栏兜底由调用方清理） */
  public dismissPomodoroFeedback(): void {
    this.pomodoroNoticeEpoch++;
    this.pendingPomodoroNotice = undefined;
    for (const panel of this.panels) {
      if (!this.readyPanels.has(panel)) continue;
      try {
        void Promise.resolve(panel.webview.postMessage({ type: 'CLEAR_POMODORO_NOTICE' })).catch(
          () => undefined
        );
      } catch {
        // webview 已不可用时忽略，界面随之销毁
      }
    }
  }

  /** 切回稿纸 / 稿纸重新就绪时补发挂起的到时提醒；超过 10 分钟视为过期，投递成功才清 */
  private async deliverPendingPomodoroNotice(panel: vscode.WebviewPanel): Promise<void> {
    const notice = this.pendingPomodoroNotice;
    if (!notice || !panel.active || !this.readyPanels.has(panel) || this.noticeDeliveryInFlight) {
      return;
    }
    if (Date.now() - notice.at > 10 * 60_000) {
      this.pendingPomodoroNotice = undefined;
      return;
    }
    this.noticeDeliveryInFlight = true;
    let delivered = false;
    try {
      delivered = await panel.webview.postMessage({
        type: 'POMODORO_FINISHED',
        next: notice.next,
        focusMinutes: notice.focusMinutes,
        breakMinutes: notice.breakMinutes,
      });
    } catch {
      delivered = false;
    } finally {
      this.noticeDeliveryInFlight = false;
    }
    if (delivered && this.pendingPomodoroNotice === notice) {
      this.pendingPomodoroNotice = undefined;
    }
  }

  private readCursorOffset(document: vscode.TextDocument): number | undefined {
    const saved = this.context.globalState.get<CursorPositions>(CURSOR_POSITIONS_KEY, {})[document.uri.toString()];
    return saved && Number.isFinite(saved.offset) ? saved.offset : undefined;
  }

  /** 原稿ごとの最後のカーソル位置を保存する（最近使った MAX_CURSOR_POSITIONS 件だけ残す） */
  private saveCursorOffset(document: vscode.TextDocument, offset: number): void {
    if (!Number.isFinite(offset) || offset < 0) return;
    const positions = { ...this.context.globalState.get<CursorPositions>(CURSOR_POSITIONS_KEY, {}) };
    positions[document.uri.toString()] = { offset: Math.floor(offset), at: Date.now() };
    const kept = Object.entries(positions)
      .sort((a, b) => b[1].at - a[1].at)
      .slice(0, MAX_CURSOR_POSITIONS);
    void this.context.globalState.update(CURSOR_POSITIONS_KEY, Object.fromEntries(kept));
  }

  public async resolveCustomTextEditor(
    document: vscode.TextDocument,
    webviewPanel: vscode.WebviewPanel,
    _token: vscode.CancellationToken
  ): Promise<void> {
    const docKey = document.uri.toString();
    this.panels.add(webviewPanel);
    this.openDocuments.set(docKey, (this.openDocuments.get(docKey) ?? 0) + 1);
    if (webviewPanel.active) {
      this.activePanel = webviewPanel;
      this.activeDocument = document;
      this.onDocumentUpdated(document);
    }

    webviewPanel.webview.options = {
      enableScripts: true,
      localResourceRoots: [
        vscode.Uri.joinPath(this.context.extensionUri, 'dist'),
        vscode.Uri.joinPath(this.context.extensionUri, 'assets'),
      ],
    };

    webviewPanel.webview.html = this.getHtmlForWebview(webviewPanel.webview);

    /**
     * 最近一次由 webview 发起、尚未在改动事件里「认领」的编辑。
     * 对应的改动事件到达时认领并清空（不广播全文）；事件来得比 applyEdit 完成晚也能认出来。
     */
    let ownEdit: HostEditPlan | undefined;

    const postToWebview = (message: HostToWebviewMessage) => {
      void webviewPanel.webview.postMessage(message);
    };

    const msgSubscription = webviewPanel.webview.onDidReceiveMessage(
      async (msg: WebviewToHostMessage) => {
        if (!msg || typeof msg !== 'object') return;
        switch (msg.type) {
          case 'EDITOR_FOCUSED': {
            if (webviewPanel.active) this.onEditorFocused?.();
            break;
          }
          case 'READY': {
            this.readyPanels.add(webviewPanel);
            postToWebview({
              type: 'INIT_DOCUMENT',
              text: toWebviewText(document),
              config: readGaozhiConfigFromVscode(),
              version: document.version,
              fileName: path.basename(document.fileName),
              cursorOffset: this.readCursorOffset(document),
              toolbarHidden: this.toolbarHidden,
            });
            if (webviewPanel.active) void this.deliverPendingPomodoroNotice(webviewPanel);
            break;
          }
          case 'EDIT_TEXT': {
            if (!Number.isSafeInteger(msg.id)) return;
            // 按键路径：只收改动片段、只回版本号（不再整篇往返，见 core/editSync.ts）
            const plan = planHostEdit(asHostDoc(document), msg);
            let applied = false;
            if (plan) {
              ownEdit = plan;
              const edit = new vscode.WorkspaceEdit();
              edit.replace(
                document.uri,
                new vscode.Range(
                  document.positionAt(plan.rangeOffset),
                  document.positionAt(plan.rangeOffset + plan.rangeLength)
                ),
                plan.text
              );
              try {
                applied = await vscode.workspace.applyEdit(edit);
              } catch {
                // 仍回复编辑失败，让页面保全未同步的本地内容。
              }
            }
            if (plan && editAccepted(plan, applied, document.version)) {
              postToWebview({ type: 'EDIT_RESULT', id: msg.id, accepted: true, version: document.version });
            } else {
              // 规划了但没落地（applyEdit 失败、期间有别的改动）：这次规划不能留着，
              // 否则以后某次外部改动可能被误认成「自己刚发的」而不广播。
              if (ownEdit === plan) ownEdit = undefined;
              postToWebview({
                type: 'EDIT_RESULT',
                id: msg.id,
                accepted: false,
                version: document.version,
                text: toWebviewText(document),
              });
            }
            break;
          }
          case 'PRESERVE_CONFLICT': {
            if (typeof msg.text !== 'string') return;
            const recovered = await vscode.workspace.openTextDocument({ content: msg.text, language: document.languageId });
            await vscode.window.showTextDocument(recovered, { preview: false, viewColumn: vscode.ViewColumn.Beside });
            void vscode.window.showWarningMessage('稿件编辑发生冲突，未同步的内容已转移到新的未保存文档中，请确认后保存。');
            break;
          }
          case 'UPDATE_CONFIG': {
            if (!msg.partialConfig || typeof msg.partialConfig !== 'object' || Array.isArray(msg.partialConfig)) return;
            const cfg = vscode.workspace.getConfiguration('gaozhi');
            const target = vscode.workspace.workspaceFolders?.length
              ? vscode.ConfigurationTarget.Workspace
              : vscode.ConfigurationTarget.Global;
            const merged = sanitizeGaozhiConfig({ ...readGaozhiConfigFromVscode(), ...msg.partialConfig });
            try {
              for (const key of WEBVIEW_CONFIG_KEYS) {
                if (msg.partialConfig[key] !== undefined) {
                  await cfg.update(key, merged[key], target);
                }
              }
            } catch (err) {
              void vscode.window.showErrorMessage(`无法保存稿纸设置：${err instanceof Error ? err.message : String(err)}`);
            }
            break;
          }
          case 'CURSOR_CHANGED': {
            if (!Number.isSafeInteger(msg.offset) || msg.offset < 0) return;
            this.saveCursorOffset(document, msg.offset);
            break;
          }
          case 'SELECTION_STATS': {
            if (msg.chars !== null && (!Number.isSafeInteger(msg.chars) || msg.chars < 0)) return;
            if (webviewPanel.active) {
              this.onSelectionStats?.(msg.chars, document.uri.toString());
            }
            break;
          }
          case 'TOGGLE_QUOTES': {
            const result = toggleQuoteStyle(document.getText());
            if (result.changed === 0) {
              void vscode.window.showInformationMessage('这篇稿子里没有可转换的引号。');
              break;
            }
            await applyTextTransform(document, result.text);
            const label = result.direction === 'toCorner' ? '直角引号 「」『』' : '西式引号 “”‘’';
            void vscode.window.showInformationMessage(`已转换 ${result.changed} 处引号为${label}。`);
            break;
          }
          case 'TOGGLE_BLANK_LINES': {
            const result = toggleBlankLines(document.getText());
            if (result.action === 'none') {
              void vscode.window.showInformationMessage('稿子还是空的，没什么可整理。');
              break;
            }
            await applyTextTransform(document, result.text);
            void vscode.window.showInformationMessage(
              result.action === 'add'
                ? `已在 ${result.changed} 处段间加入空行。`
                : `已清除 ${result.changed} 处多余空行。`
            );
            break;
          }
          case 'TOGGLE_INDENT': {
            const result = toggleParagraphIndent(document.getText());
            if (result.action === 'none') {
              void vscode.window.showInformationMessage('稿子还是空的，没什么可整理。');
              break;
            }
            await applyTextTransform(document, result.text);
            void vscode.window.showInformationMessage(
              result.action === 'add'
                ? `已给 ${result.changed} 段补上首行缩进。`
                : `已清除 ${result.changed} 行的首行缩进。`
            );
            break;
          }
          case 'EXIT_ZEN': {
            this.onExitZen?.();
            break;
          }
          case 'ENTER_ZEN': {
            this.onEnterZen?.();
            break;
          }
          case 'ZEN_LAYOUT_CHANGED': {
            if (typeof msg.zen !== 'boolean') return;
            // 后台标签页的 webview 可能被压成 0 宽而误报 false，只认当前活动稿纸
            if (webviewPanel.active && this.toolbarHidden !== msg.zen) {
              this.setToolbarHidden(msg.zen);
            }
            break;
          }
          case 'PAGE_STATUS': {
            if (!Number.isSafeInteger(msg.current) || !Number.isSafeInteger(msg.total) ||
              msg.current < 1 || msg.current > msg.total) return;
            if (webviewPanel.active) {
              this.onPageStatus?.(document.uri.toString(), msg.current, msg.total);
            }
            break;
          }
          case 'POMODORO_START_NEXT': {
            if (webviewPanel.active) this.onPomodoroStartNext?.();
            break;
          }
          case 'COPY_TEXT': {
            if (typeof msg.text !== 'string' || (msg.requestId !== undefined && !Number.isSafeInteger(msg.requestId))) return;
            let ok = true;
            try {
              await vscode.env.clipboard.writeText(msg.text);
            } catch (err) {
              ok = false;
              void vscode.window.showErrorMessage(
                `无法写入剪贴板：${err instanceof Error ? err.message : String(err)}`
              );
            }
            if (msg.requestId !== undefined && msg.action === 'cut') {
              postToWebview({
                type: 'CLIPBOARD_RESULT',
                id: msg.requestId,
                ok,
                action: 'cut',
              });
            }
            break;
          }
          case 'REQUEST_PASTE': {
            if (msg.id !== undefined && !Number.isSafeInteger(msg.id)) return;
            try {
              const text = await vscode.env.clipboard.readText();
              postToWebview({ type: 'INSERT_PLAIN_TEXT', text, id: msg.id });
            } catch (err) {
              void vscode.window.showErrorMessage(`无法读取剪贴板：${err instanceof Error ? err.message : String(err)}`);
            }
            break;
          }
          case 'HISTORY_ACTION': {
            if (msg.action !== 'undo' && msg.action !== 'redo') return;
            void vscode.commands.executeCommand(msg.action).then(
              () => this.focusActiveEditor(),
              () => undefined
            );
            break;
          }
        }
      }
    );

    const changeDocSubscription = vscode.workspace.onDidChangeTextDocument(
      (e) => {
        if (e.document.uri.toString() !== document.uri.toString()) {
          return;
        }
        if (webviewPanel.active) this.onDocumentUpdated(document);
        if (e.contentChanges.length === 0) {
          return;
        }
        // 自己发起的编辑：认领后不再广播（原来每次按键都要 getText() 整篇来比对）
        if (ownEdit && isOwnChange(ownEdit, e.document.version, e.contentChanges)) {
          ownEdit = undefined;
          return;
        }
        postToWebview({
          type: 'DOCUMENT_CHANGED',
          text: toWebviewText(document),
          version: document.version,
        });
      }
    );

    const changeConfigSubscription =
      vscode.workspace.onDidChangeConfiguration((e) => {
        if (e.affectsConfiguration('gaozhi')) {
          postToWebview({
            type: 'CONFIG_CHANGED',
            config: readGaozhiConfigFromVscode(),
          });
          if (webviewPanel.active) this.onDocumentUpdated(document);
        }
      });

    const viewStateSubscription = webviewPanel.onDidChangeViewState(() => {
      if (webviewPanel.active) {
        this.activePanel = webviewPanel;
        this.activeDocument = document;
        this.onDocumentUpdated(document);
        this.onActiveDocumentChanged?.(document);
        void this.deliverPendingPomodoroNotice(webviewPanel);
      } else {
        if (this.activePanel === webviewPanel) {
          this.activePanel = undefined;
        }
        if (this.activeDocument === document) {
          this.activeDocument = undefined;
          this.onActiveDocumentChanged?.(undefined);
        }
      }
    });

    webviewPanel.onDidDispose(() => {
      this.panels.delete(webviewPanel);
      this.readyPanels.delete(webviewPanel);
      if (this.activePanel === webviewPanel) {
        this.activePanel = undefined;
      }
      if (this.activeDocument === document) {
        this.activeDocument = undefined;
      }
      const remaining = (this.openDocuments.get(docKey) ?? 1) - 1;
      if (remaining > 0) this.openDocuments.set(docKey, remaining);
      else this.openDocuments.delete(docKey);
      msgSubscription.dispose();
      changeDocSubscription.dispose();
      changeConfigSubscription.dispose();
      viewStateSubscription.dispose();
    });
  }

  private getHtmlForWebview(webview: vscode.Webview): string {
    return buildWebviewHtml(
      webview,
      this.context.extensionUri,
      'webview.js',
      '方格稿纸',
      readGaozhiConfigFromVscode()
    );
  }
}

/**
 * 原稿用紙 Webview 共通の HTML を生成する（nonce 付き CSP・外部通信なし）
 */
export function buildWebviewHtml(
  webview: vscode.Webview,
  extensionUri: vscode.Uri,
  scriptFile: string,
  title: string,
  initialConfig?: unknown
): string {
  const scriptUri = webview.asWebviewUri(vscode.Uri.joinPath(extensionUri, 'dist', scriptFile));
  const styleUri = webview.asWebviewUri(vscode.Uri.joinPath(extensionUri, 'dist', 'globalTheme.css'));
  // 内置字体（霞鹜文楷等宽 GB 全量字形，woff2）：没装该字体的机器上也能正常显示
  const fontUri = webview.asWebviewUri(
    vscode.Uri.joinPath(extensionUri, 'assets', 'fonts', 'gaozhi-wenkai-mono-gb.woff2')
  );
  // 正文字体（手写体，可选）：缺失字形自动回落到上面的霞鹜文楷
  const lakeusFontUri = webview.asWebviewUri(
    vscode.Uri.joinPath(extensionUri, 'assets', 'fonts', 'lakeus-851.woff2')
  );
  const nonce = crypto.randomBytes(16).toString('base64');
  // 当前正文字体：湖星/霞鹜。只给它 preload + font-display:block，
  // 避免「先用回退字形画出来，再换成目标字体」的闪烁；其余字体保持 swap 不阻塞。
  const activeBodyFont =
    (initialConfig as { bodyFont?: string } | undefined)?.bodyFont === 'lakeus' ? 'lakeus' : 'wenkai';
  const activeFontUri = activeBodyFont === 'lakeus' ? lakeusFontUri : fontUri;
  // 注入首帧配置：转义 < 防止提前闭合 script 标签
  const initialConfigJson = JSON.stringify(initialConfig ?? null).replace(/</g, '\\u003c');
  const safeTitle = title.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8" />
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}'; font-src ${webview.cspSource};" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <link rel="preload" as="font" type="font/woff2" href="${activeFontUri}" crossorigin />
  <style nonce="${nonce}">
    @font-face {
      font-family: 'Gaozhi Lakeus 851';
      src: url('${lakeusFontUri}') format('woff2');
      font-weight: 400;
      font-style: normal;
      font-display: ${activeBodyFont === 'lakeus' ? 'block' : 'swap'};
    }
    @font-face {
      font-family: 'Gaozhi WenKai Mono';
      src: url('${fontUri}') format('woff2');
      font-weight: 400;
      font-style: normal;
      font-display: ${activeBodyFont === 'wenkai' ? 'block' : 'swap'};
    }
  </style>
  <link rel="stylesheet" href="${styleUri}" />
  <title>${safeTitle}</title>
</head>
<body>
  <div id="gaozhi-root" class="gaozhi-app"></div>
  <script nonce="${nonce}">window.__gaozhiInitialConfig = ${initialConfigJson};</script>
  <script nonce="${nonce}" src="${scriptUri}"></script>
</body>
</html>`;
}
