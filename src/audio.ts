import { SynctestError } from "./errors.ts";
import type { BubbleTracker } from "./worker.ts";

/**
 * Structural subset of AudioBuffer.
 */
export interface AudioBufferLike {
  readonly sampleRate: number;
  readonly length: number;
  readonly duration: number;
  readonly numberOfChannels: number;
  getChannelData(channel: number): Float32Array;
}

/**
 * Structural subset of OfflineAudioContext needed for deterministic stepping.
 */
export interface SteppableAudioContext<TBuffer = AudioBufferLike> {
  readonly currentTime: number;
  readonly sampleRate: number;
  readonly length: number;
  suspend(suspendTime: number): Promise<void>;
  resume(): Promise<void>;
  startRendering(): Promise<TBuffer>;
}

type StepperState =
  | { readonly kind: "idle" }
  | { readonly kind: "suspended"; readonly at: number }
  | { readonly kind: "finished" };

/**
 * Drives an OfflineAudioContext through explicit suspend(t)/resume() checkpoints.
 */
export class AudioStepper<TBuffer = AudioBufferLike> {
  readonly durationSeconds: number;
  private readonly ctx: SteppableAudioContext<TBuffer>;
  private readonly tracker: BubbleTracker | undefined;
  private state: StepperState = { kind: "idle" };
  private renderPromise: Promise<TBuffer> | undefined;

  constructor(ctx: SteppableAudioContext<TBuffer>, tracker?: BubbleTracker) {
    if (!Number.isFinite(ctx.sampleRate) || ctx.sampleRate <= 0) {
      throw new SynctestError(`invalid sampleRate: ${String(ctx.sampleRate)}`);
    }
    if (!Number.isFinite(ctx.length) || ctx.length < 0) {
      throw new SynctestError(`invalid length: ${String(ctx.length)}`);
    }
    this.ctx = ctx;
    this.tracker = tracker;
    this.durationSeconds = ctx.length / ctx.sampleRate;
  }

  /** Current audio time reported by the underlying context. */
  currentTime(): number {
    return this.ctx.currentTime;
  }

  /**
   * Advances rendering deterministically to `seconds` and suspends there.
   */
  async stepTo(seconds: number): Promise<void> {
    if (this.state.kind === "finished") {
      throw new SynctestError("cannot stepTo after audio rendering has finished");
    }
    if (!Number.isFinite(seconds) || seconds <= 0 || seconds > this.durationSeconds) {
      throw new SynctestError(
        `stepTo(${String(seconds)}) out of range (0, ${String(this.durationSeconds)}]`,
      );
    }
    if (this.state.kind === "suspended" && seconds <= this.state.at) {
      throw new SynctestError(
        `stepTo(${String(seconds)}) must be greater than current suspend time ${String(this.state.at)}`,
      );
    }

    const done = this.tracker?.beginWork();
    try {
      const suspendPromise = this.ctx.suspend(seconds);
      if (this.state.kind === "idle") {
        this.renderPromise = this.ctx.startRendering();
      } else {
        await this.ctx.resume();
      }
      await suspendPromise;
      this.state = { kind: "suspended", at: seconds };
    } finally {
      done?.();
    }
  }

  /**
   * Resumes rendering to completion and returns the rendered audio buffer.
   */
  async finish(): Promise<TBuffer> {
    if (this.state.kind === "finished") {
      throw new SynctestError("audio rendering has already finished");
    }
    const done = this.tracker?.beginWork();
    try {
      if (this.state.kind === "idle") {
        this.renderPromise = this.ctx.startRendering();
      } else {
        await this.ctx.resume();
      }
      if (this.renderPromise === undefined) {
        throw new SynctestError("missing render promise");
      }
      const buffer = await this.renderPromise;
      this.state = { kind: "finished" };
      return buffer;
    } finally {
      done?.();
    }
  }
}

/** Creates an AudioStepper for an OfflineAudioContext. */
export function createAudioStepper<TBuffer = AudioBufferLike>(
  ctx: SteppableAudioContext<TBuffer>,
  tracker?: BubbleTracker,
): AudioStepper<TBuffer> {
  return new AudioStepper(ctx, tracker);
}
