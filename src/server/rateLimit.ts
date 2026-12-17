/**
 * Small in-process sliding-window rate limiter for auth and chat endpoints.
 * Good enough for a single-node deployment; a multi-node deployment should put
 * a shared limiter (gateway/Redis) in front of the API as well.
 */
export interface RateLimitRule {
  windowMs: number;
  max: number;
}

export interface RateLimitResult {
  allowed: boolean;
  remaining: number;
  retryAfterSeconds: number;
}

interface Bucket {
  count: number;
  resetAt: number;
}

export class MemoryRateLimiter {
  private readonly buckets = new Map<string, Bucket>();

  constructor(private readonly now: () => number = () => Date.now()) {}

  check(key: string, rule: RateLimitRule): RateLimitResult {
    const nowMs = this.now();
    if (this.buckets.size > 5000) this.prune(nowMs);
    const bucket = this.buckets.get(key);
    if (!bucket || bucket.resetAt <= nowMs) {
      this.buckets.set(key, { count: 1, resetAt: nowMs + rule.windowMs });
      return { allowed: true, remaining: rule.max - 1, retryAfterSeconds: 0 };
    }
    if (bucket.count >= rule.max) {
      return {
        allowed: false,
        remaining: 0,
        retryAfterSeconds: Math.max(1, Math.ceil((bucket.resetAt - nowMs) / 1000)),
      };
    }
    bucket.count += 1;
    return { allowed: true, remaining: rule.max - bucket.count, retryAfterSeconds: 0 };
  }

  reset(): void {
    this.buckets.clear();
  }

  private prune(nowMs: number): void {
    for (const [key, bucket] of this.buckets) {
      if (bucket.resetAt <= nowMs) this.buckets.delete(key);
    }
  }
}

export const AUTH_RATE_LIMIT: RateLimitRule = { windowMs: 5 * 60 * 1000, max: 50 };
export const CHAT_RATE_LIMIT: RateLimitRule = { windowMs: 60 * 1000, max: 90 };
export const OAUTH_RATE_LIMIT: RateLimitRule = { windowMs: 5 * 60 * 1000, max: 40 };
/** Burst guard for anonymous discovery messages; the real allowance is the rolling DB limit. */
export const DISCOVERY_BURST_RATE_LIMIT: RateLimitRule = { windowMs: 60 * 1000, max: 60 };
