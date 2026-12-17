self.onmessage = function (e) {
  setTimeout(function () {
    self.postMessage({ classic: true, got: e.data, at: Date.now() });
  }, 2000);
};
