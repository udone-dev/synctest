# synctest

Deterministic virtual time and bubble coordination for browser code, inspired by Go's `testing/synctest`.

Everything started inside `run(async (t) => ...)` shares one virtual clock (`setTimeout`, `setInterval`, `Date`, `performance.now`), and `t.wait()` advances virtual time only after microtasks and tracked worker/audio work settle.

## Install (`udone`)

```json
{
  "udone": {
    "experiments": ["packages"]
  },
  "dependencies": {
    "synctest": "github:udone-dev/synctest#semver:^0.1.0"
  }
}
```

## Quick start

With `udone test`, `synctest.test(t, fn)` gives the page and any same-origin `Worker`s it starts one shared virtual clock (`setTimeout`, `setInterval`, `Date`, `performance.now`) without modifying worker code:

```ts
import { test } from "udone:test";
import * as synctest from "synctest";

test("worker echo", async (t) => {
  await synctest.test(t, async () => {
    const w = new Worker(new URL("./echo_worker.ts", import.meta.url), { type: "module" });
    let reply: unknown = null;
    w.onmessage = (e) => {
      reply = e.data;
    };
    w.postMessage({ delay: 3000 });

    await synctest.wait();        // settle microtasks & worker delivery without advancing time
    await synctest.sleep(3_000);  // advance shared clock by 3000ms
    w.terminate();
  });
});
```

Or use the lower-level `run(async (t) => ...)` bubble directly:

```ts
import { run } from "synctest";

await run(async (t) => {
  let retries = 0;
  setTimeout(() => {
    retries++;
  }, 5_000);

  await t.wait(); // settles work, then jumps virtual time to 5000ms
  console.log(retries, t.now()); // 1, 5000
});
```

### Workers & `OfflineAudioContext`

```ts
import { run } from "synctest";
import { exposeWorker } from "synctest/worker";

const stop = exposeWorker(port2, {
  ping: (msg) => `pong:${String(msg)}`,
});

await run(async (t) => {
  const worker = t.worker(port1);
  const reply = await worker.call<string>("ping", "hi");
  worker.close();

  const ctx = new OfflineAudioContext(1, 4800, 4800);
  const stepper = t.audio(ctx);
  await stepper.stepTo(0.25);
  const buf = await stepper.finish();
});

stop();
```

## Exports

| Subpath | Main APIs | Purpose |
|---|---|---|
| `synctest` | `run`, `Bubble`, `SynctestError`, `DeadlockError`, `BubbleClosedError` | Virtual-clock bubble (`settle`, `wait`, `sleep`, `drain`, `beginWork`) |
| `synctest/clock` | `VirtualClock`, `installGlobalClock` | Standalone virtual clock and global timer/`Date`/`performance.now` patching |
| `synctest/worker` | `exposeWorker`, `createTrackedWorker`, `trackChannel`, `WorkerRpcError` | Bubble-tracked worker RPC and `MessageChannel` |
| `synctest/audio` | `AudioStepper` | Deterministic `OfflineAudioContext` `suspend(t)` / `resume()` stepping |

See the JSDoc comments in `src/*.ts` for full signatures and options.
