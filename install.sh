#!/bin/sh

REPO="gilsmt/amulets"
TMP_DIR=""
STAGED_BIN=""

cleanup() {
    if [ -n "$STAGED_BIN" ]; then
        rm -f -- "$STAGED_BIN" || true
        STAGED_BIN=""
    fi
    if [ -n "$TMP_DIR" ]; then
        rm -rf -- "$TMP_DIR" || true
        TMP_DIR=""
    fi
}

on_signal() {
    sig="$1"
    cleanup
    trap - EXIT HUP INT TERM
    kill -s "$sig" "$$"
}

need_cmd() {
    if ! command -v "$1" >/dev/null 2>&1; then
        echo "amulets installer: required command '$1' not found" >&2
        exit 1
    fi
}

detect_sha256_tool() {
    if command -v sha256sum >/dev/null 2>&1; then
        echo "sha256sum"
    elif command -v shasum >/dev/null 2>&1; then
        echo "shasum"
    elif command -v openssl >/dev/null 2>&1; then
        echo "openssl"
    else
        echo "amulets installer: need 'sha256sum', 'shasum', or 'openssl' to verify download" >&2
        exit 1
    fi
}

compute_sha256() {
    tool="$1"
    file="$2"
    case "$tool" in
        sha256sum)
            out="$(sha256sum -- "$file")"
            printf '%s\n' "$out" | awk '{ print tolower($1) }'
            ;;
        shasum)
            out="$(shasum -a 256 -- "$file")"
            printf '%s\n' "$out" | awk '{ print tolower($1) }'
            ;;
        openssl)
            out="$(openssl dgst -sha256 "$file")"
            printf '%s\n' "$out" | awk '{ print tolower($NF) }'
            ;;
    esac
}

