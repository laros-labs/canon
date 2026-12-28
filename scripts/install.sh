#!/bin/sh
set -eu

usage() {
  cat <<'EOF'
Usage: install.sh [--version <version>] [--no-modify-path] [-h|--help]

Installs the standalone native Canon binary into $CANON_INSTALL_DIR
(default: $HOME/.canon/bin) with SHA-256 verification.

Environment overrides:
  CANON_VERSION           Version tag to install (e.g. 0.8.5 or v0.8.5; default: latest)
  CANON_INSTALL           Install root directory (default: $HOME/.canon)
  CANON_INSTALL_DIR       Binary directory (default: $CANON_INSTALL/bin)
  CANON_RELEASE_BASE_URL  Override release download base URL (default: GitHub Releases CDN)
  CANON_NO_MODIFY_PATH=1  Skip updating shell profile PATH
EOF
}

VERSION_ARG="${CANON_VERSION:-}"
NO_MODIFY_PATH="${CANON_NO_MODIFY_PATH:-0}"

while [ "$#" -gt 0 ]; do
  case "$1" in
    --version)
      shift
      [ "$#" -gt 0 ] || { echo "canon install: --version requires a value" >&2; exit 2; }
      VERSION_ARG="$1"
      ;;
    --version=*)
      VERSION_ARG="${1#--version=}"
      ;;
    --no-modify-path)
      NO_MODIFY_PATH=1
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "canon install: unknown argument: $1" >&2
      usage >&2
      exit 2
      ;;
  esac
  shift
done

OS_RAW="$(uname -s)"
case "$OS_RAW" in
  Darwin) OS="darwin" ;;
  Linux)  OS="linux" ;;
  *)
    echo "canon install: unsupported OS '$OS_RAW'. On Windows use install.ps1." >&2
    exit 1
    ;;
esac

ARCH_RAW="$(uname -m)"
case "$ARCH_RAW" in
  arm64|aarch64) ARCH="arm64" ;;
  x86_64|amd64)
    ARCH="x64"
    if [ "$OS" = "darwin" ]; then
      if [ "$(sysctl -n hw.optional.arm64 2>/dev/null || echo 0)" = "1" ]; then
        ARCH="arm64"
      else
        echo "canon install: prebuilt Intel macOS (darwin-x64) binaries are no longer published. Install via npm/Bun ('bun install -g @laros/canon' or 'npm install -g @laros/canon')." >&2
        exit 1
      fi
    fi
    ;;
  *)
    echo "canon install: unsupported architecture '$ARCH_RAW'" >&2
    exit 1
    ;;
esac

ARCHIVE="canon-${OS}-${ARCH}.tar.gz"
INSTALL_ROOT="${CANON_INSTALL:-$HOME/.canon}"
INSTALL_DIR="${CANON_INSTALL_DIR:-$INSTALL_ROOT/bin}"

if [ -n "${CANON_RELEASE_BASE_URL:-}" ]; then
  BASE_URL="${CANON_RELEASE_BASE_URL%/}"
elif [ -z "$VERSION_ARG" ] || [ "$VERSION_ARG" = "latest" ]; then
  BASE_URL="https://github.com/laros-labs/canon/releases/latest/download"
else
  VER_CLEAN="${VERSION_ARG#v}"
  BASE_URL="https://github.com/laros-labs/canon/releases/download/v${VER_CLEAN}"
fi

download_file() {
  url="$1"
  dest="$2"
  if command -v curl >/dev/null 2>&1; then
    curl -fsSL "$url" -o "$dest"
  elif command -v wget >/dev/null 2>&1; then
    wget -qO "$dest" "$url"
  else
    echo "canon install: curl or wget is required" >&2
    exit 1
  fi
}

compute_sha256() {
  file="$1"
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$file" | awk '{ print $1 }'
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$file" | awk '{ print $1 }'
  else
    echo "canon install: sha256sum or shasum is required to verify download" >&2
    exit 1
  fi
}

