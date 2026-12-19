# amulets

amulets is a minimal terminal user interface (TUI) for browsing, cloning, opening, and removing your GitHub starred repositories.

## Features

- **Built for big star lists**: scroll and filter across thousands of starred repositories without lag.
- **Fast startup**: caches your star list locally for an hour so reopening amulets feels instant, and new stars stream in as they load.
- **Easy sign-in**: automatically picks up your GitHub CLI session or `GITHUB_TOKEN`, and keeps any token you add in your OS keychain.
- **One key to clone or clean up**: press `Enter` or `Space` to clone a repo into `~/Downloads` (or any folder you pick). Press it again on a cloned repo to delete it after confirming.
- **Opens in your editor**: press `e` on any cloned repo to jump straight into Zed, VS Code, Cursor, Neovim, or whatever editor you use.
- **Safe by default**: won't overwrite or delete unrelated folders, keeps your clone directory tidy, and never saves tokens into git remotes.
- **Works in scripts**: pass `--print` or `--json` to pipe your starred repos into `fzf`, `jq`, or your own tools.

## Install

Requires `git`.

```bash
curl -fsSL https://raw.githubusercontent.com/gilsmt/amulets/master/install.sh | sh
```

_(Installs to `~/.local/bin/amulets`. Override with `AMULETS_INSTALL_DIR` or pin a version with `AMULETS_VERSION=v0.1.0`.)_

### Build from source

```bash
bun install
bun run build
cp dist/amulets ~/.local/bin/amulets
```

Or run directly without compiling:

```bash
bun run start
```

## Authentication

`amulets` checks credentials in order:

1. `GITHUB_TOKEN` or `GH_TOKEN`
2. OS Keychain (via `Bun.secrets`)
3. Existing `gh auth token` session

To save a token to your OS Keychain:

```bash
amulets --login
```

_(Optional: set `AMULETS_GITHUB_CLIENT_ID` to use GitHub OAuth Device Flow instead of a PAT.)_

## Usage

```bash
amulets                  # Launch the TUI
amulets --dir ~/code     # Set and persist the clone directory (default: ~/Downloads)
amulets --refresh        # Force a fresh sync (cache TTL is 1 hour)
amulets --print          # Print owner/repo lines to stdout (pipeable)
amulets --json           # Print starred repos as JSON
amulets --logout         # Remove stored Keychain token
```

### Keybindings

| Key              | Action                                                                            |
| ---------------- | --------------------------------------------------------------------------------- |
| `↑`/`↓`, `j`/`k` | Move selection                                                                    |
| `↵` / `Space`    | Clone repo, or delete with confirmation if already cloned                         |
| `e`              | Open cloned repo in primary editor (`$VISUAL`, `$EDITOR`, or detected IDE/editor) |
| `/`              | Filter repositories                                                               |
| `c`              | Configure clone directory                                                         |
| `p`              | Toggle clone protocol (`https` / `ssh`)                                           |
| `r`              | Refresh stars from GitHub                                                         |
| `a`              | Authentication menu                                                               |
| `q` / `Esc`      | Quit (`Esc` clears an active filter first)                                        |
