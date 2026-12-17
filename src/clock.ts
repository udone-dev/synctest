import { SynctestError } from "./errors.ts";

/** Options for constructing a VirtualClock. */
export interface ClockOptions {
  readonly startEpochMs?: number;
}

interface ScheduledTimer {
  readonly id: number;
  readonly fireAt: number;
  readonly intervalMs: number | undefined;
  readonly seq: number;
  readonly callback: () => void;
}

const DEFAULT_START_EPOCH_MS = Date.UTC(2026, 0, 1);

function normalizeDelay(delayMs: number | undefined): number {
  if (delayMs === undefined || !Number.isFinite(delayMs) || delayMs < 0) {
    return 0;
  }
  return delayMs;
}

/**
 * Deterministic virtual clock governing elapsed time, epoch time, and timers.
 */
export class VirtualClock {
  private readonly startEpochMs: number;
  private elapsed = 0;
  private nextId = 1;
  private nextSeq = 1;
  private timers: Map<number, ScheduledTimer> = new Map();

  constructor(options?: ClockOptions) {
    const start = options?.startEpochMs ?? DEFAULT_START_EPOCH_MS;
    if (!Number.isFinite(start)) {
      throw new SynctestError("startEpochMs must be a finite number");
    }
    this.startEpochMs = start;
  }

  /** Virtual elapsed milliseconds since the clock started. */
  now(): number {
    return this.elapsed;
  }

  /** Virtual epoch milliseconds (for Date.now() / new Date()). */
  epochNow(): number {
    return this.startEpochMs + this.elapsed;
  }

  /** Schedules a one-shot timer at now() + delayMs. */
  setTimeout(fn: () => void, delayMs: number = 0): number {
    const id = this.nextId++;
    const delay = normalizeDelay(delayMs);
    this.timers.set(id, {
      id,
      fireAt: this.elapsed + delay,
      intervalMs: undefined,
      seq: this.nextSeq++,
      callback: fn,
    });
    return id;
  }

  /** Cancels a pending timeout. */
  clearTimeout(id: number): void {
    this.timers.delete(id);
  }

  /** Schedules a repeating timer every intervalMs. */
  setInterval(fn: () => void, intervalMs: number = 0): number {
    const id = this.nextId++;
    const interval = normalizeDelay(intervalMs);
    this.timers.set(id, {
      id,
      fireAt: this.elapsed + interval,
      intervalMs: interval,
      seq: this.nextSeq++,
      callback: fn,
    });
    return id;
  }

  /** Cancels a pending interval. */
  clearInterval(id: number): void {
    this.timers.delete(id);
  }

  /** Number of currently scheduled timers. */
  pendingCount(): number {
    return this.timers.size;
  }

  /** Timestamp of the earliest pending timer, or undefined if none. */
  nextDueTime(): number | undefined {
    let earliest: number | undefined;
    for (const timer of this.timers.values()) {
      if (earliest === undefined || timer.fireAt < earliest) {
        earliest = timer.fireAt;
      }
    }
    return earliest;
  }

  /**
   * Jumps to the next due timestamp and runs all timers scheduled at that exact
   * timestamp in FIFO order. Returns false if no timers are pending.
   */
  stepNext(): boolean {
    const due = this.nextDueTime();
    if (due === undefined) {
      return false;
    }
    this.elapsed = due;
    this.runDueAt(due);
    return true;
  }

  /**
   * Advances virtual time by ms, running all intermediate timers in chronological
   * order.
   */
  advance(ms: number): void {
    if (!Number.isFinite(ms) || ms < 0) {
      throw new SynctestError(`advance duration must be finite and >= 0, got ${String(ms)}`);
    }
    const target = this.elapsed + ms;
    while (true) {
      const due = this.nextDueTime();
      if (due === undefined || due > target) {
        break;
      }
      this.elapsed = due;
      this.runDueAt(due);
    }
    this.elapsed = target;
  }

