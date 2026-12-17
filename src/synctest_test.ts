import { test } from "udone:test";
import { assertDeepEquals, assertRejects, assertStrictEquals } from "./assert_test.ts";
import * as synctest from "./synctest.ts";

interface EchoReply {
  readonly id: number;
  readonly at: number;
  readonly perf: number;
}

interface LocationReply {
  readonly search: string;
  readonly href: string;
}

test("advances page setTimeout, Date.now, and performance.now in virtual time", async (t) => {
  await synctest.test(t, async () => {
    const base = Date.UTC(2000, 0, 1);
    let fired = false;
    setTimeout(() => {
      fired = true;
    }, 5000);

    await synctest.sleep(4999);
    assertStrictEquals(fired, false);
    await synctest.sleep(1);

    assertStrictEquals(fired, true);
    assertStrictEquals(Date.now(), base + 5000);
    assertStrictEquals(performance.now(), 5000);
  });
});

test("stops repeating setInterval when clearInterval is called inside callback", async (t) => {
  await synctest.test(t, async () => {
    let ticks = 0;
    const iv = setInterval(() => {
      ticks++;
      if (ticks === 3) clearInterval(iv);
    }, 1000);

    await synctest.sleep(5000);

    assertStrictEquals(ticks, 3);
  });
});

test("shares the active virtual clock with t.step", async (t) => {
  await synctest.test(t, async (st) => {
    let stepDone = false;

    const ok = await st.step("virtual step", async () => {
      setTimeout(() => {
        stepDone = true;
      }, 1000);
      await synctest.sleep(1000);
    });

    assertStrictEquals(ok, true);
    assertStrictEquals(stepDone, true);
  });
});

test("shares virtual clock with an unmodified module worker", async (t) => {
  await synctest.test(t, async () => {
    const w = new Worker(new URL("./testdata/echo_worker.ts", import.meta.url), { type: "module" });
    let reply: EchoReply | null = null;
    w.onmessage = (e: MessageEvent<EchoReply>) => {
      reply = e.data;
    };
    w.postMessage({ id: 1, delay: 3000 });

    await synctest.sleep(2999);
    assertStrictEquals(reply, null);
    await synctest.sleep(1);

    if (reply === null) throw new Error("expected worker reply at 3000ms");
    const got: EchoReply = reply;
    assertStrictEquals(got.id, 1);
    assertStrictEquals(got.perf, 3000);
    w.terminate();
  });
});

test("coordinates worker-to-worker MessageChannel ping-pong", async (t) => {
  await synctest.test(t, async () => {
    const a = new Worker(new URL("./testdata/relay_worker.ts", import.meta.url), { type: "module" });
    const b = new Worker(new URL("./testdata/relay_worker.ts", import.meta.url), { type: "module" });
    const ch = new MessageChannel();
    let doneAt: number | null = null;
    a.onmessage = (e: MessageEvent<{ readonly done?: boolean; readonly at?: number }>) => {
      if (e.data.done && e.data.at !== undefined) doneAt = e.data.at;
    };
    b.onmessage = (e: MessageEvent<{ readonly done?: boolean; readonly at?: number }>) => {
      if (e.data.done && e.data.at !== undefined) doneAt = e.data.at;
    };
    a.postMessage({ type: "init", port: ch.port1, start: true, rounds: 10 }, [ch.port1]);
    b.postMessage({ type: "init", port: ch.port2, start: false, rounds: 10 }, [ch.port2]);
    const base = Date.now();

    await synctest.sleep(10_000);

    assertStrictEquals(doneAt, base + 10_000);
    a.terminate();
    b.terminate();
  });
});

test("shares virtual clock with classic worker", async (t) => {
  await synctest.test(t, async () => {
    const w = new Worker(new URL("./testdata/classic_worker.js", import.meta.url));
    interface ClassicReply {
      readonly classic: boolean;
      readonly got: string;
    }
    let reply: ClassicReply | null = null;
    w.onmessage = (e: MessageEvent<ClassicReply>) => {
      reply = e.data;
    };
    w.postMessage("hi");

    await synctest.sleep(2000);

    if (reply === null) throw new Error("expected classic worker reply");
    const got: ClassicReply = reply;
    assertStrictEquals(got.classic, true);
    assertStrictEquals(got.got, "hi");
    w.terminate();
  });
});

