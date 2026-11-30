/**
 * 通知 webhook（契约 §二 notify/webhook.ts）：飞书 / Telegram。
 *
 * 飞书优先使用「应用机器人」：app_id/app_secret 换 tenant_access_token，
 * 再调用 im/v1/messages 发送 `post` 富文本；没有应用凭证时回退到自定义机器人 Webhook。
 *
 * 通知是「尽力而为」：任何失败只写日志，绝不阻塞或打断交易主流程——
 * 一条飞书 500 错误不应该让已经挂上的保护单变成裸奔。
 */
export type NotifyLevel = 'INFO' | 'WARN' | 'CRITICAL';

export interface FeishuAppOptions {
  appId: string;
  appSecret: string;
  chatId: string;
  receiveIdType?: 'chat_id' | 'open_id' | 'email' | 'user_id';
  baseUrl?: string;
}

export interface NotifierOptions {
  feishuWebhook?: string | null;
  feishuApp?: FeishuAppOptions | null;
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

interface FeishuPost {
  zh_cn: {
    title: string;
    content: Array<Array<{ tag: 'text'; text: string }>>;
  };
}

/** 标题 + 每行一段的富文本（post）消息体。 */
export function buildFeishuPost(message: NotifyMessage, atMs: number): FeishuPost {
  const lines = [`[${message.level}] ${new Date(atMs).toISOString()}`, ...message.detail.split('\n')].filter(
    (line) => line.length > 0,
  );
  return {
    zh_cn: {
      title: message.title,
      content: lines.map((line) => [{ tag: 'text' as const, text: line }]),
    },
  };
}

export class Notifier {
  private readonly options: NotifierOptions;
  private readonly log: (line: string) => void;
  private feishuToken: string | null = null;
  private feishuTokenExpiresAt = 0;

  constructor(options: NotifierOptions = {}) {
    this.options = options;
    this.log = options.logger ?? (() => {});
  }

  get enabled(): boolean {
    return Boolean(
      this.options.feishuApp ||
        this.options.feishuWebhook ||
        (this.options.telegramBotToken && this.options.telegramChatId),
    );
  }

  async send(message: NotifyMessage): Promise<NotifyReceipt> {
    const receipt: NotifyReceipt = { feishu: null, telegram: null, errors: [] };
    const atMs = message.atMs ?? (this.options.now ? this.options.now() : Date.now());
    const text = `[${message.level}] ${message.title}\n${message.detail}\n${new Date(atMs).toISOString()}`;
    const post = buildFeishuPost(message, atMs);

    if (this.options.feishuApp) {
      receipt.feishu = await this.sendFeishuApp(post, receipt);
    } else if (this.options.feishuWebhook) {
      receipt.feishu = await this.sendFeishuWebhook(post, receipt);
    }
    if (this.options.telegramBotToken && this.options.telegramChatId) {
      const url = `https://api.telegram.org/bot${this.options.telegramBotToken}/sendMessage`;
      receipt.telegram = await this.postTelegram(url, { chat_id: this.options.telegramChatId, text, disable_web_page_preview: true }, receipt);
    }
    if (receipt.errors.length > 0) this.log(`[notify] 部分推送失败: ${receipt.errors.join(' | ')}`);
    return receipt;
  }

