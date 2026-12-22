/** Base error for synctest failures. */
export class SynctestError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SynctestError";
  }
}

/** Minimal test context shape accepted by synctest.test (e.g., udone:test's TestContext). */
export interface TestContextLike {
  readonly name: string;
}

interface OfflineAudioEntry {
  readonly kind: "offline";
  readonly ctx: OfflineAudioContext;
  readonly durationSec: number;
  state: "idle" | "armed" | "suspended" | "finished";
  startedAtNow: number;
  realRender: Promise<AudioBuffer> | null;
  resolveRender: ((buf: AudioBuffer) => void) | null;
  rejectRender: ((err: unknown) => void) | null;
}

interface RealtimeAudioEntry {
  readonly kind: "realtime";
  readonly ctx: OfflineAudioContext;
  readonly durationSec: number;
  state: "armed" | "suspended" | "finished";
  readonly startedAtNow: number;
  pausedAtNow: number | null;
  pausedTotalMs: number;
  virtualState: AudioContextState;
  realRender: Promise<AudioBuffer> | null;
}

type ManagedAudioEntry = OfflineAudioEntry | RealtimeAudioEntry;

type BroadcastMessage =
  | { readonly type: "sent"; readonly msgId: string }
  | { readonly type: "delivered"; readonly id: string }
  | { readonly type: "schedule"; readonly workerId: string; readonly timerId: number; readonly fireAt: number }
  | { readonly type: "cancel"; readonly workerId: string; readonly timerId: number }
  | { readonly type: "closed"; readonly workerId: string }
  | { readonly type: "error"; readonly error: { readonly message?: string; readonly stack?: string } | string };

interface Envelope {
  readonly __udoneSynctest: string;
  readonly msgId: string;
  readonly now: number;
  readonly payload: unknown;
}

interface WorkerInitConfig {
  readonly bubbleId: string;
  readonly initId: string;
  readonly workerId: string;
  readonly now: number;
  readonly preludePath: string;
  readonly preludeAbsUrl: string;
}

interface PageTimerEntry {
  readonly kind: "page";
  readonly key: string;
  readonly timerId: number;
  readonly fireAt: number;
  readonly seq: number;
  readonly interval: number | null;
  cancelled: boolean;
  readonly fn: (...args: unknown[]) => void;
  readonly args: unknown[];
}

interface WorkerTimerEntry {
  readonly kind: "worker";
  readonly key: string;
  readonly workerId: string;
  readonly timerId: number;
  readonly fireAt: number;
  readonly seq: number;
}

type VirtualTimerEntry = PageTimerEntry | WorkerTimerEntry;

interface TrackedWorkerEntry {
  readonly url: string;
  readonly terminate: () => void;
  readonly initId: string;
  readonly pendingFires: Set<string>;
}

const realDate = globalThis.Date;
const realMessageChannel = globalThis.MessageChannel;
const realWorker = globalThis.Worker;
const realSharedWorker = typeof globalThis.SharedWorker === "function" ? globalThis.SharedWorker : null;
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
const realCreateObjectURL = typeof URL !== "undefined" ? URL.createObjectURL.bind(URL) : null;
const realRevokeObjectURL = typeof URL !== "undefined" ? URL.revokeObjectURL.bind(URL) : null;
const realOfflineAudioContext = typeof globalThis.OfflineAudioContext === "function"
  ? globalThis.OfflineAudioContext
  : null;
const realAudioContext = typeof globalThis.AudioContext === "function"
  ? globalThis.AudioContext
  : null;
const realOfflineStartRendering = realOfflineAudioContext
  ? realOfflineAudioContext.prototype.startRendering
  : null;
const realOfflineSuspend = realOfflineAudioContext
  ? realOfflineAudioContext.prototype.suspend
  : null;
const realOfflineResume = realOfflineAudioContext
  ? realOfflineAudioContext.prototype.resume
  : null;
const { setTimeout: realSetTimeout, clearTimeout: realClearTimeout } = globalThis;

// waitLimitMs is how long, in real time, wait() waits while nothing in the
// bubble settles before it fails: a worker stuck in a loop, or one whose
// script did not load, would otherwise hang the test until its timeout.
const waitLimitMs = 10_000;

