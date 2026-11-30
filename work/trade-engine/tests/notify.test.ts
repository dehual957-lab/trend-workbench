import assert from 'node:assert/strict';
import test from 'node:test';

import { Notifier } from '../src/notify/webhook.ts';

interface Call {
  url: string;
  body: unknown;
  headers: Record<string, string>;
}

function fakeFetch(responses: Array<{ status?: number; body: unknown }>, calls: Call[]): typeof fetch {
  let index = 0;
  return (async (input: string | URL, init: RequestInit = {}) => {
    calls.push({
      url: String(input),
      body: init.body ? JSON.parse(String(init.body)) : null,
      headers: (init.headers ?? {}) as Record<string, string>,
    });
    const next = responses[Math.min(index, responses.length - 1)]!;
    index += 1;
    return new Response(JSON.stringify(next.body), { status: next.status ?? 200 });
  }) as unknown as typeof fetch;
}

test('飞书应用机器人：先换 token，再发 post 富文本，token 会缓存', async () => {
  const calls: Call[] = [];
  const fetchImpl = fakeFetch(
    [
      { body: { code: 0, msg: 'ok', tenant_access_token: 'tok-1', expire: 7200 } },
      { body: { code: 0, msg: 'ok', data: { message_id: 'm1' } } },
      { body: { code: 0, msg: 'ok', data: { message_id: 'm2' } } },
    ],
    calls,
  );
  const notifier = new Notifier({
    feishuApp: { appId: 'app-id', appSecret: 'app-secret', chatId: 'oc_chat', receiveIdType: 'chat_id' },
    fetchImpl,
    now: () => 1_800_000_000_000,
  });
  const message = {
    level: 'INFO' as const,
    title: '实盘下单 · BTC/USDT SHORT',
    detail: '数量 0.001 · 入场 60413\n止损 60756 · TP1 60085',
    atMs: 1_800_000_000_000,
  };
  const first = await notifier.send(message);
  assert.equal(first.feishu, true);
  const second = await notifier.send(message);
  assert.equal(second.feishu, true);
  assert.equal(calls.filter((call) => call.url.includes('tenant_access_token')).length, 1, 'token 应缓存');
  const sendCall = calls.find((call) => call.url.includes('/im/v1/messages'))!;
  assert.match(sendCall.url, /receive_id_type=chat_id/);
  assert.equal(sendCall.headers.authorization, 'Bearer tok-1');
  const body = sendCall.body as { receive_id: string; msg_type: string; content: string };
  assert.equal(body.receive_id, 'oc_chat');
  assert.equal(body.msg_type, 'post');
  const post = JSON.parse(body.content) as { zh_cn: { title: string; content: Array<Array<{ tag: string; text: string }>> } };
  assert.equal(post.zh_cn.title, '实盘下单 · BTC/USDT SHORT');
  assert.equal(post.zh_cn.content.length, 3);
  assert.equal(post.zh_cn.content[1]![0]!.text, '数量 0.001 · 入场 60413');
  assert.ok(!JSON.stringify(body).includes('app-secret'), '消息体不得包含 app secret');
});

test('飞书自定义机器人 Webhook：发送 post 富文本', async () => {
  const calls: Call[] = [];
  const fetchImpl = fakeFetch([{ body: { code: 0, msg: 'success' } }], calls);
  const notifier = new Notifier({ feishuWebhook: 'https://example.invalid/hook', fetchImpl });
  const receipt = await notifier.send({ level: 'INFO', title: '实盘下单', detail: '一行', atMs: 1_800_000_000_000 });
  assert.equal(receipt.feishu, true);
  const body = calls[0]!.body as { msg_type: string; content: { post: { zh_cn: { title: string } } } };
  assert.equal(body.msg_type, 'post');
  assert.equal(body.content.post.zh_cn.title, '实盘下单');
});

test('飞书失败只记录，不抛异常', async () => {
  const calls: Call[] = [];
  const fetchImpl = fakeFetch([{ status: 500, body: { code: 12345, msg: 'boom' } }], calls);
  const notifier = new Notifier({
    feishuApp: { appId: 'a', appSecret: 's', chatId: 'c' },
    fetchImpl,
  });
  const receipt = await notifier.send({ level: 'CRITICAL', title: 'x', detail: 'y', atMs: 1 });
  assert.equal(receipt.feishu, false);
  assert.ok(receipt.errors.length > 0);
});