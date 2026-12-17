self.onmessage = (): void => {
  self.postMessage({
    search: self.location.search,
    href: self.location.href,
  });
};
