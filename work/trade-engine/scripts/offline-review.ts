/**
 * AI 离线复盘 CLI。
 *
 * 默认不初始化或改写业务表，直接读取 SQLite 并输出 Markdown；只有显式 --with-ai
 * 且存在 DEEPSEEK_API_KEY 时才追加一次模型规则提案调用。
 */
import fs from 'node:fs';
import path from 'node:path';

import { openDatabase } from '../src/db/client.ts';
import {
  buildOfflineReviewReport,
  buildOfflineRuleProposalPrompt,
  formatOfflineReviewMarkdown,
} from '../src/training/offline-reviewer.ts';

interface CliOptions {
  dbPath: string;
  outPath: string | null;
  sinceDays: number;
  withAi: boolean;
}

interface ChatResponse {
  choices?: Array<{ message?: { content?: string | null } }>;
  error?: { message?: string };
}

function parseArgs(argv: string[]): CliOptions {
  let dbPath: string | null = null;
  let outPath: string | null = null;
  let sinceDays = 30;
  let withAi = false;

  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index]!;
    if (token === '--db') {
      dbPath = argv[++index] ?? null;
    } else if (token === '--out') {
      outPath = argv[++index] ?? null;
    } else if (token === '--since-days') {
      const raw = argv[++index];
      const value = Number(raw);
      if (!Number.isFinite(value) || value <= 0) throw new Error(`--since-days 必须是正数，收到 ${String(raw)}`);
      sinceDays = value;
    } else if (token === '--with-ai') {
      withAi = true;
    } else if (token === '--help' || token === '-h') {
      printUsage();
      process.exit(0);
    } else {
      throw new Error(`未知参数: ${token}`);
    }
  }

  if (!dbPath) throw new Error('缺少必填参数 --db <path>');
  return {
    dbPath: path.resolve(dbPath),
    outPath: outPath === null ? null : path.resolve(outPath),
    sinceDays,
    withAi,
  };
}

function printUsage(): void {
  console.log(
    '用法: node --experimental-strip-types scripts/offline-review.ts --db <path> [--out <mdPath>] [--since-days 30] [--with-ai]',
  );
}

async function callAiForProposal(system: string, user: string): Promise<string> {
  const apiKey = process.env.DEEPSEEK_API_KEY?.trim();
  if (!apiKey) throw new Error('未设置 DEEPSEEK_API_KEY');
  const baseUrl = (process.env.DEEPSEEK_BASE_URL ?? 'https://api.deepseek.com/v1').replace(/\/+$/, '');
  const model = process.env.DEEPSEEK_MODEL ?? 'deepseek-chat';
  const timeoutMs = Number(process.env.DEEPSEEK_TIMEOUT_MS ?? 90_000);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error('AI review timeout')), timeoutMs);
  (timer as unknown as { unref?: () => void }).unref?.();

  try {
    const response = await fetch(`${baseUrl}/chat/completions`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model,
        messages: [
          { role: 'system', content: system },
          { role: 'user', content: user },
        ],
        temperature: 0.1,
        max_tokens: 1800,
        stream: false,
      }),
      signal: controller.signal,
    });
    const text = await response.text();
    if (!response.ok) throw new Error(`HTTP ${response.status}: ${text.slice(0, 500)}`);
    const parsed = JSON.parse(text) as ChatResponse;
    const content = parsed.choices?.[0]?.message?.content?.trim();
    if (!content) throw new Error(parsed.error?.message ?? 'AI 响应没有 choices[0].message.content');
    return content;
  } finally {
    clearTimeout(timer);
  }
}

async function main(): Promise<void> {
  let options: CliOptions;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error((error as Error).message);
    printUsage();
    process.exitCode = 1;
    return;
  }

  if (!fs.existsSync(options.dbPath) || !fs.statSync(options.dbPath).isFile()) {
    throw new Error(`数据库文件不存在: ${options.dbPath}`);
  }

  const db = openDatabase({ filePath: options.dbPath });
  let markdown: string;
  try {
    const sinceMs = Date.now() - options.sinceDays * 24 * 60 * 60 * 1000;
    const report = buildOfflineReviewReport(db, { sinceMs });
    markdown = formatOfflineReviewMarkdown(report);

    if (options.withAi) {
      if (!process.env.DEEPSEEK_API_KEY?.trim()) {
        markdown += '\n## AI 规则迭代建议\n\n未调用 AI：未设置 `DEEPSEEK_API_KEY`。\n';
      } else {
        try {
          const prompt = buildOfflineRuleProposalPrompt(report);
          const answer = await callAiForProposal(prompt.system, prompt.user);
          markdown += `\n## AI 规则迭代建议\n\n${
            answer.startsWith('{') ? `\`\`\`json\n${answer}\n\`\`\`` : answer
          }\n`;
        } catch (error) {
          markdown += `\n## AI 规则迭代建议\n\n调用失败，保留离线报告：${(error as Error).message}\n`;
        }
      }
    }
  } finally {
    db.close();
  }

  if (options.outPath) {
    fs.mkdirSync(path.dirname(options.outPath), { recursive: true });
    fs.writeFileSync(options.outPath, markdown, 'utf8');
    console.log(`[offline-review] 已写出 ${options.outPath}`);
  } else {
    process.stdout.write(markdown);
  }
}

await main().catch((error: unknown) => {
  console.error(`[offline-review] ${(error as Error).message}`);
  process.exitCode = 1;
});
