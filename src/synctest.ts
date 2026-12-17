import { SynctestError } from "./errors.ts";

/** Minimal test context shape accepted by synctest.test (e.g., udone:test's TestContext). */
export interface TestContextLike {
  readonly name: string;
}

interface BroadcastMessage {
  readonly type: string;
  readonly msgId?: string;
  readonly id?: string;
  readonly workerId?: string;
  readonly timerId?: number;
  readonly fireAt?: number;
  readonly now?: number;
  readonly fireId?: string;
  readonly error?: { readonly message?: string; readonly stack?: string };
}

interface Envelope {
  readonly __udoneSynctest: string;
  readonly msgId: string;
  readonly now: number;
  readonly payload: unknown;
}

interface VirtualTimerEntry {
  readonly key: string;
  readonly workerId: string;
  readonly timerId: number;
  readonly fireAt: number;
  readonly seq: number;
  readonly interval: number | null;
  cancelled: boolean;
  readonly fn: (...args: unknown[]) => void;
  readonly args: unknown[];
}

interface TrackedWorkerEntry {
  readonly worker: Worker;
  readonly initId: string;
  readonly pendingFires: Set<string>;
}

const realDate = globalThis.Date;
const realMessageChannel = globalThis.MessageChannel;
const realWorker = globalThis.Worker;
const realPortPostMessage = typeof MessagePort !== "undefined" ? MessagePort.prototype.postMessage : null;
const realPortOnMessageDesc = typeof MessagePort !== "undefined"
  ? Object.getOwnPropertyDescriptor(MessagePort.prototype, "onmessage") ?? null
  : null;
const realPortAddEventListener = typeof MessagePort !== "undefined" ? MessagePort.prototype.addEventListener : null;
const realPortRemoveEventListener = typeof MessagePort !== "undefined" ? MessagePort.prototype.removeEventListener : null;
const realWorkerPostMessage = typeof realWorker === "function" ? realWorker.prototype.postMessage : null;
const realWorkerOnMessageDesc = typeof realWorker === "function"
  ? Object.getOwnPropertyDescriptor(realWorker.prototype, "onmessage") ?? null
  : null;
const realWorkerAddEventListener = typeof realWorker === "function" ? realWorker.prototype.addEventListener : null;
const realWorkerRemoveEventListener = typeof realWorker === "function" ? realWorker.prototype.removeEventListener : null;
const realWorkerTerminate = typeof realWorker === "function" ? realWorker.prototype.terminate : null;
const { setTimeout: realSetTimeout } = globalThis;

const PRELUDE_PATH = new URL("./worker_prelude.js", import.meta.url).pathname;

let bubbleSeq = 0;
let activeBubble: CoordinatorBubble | null = null;

function yieldMacrotask(): Promise<void> {
  return new Promise((resolve) => {
    if (typeof realMessageChannel === "function" && realPortPostMessage) {
      const ch = new realMessageChannel();
      const done = (): void => {
        ch.port1.close();
        ch.port2.close();
        resolve();
      };
      if (realPortOnMessageDesc?.set) {
        realPortOnMessageDesc.set.call(ch.port1, done);
      } else if (realPortAddEventListener) {
        realPortAddEventListener.call(ch.port1, "message", done, { once: true });
      }
      realPortPostMessage.call(ch.port2, null);
      return;
    }
    realSetTimeout(resolve, 0);
  });
}

function isEnvelope(data: unknown, bubbleId: string): data is Envelope {
  if (!data || typeof data !== "object") return false;
  return (data as { __udoneSynctest?: unknown }).__udoneSynctest === bubbleId;
}

class CoordinatorBubble {
  private readonly onError: (err: unknown) => void;
  private readonly bubbleId: string;
  private readonly bc: BroadcastChannel;
  private now = 0;
  private readonly epoch = realDate.UTC(2000, 0, 1);
  private readonly pending = new Set<string>();
  private readonly alreadyDelivered = new Set<string>();
  private generation = 0;
  private readonly idleWaiters: (() => void)[] = [];
  private readonly timers = new Map<string, VirtualTimerEntry>();
  private activeTimer: VirtualTimerEntry | null = null;
  private nextTimerId = 1;
  private nextTimerSeq = 1;
  private msgSeq = 0;
  private workerSeq = 0;
  private readonly workers = new Map<string, TrackedWorkerEntry>();
  private disposed = false;
  private restoreFns: (() => void)[] = [];

