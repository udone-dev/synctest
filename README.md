# synctest

Deterministic virtual time across a browser page and its workers for `udone test`, inspired by Go's `testing/synctest`.

Everything started inside `synctest.test(t, async () => ...)` shares one virtual clock (`setTimeout`, `setInterval`, `Date`, `performance.now`, `AbortSignal.timeout`, `requestAnimationFrame`) across the page and any `Worker` / `SharedWorker` (module, classic, `blob:`, `data:`, nested), with zero changes to worker code.

## Install (`udone`)

```json
{
  "udone": {
    "experiments": ["packages"]
  },
  "dependencies": {
    "synctest": "github:udone-dev/synctest#semver:^0.2.0"
  }
}
```

## Quick start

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

### `OfflineAudioContext` (`synctest/audio`)

```ts
import { AudioStepper } from "synctest/audio";

const audio = new OfflineAudioContext(1, 4800, 4800);
const stepper = new AudioStepper(audio);
await stepper.stepTo(0.5);
const buffer = await stepper.finish();
```

## Exports

| Subpath | Contents |
|---|---|
| `synctest` | `test`, `wait`, `sleep`, `SynctestError`, `TestContextLike` |
| `synctest/audio` | `AudioStepper`, `AudioBufferLike`, `SteppableAudioContext` |
