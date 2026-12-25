#!/bin/sh
set -eu

REPO="gilsmt/amulets"
INSTALL_DIR="${AMULETS_INSTALL_DIR:-$HOME/.local/bin}"
VERSION="${AMULETS_VERSION:-latest}"

need_cmd() {
    if ! command -v "$1" >/dev/null 2>&1; then
        echo "amulets installer: required command '$1' not found" >&2
        exit 1
    fi
}

need_cmd curl
need_cmd tar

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

if [ "$OS" = "linux" ]; then
    IS_MUSL=0
    if command -v ldd >/dev/null 2>&1; then
        if ldd --version 2>&1 | grep -qi musl; then
            IS_MUSL=1
        fi
    elif [ "$ARCH" = "x64" ] && [ -e /lib/ld-musl-x86_64.so.1 ]; then
        IS_MUSL=1
    elif [ "$ARCH" = "arm64" ] && [ -e /lib/ld-musl-aarch64.so.1 ]; then
        IS_MUSL=1
    fi
    if [ "$IS_MUSL" -eq 1 ]; then
        echo "amulets installer: prebuilt linux-${ARCH} binaries require glibc (musl is not yet supported)" >&2
        echo "Build from source instead: https://github.com/${REPO}#optional-build-from-source" >&2
        exit 1
    fi
fi

ARCHIVE="amulets-${OS}-${ARCH}.tar.gz"
if [ "$VERSION" = "latest" ]; then
    BASE_URL="https://github.com/${REPO}/releases/latest/download"
else
    BASE_URL="https://github.com/${REPO}/releases/download/${VERSION}"
fi

TMP_DIR="$(mktemp -d)"
trap 'rm -rf "$TMP_DIR"' EXIT

echo "Downloading ${ARCHIVE} (${VERSION})..."
curl -fsSL "${BASE_URL}/${ARCHIVE}" -o "${TMP_DIR}/${ARCHIVE}"
curl -fsSL "${BASE_URL}/checksums.txt" -o "${TMP_DIR}/checksums.txt"

EXPECTED="$(awk -v file="$ARCHIVE" '$2 == file || $2 == "*" file { print $1; exit }' "${TMP_DIR}/checksums.txt")"
if [ -z "$EXPECTED" ]; then
    echo "amulets installer: checksum entry not found for ${ARCHIVE}" >&2
    exit 1
fi

if command -v sha256sum >/dev/null 2>&1; then
    ACTUAL="$(sha256sum "${TMP_DIR}/${ARCHIVE}" | awk '{ print $1 }')"
elif command -v shasum >/dev/null 2>&1; then
    ACTUAL="$(shasum -a 256 "${TMP_DIR}/${ARCHIVE}" | awk '{ print $1 }')"
else
    echo "amulets installer: need 'sha256sum' or 'shasum' to verify download" >&2
    exit 1
fi

if [ "$EXPECTED" != "$ACTUAL" ]; then
    echo "amulets installer: checksum mismatch for ${ARCHIVE}" >&2
    echo "  expected: ${EXPECTED}" >&2
    echo "  actual:   ${ACTUAL}" >&2
    exit 1
fi

tar -xzf "${TMP_DIR}/${ARCHIVE}" -C "$TMP_DIR" amulets
mkdir -p "$INSTALL_DIR"
STAGED_BIN="${INSTALL_DIR}/.amulets.tmp.$$"
trap 'rm -rf "$TMP_DIR" "$STAGED_BIN"' EXIT
install -m 755 "${TMP_DIR}/amulets" "$STAGED_BIN"
mv -f "$STAGED_BIN" "${INSTALL_DIR}/amulets"

echo "Installed amulets to ${INSTALL_DIR}/amulets"
case ":${PATH}:" in
    *":${INSTALL_DIR}:"*) ;;
    *)
        echo "Note: add ${INSTALL_DIR} to your PATH to run 'amulets' from anywhere."
        ;;
esac
