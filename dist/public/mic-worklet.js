// EchoLink microphone tap: forwards 128-sample blocks to the main thread.
class EchoLinkMic extends AudioWorkletProcessor {
  process(inputs, outputs) {
    const input = inputs[0];
    if (input && input[0] && input[0].length) {
      this.port.postMessage(input[0].slice(0));
    }
    const out = outputs[0];
    if (out && out[0]) out[0].fill(0);
    return true;
  }
}
registerProcessor('echolink-mic', EchoLinkMic);
