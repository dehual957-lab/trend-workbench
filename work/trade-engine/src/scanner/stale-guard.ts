/**
 * 行情新鲜度硬熔断（契约 §四 4.2-1）。
 *
 * 三个独立子状态，任一为真即 HALT_NEW_ENTRIES，且**各自只能被对应的证据解除**：
 *   - wsSilent     ：WS 无帧。只能被「连续 recoveryCycles 次真实收到帧」解除。
 *   - restErrors   ：REST 连续失败 ≥ consecutiveErrorsToHalt。只能被连续成功周期解除。
 *   - barLag       ：缺 K（最新已收盘 K 线落后于期望）或收线延迟超容差。
 *                    只能被连续新鲜周期解除。
 *
 * 为什么要把 WS 与 REST 分开：断流后 socket 会重连（open 事件复位），但只要没有帧，
 * 就仍然算断流。若让 REST 探针去解除 WS 熔断，就会在「重连成功但依旧静默」的空隙里
 * 误判健康——混沌用例 C2 抓到的正是这条路径。
 */
export type FeedStatus = 'HEALTHY' | 'HALT_NEW_ENTRIES';
export type HaltReason = 'MISSING_BARS' | 'CLOSE_DELAY' | 'REST_ERRORS' | 'WS_STALL' | null;

export interface StaleGuardOptions {
  barIntervalMs: number;
  entryOffsetMs: number;
  closeDelayToleranceMs: number;
  consecutiveErrorsToHalt: number;
  recoveryCycles: number;
  now?: () => number;
}

export interface StalenessInput {
  nowMs: number;
  latestClosedBarTimeMs: number | null;
  lastSeenClosedBarTimeMs?: number | null;
  barIntervalMs: number;
  entryOffsetMs: number;
  closeDelayToleranceMs: number;
}

export interface StalenessEvaluation {
  expectedOpenMs: number;
  latestClosedBarTimeMs: number | null;
  missingBars: number;
  observedNewBar: boolean;
  observedAfterCloseMs: number | null;
  delayMs: number | null;
  stale: boolean;
  reason: HaltReason;
}

export function expectedLatestClosedBarOpenMs(nowMs: number, barIntervalMs: number): number {
  if (!(barIntervalMs > 0)) return nowMs;
  return Math.floor(nowMs / barIntervalMs) * barIntervalMs - barIntervalMs;
}

export function evaluateStaleness(input: StalenessInput): StalenessEvaluation {
  const expectedOpenMs = expectedLatestClosedBarOpenMs(input.nowMs, input.barIntervalMs);
  if (input.latestClosedBarTimeMs === null || !Number.isFinite(input.latestClosedBarTimeMs)) {
    return {
      expectedOpenMs,
      latestClosedBarTimeMs: null,
      missingBars: Number.POSITIVE_INFINITY,
      observedNewBar: false,
      observedAfterCloseMs: null,
      delayMs: null,
      stale: true,
      reason: 'MISSING_BARS',
    };
  }
  const missingBars = Math.max(0, Math.round((expectedOpenMs - input.latestClosedBarTimeMs) / input.barIntervalMs));
  if (missingBars > 0) {
    return {
      expectedOpenMs,
      latestClosedBarTimeMs: input.latestClosedBarTimeMs,
      missingBars,
      observedNewBar: false,
      observedAfterCloseMs: null,
      delayMs: null,
      stale: true,
      reason: 'MISSING_BARS',
    };
  }
  const observedNewBar =
    input.lastSeenClosedBarTimeMs === null || input.lastSeenClosedBarTimeMs === undefined
      ? true
      : input.latestClosedBarTimeMs > input.lastSeenClosedBarTimeMs;
  const observedAfterCloseMs = input.nowMs - (input.latestClosedBarTimeMs + input.barIntervalMs);
  const delayMs = observedNewBar ? observedAfterCloseMs - input.entryOffsetMs : null;
  const stale = observedNewBar && delayMs !== null && delayMs > input.closeDelayToleranceMs;
  return {
    expectedOpenMs,
    latestClosedBarTimeMs: input.latestClosedBarTimeMs,
    missingBars,
    observedNewBar,
    observedAfterCloseMs,
    delayMs,
    stale,
    reason: stale ? 'CLOSE_DELAY' : null,
  };
}

