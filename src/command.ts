import { basename, dirname, join } from 'node:path';
import * as vscode from 'vscode';
import { snapshotRoot, snapshotScheme } from './diff';
import {
    GitObject, applyStash, applyStashPath, dropStash, listStashes, objectAt, readCommit, repositoryRoot, resolveCommit,
} from './git';
import { FileNode, FolderNode, GitTree, StashNode, commitNode, commitViewId, stashNodes } from './views';

const hashPattern = /^[0-9a-f]{8,64}$/i;
export const findHashes = (text: string) => text.matchAll(/\b[0-9a-f]{8,64}\b/gi);

interface BuiltInGit {
    getAPI(version: 1): { repositories: ReadonlyArray<{ rootUri: vscode.Uri; }>; };
}

function hostPath(uri: vscode.Uri | undefined): string | undefined {
    return uri && (uri.scheme === 'file' || uri.scheme === 'vscode-remote') ? uri.fsPath : undefined;
}

function errorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

function snapshotUri(root: string, path: string, object?: GitObject): vscode.Uri {
    return vscode.Uri.from({
        scheme: snapshotScheme,
        path: `/${path}`,
        query: JSON.stringify({ root, object }),
    });
}

async function openDiff(node: FileNode, againstHead = false): Promise<void> {
    const { root, change, baseLabel, resultLabel } = node;
    let before = change.before;
    if (againstHead) {
        const head = await resolveCommit(root, 'HEAD');
        if (!head) {
            throw new Error('The repository has no HEAD commit.');
        }
        before = await objectAt(root, head, change.path);
    }
    const left = snapshotUri(root, againstHead ? change.path : change.oldPath, before);
    const right = snapshotUri(root, change.path, change.after);
    const name = change.path.slice(change.path.lastIndexOf('/') + 1);
    await vscode.commands.executeCommand('vscode.diff', left, right, `${name} (${againstHead ? 'HEAD' : baseLabel} ↔ ${resultLabel})`);
}