test("cancels pending worker timers on worker.terminate", async (t) => {
  await synctest.test(t, async () => {
    const w = new Worker(new URL("./testdata/echo_worker.ts", import.meta.url), { type: "module" });
    let reply: unknown = null;
    w.onmessage = (e: MessageEvent<unknown>) => {
      reply = e.data;
    };
    w.postMessage({ id: 2, delay: 1000 });
    await synctest.wait();

    w.terminate();
    await synctest.sleep(2000);

    assertStrictEquals(reply, null);
  });
});

test("cancels pending worker timers when worker calls self.close", async (t) => {
  await synctest.test(t, async () => {
    const w = new Worker(new URL("./testdata/close_worker.ts", import.meta.url), { type: "module" });
    let reply: unknown = null;
    w.onmessage = (e: MessageEvent<unknown>) => {
      reply = e.data;
    };
    w.postMessage("arm");
    await synctest.wait();

    w.postMessage("close");
    await synctest.sleep(3000);

    assertStrictEquals(reply, null);
    w.terminate();
  });
});

test("completes worker top-level await on virtual timer without deadlock", async (t) => {
  await synctest.test(t, async () => {
    const w = new Worker(new URL("./testdata/tla_worker.ts", import.meta.url), { type: "module" });
    let reply: { readonly readyAt: number } | null = null;
    w.onmessage = (e: MessageEvent<{ readonly readyAt: number }>) => {
      reply = e.data;
    };

    await synctest.sleep(999);
    assertStrictEquals(reply, null);
    await synctest.sleep(1);

    if (reply === null) throw new Error("expected TLA worker completion at 1000ms");
    assertStrictEquals((reply as { readonly readyAt: number }).readyAt, 1000);
    w.terminate();
  });
});

test("reports empty self.location.search when worker URL has no user query", async (t) => {
  await synctest.test(t, async () => {
    const w = new Worker(new URL("./testdata/location_worker.ts", import.meta.url), { type: "module" });
    let loc: LocationReply | null = null;
    w.onmessage = (e: MessageEvent<LocationReply>) => {
      loc = e.data;
    };
    w.postMessage("check");

    await synctest.wait();

    if (loc === null) throw new Error("expected location reply");
    const got: LocationReply = loc;
    assertStrictEquals(got.search, "");
    assertStrictEquals(got.href.includes("__udone_"), false);
    w.terminate();
  });
});

test("preserves user query params in self.location.search while hiding internal params", async (t) => {
  await synctest.test(t, async () => {
    const u = new URL("./testdata/location_worker.ts", import.meta.url);
    u.searchParams.set("mode", "fast");
    const w = new Worker(u, { type: "module" });
    let loc: LocationReply | null = null;
    w.onmessage = (e: MessageEvent<LocationReply>) => {
      loc = e.data;
    };
    w.postMessage("check");

    await synctest.wait();

    if (loc === null) throw new Error("expected location reply");
    const got: LocationReply = loc;
    assertStrictEquals(got.search, "?mode=fast");
    assertStrictEquals(got.href.includes("__udone_"), false);
    w.terminate();
  });
});

test("shares virtual clock with blob module worker", async (t) => {
  await synctest.test(t, async () => {
    const url = URL.createObjectURL(
      new Blob([`self.onmessage = () => setTimeout(() => self.postMessage({ at: performance.now() }), 1200);`], {
        type: "text/javascript",
      }),
    );
    const w = new Worker(url, { type: "module" });
    let reply: { readonly at: number } | null = null;
    w.onmessage = (e: MessageEvent<{ readonly at: number }>) => {
      reply = e.data;
    };
    w.postMessage("go");

    await synctest.sleep(1200);

    if (reply === null) throw new Error("expected blob module reply");
    assertStrictEquals((reply as { readonly at: number }).at, 1200);
    w.terminate();
    URL.revokeObjectURL(url);
  });
});

