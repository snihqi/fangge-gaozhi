export type ManuscriptBlock =
  | { kind: 'file'; rel: string }
  | { kind: 'folder'; dir: string; children: ManuscriptBlock[] };

export function folderParent(folderPath: string): string {
  const index = folderPath.lastIndexOf('/');
  return index < 0 ? '' : folderPath.slice(0, index);
}

/**
 * 按稿件顺序把当前目录拆成「文件块 / 文件夹块」的显示序列：
 * 根下的序章、后记保持它们在稿序里的位置，不会被统一推到卷后面；
 * 还没有章节的空文件夹按 dirOrder / 名字排在后面。
 */
export function buildManuscriptBlocks(
  files: readonly string[],
  allFolders: readonly string[] = [],
  dirOrder: readonly string[] = []
): ManuscriptBlock[] {
  const blocks: ManuscriptBlock[] = [];
  const childrenByFolder = new Map<string, ManuscriptBlock[]>([['', blocks]]);
  const ensureFolder = (dir: string): ManuscriptBlock[] => {
    const existing = childrenByFolder.get(dir);
    if (existing) return existing;
    const parent = ensureFolder(folderParent(dir));
    const children: ManuscriptBlock[] = [];
    childrenByFolder.set(dir, children);
    parent.push({ kind: 'folder', dir, children });
    return children;
  };

  for (const rel of files) {
    ensureFolder(folderParent(rel)).push({ kind: 'file', rel });
  }
  const rank = new Map<string, number>();
  dirOrder.forEach((dir, i) => {
    if (!rank.has(dir)) rank.set(dir, i);
  });
  const emptyFoldersByParent = new Map<string, string[]>();
  for (const dir of allFolders) {
    if (childrenByFolder.has(dir)) continue;
    const parent = folderParent(dir);
    const siblings = emptyFoldersByParent.get(parent);
    if (siblings) siblings.push(dir);
    else emptyFoldersByParent.set(parent, [dir]);
  }
  for (const siblings of emptyFoldersByParent.values()) {
    siblings.sort((a, b) =>
      (rank.get(a) ?? Number.MAX_SAFE_INTEGER) - (rank.get(b) ?? Number.MAX_SAFE_INTEGER) ||
      a.localeCompare(b, 'zh')
    );
  }
  const appendEmptyFolders = (dir: string, children: ManuscriptBlock[]): void => {
    for (const child of emptyFoldersByParent.get(dir) ?? []) {
      children.push({ kind: 'folder', dir: child, children: [] });
    }
    for (const block of children) {
      if (block.kind === 'folder') appendEmptyFolders(block.dir, block.children);
    }
  };
  appendEmptyFolders('', blocks);
  return blocks;
}

/** 展开原稿树的卷结构，供合并与导出按界面上的稿序取稿。 */
export function filesInTreeOrder(files: readonly string[]): string[] {
  const ordered: string[] = [];
  const visit = (blocks: readonly ManuscriptBlock[]): void => {
    for (const block of blocks) {
      if (block.kind === 'file') ordered.push(block.rel);
      else visit(block.children);
    }
  };
  visit(buildManuscriptBlocks(files));
  return ordered;
}
