/**
 * Minimal in-memory fixed-window rate limiter (per key), counting FAILURES only.
 * Successful logins reset the counter. (docs/07-threat-model.md T8/T9: 5 failed
 * attempts / minute / phone.)
 *
 * Phase 0 scale: single process, so in-memory is correct. If we ever run N api
 * nodes, this becomes a Redis counter — that's the documented scaling path, not
 * a refactor surprise.
 */
export class FailureRateLimiter {
  private buckets = new Map<string, { count: number; windowStart: number }>();

  constructor(
    private readonly max: number,
    private readonly windowMs: number
  ) {}

  private current(key: string): { count: number; windowStart: number } | undefined {
    const b = this.buckets.get(key);
    if (b && Date.now() - b.windowStart > this.windowMs) {
      this.buckets.delete(key);
      return undefined;
    }
    return b;
  }

  /** True if this key has hit the failure cap within the current window. */
  isBlocked(key: string): boolean {
    return (this.current(key)?.count ?? 0) >= this.max;
  }

  recordFailure(key: string): void {
    const b = this.current(key);
    if (b) b.count++;
    else this.buckets.set(key, { count: 1, windowStart: Date.now() });
  }

  reset(key: string): void {
    this.buckets.delete(key);
  }
}
