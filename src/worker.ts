import { SynctestError } from "./errors.ts";

/**
 * Minimal structural interface for any MessagePort- or Worker-like endpoint.
 */
export interface MessageEndpoint {
  postMessage(message: unknown, transfer?: Transferable[]): void;
  addEventListener(type: "message", listener: (event: MessageEvent<unknown>) => void): void;
  removeEventListener(type: "message", listener: (event: MessageEvent<unknown>) => void): void;
}

/**
 * Tracks asynchronous in-flight operations inside a synctest bubble.
 */
export interface BubbleTracker {
  beginWork(): () => void;
}

/** Error thrown when a tracked worker RPC call fails or is closed before replying. */
export class WorkerRpcError extends SynctestError {
  readonly remoteName: string;

  constructor(message: string, remoteName: string = "Error", options?: ErrorOptions) {
    super(message, options);
    this.name = "WorkerRpcError";
    this.remoteName = remoteName;
  }
}

interface TrackedMessageEnvelope {
  readonly __synctestMsg: true;
  readonly payload: unknown;
}

function isTrackedEnvelope(data: unknown): data is TrackedMessageEnvelope {
  return (
    typeof data === "object" &&
    data !== null &&
    "__synctestMsg" in data &&
    (data as { readonly __synctestMsg?: unknown }).__synctestMsg === true
  );
}

/** Message endpoint whose posted messages are tracked by a bubble until delivered. */
export interface TrackedEndpoint {
  postMessage(message: unknown, transfer?: Transferable[]): void;
  onMessage(listener: (data: unknown) => void): () => void;
  close(): void;
}

/**
 * Wraps a MessageEndpoint so each outbound message marks in-flight bubble work
 * until the corresponding message event is delivered and its microtasks flush.
 */
export function trackEndpoint(endpoint: MessageEndpoint, tracker: BubbleTracker): TrackedEndpoint {
  const pendingDeliveries: (() => void)[] = [];
  const listeners: Set<(data: unknown) => void> = new Set();

  const onEvent = (event: MessageEvent<unknown>): void => {
    const data = isTrackedEnvelope(event.data) ? event.data.payload : event.data;
    const release = pendingDeliveries.shift();
    for (const listener of [...listeners]) {
      listener(data);
    }
    if (release !== undefined) {
      queueMicrotask(release);
    }
  };

  endpoint.addEventListener("message", onEvent);

  return {
    postMessage(message: unknown, transfer?: Transferable[]): void {
      const done = tracker.beginWork();
      pendingDeliveries.push(done);
      const envelope: TrackedMessageEnvelope = { __synctestMsg: true, payload: message };
      if (transfer !== undefined) {
        endpoint.postMessage(envelope, transfer);
      } else {
        endpoint.postMessage(envelope);
      }
    },
    onMessage(listener: (data: unknown) => void): () => void {
      listeners.add(listener);
      return (): void => {
        listeners.delete(listener);
      };
    },
    close(): void {
      endpoint.removeEventListener("message", onEvent);
      listeners.clear();
      while (pendingDeliveries.length > 0) {
        const release = pendingDeliveries.shift();
        release?.();
      }
    },
  };
}

/** A MessageChannel pair whose ports are both tracked by a synctest bubble. */
export interface TrackedChannelPair {
  readonly port1: TrackedEndpoint;
  readonly port2: TrackedEndpoint;
  close(): void;
}

/**
 * Wraps both ports of a MessageChannel, tracking cross-port messages in-flight.
 */
export function trackChannel(
  channel: { readonly port1: MessagePort; readonly port2: MessagePort },
  tracker: BubbleTracker,
): TrackedChannelPair {
  const pendingFrom1: (() => void)[] = [];
  const pendingFrom2: (() => void)[] = [];

  const wrapPort = (
    sendPort: MessagePort,
    recvPort: MessagePort,
    outboundQueue: (() => void)[],
    inboundQueue: (() => void)[],
  ): TrackedEndpoint => {
    const listeners: Set<(data: unknown) => void> = new Set();
    const onEvent = (event: MessageEvent<unknown>): void => {
      const data = isTrackedEnvelope(event.data) ? event.data.payload : event.data;
      const release = inboundQueue.shift();
      for (const listener of [...listeners]) {
        listener(data);
      }
      if (release !== undefined) {
        queueMicrotask(release);
      }
    };
    recvPort.addEventListener("message", onEvent);
    recvPort.start();

    return {
      postMessage(message: unknown, transfer?: Transferable[]): void {
        const done = tracker.beginWork();
        outboundQueue.push(done);
        const envelope: TrackedMessageEnvelope = { __synctestMsg: true, payload: message };
        if (transfer !== undefined) {
          sendPort.postMessage(envelope, transfer);
        } else {
          sendPort.postMessage(envelope);
        }
      },
      onMessage(listener: (data: unknown) => void): () => void {
        listeners.add(listener);
        return (): void => {
          listeners.delete(listener);
        };
      },
      close(): void {
        recvPort.removeEventListener("message", onEvent);
        listeners.clear();
        sendPort.close();
        recvPort.close();
        while (outboundQueue.length > 0) {
          outboundQueue.shift()?.();
        }
      },
    };
  };

  const port1 = wrapPort(channel.port1, channel.port1, pendingFrom1, pendingFrom2);
  const port2 = wrapPort(channel.port2, channel.port2, pendingFrom2, pendingFrom1);

  return {
    port1,
    port2,
    close(): void {
      port1.close();
      port2.close();
    },
  };
}

