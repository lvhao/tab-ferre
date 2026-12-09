#!/usr/bin/env bash
# Setup step for the "instabox" Orca environment recipe.
# Runs inside the workspace checkout on the Instabox machine.
set -euo pipefail

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$repo_root"

node -e '
  const major = Number(process.versions.node.split(".")[0]);
  if (!Number.isInteger(major) || major < 22) {
    console.error(`Node.js 22 or newer is required, found ${process.versions.node}`);
    process.exit(1);
  }
'

if [ -f package-lock.json ]; then
  npm ci --no-audit --no-fund
else
  npm install --no-audit --no-fund
fi

node -e 'require("./package.json")'
printf 'tab-ferre dependencies installed in %s\n' "$repo_root"
