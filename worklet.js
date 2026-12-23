// On the audio thread: hands the mic's sound to the page in small blocks.
const BLOCK = 512;

class MicTap extends AudioWorkletProcessor {
  constructor() {
    super();
    this.block = new Float32Array(BLOCK);
    this.at = 0;
  }

  process(inputs) {
    const input = inputs[0] && inputs[0][0];
    if (!input) return true;
    for (const v of input) {
      this.block[this.at++] = v;
      if (this.at === BLOCK) {
        this.port.postMessage(this.block, [this.block.buffer]);
        this.block = new Float32Array(BLOCK);
        this.at = 0;
      }
    }
    return true;
  }
}

registerProcessor('mic-tap', MicTap);
