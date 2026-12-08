#!/usr/bin/env bash
# Exercise the candidate Node runtime on real WSL 2 before a release tag exists.
set -euo pipefail
[[ "$WSL_DISTRO_NAME" == Skoobi-CI && "$(id -un)" == skoobici ]]
repo="$(pwd -P)"
scratch="$(mktemp -d)"
trap 'rm -rf -- "$scratch"' EXIT
export HOME="$scratch/home" HUSKY=0 CI=true
cache="$HOME/.local/share/skoobi-windows"
stage="$scratch/stage"
app="$scratch/app"
legacy_bin="$cache/node-v22.23.5-linux-x64/bin"
mkdir -p "$HOME/.local/bin" "$legacy_bin" "$stage" "$app"
export PATH="$HOME/.local/bin:/usr/local/bin:/usr/bin:/bin"

# Simulate the previous installer's node/npm links and an independently owned npx.
for tool in node npm; do
  ln -s /bin/false "$legacy_bin/$tool"
  ln -s "$legacy_bin/$tool" "$HOME/.local/bin/$tool"
done
printf '#!/bin/sh\nexit 42\n' > "$HOME/.local/bin/npx"
chmod 755 "$HOME/.local/bin/npx"
user_npx="$(sha256sum "$HOME/.local/bin/npx")"

git -c safe.directory="$repo" -C "$repo" archive HEAD | tar -xf - -C "$app"
source "$app/scripts/windows/node-runtime.sh"
tag="v$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["version"])' "$app/package.json")"
prepare_wsl_node "$tag" "$cache" "$stage"
prepare_wsl_node "$tag" "$cache" "$stage"
actual="$(node -p 'process.execPath')"
test "$(node -p 'process.versions.node.split(".")[0]')" = 26
test "$HOME/.local/bin/node" -ef "$actual"
test "$HOME/.local/bin/npm" -ef "$(command -v npm)"
test "$(sha256sum "$HOME/.local/bin/npx")" = "$user_npx"

npm --prefix "$app" ci --no-audit --no-fund
npm --prefix "$app/agent/runner" ci --no-audit --no-fund
(cd "$app" && node --input-type=commonjs <<'NODE'
const assert = require('node:assert/strict');
const { createRequire } = require('node:module');
const path = require('node:path');
for (const manifest of ['package.json', 'agent/runner/package.json']) {
  const load = createRequire(path.resolve(manifest));
  assert.equal(load('better-sqlite3/package.json').version, '13.2.0');
  const db = new (load('better-sqlite3'))(':memory:');
  assert.equal(db.prepare('SELECT 1').pluck().get(), 1);
  db.close();
}
const app = createRequire(path.resolve('package.json'));
const sandbox = createRequire(app.resolve('@anthropic-ai/sandbox-runtime'));
assert.equal(sandbox.resolve('zod/package.json'), app.resolve('zod/package.json'));
const runner = createRequire(path.resolve('agent/runner/package.json'));
const child = runner('cross-spawn').sync(process.execPath, ['-p', '6 * 7'], { encoding: 'utf8' });
assert.equal(child.status, 0);
assert.equal(child.stdout.trim(), '42');
NODE
)
mkdir -p "$scratch/prefix/instances/ci"
bash "$app/scripts/install.sh" --print-service linux --prefix "$scratch/prefix" --instance ci > "$scratch/skoobi-ci.service"
grep -Fq "ExecStart=\":$actual\"" "$scratch/skoobi-ci.service"
