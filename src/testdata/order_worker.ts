type OrderMsg =
  | { readonly type: "start"; readonly port: MessagePort }
  | { readonly type: "relay"; readonly port: MessagePort };

self.onmessage = (e: MessageEvent<OrderMsg>): void => {
  if (e.data.type === "start") {
    const port = e.data.port;
    setTimeout(() => {
      port.postMessage("ping");
    }, 100);
    return;
  }
  if (e.data.type === "relay") {
    e.data.port.onmessage = () => {
      setTimeout(() => {
        self.postMessage({ at: performance.now() });
      }, 50);
    };
  }
};