export interface GuardState {
  status: FeedStatus;
  reason: HaltReason;
  detail: string;
  consecutiveErrors: number;
  healthyCycles: number;
  lastEvaluation: StalenessEvaluation | null;
  subStates: { wsSilent: boolean; restErrors: boolean; barLag: boolean };
}

export class StaleGuard {
  private readonly options: StaleGuardOptions;
  private readonly logger: (line: string) => void;
  private consecutiveErrors = 0;
  private wsSilent = true; // 启动时尚未收到任何帧
  private restErrorActive = false;
  private barLag = true; // 启动时尚未观测到任何已收盘 K 线
  private wsRecoveryCycles = 0;
  private restRecoveryCycles = 0;
  private lagRecoveryCycles = 0;
  private lastEvaluation: StalenessEvaluation | null = null;
  private lastSeenClosedBarTimeMs: number | null = null;
  private detail = '启动中：尚未收到 WS 帧与已收盘 K 线';
  private lastStatus: FeedStatus = 'HALT_NEW_ENTRIES';

  constructor(options: StaleGuardOptions, logger: (line: string) => void = () => {}) {
    this.options = options;
    this.logger = logger;
  }

  private required(): number {
    return Math.max(1, this.options.recoveryCycles);
  }

  private get status(): FeedStatus {
    return this.wsSilent || this.restErrorActive || this.barLag ? 'HALT_NEW_ENTRIES' : 'HEALTHY';
  }

  private primaryReason(): HaltReason {
    if (this.wsSilent) return 'WS_STALL';
    if (this.restErrorActive) return 'REST_ERRORS';
    if (this.barLag) return this.lastEvaluation?.reason === 'CLOSE_DELAY' ? 'CLOSE_DELAY' : 'MISSING_BARS';
    return null;
  }

  /** WS 收到一帧（唯一能解除 WS 断流的证据）。 */
  recordFrame(nowMs = this.options.now ? this.options.now() : Date.now()): GuardState {
    void nowMs;
    this.consecutiveErrors = 0;
    if (!this.wsSilent) {
      this.wsRecoveryCycles = this.required();
      return this.done();
    }
    this.wsRecoveryCycles += 1;
    if (this.wsRecoveryCycles >= this.required()) {
      this.wsSilent = false;
      this.detail = `WS 帧恢复（连续 ${this.wsRecoveryCycles} 帧）`;
      this.logger(`[stale-guard] WS 恢复: ${this.detail}`);
    }
    return this.done();
  }

  /** WS 断流（看门狗或周期巡检判定静默）。 */
  recordWsStall(detail: string): GuardState {
    const wasHealthy = this.status === 'HEALTHY';
    this.wsSilent = true;
    this.wsRecoveryCycles = 0;
    this.detail = detail;
    if (wasHealthy) this.logger(`[stale-guard] HALT_NEW_ENTRIES: WS 断流 ${detail}`);
    return this.done();
  }

