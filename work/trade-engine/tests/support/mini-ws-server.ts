/**
 * 极简 WebSocket 服务端（测试专用，RFC 6455 握手 + 服务端文本帧）。
 *
 * 只为混沌用例「WS 断流 60s」服务：先正常推几帧 kline，然后停止推送
 * （连接保持打开），观察守护进程的看门狗是否把 feed_status 打成 HALT_NEW_ENTRIES。
 * 不实现客户端掩码解析/分片/压缩——测试里我们只需要服务端单向发帧。
 */
import crypto from 'node:crypto';
import http from 'node:http';
import type { AddressInfo, Socket } from 'node:net';

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

export class MiniWsServer {
  private server: http.Server | null = null;
  private port = 0;
  private readonly sockets = new Set<Socket>();
  private timer: NodeJS.Timeout | null = null;
  private frameCount = 0;
  private autoPong = false;

  /** 对每个客户端帧回一个 WS API 风格的 pong（用于 wsapi 心跳模式测试）。 */
  respondToClientFrames(): void {
    this.autoPong = true;
  }

  stopResponding(): void {
    this.autoPong = false;
  }

  async start(): Promise<number> {
    this.server = http.createServer((_req, res) => {
      res.writeHead(426, { 'content-type': 'text/plain' });
      res.end('upgrade required');
    });
    this.server.on('upgrade', (req, socket: Socket) => {
      const key = String(req.headers['sec-websocket-key'] ?? '');
      const accept = crypto.createHash('sha1').update(key + WS_GUID).digest('base64');
      socket.write(
        'HTTP/1.1 101 Switching Protocols\r\n' +
          'Upgrade: websocket\r\n' +
          'Connection: Upgrade\r\n' +
          `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
      );
      this.sockets.add(socket);
      socket.on('close', () => this.sockets.delete(socket));
      socket.on('error', () => this.sockets.delete(socket));
      socket.on('data', () => {
        // 忽略客户端帧内容；wsapi 模式下回一个 pong 即可证明双向通道活着
        if (this.autoPong && !socket.destroyed) {
          socket.write(encodeTextFrame('{"id":1,"status":200,"result":{}}'));
        }
      });
    });
    await new Promise<void>((resolve) => {
      this.server!.listen(0, '127.0.0.1', () => resolve());
    });
    this.port = (this.server!.address() as AddressInfo).port;
    return this.port;
  }

  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    for (const socket of this.sockets) socket.destroy();
    this.sockets.clear();
    if (!this.server) return;
    await new Promise<void>((resolve) => this.server!.close(() => resolve()));
    this.server = null;
  }

  get url(): string {
    return `ws://127.0.0.1:${this.port}`;
  }

  get connections(): number {
    return this.sockets.size;
  }

  get frames(): number {
    return this.frameCount;
  }

  /** 开始按 intervalMs 周期推送帧 */
  startFrames(intervalMs: number, buildFrame: () => unknown): void {
    if (this.timer) clearInterval(this.timer);
    const push = () => {
      const payload = JSON.stringify(buildFrame());
      this.broadcastText(payload);
    };
    push();
    this.timer = setInterval(push, intervalMs);
    if (typeof this.timer === 'object' && this.timer && 'unref' in this.timer) {
      (this.timer as unknown as { unref: () => void }).unref();
    }
  }

  /** 停止推送但保持连接打开 —— 这正是「断流 60s」要模拟的情形 */
  stopFrames(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  broadcastText(text: string): void {
    const frame = encodeTextFrame(text);
    for (const socket of this.sockets) {
      if (!socket.destroyed) socket.write(frame);
    }
    this.frameCount += 1;
  }
}

function encodeTextFrame(text: string): Buffer {
  const payload = Buffer.from(text, 'utf8');
  return payload.length < 126
    ? Buffer.concat([Buffer.from([0x81, payload.length]), payload])
    : Buffer.concat([Buffer.from([0x81, 126, payload.length >> 8, payload.length & 0xff]), payload]);
}

export function klineFrame(symbol: string, barOpenMs: number, closed: boolean): unknown {
  return {
    stream: `${symbol.toLowerCase()}@kline_1h`,
    data: {
      e: 'kline',
      s: symbol,
      k: {
        t: barOpenMs,
        T: barOpenMs + 3_600_000 - 1,
        s: symbol,
        i: '1h',
        x: closed,
      },
    },
  };
}
