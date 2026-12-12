# GitMonocle

![alt](https://raw.githubusercontent.com/rduvql/vscode-gitmonocle/refs/heads/main/assets/icon.png)

GitMonocle - git tools extensions for vscode

## Commit Details

Inspect a commit and browse the files it changed.

- **Open from a hash** by Ctrl+clicking a hexadecimal hash of at least eight characters in an editor or the integrated terminal.
- **GitMonocle: Show Commit** accepts a hash or `HEAD` from the Command Palette.
- **Browse files** by expanding a commit to open all its nested folders.
- **View a diff** by clicking a changed file.
  - Merge commits use their first parent as the diff base.
  - Root commits use an empty tree as the diff base.

## Git Stashes

Browse, compare, apply, and drop Git stashes.

- **Browse files** by expanding a stash to open all its nested folders.
- **Refresh Stashes** reloads the stash list.
- **Compare with the stash base** by clicking a file to diff it against the HEAD from when the stash was created.
- **Compare Stashed File with HEAD** diffs a file against current HEAD from its right-click menu.
- **Apply Stash** replays the entire stash from its right-click menu and keeps it in the list.
  - GitMonocle opens conflicted files for resolution in VS Code.
- **Apply Stashed Changes** replays only the selected file or folder from its right-click menu, including saved untracked files.
  - Changes go to the working tree and preserve the stash and staging area.
  - Git rejects a patch that conflicts with current changes.
  - Submodule pointer changes require a separate index update.
- **Drop Stash** removes the selected stash after you confirm the dialog.

## Run locally

- Use VS Code 1.90 or later with Git on the extension host's PATH.
- Run `pnpm install` to install dependencies.
- Press **F5** to launch the Extension Development Host.
- Run `pnpm check` to type-check.
- Run `pnpm package:vsix` to build the package.
- Run `pnpm package:install` to install the package using the VS Code CLI.
