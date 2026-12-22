# synctest

Deterministic virtual time across a browser page, its workers, and Web Audio for `udone test`, inspired by Go's `testing/synctest`.

Everything started inside `synctest.test(t, async () => ...)` shares one virtual clock (`setTimeout`, `setInterval`, `Date`, `performance.now`, `AbortSignal.timeout`, `requestAnimationFrame`, `AudioContext`, `OfflineAudioContext`) across the page and any `Worker` / `SharedWorker` (module, classic, `blob:`, `data:`, nested), with zero changes to app or worker code.

## Install (`udone`)

```json
{
  "udone": {
    "experiments": ["packages"]
  },
  "dependencies": {
    "github.com/udone-dev/synctest": "git:^0.4.0"
  }
}
```

## Quick start

```ts
import { test } from "udone:test";
import * as synctest from "github.com/udone-dev/synctest";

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

### Web Audio (`AudioContext` & `OfflineAudioContext`)

Plain `AudioContext` and `OfflineAudioContext` (including `AnalyserNode` and `AudioWorkletNode`) advance automatically alongside JS timers when `synctest.sleep(ms)` runs:

```ts
test("audio and timers advance together", async (t) => {
  await synctest.test(t, async () => {
    const ctx = new AudioContext({ sampleRate: 4800 });
    const src = ctx.createConstantSource();
    src.offset.setValueAtTime(0.25, 0);
    const analyser = ctx.createAnalyser();
    analyser.fftSize = 128;
    src.connect(analyser);
    analyser.connect(ctx.destination);
    src.start(0);
    setTimeout(() => src.offset.setValueAtTime(0.75, ctx.currentTime), 250);

    await synctest.sleep(500);
    const data = new Float32Array(analyser.fftSize);
    analyser.getFloatTimeDomainData(data);
    await ctx.close();
  });
});
```

## Exports

| Symbol | Description |
|---|---|
| `test(t, fn)` | Runs `fn` inside a virtual-time bubble shared across page, workers, and Web Audio |
| `wait()` | Settles microtasks and in-flight worker messages without advancing virtual time; fails with a `SynctestError` naming what is still pending when nothing settles for 10 s of real time |
| `sleep(ms)` | Advances virtual time by `ms` across timers, workers, and Web Audio |
| `SynctestError` | Error thrown on invalid usage or bubble misuse |
| `TestContextLike` | Minimal test context interface (`{ readonly name: string }`) |
