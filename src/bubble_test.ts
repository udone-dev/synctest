import { test } from "udone:test";
import { BubbleClosedError, DeadlockError, run, SynctestError } from "./bubble.ts";
import { assertRejects, assertStrictEquals } from "./assert_test.ts";

test("reconnects after 5s via t.wait() without waiting wall time", async () => {
  const wallStart = Date.now();

  const result = await run(async (t) => {
    let retries = 0;
    const drop = (): void => {
      setTimeout(() => {
        retries++;
      }, 5_000);
    };

    drop();
    await t.wait();

    return { retries, elapsed: t.now() };
  });

  const wallElapsed = Date.now() - wallStart;
  assertStrictEquals(result.retries, 1);
  assertStrictEquals(result.elapsed, 5_000);
  assertStrictEquals(wallElapsed < 500, true, "completed without real 5s wait");
});

test("t.wait() settles in-flight work before advancing to the next timer", async () => {
  await run(async (t) => {
    let timerFired = false;
    let workCompleted = false;

    const doneAsync = t.beginWork();
    queueMicrotask(() => {
      workCompleted = true;
      setTimeout(() => {
        timerFired = true;
      }, 100);
      doneAsync();
    });

    await t.wait();

    assertStrictEquals(workCompleted, true);
    assertStrictEquals(timerFired, true);
    assertStrictEquals(t.now(), 100);
  });
});

test("t.sleep() interleaves intermediate timers at exact virtual timestamps", async () => {
  await run(async (t) => {
    const timestamps: number[] = [];

    setTimeout(() => {
      timestamps.push(t.now());
      setTimeout(() => {
        timestamps.push(t.now());
      }, 30);
    }, 20);

    await t.sleep(100);

    assertStrictEquals(t.now(), 100);
    assertStrictEquals(timestamps.length, 2);
    assertStrictEquals(timestamps[0], 20);
    assertStrictEquals(timestamps[1], 50);
  });
});

test("t.drain() throws DeadlockError on uncancelled interval", async () => {
  await run(async (t) => {
    setInterval(() => {}, 10);

    await assertRejects(t.drain(), DeadlockError, "exceeded");
  }, { maxDrainSteps: 20 });
});

test("throws BubbleClosedError when bubble is used after run() exits", async () => {
  let leaked: { now(): number } | undefined;

  await run((t) => {
    leaked = t;
  });

  if (leaked === undefined) {
    throw new Error("expected bubble reference");
  }
  let caught: unknown;
  try {
    leaked.now();
  } catch (err) {
    caught = err;
  }
  assertStrictEquals(caught instanceof BubbleClosedError, true);
  assertStrictEquals(caught instanceof SynctestError, true);
});
