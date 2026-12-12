import { basename, join } from 'node:path';
import * as vscode from 'vscode';
import { Change, Commit, Stash, commitChanges, listStashes, stashChanges } from './git';

export const stashesViewId = 'gitmonocle.stashes';
export const commitViewId = 'gitmonocle.commitDetails';
export const openDiffCommand = 'gitmonocle.openDiff';

interface RepositoryNode {
  kind: 'repository';
  id: string;
  root: string;
  children: StashNode[];
}

export interface StashNode {
  kind: 'stash';
  id: string;
  stash: Stash;
  changes?: Promise<Change[]>;
  folderRevision: number;
}

interface CommitNode {
  kind: 'commit';
  id: string;
  commit: Commit;
  changes: Change[];
  folderRevision: number;
}

export interface FolderNode {
  kind: 'folder';
  id: string;
  path: string;
  stash?: Stash;
  children: PathNode[];
}

export interface FileNode {
  kind: 'file';
  id: string;
  root: string;
  change: Change;
  stash?: Stash;
  baseLabel: string;
  resultLabel: string;
}

type PathNode = FolderNode | FileNode;
type Node = RepositoryNode | StashNode | CommitNode | PathNode;

function fileTree(node: StashNode | CommitNode, changes: Change[]): PathNode[] {
  const { id, folderRevision } = node;
  const stash = node.kind === 'stash' ? node.stash : undefined;
  const root = node.kind === 'stash' ? node.stash.root : node.commit.root;
  const baseLabel = node.kind === 'stash' ? 'Stash Base' : node.commit.parent?.slice(0, 8) ?? 'Empty Tree';
  const resultLabel = node.kind === 'stash' ? node.stash.selector : node.commit.hash.slice(0, 8);
  const tree: PathNode[] = [];
  const folders = new Map<string, FolderNode>();
  const folderId = folderRevision ? JSON.stringify([id, folderRevision]) : id;
  for (const change of changes) {
    const segments = change.path.split('/');
    const name = segments.pop()!;
    let children = tree;
    let path = '';
    for (const segment of segments) {
      path = path ? `${path}/${segment}` : segment;
      let folder = folders.get(path);
      if (!folder) {
        folder = { kind: 'folder', id: JSON.stringify([folderId, 'folder', path]), path, stash, children: [] };
        folders.set(path, folder);
        children.push(folder);
      }
      children = folder.children;
    }
    children.push({
      kind: 'file',
      id: JSON.stringify([id, 'file', path, name, change.status]),
      root, change, stash, baseLabel, resultLabel,
    });
  }
  for (const children of [tree, ...Array.from(folders.values(), folder => folder.children)]) {
    children.sort((first, second) => {
      if (first.kind !== second.kind) {
        return first.kind === 'folder' ? -1 : 1;
      }
      return pathName(first).localeCompare(pathName(second));
    });
  }
  return tree;
}

function pathName(node: PathNode): string {
  const path = node.kind === 'folder' ? node.path : node.change.path;
  return path.slice(path.lastIndexOf('/') + 1);
}

const collapsed = vscode.TreeItemCollapsibleState.Collapsed;
const expanded = vscode.TreeItemCollapsibleState.Expanded;

function treeItem(node: Node): vscode.TreeItem {
  let item: vscode.TreeItem;
  switch (node.kind) {
    case 'repository':
      item = new vscode.TreeItem(basename(node.root), expanded);
      item.iconPath = new vscode.ThemeIcon('repo');
      item.tooltip = node.root;
      break;
    case 'stash':
      item = new vscode.TreeItem(node.stash.subject, collapsed);
      item.contextValue = 'stashEntry';
      item.description = node.stash.selector;
      item.tooltip = `${node.stash.selector} • ${node.stash.subject}\n${node.stash.hash}`;
      item.iconPath = new vscode.ThemeIcon('archive');
      break;
    case 'commit': {
      const { commit } = node;
      item = new vscode.TreeItem(commit.subject || commit.hash.slice(0, 8), node.changes.length ? expanded : undefined);
      item.description = `${commit.hash.slice(0, 8)} • ${commit.author}`;
      item.tooltip = `${commit.hash}\n${commit.author}\n${commit.date}\n\n${commit.message}`;
      item.iconPath = new vscode.ThemeIcon('git-commit');
      break;
    }
    case 'folder':
      item = new vscode.TreeItem(pathName(node), expanded);
      item.contextValue = node.stash ? 'stashFolder' : 'commitFolder';
      item.iconPath = vscode.ThemeIcon.Folder;
      item.tooltip = node.path;
      break;
    case 'file':
      item = new vscode.TreeItem(pathName(node));
      item.resourceUri = vscode.Uri.file(join(node.root, node.change.path));
      item.iconPath = vscode.ThemeIcon.File;
      item.description = node.change.status;
      item.tooltip = node.change.oldPath === node.change.path
        ? node.change.path
        : `${node.change.oldPath} → ${node.change.path}`;
      item.contextValue = node.stash ? 'stashFile' : 'commitFile';
      item.command = { command: openDiffCommand, title: 'Open Diff', arguments: [node] };
      break;
  }
  item.id = node.id;
  return item;
}

export class GitTree implements vscode.TreeDataProvider<Node>, vscode.Disposable {
  private roots: Node[] = [];
  private readonly change = new vscode.EventEmitter<Node | void>();
  readonly onDidChangeTreeData = this.change.event;

  getTreeItem = treeItem;

  getChildren(node?: Node): vscode.ProviderResult<Node[]> {
    switch (node?.kind) {
      case undefined:
        return this.roots;
      case 'repository':
      case 'folder':
        return node.children;
      case 'commit':
        return fileTree(node, node.changes);
      case 'stash':
        node.changes ??= stashChanges(node.stash).catch(error => {
          node.changes = undefined;
          throw error;
        });
        return node.changes.then(changes => fileTree(node, changes));
    }
  }

  resetEntryExpansion(node: Node): void {
    if (node.kind === 'stash' || node.kind === 'commit') {
      // VS Code keeps the expansion state of folders whose tree item IDs match.
      node.folderRevision++;
      this.change.fire(node);
    }
  }

  setRoots(roots: Node[]): void {
    this.roots = roots;
    this.change.fire();
  }

  dispose(): void {
    this.change.dispose();
  }
}

export function stashNodes(repositories: { root: string; stashes: Stash[] }[]): Node[] {
  const nodes = repositories.filter(repository => repository.stashes.length).map(({ root, stashes }) => ({
    kind: 'repository' as const,
    id: JSON.stringify(['repository', root]),
    root,
    children: stashes.map(stash => ({
      kind: 'stash' as const,
      id: JSON.stringify(['stash', root, stash.hash, stash.selector]),
      stash,
      folderRevision: 0,
    })),
  }));
  return nodes.length === 1 && repositories.length === 1 ? nodes[0].children : nodes;
}

export async function commitNode(commit: Commit): Promise<CommitNode> {
  const id = JSON.stringify(['commit', commit.root, commit.hash]);
  const changes = await commitChanges(commit);
  return {
    kind: 'commit',
    id,
    commit,
    changes,
    folderRevision: 0,
  };
}