  constructor(onError: (err: unknown) => void) {
    this.onError = onError;
    this.bubbleId = `b${++bubbleSeq}_${Math.random().toString(36).slice(2, 10)}`;
    this.bc = new BroadcastChannel(`udone-synctest-${this.bubbleId}`);
    this.bc.onmessage = (ev: MessageEvent) => this.onBroadcast(ev.data as BroadcastMessage);
  }

  private onSent(id: string | undefined): void {
    if (!id) return;
    this.generation++;
    if (this.alreadyDelivered.delete(id)) return;
    this.pending.add(id);
  }

  private onDelivered(id: string | undefined): void {
    if (!id) return;
    this.generation++;
    if (!this.pending.delete(id)) {
      this.alreadyDelivered.add(id);
    }
    if (this.pending.size === 0) {
      const waiters = this.idleWaiters.splice(0);
      for (const resolve of waiters) resolve();
    }
  }

  private onBroadcast(msg: BroadcastMessage | null | undefined): void {
    if (this.disposed || !msg || typeof msg !== "object") return;
    switch (msg.type) {
      case "sent":
        this.onSent(msg.msgId);
        break;
      case "delivered":
        for (const w of this.workers.values()) {
          if (msg.id) w.pendingFires.delete(msg.id);
        }
        this.onDelivered(msg.id);
        break;
      case "schedule": {
        if (!msg.workerId || msg.timerId === undefined || msg.fireAt === undefined) break;
        const key = `${msg.workerId}:${msg.timerId}`;
        this.timers.set(key, {
          key,
          workerId: msg.workerId,
          timerId: msg.timerId,
          fireAt: msg.fireAt,
          seq: this.nextTimerSeq++,
          interval: null,
          cancelled: false,
          fn: () => {},
          args: [],
        });
        break;
      }
      case "cancel":
        if (msg.workerId && msg.timerId !== undefined) {
          this.timers.delete(`${msg.workerId}:${msg.timerId}`);
        }
        break;
      case "closed":
        if (msg.workerId) this.cleanupWorker(msg.workerId);
        break;
      case "error": {
        const info = msg.error;
        if (info && typeof info.message === "string") {
          const err = new Error(info.message);
          if (info.stack) err.stack = info.stack;
          this.onError(err);
        } else {
          this.onError(info);
        }
        break;
      }
    }
  }

  private cleanupWorker(workerId: string): void {
    const prefix = `${workerId}:`;
    for (const key of [...this.timers.keys()]) {
      if (key.startsWith(prefix)) this.timers.delete(key);
    }
    const w = this.workers.get(workerId);
    if (!w) return;
    this.workers.delete(workerId);
    if (w.initId) this.onDelivered(w.initId);
    for (const fireId of w.pendingFires) {
      this.onDelivered(fireId);
    }
    w.pendingFires.clear();
  }

