export interface AiRequestRateLimiterOptions {
  now?: () => number;
  sleep?: (milliseconds: number) => Promise<void>;
}

export class AiRequestRateLimiter {
  private readonly now: () => number;
  private readonly sleep: (milliseconds: number) => Promise<void>;
  private availableTokens: number;
  private lastRefillAt: number;
  private tail: Promise<void> = Promise.resolve();

  constructor(
    private readonly requestsPerMinute = 10,
    options: AiRequestRateLimiterOptions = {}
  ) {
    if (!Number.isInteger(requestsPerMinute) || requestsPerMinute < 1) {
      throw new RangeError('AI requests per minute must be a positive integer');
    }
    this.now = options.now ?? Date.now;
    this.sleep = options.sleep ?? ((milliseconds) => new Promise(resolve => setTimeout(resolve, milliseconds)));
    this.availableTokens = requestsPerMinute;
    this.lastRefillAt = this.now();
  }

  async waitForSlot(): Promise<void> {
    const previous = this.tail;
    let release: () => void = () => undefined;
    this.tail = new Promise<void>(resolve => {
      release = resolve;
    });
    await previous;

    try {
      while (true) {
        const now = this.now();
        const elapsedMs = Math.max(0, now - this.lastRefillAt);
        this.availableTokens = Math.min(
          this.requestsPerMinute,
          this.availableTokens + elapsedMs * this.requestsPerMinute / 60_000
        );
        this.lastRefillAt = Math.max(this.lastRefillAt, now);

        if (this.availableTokens >= 1) {
          this.availableTokens -= 1;
          return;
        }

        const waitMs = Math.ceil((1 - this.availableTokens) * 60_000 / this.requestsPerMinute);
        await this.sleep(waitMs);
      }
    } finally {
      release();
    }
  }
}
