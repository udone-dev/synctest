import { test } from "udone:test";
import { assertRejects, assertStrictEquals } from "./assert_test.ts";
import * as synctest from "./bubble.ts";

test("synctest.test virtual page timers and step", async (t) => {
  await synctest.test(t, async (st) => {
    const base = Date.UTC(2000, 0, 1);
    assertStrictEquals(Date.now(), base);

    let fired = false;
    setTimeout(() => {
      fired = true;
    }, 5000);

    let ticks = 0;
    const iv = setInterval(() => {
      ticks++;
      if (ticks === 3) clearInterval(iv);
    }, 1000);

    await synctest.sleep(4999);
    assertStrictEquals(fired, false, "timer should not fire at 4999ms");
    assertStrictEquals(ticks, 3);

    await synctest.sleep(1);
    assertStrictEquals(fired, true, "timer should fire at 5000ms");
    assertStrictEquals(Date.now(), base + 5000);
    assertStrictEquals(performance.now(), 5000);

    const ok = await st.step("step shares virtual clock", async () => {
      let stepDone = false;
      setTimeout(() => {
        stepDone = true;
      }, 1000);
      await synctest.sleep(1000);
      assertStrictEquals(stepDone, true, "step timer should fire");
    });
    assertStrictEquals(ok, true, "step should pass");
  });
});

test("synctest.test shares virtual clock with module worker", async (t) => {
  await synctest.test(t, async () => {
    const w = new Worker(new URL("./testdata/echo_worker.ts", import.meta.url), { type: "module" });
    interface EchoReply {
      readonly id: number;
      readonly at: number;
      readonly perf: number;
    }
    let reply: EchoReply | null = null;
    w.onmessage = (e: MessageEvent<EchoReply>) => {
      reply = e.data;
    };
    w.postMessage({ id: 1, delay: 3000 });

    await synctest.wait();
    assertStrictEquals(reply, null);

    await synctest.sleep(2999);
    assertStrictEquals(reply, null);

    await synctest.sleep(1);
    if (reply === null) throw new Error("worker should reply at 3000ms");
    const got: EchoReply = reply;
    assertStrictEquals(got.id, 1);
    assertStrictEquals(got.perf, 3000);
    w.terminate();
  });
});

test("synctest.test coordinates worker-to-worker MessageChannel ping-pong", async (t) => {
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

test("synctest.test shares virtual clock with classic worker", async (t) => {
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
    if (reply === null) throw new Error("classic worker should reply");
    const got: ClassicReply = reply;
    assertStrictEquals(got.classic, true);
    assertStrictEquals(got.got, "hi");
    w.terminate();
  });
});

test("synctest.test terminate cancels pending worker timers", async (t) => {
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

test("synctest.wait and sleep throw outside synctest.test", async () => {
  await assertRejects(synctest.wait(), synctest.SynctestError);
  await assertRejects(synctest.sleep(10), synctest.SynctestError);
});