const PRELUDE_URL = new URL("./worker_prelude.js", import.meta.url);
const PRELUDE_PATH = PRELUDE_URL.pathname;
const PRELUDE_ABS_URL = PRELUDE_URL.href;

let bubbleSeq = 0;
let activeBubble: CoordinatorBubble | null = null;

// scriptName is a worker's script as a test names it: its path on this
// origin, or the URL's scheme for a blob: or data: worker.
function scriptName(scriptURL: string | URL): string {
  const u = new URL(scriptURL, location.href);
  // Before the origin: a blob: URL's origin is the page's.
  if (u.protocol === "blob:" || u.protocol === "data:") return `a ${u.protocol} script`;
  return u.origin === location.origin ? u.pathname : u.href;
}

function errorText(err: unknown): string {
  return err instanceof Error ? `${err.name}: ${err.message}` : String(err);
}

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

function parseBroadcastMessage(raw: unknown): BroadcastMessage | null {
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as Record<string, unknown>;
  switch (obj.type) {
    case "sent":
      return typeof obj.msgId === "string" ? { type: "sent", msgId: obj.msgId } : null;
    case "delivered":
      return typeof obj.id === "string" ? { type: "delivered", id: obj.id } : null;
    case "schedule":
      return typeof obj.workerId === "string" && typeof obj.timerId === "number" && typeof obj.fireAt === "number"
        ? { type: "schedule", workerId: obj.workerId, timerId: obj.timerId, fireAt: obj.fireAt }
        : null;
    case "cancel":
      return typeof obj.workerId === "string" && typeof obj.timerId === "number"
        ? { type: "cancel", workerId: obj.workerId, timerId: obj.timerId }
        : null;
    case "closed":
      return typeof obj.workerId === "string" ? { type: "closed", workerId: obj.workerId } : null;
    case "error": {
      if (typeof obj.error === "string") return { type: "error", error: obj.error };
      if (obj.error && typeof obj.error === "object") {
        const err = obj.error as { readonly message?: unknown; readonly stack?: unknown };
        return {
          type: "error",
          error: {
            message: typeof err.message === "string" ? err.message : undefined,
            stack: typeof err.stack === "string" ? err.stack : undefined,
          },
        };
      }
      return null;
    }
    default:
      return null;
  }
}