  install(): void {
    const bubble = this;
    const prevSetTimeout = globalThis.setTimeout;
    const prevClearTimeout = globalThis.clearTimeout;
    const prevSetInterval = globalThis.setInterval;
    const prevClearInterval = globalThis.clearInterval;
    const prevDate = globalThis.Date;
    const prevPerfNow = performance.now;
    const prevWorker = globalThis.Worker;
    const prevPortPost = realPortPostMessage ? MessagePort.prototype.postMessage : null;
    const prevPortOnMsg = realPortOnMessageDesc
      ? Object.getOwnPropertyDescriptor(MessagePort.prototype, "onmessage") ?? null
      : null;
    const prevPortAdd = realPortAddEventListener ? MessagePort.prototype.addEventListener : null;
    const prevPortRemove = realPortRemoveEventListener ? MessagePort.prototype.removeEventListener : null;

    this.restoreFns = [
      () => { globalThis.setTimeout = prevSetTimeout; },
      () => { globalThis.clearTimeout = prevClearTimeout; },
      () => { globalThis.setInterval = prevSetInterval; },
      () => { globalThis.clearInterval = prevClearInterval; },
      () => { globalThis.Date = prevDate; },
      () => { performance.now = prevPerfNow; },
      () => { if (prevWorker !== undefined) globalThis.Worker = prevWorker; },
      () => { if (prevPortPost) MessagePort.prototype.postMessage = prevPortPost; },
      () => { if (prevPortOnMsg) Object.defineProperty(MessagePort.prototype, "onmessage", prevPortOnMsg); },
      () => { if (prevPortAdd) MessagePort.prototype.addEventListener = prevPortAdd; },
      () => { if (prevPortRemove) MessagePort.prototype.removeEventListener = prevPortRemove; },
    ];

    globalThis.Date = new Proxy(realDate, {
      construct(target, args, newTarget) {
        if (args.length === 0) return Reflect.construct(target, [bubble.epoch + bubble.now], newTarget);
        return Reflect.construct(target, args, newTarget);
      },
      apply() {
        return new realDate(bubble.epoch + bubble.now).toString();
      },
      get(target, prop, receiver) {
        if (prop === "now") return () => bubble.epoch + bubble.now;
        const v = Reflect.get(target, prop, receiver);
        return typeof v === "function" ? v.bind(target) : v;
      },
    });
    performance.now = (): number => bubble.now;

    const schedulePageTimer = (
      fn: (...args: unknown[]) => void,
      ms: number | undefined,
      args: unknown[],
      interval: number | null,
    ): number => {
      const rawDelay = Number(ms) || 0;
      const delay = rawDelay < 0 ? 0 : rawDelay;
      const timerId = bubble.nextTimerId++;
      const key = `page:${timerId}`;
      bubble.timers.set(key, {
        key,
        workerId: "page",
        timerId,
        fireAt: bubble.now + delay,
        seq: bubble.nextTimerSeq++,
        interval,
        cancelled: false,
        fn,
        args,
      });
      return timerId;
    };

    const cancelPageTimer = (id: number | undefined): void => {
      if (id === undefined) return;
      const key = `page:${id}`;
      const entry = bubble.timers.get(key);
      if (entry) entry.cancelled = true;
      bubble.timers.delete(key);
      if (bubble.activeTimer && bubble.activeTimer.key === key) {
        bubble.activeTimer.cancelled = true;
      }
    };

    globalThis.setTimeout = ((fn: TimerHandler, ms?: number, ...args: unknown[]): number => {
      const callback = typeof fn === "function" ? (fn as (...a: unknown[]) => void) : () => {};
      return schedulePageTimer(callback, ms, args, null);
    }) as typeof setTimeout;
    globalThis.clearTimeout = cancelPageTimer as typeof clearTimeout;
    globalThis.setInterval = ((fn: TimerHandler, ms?: number, ...args: unknown[]): number => {
      const raw = Number(ms) || 0;
      const interval = raw <= 0 ? 1 : raw;
      const callback = typeof fn === "function" ? (fn as (...a: unknown[]) => void) : () => {};
      return schedulePageTimer(callback, interval, args, interval);
    }) as typeof setInterval;
    globalThis.clearInterval = cancelPageTimer as typeof clearInterval;

    const unwrappedEvents = new WeakMap<MessageEvent, MessageEvent>();
    const deliveredScheduled = new Set<string>();

    const unwrapEvent = (event: MessageEvent): { event: MessageEvent; msgId: string | null } => {
      if (!isEnvelope(event.data, bubble.bubbleId)) {
        return { event, msgId: null };
      }
      const env = event.data;
      if (env.now > bubble.now) {
        bubble.now = env.now;
      }
      let clean = unwrappedEvents.get(event);
      if (!clean) {
        clean = new MessageEvent(event.type || "message", {
          data: env.payload,
          ports: event.ports ? [...event.ports] : [],
          origin: event.origin || "",
          lastEventId: event.lastEventId || "",
          source: event.source || null,
        });
        unwrappedEvents.set(event, clean);
      }
      return { event: clean, msgId: env.msgId || null };
    };

    const scheduleDelivered = (msgId: string | null): void => {
      if (!msgId || deliveredScheduled.has(msgId)) return;
      deliveredScheduled.add(msgId);
      yieldMacrotask().then(() => {
        deliveredScheduled.delete(msgId);
        if (!bubble.disposed) bubble.onDelivered(msgId);
      });
    };

    const makeListenerWrapper = (listener: EventListenerOrEventListenerObject): EventListener => {
      return function wrappedMessageListener(this: EventTarget, ev: Event): void {
        const msgEvent = ev as MessageEvent;
        const { event: clean, msgId } = unwrapEvent(msgEvent);
        try {
          if (typeof listener === "function") {
            listener.call(this, clean);
          } else {
            listener.handleEvent(clean);
          }
        } catch (err) {
          bubble.onError(err);
          throw err;
        } finally {
          if (msgId) scheduleDelivered(msgId);
        }
      };
    };

    const listenerMap = new WeakMap<EventTarget, WeakMap<EventListenerOrEventListenerObject, EventListener>>();
    const getWrappedListener = (
      target: EventTarget,
      listener: EventListenerOrEventListenerObject,
    ): EventListenerOrEventListenerObject => {
      let map = listenerMap.get(target);
      if (!map) {
        map = new WeakMap();
        listenerMap.set(target, map);
      }
      let wrapped = map.get(listener);
      if (!wrapped) {
        wrapped = makeListenerWrapper(listener);
        map.set(listener, wrapped);
      }
      return wrapped;
    };

    const onMessageOrig = new WeakMap<EventTarget, ((this: EventTarget, ev: MessageEvent) => unknown) | null>();

    if (realPortPostMessage) {
      MessagePort.prototype.postMessage = function postMessage(
        this: MessagePort,
        data: unknown,
        transferOrOptions?: StructuredSerializeOptions | Transferable[],
      ): void {
        const msgId = `page:${++bubble.msgSeq}`;
        bubble.onSent(msgId);
        const env: Envelope = { __udoneSynctest: bubble.bubbleId, msgId, now: bubble.now, payload: data };
        if (arguments.length >= 2) {
          realPortPostMessage.call(this, env, transferOrOptions as StructuredSerializeOptions);
          return;
        }
        realPortPostMessage.call(this, env);
      } as typeof MessagePort.prototype.postMessage;

      if (realPortOnMessageDesc?.set && realPortOnMessageDesc.get) {
        const portSet = realPortOnMessageDesc.set;
        Object.defineProperty(MessagePort.prototype, "onmessage", {
          configurable: true,
          enumerable: realPortOnMessageDesc.enumerable,
          get(this: MessagePort) {
            return onMessageOrig.get(this) ?? null;
          },
          set(this: MessagePort, fn: ((this: MessagePort, ev: MessageEvent) => unknown) | null) {
            if (typeof fn !== "function") {
              onMessageOrig.set(this, null);
              portSet.call(this, null);
              return;
            }
            onMessageOrig.set(this, fn as (this: EventTarget, ev: MessageEvent) => unknown);
            portSet.call(this, makeListenerWrapper(fn as EventListener));
          },
        });
      }

      if (realPortAddEventListener) {
        const portAdd = realPortAddEventListener;
        MessagePort.prototype.addEventListener = function addEventListener(
          this: MessagePort,
          type: string,
          listener: EventListenerOrEventListenerObject | null,
          opts?: boolean | AddEventListenerOptions,
        ): void {
          if (listener === null) return;
          if (type === "message") {
            portAdd.call(this, type, getWrappedListener(this, listener), opts);
            return;
          }
          portAdd.call(this, type, listener, opts);
        } as typeof MessagePort.prototype.addEventListener;
      }

      if (realPortRemoveEventListener) {
        const portRemove = realPortRemoveEventListener;
        MessagePort.prototype.removeEventListener = function removeEventListener(
          this: MessagePort,
          type: string,
          listener: EventListenerOrEventListenerObject | null,
          opts?: boolean | EventListenerOptions,
        ): void {
          if (listener === null) return;
          if (type === "message") {
            const wrapped = listenerMap.get(this)?.get(listener) ?? listener;
            portRemove.call(this, type, wrapped, opts);
            return;
          }
          portRemove.call(this, type, listener, opts);
        } as typeof MessagePort.prototype.removeEventListener;
      }
    }

    if (typeof realWorker === "function") {
      const WrappedWorker = function WrappedWorker(scriptURL: string | URL, options?: WorkerOptions): Worker {
        const workerId = `w${++bubble.workerSeq}`;
        const initId = `${workerId}:init`;
        const resolved = new URL(scriptURL, location.href);
        let tracked = false;
        if (resolved.origin === location.origin) {
          tracked = true;
          resolved.searchParams.set("__udone_prelude", PRELUDE_PATH);
          resolved.searchParams.set("__udone_synctest", bubble.bubbleId);
          resolved.searchParams.set("__udone_synctest_init", initId);
          resolved.searchParams.set("__udone_synctest_worker", workerId);
          resolved.searchParams.set("__udone_synctest_now", String(bubble.now));
          if (!options || options.type !== "module") {
            resolved.searchParams.set("__udone_prelude_classic", "1");
          }
          bubble.onSent(initId);
        }
        const w = options !== undefined
          ? new realWorker(resolved.toString(), options)
          : new realWorker(resolved.toString());
        bubble.workers.set(workerId, { worker: w, initId: tracked ? initId : "", pendingFires: new Set() });

        if (realWorkerAddEventListener) {
          realWorkerAddEventListener.call(w, "error", (ev: Event) => {
            const errEv = ev as ErrorEvent;
            if (tracked) bubble.onDelivered(initId);
            bubble.onError(errEv.error ?? new Error(errEv.message || "Worker error"));
          });
        }
        if (realWorkerPostMessage) {
          const workerPost = realWorkerPostMessage;
          w.postMessage = function postMessage(
            data: unknown,
            transferOrOptions?: StructuredSerializeOptions | Transferable[],
          ): void {
            const msgId = `page:${++bubble.msgSeq}`;
            bubble.onSent(msgId);
            const env: Envelope = { __udoneSynctest: bubble.bubbleId, msgId, now: bubble.now, payload: data };
            if (arguments.length >= 2) {
              workerPost.call(w, env, transferOrOptions as StructuredSerializeOptions);
              return;
            }
            workerPost.call(w, env);
          } as typeof w.postMessage;
        }
        if (realWorkerOnMessageDesc?.set && realWorkerOnMessageDesc.get) {
          const workerSet = realWorkerOnMessageDesc.set;
          Object.defineProperty(w, "onmessage", {
            configurable: true,
            get() {
              return onMessageOrig.get(w) ?? null;
            },
            set(fn: ((this: Worker, ev: MessageEvent) => unknown) | null) {
              if (typeof fn !== "function") {
                onMessageOrig.set(w, null);
                workerSet.call(w, null);
                return;
              }
              onMessageOrig.set(w, fn as (this: EventTarget, ev: MessageEvent) => unknown);
              workerSet.call(w, makeListenerWrapper(fn as EventListener));
            },
          });
        }
        if (realWorkerAddEventListener) {
          const workerAdd = realWorkerAddEventListener;
          w.addEventListener = function addEventListener(
            type: string,
            listener: EventListenerOrEventListenerObject | null,
            opts?: boolean | AddEventListenerOptions,
          ): void {
            if (listener === null) return;
            if (type === "message") {
              workerAdd.call(w, type, getWrappedListener(w, listener), opts);
              return;
            }
            workerAdd.call(w, type, listener, opts);
          } as typeof w.addEventListener;
        }
        if (realWorkerRemoveEventListener) {
          const workerRemove = realWorkerRemoveEventListener;
          w.removeEventListener = function removeEventListener(
            type: string,
            listener: EventListenerOrEventListenerObject | null,
            opts?: boolean | EventListenerOptions,
          ): void {
            if (listener === null) return;
            if (type === "message") {
              const wrapped = listenerMap.get(w)?.get(listener) ?? listener;
              workerRemove.call(w, type, wrapped, opts);
              return;
            }
            workerRemove.call(w, type, listener, opts);
          } as typeof w.removeEventListener;
        }
        if (realWorkerTerminate) {
          const workerTerminate = realWorkerTerminate;
          w.terminate = function terminate(): void {
            bubble.cleanupWorker(workerId);
            workerTerminate.call(w);
          };
        }
        return w;
      } as unknown as typeof Worker;
      WrappedWorker.prototype = realWorker.prototype;
      globalThis.Worker = WrappedWorker;
    }
  }

