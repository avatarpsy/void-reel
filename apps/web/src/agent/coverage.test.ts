import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ENGINES, MESSAGES, PANELS, SCREENS, STORE_ACTIONS } from "./coverage";
import { SURFACES } from "./inspector-surfaces";
import { validateSurfaceConfig } from "./inspector-surfaces/validate-config";
import { useProjectStore } from "../stores/project-store";

const EDITOR = join(process.cwd(), "src/components/editor");
const CORE = join(process.cwd(), "../../packages/core/src");
const files = (dir: string, end: string) =>
  readdirSync(dir).filter((f) => f.endsWith(end) && !f.includes(".test.")).map((f) => f.slice(0, -end.length));

const HOW = "Give the agent this feature, or write why not, in src/agent/coverage.ts";

/**
 * The coverage list against the code. A failure here is a question, not a
 * chore: a person can now do something, can the agent?
 */
describe("agent coverage", () => {
  const same = (list: Record<string, string>, found: string[]) => {
    expect(found.filter((f) => !(f in list)), `no row. ${HOW}`).toEqual([]);
    expect(Object.keys(list).filter((f) => !found.includes(f)), "a row for something that is gone").toEqual([]);
  };

  it("has a row for every inspector panel", () => same(PANELS, files(join(EDITOR, "inspector"), ".tsx")));

  it("has a row for every other editor screen", () => same(SCREENS, [
    ...files(EDITOR, ".tsx"),
    ...["dialogs", "preview", "settings", "timeline"].flatMap((d) => files(join(EDITOR, d), ".tsx").map((f) => `${d}/${f}`)),
  ]));

  it("has a row for every store action", () => same(STORE_ACTIONS,
    Object.entries(useProjectStore.getState()).filter(([, v]) => typeof v === "function").map(([k]) => k)));

  it("has a row for every engine", () => same(ENGINES, readdirSync(CORE, { withFileTypes: true })
    .filter((d) => d.isDirectory()).flatMap((d) => files(join(CORE, d.name), "-engine.ts")).map((f) => `${f}-engine`)));

  it("has a row for every message", () => same(MESSAGES, [...new Set(
    [...readFileSync(join(process.cwd(), "src/App.tsx"), "utf8").matchAll(/case "voidspace:([a-z-]+)"/g)].map((m) => m[1]))]));

  it("names only surfaces that exist, and says why for the rest", () => {
    for (const [key, value] of [PANELS, SCREENS, STORE_ACTIONS, ENGINES, MESSAGES].flatMap((l) => Object.entries(l))) {
      for (const part of value.split(" + ")) {
        expect(part, key).toMatch(/^(surface:[a-z-]+|tool:[a-z_]+|view|plumbing|none: .{10,})$/);
        if (part.startsWith("surface:")) expect(SURFACES[part.slice(8)], `${key} -> ${part}`).toBeDefined();
      }
    }
  });
});

/**
 * THE PUBLISHED CONTRACT. Skills and saved plans name these. Adding an entry
 * or an optional field is a new line here; renaming or removing one, or making
 * a field required, breaks what is already out there.
 */
const CONTRACT: Record<string, { required: string[]; fields: string[] }> = JSON.parse(
  readFileSync(join(process.cwd(), "src/agent/contract.json"), "utf8"));

const shapeNow = () => Object.fromEntries(Object.values(SURFACES).map((s) => {
  const schema = s.schema as { required?: string[]; properties?: Record<string, unknown> };
  return [s.name, { required: [...(schema.required ?? [])].sort(), fields: Object.keys(schema.properties ?? {}).sort() }];
}).sort(([a], [b]) => (a < b ? -1 : 1)));

describe("published surface contract", () => {
  it("is what contract.json says", () => {
    expect(shapeNow(), "If this is on purpose, write it into src/agent/contract.json").toEqual(CONTRACT);
  });

  it("carries an example in every schema, and the example is valid", () => {
    for (const s of Object.values(SURFACES)) {
      const examples = (s.schema as { examples?: unknown[] }).examples ?? [];
      expect(examples.length, `${s.name}: examples`).toBeGreaterThan(0);
      for (const e of examples) expect(validateSurfaceConfig(s, e), `${s.name}: ${JSON.stringify(e)}`).toBeNull();
    }
  });

  it("refuses a field it does not know, by name", () => {
    for (const s of Object.values(SURFACES)) {
      expect((s.schema as { additionalProperties?: boolean }).additionalProperties, s.name).toBe(false);
      const example = (s.schema as { examples: object[] }).examples[0];
      expect(validateSurfaceConfig(s, { ...example, notAField: 1 }), s.name).toContain("notAField");
    }
  });
});
