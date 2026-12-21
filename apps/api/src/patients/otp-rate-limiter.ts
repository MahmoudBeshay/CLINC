/**
 * OTP request rate limit (docs/07-threat-model.md T8, PRD F10):
 * 5 requests / minute / phone AND 15 / hour / phone.
 * Counts EVERY request (not failures — OTP requests cost money via SMS).
 * In-memory per process, same posture as FailureRateLimiter.
 */
export class OtpRateLimiter {
  private stamps = new Map<string, number[]>();

  constructor(
    private readonly perMinute = 5,
    private readonly perHour = 15,
  ) {}

  private hits(phone: string, now: number, windowMs: number): number {
    const all = this.stamps.get(phone) ?? [];
    const kept = all.filter((t) => now - t < windowMs);
    this.stamps.set(phone, kept);
    return kept.length;
  }

  isBlocked(phone: string, now: number = Date.now()): boolean {
    return (
      this.hits(phone, now, 60_000) >= this.perMinute ||
      this.hits(phone, now, 3_600_000) >= this.perHour
    );
  }

  record(phone: string, now: number = Date.now()): void {
    const all = this.stamps.get(phone) ?? [];
    all.push(now);
    // keep only the last hour (older stamps can never affect either window)
    this.stamps.set(phone, all.filter((t) => now - t < 3_600_000));
  }
}