interface RpcRequest {
  readonly __synctestRpc: "req";
  readonly id: number;
  readonly method: string;
  readonly payload: unknown;
}

type RpcResponse =
  | {
    readonly __synctestRpc: "res";
    readonly id: number;
    readonly ok: true;
    readonly value: unknown;
  }
  | {
    readonly __synctestRpc: "res";
    readonly id: number;
    readonly ok: false;
    readonly name: string;
    readonly message: string;
  };

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null;
}

function isRpcRequest(data: unknown): data is RpcRequest {
  return (
    isRecord(data) &&
    data["__synctestRpc"] === "req" &&
    typeof data["id"] === "number" &&
    typeof data["method"] === "string"
  );
}

function isRpcResponse(data: unknown): data is RpcResponse {
  return (
    isRecord(data) &&
    data["__synctestRpc"] === "res" &&
    typeof data["id"] === "number" &&
    typeof data["ok"] === "boolean"
  );
}

/** Handlers exposed by a worker endpoint. */
export type RpcHandlers = Readonly<Record<string, (payload: unknown) => unknown | Promise<unknown>>>;

/** Client handle for calling into a worker while keeping the bubble aware of in-flight calls. */
export interface TrackedWorker {
  call<TRes = unknown>(method: string, payload?: unknown, transfer?: Transferable[]): Promise<TRes>;
  close(): void;
}

interface PendingCall {
  readonly resolve: (value: unknown) => void;
  readonly reject: (reason: Error) => void;
  readonly done: () => void;
}

/**
 * Creates a tracked RPC client over a MessageEndpoint. Each call marks work in
 * flight on `tracker` until the response arrives and the promise settles.
 */
export function createTrackedWorker(endpoint: MessageEndpoint, tracker: BubbleTracker): TrackedWorker {
  let nextId = 1;
  let closed = false;
  const pending: Map<number, PendingCall> = new Map();

  const onMessage = (event: MessageEvent<unknown>): void => {
    const data = event.data;
    if (!isRpcResponse(data)) {
      return;
    }
    const entry = pending.get(data.id);
    if (entry === undefined) {
      return;
    }
    pending.delete(data.id);
    try {
      if (data.ok) {
        entry.resolve(data.value);
      } else {
        entry.reject(new WorkerRpcError(data.message, data.name));
      }
    } finally {
      queueMicrotask(entry.done);
    }
  };

  endpoint.addEventListener("message", onMessage);

  return {
    call<TRes = unknown>(
      method: string,
      payload?: unknown,
      transfer?: Transferable[],
    ): Promise<TRes> {
      if (closed) {
        return Promise.reject(new WorkerRpcError("worker client is closed"));
      }
      const id = nextId++;
      const done = tracker.beginWork();
      return new Promise<TRes>((resolve, reject) => {
        pending.set(id, {
          resolve: (value: unknown): void => resolve(value as TRes),
          reject,
          done,
        });
        const request: RpcRequest = {
          __synctestRpc: "req",
          id,
          method,
          payload,
        };
        try {
          if (transfer !== undefined) {
            endpoint.postMessage(request, transfer);
          } else {
            endpoint.postMessage(request);
          }
        } catch (e) {
          pending.delete(id);
          done();
          reject(new WorkerRpcError(`failed to post RPC request for ${method}`, "Error", { cause: e }));
        }
      });
    },
    close(): void {
      if (closed) {
        return;
      }
      closed = true;
      endpoint.removeEventListener("message", onMessage);
      for (const [id, entry] of pending.entries()) {
        pending.delete(id);
        entry.reject(new WorkerRpcError("worker closed before response arrived"));
        entry.done();
      }
    },
  };
}

/**
 * Registers RPC handlers on a worker or MessagePort endpoint. Returns a
 * cleanup function that removes the listener.
 */
export function exposeWorker(scope: MessageEndpoint, handlers: RpcHandlers): () => void {
  const onMessage = (event: MessageEvent<unknown>): void => {
    const data = event.data;
    if (!isRpcRequest(data)) {
      return;
    }
    const handler = handlers[data.method];
    if (handler === undefined) {
      const response: RpcResponse = {
        __synctestRpc: "res",
        id: data.id,
        ok: false,
        name: "ReferenceError",
        message: `unknown worker method: ${data.method}`,
      };
      scope.postMessage(response);
      return;
    }
    Promise.resolve()
      .then(() => handler(data.payload))
      .then(
        (value: unknown) => {
          const response: RpcResponse = {
            __synctestRpc: "res",
            id: data.id,
            ok: true,
            value,
          };
          scope.postMessage(response);
        },
        (err: unknown) => {
          const name = err instanceof Error ? err.name : "Error";
          const message = err instanceof Error ? err.message : String(err);
          const response: RpcResponse = {
            __synctestRpc: "res",
            id: data.id,
            ok: false,
            name,
            message,
          };
          scope.postMessage(response);
        },
      );
  };

  scope.addEventListener("message", onMessage);
  return (): void => {
    scope.removeEventListener("message", onMessage);
  };
}
