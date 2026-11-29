/**
 * 通知 webhook（契约 §二 notify/webhook.ts）：飞书 / Telegram。
 *
 * 通知是「尽力而为」：任何失败只写日志，绝不阻塞或打断交易主流程——
 * 一条飞书 500 错误不应该让已经挂上的保护单变成裸奔。
 */
export type NotifyLevel = 'INFO' | 'WARN' | 'CRITICAL';

export interface NotifierOptions {
  feishuWebhook?: string | null;
  telegramBotToken?: string | null;
  telegramChatId?: string | null;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  logger?: (line: string) => void;
  now?: () => number;
}

export interface NotifyMessage {
  level: NotifyLevel;
  title: string;
  detail: string;
  atMs?: number;
}

export interface NotifyReceipt {
  feishu: boolean | null;
  telegram: boolean | null;
  errors: string[];
}

export class Notifier {
  private readonly options: NotifierOptions;
  private readonly log: (line: string) => void;

  constructor(options: NotifierOptions = {}) {
    this.options = options;
    this.log = options.logger ?? (() => {});
  }

  get enabled(): boolean {
    return Boolean(this.options.feishuWebhook || (this.options.telegramBotToken && this.options.telegramChatId));
  }

  async send(message: NotifyMessage): Promise<NotifyReceipt> {
    const receipt: NotifyReceipt = { feishu: null, telegram: null, errors: [] };
    const atMs = message.atMs ?? (this.options.now ? this.options.now() : Date.now());
    const text = `[${message.level}] ${message.title}\n${message.detail}\n${new Date(atMs).toISOString()}`;

    if (this.options.feishuWebhook) {
      receipt.feishu = await this.post(this.options.feishuWebhook, {
        msg_type: 'text',
        content: { text },
      }, receipt);
    }
    if (this.options.telegramBotToken && this.options.telegramChatId) {
      const url = `https://api.telegram.org/bot${this.options.telegramBotToken}/sendMessage`;
      receipt.telegram = await this.post(
        url,
        { chat_id: this.options.telegramChatId, text, disable_web_page_preview: true },
        receipt,
      );
    }
    if (receipt.errors.length > 0) this.log(`[notify] 部分推送失败: ${receipt.errors.join(' | ')}`);
    return receipt;
  }

  private async post(url: string, body: unknown, receipt: NotifyReceipt): Promise<boolean> {
    const fetchImpl = this.options.fetchImpl ?? fetch;
    try {
      const response = await fetchImpl(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(this.options.timeoutMs ?? 5000),
      });
      if (!response.ok) {
        receipt.errors.push(`${new URL(url).host} HTTP ${response.status}`);
        return false;
      }
      return true;
    } catch (error) {
      receipt.errors.push(`${safeHost(url)}: ${(error as Error).message}`);
      return false;
    }
  }
}

function safeHost(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return 'invalid-url';
  }
}

export function createNotifierFromConfig(config: {
  notify: { feishuWebhook: string | null; telegramBotToken: string | null; telegramChatId: string | null };
}, logger?: (line: string) => void): Notifier {
  return new Notifier({
    feishuWebhook: config.notify.feishuWebhook,
    telegramBotToken: config.notify.telegramBotToken,
    telegramChatId: config.notify.telegramChatId,
    logger,
  });
}
