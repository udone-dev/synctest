// Worker-side virtual-time prelude injected by udone test via ?__udone_prelude=.
// Written as a pure IIFE (no import/export/import.meta) so it runs identically
// in both module workers (import) and classic workers (importScripts).
(() => {
  const params = new URL(self.location.href).searchParams;
  const bubbleId = params.get("__udone_synctest");
  if (!bubbleId) return;

  const preludePath = params.get("__udone_prelude") || "";
  const initId = params.get("__udone_synctest_init") || "";
  const workerId = params.get("__udone_synctest_worker") || initId || "worker";
  let now = Number(params.get("__udone_synctest_now")) || 0;

  const realDate = globalThis.Date;
  const EPOCH = realDate.UTC(2000, 0, 1);
  const realWorker = globalThis.Worker;
  const realMessageChannel = globalThis.MessageChannel;
  const realPortPostMessage = MessagePort.prototype.postMessage;
  const realPortOnMessageDesc = Object.getOwnPropertyDescriptor(MessagePort.prototype, "onmessage");
  const realPortAddEventListener = MessagePort.prototype.addEventListener;
  const realPortRemoveEventListener = MessagePort.prototype.removeEventListener;
  const realSelfPostMessage = self.postMessage.bind(self);
  const realSelfOnMessageDesc = Object.getOwnPropertyDescriptor(
    Object.getPrototypeOf(self),
    "onmessage",
  ) || Object.getOwnPropertyDescriptor(self, "onmessage");
  const realSelfAddEventListener = self.addEventListener.bind(self);
  const realSelfRemoveEventListener = self.removeEventListener.bind(self);
  const realSelfClose = self.close.bind(self);

  const bc = new BroadcastChannel(`udone-synctest-${bubbleId}`);
  const callbacks = new Map();
  let nextTimerId = 1;
  let msgSeq = 0;
  let childSeq = 0;
  let closed = false;

  function yieldMacrotask() {
    return new Promise((resolve) => {
      const ch = new realMessageChannel();
      const done = () => {
        ch.port1.close();
        ch.port2.close();
        resolve();
      };
      if (realPortOnMessageDesc && realPortOnMessageDesc.set) {
        realPortOnMessageDesc.set.call(ch.port1, done);
      } else {
        realPortAddEventListener.call(ch.port1, "message", done, { once: true });
      }
      realPortPostMessage.call(ch.port2, null);
    });
  }

  function describe(e) {
    if (e instanceof Error) return { message: `${e.name}: ${e.message}`, stack: e.stack ?? "" };
    return { message: `Uncaught ${typeof e === "string" ? e : JSON.stringify(e) ?? String(e)}` };
  }

  function reportError(e) {
    if (!closed) bc.postMessage({ type: "error", error: describe(e) });
  }

  // Virtual clock: Date & performance.now
  const VirtualDate = new Proxy(realDate, {
    construct(target, args, newTarget) {
      if (args.length === 0) return Reflect.construct(target, [EPOCH + now], newTarget);
      return Reflect.construct(target, args, newTarget);
    },
    apply() {
      return new realDate(EPOCH + now).toString();
    },
    get(target, prop, receiver) {
      if (prop === "now") return () => EPOCH + now;
      const v = Reflect.get(target, prop, receiver);
      return typeof v === "function" ? v.bind(target) : v;
    },
  });
  globalThis.Date = VirtualDate;
  performance.now = () => now;

  // Virtual timers: setTimeout / clearTimeout / setInterval / clearInterval
  function scheduleTimer(fn, ms, args, interval) {
    const fnCall = typeof fn === "function" ? fn : () => {};
    const rawDelay = Number(ms) || 0;
    const delay = rawDelay < 0 ? 0 : rawDelay;
    const timerId = nextTimerId++;
    callbacks.set(timerId, { fn: fnCall, args, interval });
    if (!closed) {
      bc.postMessage({
        type: "schedule",
        workerId,
        timerId,
        fireAt: now + delay,
      });
    }
    return timerId;
  }

  function cancelTimer(timerId) {
    if (callbacks.delete(timerId) && !closed) {
      bc.postMessage({ type: "cancel", workerId, timerId });
    }
  }

  globalThis.setTimeout = (fn, ms, ...args) => scheduleTimer(fn, ms, args, null);
  globalThis.clearTimeout = (id) => cancelTimer(id);
  globalThis.setInterval = (fn, ms, ...args) => {
    const raw = Number(ms) || 0;
    const interval = raw <= 0 ? 1 : raw;
    return scheduleTimer(fn, interval, args, interval);
  };
  globalThis.clearInterval = (id) => cancelTimer(id);

  // Message envelope & delivery tracking
  const unwrappedEvents = new WeakMap();
  const deliveredScheduled = new Set();

  function unwrapMessageEvent(event) {
    if (!event || !event.data || typeof event.data !== "object" || event.data.__udoneSynctest !== bubbleId) {
      return { event, msgId: null };
    }
    const env = event.data;
    if (typeof env.now === "number" && env.now > now) {
      now = env.now;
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
  }

  function scheduleDelivered(msgId) {
    if (!msgId || deliveredScheduled.has(msgId)) return;
    deliveredScheduled.add(msgId);
    yieldMacrotask().then(() => {
      deliveredScheduled.delete(msgId);
      if (!closed) bc.postMessage({ type: "delivered", id: msgId });
    });
  }

  function makeListenerWrapper(listener) {
    return function wrappedMessageListener(event) {
      const { event: clean, msgId } = unwrapMessageEvent(event);
      try {
        if (typeof listener === "function") {
          return listener.call(this, clean);
        }
        if (listener && typeof listener.handleEvent === "function") {
          return listener.handleEvent(clean);
        }
      } catch (err) {
        reportError(err);
        throw err;
      } finally {
        if (msgId) scheduleDelivered(msgId);
      }
    };
  }

  const listenerMap = new WeakMap();
  function getWrappedListener(target, listener) {
    if (typeof listener !== "function" && (!listener || typeof listener.handleEvent !== "function")) {
      return listener;
    }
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
  }

  const onMessageOrig = new WeakMap();
  function patchOnMessage(proto, desc) {
    if (!desc || !desc.set || !desc.get) return;
    Object.defineProperty(proto, "onmessage", {
      configurable: true,
      enumerable: desc.enumerable,
      get() {
        return onMessageOrig.get(this) ?? null;
      },
      set(fn) {
        if (typeof fn !== "function") {
          onMessageOrig.set(this, null);
          desc.set.call(this, null);
          return;
        }
        onMessageOrig.set(this, fn);
        desc.set.call(this, makeListenerWrapper(fn));
      },
    });
  }

  // Wrap self messaging
  self.postMessage = function postMessage(data, transferOrOptions) {
    const msgId = `${workerId}:${++msgSeq}`;
    if (!closed) bc.postMessage({ type: "sent", msgId });
    const env = { __udoneSynctest: bubbleId, msgId, now, payload: data };
    if (arguments.length >= 2) return realSelfPostMessage(env, transferOrOptions);
    return realSelfPostMessage(env);
  };
  patchOnMessage(self, realSelfOnMessageDesc);
  self.addEventListener = function addEventListener(type, listener, options) {
    if (type === "message") {
      return realSelfAddEventListener(type, getWrappedListener(self, listener), options);
    }
    return realSelfAddEventListener(type, listener, options);
  };
  self.removeEventListener = function removeEventListener(type, listener, options) {
    if (type === "message") {
      const map = listenerMap.get(self);
      const wrapped = map && (typeof listener === "function" || (listener && typeof listener.handleEvent === "function"))
        ? map.get(listener) || listener
        : listener;
      return realSelfRemoveEventListener(type, wrapped, options);
    }
    return realSelfRemoveEventListener(type, listener, options);
  };

  // Wrap MessagePort.prototype
  MessagePort.prototype.postMessage = function postMessage(data, transferOrOptions) {
    const msgId = `${workerId}:${++msgSeq}`;
    if (!closed) bc.postMessage({ type: "sent", msgId });
    const env = { __udoneSynctest: bubbleId, msgId, now, payload: data };
    if (arguments.length >= 2) return realPortPostMessage.call(this, env, transferOrOptions);
    return realPortPostMessage.call(this, env);
  };
  patchOnMessage(MessagePort.prototype, realPortOnMessageDesc);
  MessagePort.prototype.addEventListener = function addEventListener(type, listener, options) {
    if (type === "message") {
      return realPortAddEventListener.call(this, type, getWrappedListener(this, listener), options);
    }
    return realPortAddEventListener.call(this, type, listener, options);
  };
  MessagePort.prototype.removeEventListener = function removeEventListener(type, listener, options) {
    if (type === "message") {
      const map = listenerMap.get(this);
      const wrapped = map && (typeof listener === "function" || (listener && typeof listener.handleEvent === "function"))
        ? map.get(listener) || listener
        : listener;
      return realPortRemoveEventListener.call(this, type, wrapped, options);
    }
    return realPortRemoveEventListener.call(this, type, listener, options);
  };

  // Wrap nested Worker if available
  if (typeof realWorker === "function") {
    const realWorkerPostMessage = realWorker.prototype.postMessage;
    const realWorkerOnMessageDesc = Object.getOwnPropertyDescriptor(realWorker.prototype, "onmessage");
    const realWorkerAddEventListener = realWorker.prototype.addEventListener;
    const realWorkerRemoveEventListener = realWorker.prototype.removeEventListener;
    const realWorkerTerminate = realWorker.prototype.terminate;

    globalThis.Worker = function WrappedWorker(scriptURL, options) {
      const childWorkerId = `${workerId}_w${++childSeq}`;
      const childInitId = `${childWorkerId}:init`;
      const resolved = new URL(scriptURL, self.location.href);
      if (resolved.origin === self.location.origin && preludePath) {
        resolved.searchParams.set("__udone_prelude", preludePath);
        resolved.searchParams.set("__udone_synctest", bubbleId);
        resolved.searchParams.set("__udone_synctest_init", childInitId);
        resolved.searchParams.set("__udone_synctest_worker", childWorkerId);
        resolved.searchParams.set("__udone_synctest_now", String(now));
        if (!options || options.type !== "module") {
          resolved.searchParams.set("__udone_prelude_classic", "1");
        }
        if (!closed) bc.postMessage({ type: "sent", msgId: childInitId });
      }
      const w = options !== undefined ? new realWorker(resolved.toString(), options) : new realWorker(resolved.toString());
      realWorkerAddEventListener.call(w, "error", (ev) => {
        if (!closed) {
          bc.postMessage({ type: "delivered", id: childInitId });
          reportError(ev.error ?? new Error(ev.message || "Worker error"));
        }
      });
      w.postMessage = function postMessage(data, transferOrOptions) {
        const msgId = `${workerId}:${++msgSeq}`;
        if (!closed) bc.postMessage({ type: "sent", msgId });
        const env = { __udoneSynctest: bubbleId, msgId, now, payload: data };
        if (arguments.length >= 2) return realWorkerPostMessage.call(w, env, transferOrOptions);
        return realWorkerPostMessage.call(w, env);
      };
      if (realWorkerOnMessageDesc && realWorkerOnMessageDesc.set && realWorkerOnMessageDesc.get) {
        Object.defineProperty(w, "onmessage", {
          configurable: true,
          get() {
            return onMessageOrig.get(w) ?? null;
          },
          set(fn) {
            if (typeof fn !== "function") {
              onMessageOrig.set(w, null);
              realWorkerOnMessageDesc.set.call(w, null);
              return;
            }
            onMessageOrig.set(w, fn);
            realWorkerOnMessageDesc.set.call(w, makeListenerWrapper(fn));
          },
        });
      }
      w.addEventListener = function addEventListener(type, listener, opts) {
        if (type === "message") {
          return realWorkerAddEventListener.call(w, type, getWrappedListener(w, listener), opts);
        }
        return realWorkerAddEventListener.call(w, type, listener, opts);
      };
      w.removeEventListener = function removeEventListener(type, listener, opts) {
        if (type === "message") {
          const map = listenerMap.get(w);
          const wrapped = map && (typeof listener === "function" || (listener && typeof listener.handleEvent === "function"))
            ? map.get(listener) || listener
            : listener;
          return realWorkerRemoveEventListener.call(w, type, wrapped, opts);
        }
        return realWorkerRemoveEventListener.call(w, type, listener, opts);
      };
      w.terminate = function terminate() {
        if (!closed) bc.postMessage({ type: "closed", workerId: childWorkerId });
        return realWorkerTerminate.call(w);
      };
      return w;
    };
    globalThis.Worker.prototype = realWorker.prototype;
  }

  self.close = function close() {
    if (!closed) {
      closed = true;
      bc.postMessage({ type: "closed", workerId });
      bc.close();
    }
    return realSelfClose();
  };

  realSelfAddEventListener("error", (ev) => {
    reportError(ev.error ?? new Error(ev.message || "Worker error"));
  });
  realSelfAddEventListener("unhandledrejection", (ev) => {
    reportError(ev.reason);
  });

  bc.onmessage = (ev) => {
    const msg = ev.data;
    if (!msg || typeof msg !== "object") return;
    if (msg.type === "sync") {
      if (typeof msg.now === "number" && msg.now > now) now = msg.now;
      return;
    }
    if (msg.type === "dispose") {
      closed = true;
      callbacks.clear();
      bc.close();
      return;
    }
    if (msg.type === "fire" && msg.workerId === workerId) {
      if (typeof msg.now === "number") now = msg.now;
      const entry = callbacks.get(msg.timerId);
      if (entry) {
        if (entry.interval === null) callbacks.delete(msg.timerId);
        try {
          entry.fn(...entry.args);
        } catch (err) {
          reportError(err);
        }
        if (entry.interval !== null && callbacks.has(msg.timerId) && !closed) {
          bc.postMessage({
            type: "schedule",
            workerId,
            timerId: msg.timerId,
            fireAt: now + entry.interval,
          });
        }
      }
      yieldMacrotask().then(() => {
        if (!closed) bc.postMessage({ type: "delivered", id: msg.fireId });
      });
    }
  };

  globalThis.__udonePreludeReady = () => {
    if (!initId) return;
    yieldMacrotask().then(() => {
      if (!closed) bc.postMessage({ type: "delivered", id: initId });
    });
  };
})();
