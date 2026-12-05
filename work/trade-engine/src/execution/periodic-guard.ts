/**
 * 定时任务单飞闸门。
 *
 * 背景（2026-12-05 实盘故障）：`setInterval` 不防重入。链路间歇 stall 时，一次对账
 * 可能因为 10s 超时 × 3 次重试而远超 60s 周期，下一轮又叠上来，形成雪崩，把本就拥堵的
 * 出网链路打到更糟，也让 22% 熔断巡检与对账互相抢带宽。
 *
 * 本类保证同一类周期任务同一时刻只有一份在跑；重叠的轮次直接跳过并记录，不做排队
 * （排队只会把延迟越积越大）。
 */
export class PeriodicGuard {
  private running = false;
  private readonly label: string;
  private readonly log: (line: string) => void;

  constructor(label: string, log: (line: string) => void = () => {}) {
    this.label = label;
    this.log = log;
  }

  /** 当前是否有一轮在执行。 */
  get busy(): boolean {
    return this.running;
  }

  /**
   * 执行一轮任务。
   * @returns true —— 本轮真正执行；false —— 因上一轮未结束而跳过。
   */
  async run(task: () => Promise<void>): Promise<boolean> {
    if (this.running) {
      this.log(`[periodic-guard] ${this.label} 上一轮仍未结束，跳过本轮`);
      return false;
    }
    this.running = true;
    try {
      await task();
      return true;
    } finally {
      this.running = false;
    }
  }
}