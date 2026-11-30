#!/usr/bin/env node
// 全局安装 Gemini 审查包钩子：接管所有仓库的 post-commit，生成 gemini_review/ 审查包。
// 使用：node scripts/install-global-git-hooks.mjs [--force] [--uninstall]
import { execFileSync } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const PACK_SRC = join(ROOT, 'scripts', 'pack-for-gemini.mjs');
const MARK = 'gemini-review-global-hook';
const HOME = homedir();
const BASE_DIR = join(HOME, '.config', 'git');
const HOOKS_DIR = join(BASE_DIR, 'hooks');
const SUPPORT_DIR = join(BASE_DIR, 'gemini-review');
const PACK_DEST = join(SUPPORT_DIR, 'pack-for-gemini.mjs');

const FORWARD_HOOKS = [
  'applypatch-msg',
  'pre-applypatch',
  'post-applypatch',
  'pre-commit',
  'pre-merge-commit',
  'prepare-commit-msg',
  'commit-msg',
  'pre-rebase',
  'post-checkout',
  'post-merge',
  'pre-push',
  'pre-receive',
  'update',
  'proc-receive',
  'post-receive',
  'post-update',
  'reference-transaction',
  'push-to-checkout',
  'pre-auto-gc',
  'post-rewrite',
  'sendemail-validate',
  'fsmonitor-watchman',
  'p4-changelist',
  'p4-prepare-changelist',
  'p4-post-changelist',
  'p4-pre-submit',
  'post-index-change',
];

const SHIM = `#!/bin/sh
# ${MARK}: forward to this repository's own hook.
COMMON_DIR="$(git rev-parse --git-common-dir 2>/dev/null)" || exit 0
[ -z "$COMMON_DIR" ] && exit 0
case "$COMMON_DIR" in
  /*) ;;
  *) COMMON_DIR="$PWD/$COMMON_DIR" ;;
esac
LOCAL_HOOK="$COMMON_DIR/hooks/NAME"
[ "$LOCAL_HOOK" = "$0" ] && exit 0
[ -x "$LOCAL_HOOK" ] || exit 0
exec "$LOCAL_HOOK" "$@"
`;

const POST_COMMIT = `#!/bin/sh
# ${MARK}: build a Gemini review pack after every commit.
COMMON_DIR="$(git rev-parse --git-common-dir 2>/dev/null)" || exit 0
[ -z "$COMMON_DIR" ] && exit 0
case "$COMMON_DIR" in
  /*) ;;
  *) COMMON_DIR="$PWD/$COMMON_DIR" ;;
esac

# 先执行仓库自己的 post-commit（若是本项目安装的打包钩子则跳过，避免重复）
LOCAL_HOOK="$COMMON_DIR/hooks/post-commit"
if [ -x "$LOCAL_HOOK" ] && [ "$LOCAL_HOOK" != "$0" ] && ! grep -q "trend-workbench:gemini-review" "$LOCAL_HOOK" 2>/dev/null; then
  "$LOCAL_HOOK" "$@" || true
fi

[ "$GEMINI_REVIEW_DISABLE" = "1" ] && exit 0

ROOT="$(git rev-parse --show-toplevel 2>/dev/null)" || exit 0
[ -z "$ROOT" ] && exit 0
[ "$(git rev-parse --is-bare-repository 2>/dev/null)" = "true" ] && exit 0
[ -f "$ROOT/.gemini-review-off" ] && exit 0

NODE_BIN="$(command -v node 2>/dev/null)"
if [ -z "$NODE_BIN" ]; then
  for candidate in "/c/Program Files/nodejs/node.exe" "/c/Program Files (x86)/nodejs/node.exe" "$HOME/AppData/Roaming/nvm/current/node.exe" "$HOME/AppData/Local/Volta/bin/node.exe" "/usr/local/bin/node" "/opt/homebrew/bin/node" "/usr/bin/node"; do
    if [ -x "$candidate" ]; then NODE_BIN="$candidate"; break; fi
  done
fi
[ -z "$NODE_BIN" ] && exit 0

SCRIPT="$(git config --global --get geminiReview.packScript 2>/dev/null)"
[ -f "$SCRIPT" ] || SCRIPT="$HOME/.config/git/gemini-review/pack-for-gemini.mjs"
PROJECT_SCRIPT="$ROOT/scripts/pack-for-gemini.mjs"
if [ -f "$PROJECT_SCRIPT" ] && grep -q "Gemini 代码审查包" "$PROJECT_SCRIPT" 2>/dev/null; then
  SCRIPT="$PROJECT_SCRIPT"
fi
[ -f "$SCRIPT" ] || exit 0

# 产物忽略写入仓库本地的 info/exclude，不改动 .gitignore
EXCLUDE="$COMMON_DIR/info/exclude"
mkdir -p "$COMMON_DIR/info" 2>/dev/null
if ! grep -qxF "gemini_review/" "$EXCLUDE" 2>/dev/null; then
  {
    printf '\\n# ${MARK}\\n'
    printf 'gemini_review/\\n'
  } >> "$EXCLUDE" 2>/dev/null
fi

"$NODE_BIN" "$SCRIPT" --root "$ROOT" --out-dir gemini_review --trigger post-commit --quiet >/dev/null 2>&1 || true
exit 0
`;

