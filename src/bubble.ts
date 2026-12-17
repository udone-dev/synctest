import { AudioStepper, createAudioStepper } from "./audio.ts";
import type { AudioBufferLike, SteppableAudioContext } from "./audio.ts";
import { installGlobalClock, VirtualClock } from "./clock.ts";
import type { ClockOptions } from "./clock.ts";
import { BubbleClosedError, DeadlockError, SynctestError } from "./errors.ts";
import { createTrackedWorker, trackChannel } from "./worker.ts";
import type { BubbleTracker, MessageEndpoint, TrackedChannelPair, TrackedWorker } from "./worker.ts";

export {
  AudioStepper,
  BubbleClosedError,
  DeadlockError,
  SynctestError,
  VirtualClock,
};
export type {
  AudioBufferLike,
  BubbleTracker,
  ClockOptions,
  SteppableAudioContext,
  TrackedChannelPair,
  TrackedWorker,
};

/** Options for synctest.run(). */
export interface BubbleOptions extends ClockOptions {
  readonly patchGlobals?: boolean;
  readonly maxDrainSteps?: number;
}

const DEFAULT_MAX_DRAIN_STEPS = 10_000;
const MICROTASK_SETTLE_PASSES = 4;

/**
 * Coordinates a virtual clock and in-flight async/worker/audio work for a test.
 */
export class Bubble implements BubbleTracker {
  readonly clock: VirtualClock;
  private readonly maxDrainSteps: number;
  private inFlight = 0;
  private waiters: (() => void)[] = [];
  private closed = false;

  constructor(clock: VirtualClock, maxDrainSteps: number = DEFAULT_MAX_DRAIN_STEPS) {
    this.clock = clock;
    this.maxDrainSteps = maxDrainSteps;
  }

  /** Current virtual elapsed milliseconds. */
  now(): number {
    this.assertOpen();
    return this.clock.now();
  }

  /**
   * Marks an asynchronous operation as in flight until the returned callback is called.
   */
  beginWork(): () => void {
    this.assertOpen();
    this.inFlight++;
    let done = false;
    return (): void => {
      if (done) {
        return;
      }
      done = true;
      if (this.inFlight > 0) {
        this.inFlight--;
      }
      if (this.inFlight === 0 && this.waiters.length > 0) {
        const toWake = this.waiters;
        this.waiters = [];
        for (const wake of toWake) {
          wake();
        }
      }
    };
  }

  /** Tracks an external Promise as in-flight bubble work until it settles. */
  track<T>(promise: Promise<T>): Promise<T> {
    const done = this.beginWork();
    return promise.finally(done);
  }

  /**
   * Flushes microtasks and waits until all tracked in-flight work reaches zero,
   * without advancing virtual time.
   */
  async settle(): Promise<void> {
    this.assertOpen();
    while (true) {
      for (let i = 0; i < MICROTASK_SETTLE_PASSES; i++) {
        await Promise.resolve();
      }
      if (this.inFlight === 0) {
        return;
      }
      await this.waitForIdle();
    }
  }

  /**
   * Waits for the bubble to become idle (all microtasks and tracked work settled),
   * then jumps virtual time to the next due timer (if any) and settles again.
   */
  async wait(): Promise<void> {
    this.assertOpen();
    await this.settle();
    if (this.clock.nextDueTime() !== undefined) {
      this.clock.stepNext();
      await this.settle();
    }
  }

  /**
   * Advances virtual time by `ms`, settling tracked work after each intermediate timer.
   */
  async sleep(ms: number): Promise<void> {
    this.assertOpen();
    if (!Number.isFinite(ms) || ms < 0) {
      throw new SynctestError(`sleep duration must be finite and >= 0, got ${String(ms)}`);
    }
    const target = this.clock.now() + ms;
    while (true) {
      await this.settle();
      const due = this.clock.nextDueTime();
      if (due === undefined || due > target) {
        break;
      }
      this.clock.stepNext();
    }
    const remaining = target - this.clock.now();
    if (remaining > 0) {
      this.clock.advance(remaining);
    }
    await this.settle();
  }

  /**
   * Repeatedly settles and advances to the next timer until no work or timers remain.
   */
  async drain(): Promise<void> {
    this.assertOpen();
    let steps = 0;
    while (true) {
      await this.settle();
      if (this.clock.nextDueTime() === undefined) {
        return;
      }
      steps++;
      if (steps > this.maxDrainSteps) {
        throw new DeadlockError(
          `synctest.drain() exceeded ${String(this.maxDrainSteps)} timer steps (possible uncancelled setInterval)`,
        );
      }
      this.clock.stepNext();
    }
  }

  /** Creates a tracked RPC worker client bound to this bubble. */
  worker(endpoint: MessageEndpoint): TrackedWorker {
    this.assertOpen();
    return createTrackedWorker(endpoint, this);
  }

  /** Wraps a MessageChannel so its cross-port messages are tracked by this bubble. */
  channel(pair: { readonly port1: MessagePort; readonly port2: MessagePort }): TrackedChannelPair {
    this.assertOpen();
    return trackChannel(pair, this);
  }

  /** Creates an AudioStepper bound to this bubble. */
  audio<TBuffer = AudioBufferLike>(ctx: SteppableAudioContext<TBuffer>): AudioStepper<TBuffer> {
    this.assertOpen();
    return createAudioStepper(ctx, this);
  }

  /** Marks the bubble closed; subsequent operations throw BubbleClosedError. */
  close(): void {
    this.closed = true;
    const toWake = this.waiters;
    this.waiters = [];
    for (const wake of toWake) {
      wake();
    }
  }

  private assertOpen(): void {
    if (this.closed) {
      throw new BubbleClosedError();
    }
  }

  private waitForIdle(): Promise<void> {
    if (this.inFlight === 0) {
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      this.waiters.push(resolve);
    });
  }
}

/**
 * Runs `fn` inside an isolated synctest bubble with its own virtual clock.
 */
export async function run<T>(
  fn: (t: Bubble) => T | Promise<T>,
  options?: BubbleOptions,
): Promise<T> {
  const clock = new VirtualClock(options);
  const bubble = new Bubble(clock, options?.maxDrainSteps);
  const restore = options?.patchGlobals === false ? (): void => {} : installGlobalClock(clock);
  try {
    return await fn(bubble);
  } finally {
    bubble.close();
    restore();
  }
}
