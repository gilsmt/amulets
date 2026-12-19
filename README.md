# amulets

Amulets is a minimal terminal user interface (TUI) for exploring and managing starred repositories.

## Install

Requires `git`.

```bash
curl -fsSL https://raw.githubusercontent.com/gilsmt/amulets/master/install.sh | sh
```

_(Installs to `~/.local/bin/amulets`. Override with `AMULETS_INSTALL_DIR` or pin a version with `AMULETS_VERSION=v0.1.0`.)_

### Build from source

Requires [Bun](https://bun.com) `>=1.5.0` and `git`:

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

## Releasing

```bash
git tag v0.1.0
git push origin v0.1.0
```

GitHub Actions cross-compiles macOS/Linux (`arm64` and `x64`) release tarballs with `LICENSE-FFMPEG` / `FFMPEG-SOURCE.md` and `checksums.txt`.