function runGit(args) {
  try {
    return execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch {
    return '';
  }
}

function toGitPath(path) {
  return path.replace(/\\/g, '/');
}

function backupIfForeign(target) {
  if (!existsSync(target)) return;
  const existing = readFileSync(target, 'utf8');
  if (existing.includes(MARK)) return;
  const backup = `${target}.bak-${Date.now()}`;
  copyFileSync(target, backup);
  process.stdout.write(`已备份原有钩子：${backup}\n`);
}

function writeHook(name, content) {
  const target = join(HOOKS_DIR, name);
  backupIfForeign(target);
  writeFileSync(target, content, 'utf8');
  chmodSync(target, 0o755);
}

function install() {
  if (!existsSync(PACK_SRC)) throw new Error(`缺少打包脚本：${PACK_SRC}`);
  mkdirSync(HOOKS_DIR, { recursive: true });
  mkdirSync(SUPPORT_DIR, { recursive: true });
  copyFileSync(PACK_SRC, PACK_DEST);
  chmodSync(PACK_DEST, 0o755);

  for (const name of FORWARD_HOOKS) {
    writeHook(name, SHIM.replace('NAME', name));
  }
  writeHook('post-commit', POST_COMMIT);

  const target = toGitPath(HOOKS_DIR);
  const current = runGit(['config', '--global', '--get', 'core.hooksPath']);
  const force = process.argv.includes('--force');
  if (current && current !== target && !force) {
    throw new Error(
      `全局 core.hooksPath 已设置为 ${current}，为避免破坏现有钩子已中止。确认替换请加 --force。`,
    );
  }
  runGit(['config', '--global', 'core.hooksPath', target]);
  runGit(['config', '--global', 'geminiReview.packScript', toGitPath(PACK_DEST)]);

  process.stdout.write(
    `全局钩子已安装：${HOOKS_DIR}\n` +
      `打包脚本：${PACK_DEST}\n` +
      `core.hooksPath = ${target}\n` +
      '所有仓库提交后都会生成 gemini_review/；仓库自身的钩子会先被转发执行。\n' +
      '临时关闭：设置环境变量 GEMINI_REVIEW_DISABLE=1，或在仓库根目录放 .gemini-review-off。\n',
  );
}

function uninstall() {
  const target = toGitPath(HOOKS_DIR);
  const current = runGit(['config', '--global', '--get', 'core.hooksPath']);
  if (current === target) {
    runGit(['config', '--global', '--unset', 'core.hooksPath']);
  }
  runGit(['config', '--global', '--unset', 'geminiReview.packScript']);

  for (const name of [...FORWARD_HOOKS, 'post-commit']) {
    const targetFile = join(HOOKS_DIR, name);
    if (!existsSync(targetFile)) continue;
    if (readFileSync(targetFile, 'utf8').includes(MARK)) {
      rmSync(targetFile, { force: true });
    }
  }
  rmSync(SUPPORT_DIR, { recursive: true, force: true });
  process.stdout.write('全局 Gemini 审查包钩子已卸载。\n');
}

try {
  if (process.argv.includes('--uninstall')) uninstall();
  else install();
} catch (error) {
  process.stderr.write(`安装失败：${error?.message ?? error}\n`);
  process.exitCode = 1;
}