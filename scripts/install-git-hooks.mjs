#!/usr/bin/env node
// 安装 post-commit 钩子：每次提交后自动生成 Gemini 审查包。
// 使用：node scripts/install-git-hooks.mjs
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const MARKER = 'trend-workbench:gemini-review';
const HOOK = `#!/bin/sh
# ${MARKER}
# 每次提交后生成 Gemini 代码审查包，失败不影响提交。
ROOT="$(git rev-parse --show-toplevel 2>/dev/null)"
[ -z "$ROOT" ] && exit 0

NODE_BIN="$(command -v node 2>/dev/null)"
if [ -z "$NODE_BIN" ]; then
  for candidate in "/c/Program Files/nodejs/node.exe" "/c/Program Files (x86)/nodejs/node.exe" "$HOME/AppData/Roaming/nvm/current/node.exe" "/usr/local/bin/node" "/usr/bin/node"; do
    if [ -x "$candidate" ]; then NODE_BIN="$candidate"; break; fi
  done
fi
[ -z "$NODE_BIN" ] && exit 0
[ -f "$ROOT/scripts/pack-for-gemini.mjs" ] || exit 0

"$NODE_BIN" "$ROOT/scripts/pack-for-gemini.mjs" --trigger post-commit --quiet >/dev/null 2>&1 || true
exit 0
`;

function main() {
  let hooksDir;
  try {
    hooksDir = execFileSync('git', ['rev-parse', '--git-path', 'hooks'], {
      cwd: ROOT,
      encoding: 'utf8',
    }).trim();
  } catch {
    throw new Error('当前目录不是 git 仓库');
  }

  const target = join(ROOT, hooksDir, 'post-commit');
  if (existsSync(target)) {
    const existing = readFileSync(target, 'utf8');
    if (existing.includes(MARKER)) {
      writeFileSync(target, HOOK, 'utf8');
      chmodSync(target, 0o755);
      process.stdout.write(`已更新 post-commit 钩子：${target}\n`);
      return;
    }
    const backup = `${target}.bak-${Date.now()}`;
    copyFileSync(target, backup);
    process.stdout.write(`已备份原有钩子：${backup}\n`);
  } else {
    mkdirSync(dirname(target), { recursive: true });
  }

  writeFileSync(target, HOOK, 'utf8');
  chmodSync(target, 0o755);
  process.stdout.write(`已安装 post-commit 钩子：${target}\n`);
}

try {
  main();
} catch (error) {
  process.stderr.write(`安装失败：${error?.message ?? error}\n`);
  process.exitCode = 1;
}