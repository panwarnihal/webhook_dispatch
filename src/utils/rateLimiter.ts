export interface RateLimiterOptions {
  capacity: number;
  refillPerSec: number;
  maxInFlight: number;
  inFlightWaitMs?: number;
  jitterMaxMs?: number;
  now?: () => number;
  random?: () => number;
}

export type AcquireResult =
  | { ok: true }
  | { ok: false; waitMs: number; reason: 'inflight' | 'rate' };

interface BucketState {
  tokens: number;
  lastRefillMs: number;
  inFlight: number;
}

export class DomainRateLimiter {
  private readonly buckets = new Map<string, BucketState>();
  private readonly capacity: number;
  private readonly refillPerSec: number;
  private readonly maxInFlight: number;
  private readonly inFlightWaitMs: number;
  private readonly jitterMaxMs: number;
  private readonly now: () => number;
  private readonly random: () => number;

  constructor(options: RateLimiterOptions) {
    this.capacity = options.capacity;
    this.refillPerSec = options.refillPerSec;
    this.maxInFlight = options.maxInFlight;
    this.inFlightWaitMs = options.inFlightWaitMs ?? 500;
    this.jitterMaxMs = options.jitterMaxMs ?? 150;
    this.now = options.now ?? (() => Date.now());
    this.random = options.random ?? (() => Math.random());
  }

  private refill(state: BucketState, currentMs: number): void {
    if (currentMs <= state.lastRefillMs) return;
    const elapsedSec = (currentMs - state.lastRefillMs) / 1000;
    state.tokens = Math.min(this.capacity, state.tokens + elapsedSec * this.refillPerSec);
    state.lastRefillMs = currentMs;
  }

  private jitter(): number {
    return Math.floor(this.random() * this.jitterMaxMs);
  }

  tryAcquire(domain: string): AcquireResult {
    const currentMs = this.now();
    let state = this.buckets.get(domain);

    if (!state) {
      state = { tokens: this.capacity, lastRefillMs: currentMs, inFlight: 0 };
      this.buckets.set(domain, state);
    } else {
      this.refill(state, currentMs);
    }

    if (state.inFlight >= this.maxInFlight) {
      return {
        ok: false,
        waitMs: this.inFlightWaitMs + this.jitter(),
        reason: 'inflight',
      };
    }

    if (state.tokens < 1) {
      const missingTokens = 1 - state.tokens;
      const baseWaitMs = Math.ceil((missingTokens / this.refillPerSec) * 1000);
      return {
        ok: false,
        waitMs: baseWaitMs + this.jitter(),
        reason: 'rate',
      };
    }

    state.tokens -= 1;
    state.inFlight += 1;
    return { ok: true };
  }

  release(domain: string): void {
    const state = this.buckets.get(domain);
    if (!state) return;
    state.inFlight = Math.max(0, state.inFlight - 1);
  }

  saturatedDomains(): string[] {
    const currentMs = this.now();
    const saturated: string[] = [];

    for (const [domain, state] of this.buckets.entries()) {
      this.refill(state, currentMs);
      if (state.inFlight >= this.maxInFlight || state.tokens < 1) {
        saturated.push(domain);
      }
    }

    return saturated;
  }

  sweepIdle(): number {
    const currentMs = this.now();
    let removed = 0;

    for (const [domain, state] of this.buckets.entries()) {
      this.refill(state, currentMs);
      if (state.inFlight === 0 && state.tokens >= this.capacity) {
        this.buckets.delete(domain);
        removed += 1;
      }
    }

    return removed;
  }

  get size(): number {
    return this.buckets.size;
  }
}
