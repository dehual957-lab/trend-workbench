/**
 * 下单日志前端格式化与排障 Markdown 摘要生成（纯函数，双语同步）。
 */
import type {
  AnomalyFlagCodeView,
  OrderLogDetailView,
  OrderLogStageView,
} from './live-engine-types.ts';

export type Translator = (zh: string, en: string) => string;

export function anomalyLabel(
  code: AnomalyFlagCodeView | string,
  t: Translator,
): { title: string; hint: string; tone: 'bad' | 'warn' } {
  switch (code) {
    case 'HIGH_SLIPPAGE':
      return {
        title: t('高滑点', 'High slippage'),
        hint: t('不利入场滑点超过 15 bps', 'Unfavorable entry slippage > 15 bps'),
        tone: 'bad',
      };
    case 'SLOW_SUBMIT':
      return {
        title: t('慢下单', 'Slow submit'),
        hint: t('K 线收盘到提交订单耗时超过 15 秒', 'Bar close to order submit > 15s'),
        tone: 'warn',
      };
    case 'NAKED_DELAY':
      return {
        title: t('裸奔超时', 'Naked delay'),
        hint: t('入场成交到止损挂出耗时超过 2 秒', 'Fill to stop-loss placement > 2s'),
        tone: 'bad',
      };
    case 'SL_RETRY':
      return {
        title: t('止损重试', 'SL retry'),
        hint: t('保护性止损挂单重试超过 1 次', 'Stop-loss placement retried > 1 time'),
        tone: 'warn',
      };
    case 'PARTIAL_FILL':
      return {
        title: t('部分成交', 'Partial fill'),
        hint: t('实际成交数量小于计划下单数量', 'Filled qty < planned qty'),
        tone: 'warn',
      };
    case 'CLV_PROXY_USED':
      return {
        title: t('CLV代理', 'CLV proxy'),
        hint: t('缺少原生 takerBuyVolume，退化使用 CLV 近似主动买量', 'Missing takerBuyVolume; fell back to CLV proxy'),
        tone: 'warn',
      };
    case 'CACHE_4H_STALE':
      return {
        title: t('4h缓存错桶', '4h cache mismatch'),
        hint: t('复用的 4h K 线缓存桶与目标 4h 桶不一致', 'Cached 4h bucket did not match expected 4h bucket'),
        tone: 'bad',
      };
    case 'CLOCK_DRIFT':
      return {
        title: t('时钟漂移', 'Clock drift'),
        hint: t('交易所时钟偏移绝对值超过 1500ms', 'Exchange clock offset exceeded 1500ms'),
        tone: 'warn',
      };
    case 'EXEC_FAILED':
      return {
        title: t('执行失败', 'Exec failed'),
        hint: t('入场提交或成交失败', 'Entry submission or fill failed'),
        tone: 'bad',
      };
    case 'EMERGENCY_CLOSED':
      return {
        title: t('紧急平仓', 'Emergency close'),
        hint: t('止损连续失败后触发市价紧急平仓', 'Emergency market close after stop-loss failures'),
        tone: 'bad',
      };
    case 'RECONCILE_ADOPTED':
      return {
        title: t('对账采纳', 'Reconcile adopted'),
        hint: t('订单由对账巡检采纳恢复', 'Order recovered by reconciler'),
        tone: 'warn',
      };
    case 'QUICK_STOP_OUT':
      return {
        title: t('快速止损', 'Quick stop-out'),
        hint: t('入场后 1 根策略周期 K 线内即触发止损', 'Stopped out within 1 strategy bar of entry'),
        tone: 'warn',
      };
    default:
      return { title: code, hint: code, tone: 'warn' };
  }
}

export function stageLabel(
  stage: OrderLogStageView | string,
  t: Translator,
): { title: string; tone: 'ok' | 'warn' | 'bad' | '' } {
  switch (stage) {
    case 'PROTECTED':
      return { title: t('持仓受保护', 'Protected'), tone: 'ok' };
    case 'CLOSED':
      return { title: t('已平仓', 'Closed'), tone: '' };
    case 'SUBMITTED':
      return { title: t('已提交', 'Submitted'), tone: 'warn' };
    case 'REJECTED':
      return { title: t('风控拒绝', 'Risk rejected'), tone: 'warn' };
    case 'VETOED':
      return { title: t('AI否决', 'AI vetoed'), tone: 'warn' };
    case 'FAILED':
      return { title: t('执行失败', 'Failed'), tone: 'bad' };
    case 'CANCELED':
      return { title: t('已撤销', 'Canceled'), tone: '' };
    default:
      return { title: stage, tone: '' };
  }
}

export function formatSlippageBps(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—';
  return `${value > 0 ? '+' : ''}${value.toFixed(1)} bps`;
}

export function buildTroubleshootingMarkdown(detail: OrderLogDetailView, clientDiagnosticsMd = ''): string {
  const lines: string[] = [
    `## 下单回溯排障摘要 · #${detail.id} ${detail.symbol} [${detail.strategyCode}] ${detail.direction}`,
    '',
    `- **阶段 / 门禁**：\`${detail.stage}\` / \`${detail.finalGateStatus}\`${detail.rejectReason ? ` (${detail.rejectReason})` : ''}`,
    `- **Trace / ClientOrderId**：\`${detail.traceId}\` / \`${detail.clientOrderId ?? '—'}\``,
    `- **触发 K 线**：\`${detail.timeframe}\` open=\`${new Date(detail.closedBarTimeMs).toISOString()}\` close=\`${new Date(detail.barCloseTimeMs).toISOString()}\``,
    `- **价格与滑点**：信号价=${detail.plannedEntry ?? '—'} · 标记价=${detail.markPrice ?? '—'} · 成交均价=${detail.avgEntryPrice ?? '—'} · 信号滑点=${formatSlippageBps(detail.slippageVsSignalBps)} · 盘口滑点=${formatSlippageBps(detail.slippageVsMarkBps)}`,
    `- **止损 / 数量 / 风险**：止损=${detail.plannedStop ?? '—'} · 成交=${detail.filledQty ?? 0}/${detail.plannedQty ?? 0} · 风险=${detail.riskUsd ?? '—'} U`,
    `- **耗时**：收线→下单=${detail.barCloseToSubmitMs ?? '—'}ms · 裸奔保护=${detail.nakedMs ?? '—'}ms`,
    `- **代码与配置指纹**：commit=\`${detail.gitCommit ?? '—'}\` · config=\`${detail.configVersion ?? '—'}\` (\`${detail.configHash ?? '—'}\`)`,
    `- **异常诊断标签**：${detail.anomalyFlags.length > 0 ? detail.anomalyFlags.map((f) => `\`${f}\``).join(', ') : '无'}`,
  ];
  if (detail.realizedPnlUsd !== null) {
    lines.push(
      `- **平仓结算**：净盈亏=${detail.realizedPnlUsd.toFixed(4)} U (${detail.netPnlBps?.toFixed(1) ?? '—'} bps) · 原因=\`${detail.exitReason ?? '—'}\``,
    );
  }
  if (detail.strategyContext?.indicators) {
    lines.push('', '### 策略信号指标', '```json', JSON.stringify(detail.strategyContext.indicators, null, 2), '```');
  }
  if (detail.paramsSnapshot?.effectiveStrategyParams) {
    lines.push(
      '',
      '### 下单时有效策略参数',
      '```json',
      JSON.stringify(detail.paramsSnapshot.effectiveStrategyParams, null, 2),
      '```',
    );
  }
  if (clientDiagnosticsMd) {
    lines.push('', clientDiagnosticsMd);
  }
  return lines.join('\n');
}
