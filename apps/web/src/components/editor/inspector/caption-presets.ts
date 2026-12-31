/**
 * Caption style presets + position stops — shared by the Inspector's
 * CaptionStylePanel and the agent's `caption-style` surface, so a preset the
 * agent applies is exactly the one the user's button applies.
 */
import type { TextStyle, FontWeight } from "@openreel/core";

export interface CaptionPreset {
  id: string;
  name: string;
  /** fontSize as a fraction of comp height (viral captions ≈ 5–8%). */
  heightRatio: number;
  /** normalized vertical position (0 = top, 1 = bottom). */
  positionY: number;
  /** stroke width as a fraction of fontSize (0 = no outline). */
  strokeRatio: number;
  /** active-word colour for the kinetic word highlight. */
  highlightColor: string;
  style: Partial<TextStyle>;
  /** Shown whole, with no word moving. */
  still?: true;
  /** An older look: a saved method that names it keeps it, the panel no longer offers it. ("Clean" was drawn anew under
   *  its own name. Captions already in a video keep their full style, whatever their look was called.) */
  older?: true;
}

/** White words that hold on bright and dark footage by a soft, wide shadow, with no outline. */
const SOFT = {
  color: "#FFFFFF",
  backgroundColor: "transparent",
  strokeColor: "#000000",
  textAlign: "center",
  shadowColor: "rgba(0,0,0,0.95)",
  shadowBlur: 24,
  shadowOffsetX: 0,
  shadowOffsetY: 3,
  evenShadow: true,
  boxRadius: 0,
} as const;

/** The older looks are drawn as they always were, also on a caption that had a newer one. */
const AS_BEFORE = { evenShadow: false, boxRadius: 0 } as const;

/** What a video gets when nobody has said otherwise. */
export const DEFAULT_CAPTION_LOOK = "clean";

export const CAPTION_PRESETS: CaptionPreset[] = [
  {
    id: "clean", name: "Clean", heightRatio: 0.052, positionY: 0.72, strokeRatio: 0, highlightColor: "#FFFFFF",
    style: { ...SOFT, fontFamily: "DM Sans", fontWeight: 700 },
  },
  {
    id: "bold", name: "Bold", heightRatio: 0.0625, positionY: 0.72, strokeRatio: 0, highlightColor: "#FFD84D",
    style: { ...SOFT, fontFamily: "Outfit", fontWeight: 800 },
  },
  {
    id: "story", name: "Story", heightRatio: 0.06, positionY: 0.72, strokeRatio: 0, highlightColor: "#FFF6E6",
    style: { ...SOFT, fontFamily: "DM Serif Display", fontWeight: "normal", color: "#FFF6E6" },
  },
  {
    id: "boxed", name: "Boxed", heightRatio: 0.042, positionY: 0.72, strokeRatio: 0, highlightColor: "#FFD84D",
    style: { ...SOFT, fontFamily: "DM Sans", fontWeight: 600, backgroundColor: "rgba(12,14,18,0.78)", boxRadius: 0.32, shadowColor: "transparent", shadowBlur: 0, shadowOffsetY: 0 },
  },
  {
    id: "quiet", name: "Quiet", heightRatio: 0.034, positionY: 0.76, strokeRatio: 0, highlightColor: "#FFFFFF", still: true,
    style: { ...SOFT, fontFamily: "DM Sans", fontWeight: 600, shadowBlur: 16, shadowOffsetY: 2 },
  },
  {
    id: "kinetic",
    older: true,
    name: "Kinetic",
    heightRatio: 0.072,
    positionY: 0.8,
    strokeRatio: 0.09,
    highlightColor: "#FFE600",
    style: {
      ...AS_BEFORE,
      fontFamily: "Anton",
      fontWeight: "normal" as FontWeight,
      color: "#FFFFFF",
      backgroundColor: "transparent",
      strokeColor: "#000000",
      textAlign: "center",
      shadowColor: "rgba(0,0,0,0.9)",
      shadowBlur: 18,
      shadowOffsetX: 0,
      shadowOffsetY: 6,
    },
  },
  {
    id: "boldbox",
    older: true,
    name: "Bold Box",
    heightRatio: 0.055,
    positionY: 0.85,
    strokeRatio: 0,
    highlightColor: "#FFE600",
    style: {
      ...AS_BEFORE,
      fontFamily: "Archivo Black",
      fontWeight: "bold" as FontWeight,
      color: "#FFFFFF",
      backgroundColor: "rgba(0,0,0,0.82)",
      strokeColor: "#000000",
      textAlign: "center",
      shadowColor: "transparent",
      shadowBlur: 0,
      shadowOffsetX: 0,
      shadowOffsetY: 0,
    },
  },
  {
    id: "pop",
    older: true,
    name: "Pop",
    heightRatio: 0.08,
    // Clear of a face and of a phone app's buttons.
    positionY: 0.75,
    strokeRatio: 0.12,
    // A red light enough to read on dark footage; the outline holds it on bright.
    highlightColor: "#FF7A66",
    style: {
      ...AS_BEFORE,
      fontFamily: "Bebas Neue",
      fontWeight: "normal" as FontWeight,
      color: "#FFFFFF",
      backgroundColor: "transparent",
      strokeColor: "#000000",
      textAlign: "center",
      shadowColor: "rgba(0,0,0,0.9)",
      shadowBlur: 14,
      shadowOffsetX: 0,
      shadowOffsetY: 4,
    },
  },
  {
    id: "minimal",
    older: true,
    name: "Minimal",
    heightRatio: 0.042,
    positionY: 0.88,
    // White words on a white page need an edge.
    strokeRatio: 0.1,
    highlightColor: "#FFE600",
    style: {
      ...AS_BEFORE,
      fontFamily: "Inter",
      fontWeight: "bold" as FontWeight,
      color: "#FFFFFF",
      backgroundColor: "transparent",
      strokeColor: "#000000",
      textAlign: "center",
      shadowColor: "rgba(0,0,0,0.8)",
      shadowBlur: 6,
      shadowOffsetX: 0,
      shadowOffsetY: 2,
    },
  },
];

export const CAPTION_POSITION_OPTIONS: { id: string; label: string; y: number }[] = [
  { id: "top", label: "Top", y: 0.14 },
  { id: "middle", label: "Middle", y: 0.5 },
  { id: "bottom", label: "Bottom", y: 0.85 },
];
