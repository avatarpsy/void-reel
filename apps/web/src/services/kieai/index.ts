/**
 * KieAI service — public API
 *
 * Usage:
 *   import { createImageTask, pollTask, KieAIError } from "@/services/kieai";
 *
 * No file upload: user files never go to Kie's temp storage.
 *
 * Requires the KieAI API key to be stored in secure-storage under the id
 * "kieai-api-key" and the session to be unlocked.
 */

export { KIEAI_API_BASE_URL, KIEAI_SECRET_ID } from "./client";

export type { KieAIResponse } from "./types";

export { KieAIError } from "./types";

export {
  IMAGE_MODELS,
  createImageTask,
  pollTask,
  pollTaskOnce,
  getResultUrl,
} from "./image-generation";

export type {
  ImageModelId,
  ImageModelInput,
  SeedreamInput,
  ZImageInput,
  NanoBanana2Input,
  Flux2Input,
  GrokInput,
  QwenInput,
  TaskRecord,
  TaskState,
} from "./image-generation";