  /** REST 成功一次 + 收线新鲜度判定。 */
  recordSuccess(
    latestClosedBarTimeMs: number | null,
    nowMs = this.options.now ? this.options.now() : Date.now(),
    options: { skipDelayCheck?: boolean } = {},
  ): GuardState {
    this.consecutiveErrors = 0;
    if (this.restErrorActive) {
      this.restRecoveryCycles += 1;
      if (this.restRecoveryCycles >= this.required()) {
        this.restErrorActive = false;
        this.logger('[stale-guard] REST 恢复');
      }
    }
    const evaluation = evaluateStaleness({
      nowMs,
      latestClosedBarTimeMs,
      lastSeenClosedBarTimeMs:
        options.skipDelayCheck && latestClosedBarTimeMs !== null ? latestClosedBarTimeMs : this.lastSeenClosedBarTimeMs,
      barIntervalMs: this.options.barIntervalMs,
      entryOffsetMs: this.options.entryOffsetMs,
      closeDelayToleranceMs: this.options.closeDelayToleranceMs,
    });
    this.lastEvaluation = evaluation;
    if (evaluation.stale) {
      const wasLagging = this.barLag;
      this.barLag = true;
      this.lagRecoveryCycles = 0;
      this.detail =
        evaluation.reason === 'MISSING_BARS'
          ? `缺少 ${evaluation.missingBars} 根已收盘 K 线（期望 ${new Date(evaluation.expectedOpenMs).toISOString()}）`
          : `收线延迟 ${Math.round(evaluation.delayMs ?? 0)}ms 超出容差 ${this.options.closeDelayToleranceMs}ms`;
      if (!wasLagging) this.logger(`[stale-guard] HALT_NEW_ENTRIES: ${this.detail}`);
      return this.done();
    }
    if (latestClosedBarTimeMs !== null && Number.isFinite(latestClosedBarTimeMs)) {
      this.lastSeenClosedBarTimeMs = latestClosedBarTimeMs;
    }
    if (this.barLag) {
      this.lagRecoveryCycles += 1;
      if (this.lagRecoveryCycles >= this.required()) {
        this.barLag = false;
        this.detail = `K 线新鲜度恢复（连续 ${this.lagRecoveryCycles} 个周期）`;
        this.logger(`[stale-guard] K 线新鲜度恢复: ${this.detail}`);
      }
    }
    return this.done();
  }

  /** REST 失败一次（连续达阈值即熔断）。 */
  recordError(message: string, nowMs = this.options.now ? this.options.now() : Date.now()): GuardState {
    void nowMs;
    this.consecutiveErrors += 1;
    this.restRecoveryCycles = 0;
    if (this.consecutiveErrors >= this.options.consecutiveErrorsToHalt) {
      const wasActive = this.restErrorActive;
      this.restErrorActive = true;
      this.detail = `REST 连续失败 ${this.consecutiveErrors} 次：${message}`;
      if (!wasActive) this.logger(`[stale-guard] HALT_NEW_ENTRIES: ${this.detail}`);
    }
    return this.done();
  }

  /** 统一的出口：状态从 HALT 切回 HEALTHY 时打一条日志，避免每处调用自己判。 */
  private done(): GuardState {
    const current = this.status;
    if (current === 'HEALTHY' && this.lastStatus !== 'HEALTHY') {
      this.detail = `健康恢复：WS 帧流动 + K 线新鲜（连续 ${this.required()} 次证据）`;
      this.logger(`[stale-guard] HEALTHY 恢复: ${this.detail}`);
    }
    this.lastStatus = current;
    return this.state();
  }

  state(): GuardState {
    return {
      status: this.status,
      reason: this.status === 'HEALTHY' ? null : this.primaryReason(),
      detail: this.detail,
      consecutiveErrors: this.consecutiveErrors,
      healthyCycles: Math.min(this.wsRecoveryCycles, this.restRecoveryCycles, this.lagRecoveryCycles),
      lastEvaluation: this.lastEvaluation,
      subStates: { wsSilent: this.wsSilent, restErrors: this.restErrorActive, barLag: this.barLag },
    };
  }

  get isHealthy(): boolean {
    return this.status === 'HEALTHY';
  }

  get lastSeen(): number | null {
    return this.lastSeenClosedBarTimeMs;
  }

  /** 启动探针：REST 首轮观测（不判收线延迟），WS 仍视为断流直到真的有帧。 */
  bootstrap(latestClosedBarTimeMs: number | null, nowMs = this.options.now ? this.options.now() : Date.now()): GuardState {
    return this.recordSuccess(latestClosedBarTimeMs, nowMs, { skipDelayCheck: true });
  }

  reset(): void {
    this.consecutiveErrors = 0;
    this.wsSilent = true;
    this.restErrorActive = false;
    this.barLag = true;
    this.wsRecoveryCycles = 0;
    this.restRecoveryCycles = 0;
    this.lagRecoveryCycles = 0;
    this.lastEvaluation = null;
    this.lastSeenClosedBarTimeMs = null;
    this.detail = '已重置：等待 WS 帧与已收盘 K 线';
  }
}