  async wait(): Promise<void> {
    while (!this.disposed) {
      while (this.pending.size > 0 && !this.disposed) {
        await new Promise<void>((resolve) => this.idleWaiters.push(resolve));
      }
      if (this.disposed) return;
      const gen = this.generation;
      await yieldMacrotask();
      if (this.pending.size === 0 && this.generation === gen) return;
    }
  }

  async sleep(ms: number): Promise<void> {
    if (typeof ms !== "number" || !Number.isFinite(ms) || ms < 0) {
      throw new SynctestError(`sleep duration must be finite and >= 0, got ${String(ms)}`);
    }
    const target = this.now + ms;
    await this.wait();
    while (!this.disposed) {
      let next: VirtualTimerEntry | null = null;
      for (const timer of this.timers.values()) {
        if (timer.fireAt > target) continue;
        if (!next || timer.fireAt < next.fireAt || (timer.fireAt === next.fireAt && timer.seq < next.seq)) {
          next = timer;
        }
      }
      if (!next) break;
      this.timers.delete(next.key);
      if (next.fireAt > this.now) this.now = next.fireAt;
      if (next.workerId === "page") {
        this.activeTimer = next;
        try {
          next.fn(...next.args);
        } catch (err) {
          this.onError(err);
        } finally {
          this.activeTimer = null;
        }
        if (next.interval !== null && !next.cancelled) {
          this.timers.set(next.key, {
            ...next,
            fireAt: this.now + next.interval,
            seq: this.nextTimerSeq++,
          });
        }
      } else {
        const fireId = `${next.workerId}:fire:${next.timerId}:${next.seq}`;
        const w = this.workers.get(next.workerId);
        if (w) w.pendingFires.add(fireId);
        this.onSent(fireId);
        this.bc.postMessage({
          type: "fire",
          workerId: next.workerId,
          timerId: next.timerId,
          now: this.now,
          fireId,
        });
      }
      await this.wait();
    }
    if (this.disposed) return;
    if (target > this.now) this.now = target;
    this.bc.postMessage({ type: "sync", now: this.now });
    await this.wait();
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const restore of this.restoreFns) restore();
    this.restoreFns = [];
    for (const w of this.workers.values()) {
      if (realWorkerTerminate) realWorkerTerminate.call(w.worker);
    }
    this.workers.clear();
    this.timers.clear();
    this.pending.clear();
    this.alreadyDelivered.clear();
    const waiters = this.idleWaiters.splice(0);
    for (const resolve of waiters) resolve();
    try {
      this.bc.postMessage({ type: "dispose" });
    } catch {
      // BroadcastChannel already closed.
    }
    this.bc.close();
  }
}

