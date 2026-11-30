/**
 * 1h 收线对齐调度器（契约 §二 scheduler.ts / §三 3.2「收线后 5 秒」）。
 *
 * 定时点：t = k·3600s + 5000ms。所有计算都用毫秒整数，避免跨时区/DST 干扰。
 * 单飞：上一轮 tick 没跑完就不再起新的（收线扫描包含 DeepSeek 15s 超时，
 * 最坏情况会横跨下一次收线——宁可跳过一次也不并发下单）。
 */
import { expectedLatestClosedBarOpenMs } from './stale-guard.ts';

export interface SchedulerTick {
  firedAtMs: number;
  /** 本次要处理的目标 K 线开盘时间（毫秒） */
  barOpenMs: number;
  catchUpBars: number;
}

export interface BarSchedulerOptions {
  barIntervalMs: number;
  entryOffsetMs: number;
  catchUpMaxBars: number;
  onTick: (tick: SchedulerTick) => Promise<void> | void;
  now?: () => number;
  logger?: (line: string) => void;
  /** 测试注入：不用真实 setTimeout */
  setTimeoutImpl?: (fn: () => void, ms: number) => unknown;
  clearTimeoutImpl?: (handle: unknown) => void;
}

/** 下一个「收盘 + offset」时刻（严格大于 now）。 */
export function nextCloseAlignedMs(nowMs: number, barIntervalMs: number, entryOffsetMs: number): number {
  const base = Math.floor((nowMs - entryOffsetMs) / barIntervalMs) * barIntervalMs + entryOffsetMs;
  return base > nowMs ? base : base + barIntervalMs;
}

/** 补跑判定：只有「最新已收盘」那根 bar 允许执行交易，其余只推进状态。 */
export function isCatchUpBar(targetBarOpenMs: number, latestClosedBarOpenMs: number): boolean {
  return targetBarOpenMs !== latestClosedBarOpenMs;
}

export class BarScheduler {
  private readonly options: BarSchedulerOptions;
  private handle: unknown = null;
  private running = false;
  private stopped = true;
  private inFlight = false;
  private lastProcessedBarOpenMs: number | null = null;

  constructor(options: BarSchedulerOptions) {
    this.options = options;
  }

  private now(): number {
    return this.options.now ? this.options.now() : Date.now();
  }

  private log(line: string): void {
    this.options.logger?.(line);
  }

  start(): void {
    if (!this.stopped) return;
    this.stopped = false;
    this.running = true;
    this.scheduleNext();
  }

  stop(): void {
    this.stopped = true;
    this.running = false;
    if (this.handle !== null) {
      const clear = this.options.clearTimeoutImpl ?? ((h: unknown) => clearTimeout(h as ReturnType<typeof setTimeout>));
      clear(this.handle);
      this.handle = null;
    }
  }

  get isRunning(): boolean {
    return this.running;
  }

  nextRunAtMs(nowMs = this.now()): number {
    return nextCloseAlignedMs(nowMs, this.options.barIntervalMs, this.options.entryOffsetMs);
  }

  private scheduleNext(): void {
    if (this.stopped) return;
    const nowMs = this.now();
    const target = this.nextRunAtMs(nowMs);
    const delay = Math.max(0, target - nowMs);
    const setTimer = this.options.setTimeoutImpl ?? ((fn: () => void, ms: number) => setTimeout(fn, ms));
    this.log(`[scheduler] 下次收线扫描 ${new Date(target).toISOString()}（${Math.round(delay / 1000)}s 后）`);
    this.handle = setTimer(() => {
      this.handle = null;
      void this.fire(target);
    }, delay);
  }

  private async fire(scheduledAtMs: number): Promise<void> {
    if (this.stopped) return;
    const startedAtMs = this.now();
    if (this.inFlight) {
      this.log('[scheduler] 上一轮仍在执行，跳过本次收线扫描');
      this.scheduleNext();
      return;
    }
    this.inFlight = true;
    try {
      const ticks = this.buildTicks(startedAtMs);
      for (const tick of ticks) {
        await this.options.onTick(tick);
        this.lastProcessedBarOpenMs = tick.barOpenMs;
      }
    } catch (error) {
      this.log(`[scheduler] onTick 失败: ${(error as Error).message}`);
    } finally {
      this.inFlight = false;
      if (!this.stopped) this.scheduleNext();
    }
  }

  /** 补跑：进程被强杀后重启，最多补 catchUpMaxBars 根（默认 3）。 */
  buildTicks(nowMs: number): SchedulerTick[] {
    const latest = expectedLatestClosedBarOpenMs(nowMs, this.options.barIntervalMs);
    if (this.lastProcessedBarOpenMs === null) {
      return [{ firedAtMs: nowMs, barOpenMs: latest, catchUpBars: 0 }];
    }
    const gaps = Math.floor((latest - this.lastProcessedBarOpenMs) / this.options.barIntervalMs);
    if (gaps <= 0) return [];
    const count = Math.min(gaps, this.options.catchUpMaxBars);
    const ticks: SchedulerTick[] = [];
    for (let index = count - 1; index >= 0; index -= 1) {
      ticks.push({
        firedAtMs: nowMs,
        barOpenMs: latest - index * this.options.barIntervalMs,
        catchUpBars: count,
      });
    }
    return ticks;
  }

  /** 测试入口：直接跑一轮，不走定时器。 */
  async runOnce(nowMs = this.now()): Promise<SchedulerTick[]> {
    const ticks = this.buildTicks(nowMs);
    for (const tick of ticks) {
      await this.options.onTick(tick);
      this.lastProcessedBarOpenMs = tick.barOpenMs;
    }
    return ticks;
  }

  get lastProcessed(): number | null {
    return this.lastProcessedBarOpenMs;
  }
}
