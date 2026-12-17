import { test } from "udone:test";
import { AudioStepper } from "./audio.ts";
import { run, SynctestError } from "./bubble.ts";
import { assertDeepEquals, assertRejects, assertStrictEquals } from "./assert_test.ts";

test("steps real OfflineAudioContext deterministically across repeated runs", async () => {
  const renderOnce = async (): Promise<readonly number[]> => {
    return await run(async (t) => {
      const ctx = new OfflineAudioContext(1, 4800, 4800);
      const src = ctx.createConstantSource();
      src.offset.setValueAtTime(0.25, 0);
      src.connect(ctx.destination);
      src.start(0);

      const stepper = t.audio(ctx);
      await stepper.stepTo(0.25);
      src.offset.setValueAtTime(0.5, ctx.currentTime);
      await stepper.stepTo(0.5);
      src.offset.setValueAtTime(0.75, ctx.currentTime);

      const buffer = await stepper.finish();
      const ch = buffer.getChannelData(0);
      return [ch[0], ch[1600], ch[3200], ch[4799]];
    });
  };

  const first = await renderOnce();
  const second = await renderOnce();

  assertDeepEquals(first, second);
  assertStrictEquals(first[0], 0.25);
  assertStrictEquals(first[1], 0.5);
  assertStrictEquals(first[2], 0.75);
  assertStrictEquals(first[3], 0.75);
});

test("rejects non-monotonic or out-of-range stepTo calls", async () => {
  const ctx = new OfflineAudioContext(1, 4800, 4800);
  const stepper = new AudioStepper(ctx);

  await assertRejects(stepper.stepTo(0), SynctestError, "out of range");
  await assertRejects(stepper.stepTo(2), SynctestError, "out of range");

  await stepper.stepTo(0.5);
  await assertRejects(stepper.stepTo(0.5), SynctestError, "must be greater");

  await stepper.finish();
  await assertRejects(stepper.stepTo(0.75), SynctestError, "has finished");
});
