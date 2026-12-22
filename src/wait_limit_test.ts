import { test } from "udone:test";
import { assertRejects, assertStrictEquals } from "./assert_test.ts";
import * as synctest from "./synctest.ts";

// In a file of its own: each test waits out the limit, 10 s of real time.
const cases = [
  {
    name: "a worker stuck in a loop",
    script: "./testdata/busy_worker.ts",
    error: false,
  },
  {
    name: "a worker whose script is missing",
    script: "./testdata/missing_worker.ts",
    error: true,
  },
];

for (const c of cases) {
  test(`wait() fails on ${c.name}`, async (t) => {
    const err = await assertRejects(
      synctest.test(t, async () => {
        const w = new Worker(new URL(c.script, import.meta.url), { type: "module" });
        w.postMessage(1);
        await synctest.wait();
      }),
      synctest.SynctestError,
      "nothing settled in 10 s; still pending: a message to worker ",
    );
    // The pending message names its worker: ./testdata/busy_worker.ts.
    assertStrictEquals(err.message.includes(`${c.script.slice(1)}, not yet received`), true, err.message);
    assertStrictEquals(err.message.includes("the bubble's first error"), c.error, err.message);
  });
}
