import * as vscode from 'vscode';
import { GitObject, blobSize, readBlob } from './git';

export const snapshotScheme = 'gitmonocle-snapshot';

interface Snapshot {
  root: string;
  object?: GitObject;
}

function snapshot(uri: vscode.Uri): Snapshot {
  const value = JSON.parse(uri.query) as Snapshot;
  if (typeof value.root !== 'string' || (value.object && !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(value.object.oid))) {
    throw vscode.FileSystemError.FileNotFound(uri);
  }
  return value;
}

export function snapshotRoot(uri: vscode.Uri): string {
  return snapshot(uri).root;
}

function inlineContents(object?: GitObject): Buffer | undefined {
  if (!object) {
    return Buffer.alloc(0);
  }
  if (object.mode === '160000') {
    return Buffer.from(`Subproject commit ${object.oid}\n`);
  }
  return undefined;
}

export const snapshotFiles: vscode.FileSystemProvider = {
  onDidChangeFile: () => new vscode.Disposable(() => {}),
  watch: () => new vscode.Disposable(() => {}),
  async stat(uri) {
    const { root, object } = snapshot(uri);
    const size = inlineContents(object)?.length ?? await blobSize(root, object!.oid);
    return { type: vscode.FileType.File, ctime: 0, mtime: 0, size };
  },
  async readFile(uri) {
    const { root, object } = snapshot(uri);
    return inlineContents(object) ?? await readBlob(root, object!.oid);
  },
  readDirectory(uri) { throw vscode.FileSystemError.FileNotADirectory(uri); },
  createDirectory(uri) { throw vscode.FileSystemError.NoPermissions(uri); },
  writeFile(uri) { throw vscode.FileSystemError.NoPermissions(uri); },
  delete(uri) { throw vscode.FileSystemError.NoPermissions(uri); },
  rename(uri) { throw vscode.FileSystemError.NoPermissions(uri); },
};
