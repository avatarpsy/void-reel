import { initWasmFFT, isWasmFFTAvailable } from "./fft";
import { initWasmWav, isWasmWavAvailable } from "./wav";

export { WasmFFT, getWasmFFT, preloadWasmFFT, initWasmFFT, isWasmFFTAvailable } from "./fft";
export { WavEncoder, getWavEncoder, preloadWasmWav, initWasmWav, isWasmWavAvailable } from "./wav";

export type WasmModuleStatus = {
  fft: "loading" | "ready" | "unavailable";
  wav: "loading" | "ready" | "unavailable";
};

export function getWasmModuleStatus(): WasmModuleStatus {
  return {
    fft: isWasmFFTAvailable() ? "ready" : "unavailable",
    wav: isWasmWavAvailable() ? "ready" : "unavailable",
  };
}

export async function preloadAllWasmModules(): Promise<WasmModuleStatus> {
  const results = await Promise.allSettled([
    initWasmFFT(),
    initWasmWav(),
  ]);

  return {
    fft: results[0].status === "fulfilled" && results[0].value ? "ready" : "unavailable",
    wav: results[1].status === "fulfilled" && results[1].value ? "ready" : "unavailable",
  };
}

export function isWebAssemblySupported(): boolean {
  return typeof WebAssembly !== "undefined" && typeof WebAssembly.instantiate === "function";
}
