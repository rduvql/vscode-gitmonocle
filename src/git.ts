import { execFile } from 'node:child_process';

export interface GitObject {
  readonly oid: string;
  readonly mode: string;
}

export interface Change {
  readonly path: string;
  readonly oldPath: string;
  readonly status: string;
  readonly before?: GitObject;
  readonly after?: GitObject;
}

export interface Stash {
  readonly root: string;
  readonly hash: string;
  readonly selector: string;
  readonly subject: string;
  readonly base: string;
  readonly untracked?: string;
}

export interface Commit {
  readonly root: string;
  readonly hash: string;
  readonly parent?: string;
  readonly author: string;
  readonly date: string;
  readonly message: string;
  readonly subject: string;
}

function git(root: string, args: readonly string[], input?: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const child = execFile('git', ['--literal-pathspecs', ...args], {
      cwd: root,
      encoding: 'buffer',
      maxBuffer: 128 * 1024 * 1024,
      windowsHide: true,
    }, (error, stdout, stderr) => {
      if (error) {
        reject(new Error(stderr.toString().trim() || error.message));
      } else {
        resolve(stdout);
      }
    });
    child.stdin?.on('error', () => {
      // The process callback reports Git's error when it exits before reading stdin.
    });
    child.stdin?.end(input);
  });
}

export async function repositoryRoot(directory: string): Promise<string | undefined> {
  try {
    return (await git(directory, ['rev-parse', '--show-toplevel'])).toString().replace(/\r?\n$/, '');
  } catch {
    return undefined;
  }
}

export async function resolveCommit(root: string, ref: string): Promise<string | undefined> {
  try {
    return (await git(root, ['rev-parse', '--verify', '--end-of-options', `${ref}^{commit}`])).toString().trim();
  } catch {
    return undefined;
  }
}

export async function listStashes(root: string): Promise<Stash[]> {
  const fields = (await git(root, ['stash', 'list', '-z', '--format=%gd%x00%H%x00%P%x00%gs'])).toString().split('\0');
  const stashes: Stash[] = [];
  for (let index = 0; index + 3 < fields.length; index += 4) {
    const [selector, hash, parents, subject] = fields.slice(index, index + 4);
    const [base, , untracked] = parents.split(' ');
    stashes.push({ root, hash, base, untracked, selector, subject });
  }
  return stashes;
}

async function unmergedPaths(root: string): Promise<string[]> {
  const output = await git(root, ['diff', '--name-only', '--diff-filter=U', '-z', '--']);
  return output.toString().split('\0').filter(Boolean);
}

export async function applyStash(stash: Stash): Promise<string[]> {
  const previous = new Set(await unmergedPaths(stash.root));
  try {
    await git(stash.root, ['stash', 'apply', '--', stash.hash]);
    return [];
  } catch (error) {
    const conflicts = (await unmergedPaths(stash.root)).filter(path => !previous.has(path));
    if (conflicts.length) {
      return conflicts;
    }
    throw error;
  }
}

export async function dropStash(stash: Stash): Promise<void> {
  const hash = await resolveCommit(stash.root, stash.selector);
  if (hash !== stash.hash) {
    throw new Error('The stash list changed. Select the stash again.');
  }
  await git(stash.root, ['stash', 'drop', '--', stash.selector]);
}

export async function readCommit(root: string, hash: string): Promise<Commit> {
  const output = await git(root, ['show', '-s', '--no-notes', '--no-show-signature',
    '--format=%P%x00%an <%ae>%x00%aI%x00%s%x00%B', hash, '--']);
  const [parents, author, date, subject, message] = output.toString().split('\0');
  return { root, hash, parent: parents.split(' ')[0] || undefined, author, date, subject, message: message.trimEnd() };
}

async function emptyTree(root: string): Promise<string> {
  return (await git(root, ['hash-object', '-t', 'tree', '--stdin'])).toString().trim();
}

function object(mode: string, oid: string): GitObject | undefined {
  return mode === '000000' ? undefined : { mode, oid };
}

const untrackedFilter = '--diff-filter=AMT';

