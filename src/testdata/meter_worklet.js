class MeterProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.last = null;
  }
  process(inputs) {
    const ch = inputs[0]?.[0];
    const value = ch && ch.length > 0 ? ch[0] : 0;
    if (value !== this.last) {
      this.last = value;
      this.port.postMessage({ value, currentTime });
    }
    return true;
  }
}

registerProcessor("meter-processor", MeterProcessor);
