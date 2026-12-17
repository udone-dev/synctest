self.onmessage = (e: MessageEvent<{ readonly id: number; readonly delay: number }>): void => {
  const child = new Worker(new URL("./echo_worker.ts", import.meta.url), { type: "module" });
  child.onmessage = (ce: MessageEvent<unknown>) => {
    self.postMessage(ce.data);
    child.terminate();
  };
  child.postMessage(e.data);
};
