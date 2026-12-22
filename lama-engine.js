// Drop ort.min.js into /lib/ and lama_fp32.onnx into /models/ to enable local AI texture synthesis.
window.LamaEngine = {
  session: null,
  async init() {
    if (this.session) return true;
    if (typeof ort === "undefined") {
      throw new Error("ort.min.js not found in /lib/. Using built-in Canvas Inpainting.");
    }
    this.session = await ort.InferenceSession.create(
      chrome.runtime.getURL("models/lama_fp32.onnx"),
      { executionProviders: ["webgpu", "wasm"] }
    );
    return true;
  }
};