TMP_DIR="$(mktemp -d)"
trap 'rm -rf "$TMP_DIR"' EXIT INT TERM

echo "Downloading ${ARCHIVE} from ${BASE_URL}..."
download_file "${BASE_URL}/${ARCHIVE}" "${TMP_DIR}/${ARCHIVE}"
download_file "${BASE_URL}/SHA256SUMS.txt" "${TMP_DIR}/SHA256SUMS.txt"

EXPECTED_SHA="$(awk -v target="$ARCHIVE" '{
  fname = $2
  sub(/^\*/, "", fname)
  if (fname == target) { print tolower($1); exit }
}' "${TMP_DIR}/SHA256SUMS.txt")"

if [ -z "$EXPECTED_SHA" ]; then
  echo "canon install: checksum entry for '${ARCHIVE}' not found in SHA256SUMS.txt" >&2
  exit 1
fi

ACTUAL_SHA="$(compute_sha256 "${TMP_DIR}/${ARCHIVE}" | tr '[:upper:]' '[:lower:]')"
if [ "$ACTUAL_SHA" != "$EXPECTED_SHA" ]; then
  echo "canon install: SHA-256 mismatch for ${ARCHIVE} (expected ${EXPECTED_SHA}, got ${ACTUAL_SHA})" >&2
  exit 1
fi

tar -xzf "${TMP_DIR}/${ARCHIVE}" -C "${TMP_DIR}"
[ -f "${TMP_DIR}/canon" ] || { echo "canon install: archive missing 'canon' binary" >&2; exit 1; }

mkdir -p "${INSTALL_DIR}"
rm -f "${INSTALL_DIR}/canon"
cp "${TMP_DIR}/canon" "${INSTALL_DIR}/canon"
chmod 755 "${INSTALL_DIR}/canon"

UPDATED_PROFILE=""
case ":${PATH}:" in
  *":${INSTALL_DIR}:"*) ;;
  *)
    if [ "$NO_MODIFY_PATH" != "1" ]; then
      PROFILE=""
      SHELL_NAME="$(basename "${SHELL:-}")"
      if [ "$SHELL_NAME" = "zsh" ] || [ -f "${HOME}/.zshrc" ]; then
        PROFILE="${HOME}/.zshrc"
      elif [ "$SHELL_NAME" = "bash" ] && [ -f "${HOME}/.bashrc" ]; then
        PROFILE="${HOME}/.bashrc"
      elif [ -f "${HOME}/.profile" ]; then
        PROFILE="${HOME}/.profile"
      fi
      if [ -n "$PROFILE" ]; then
        if [ ! -f "$PROFILE" ] || ! grep -Fq "${INSTALL_DIR}" "$PROFILE"; then
          printf '\n# Added by Canon installer\nexport PATH="%s:$PATH"\n' "${INSTALL_DIR}" >> "$PROFILE"
          UPDATED_PROFILE="$PROFILE"
        fi
      fi
    fi
    ;;
esac

INSTALLED_VER="$("${INSTALL_DIR}/canon" --version 2>/dev/null || echo "unknown")"
echo ""
echo "Canon v${INSTALLED_VER} installed to ${INSTALL_DIR}/canon"
if [ -n "$UPDATED_PROFILE" ]; then
  echo "Added ${INSTALL_DIR} to PATH in ${UPDATED_PROFILE} (restart shell or run: export PATH=\"${INSTALL_DIR}:\$PATH\")"
else
  case ":${PATH}:" in
    *":${INSTALL_DIR}:"*) ;;
    *) echo "Add to PATH: export PATH=\"${INSTALL_DIR}:\$PATH\"" ;;
  esac
fi
echo ""
echo "Next steps:"
echo "  canon check           # check .canon specs in your repo"
echo "  canon docs            # print offline LLM language & SpecAdapter reference"
echo "  canon skill install   # install coding-agent skill into .agents/ & .claude/"
