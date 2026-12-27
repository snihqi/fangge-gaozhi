/** 原稿树（自定义侧栏 WebviewView）宿主与页面共用的数据结构与消息类型。 */

export type ManuscriptTarget =
  | { kind: 'file'; relativePath: string }
  | { kind: 'folder'; folderPath: string };

export interface SidebarFileNode {
  kind: 'file';
  relPath: string;
  name: string;
  chars: number;
  tooltip: string;
}

export interface SidebarFolderNode {
  kind: 'folder';
  folderPath: string;
  name: string;
  fileCount: number;
  totalChars: number;
  tooltip: string;
  children: SidebarNode[];
}

export type SidebarNode = SidebarFileNode | SidebarFolderNode;

export interface SidebarSummary {
  count: number;
  chars: number;
  tooltip: string;
}

export interface SidebarSnapshot {
  summary: SidebarSummary;
  nodes: SidebarNode[];
}

export interface SidebarDragPayload {
  files: string[];
  folders: string[];
}

/** 拖放落点：目标文件/文件夹前面、后面，或移入文件夹内部 */
export type SidebarDropPosition = 'before' | 'after' | 'inside';

export type SidebarHostMessage =
  | { type: 'SNAPSHOT'; snapshot: SidebarSnapshot }
  | { type: 'SET_SELECTION'; selection: ManuscriptTarget[] }
  | { type: 'REVEAL_FILE'; relPath: string }
  | { type: 'COLLAPSE_ALL' };

export type SidebarWebviewMessage =
  | { type: 'READY' }
  | { type: 'SELECTION_CHANGED'; selection: ManuscriptTarget[] }
  | { type: 'COMMAND'; command: string; target: ManuscriptTarget; selection: ManuscriptTarget[] }
  | {
      type: 'DROP';
      target: ManuscriptTarget;
      position: SidebarDropPosition;
      payload: SidebarDragPayload;
    };