  private async feishuAccessToken(): Promise<string | null> {
    const app = this.options.feishuApp!;
    const now = this.options.now ? this.options.now() : Date.now();
    if (this.feishuToken && now < this.feishuTokenExpiresAt) return this.feishuToken;
    const base = (app.baseUrl ?? 'https://open.feishu.cn').replace(/\/+$/, '');
    const fetchImpl = this.options.fetchImpl ?? fetch;
    try {
      const response = await fetchImpl(`${base}/open-apis/auth/v3/tenant_access_token/internal`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ app_id: app.appId, app_secret: app.appSecret }),
        signal: AbortSignal.timeout(this.options.timeoutMs ?? 5000),
      });
      const body = (await response.json()) as { code?: number; msg?: string; tenant_access_token?: string; expire?: number };
      if (!response.ok || body.code !== 0 || !body.tenant_access_token) {
        this.log(`[notify] 飞书 tenant token 失败: HTTP ${response.status} code=${body.code ?? '?'} ${body.msg ?? ''}`);
        return null;
      }
      this.feishuToken = body.tenant_access_token;
      this.feishuTokenExpiresAt = now + Math.max(60, Number(body.expire ?? 7200) - 60) * 1000;
      return this.feishuToken;
    } catch (error) {
      this.log(`[notify] 飞书 tenant token 异常: ${(error as Error).message}`);
      return null;
    }
  }

  private async sendFeishuApp(post: FeishuPost, receipt: NotifyReceipt): Promise<boolean> {
    const app = this.options.feishuApp!;
    const token = await this.feishuAccessToken();
    if (!token) {
      receipt.errors.push('feishu-app: token');
      return false;
    }
    const base = (app.baseUrl ?? 'https://open.feishu.cn').replace(/\/+$/, '');
    const receiveIdType = app.receiveIdType ?? 'chat_id';
    const fetchImpl = this.options.fetchImpl ?? fetch;
    try {
      const response = await fetchImpl(
        `${base}/open-apis/im/v1/messages?receive_id_type=${encodeURIComponent(receiveIdType)}`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
          body: JSON.stringify({ receive_id: app.chatId, msg_type: 'post', content: JSON.stringify(post) }),
          signal: AbortSignal.timeout(this.options.timeoutMs ?? 5000),
        },
      );
      const body = (await response.json().catch(() => ({}))) as { code?: number; msg?: string };
      if (!response.ok || body.code !== 0) {
        receipt.errors.push(`feishu-app: HTTP ${response.status} code=${body.code ?? '?'} ${body.msg ?? ''}`);
        return false;
      }
      return true;
    } catch (error) {
      receipt.errors.push(`feishu-app: ${(error as Error).message}`);
      return false;
    }
  }

  private async sendFeishuWebhook(post: FeishuPost, receipt: NotifyReceipt): Promise<boolean> {
    const fetchImpl = this.options.fetchImpl ?? fetch;
    try {
      const response = await fetchImpl(this.options.feishuWebhook!, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ msg_type: 'post', content: { post } }),
        signal: AbortSignal.timeout(this.options.timeoutMs ?? 5000),
      });
      const body = (await response.json().catch(() => ({}))) as { code?: number; msg?: string; StatusCode?: number };
      const code = body.code ?? body.StatusCode ?? 0;
      if (!response.ok || code !== 0) {
        receipt.errors.push(`feishu-webhook: HTTP ${response.status} code=${code} ${body.msg ?? ''}`);
        return false;
      }
      return true;
    } catch (error) {
      receipt.errors.push(`feishu-webhook: ${(error as Error).message}`);
      return false;
    }
  }

  private async postTelegram(url: string, body: unknown, receipt: NotifyReceipt): Promise<boolean> {
    const fetchImpl = this.options.fetchImpl ?? fetch;
    try {
      const response = await fetchImpl(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(this.options.timeoutMs ?? 5000),
      });
      if (!response.ok) {
        receipt.errors.push(`telegram HTTP ${response.status}`);
        return false;
      }
      return true;
    } catch (error) {
      receipt.errors.push(`telegram: ${(error as Error).message}`);
      return false;
    }
  }
}

export function createNotifierFromConfig(
  config: {
    notify: {
      feishuWebhook: string | null;
      feishuAppId: string | null;
      feishuAppSecret: string | null;
      feishuChatId: string | null;
      feishuReceiveIdType?: 'chat_id' | 'open_id' | 'email' | 'user_id';
      telegramBotToken: string | null;
      telegramChatId: string | null;
    };
  },
  logger?: (line: string) => void,
): Notifier {
  const app =
    config.notify.feishuAppId && config.notify.feishuAppSecret && config.notify.feishuChatId
      ? {
          appId: config.notify.feishuAppId,
          appSecret: config.notify.feishuAppSecret,
          chatId: config.notify.feishuChatId,
          receiveIdType: config.notify.feishuReceiveIdType ?? 'chat_id',
        }
      : null;
  return new Notifier({
    feishuWebhook: config.notify.feishuWebhook,
    feishuApp: app,
    telegramBotToken: config.notify.telegramBotToken,
    telegramChatId: config.notify.telegramChatId,
    logger,
  });
}