#!/bin/sh
# Agent entry point for macOS/Linux, including machines without Node.
set -eu

if command -v node >/dev/null 2>&1 && command -v npx >/dev/null 2>&1 &&
  node -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 22 ? 0 : 1)' >/dev/null 2>&1; then
  exec npx -y tab-ferre@latest setup --json "$@"
fi

tabferre_state=${TAB_FERRE_HOME:-"$HOME/.tab-ferre"}
tabferre_node="$tabferre_state/node"
run_local_node() {
  PATH="$tabferre_node/bin:$PATH"
  export PATH
  exec "$tabferre_node/bin/node" "$tabferre_node/lib/node_modules/npm/bin/npx-cli.js" \
    -y tab-ferre@latest setup --json "$@"
}
if [ -x "$tabferre_node/bin/node" ] &&
  "$tabferre_node/bin/node" -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 22 ? 0 : 1)' >/dev/null 2>&1; then
  run_local_node "$@"
fi

case "$(uname -s)" in
  Darwin) tabferre_os=darwin ;;
  Linux) tabferre_os=linux ;;
  *) echo 'TabFerre bootstrap supports macOS and Linux.' >&2; exit 1 ;;
esac
case "$(uname -m)" in
  arm64|aarch64) tabferre_arch=arm64 ;;
  x86_64|amd64) tabferre_arch=x64 ;;
  *) echo 'TabFerre bootstrap supports x64 and arm64.' >&2; exit 1 ;;
esac

umask 077
mkdir -p "$tabferre_state"
if ! mkdir "$tabferre_state/node-install.lock" 2>/dev/null; then
  echo 'Another Node bootstrap may be running. Retry when it finishes.' >&2
  exit 1
fi
tabferre_temp=$(mktemp -d "$tabferre_state/node-download.XXXXXX")
trap 'rm -rf "$tabferre_temp"; rmdir "$tabferre_state/node-install.lock"' EXIT
trap 'exit 1' HUP INT TERM
tabferre_dist=https://nodejs.org/dist/latest-v24.x
curl --fail --silent --show-error --location --proto '=https' --tlsv1.2 --retry 2 --max-time 120 \
  "$tabferre_dist/SHASUMS256.txt" -o "$tabferre_temp/SHASUMS256.txt"
tabferre_archive=$(awk -v suffix="-$tabferre_os-$tabferre_arch.tar.gz" \
  '$2 ~ /^node-v24\.[0-9]+\.[0-9]+-(darwin|linux)-(x64|arm64)\.tar\.gz$/ &&
   substr($2, length($2) - length(suffix) + 1) == suffix { print $2; exit }' \
  "$tabferre_temp/SHASUMS256.txt")
if [ -z "$tabferre_archive" ]; then
  echo 'A supported Node.js release could not be resolved.' >&2
  exit 1
fi
curl --fail --silent --show-error --location --proto '=https' --tlsv1.2 --retry 2 --max-time 180 \
  "$tabferre_dist/$tabferre_archive" -o "$tabferre_temp/$tabferre_archive"
tabferre_expected=$(awk -v file="$tabferre_archive" '$2 == file { print $1; exit }' "$tabferre_temp/SHASUMS256.txt")
if command -v sha256sum >/dev/null 2>&1; then
  tabferre_actual=$(sha256sum "$tabferre_temp/$tabferre_archive" | awk '{print $1}')
else
  tabferre_actual=$(shasum -a 256 "$tabferre_temp/$tabferre_archive" | awk '{print $1}')
fi
if [ "$tabferre_expected" != "$tabferre_actual" ]; then
  echo 'Node.js archive checksum mismatch.' >&2
  exit 1
fi
mkdir "$tabferre_temp/unpacked"
tar -xzf "$tabferre_temp/$tabferre_archive" -C "$tabferre_temp/unpacked" --strip-components=1
"$tabferre_temp/unpacked/bin/node" -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 22 ? 0 : 1)'
if [ -e "$tabferre_node" ]; then
  echo 'The private Node directory already exists but is unusable; inspect it before retrying.' >&2
  exit 1
fi
mv "$tabferre_temp/unpacked" "$tabferre_node"
rm -rf "$tabferre_temp"
rmdir "$tabferre_state/node-install.lock"
trap - EXIT HUP INT TERM
run_local_node "$@"