test("shares virtual clock with blob classic worker", async (t) => {
  await synctest.test(t, async () => {
    const url = URL.createObjectURL(
      new Blob([`self.onmessage = function() { setTimeout(function() { self.postMessage({ at: performance.now() }); }, 1500); };`], {
        type: "text/javascript",
      }),
    );
    const w = new Worker(url);
    let reply: { readonly at: number } | null = null;
    w.onmessage = (e: MessageEvent<{ readonly at: number }>) => {
      reply = e.data;
    };
    w.postMessage("go");

    await synctest.sleep(1500);

    if (reply === null) throw new Error("expected blob classic reply");
    assertStrictEquals((reply as { readonly at: number }).at, 1500);
    w.terminate();
    URL.revokeObjectURL(url);
  });
});

test("shares virtual clock with data URL classic worker", async (t) => {
  await synctest.test(t, async () => {
    const code = `self.onmessage = function() { setTimeout(function() { self.postMessage({ at: performance.now() }); }, 900); };`;
    const url = `data:text/javascript,${encodeURIComponent(code)}`;
    const w = new Worker(url);
    let reply: { readonly at: number } | null = null;
    w.onmessage = (e: MessageEvent<{ readonly at: number }>) => {
      reply = e.data;
    };
    w.postMessage("go");

    await synctest.sleep(900);

    if (reply === null) throw new Error("expected data URL reply");
    assertStrictEquals((reply as { readonly at: number }).at, 900);
    w.terminate();
  });
});

test("shares virtual clock with nested child worker", async (t) => {
  await synctest.test(t, async () => {
    const parent = new Worker(new URL("./testdata/parent_worker.ts", import.meta.url), { type: "module" });
    let reply: EchoReply | null = null;
    parent.onmessage = (e: MessageEvent<EchoReply>) => {
      reply = e.data;
    };
    parent.postMessage({ id: 7, delay: 2500 });

    await synctest.sleep(2499);
    assertStrictEquals(reply, null);
    await synctest.sleep(1);

    if (reply === null) throw new Error("expected nested worker reply at 2500ms");
    const got: EchoReply = reply;
    assertStrictEquals(got.id, 7);
    assertStrictEquals(got.perf, 2500);
    parent.terminate();
  });
});

test("fires causal worker chain strictly before later page timer", async (t) => {
  await synctest.test(t, async () => {
    const a = new Worker(new URL("./testdata/order_worker.ts", import.meta.url), { type: "module" });
    const b = new Worker(new URL("./testdata/order_worker.ts", import.meta.url), { type: "module" });
    const ch = new MessageChannel();
    const events: string[] = [];
    b.onmessage = (e: MessageEvent<{ readonly at: number }>) => {
      events.push(`worker:${e.data.at}`);
    };
    b.postMessage({ type: "relay", port: ch.port2 }, [ch.port2]);
    a.postMessage({ type: "start", port: ch.port1 }, [ch.port1]);
    setTimeout(() => {
      events.push(`page:${performance.now()}`);
    }, 200);

    await synctest.sleep(200);

    assertDeepEquals(events, ["worker:150", "page:200"]);
    a.terminate();
    b.terminate();
  });
});

test("worker spawned mid-test inherits elapsed virtual clock", async (t) => {
  await synctest.test(t, async () => {
    await synctest.sleep(4000);
    const w = new Worker(new URL("./testdata/echo_worker.ts", import.meta.url), { type: "module" });
    let reply: EchoReply | null = null;
    w.onmessage = (e: MessageEvent<EchoReply>) => {
      reply = e.data;
    };
    w.postMessage({ id: 9, delay: 1000 });

    await synctest.sleep(1000);

    if (reply === null) throw new Error("expected reply at 5000ms");
    assertStrictEquals((reply as EchoReply).perf, 5000);
    w.terminate();
  });
});

