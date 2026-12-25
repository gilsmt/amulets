# amulets

amulets is a minimal TUI for browsing your GitHub starred projects, cloning the ones worth keeping, and opening them locally — ready for you to study, or for your agent to use as reference.

![amulets running in Rex terminal](docs/screenshot.png)

## Features

- **Built for big star lists**: scroll and filter across thousands of starred repositories without lag.
- **Instant startup**: remembers your stars locally so reopening amulets feels immediate, and streams updates in as they load.
- **Effortless sign-in**: works right away with your existing GitHub login, or save a token securely in your system keychain.
- **One tap to clone or remove**: clone any starred repo with a single keypress, and remove it just as easily with confirmation.
- **Opens in your editor or browser**: jump straight into Zed, VS Code, Cursor, Neovim, or open any repo on GitHub.
- **Picks up existing clones**: recognizes repositories you already cloned locally so you won't end up with duplicates.
- **Safe by default**: won't touch unrelated folders and never leaves your credentials lying around in git repos.
- **Script-friendly**: output your star list cleanly for piping into other tools.

## Install

```bash
curl -fsSL https://raw.githubusercontent.com/gilsmt/amulets/master/install.sh | sh
```

_(Installs to `~/.local/bin/amulets`. Override with `AMULETS_INSTALL_DIR`.)_

Or via npm / bun (requires Node `>= 20` on macOS or Linux glibc):

```bash
npm install -g @gilsmt/amulets
```

```bash
bun install -g @gilsmt/amulets
```

Amulets requires `git`.

### (Optional) Build from source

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

1. `GITHUB_TOKEN` or `GH_TOKEN` in your shell environment (`.env` files aren't loaded)
2. OS Keychain (via `Bun.secrets`)
3. Existing `gh auth token` session

To save a token to your OS Keychain:

```bash
amulets --login
```

_(Optionally set `AMULETS_GITHUB_CLIENT_ID` to use GitHub OAuth Device Flow instead of a PAT.)_

## Usage

```bash
amulets                          # Launch the TUI
amulets --local                  # Launch the TUI filtered to locally cloned repos
amulets --filter "zig"           # Launch the TUI with an initial search query
amulets --dir ~/code             # Set and persist the clone directory (default: ~/Downloads)
amulets --refresh                # Force a fresh sync (cache TTL is 1 hour)
amulets --print                  # Print owner/repo lines to stdout (pipeable)
amulets --print --filter "zig"   # Filter starred repos by name, language, or description
amulets --json                   # Print starred repos as JSON (includes localPath)
amulets --json --local           # List only locally cloned starred repos
amulets --history                # Print recently cloned or interacted-with projects
amulets --history --json         # Print recent history as JSON
amulets clone owner/repo         # Clone a starred repo (no-op if already local)
amulets path owner/repo          # Print local path of a cloned repo
amulets rm owner/repo --dry-run  # Preview deletion path before removing
amulets rm owner/repo --yes      # Delete a local git clone
amulets --logout                 # Remove stored Keychain token
```

### Keybindings

| Key              | Action                                                                           |
| ---------------- | -------------------------------------------------------------------------------- |
| `↑`/`↓`, `j`/`k` | Move selection                                                                   |
| `↵` / `Space`    | Clone repo, or delete with confirmation if already cloned                        |
| `e`              | Open local repo in primary editor (`$VISUAL`, `$EDITOR`, or detected IDE/editor) |
| `u`              | Pull latest changes for a local repo (`git pull --ff-only`)                      |
| `o`              | Open repo on GitHub in primary browser                                           |
| `y`              | Copy local path (if cloned) or GitHub URL to clipboard                           |
| `/`              | Filter repositories                                                              |
| `l`              | Toggle local-only repositories                                                   |
| `s`              | Cycle sort order (`starred` / `stars` / `pushed`)                                |
| `c`              | Configure clone directory                                                        |
| `p`              | Toggle clone protocol (`https` / `ssh`)                                          |
| `a`              | Authentication menu                                                              |
| `q` / `Esc`      | Quit (`Esc` clears an active filter first)                                       |

## Performance

Measured on Apple M3 (macOS arm64) with the standalone AOT-compiled binary (reproduce microbenchmarks with `bun run bench`):

| Metric                                 | Result                                           |
| -------------------------------------- | ------------------------------------------------ |
| CLI startup (`amulets --version`, p50) | ~8.1 ms                                          |
| Interactive TUI first frame (p50)      | ~27 ms                                           |
| Peak memory footprint (TUI)            | ~23 MiB                                          |
| Filter 5,000 starred repositories      | ~0.1–0.3 ms                                      |
| Load 5,000-repo local star cache       | ~3.6 ms                                          |
| Format 50 visible rows (120 cols)      | ~20 µs (ASCII) / ~229 µs (emoji)                 |
| Download size (`.tar.gz`)              | 23.3 MiB (macOS arm64) / 25–33 MiB (x64 & Linux) |

## License

[MIT](LICENSE)
