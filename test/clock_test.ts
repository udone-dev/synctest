import { SynctestError } from "../src/errors.ts";
import { installGlobalClock, VirtualClock } from "../src/clock.ts";
import { assertDeepEquals, assertStrictEquals, assertThrows } from "./assert_test.ts";

Deno.test("normalizes negative, NaN, and zero delays to 0", () => {
  const cases = [
    { name: "zero", delay: 0 },
    { name: "negative", delay: -50 },
    { name: "NaN", delay: Number.NaN },
    { name: "Infinity", delay: Number.POSITIVE_INFINITY },
  ] as const;

  for (const c of cases) {
    const clock = new VirtualClock();
    let ran = false;

    clock.setTimeout(() => {
      ran = true;
    }, c.delay);
    const stepped = clock.stepNext();

    assertStrictEquals(stepped, true, c.name);
    assertStrictEquals(ran, true, c.name);
    assertStrictEquals(clock.now(), 0, c.name);
  }
});

Deno.test("runs timers in chronological and FIFO order", () => {
  const clock = new VirtualClock();
  const order: string[] = [];

  clock.setTimeout(() => order.push("t50"), 50);
  clock.setTimeout(() => order.push("t10-a"), 10);
  clock.setTimeout(() => order.push("t10-b"), 10);
  clock.setTimeout(() => order.push("t25"), 25);

  clock.advance(100);

  assertDeepEquals(order, ["t10-a", "t10-b", "t25", "t50"]);
  assertStrictEquals(clock.now(), 100);
});

Deno.test("cancels pending timeout before and during batch execution", () => {
  const clock = new VirtualClock();
  const order: string[] = [];
  let secondId = 0;

  clock.setTimeout(() => {
    order.push("first");
    clock.clearTimeout(secondId);
  }, 10);
  secondId = clock.setTimeout(() => {
    order.push("second");
  }, 10);

  clock.stepNext();

  assertDeepEquals(order, ["first"]);
  assertStrictEquals(clock.pendingCount(), 0);
});

Deno.test("repeats setInterval until clearInterval", () => {
  const clock = new VirtualClock();
  let count = 0;
  let id = 0;

  id = clock.setInterval(() => {
    count++;
    if (count === 3) {
      clock.clearInterval(id);
    }
  }, 25);

  clock.advance(200);

  assertStrictEquals(count, 3);
  assertStrictEquals(clock.pendingCount(), 0);
});

Deno.test("rejects negative or non-finite advance duration", () => {
  const clock = new VirtualClock();

  assertThrows(() => clock.advance(-1), SynctestError, "finite and >= 0");
  assertThrows(() => clock.advance(Number.NaN), SynctestError, "finite and >= 0");
});

Deno.test("synchronizes global Date and performance.now and restores globals", () => {
  const realDate = globalThis.Date;
  const realSetTimeout = globalThis.setTimeout;
  const realPerfNow = globalThis.performance.now;
  const epoch = Date.UTC(2030, 5, 15, 12, 0, 0);
  const clock = new VirtualClock({ startEpochMs: epoch });

  const restore = installGlobalClock(clock);
  try {
    assertStrictEquals(Date.now(), epoch);
    assertStrictEquals(new Date().getTime(), epoch);
    assertStrictEquals(Date(), new Date().toString());
    assertStrictEquals(new Date(2026, 0, 15).getFullYear(), 2026);
    assertStrictEquals(new Date() instanceof realDate, true);
    assertStrictEquals(performance.now(), 0);

    let firedAt = -1;
    setTimeout(() => {
      firedAt = performance.now();
    }, 250);
    clock.advance(250);

    assertStrictEquals(firedAt, 250);
    assertStrictEquals(Date.now(), epoch + 250);
  } finally {
    restore();
  }

  assertStrictEquals(globalThis.Date, realDate);
  assertStrictEquals(globalThis.setTimeout, realSetTimeout);
  assertStrictEquals(globalThis.performance.now, realPerfNow);
});