  private runDueAt(due: number): void {
    // Drain timers due at `due` in seq order; a timer callback may schedule a
    // 0ms timer (also due at `due`) or cancel a later timer already in the batch.
    while (true) {
      let next: ScheduledTimer | undefined;
      for (const timer of this.timers.values()) {
        if (timer.fireAt <= due && (next === undefined || timer.seq < next.seq)) {
          next = timer;
        }
      }
      if (next === undefined) {
        return;
      }
      this.timers.delete(next.id);
      if (next.intervalMs !== undefined) {
        this.timers.set(next.id, {
          id: next.id,
          fireAt: due + next.intervalMs,
          intervalMs: next.intervalMs,
          seq: this.nextSeq++,
          callback: next.callback,
        });
      }
      next.callback();
    }
  }
}

/**
 * Replaces globalThis timer functions, Date, and performance.now with wrappers
 * backed by `clock`, returning an idempotent restore function.
 */
export function installGlobalClock(clock: VirtualClock): () => void {
  const origSetTimeout = globalThis.setTimeout;
  const origClearTimeout = globalThis.clearTimeout;
  const origSetInterval = globalThis.setInterval;
  const origClearInterval = globalThis.clearInterval;
  const RealDate = globalThis.Date;
  const perf = globalThis.performance;
  const origPerfNowDesc = Object.getOwnPropertyDescriptor(perf, "now");
  const origPerfNow = perf.now;

  const scheduleFromGlobals = (
    handler: unknown,
    timeout: number | undefined,
    args: readonly unknown[],
    repeating: boolean,
  ): number => {
    if (typeof handler !== "function") {
      throw new SynctestError("string callbacks in setTimeout/setInterval are not supported in synctest");
    }
    const invoke = (): void => {
      Reflect.apply(handler, globalThis, args);
    };
    return repeating
      ? clock.setInterval(invoke, timeout)
      : clock.setTimeout(invoke, timeout);
  };

  Object.defineProperty(globalThis, "setTimeout", {
    configurable: true,
    writable: true,
    value: (handler: unknown, timeout?: number, ...args: unknown[]): number =>
      scheduleFromGlobals(handler, timeout, args, false),
  });

  Object.defineProperty(globalThis, "clearTimeout", {
    configurable: true,
    writable: true,
    value: (id?: number): void => {
      if (id !== undefined) {
        clock.clearTimeout(id);
      }
    },
  });

  Object.defineProperty(globalThis, "setInterval", {
    configurable: true,
    writable: true,
    value: (handler: unknown, timeout?: number, ...args: unknown[]): number =>
      scheduleFromGlobals(handler, timeout, args, true),
  });

  Object.defineProperty(globalThis, "clearInterval", {
    configurable: true,
    writable: true,
    value: (id?: number): void => {
      if (id !== undefined) {
        clock.clearInterval(id);
      }
    },
  });

  const fakeDate = new Proxy(RealDate, {
    construct(target, args, newTarget): Date {
      return args.length === 0
        ? Reflect.construct(target, [clock.epochNow()], newTarget)
        : Reflect.construct(target, args, newTarget);
    },
    apply(): string {
      return new RealDate(clock.epochNow()).toString();
    },
    get(target, prop, receiver): unknown {
      if (prop === "now") {
        return (): number => clock.epochNow();
      }
      return Reflect.get(target, prop, receiver);
    },
  });

  Object.defineProperty(globalThis, "Date", {
    configurable: true,
    writable: true,
    value: fakeDate,
  });

  Object.defineProperty(perf, "now", {
    configurable: true,
    writable: true,
    value: (): number => clock.now(),
  });

  let restored = false;
  return (): void => {
    if (restored) {
      return;
    }
    restored = true;
    globalThis.setTimeout = origSetTimeout;
    globalThis.clearTimeout = origClearTimeout;
    globalThis.setInterval = origSetInterval;
    globalThis.clearInterval = origClearInterval;
    Object.defineProperty(globalThis, "Date", {
      configurable: true,
      writable: true,
      value: RealDate,
    });
    if (origPerfNowDesc !== undefined) {
      Object.defineProperty(perf, "now", origPerfNowDesc);
    } else {
      Object.defineProperty(perf, "now", {
        configurable: true,
        writable: true,
        value: origPerfNow,
      });
    }
  };
}
