interface InitMessage {
  readonly type: "init";
  readonly port: MessagePort;
  readonly start: boolean;
  readonly rounds: number;
}

interface PingMessage {
  readonly left: number;
}

let peer: MessagePort | null = null;

self.onmessage = (e: MessageEvent<InitMessage>): void => {
  if (e.data.type !== "init") return;
  peer = e.data.port;
  peer.onmessage = (pe: MessageEvent<PingMessage>): void => {
    if (pe.data.left <= 0) {
      self.postMessage({ done: true, at: Date.now() });
      return;
    }
    setTimeout(() => {
      peer?.postMessage({ left: pe.data.left - 1 });
    }, 1000);
  };
  if (e.data.start) {
    setTimeout(() => {
      peer?.postMessage({ left: e.data.rounds - 1 });
    }, 1000);
  }
};