test("propagates uncaught worker timer error to synctest.test", async (t) => {
  await assertRejects(
    synctest.test(t, async () => {
      const w = new Worker(new URL("./testdata/error_worker.ts", import.meta.url), { type: "module" });
      w.postMessage("boom");
      await synctest.sleep(500);
    }),
    Error,
    "worker boom",
  );
});

test("fires page AbortSignal.timeout on virtual clock", async (t) => {
  await synctest.test(t, async () => {
    const sig = AbortSignal.timeout(5000);
    let aborted = false;
    sig.addEventListener("abort", () => {
      aborted = true;
    });

    await synctest.sleep(4999);
    assertStrictEquals(aborted, false);
    await synctest.sleep(1);

    assertStrictEquals(aborted, true);
  });
});

test("fires worker AbortSignal.timeout on virtual clock", async (t) => {
  await synctest.test(t, async () => {
    const w = new Worker(new URL("./testdata/abort_worker.ts", import.meta.url), { type: "module" });
    let reply: { readonly aborted: boolean; readonly at: number } | null = null;
    w.onmessage = (e: MessageEvent<{ readonly aborted: boolean; readonly at: number }>) => {
      reply = e.data;
    };
    w.postMessage("start");

    await synctest.sleep(2500);

    if (reply === null) throw new Error("expected worker abort at 2500ms");
    assertStrictEquals((reply as { readonly at: number }).at, 2500);
    w.terminate();
  });
});

test("steps requestAnimationFrame at 16ms intervals and cancels via cancelAnimationFrame", async (t) => {
  await synctest.test(t, async () => {
    const frames: number[] = [];
    const tick = (ts: number): void => {
      frames.push(ts);
      requestAnimationFrame(tick);
    };
    const firstId = requestAnimationFrame(tick);
    const cancelledId = requestAnimationFrame(() => frames.push(-1));
    cancelAnimationFrame(cancelledId);
    void firstId;

    await synctest.sleep(48);

    assertDeepEquals(frames, [16, 32, 48]);
  });
});

test("leaves pre-existing MessageChannel unwrapped", async (t) => {
  const preExisting = new MessageChannel();
  let received: unknown = null;
  preExisting.port1.onmessage = (e: MessageEvent<unknown>) => {
    received = e.data;
  };

  await synctest.test(t, async () => {
    preExisting.port2.postMessage({ raw: 42 });
    await synctest.wait();
  });

  if (received === null || typeof received !== "object") {
    throw new Error("expected raw payload");
  }
  const got = received as { readonly raw?: number; readonly __udoneSynctest?: string };
  assertStrictEquals(got.raw, 42);
  assertStrictEquals(got.__udoneSynctest, undefined);
  preExisting.port1.close();
  preExisting.port2.close();
});

test("supports removeEventListener and clearing onmessage on wrapped Worker", async (t) => {
  await synctest.test(t, async () => {
    const w = new Worker(new URL("./testdata/echo_worker.ts", import.meta.url), { type: "module" });
    const received: number[] = [];
    const listener = (e: MessageEvent<EchoReply>): void => {
      received.push(e.data.id);
    };
    w.addEventListener("message", listener);
    w.onmessage = listener;
    assertStrictEquals(w.onmessage, listener);

    w.removeEventListener("message", listener);
    w.onmessage = null;
    assertStrictEquals(w.onmessage, null);
    w.postMessage({ id: 1, delay: 100 });
    await synctest.sleep(100);

    assertDeepEquals(received, []);
    w.terminate();
  });
});

test("coordinates SharedWorker on virtual clock", async (t) => {
  await synctest.test(t, async () => {
    const sw = new SharedWorker(new URL("./testdata/shared_worker.ts", import.meta.url), { type: "module" });
    interface SharedReply {
      readonly shared: boolean;
      readonly got: string;
      readonly at: number;
    }
    let reply: SharedReply | null = null;
    sw.port.onmessage = (e: MessageEvent<SharedReply>) => {
      reply = e.data;
    };
    sw.port.postMessage("hello");

    await synctest.sleep(1499);
    assertStrictEquals(reply, null);
    await synctest.sleep(1);

    if (reply === null) throw new Error("expected SharedWorker reply at 1500ms");
    const got: SharedReply = reply;
    assertStrictEquals(got.shared, true);
    assertStrictEquals(got.got, "hello");
    assertStrictEquals(got.at, 1500);
    sw.port.close();
  });
});

