import { createAudioStepper, type SteppableAudioContext } from "../src/audio.ts";
import { run, SynctestError } from "../src/bubble.ts";
import { assertDeepEquals, assertRejects, assertStrictEquals } from "./assert_test.ts";

class FakeOfflineAudioContext implements SteppableAudioContext<Float32Array> {
  readonly sampleRate: number;
  readonly length: number;
  currentTime = 0;
  readonly suspendPoints: number[] = [];
  private pendingSuspends: Map<number, () => void> = new Map();
  private finishResolve: ((buf: Float32Array) => void) | undefined;

  constructor(sampleRate: number, length: number) {
    this.sampleRate = sampleRate;
    this.length = length;
  }

  suspend(suspendTime: number): Promise<void> {
    return new Promise<void>((resolve) => {
      this.suspendPoints.push(suspendTime);
      this.pendingSuspends.set(suspendTime, resolve);
    });
  }

  startRendering(): Promise<Float32Array> {
    const renderPromise = new Promise<Float32Array>((resolve) => {
      this.finishResolve = resolve;
    });
    queueMicrotask(() => this.advanceToNextPoint());
    return renderPromise;
  }

  resume(): Promise<void> {
    queueMicrotask(() => this.advanceToNextPoint());
    return Promise.resolve();
  }

  private advanceToNextPoint(): void {
    let nextTime: number | undefined;
    for (const t of this.pendingSuspends.keys()) {
      if (nextTime === undefined || t < nextTime) {
        nextTime = t;
      }
    }
    if (nextTime !== undefined) {
      this.currentTime = nextTime;
      const resolve = this.pendingSuspends.get(nextTime);
      this.pendingSuspends.delete(nextTime);
      resolve?.();
      return;
    }
    this.currentTime = this.length / this.sampleRate;
    const buf = new Float32Array(this.length);
    for (let i = 0; i < buf.length; i++) {
      buf[i] = i / this.sampleRate;
    }
    this.finishResolve?.(buf);
  }
}

Deno.test("steps OfflineAudioContext deterministically across repeated runs", async () => {
  const renderOnce = async (): Promise<{ readonly suspends: number[]; readonly samples: number[] }> => {
    return await run(async (t) => {
      const ctx = new FakeOfflineAudioContext(100, 100);
      const stepper = t.audio(ctx);

      await stepper.stepTo(0.25);
      const atQuarter = stepper.currentTime();
      await stepper.stepTo(0.5);
      const atHalf = stepper.currentTime();
      const buffer = await stepper.finish();

      assertStrictEquals(atQuarter, 0.25);
      assertStrictEquals(atHalf, 0.5);
      assertStrictEquals(stepper.currentTime(), 1.0);
      return { suspends: ctx.suspendPoints, samples: [buffer[0], buffer[25], buffer[50]] };
    });
  };

  const first = await renderOnce();
  const second = await renderOnce();

  assertDeepEquals(first, second);
  assertDeepEquals(first.suspends, [0.25, 0.5]);
});

Deno.test("rejects non-monotonic or out-of-range stepTo calls", async () => {
  const ctx = new FakeOfflineAudioContext(100, 100);
  const stepper = createAudioStepper(ctx);

  await assertRejects(stepper.stepTo(0), SynctestError, "out of range");
  await assertRejects(stepper.stepTo(2), SynctestError, "out of range");

  await stepper.stepTo(0.5);
  await assertRejects(stepper.stepTo(0.5), SynctestError, "must be greater");

  await stepper.finish();
  await assertRejects(stepper.stepTo(0.75), SynctestError, "has finished");
});