/**
 * Runs `fn` inside a virtual-time bubble shared across the page and same-origin Workers,
 * matching Go's `synctest.Test(t, fn)`.
 */
export async function test<T extends TestContextLike>(t: T, fn: (t: T) => void | Promise<void>): Promise<void> {
  if (activeBubble !== null) {
    throw new SynctestError("nested synctest.test() calls are not supported");
  }
  const errors: unknown[] = [];
  const bubble = new CoordinatorBubble((err) => errors.push(err));
  activeBubble = bubble;
  bubble.install();
  let threw = false;
  let caught: unknown;
  try {
    await fn(t);
  } catch (err) {
    threw = true;
    caught = err;
  } finally {
    if (activeBubble === bubble) activeBubble = null;
    bubble.dispose();
  }
  if (threw) throw caught;
  if (errors.length > 0) throw errors[0];
}

/**
 * Waits until microtasks and in-flight worker messages settle without advancing virtual time,
 * matching Go's `synctest.Wait()`.
 */
export async function wait(): Promise<void> {
  if (activeBubble === null) {
    throw new SynctestError("synctest.wait() must be called inside synctest.test()");
  }
  return activeBubble.wait();
}

/**
 * Advances virtual time by `ms` milliseconds across the page and its workers,
 * firing due timers in global chronological order.
 */
export async function sleep(ms: number): Promise<void> {
  if (activeBubble === null) {
    throw new SynctestError("synctest.sleep() must be called inside synctest.test()");
  }
  return activeBubble.sleep(ms);
}
