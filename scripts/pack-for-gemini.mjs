#!/usr/bin/env node
// 生成 Gemini 代码审查包：把仓库内受版本控制的源码打包成带目录索引的纯文本。
// 使用：node scripts/pack-for-gemini.mjs [--include-tests] [--keep 30]
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, readdirSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const DEFAULT_ROOT = join(SCRIPT_DIR, '..');

const EXCLUDED_DIR_PATTERNS = [
  /(^|\/)node_modules(\/|$)/,
  /(^|\/)\.git(\/|$)/,
  /(^|\/)(dist|build|\.build|outputs|coverage|vendor|__pycache__|\.next|\.cache|\.turbo|\.idea|\.vscode)(\/|$)/,
  /(^|\/)work\/trade-engine\/(data|logs|runs|reports|funding)(\/|$)/,
  /(^|\/)phase\d+-evidence[^/]*(\/|$)/,
  /(^|\/)stage\d+-evidence[^/]*(\/|$)/,
  /(^|\/)logs(\/|$)/,
  /(^|\/)battle-audio(\/|$)/,
  /(^|\/)assets(\/|$)/,
];

const EXCLUDED_FILE_PATTERNS = [
  /(^|\/)\.env(\.|$)/i,
  /(^|\/)\.env\.example$/i,
  /(^|\/)(package-lock\.json|pnpm-lock\.yaml|yarn\.lock)$/i,
  /\.(log|zip|7z|tar|gz|rar|wav|mp3|ogg|m4a|png|jpe?g|gif|webp|ico|icns|ttf|otf|woff2?|eot|pdf|docx?|xlsx?|pptx?|sqlite3?|db|exe|dll|so|dylib|bin|wasm|map|patch|diff|jsonl|tsbuildinfo|sha256|pyc|class|jar|lock)$/i,
];

function parseArgs(argv) {
  const opts = {
    root: DEFAULT_ROOT,
    outDir: 'gemini_review',
    keep: 30,
    includeTests: false,
    maxFileKb: 256,
    trigger: 'manual',
    quiet: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--root') opts.root = argv[++i];
    else if (arg === '--out-dir') opts.outDir = argv[++i];
    else if (arg === '--keep') opts.keep = Number(argv[++i]) || opts.keep;
    else if (arg === '--max-file-kb') opts.maxFileKb = Number(argv[++i]) || opts.maxFileKb;
    else if (arg === '--trigger') opts.trigger = argv[++i];
    else if (arg === '--include-tests') opts.includeTests = true;
    else if (arg === '--quiet') opts.quiet = true;
  }
  return opts;
}