test("throws SynctestError when synctest.wait is called outside synctest.test", async () => {
  await assertRejects(synctest.wait(), synctest.SynctestError, "inside synctest.test");
});

test("throws SynctestError when synctest.sleep is called outside synctest.test", async () => {
  await assertRejects(synctest.sleep(10), synctest.SynctestError, "inside synctest.test");
});

test("throws SynctestError on nested synctest.test calls", async (t) => {
  await synctest.test(t, async (st) => {
    await assertRejects(
      synctest.test(st, async () => {}),
      synctest.SynctestError,
      "nested synctest.test",
    );
  });
});

test("throws SynctestError on invalid synctest.sleep durations", async (t) => {
  const cases = [-1, Number.NaN, Number.POSITIVE_INFINITY] as const;

  await synctest.test(t, async () => {
    for (const ms of cases) {
      await assertRejects(synctest.sleep(ms), synctest.SynctestError, "sleep duration");
    }
  });
});

test("restores page globals after synctest.test exits even on error", async (t) => {
  const origDate = globalThis.Date;
  const origSetTimeout = globalThis.setTimeout;
  const origWorker = globalThis.Worker;
  const origAbortTimeout = AbortSignal.timeout;
  const origAudioContext = globalThis.AudioContext;
  const origOfflineAudioContext = globalThis.OfflineAudioContext;

  await assertRejects(
    synctest.test(t, async () => {
      throw new Error("boom");
    }),
    Error,
    "boom",
  );

  assertStrictEquals(globalThis.Date, origDate);
  assertStrictEquals(globalThis.setTimeout, origSetTimeout);
  assertStrictEquals(globalThis.Worker, origWorker);
  assertStrictEquals(AbortSignal.timeout, origAbortTimeout);
  assertStrictEquals(globalThis.AudioContext, origAudioContext);
  assertStrictEquals(globalThis.OfflineAudioContext, origOfflineAudioContext);
});

test("advances OfflineAudioContext deterministically with setTimeout during synctest.sleep", async (t) => {
  const renderOnce = async (): Promise<readonly number[]> => {
    let samples: readonly number[] = [];
    await synctest.test(t, async () => {
      const ctx = new OfflineAudioContext(1, 4800, 4800);
      const src = ctx.createConstantSource();
      src.offset.setValueAtTime(0.25, 0);
      src.connect(ctx.destination);
      src.start(0);
      setTimeout(() => src.offset.setValueAtTime(0.5, ctx.currentTime), 250);
      setTimeout(() => src.offset.setValueAtTime(0.75, ctx.currentTime), 500);
      const rendering = ctx.startRendering();

      await synctest.sleep(1000);
      const buf = await rendering;

      const ch = buf.getChannelData(0);
      samples = [ch[0], ch[1600], ch[3200], ch[4799]];
    });
    return samples;
  };

  const first = await renderOnce();
  const second = await renderOnce();

  assertDeepEquals(first, second);
  assertStrictEquals(first[0], 0.25);
  assertStrictEquals(first[1], 0.5);
  assertStrictEquals(first[2], 0.75);
  assertStrictEquals(first[3], 0.75);
});

test("steps OfflineAudioContext across sequential synctest.sleep calls", async (t) => {
  await synctest.test(t, async () => {
    const ctx = new OfflineAudioContext(1, 4800, 4800);
    const src = ctx.createConstantSource();
    src.offset.setValueAtTime(0.2, 0);
    src.connect(ctx.destination);
    src.start(0);
    const rendering = ctx.startRendering();

    await synctest.sleep(250);
    src.offset.setValueAtTime(0.8, ctx.currentTime);
    await synctest.sleep(750);
    const buf = await rendering;

    const ch = buf.getChannelData(0);
    assertStrictEquals(ch[0], Math.fround(0.2));
    assertStrictEquals(ch[4799], Math.fround(0.8));
  });
});

