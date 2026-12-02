// Chatter-control backstops (docs/DESIGN.md §9, item 2).
// Per-session inbound budget and per-pair rate limit, counted by the hub
// across all members. Pure logic with an injected clock — no I/O.

export interface LimitRule {
  max: number;
  windowMs: number;
}

export interface LimitsConfig {
  /** Messages a receiving session accepts per window (steer + queue). */
  inbound: LimitRule;
  /** Messages per unordered sender/receiver pair per window. */
  perPair: LimitRule;
}

export interface LimitDecision {
  allowed: boolean;
  reason: string;
}

function validateRule(name: string, rule: LimitRule): void {
  if (!Number.isInteger(rule.max) || rule.max < 1) {
    throw new Error(`${name}.max must be an integer >= 1 (got ${rule.max})`);
  }
  if (!Number.isFinite(rule.windowMs) || rule.windowMs <= 0) {
    throw new Error(`${name}.windowMs must be > 0 (got ${rule.windowMs})`);
  }
}

function prune(timestamps: number[], now: number, windowMs: number): number[] {
  const cutoff = now - windowMs;
  let first = 0;
  while (first < timestamps.length && (timestamps[first] as number) <= cutoff) first += 1;
  return first > 0 ? timestamps.slice(first) : timestamps;
}

/** Above this many tracked receivers and pairs, a check sweeps the stale ones out. */
const SWEEP_ABOVE = 512;

/**
 * Sliding-window limiter. `check` decides AND consumes: an allowed send is
 * recorded, a denied send records nothing and the caller must not deliver.
 * The pair key is the unordered address pair - both directions count as one
 * pair (docs/DESIGN.md §8). Hop counts are never consulted here: a wanted ring
 * lives within its budget; hops are observability metadata only.
 */
export class RateLimiter {
  private readonly config: LimitsConfig;
  private readonly now: () => number;
  private readonly inbound = new Map<string, number[]>();
  private readonly pairs = new Map<string, number[]>();

  constructor(config: LimitsConfig, now: () => number = Date.now) {
    validateRule("inbound", config.inbound);
    validateRule("perPair", config.perPair);
    this.config = config;
    this.now = now;
  }

  /** How many receivers and pairs are tracked right now. */
  get tracked(): number {
    return this.inbound.size + this.pairs.size;
  }

  /** Forget every receiver and pair whose window has passed: a long-running hub must not keep them forever. */
  sweep(): void {
    const now = this.now();
    for (const [key, log] of this.inbound) {
      const kept = prune(log, now, this.config.inbound.windowMs);
      if (kept.length === 0) this.inbound.delete(key);
      else this.inbound.set(key, kept);
    }
    for (const [key, log] of this.pairs) {
      const kept = prune(log, now, this.config.perPair.windowMs);
      if (kept.length === 0) this.pairs.delete(key);
      else this.pairs.set(key, kept);
    }
  }

  private static pairKey(a: string, b: string): string {
    return a <= b ? `${a}\u0000${b}` : `${b}\u0000${a}`;
  }

  check(senderAddress: string, receiverAddress: string): LimitDecision {
    const now = this.now();
    if (this.inbound.size + this.pairs.size > SWEEP_ABOVE) this.sweep();
    const receiverLog = prune(
      this.inbound.get(receiverAddress) ?? [],
      now,
      this.config.inbound.windowMs,
    );
    const pairLog = prune(
      this.pairs.get(RateLimiter.pairKey(senderAddress, receiverAddress)) ?? [],
      now,
      this.config.perPair.windowMs,
    );

    if (receiverLog.length >= this.config.inbound.max) {
      return {
        allowed: false,
        reason: `inbound budget exhausted for ${receiverAddress}: ${receiverLog.length} messages in ${this.config.inbound.windowMs}ms (max ${this.config.inbound.max}) — nothing was sent`,
      };
    }
    if (pairLog.length >= this.config.perPair.max) {
      return {
        allowed: false,
        reason: `per-pair rate limit exhausted for ${senderAddress} ↔ ${receiverAddress}: ${pairLog.length} messages in ${this.config.perPair.windowMs}ms (max ${this.config.perPair.max}) — nothing was sent`,
      };
    }

    receiverLog.push(now);
    pairLog.push(now);
    this.inbound.set(receiverAddress, receiverLog);
    this.pairs.set(RateLimiter.pairKey(senderAddress, receiverAddress), pairLog);
    return { allowed: true, reason: "within limits" };
  }
}
