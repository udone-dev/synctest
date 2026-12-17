interface EchoRequest {
  readonly id: number;
  readonly delay: number;
}

self.onmessage = (e: MessageEvent<EchoRequest>): void => {
  const msg = e.data;
  setTimeout(() => {
    self.postMessage({ id: msg.id, at: Date.now(), perf: performance.now() });
  }, msg.delay);
};