async function changes(root: string, from: string, to: string, options: string[]): Promise<Change[]> {
  const fields = (await git(root, ['diff', '--raw', '-z', '--abbrev=64', '--no-ext-diff', '--ignore-submodules=none',
    ...options, from, to, '--'])).toString().split('\0');
  const result: Change[] = [];
  for (let index = 0; index < fields.length - 1;) {
    const [oldMode, newMode, oldOid, newOid, status] = fields[index++].slice(1).split(' ');
    const oldPath = fields[index++];
    const path = /^[RC]/.test(status) ? fields[index++] : oldPath;
    result.push({ path, oldPath, status, before: object(oldMode, oldOid), after: object(newMode, newOid) });
  }
  return result;
}

export async function stashChanges(stash: Stash): Promise<Change[]> {
  const tracked = changes(stash.root, stash.base, stash.hash, ['--no-renames']);
  const untracked = stash.untracked
    ? changes(stash.root, stash.hash, stash.untracked, ['--no-renames', untrackedFilter])
    : [];
  const [trackedChanges, untrackedChanges] = await Promise.all([tracked, untracked]);
  const byPath = new Map(trackedChanges.map(change => [change.path, change]));
  for (const change of untrackedChanges) {
    const trackedChange = byPath.get(change.path);
    const before = trackedChange ? trackedChange.before : change.before;
    if (before && before.oid === change.after?.oid && before.mode === change.after.mode) {
      byPath.delete(change.path);
    } else {
      byPath.set(change.path, { ...change, before, status: before ? 'M' : 'U' });
    }
  }
  return [...byPath.values()];
}

export async function commitChanges(commit: Commit): Promise<Change[]> {
  return changes(commit.root, commit.parent ?? await emptyTree(commit.root), commit.hash, ['--find-renames']);
}

export async function objectAt(root: string, ref: string, path: string): Promise<GitObject | undefined> {
  const fields = (await git(root, ['ls-tree', '-z', ref, '--', path])).toString().split('\0');
  for (const entry of fields) {
    const separator = entry.indexOf('\t');
    if (entry.slice(separator + 1) === path) {
      const [mode, type, oid] = entry.slice(0, separator).split(' ');
      if (type !== 'tree') {
        return { mode, oid };
      }
    }
  }
  return undefined;
}

export function readBlob(root: string, oid: string): Promise<Buffer> {
  return git(root, ['cat-file', 'blob', oid]);
}

export async function blobSize(root: string, oid: string): Promise<number> {
  return Number((await git(root, ['cat-file', '-s', oid])).toString().trim());
}

function patch(root: string, before: string, after: string, path: string, options: string[] = []): Promise<Buffer> {
  return git(root, ['diff', '--binary', '--full-index', '--no-ext-diff', '--no-textconv', '--no-color', '--no-renames',
    '--src-prefix=a/', '--dst-prefix=b/', '--ignore-submodules=none', '--submodule=short', ...options, before, after, '--', path]);
}

export async function applyStashPath(stash: Stash, path: string, folder: boolean): Promise<void> {
  const selected = (await stashChanges(stash)).filter(change =>
    folder ? change.path.startsWith(`${path}/`) : change.path === path);
  if (!selected.length) {
    throw new Error('The stash has no changes for this path.');
  }
  if (selected.some(change => change.before?.mode === '160000' || change.after?.mode === '160000')) {
    throw new Error('This selection changes a submodule pointer, which requires an index update.');
  }

  const tracked = patch(stash.root, stash.base, stash.hash, path);
  const untracked = stash.untracked
    ? patch(stash.root, stash.hash, stash.untracked, path, [untrackedFilter])
    : Buffer.alloc(0);
  const input = Buffer.concat(await Promise.all([tracked, untracked]));
  // A literal diff path can also select descendants during a file-to-directory replacement.
  const include = path.replace(/[\\*?\[]/g, '\\$&') + (folder ? '/*' : '');
  await git(stash.root, ['apply', '--whitespace=nowarn', `--include=${include}`, '-'], input);
}