export function createCommands(
    stashes: GitTree,
    stashView: Pick<vscode.TreeView<unknown>, 'message'>,
    commits: GitTree,
    commitView: Pick<vscode.TreeView<unknown>, 'message'>,
) {
    const builtInGit = vscode.extensions.getExtension<BuiltInGit>('vscode.git');
    const gitApi = builtInGit?.activate().then(extension => extension.getAPI(1)).then(
        api => api,
        () => undefined,
    );

    async function repositories(): Promise<string[]> {
        const [api, workspaceRoots] = await Promise.all([
            gitApi,
            Promise.all((vscode.workspace.workspaceFolders ?? []).map(folder => {
                const path = hostPath(folder.uri);
                return path ? repositoryRoot(path) : undefined;
            })),
        ]);
        const roots = new Set(api?.repositories.map(repository => hostPath(repository.rootUri)));
        workspaceRoots.forEach(root => roots.add(root));
        return [...roots].filter((root): root is string => !!root).sort();
    }

    let stashSnapshot: string | undefined;
    let refreshing: Promise<void> | undefined;
    function refreshStashes(): Promise<void> {
        refreshing ??= (async () => {
            const roots = await repositories();
            const results = await Promise.allSettled(roots.map(async root => ({ root, stashes: await listStashes(root) })));
            const entries = results.flatMap(result => result.status === 'fulfilled' ? [result.value] : []);
            const error = results.find(result => result.status === 'rejected');
            const snapshot = JSON.stringify(entries);
            if (snapshot !== stashSnapshot) {
                stashes.setRoots(stashNodes(entries));
                stashSnapshot = snapshot;
            }
            stashView.message = error?.status === 'rejected' ? errorMessage(error.reason)
                : !roots.length ? 'Open a Git repository to see its stashes.'
                    : entries.some(entry => entry.stashes.length) ? undefined
                        : 'No stashes.';
        })().catch(error => {
            stashView.message = errorMessage(error);
        }).finally(() => {
            refreshing = undefined;
        });
        return refreshing;
    }

    async function showCommit(ref?: string, source?: vscode.Uri, directory?: string): Promise<void> {
        if (ref === undefined) {
            const editor = vscode.window.activeTextEditor;
            source = editor?.document.uri;
            const selection = editor?.document.getText(editor.selection).trim();
            ref = await vscode.window.showInputBox({
                title: 'Show Commit',
                prompt: 'Enter a commit hash (at least 8 hexadecimal characters) or HEAD',
                value: selection && hashPattern.test(selection) ? selection : undefined,
                validateInput: input => input.trim() === 'HEAD' || hashPattern.test(input.trim())
                    ? undefined : 'Enter a commit hash or HEAD.',
            });
            if (ref === undefined) {
                return;
            }
        }

        ref = ref.trim();
        if (ref !== 'HEAD') {
            if (!hashPattern.test(ref)) {
                throw new Error('Enter a commit hash or HEAD.');
            }
            ref = ref.toLowerCase();
        }

        const file = hostPath(source);
        const location = directory ?? (file ? dirname(file) : undefined);
        const preferred = source?.scheme === snapshotScheme ? snapshotRoot(source)
            : location ? await repositoryRoot(location) : undefined;
        const preferredHash = preferred && await resolveCommit(preferred, ref);
        let match = preferred && preferredHash ? { root: preferred, hash: preferredHash } : undefined;
        if (!match) {
            const lookupRef = ref;
            const roots = (await repositories()).filter(root => root !== preferred);
            const candidates = await Promise.all(roots.map(async root => ({ root, hash: await resolveCommit(root, lookupRef) })));
            const matches = candidates.filter((candidate): candidate is { root: string; hash: string; } => !!candidate.hash);
            if (!matches.length) {
                throw new Error(`Could not find commit ${ref} in the available Git repositories.`);
            }
            if (matches.length === 1) {
                match = matches[0];
            } else {
                const picked = await vscode.window.showQuickPick(matches.map(candidate => ({
                    label: basename(candidate.root), description: candidate.root, candidate,
                })), { placeHolder: 'Choose a repository' });
                if (!picked) {
                    return;
                }
                match = picked.candidate;
            }
        }

        const node = await commitNode(await readCommit(match.root, match.hash));
        commits.setRoots([node]);
        commitView.message = node.changes.length ? undefined : 'This commit changed no files.';
        await vscode.commands.executeCommand(`${commitViewId}.focus`);
    }

    const stashOperations = new Set<string>();
    async function runStashOperation(root: string, operation: () => Promise<void>): Promise<void> {
        if (stashOperations.has(root)) {
            throw new Error('A stash operation is already running in this repository.');
        }
        stashOperations.add(root);
        try {
            await operation();
        } finally {
            stashOperations.delete(root);
        }
    }

    async function applyPath(node: FileNode | FolderNode): Promise<void> {
        const stash = node.stash;
        if (!stash) {
            return;
        }
        const path = node.kind === 'folder' ? node.path : node.change.path;
        await runStashOperation(stash.root, () => applyStashPath(stash, path, node.kind === 'folder'));
        void vscode.window.showInformationMessage(`Applied ${stash.selector} changes to ${path}.`);
    }

    async function applyEntry({ stash }: StashNode): Promise<void> {
        await runStashOperation(stash.root, async () => {
            const conflicts = await applyStash(stash);
            if (!conflicts.length) {
                void vscode.window.showInformationMessage(`Applied ${stash.selector}.`);
                return;
            }

            let opened = false;
            for (const path of conflicts) {
                try {
                    await vscode.commands.executeCommand('vscode.open', vscode.Uri.file(join(stash.root, path)), {
                        preview: false,
                        preserveFocus: opened,
                    });
                    opened = true;
                } catch {
                    // Git can report unmerged paths that have no working-tree file.
                }
            }
            void vscode.window.showWarningMessage('Stash apply left merge conflicts. Resolve them under Merge Changes in Source Control.');
        });
    }

    async function dropEntry({ stash }: StashNode): Promise<void> {
        const confirmed = await vscode.window.showWarningMessage(
            `Drop ${stash.selector}?`,
            { modal: true, detail: `${stash.subject}\n${stash.root}` },
            'Drop Stash',
        );
        if (confirmed === 'Drop Stash') {
            try {
                await runStashOperation(stash.root, () => dropStash(stash));
            } finally {
                await refreshing;
                await refreshStashes();
            }
        }
    }

    function run(action: () => Promise<void>): Promise<void> {
        return action().catch(error => {
            void vscode.window.showErrorMessage(`GitMonocle: ${errorMessage(error)}`);
        });
    }

    return {
        refreshStashes,
        openDiff: (node: FileNode) => run(() => openDiff(node)),
        diffStashWithHead: (node: FileNode) => run(() => openDiff(node, true)),
        applyStash: (node: StashNode) => run(() => applyEntry(node)),
        dropStash: (node: StashNode) => run(() => dropEntry(node)),
        applyStashPath: (node: FileNode | FolderNode) => run(() => applyPath(node)),
        showCommit: (hash?: string, source?: string) => run(() => showCommit(hash, source ? vscode.Uri.parse(source) : undefined)),
        showTerminalCommit: (hash: string, cwd: vscode.Uri | undefined) => run(() => showCommit(hash, undefined, hostPath(cwd))),
    };
}
