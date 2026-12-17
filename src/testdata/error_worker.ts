self.onmessage = (): void => {
  setTimeout(() => {
    throw new Error("worker boom");
  }, 500);
};
