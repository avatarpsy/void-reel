import type {
  Transform,
  Keyframe,
  EasingType,
  CaptionAnimationStyle,
} from "../types/timeline";
import type { EmphasisAnimation } from "../graphics/types";

export interface TextClip {
  readonly id: string;
  readonly trackId: string;
  readonly startTime: number;
  readonly duration: number;
  readonly text: string;
  readonly style: TextStyle;
  readonly transform: Transform;
  readonly animation?: TextAnimation;
  readonly keyframes: Keyframe[];
  readonly blendMode?: import("../video/types").BlendMode;
  readonly blendOpacity?: number;
  readonly emphasisAnimation?: EmphasisAnimation;
  readonly pin?: import("../types/timeline").Pin;
  readonly particles?: readonly import("../effects/particle-types").ParticleEffect[];
  /**
   * Kinetic-caption word timing (seconds, RELATIVE to this clip's start). When
   * present (and `captionHighlight !== false`) the renderer draws the phrase
   * word-by-word with the spoken word highlighted + scaled, in sync with audio.
   * Only set on caption clips. Renders identically in preview and export
   * because both pass clip-local time.
   */
  readonly captionWords?: readonly CaptionWord[];
  /** Toggle the kinetic word highlight on a caption (default true when words exist). */
  readonly captionHighlight?: boolean;
  /** Active-word colour for the kinetic highlight (default "#FFE600"). */
  readonly captionHighlightColor?: string;
  /** Which kinetic animation to draw (default "word-highlight"). */
  readonly captionAnimation?: CaptionAnimationStyle;
  /** A phrase too long for its size takes two lines instead of being drawn smaller. Set when a size is asked for. */
  readonly captionWrap?: boolean;
  /**
   * The media clip this caption belongs to (its narration or scene clip).
   * Removing that clip removes this caption; moving or trimming it carries the
   * caption along. Absent = timeline-anchored (typed lyrics, titles, end card):
   * no clip edit ever moves or deletes it. See `caption-ownership.ts`.
   */
  readonly linkedClipId?: string;
}

export interface CaptionWord {
  readonly text: string;
  /** seconds, relative to the clip's start */
  readonly start: number;
  /** seconds, relative to the clip's start */
  readonly end: number;
}

export interface TextStyle {
  readonly fontFamily: string;
  readonly fontSize: number;
  readonly fontWeight: FontWeight;
  readonly fontStyle: "normal" | "italic";
  readonly color: string;
  readonly backgroundColor?: string;
  /** Round corners of the box, as a share of the font size. */
  readonly boxRadius?: number;
  /** A caption's words are drawn over every shadow, so none darkens the word beside it. */
  readonly evenShadow?: boolean;
  readonly strokeColor?: string;
  readonly strokeWidth?: number;
  readonly shadowColor?: string;
  readonly shadowBlur?: number;
  readonly shadowOffsetX?: number;
  readonly shadowOffsetY?: number;
  readonly textAlign: TextAlign;
  readonly verticalAlign: VerticalAlign;
  readonly lineHeight: number;
  readonly letterSpacing: number;
  readonly textDecoration?: TextDecoration;
}

export type FontWeight =
  | 100
  | 200
  | 300
  | 400
  | 500
  | 600
  | 700
  | 800
  | 900
  | "normal"
  | "bold";

export type TextAlign = "left" | "center" | "right" | "justify";

export type VerticalAlign = "top" | "middle" | "bottom";

export type TextDecoration = "none" | "underline" | "line-through" | "overline";

export interface TextAnimation {
  readonly preset: TextAnimationPreset;
  readonly params: TextAnimationParams;
  readonly inDuration: number;
  readonly outDuration: number;
  readonly stagger?: number; // Delay between characters/words
  readonly unit?: "character" | "word" | "line";
}

export type TextAnimationPreset =
  | "none"
  | "typewriter"
  | "fade"
  | "slide-left"
  | "slide-right"
  | "slide-up"
  | "slide-down"
  | "scale"
  | "blur"
  | "bounce"
  | "rotate"
  | "wave"
  | "shake"
  | "pop"
  | "glitch"
  | "split"
  | "flip"
  | "word-by-word"
  | "rainbow";

export interface TextAnimationParams {
  /** Which drawing of the animations this one was made with. */
  readonly v?: number;

  // Fade parameters
  readonly fadeOpacity?: { start: number; end: number };

  // Slide parameters
  readonly slideDistance?: number;

  // Scale parameters
  readonly scaleFrom?: number;
  readonly scaleTo?: number;

  // Blur parameters
  readonly blurAmount?: number;

  // Bounce parameters
  readonly bounceHeight?: number;
  readonly bounceCount?: number;

  // Rotate parameters
  readonly rotateAngle?: number;

  // Wave parameters
  readonly waveAmplitude?: number;
  readonly waveFrequency?: number;

  // Shake parameters
  readonly shakeIntensity?: number;
  readonly shakeSpeed?: number;

  // Pop parameters
  readonly popOvershoot?: number;

  // Glitch parameters
  readonly glitchIntensity?: number;
  readonly glitchSpeed?: number;
  readonly splitDirection?: "horizontal" | "vertical";

  // Flip parameters
  readonly flipAxis?: "x" | "y";

  // Rainbow parameters
  readonly rainbowSpeed?: number;

  // Word-by-word parameters
  readonly wordDelay?: number;

  // Easing
  readonly easing?: EasingType;
}

export const DEFAULT_TEXT_STYLE: TextStyle = {
  fontFamily: "Inter",
  fontSize: 48,
  fontWeight: "bold",
  fontStyle: "normal",
  color: "#ffffff",
  textAlign: "center",
  verticalAlign: "middle",
  lineHeight: 1.2,
  letterSpacing: 0,
};

export const DEFAULT_TEXT_TRANSFORM: Transform = {
  position: { x: 0.5, y: 0.5 }, // Normalized 0-1
  scale: { x: 1, y: 1 },
  rotation: 0,
  anchor: { x: 0.5, y: 0.5 },
  opacity: 1,
};

export interface TextRenderResult {
  readonly canvas: HTMLCanvasElement | OffscreenCanvas;
  readonly width: number;
  readonly height: number;
  readonly textMetrics: TextMetrics;
}

export interface TextMetrics {
  readonly width: number;
  readonly height: number;
  readonly lines: TextLineMetrics[];
}

export interface TextLineMetrics {
  readonly text: string;
  readonly width: number;
  readonly height: number;
  readonly baseline: number;
}
