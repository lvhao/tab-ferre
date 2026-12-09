#!/usr/bin/env bash
# Create step for the "instabox" Orca environment recipe.
#
# The recipe reuses one existing Instabox machine instead of creating a machine
# per workspace, so it only readies the host, keeps the repo checkout current and
# hands Orca an SSH connection. Nothing is destroyed when the workspace goes away.
set -euo pipefail

script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
state_file="$script_dir/instabox-state.json"

fail() {
  printf 'instabox recipe: %s\n' "$*" >&2
  exit 1
}

json_field() {
  # json_field <file> <key>
  node -e '
    const fs = require("node:fs");
    const [file, key] = process.argv.slice(1);
    const value = JSON.parse(fs.readFileSync(file, "utf8"))[key];
    if (value === undefined || value === null) process.exit(3);
    process.stdout.write(String(value));
  ' "$1" "$2"
}

instabox_bin="${INSTABOX_BIN:-}"
if [ -z "$instabox_bin" ]; then
  instabox_bin="$(command -v instabox || true)"
fi
[ -n "$instabox_bin" ] || fail "instabox CLI not found; install it or set INSTABOX_BIN"

machine="${INSTABOX_MACHINE:-}"
if [ -z "$machine" ] && [ -f "$state_file" ]; then
  machine="$(json_field "$state_file" machine || true)"
fi
machine="${machine:-ibox}"

project_root="${ORCA_ENV_PROJECT_ROOT:-}"
if [ -z "$project_root" ] && [ -f "$state_file" ]; then
  project_root="$(json_field "$state_file" projectRoot || true)"
fi
project_root="${project_root:-/data/home/tab-ferre}"

repo_url="${ORCA_REPO_URL:-}"
if [ -z "$repo_url" ] && [ -f "$state_file" ]; then
  repo_url="$(json_field "$state_file" repoUrl || true)"
fi
repo_url="${repo_url:-https://github.com/lvhao/tab-ferre.git}"
case "$repo_url" in
  git@github.com:*) repo_url="https://github.com/${repo_url#git@github.com:}" ;;
  ssh://git@github.com/*) repo_url="https://github.com/${repo_url#ssh://git@github.com/}" ;;
esac

repo_ref="${ORCA_REPO_REF:-}"
if [ -z "$repo_ref" ] && [ -f "$state_file" ]; then
  repo_ref="$(json_field "$state_file" repoRef || true)"
fi

if ! machine_json="$("$instabox_bin" get "$machine" --json 2>/dev/null)"; then
  fail "Instabox machine '$machine' not found; create it once with: instabox create --name $machine --template agent-browser"
fi

machine_state="$(printf '%s' "$machine_json" | node -e '
  let input = "";
  process.stdin.on("data", chunk => (input += chunk));
  process.stdin.on("end", () => {
    const machine = JSON.parse(input);
    process.stdout.write(String(machine.state || machine.desiredState || ""));
  });
')"
if [ "$machine_state" != "running" ]; then
  printf 'instabox recipe: starting machine %s\n' "$machine" >&2
  "$instabox_bin" start "$machine" --json >/dev/null
fi

token_json="$("$instabox_bin" ssh-token "$machine" --ttl never --json)"
token_field() {
  printf '%s' "$token_json" | node -e '
    let input = "";
    process.stdin.on("data", chunk => (input += chunk));
    process.stdin.on("end", () => {
      const value = JSON.parse(input)[process.argv[1]];
      if (value === undefined || value === null || value === "") process.exit(3);
      process.stdout.write(String(value));
    });
  ' "$1"
}
ssh_host="$(token_field host)" || fail "instabox ssh-token did not return a host"
ssh_port="$(token_field port)" || fail "instabox ssh-token did not return a port"
ssh_token="$(token_field token)" || fail "instabox ssh-token did not return a token"

remote_script=$(cat <<'REMOTE'
set -euo pipefail
export GIT_TERMINAL_PROMPT=0
if [ ! -d "$PROJECT_ROOT/.git" ]; then
  mkdir -p "$(dirname "$PROJECT_ROOT")"
  git clone "$REPO_URL" "$PROJECT_ROOT"
fi
cd "$PROJECT_ROOT"
if [ -n "$REPO_REF" ]; then
  git fetch --quiet origin "$REPO_REF"
  if [ -z "$(git status --porcelain)" ]; then
    git checkout --quiet -B "$REPO_REF" FETCH_HEAD
  else
    echo "instabox recipe: primary checkout has local changes; leaving its branch alone" >&2
  fi
else
  git fetch --quiet origin
fi
REMOTE
)

printf 'instabox recipe: syncing %s at %s (%s)\n' "$machine" "$project_root" "$repo_ref" >&2
"$instabox_bin" exec "$machine" --timeout 600 \
  --env "PROJECT_ROOT=$project_root" \
  --env "REPO_URL=$repo_url" \
  --env "REPO_REF=$repo_ref" \
  -- "$remote_script" 1>&2 || fail "failed to sync the repository on $machine"

node -e '
  const [host, port, token, projectRoot] = process.argv.slice(1);
  process.stdout.write(JSON.stringify({
    schemaVersion: 1,
    connection: {
      type: "ssh",
      projectRoot,
      target: {
        label: "instabox-reused",
        host,
        port: Number(port),
        username: token
      }
    }
  }) + "\n");
' "$ssh_host" "$ssh_port" "$ssh_token" "$project_root"
