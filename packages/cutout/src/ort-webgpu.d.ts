/** The part of onnxruntime-web used here; its package does not give types for this entry. */
declare module "onnxruntime-web/webgpu" {
  export class Tensor {
    constructor(type: "float32", data: Float32Array, dims: number[]);
    getData(): Promise<unknown>;
    dispose(): void;
  }
  export interface InferenceSession {
    run(input: Record<string, Tensor>): Promise<Record<string, Tensor>>;
  }
  export const InferenceSession: {
    create(model: ArrayBuffer, options: { executionProviders: string[] }): Promise<InferenceSession>;
  };
  export const env: { logLevel: string; wasm: { numThreads: number }; webgpu: { powerPreference: string } };
}