function dataURLToBlob(dataURL: string): Blob | null {
  const comma = dataURL.indexOf(",");
  if (comma < 0) return null;
  const meta = dataURL.slice(5, comma);
  const body = dataURL.slice(comma + 1);
  const isBase64 = meta.endsWith(";base64");
  const mime = (isBase64 ? meta.slice(0, -7) : meta) || "text/javascript";
  if (isBase64) {
    const bin = atob(body);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return new Blob([bytes], { type: mime });
  }
  return new Blob([decodeURIComponent(body)], { type: mime });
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
  // sentTo names the worker each pending message from the page went to.
  private readonly sentTo = new Map<string, string>();
  private readonly alreadyDelivered = new Set<string>();
  private generation = 0;
  // settledAt is when, in real time, a message was last sent or received.
  private settledAt = realDate.now();
  private readonly idleWaiters: (() => void)[] = [];
  private readonly timers = new Map<string, VirtualTimerEntry>();
  private activeTimer: PageTimerEntry | null = null;
  private nextTimerId = 1;
  private nextTimerSeq = 1;
  private msgSeq = 0;
  private workerSeq = 0;
  private readonly workers = new Map<string, TrackedWorkerEntry>();
  private readonly trackedPorts = new WeakSet<MessagePort>();
  private readonly blobMap = new Map<string, Blob>();
  private readonly helperBlobURLs: string[] = [];
  private readonly audioContexts: ManagedAudioEntry[] = [];
  private readonly realtimeInstances = new WeakSet<object>();
  private disposed = false;
  private restoreFns: (() => void)[] = [];

  private firstError: { error: unknown } | null = null;

  constructor(onError: (err: unknown) => void) {
    this.onError = (err) => {
      this.firstError ??= { error: err };
      onError(err);
    };
    this.bubbleId = `b${++bubbleSeq}_${Math.random().toString(36).slice(2, 10)}`;
    this.bc = new BroadcastChannel(`udone-synctest-${this.bubbleId}`);
    this.bc.onmessage = (ev: MessageEvent) => this.onBroadcast(parseBroadcastMessage(ev.data));
  }

  private onSent(id: string | undefined): void {
    if (!id) return;
    this.generation++;
    this.settledAt = realDate.now();
    if (this.alreadyDelivered.delete(id)) return;
    this.pending.add(id);
  }

  private onDelivered(id: string | undefined): void {
    if (!id) return;
    this.generation++;
    this.settledAt = realDate.now();
    this.sentTo.delete(id);
    if (!this.pending.delete(id)) {
      this.alreadyDelivered.add(id);
    }
    if (this.pending.size === 0) {
      const waiters = this.idleWaiters.splice(0);
      for (const resolve of waiters) resolve();
    }
  }

  private onBroadcast(msg: BroadcastMessage | null): void {
    if (this.disposed || msg === null) return;
    switch (msg.type) {
      case "sent":
        this.onSent(msg.msgId);
        break;
      case "delivered":
        for (const w of this.workers.values()) {
          w.pendingFires.delete(msg.id);
        }
        this.onDelivered(msg.id);
        break;
      case "schedule": {
        const key = `${msg.workerId}:${msg.timerId}`;
        this.timers.set(key, {
          kind: "worker",
          key,
          workerId: msg.workerId,
          timerId: msg.timerId,
          fireAt: msg.fireAt,
          seq: this.nextTimerSeq++,
        });
        break;
      }
      case "cancel":
        this.timers.delete(`${msg.workerId}:${msg.timerId}`);
        break;
      case "closed":
        this.cleanupWorker(msg.workerId);
        break;
      case "error": {
        const info = msg.error;
        if (typeof info === "object" && info !== null && typeof info.message === "string") {
          const err = new Error(info.message);
          if (info.stack) err.stack = info.stack;
          this.onError(err);
        } else {
          this.onError(info);
        }
        break;
      }
      default: {
        const unreachable: never = msg;
        void unreachable;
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

  private wrapBlobWorker(blob: Blob, isModule: boolean, cfg: WorkerInitConfig): string | null {
    if (!realCreateObjectURL) return null;
    if (isModule) {
      const cfgBlob = new Blob([`globalThis.__udoneSynctestConfig=${JSON.stringify(cfg)};`], {
        type: "text/javascript",
      });
      const cfgURL = realCreateObjectURL(cfgBlob);
      this.helperBlobURLs.push(cfgURL);
      const wrapped = new Blob(
        [`import ${JSON.stringify(cfgURL)};import ${JSON.stringify(PRELUDE_ABS_URL)};`, blob],
        { type: "text/javascript" },
      );
      const wrappedURL = realCreateObjectURL(wrapped);
      this.helperBlobURLs.push(wrappedURL);
      return wrappedURL;
    }
    const wrapped = new Blob(
      [
        `globalThis.__udoneSynctestConfig=${JSON.stringify(cfg)};importScripts(${JSON.stringify(PRELUDE_ABS_URL)});`,
        blob,
      ],
      { type: "text/javascript" },
    );
    const wrappedURL = realCreateObjectURL(wrapped);
    this.helperBlobURLs.push(wrappedURL);
    return wrappedURL;
  }

  private rewriteWorkerTarget(
    scriptURL: string | URL,
    isModule: boolean,
    workerId: string,
    initId: string,
  ): { readonly targetURL: string; readonly tracked: boolean } {
    const resolved = new URL(scriptURL, location.href);
    // Check blob:/data: first because new URL("blob:http://localhost/...").origin === location.origin.
    if (resolved.protocol === "blob:" || resolved.protocol === "data:") {
      const blob = resolved.protocol === "blob:"
        ? this.blobMap.get(resolved.toString()) ?? null
        : dataURLToBlob(resolved.toString());
      if (blob) {
        const wrappedURL = this.wrapBlobWorker(blob, isModule, {
          bubbleId: this.bubbleId,
          initId,
          workerId,
          now: this.now,
          preludePath: PRELUDE_PATH,
          preludeAbsUrl: PRELUDE_ABS_URL,
        });
        if (wrappedURL) {
          return { targetURL: wrappedURL, tracked: true };
        }
      }
    } else if ((resolved.protocol === "http:" || resolved.protocol === "https:") && resolved.origin === location.origin) {
      resolved.searchParams.set("__udone_prelude", PRELUDE_PATH);
      resolved.searchParams.set("__udone_synctest", this.bubbleId);
      resolved.searchParams.set("__udone_synctest_init", initId);
      resolved.searchParams.set("__udone_synctest_worker", workerId);
      resolved.searchParams.set("__udone_synctest_now", String(this.now));
      if (!isModule) {
        resolved.searchParams.set("__udone_prelude_classic", "1");
      }
      return { targetURL: resolved.toString(), tracked: true };
    }
    return { targetURL: resolved.toString(), tracked: false };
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
    const prevSharedWorker = realSharedWorker ? globalThis.SharedWorker : undefined;
    const prevMessageChannel = globalThis.MessageChannel;
    const prevAbortTimeout = typeof AbortSignal !== "undefined" ? AbortSignal.timeout : undefined;
    const prevRAF = typeof globalThis.requestAnimationFrame === "function" ? globalThis.requestAnimationFrame : undefined;
    const prevCAF = typeof globalThis.cancelAnimationFrame === "function" ? globalThis.cancelAnimationFrame : undefined;
    const prevCreateObj = realCreateObjectURL ? URL.createObjectURL : undefined;
    const prevRevokeObj = realRevokeObjectURL ? URL.revokeObjectURL : undefined;
    const prevOfflineAudioContext = realOfflineAudioContext ? globalThis.OfflineAudioContext : undefined;
    const prevAudioContext = realAudioContext ? globalThis.AudioContext : undefined;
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
      () => { if (prevSharedWorker !== undefined) globalThis.SharedWorker = prevSharedWorker; },
      () => { if (prevMessageChannel !== undefined) globalThis.MessageChannel = prevMessageChannel; },
      () => { if (prevAbortTimeout !== undefined) AbortSignal.timeout = prevAbortTimeout; },
      () => { if (prevRAF !== undefined) globalThis.requestAnimationFrame = prevRAF; },
      () => { if (prevCAF !== undefined) globalThis.cancelAnimationFrame = prevCAF; },
      () => { if (prevCreateObj !== undefined) URL.createObjectURL = prevCreateObj; },
      () => { if (prevRevokeObj !== undefined) URL.revokeObjectURL = prevRevokeObj; },
      () => { if (prevOfflineAudioContext !== undefined) globalThis.OfflineAudioContext = prevOfflineAudioContext; },
      () => { if (prevAudioContext !== undefined) globalThis.AudioContext = prevAudioContext; },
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
        kind: "page",
        key,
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
      if (entry && entry.kind === "page") entry.cancelled = true;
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

    if (typeof AbortSignal !== "undefined" && typeof AbortController !== "undefined") {
      AbortSignal.timeout = (ms: number): AbortSignal => {
        const ac = new AbortController();
        schedulePageTimer(
          () => ac.abort(new DOMException("signal timed out", "TimeoutError")),
          ms,
          [],
          null,
        );
        return ac.signal;
      };
    }

    if (prevRAF) {
      globalThis.requestAnimationFrame = (cb: FrameRequestCallback): number => {
        const delay = (Math.floor(bubble.now / 16) + 1) * 16 - bubble.now;
        return schedulePageTimer(() => cb(bubble.now), delay, [], null);
      };
      globalThis.cancelAnimationFrame = (id: number): void => {
        cancelPageTimer(id);
      };
    }

    if (realCreateObjectURL && realRevokeObjectURL) {
      URL.createObjectURL = (obj: Blob | MediaSource): string => {
        const url = realCreateObjectURL(obj);
        if (obj instanceof Blob) bubble.blobMap.set(url, obj);
        return url;
      };
      URL.revokeObjectURL = (url: string): void => {
        bubble.blobMap.delete(url);
        realRevokeObjectURL(url);
      };
    }

    if (typeof realMessageChannel === "function") {
      const WrappedMessageChannel = function WrappedMessageChannel(): MessageChannel {
        const ch = new realMessageChannel();
        bubble.trackedPorts.add(ch.port1);
        bubble.trackedPorts.add(ch.port2);
        return ch;
      } as unknown as typeof MessageChannel;
      WrappedMessageChannel.prototype = realMessageChannel.prototype;
      globalThis.MessageChannel = WrappedMessageChannel;
    }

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
      if (event.ports) {
        for (const p of event.ports) bubble.trackedPorts.add(p);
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
        if (!bubble.trackedPorts.has(this)) {
          if (arguments.length >= 2) {
            realPortPostMessage.call(this, data, transferOrOptions as StructuredSerializeOptions);
            return;
          }
          realPortPostMessage.call(this, data);
          return;
        }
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
        const isModule = options?.type === "module";
        const { targetURL, tracked } = bubble.rewriteWorkerTarget(scriptURL, isModule, workerId, initId);
        if (tracked) bubble.onSent(initId);
        const w = options !== undefined ? new realWorker(targetURL, options) : new realWorker(targetURL);
        bubble.workers.set(workerId, {
          url: scriptName(scriptURL),
          terminate: () => {
            if (realWorkerTerminate) realWorkerTerminate.call(w);
          },
          initId: tracked ? initId : "",
          pendingFires: new Set(),
        });

        if (realWorkerAddEventListener) {
          realWorkerAddEventListener.call(w, "message", (ev: Event) => {
            const { msgId } = unwrapEvent(ev as MessageEvent);
            if (msgId) scheduleDelivered(msgId);
          });
          realWorkerAddEventListener.call(w, "error", (ev: Event) => {
            const errEv = ev as ErrorEvent;
            if (tracked) bubble.onDelivered(initId);
            bubble.onError(errEv.error ?? new Error(errEv.message || `Worker ${scriptName(scriptURL)} failed to load or run`));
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
            bubble.sentTo.set(msgId, `worker ${scriptName(scriptURL)}`);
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

    if (realSharedWorker) {
      const WrappedSharedWorker = function WrappedSharedWorker(
        scriptURL: string | URL,
        options?: string | WorkerOptions,
      ): SharedWorker {
        const workerId = `sw${++bubble.workerSeq}`;
        const initId = `${workerId}:init`;
        const isModule = typeof options === "object" && options?.type === "module";
        const { targetURL, tracked } = bubble.rewriteWorkerTarget(scriptURL, isModule, workerId, initId);
        if (tracked) bubble.onSent(initId);
        const sw = options !== undefined
          ? new realSharedWorker(targetURL, options)
          : new realSharedWorker(targetURL);
        bubble.trackedPorts.add(sw.port);
        bubble.workers.set(workerId, {
          url: scriptName(scriptURL),
          terminate: () => {
            sw.port.close();
          },
          initId: tracked ? initId : "",
          pendingFires: new Set(),
        });
        sw.addEventListener("error", (ev: Event) => {
          const errEv = ev as ErrorEvent;
          if (tracked) bubble.onDelivered(initId);
          bubble.onError(errEv.error ?? new Error(errEv.message || "SharedWorker error"));
        });
        return sw;
      } as unknown as typeof SharedWorker;
      WrappedSharedWorker.prototype = realSharedWorker.prototype;
      globalThis.SharedWorker = WrappedSharedWorker;
    }

    if (realOfflineAudioContext && realOfflineStartRendering) {
      const WrappedOfflineAudioContext = function WrappedOfflineAudioContext(
        ...args: unknown[]
      ): OfflineAudioContext {
        // reason: forwarding overloaded OfflineAudioContext constructor signatures
        const ctx = new (realOfflineAudioContext as unknown as new (...a: unknown[]) => OfflineAudioContext)(...args);
        const entry: OfflineAudioEntry = {
          kind: "offline",
          ctx,
          durationSec: ctx.length / ctx.sampleRate,
          state: "idle",
          startedAtNow: 0,
          realRender: null,
          resolveRender: null,
          rejectRender: null,
        };
        bubble.audioContexts.push(entry);
        ctx.startRendering = (): Promise<AudioBuffer> => {
          if (entry.state !== "idle") {
            return realOfflineStartRendering.call(ctx);
          }
          entry.startedAtNow = bubble.now;
          entry.state = "armed";
          return new Promise<AudioBuffer>((resolve, reject) => {
            entry.resolveRender = resolve;
            entry.rejectRender = reject;
          });
        };
        return ctx;
      } as unknown as typeof OfflineAudioContext;
      WrappedOfflineAudioContext.prototype = realOfflineAudioContext.prototype;
      globalThis.OfflineAudioContext = WrappedOfflineAudioContext;
    }

    if (realAudioContext && realOfflineAudioContext) {
      const WrappedAudioContext = function WrappedAudioContext(
        options?: AudioContextOptions,
      ): AudioContext {
        const sampleRate = options?.sampleRate ?? 48_000;
        const ctx = new realOfflineAudioContext(2, Math.round(sampleRate * 60), sampleRate);
        const entry: RealtimeAudioEntry = {
          kind: "realtime",
          ctx,
          durationSec: ctx.length / ctx.sampleRate,
          state: "armed",
          startedAtNow: bubble.now,
          pausedAtNow: null,
          pausedTotalMs: 0,
          virtualState: "running",
          realRender: null,
        };
        bubble.audioContexts.push(entry);
        bubble.realtimeInstances.add(ctx);
        Object.defineProperties(ctx, {
          baseLatency: { configurable: true, enumerable: true, value: 0 },
          outputLatency: { configurable: true, enumerable: true, value: 0 },
          state: {
            configurable: true,
            enumerable: true,
            get(): AudioContextState {
              return entry.virtualState;
            },
          },
          suspend: {
            configurable: true,
            value(): Promise<void> {
              if (entry.virtualState === "running") {
                entry.pausedAtNow = bubble.now;
                entry.virtualState = "suspended";
                ctx.dispatchEvent(new Event("statechange"));
              }
              return Promise.resolve();
            },
          },
          resume: {
            configurable: true,
            value(): Promise<void> {
              if (entry.virtualState === "suspended") {
                if (entry.pausedAtNow !== null) {
                  entry.pausedTotalMs += bubble.now - entry.pausedAtNow;
                  entry.pausedAtNow = null;
                }
                entry.virtualState = "running";
                ctx.dispatchEvent(new Event("statechange"));
              }
              return Promise.resolve();
            },
          },
          close: {
            configurable: true,
            value(): Promise<void> {
              if (entry.virtualState !== "closed") {
                entry.virtualState = "closed";
                entry.state = "finished";
                ctx.dispatchEvent(new Event("statechange"));
              }
              return Promise.resolve();
            },
          },
          getOutputTimestamp: {
            configurable: true,
            value(): AudioTimestamp {
              return { contextTime: ctx.currentTime, performanceTime: bubble.now };
            },
          },
        });
        // reason: OfflineAudioContext structurally backs AudioContext in virtual time
        return ctx as unknown as AudioContext;
      } as unknown as typeof AudioContext;
      WrappedAudioContext.prototype = realAudioContext.prototype;
      Object.defineProperty(WrappedAudioContext, Symbol.hasInstance, {
        value: (inst: unknown): boolean =>
          typeof inst === "object" &&
          inst !== null &&
          (bubble.realtimeInstances.has(inst) || inst instanceof realAudioContext),
      });
      globalThis.AudioContext = WrappedAudioContext;
    }
  }

  private async advanceAudioTo(newNow: number): Promise<void> {
    if (!realOfflineStartRendering || !realOfflineSuspend || !realOfflineResume) return;
    let stepped = false;
    for (const entry of this.audioContexts) {
      if (this.disposed) return;
      if (entry.state !== "armed" && entry.state !== "suspended") continue;
      if (entry.kind === "realtime" && entry.virtualState !== "running") continue;

      const elapsedSec = entry.kind === "offline"
        ? (newNow - entry.startedAtNow) / 1000
        : (newNow - entry.startedAtNow - entry.pausedTotalMs) / 1000;
      if (elapsedSec <= 0) continue;

      if (elapsedSec >= entry.durationSec) {
        let buf: AudioBuffer;
        if (entry.state === "armed") {
          buf = await realOfflineStartRendering.call(entry.ctx);
        } else {
          if (!entry.realRender) {
            throw new SynctestError("suspended OfflineAudioContext is missing render promise");
          }
          await realOfflineResume.call(entry.ctx);
          buf = await entry.realRender;
        }
        entry.state = "finished";
        if (entry.kind === "offline") {
          entry.resolveRender?.(buf);
        }
        stepped = true;
      } else if (elapsedSec > entry.ctx.currentTime) {
        const suspendP = realOfflineSuspend.call(entry.ctx, elapsedSec);
        if (entry.state === "armed") {
          const renderP = realOfflineStartRendering.call(entry.ctx);
          renderP.catch(() => {});
          entry.realRender = renderP;
        } else {
          await realOfflineResume.call(entry.ctx);
        }
        await suspendP;
        entry.state = "suspended";
        stepped = true;
      }
    }
    if (stepped) {
      await yieldMacrotask();
    }
  }

  async wait(): Promise<void> {
    while (!this.disposed) {
      while (this.pending.size > 0 && !this.disposed) {
        const left = this.settledAt + waitLimitMs - realDate.now();
        if (left <= 0) throw this.stuck();
        await this.idleWithin(left);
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
      if (next.fireAt > this.now) {
        this.now = next.fireAt;
        await this.advanceAudioTo(this.now);
      }
      if (next.kind === "page") {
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
    if (target > this.now) {
      this.now = target;
      await this.advanceAudioTo(this.now);
    }
    this.bc.postMessage({ type: "sync", now: this.now });
    await this.wait();
  }

  // idleWithin resolves once nothing is pending, or after ms.
  private idleWithin(ms: number): Promise<void> {
    return new Promise<void>((resolve) => {
      const timer = realSetTimeout(resolve, ms);
      this.idleWaiters.push(() => {
        realClearTimeout(timer);
        resolve();
      });
    });
  }

  // stuck is the error of a wait() during which nothing settled.
  private stuck(): SynctestError {
    const what = [...this.pending].map((id) => this.describePending(id)).join("; ");
    let message = `synctest.wait(): nothing settled in ${waitLimitMs / 1000} s; still pending: ${what}`;
    if (this.firstError !== null) message += `; the bubble's first error: ${errorText(this.firstError.error)}`;
    return new SynctestError(message);
  }

  // describePending says what a pending id waits for: a worker to start, a
  // timer in a worker, or a message from the page or a worker.
  private describePending(id: string): string {
    const [workerId, kind] = id.split(":");
    if (workerId === "page") return `a message to ${this.sentTo.get(id) ?? "a MessagePort"}, not yet received`;
    const url = this.workers.get(workerId)?.url;
    const worker = url === undefined ? `worker ${workerId}` : `worker ${url}`;
    if (kind === "init") return `${worker} to start`;
    if (kind === "fire") return `a timer in ${worker}`;
    return `a message from ${worker}, not yet received`;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const restore of this.restoreFns) restore();
    this.restoreFns = [];
    for (const w of this.workers.values()) w.terminate();
    this.workers.clear();
    for (const entry of this.audioContexts) {
      if (entry.kind === "offline" && (entry.state === "armed" || entry.state === "suspended")) {
        entry.rejectRender?.(new SynctestError("synctest.test ended before OfflineAudioContext finished rendering"));
      }
    }
    this.audioContexts.length = 0;
    if (realRevokeObjectURL) {
      for (const u of this.helperBlobURLs) realRevokeObjectURL(u);
    }
    this.helperBlobURLs.length = 0;
    this.blobMap.clear();
    this.timers.clear();
    this.pending.clear();
    this.sentTo.clear();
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
