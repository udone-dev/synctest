self.onmessage = (e: MessageEvent<string>): void => {
  if (e.data === "arm") {
    setTimeout(() => {
      self.postMessage("should-not-fire");
    }, 2000);
    return;
  }
  if (e.data === "close") {
    self.close();
  }
};