main() {
    set -eu

    trap 'cleanup' EXIT
    trap 'on_signal HUP' HUP
    trap 'on_signal INT' INT
    trap 'on_signal TERM' TERM

    if [ -n "${AMULETS_INSTALL_DIR:-}" ]; then
        INSTALL_DIR="$AMULETS_INSTALL_DIR"
    elif [ -n "${XDG_BIN_HOME:-}" ]; then
        INSTALL_DIR="$XDG_BIN_HOME"
    elif [ -n "${HOME:-}" ]; then
        INSTALL_DIR="${HOME}/.local/bin"
    else
        echo "amulets installer: set AMULETS_INSTALL_DIR or HOME" >&2
        exit 1
    fi

    while [ "$INSTALL_DIR" != "/" ] && [ "${INSTALL_DIR%/}" != "$INSTALL_DIR" ]; do
        INSTALL_DIR="${INSTALL_DIR%/}"
    done

    VERSION="${AMULETS_VERSION:-latest}"
    if [ "$VERSION" != "latest" ]; then
        VERSION="${VERSION#v}"
        case "$VERSION" in
            ""|*..*|*[!0-9A-Za-z._-]*)
                echo "amulets installer: invalid AMULETS_VERSION '${AMULETS_VERSION}'" >&2
                exit 1
                ;;
        esac
        VERSION="v${VERSION}"
    fi

    need_cmd curl
    need_cmd tar
    need_cmd awk
    need_cmd mktemp
    need_cmd uname
    SHA256_TOOL="$(detect_sha256_tool)"

    OS="$(uname -s)"
    case "$OS" in
        Darwin) OS="darwin" ;;
        Linux) OS="linux" ;;
        *)
            echo "amulets installer: unsupported OS '$OS'" >&2
            exit 1
            ;;
    esac

    ARCH="$(uname -m)"
    case "$ARCH" in
        arm64|aarch64) ARCH="arm64" ;;
        x86_64|amd64) ARCH="x64" ;;
        *)
            echo "amulets installer: unsupported architecture '$ARCH'" >&2
            exit 1
            ;;
    esac

    if [ "$OS" = "darwin" ] && [ "$ARCH" = "x64" ]; then
        if [ "$(sysctl -n sysctl.proc_translated 2>/dev/null || true)" = "1" ]; then
            ARCH="arm64"
        fi
    fi

    if [ "$OS" = "linux" ]; then
        IS_MUSL=0
        LDD_OUT=""
        if command -v ldd >/dev/null 2>&1; then
            LDD_OUT="$(ldd --version 2>&1 || true)"
        fi
        case "$LDD_OUT" in
            *[Mm][Uu][Ss][Ll]*)
                IS_MUSL=1
                ;;
            *[Gg][Ll][Ii][Bb][Cc]*|*"GNU libc"*|*"GNU C Library"*)
                IS_MUSL=0
                ;;
            *)
                if [ "$ARCH" = "x64" ] && [ -e /lib/ld-musl-x86_64.so.1 ]; then
                    IS_MUSL=1
                elif [ "$ARCH" = "arm64" ] && [ -e /lib/ld-musl-aarch64.so.1 ]; then
                    IS_MUSL=1
                fi
                ;;
        esac
        if [ "$IS_MUSL" -eq 1 ]; then
            echo "amulets installer: prebuilt linux-${ARCH} binaries require glibc (musl is not yet supported)" >&2
            echo "Build from source instead: https://github.com/${REPO}#optional-build-from-source" >&2
            exit 1
        fi
    fi

    TARGET_BIN="${INSTALL_DIR%/}/amulets"
    if [ -d "$TARGET_BIN" ]; then
        echo "amulets installer: target path is a directory: ${TARGET_BIN}" >&2
        exit 1
    fi

    ARCHIVE="amulets-${OS}-${ARCH}.tar.gz"
    if [ "$VERSION" = "latest" ]; then
        BASE_URL="https://github.com/${REPO}/releases/latest/download"
    else
        BASE_URL="https://github.com/${REPO}/releases/download/${VERSION}"
    fi

    TMP_ROOT="${TMPDIR:-/tmp}"
    TMP_DIR="$(mktemp -d "${TMP_ROOT%/}/amulets.XXXXXX")"

    echo "Downloading ${ARCHIVE} (${VERSION})..."
    curl --proto '=https' --tlsv1.2 -fsSL --retry 3 "${BASE_URL}/checksums.txt" -o "${TMP_DIR}/checksums.txt"

    EXPECTED="$(awk -v file="$ARCHIVE" '$2 == file || $2 == "*" file { print tolower($1); exit }' "${TMP_DIR}/checksums.txt")"
    if [ -z "$EXPECTED" ]; then
        echo "amulets installer: checksum entry not found for ${ARCHIVE}" >&2
        exit 1
    fi

    curl --proto '=https' --tlsv1.2 -fsSL --retry 3 "${BASE_URL}/${ARCHIVE}" -o "${TMP_DIR}/${ARCHIVE}"

    ACTUAL="$(compute_sha256 "$SHA256_TOOL" "${TMP_DIR}/${ARCHIVE}")"
    if [ -z "$ACTUAL" ] || [ "$EXPECTED" != "$ACTUAL" ]; then
        echo "amulets installer: checksum mismatch for ${ARCHIVE}" >&2
        echo "  expected: ${EXPECTED}" >&2
        echo "  actual:   ${ACTUAL}" >&2
        exit 1
    fi

    tar -xzf "${TMP_DIR}/${ARCHIVE}" -C "$TMP_DIR" amulets
    mkdir -p -- "$INSTALL_DIR"
    STAGED_BIN="$(mktemp "${INSTALL_DIR%/}/.amulets.XXXXXX")"
    cp -- "${TMP_DIR}/amulets" "$STAGED_BIN"
    chmod -- 755 "$STAGED_BIN"
    mv -f -- "$STAGED_BIN" "$TARGET_BIN"
    STAGED_BIN=""

    if [ -t 1 ] && [ -z "${NO_COLOR:-}" ]; then
        MUTED="$(printf '\033[0;2m')"
        NC="$(printf '\033[0m')"
    else
        MUTED=""
        NC=""
    fi

    printf '\n'
    printf '                ▄       ▄\n'
    printf '▀▀▀█ █▀█▀█ █░░█ █░ █▀▀█ █▀▀ █▀▀▀\n'
    printf '█▀▀█ █░█░█ █░░█ █░ █▀▀▀ █░░ ▀▀▀█\n'
    printf '▀▀▀▀ ▀ ▀ ▀ ▀▀▀▀ ▀▀ ▀▀▀▀ ▀▀▀ ▀▀▀▀\n'
    printf '\n'
    printf '%sInstalled to %s%s\n' "$MUTED" "$TARGET_BIN" "$NC"
    printf '\n'
    case ":${PATH:-}:" in
        *":${INSTALL_DIR}:"*) ;;
        *)
            printf 'export PATH="%s:%s"  %s# Add to your PATH%s\n' "$INSTALL_DIR" "\$PATH" "$MUTED" "$NC"
            printf '\n'
            ;;
    esac
    printf 'amulets          %s# Browse your GitHub stars (uses gh / GITHUB_TOKEN automatically)%s\n' "$MUTED" "$NC"
    printf 'amulets --login  %s# Optional: save a token to your OS Keychain%s\n' "$MUTED" "$NC"
    printf '\n'
    printf '%sFor more information visit %shttps://github.com/%s\n' "$MUTED" "$NC" "$REPO"
    printf '\n'
}

main "$@"
