interface SharedScope {
  onconnect: ((ev: MessageEvent) => void) | null;
}

(self as unknown as SharedScope).onconnect = (e: MessageEvent): void => {
  const port = e.ports[0];
  port.onmessage = (msg: MessageEvent<string>): void => {
    setTimeout(() => {
      port.postMessage({ shared: true, got: msg.data, at: performance.now() });
    }, 1500);
  };
};
