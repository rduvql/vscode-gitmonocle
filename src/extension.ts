import * as vscode from 'vscode';
import { createCommands, findHashes } from './command';
import { snapshotFiles, snapshotScheme } from './diff';
import { GitTree, commitViewId, openDiffCommand, stashesViewId } from './views';

const showCommitCommand = 'gitmonocle.showCommit';

interface CommitLink extends vscode.TerminalLink {
  hash: string;
  cwd?: vscode.Uri;
}

export function activate(context: vscode.ExtensionContext): void {
  const stashes = new GitTree();
  const commits = new GitTree();
  const stashView = vscode.window.createTreeView(stashesViewId, { treeDataProvider: stashes });
  const commitView = vscode.window.createTreeView(commitViewId, { treeDataProvider: commits });
  commitView.message = 'Ctrl+click a commit hash or run GitMonocle: Show Commit.';

  const commands = createCommands(stashes, stashView, commits, commitView);

  const timer = setInterval(() => {
    if (stashView.visible) {
      void commands.refreshStashes();
    }
  }, 5000);

  context.subscriptions.push(
    stashes, commits, stashView, commitView,
    new vscode.Disposable(() => clearInterval(timer)),
    vscode.workspace.registerFileSystemProvider(snapshotScheme, snapshotFiles, { isReadonly: true, isCaseSensitive: true }),
    stashView.onDidChangeVisibility(({ visible }) => {
      if (visible) {
        void commands.refreshStashes();
      }
    }),
    stashView.onDidCollapseElement(({ element }) => stashes.resetEntryExpansion(element)),
    commitView.onDidCollapseElement(({ element }) => commits.resetEntryExpansion(element)),
    vscode.workspace.onDidChangeWorkspaceFolders(() => {
      if (stashView.visible) {
        void commands.refreshStashes();
      }
    }),
    vscode.commands.registerCommand('gitmonocle.refreshStashes', commands.refreshStashes),
    vscode.commands.registerCommand(openDiffCommand, commands.openDiff),
    vscode.commands.registerCommand('gitmonocle.diffStashWithHead', commands.diffStashWithHead),
    vscode.commands.registerCommand('gitmonocle.applyStash', commands.applyStash),
    vscode.commands.registerCommand('gitmonocle.dropStash', commands.dropStash),
    vscode.commands.registerCommand('gitmonocle.applyStashPath', commands.applyStashPath),
    vscode.commands.registerCommand(showCommitCommand, commands.showCommit),
    vscode.languages.registerDocumentLinkProvider({ language: '*' }, {
      provideDocumentLinks(document, token) {
        const links: vscode.DocumentLink[] = [];
        const source = document.uri.toString();
        for (const match of findHashes(document.getText())) {
          if (token.isCancellationRequested) {
            break;
          }
          const start = match.index!;
          const range = new vscode.Range(document.positionAt(start), document.positionAt(start + match[0].length));
          const link = new vscode.DocumentLink(range, vscode.Uri.from({
            scheme: 'command',
            path: showCommitCommand,
            query: JSON.stringify([match[0], source]),
          }));
          link.tooltip = 'Show Commit';
          links.push(link);
        }
        return links;
      },
    }),
    vscode.window.registerTerminalLinkProvider({
      provideTerminalLinks({ line, terminal }) {
        const cwd = terminal.shellIntegration?.cwd;
        return Array.from(findHashes(line), match => ({
          startIndex: match.index!, length: match[0].length, tooltip: 'Show Commit', hash: match[0], cwd,
        }));
      },
      handleTerminalLink(link: CommitLink) {
        void commands.showTerminalCommit(link.hash, link.cwd);
      },
    }),
  );

  if (stashView.visible) {
    void commands.refreshStashes();
  }
}