function git(root, args) {
  try {
    return execFileSync('git', args, {
      cwd: root,
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch {
    return '';
  }
}

function isTestPath(relPath) {
  return (
    /(^|\/)(tests?|__tests__)\//.test(relPath) ||
    /\.(test|spec)\.(?:ts|tsx|m?js|cjs)$/i.test(relPath)
  );
}

function listTrackedFiles(root) {
  try {
    const raw = execFileSync('git', ['ls-files', '-z'], {
      cwd: root,
      maxBuffer: 256 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    return raw
      .toString('utf8')
      .split('\0')
      .filter(Boolean)
      .sort((a, b) => a.localeCompare(b, 'en'));
  } catch {
    return [];
  }
}

function normalizeContent(text) {
  return text
    .replace(/^﻿/, '')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n');
}

function collectFiles(root, opts) {
  const included = [];
  const excluded = [];
  const exclude = (relPath, reason) => excluded.push({ path: relPath, reason });

  for (const relPath of listTrackedFiles(root)) {
    if (EXCLUDED_DIR_PATTERNS.some((re) => re.test(relPath))) {
      exclude(relPath, 'directory');
      continue;
    }
    if (!opts.includeTests && isTestPath(relPath)) {
      exclude(relPath, 'test');
      continue;
    }
    if (EXCLUDED_FILE_PATTERNS.some((re) => re.test(relPath))) {
      exclude(relPath, 'filetype');
      continue;
    }

    let buffer;
    try {
      buffer = readFileSync(join(root, relPath));
    } catch {
      exclude(relPath, 'unreadable');
      continue;
    }
    if (buffer.length > opts.maxFileKb * 1024) {
      exclude(relPath, 'too-large');
      continue;
    }
    if (buffer.subarray(0, 8192).includes(0)) {
      exclude(relPath, 'binary');
      continue;
    }

    const content = normalizeContent(buffer.toString('utf8'));
    const replacementRatio =
      (content.match(/�/g)?.length ?? 0) / Math.max(content.length, 1);
    if (replacementRatio > 0.01) {
      exclude(relPath, 'non-utf8');
      continue;
    }

    const normalized = content.endsWith('\n') ? content : `${content}\n`;
    included.push({
      path: relPath,
      content: normalized,
      lines: normalized.split('\n').length - 1,
      bytes: buffer.length,
    });
  }

  return { included, excluded };
}

function formatBytes(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}


function stamp(date) {
  const p = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}${p(date.getMonth() + 1)}${p(date.getDate())}-${p(date.getHours())}${p(date.getMinutes())}${p(date.getSeconds())}`;
}

function humanTime(date) {
  const p = (n) => String(n).padStart(2, '0');
  const offset = -date.getTimezoneOffset();
  const sign = offset >= 0 ? '+' : '-';
  const abs = Math.abs(offset);
  return `${date.getFullYear()}-${p(date.getMonth() + 1)}-${p(date.getDate())} ${p(date.getHours())}:${p(date.getMinutes())}:${p(date.getSeconds())} (UTC${sign}${p(Math.floor(abs / 60))}:${p(abs % 60)})`;
}

function buildPack(root, opts) {
  const { included, excluded } = collectFiles(root, opts);
  const now = new Date();
  const branch = git(root, ['rev-parse', '--abbrev-ref', 'HEAD']) || '(unknown)';
  const shortSha = git(root, ['rev-parse', '--short', 'HEAD']) || '';
  const subject = git(root, ['log', '-1', '--pretty=%s']) || '(no commit)';
  const totalLines = included.reduce((sum, f) => sum + f.lines, 0);
  const totalBytes = included.reduce((sum, f) => sum + f.bytes, 0);
  const charCount = included.reduce((sum, f) => sum + f.content.length, 0);

  const excludedByReason = new Map();
  for (const item of excluded) {
    excludedByReason.set(item.reason, (excludedByReason.get(item.reason) ?? 0) + 1);
  }
  const reasonLabel = {
    directory: '目录（产物/缓存/数据）',
    test: '测试文件',
    filetype: '文件类型（锁/二进制/密钥）',
    'too-large': '单文件超限',
    binary: '二进制内容',
    unreadable: '不可读',
    'non-utf8': '非 UTF-8',
  };
  const excludedSummary = [...excludedByReason.entries()]
    .map(([reason, count]) => `${reasonLabel[reason] ?? reason} ${count}`)
    .join('，');

  const width = 80;
  const border = '='.repeat(width);
  const header = [
    border,
    '趋势判断工作台 · Gemini 代码审查包',
    border,
    `生成时间：${humanTime(now)}`,
    `触发方式：${opts.trigger}`,
    `分支：${branch}`,
    `提交：${shortSha ? `${shortSha} ${subject}` : subject}`,
    `包含文件：${included.length} 个，共 ${totalLines} 行，${formatBytes(totalBytes)}（约 ${Math.round(charCount / 4 / 1000)}k tokens）`,
    `排除文件：${excluded.length} 个（${excludedSummary || '无'}）`,
    `排除规则：依赖与构建产物、日志、证据包、锁文件、二进制、敏感文件（.env 等）、测试文件${opts.includeTests ? '（本次已包含）' : ''}、单文件 > ${opts.maxFileKb} KB`,
    '说明：由 scripts/pack-for-gemini.mjs 自动生成，内容来自工作区当前文件，仅供代码审查。',
    '',
  ];

  const groups = new Map();
  for (const file of included) {
    const dir = file.path.includes('/') ? file.path.slice(0, file.path.lastIndexOf('/')) : '.';
    if (!groups.has(dir)) groups.set(dir, []);
    groups.get(dir).push(file);
  }
  const orderedGroups = [...groups.entries()].sort(([a], [b]) => a.localeCompare(b, 'en'));
  for (const [, files] of orderedGroups) {
    files.sort((a, b) => a.path.localeCompare(b.path, 'en'));
  }
  const orderedFiles = orderedGroups.flatMap(([, files]) => files);

  const startLineByPath = new Map();
  const indexTemplate = [];
  for (const [dir, files] of orderedGroups) {
    indexTemplate.push(`${dir}/`);
    for (const file of files) {
      const name = file.path.slice(dir === '.' ? 0 : dir.length + 1);
      indexTemplate.push(
        `  ${name}  (${file.lines} 行, ${formatBytes(file.bytes)})  → 正文 L@@START:${file.path}@@`,
      );
    }
  }

  const prefixTemplate = [
    ...header,
    '',
    '## 目录索引（括号内为该文件在正文中的起始行）',
    '',
    ...indexTemplate,
    '',
    '## 文件内容',
    '',
  ];

  let cursor = prefixTemplate.length + 2; // 指向正文中该文件的 FILE: 标记行
  for (const file of orderedFiles) {
    startLineByPath.set(file.path, cursor);
    cursor += 3 + file.lines + 1; // 上下边框 + 内容 + 空行
  }

  const fillStarts = (line) =>
    line.replace(/@@START:(.+?)@@$/, (_, path) => String(startLineByPath.get(path)));
  const prefixLines = prefixTemplate.map(fillStarts);

  const body = [];
  orderedFiles.forEach((file, index) => {
    body.push(border);
    body.push(`FILE ${index + 1}/${orderedFiles.length}: ${file.path}`);
    body.push(border);
    body.push(...file.content.split('\n').slice(0, -1));
    body.push('');
  });

  const text = [...prefixLines, ...body].join('\n');

  return {
    text,
    included,
    excluded,
    shortSha,
    suggestedName: `gemini-review-${stamp(now)}${shortSha ? `-${shortSha}` : ''}.txt`,
  };
}

function pruneOldPacks(outDir, keep, keepPath) {
  try {
    const entries = readdirSync(outDir)
      .filter((name) => /^gemini-review-.*\.txt$/.test(name))
      .map((name) => {
        const path = join(outDir, name);
        return { path, mtime: statSync(path).mtimeMs };
      })
      .filter((entry) => entry.path !== keepPath)
      .sort((a, b) => b.mtime - a.mtime);
    for (const entry of entries.slice(Math.max(keep - 1, 0))) {
      unlinkSync(entry.path);
    }
  } catch {
    // 清理失败不影响主流程
  }
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  const pack = buildPack(opts.root, opts);
  const outDir = join(opts.root, opts.outDir);
  mkdirSync(outDir, { recursive: true });
  const outPath = join(outDir, pack.suggestedName);
  writeFileSync(outPath, pack.text, 'utf8');
  pruneOldPacks(outDir, opts.keep, outPath);

  if (!opts.quiet) {
    const kb = (Buffer.byteLength(pack.text, 'utf8') / 1024).toFixed(1);
    process.stdout.write(
      `Gemini 审查包已生成：${outPath}\n` +
        `文件 ${pack.included.length} 个，排除 ${pack.excluded.length} 个，${kb} KB\n`,
    );
  }
}

try {
  main();
} catch (error) {
  process.stderr.write(`生成 Gemini 审查包失败：${error?.message ?? error}\n`);
  process.exitCode = 1;
}