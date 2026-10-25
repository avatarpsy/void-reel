/**
 * KieAI API — shared types (generation API, https://api.kie.ai).
 */

// ─── Common response wrapper ────────────────────────────────────────────────

export interface KieAIResponse<T> {
  readonly success: boolean;
  readonly code: number;
  readonly msg: string;
  readonly data: T;
}

// ─── Error ───────────────────────────────────────────────────────────────────

export class KieAIError extends Error {
  readonly code: number;
  readonly msg: string;

  constructor(code: number, msg: string) {
    super(`KieAI error ${code}: ${msg}`);
    this.name = "KieAIError";
    this.code = code;
    this.msg = msg;
  }
}
