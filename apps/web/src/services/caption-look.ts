/**
 * HOW THIS VIDEO'S CAPTIONS LOOK AND HOW LOUD IT IS, as kept with the video (`video_route`, written by the website when
 * the video is agreed), so the file a phone makes, the one a computer makes and the open editor all show the same.
 *
 *   caption_style   its look, and what the person changed about it (their "How my videos look" file, or their words)
 *   caption_color   the avatar's own highlight colour, used when they chose none
 *   loudness        the finished file's loudness, LUFS
 *
 * A project started from the person's own clip has no `video_route` (that is a video agreed on a card): the same three
 * are kept in its `video_look`. Without them such a video got the old large captions, over the speaker's mouth.
 *
 * A video saved before looks existed has no `caption_style`: it keeps the captions it was made with.
 */
import type { Project, TextStyle } from "@openreel/core";
import { CAPTION_PRESETS, DEFAULT_CAPTION_LOOK } from "../components/editor/inspector/caption-presets";
import { ALL_FONTS } from "../components/editor/inspector/font-catalog";

export interface CaptionLook {
  /** The look's own name, or "older" for a video made before looks existed. */
  id: string;
  style: TextStyle;
  y: number;
  highlight: string;
  /** Word by word, as spoken; false: shown whole. */
  words: boolean;
  /** Words shown at a time. */
  wordsEach: number;
  /** Written in capitals; false: as they were said. */
  capitals: boolean;
}

const SIZES: Record<string, number> = { small: 0.8, normal: 1, large: 1.2 };
const PLACES: Record<string, number> = { top: 0.16, middle: 0.5, bottom: 0.82 };
const WEIGHTS = [400, 500, 600, 700, 800, 900];

const hex = (v: unknown) => (/^#[0-9A-Fa-f]{6}$/.test(String(v ?? "")) ? String(v) : undefined);
const base = { fontStyle: "normal", textAlign: "center", verticalAlign: "middle", letterSpacing: 0 } as const;

/** Captions as they were before looks: large Anton, or small Inter when the video's method asked for quiet ones. */
function olderLook(quiet: boolean, color: string, height: number): CaptionLook {
  const fontSize = Math.round(height * (quiet ? 0.032 : 0.072));
  return {
    id: "older", y: 0.85, highlight: color, words: !quiet, wordsEach: quiet ? 6 : 4, capitals: !quiet,
    style: {
      ...base, fontFamily: quiet ? "Inter" : "Anton", fontSize, fontWeight: "bold", color: "#FFFFFF",
      backgroundColor: "transparent", lineHeight: 1.2, strokeColor: "#000000",
      strokeWidth: quiet ? 0 : Math.max(4, Math.round(fontSize * 0.09)),
      shadowColor: "rgba(0,0,0,0.9)", shadowBlur: Math.round(fontSize * (quiet ? 0.3 : 0.18)),
      shadowOffsetX: 0, shadowOffsetY: Math.round(fontSize * 0.06),
    },
  };
}

const lookKept = (sceneList: Record<string, unknown> | null | undefined) =>
  (sceneList?.video_route ?? sceneList?.video_look ?? {}) as Record<string, unknown>;

/** The same, kept with the open project, so a caption added later looks like the rest. */
export function captionSettingsOf(sceneList: Record<string, unknown> | null | undefined): Pick<Project["settings"], "captions"> {
  const { caption_style, caption_color } = lookKept(sceneList);
  return caption_style && typeof caption_style === "object" ? { captions: { caption_style, caption_color } } : {};
}

export function captionLookOf(sceneList: Record<string, unknown> | null | undefined, height: number): CaptionLook {
  const route = lookKept(sceneList);
  const brand = hex(route.caption_color);
  const saved = route.caption_style as Record<string, unknown> | null | undefined;
  if (!saved || typeof saved !== "object") return olderLook(route.caption_look === "quiet", brand ?? "#FFE600", height);

  const preset = CAPTION_PRESETS.find((p) => p.id === saved.look) ?? CAPTION_PRESETS.find((p) => p.id === DEFAULT_CAPTION_LOOK)!;
  const font = ALL_FONTS.find((f) => f.toLowerCase() === String(saved.font ?? "").trim().toLowerCase());
  const weight = WEIGHTS.find((w) => w === saved.weight);
  const color = hex(saved.color);
  const fontSize = Math.round(height * preset.heightRatio * (SIZES[String(saved.size)] ?? 1));
  // Their colour, else the avatar's; a look whose spoken word is the colour of the rest follows a colour they gave the words.
  const plain = preset.highlightColor === preset.style.color;
  const words = saved.moving === undefined ? !preset.still : saved.moving === true;
  return {
    id: preset.id,
    wordsEach: words ? 4 : 6,
    capitals: saved.capitals === true,
    y: PLACES[String(saved.place)] ?? preset.positionY,
    highlight: hex(saved.highlight) ?? brand ?? (plain && color ? color : preset.highlightColor),
    words,
    style: {
      ...base, lineHeight: 1.16, fontWeight: "bold", color: "#FFFFFF", fontFamily: "DM Sans", ...preset.style,
      ...(font ? { fontFamily: font } : {}), ...(weight ? { fontWeight: weight as TextStyle["fontWeight"] } : {}),
      ...(color ? { color } : {}),
      fontSize, strokeWidth: Math.round(fontSize * preset.strokeRatio),
    },
  };
}

/** The loudness the finished file is brought to; undefined for a video that says none (it is left as mixed). */
export function loudnessOf(sceneList: Record<string, unknown> | null | undefined): Pick<Project["settings"], "loudness"> {
  const v = Number(lookKept(sceneList).loudness);
  return Number.isFinite(v) && v <= -10 && v >= -30 ? { loudness: v } : {};
}
