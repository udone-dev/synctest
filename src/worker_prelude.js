// Worker-side virtual-time prelude injected by udone test via ?__udone_prelude=
// or blob/data worker wrapping.
// Written as a pure IIFE (no import/export/import.meta) so it runs identically
// in both module workers (import) and classic workers (importScripts).
(() => {
  const cfg = globalThis.__udoneSynctestConfig;
  if (cfg) {
    try {
      delete globalThis.__udoneSynctestConfig;
    } catch {
      globalThis.__udoneSynctestConfig = undefined;
    }
  }

  const rawURL = new URL(self.location.href);
  const params = rawURL.searchParams;
  const bubbleId = (cfg && cfg.bubbleId) || params.get("__udone_synctest");
  if (!bubbleId) return;

  const preludePath = (cfg && cfg.preludePath) || params.get("__udone_prelude") || "";
  const preludeAbsUrl = (cfg && cfg.preludeAbsUrl) || "";
  const initId = (cfg && cfg.initId) || params.get("__udone_synctest_init") || "";
  const workerId = (cfg && cfg.workerId) || params.get("__udone_synctest_worker") || initId || "worker";
  let now = Number(cfg ? cfg.now : params.get("__udone_synctest_now")) || 0;

  // Hide internal __udone_* query params from self.location.search / href.
  if (!cfg && typeof WorkerLocation !== "undefined") {
    const cleanURL = new URL(rawURL.href);
    for (const key of [
      "__udone_prelude",
      "__udone_prelude_classic",
      "__udone_synctest",
      "__udone_synctest_init",
      "__udone_synctest_worker",
      "__udone_synctest_now",
      // udone dev's mark on a module a worker runs, which gets no import map.
      "__udone_worker",
    ]) {
      cleanURL.searchParams.delete(key);
    }
    const cleanHref = cleanURL.href;
    const cleanSearch = cleanURL.search;
    const proto = WorkerLocation.prototype;
    const hrefDesc = Object.getOwnPropertyDescriptor(proto, "href");
    if (hrefDesc && hrefDesc.configurable) {
      Object.defineProperty(proto, "href", {
        configurable: true,
        enumerable: hrefDesc.enumerable,
        get() { return cleanHref; },
      });
    }
    const searchDesc = Object.getOwnPropertyDescriptor(proto, "search");
    if (searchDesc && searchDesc.configurable) {
      Object.defineProperty(proto, "search", {
        configurable: true,
        enumerable: searchDesc.enumerable,
        get() { return cleanSearch; },
      });
    }
    const toStringDesc = Object.getOwnPropertyDescriptor(proto, "toString");
    if (!toStringDesc || toStringDesc.configurable) {
      Object.defineProperty(proto, "toString", {
        configurable: true,
        writable: true,
        value() { return cleanHref; },
      });
    }
  }

  const realDate = globalThis.Date;
  const EPOCH = realDate.UTC(2000, 0, 1);
  const realWorker = globalThis.Worker;
  const realMessageChannel = globalThis.MessageChannel;
  const realPortPostMessage = MessagePort.prototype.postMessage;
  const realPortOnMessageDesc = Object.getOwnPropertyDescriptor(MessagePort.prototype, "onmessage");
  const realPortAddEventListener = MessagePort.prototype.addEventListener;
  const realPortRemoveEventListener = MessagePort.prototype.removeEventListener;
  const hasSelfPostMessage = typeof self.postMessage === "function";
  const realSelfPostMessage = hasSelfPostMessage ? self.postMessage.bind(self) : null;
  const realSelfOnMessageDesc = Object.getOwnPropertyDescriptor(
    Object.getPrototypeOf(self),
    "onmessage",
  ) || Object.getOwnPropertyDescriptor(self, "onmessage");
  const realSelfAddEventListener = self.addEventListener.bind(self);
  const realSelfRemoveEventListener = self.removeEventListener.bind(self);
  const realSelfClose = self.close.bind(self);
  const realCreateObjectURL = URL.createObjectURL.bind(URL);
  const realRevokeObjectURL = URL.revokeObjectURL.bind(URL);

  const bc = new BroadcastChannel(`udone-synctest-${bubbleId}`);
  const callbacks = new Map();
  const blobMap = new Map();
  const helperBlobURLs = [];
  const trackedPorts = new WeakSet();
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

  // Virtual AbortSignal.timeout & requestAnimationFrame
  if (typeof AbortSignal !== "undefined" && typeof AbortController !== "undefined") {
    AbortSignal.timeout = (ms) => {
      const ac = new AbortController();
      globalThis.setTimeout(() => {
        ac.abort(new DOMException("signal timed out", "TimeoutError"));
      }, ms);
      return ac.signal;
    };
  }
  if (typeof globalThis.requestAnimationFrame === "function") {
    globalThis.requestAnimationFrame = (cb) => {
      const delay = (Math.floor(now / 16) + 1) * 16 - now;
      return scheduleTimer(() => cb(now), delay, [], null);
    };
    globalThis.cancelAnimationFrame = (id) => cancelTimer(id);
  }

  // Track MessageChannels created inside this bubble
  if (typeof realMessageChannel === "function") {
    globalThis.MessageChannel = function WrappedMessageChannel() {
      const ch = new realMessageChannel();
      trackedPorts.add(ch.port1);
      trackedPorts.add(ch.port2);
      return ch;
    };
    globalThis.MessageChannel.prototype = realMessageChannel.prototype;
  }

  // Track blob URLs for nested blob workers
  URL.createObjectURL = (obj) => {
    const url = realCreateObjectURL(obj);
    if (obj instanceof Blob) blobMap.set(url, obj);
    return url;
  };
  URL.revokeObjectURL = (url) => {
    blobMap.delete(url);
    return realRevokeObjectURL(url);
  };

  function dataURLToBlob(dataURL) {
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

  function wrapBlobWorker(blob, isModule, childCfg) {
    const preludeSrc = preludeAbsUrl || (preludePath ? new URL(preludePath, self.location.origin).href : "");
    if (!preludeSrc) return null;
    if (isModule) {
      const cfgBlob = new Blob([`globalThis.__udoneSynctestConfig=${JSON.stringify(childCfg)};`], { type: "text/javascript" });
      const cfgURL = realCreateObjectURL(cfgBlob);
      helperBlobURLs.push(cfgURL);
      const wrapped = new Blob([`import ${JSON.stringify(cfgURL)};import ${JSON.stringify(preludeSrc)};`, blob], { type: "text/javascript" });
      const wrappedURL = realCreateObjectURL(wrapped);
      helperBlobURLs.push(wrappedURL);
      return wrappedURL;
    }
    const wrapped = new Blob(
      [`globalThis.__udoneSynctestConfig=${JSON.stringify(childCfg)};importScripts(${JSON.stringify(preludeSrc)});`, blob],
      { type: "text/javascript" },
    );
    const wrappedURL = realCreateObjectURL(wrapped);
    helperBlobURLs.push(wrappedURL);
    return wrappedURL;
  }

  // Message envelope & delivery tracking
  const unwrappedEvents = new WeakMap();
  const deliveredScheduled = new Set();
  const inProgressMsgIds = new Set();

  function unwrapMessageEvent(event) {
    if (!event || !event.data || typeof event.data !== "object" || event.data.__udoneSynctest !== bubbleId) {
      return { event, msgId: null };
    }
    const env = event.data;
    if (typeof env.now === "number" && env.now > now) {
      now = env.now;
    }
    if (event.ports) {
      for (const p of event.ports) trackedPorts.add(p);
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
      if (msgId) inProgressMsgIds.add(msgId);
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
        if (msgId) {
          inProgressMsgIds.delete(msgId);
          scheduleDelivered(msgId);
        }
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

  // Wrap DedicatedWorkerGlobalScope self messaging
  if (hasSelfPostMessage && realSelfPostMessage) {
    realSelfAddEventListener("message", (ev) => {
      const { msgId } = unwrapMessageEvent(ev);
      if (msgId) scheduleDelivered(msgId);
    });
    self.postMessage = function postMessage(data, transferOrOptions) {
      const msgId = `${workerId}:${++msgSeq}`;
      if (!closed) bc.postMessage({ type: "sent", msgId });
      const env = { __udoneSynctest: bubbleId, msgId, now, payload: data };
      if (arguments.length >= 2) return realSelfPostMessage(env, transferOrOptions);
      return realSelfPostMessage(env);
    };
    patchOnMessage(self, realSelfOnMessageDesc);
  }

  // Wrap SharedWorkerGlobalScope onconnect so incoming ports are tracked
  if ("onconnect" in self) {
    const onConnectDesc = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(self), "onconnect")
      || Object.getOwnPropertyDescriptor(self, "onconnect");
    const wrapConnect = (listener) => function wrappedConnect(ev) {
      if (ev && ev.ports) {
        for (const p of ev.ports) trackedPorts.add(p);
      }
      if (typeof listener === "function") return listener.call(this, ev);
      if (listener && typeof listener.handleEvent === "function") return listener.handleEvent(ev);
    };
    if (onConnectDesc && onConnectDesc.set && onConnectDesc.get) {
      const origConnect = new WeakMap();
      Object.defineProperty(self, "onconnect", {
        configurable: true,
        get() { return origConnect.get(self) ?? null; },
        set(fn) {
          if (typeof fn !== "function") {
            origConnect.set(self, null);
            onConnectDesc.set.call(self, null);
            return;
          }
          origConnect.set(self, fn);
          onConnectDesc.set.call(self, wrapConnect(fn));
        },
      });
    }
    self.addEventListener = function addEventListener(type, listener, options) {
      if (type === "connect") {
        return realSelfAddEventListener(type, getWrappedListener(self, wrapConnect(listener)), options);
      }
      if (type === "message") {
        return realSelfAddEventListener(type, getWrappedListener(self, listener), options);
      }
      return realSelfAddEventListener(type, listener, options);
    };
  } else {
    self.addEventListener = function addEventListener(type, listener, options) {
      if (type === "message") {
        return realSelfAddEventListener(type, getWrappedListener(self, listener), options);
      }
      return realSelfAddEventListener(type, listener, options);
    };
  }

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

  // Wrap MessagePort.prototype (envelope only for tracked ports)
  MessagePort.prototype.postMessage = function postMessage(data, transferOrOptions) {
    if (!trackedPorts.has(this)) {
      if (arguments.length >= 2) return realPortPostMessage.call(this, data, transferOrOptions);
      return realPortPostMessage.call(this, data);
    }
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
      const isModule = Boolean(options && options.type === "module");
      let targetURL = resolved.toString();

      if (resolved.protocol === "blob:" || resolved.protocol === "data:") {
        const blob = resolved.protocol === "blob:" ? blobMap.get(resolved.toString()) : dataURLToBlob(resolved.toString());
        if (blob) {
          const wrappedURL = wrapBlobWorker(blob, isModule, {
            bubbleId,
            initId: childInitId,
            workerId: childWorkerId,
            now,
            preludePath,
            preludeAbsUrl: preludeAbsUrl || (preludePath ? new URL(preludePath, self.location.origin).href : ""),
          });
          if (wrappedURL) {
            targetURL = wrappedURL;
            if (!closed) bc.postMessage({ type: "sent", msgId: childInitId });
          }
        }
      } else if ((resolved.protocol === "http:" || resolved.protocol === "https:") && resolved.origin === self.location.origin && preludePath) {
        resolved.searchParams.set("__udone_prelude", preludePath);
        resolved.searchParams.set("__udone_synctest", bubbleId);
        resolved.searchParams.set("__udone_synctest_init", childInitId);
        resolved.searchParams.set("__udone_synctest_worker", childWorkerId);
        resolved.searchParams.set("__udone_synctest_now", String(now));
        if (!isModule) resolved.searchParams.set("__udone_prelude_classic", "1");
        targetURL = resolved.toString();
        if (!closed) bc.postMessage({ type: "sent", msgId: childInitId });
      }

      const w = options !== undefined ? new realWorker(targetURL, options) : new realWorker(targetURL);
      realWorkerAddEventListener.call(w, "message", (ev) => {
        const { msgId } = unwrapMessageEvent(ev);
        if (msgId) scheduleDelivered(msgId);
      });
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
          get() { return onMessageOrig.get(w) ?? null; },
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
      for (const msgId of inProgressMsgIds) {
        bc.postMessage({ type: "delivered", id: msgId });
      }
      inProgressMsgIds.clear();
      for (const u of helperBlobURLs) realRevokeObjectURL(u);
      helperBlobURLs.length = 0;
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
      for (const u of helperBlobURLs) realRevokeObjectURL(u);
      helperBlobURLs.length = 0;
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

  // Mark worker initialization complete once the synchronous module/script turn
  // (including any top-level await timer/message registrations) has yielded.
  if (initId) {
    yieldMacrotask().then(() => {
      if (!closed) bc.postMessage({ type: "delivered", id: initId });
    });
  }
})();
