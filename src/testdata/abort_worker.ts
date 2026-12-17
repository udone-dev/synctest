self.onmessage = (): void => {
  const sig = AbortSignal.timeout(2500);
  sig.addEventListener("abort", () => {
    self.postMessage({ aborted: true, at: performance.now() });
  });
};
