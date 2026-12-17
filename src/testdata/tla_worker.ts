export {};

await new Promise<void>((resolve) => {
  setTimeout(resolve, 1000);
});
self.postMessage({ readyAt: performance.now() });
