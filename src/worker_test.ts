import { test } from "udone:test";
import { run } from "./bubble.ts";
import { exposeWorker, WorkerRpcError } from "./worker.ts";
import { assertRejects, assertStrictEquals } from "./assert_test.ts";

test("tracks worker RPC in flight and advances to follow-up timer", async () => {
  const channel = new MessageChannel();
  const stopExpose = exposeWorker(channel.port2, {
    async ping(payload: unknown): Promise<string> {
      await Promise.resolve();
      return `pong:${String(payload)}`;
    },
  });
  channel.port1.start();
  channel.port2.start();

  try {
    await run(async (t) => {
      const worker = t.worker(channel.port1);
      try {
        let reply = "";
        let timerRan = false;

        void worker.call<string>("ping", "hello").then((res) => {
          reply = res;
          setTimeout(() => {
            timerRan = true;
          }, 500);
        });

        await t.wait();

        assertStrictEquals(reply, "pong:hello");
        assertStrictEquals(timerRan, true);
        assertStrictEquals(t.now(), 500);
      } finally {
        worker.close();
      }
    });
  } finally {
    stopExpose();
    channel.port1.close();
    channel.port2.close();
  }
});

test("propagates worker errors as WorkerRpcError", async () => {
  const channel = new MessageChannel();
  const stopExpose = exposeWorker(channel.port2, {
    boom(): never {
      throw new RangeError("bad sample index");
    },
  });
  channel.port1.start();
  channel.port2.start();

  try {
    await run(async (t) => {
      const worker = t.worker(channel.port1);
      try {
        const err = await assertRejects(
          worker.call("boom"),
          WorkerRpcError,
          "bad sample index",
        );
        assertStrictEquals(err.remoteName, "RangeError");
      } finally {
        worker.close();
      }
    });
  } finally {
    stopExpose();
    channel.port1.close();
    channel.port2.close();
  }
});

test("trackChannel delivers messages across ports", async () => {
  const raw = new MessageChannel();

  await run(async (t) => {
    const ch = t.channel(raw);
    const received: unknown[] = [];

    ch.port2.onMessage((data) => {
      received.push(data);
    });

    ch.port1.postMessage({ seq: 1 });
    await t.settle();

    assertStrictEquals(received.length, 1);
    ch.close();
  });
});
