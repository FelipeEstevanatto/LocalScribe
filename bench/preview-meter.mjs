/** Route the editor's real Web Audio output through a meter in the test page. */
export function installPreviewMeter(page) {
  return page.addInitScript(() => {
    const native = AudioNode.prototype.connect;
    const byDestination = new WeakMap();
    const meters = [];
    AudioNode.prototype.connect = function (destination, ...args) {
      if (!(destination instanceof AudioDestinationNode) || !(destination.context instanceof AudioContext)) {
        return native.call(this, destination, ...args);
      }
      let tap = byDestination.get(destination);
      if (!tap) {
        tap = destination.context.createAnalyser();
        tap.fftSize = 256;
        byDestination.set(destination, tap);
        meters.push(tap);
        native.call(tap, destination);
      }
      return native.call(this, tap, ...args);
    };
    const pcm = new Float32Array(256);
    window.previewAudioPeak = () => {
      let peak = 0;
      for (const meter of meters) {
        meter.getFloatTimeDomainData(pcm);
        for (const value of pcm) peak = Math.max(peak, Math.abs(value));
      }
      return peak;
    };
  });
}
