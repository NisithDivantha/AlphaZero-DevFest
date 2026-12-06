declare module '@jitsi/rnnoise-wasm/dist/rnnoise-sync' {
  export interface RnnoiseWasmModule {
    HEAPF32: Float32Array;
    _malloc(size: number): number;
    _free(ptr: number): void;
    _rnnoise_create(): number;
    _rnnoise_destroy(state: number): void;
    _rnnoise_process_frame(state: number, outPtr: number, inPtr: number): number;
  }

  export default function createRNNWasmModuleSync(): RnnoiseWasmModule;
}