test("reflects Worker timer param updates in OfflineAudioContext", async (t) => {
  await synctest.test(t, async () => {
    const ctx = new OfflineAudioContext(1, 4800, 4800);
    const src = ctx.createConstantSource();
    src.offset.setValueAtTime(0.1, 0);
    src.connect(ctx.destination);
    src.start(0);
    const w = new Worker(new URL("./testdata/echo_worker.ts", import.meta.url), { type: "module" });
    w.onmessage = () => {
      src.offset.setValueAtTime(0.9, ctx.currentTime);
    };
    w.postMessage({ id: 1, delay: 250 });
    const rendering = ctx.startRendering();

    await synctest.sleep(1000);
    const buf = await rendering;

    const ch = buf.getChannelData(0);
    assertStrictEquals(ch[0], Math.fround(0.1));
    assertStrictEquals(ch[4799], Math.fround(0.9));
    w.terminate();
  });
});

test("advances plain AudioContext currentTime and AnalyserNode in virtual time", async (t) => {
  await synctest.test(t, async () => {
    const ctx = new AudioContext({ sampleRate: 4800 });
    const src = ctx.createConstantSource();
    src.offset.setValueAtTime(0.4, 0);
    const analyser = ctx.createAnalyser();
    analyser.fftSize = 128;
    src.connect(analyser);
    analyser.connect(ctx.destination);
    src.start(0);

    await synctest.sleep(500);

    assertStrictEquals(ctx instanceof AudioContext, true);
    assertStrictEquals(ctx.state, "running");
    assertStrictEquals(ctx.currentTime >= 0.5, true);
    const data = new Float32Array(analyser.fftSize);
    analyser.getFloatTimeDomainData(data);
    assertStrictEquals(Math.round(data[0] * 100) / 100, 0.4);
    await ctx.close();
  });
});

test("pauses and stops AudioContext currentTime on suspend, resume, and close", async (t) => {
  await synctest.test(t, async () => {
    const ctx = new AudioContext({ sampleRate: 4800 });

    await synctest.sleep(200);
    const t1 = ctx.currentTime;
    assertStrictEquals(t1 >= 0.2, true);

    await ctx.suspend();
    assertStrictEquals(ctx.state, "suspended");
    await synctest.sleep(500);
    assertStrictEquals(ctx.currentTime, t1);

    await ctx.resume();
    assertStrictEquals(ctx.state, "running");
    await synctest.sleep(200);
    assertStrictEquals(ctx.currentTime > t1, true);

    await ctx.close();
    assertStrictEquals(ctx.state, "closed");
    const t2 = ctx.currentTime;
    await synctest.sleep(300);
    assertStrictEquals(ctx.currentTime, t2);
  });
});

test("runs real AudioWorkletNode on virtual AudioContext during synctest.sleep", async (t) => {
  await synctest.test(t, async () => {
    const ctx = new AudioContext({ sampleRate: 4800 });
    await ctx.audioWorklet.addModule(new URL("./testdata/meter_worklet.js", import.meta.url).href);
    const src = ctx.createConstantSource();
    src.offset.setValueAtTime(0.3, 0);
    const worklet = new AudioWorkletNode(ctx, "meter-processor");
    const seen: number[] = [];
    worklet.port.onmessage = (e: MessageEvent<{ readonly value: number }>) => {
      seen.push(Math.round(e.data.value * 100) / 100);
    };
    src.connect(worklet);
    worklet.connect(ctx.destination);
    src.start(0);

    await synctest.sleep(100);
    src.offset.setValueAtTime(0.6, ctx.currentTime);
    await synctest.sleep(100);

    assertDeepEquals(seen, [0.3, 0.6]);
    await ctx.close();
  });
});
