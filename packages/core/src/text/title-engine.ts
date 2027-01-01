import { emphasisAt } from "../animation/emphasis";
import type {
  Transform,
  Keyframe,
  CaptionAnimationStyle,
} from "../types/timeline";
import type {
  TextClip,
  TextStyle,
  TextAnimation,
  TextRenderResult,
  TextMetrics,
  TextLineMetrics,
  CaptionWord,
} from "./types";
import { DEFAULT_TEXT_STYLE, DEFAULT_TEXT_TRANSFORM } from "./types";
import { textAnimationEngine, type AnimatedTextState } from "./text-animation";
import { drawTurned } from "../video/picture-draw";
import { renderCaptionWordHighlight, wrapTextToWidth } from "./caption-word-renderer";
import { drawFaded } from "./faded-text";

export interface CreateTextClipOptions {
  id?: string;
  trackId: string;
  startTime: number;
  duration?: number;
  text: string;
  style?: Partial<TextStyle>;
  transform?: Partial<Transform>;
  animation?: TextAnimation;
}

export interface UpdateTextClipOptions {
  text?: string;
  style?: Partial<TextStyle>;
  transform?: Partial<Transform>;
  startTime?: number;
  duration?: number;
  animation?: TextAnimation;
  keyframes?: Keyframe[];
  blendMode?: import("../video/types").BlendMode;
  blendOpacity?: number;
  emphasisAnimation?: import("../graphics/types").EmphasisAnimation;
  /** Owner clip id (see TextClip.linkedClipId); "" unlinks. */
  linkedClipId?: string;
  captionWords?: readonly CaptionWord[];
  captionHighlight?: boolean;
  captionHighlightColor?: string;
  captionAnimation?: CaptionAnimationStyle;
  captionWrap?: boolean;
}

export class TitleEngine {
  private textClips: Map<string, TextClip> = new Map();
  private canvas: HTMLCanvasElement | OffscreenCanvas | null = null;
  private ctx:
    | CanvasRenderingContext2D
    | OffscreenCanvasRenderingContext2D
    | null = null;

  initialize(width: number = 1920, height: number = 1080): void {
    if (typeof OffscreenCanvas !== "undefined") {
      this.canvas = new OffscreenCanvas(width, height);
    } else {
      this.canvas = document.createElement("canvas");
      this.canvas.width = width;
      this.canvas.height = height;
    }
    this.ctx = this.canvas.getContext("2d") as
      | CanvasRenderingContext2D
      | OffscreenCanvasRenderingContext2D;
  }

  createTextClip(options: CreateTextClipOptions): TextClip {
    const id = options.id || this.generateId();

    const style: TextStyle = {
      ...DEFAULT_TEXT_STYLE,
      ...options.style,
    };

    const transform: Transform = {
      ...DEFAULT_TEXT_TRANSFORM,
      ...options.transform,
    };

    const textClip: TextClip = {
      id,
      trackId: options.trackId,
      startTime: options.startTime,
      duration: options.duration ?? 5, // Default 5 seconds
      text: options.text,
      style,
      transform,
      animation: options.animation,
      keyframes: [],
    };

    this.textClips.set(id, textClip);
    return textClip;
  }

  getTextClip(id: string): TextClip | undefined {
    return this.textClips.get(id);
  }

  getAllTextClips(): TextClip[] {
    return Array.from(this.textClips.values());
  }

  getTextClipsForTrack(trackId: string): TextClip[] {
    return Array.from(this.textClips.values()).filter(
      (clip) => clip.trackId === trackId,
    );
  }

  updateTextClip(
    id: string,
    updates: UpdateTextClipOptions,
  ): TextClip | undefined {
    const existing = this.textClips.get(id);
    if (!existing) {
      return undefined;
    }

    const updatedClip: TextClip = {
      ...existing,
      text: updates.text ?? existing.text,
      startTime: updates.startTime ?? existing.startTime,
      duration: updates.duration ?? existing.duration,
      style: updates.style
        ? { ...existing.style, ...updates.style }
        : existing.style,
      transform: updates.transform
        ? { ...existing.transform, ...updates.transform }
        : existing.transform,
      animation: updates.animation ?? existing.animation,
      keyframes: updates.keyframes ?? existing.keyframes,
      blendMode: updates.blendMode ?? existing.blendMode,
      blendOpacity: updates.blendOpacity ?? existing.blendOpacity,
      emphasisAnimation:
        updates.emphasisAnimation ?? existing.emphasisAnimation,
      captionWords: updates.captionWords ?? existing.captionWords,
      captionHighlight: updates.captionHighlight ?? existing.captionHighlight,
      captionHighlightColor:
        updates.captionHighlightColor ?? existing.captionHighlightColor,
      captionAnimation: updates.captionAnimation ?? existing.captionAnimation,
      captionWrap: updates.captionWrap ?? existing.captionWrap,
      linkedClipId:
        updates.linkedClipId === undefined
          ? existing.linkedClipId
          : updates.linkedClipId || undefined,
    };

    this.textClips.set(id, updatedClip);
    return updatedClip;
  }

  updateText(id: string, text: string): TextClip | undefined {
    return this.updateTextClip(id, { text });
  }

  updateStyle(id: string, style: Partial<TextStyle>): TextClip | undefined {
    return this.updateTextClip(id, { style });
  }

  updatePosition(
    id: string,
    position: { x: number; y: number },
  ): TextClip | undefined {
    return this.updateTextClip(id, {
      transform: { position },
    });
  }

  deleteTextClip(id: string): boolean {
    return this.textClips.delete(id);
  }

  addKeyframe(clipId: string, keyframe: Keyframe): TextClip | undefined {
    const clip = this.textClips.get(clipId);
    if (!clip) {
      return undefined;
    }
    const existingIndex = clip.keyframes.findIndex(
      (kf) => kf.time === keyframe.time && kf.property === keyframe.property,
    );

    let newKeyframes: Keyframe[];
    if (existingIndex >= 0) {
      newKeyframes = [...clip.keyframes];
      newKeyframes[existingIndex] = keyframe;
    } else {
      newKeyframes = [...clip.keyframes, keyframe].sort(
        (a, b) => a.time - b.time,
      );
    }

    const updatedClip: TextClip = {
      ...clip,
      keyframes: newKeyframes,
    };

    this.textClips.set(clipId, updatedClip);
    return updatedClip;
  }

  removeKeyframe(clipId: string, keyframeId: string): TextClip | undefined {
    const clip = this.textClips.get(clipId);
    if (!clip) {
      return undefined;
    }

    const updatedClip: TextClip = {
      ...clip,
      keyframes: clip.keyframes.filter((kf) => kf.id !== keyframeId),
    };

    this.textClips.set(clipId, updatedClip);
    return updatedClip;
  }

  renderText(
    clip: TextClip,
    width: number,
    height: number,
    time: number = 0,
  ): TextRenderResult {
    let canvas: HTMLCanvasElement | OffscreenCanvas;
    let ctx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D;

    if (typeof OffscreenCanvas !== "undefined") {
      canvas = new OffscreenCanvas(width, height);
    } else {
      canvas = document.createElement("canvas");
      canvas.width = width;
      canvas.height = height;
    }
    ctx = canvas.getContext("2d") as
      | CanvasRenderingContext2D
      | OffscreenCanvasRenderingContext2D;

    ctx.clearRect(0, 0, width, height);

    const textMetrics = this.drawText(ctx, clip, width, height, time);
    return { canvas, width, height, textMetrics };
  }

  /**
   * Draws a text clip straight into an existing context, laid out for a
   * `width` x `height` frame. `renderText` is this onto a fresh transparent
   * canvas; export calls it on its compositing canvas instead, so a frame with
   * a caption no longer allocates, clears and copies a full-frame canvas per
   * caption (8 MB per caption per frame at 1080p).
   */
  drawText(
    ctx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D,
    clip: TextClip,
    width: number,
    height: number,
    time: number = 0,
  ): TextMetrics {
    // A throw half way must not leave this title's move and fade on the
    // canvas: everything drawn after it would land off screen.
    ctx.save();
    try {
      return this.paintText(ctx, clip, width, height, time);
    } finally {
      ctx.restore();
    }
  }

  private paintText(
    ctx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D,
    clip: TextClip,
    width: number,
    height: number,
    time: number,
  ): TextMetrics {
    const animatedState = textAnimationEngine.getAnimatedState(clip, time, { width, height });
    let { opacity, transform } = animatedState;
    const { style, visibleText } = animatedState;

    if (clip.emphasisAnimation && clip.emphasisAnimation.type !== "none") {
      const emphasisState = emphasisAt(
        clip.emphasisAnimation,
        time,
      );
      opacity = opacity * emphasisState.opacity;
      transform = {
        ...transform,
        scale: {
          x: transform.scale.x * emphasisState.scale * emphasisState.scaleX,
          y: transform.scale.y * emphasisState.scale * emphasisState.scaleY,
        },
        position: {
          x: transform.position.x + emphasisState.offsetX,
          y: transform.position.y + emphasisState.offsetY,
        },
        rotation: transform.rotation + emphasisState.rotation,
      };
    }

    if (opacity <= 0 || visibleText.length === 0) {
      return this.measureText("", clip.style, width);
    }
    drawTurned(ctx, transform, width, height, (to, pose) =>
      drawFaded(to, opacity, clip.style.shadowColor, (on) =>
        this.paintPosed(on, clip, width, height, time, { ...animatedState, transform: pose })));
    return this.measureText(visibleText, style, width);
  }

  /** The words themselves, in the state they have at that moment. */
  private paintPosed(
    ctx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D,
    clip: TextClip,
    width: number,
    height: number,
    time: number,
    animatedState: AnimatedTextState,
  ): void {
    const { transform, style, characterStates } = animatedState;
    let { visibleText } = animatedState;

    const posX = transform.position.x * width;
    const posY = transform.position.y * height;
    // How much of the title is seen: on a sheet of its own it is all there, and the sheet fades.
    const base = ctx.globalAlpha;

    ctx.translate(posX, posY);
    ctx.rotate((transform.rotation * Math.PI) / 180);
    ctx.scale(transform.scale.x, transform.scale.y);
    if (transform.blur) ctx.filter = `blur(${transform.blur}px)`;

    this.applyTextStyle(ctx, style);

    // Fit the frame (see wrapTextToWidth). Word-timed captions scale
    // themselves in the word renderer and keep their single line.
    if (!(clip.captionWords && clip.captionWords.length > 0)) {
      // At its resting size: measured while it grows, the lines broke anew on the way.
      const sizes = (clip.keyframes ?? []).filter((k) => k.property === "scale.x").map((k) => Math.abs(Number(k.value)));
      const sx = Math.max(0.01, ...(sizes.length ? sizes : [Math.abs(clip.transform.scale.x)]));
      visibleText = wrapTextToWidth((s) => ctx.measureText(s).width, visibleText, (width * 0.9) / sx);
    }
    const lines = visibleText.split("\n");
    const added = lines.length > animatedState.visibleText.split("\n").length;
    const lineHeight = style.fontSize * style.lineHeight;
    const totalHeight = lines.length * lineHeight;
    let startY = -totalHeight / 2 + lineHeight / 2;

    if (style.verticalAlign === "top") {
      startY = 0;
    } else if (style.verticalAlign === "bottom") {
      startY = -totalHeight;
    }

    // Lines we added must not run off the frame: a title near the bottom edge
    // lost its last line. Measured where the title rests, so a slide still
    // enters from outside.
    if (added && !clip.transform.rotation) {
      const sy = Math.max(0.01, Math.abs(clip.transform.scale.y));
      const top = clip.transform.position.y * height + (startY - lineHeight / 2) * sy;
      const bottom = top + totalHeight * sy;
      const margin = height * 0.03;
      if (bottom - top <= height - 2 * margin) {
        startY += (Math.max(0, margin - top) - Math.max(0, bottom - (height - margin))) / sy;
      }
    }

    // One box per line, behind the line wherever it is aligned.
    const drawBox = (line: string, y: number) => {
      if (!style.backgroundColor || !line) return;
      const wide = ctx.measureText(line).width;
      const left = style.textAlign === "left" ? 0 : style.textAlign === "right" ? -wide : -wide / 2;
      ctx.fillStyle = style.backgroundColor;
      if (style.boxRadius) {
        const pad = style.fontSize * 0.42, tall = Math.max(lineHeight, style.fontSize * 1.46);
        ctx.beginPath();
        ctx.roundRect(left - pad, y - tall / 2, wide + pad * 2, tall, style.fontSize * style.boxRadius);
        ctx.fill();
        return;
      }
      ctx.fillRect(left - 10, y - lineHeight / 2, wide + 20, lineHeight);
    };

    if (characterStates && characterStates.length > 0) {
      let charIdx = 0;
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        const y = startY + i * lineHeight;
        let xOffset = 0;
        drawBox(line, y);

        const lineWidth = ctx.measureText(line).width;
        const startX =
          style.textAlign === "center"
            ? -lineWidth / 2
            : style.textAlign === "right"
              ? -lineWidth
              : 0;

        for (const char of line) {
          if (charIdx < characterStates.length) {
            const charState = characterStates[charIdx];
            const charWidth = ctx.measureText(char).width;

            ctx.save();
            ctx.translate(
              startX + xOffset + charState.offsetX + charWidth / 2,
              y + charState.offsetY,
            );
            // Placed by its middle whatever the title's own alignment.
            ctx.textAlign = "center";
            ctx.rotate((charState.rotation * Math.PI) / 180);
            ctx.scale(charState.scale, charState.scale);

            drawFaded(ctx, base * charState.opacity, style.shadowColor, (on) => {
              if (style.strokeColor && style.strokeWidth) {
                on.strokeStyle = style.strokeColor;
                on.lineWidth = style.strokeWidth;
                on.strokeText(char, 0, 0);
              }
              on.fillStyle = style.color;
              on.fillText(char, 0, 0);
            });
            ctx.restore();

            xOffset += charWidth;
          }
          charIdx++;
        }
        charIdx++;
      }
    } else if (
      clip.captionWords &&
      clip.captionWords.length > 0 &&
      clip.captionHighlight !== false
    ) {
      // Kinetic caption: draw the phrase word-by-word, active word highlighted
      // + scaled in sync with speech. Shared with the live preview renderer.
      renderCaptionWordHighlight(ctx, clip.captionWords, time, {
        color: style.color,
        highlightColor: clip.captionHighlightColor || "#FFE600",
        strokeColor: style.strokeColor,
        strokeWidth: style.strokeWidth,
        fontSize: style.fontSize,
        centerY: startY,
        canvasWidth: width,
        backgroundColor: style.backgroundColor,
        boxRadius: style.boxRadius,
        evenShadow: style.evenShadow,
        animationStyle: clip.captionAnimation,
        wrap: clip.captionWrap,
        rowsUp: clip.transform.position.y > 0.5,
      });
    } else {
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        const y = startY + i * lineHeight;

        drawBox(line, y);

        if (style.strokeColor && style.strokeWidth) {
          ctx.strokeStyle = style.strokeColor;
          ctx.lineWidth = style.strokeWidth;
          ctx.strokeText(line, 0, y);
        }

        ctx.fillStyle = style.color;
        ctx.fillText(line, 0, y);
      }
    }
  }

  measureText(text: string, style: TextStyle, maxWidth?: number): TextMetrics {
    if (!this.ctx) {
      this.initialize();
    }

    const ctx = this.ctx!;
    this.applyTextStyle(ctx, style);

    const lines = this.wrapText(text, style, maxWidth);
    const lineHeight = style.fontSize * style.lineHeight;

    const lineMetrics: TextLineMetrics[] = lines.map((lineText) => {
      const measured = ctx.measureText(lineText);
      return {
        text: lineText,
        width: measured.width,
        height: lineHeight,
        baseline: style.fontSize * 0.8, // Approximate baseline
      };
    });

    const totalWidth = Math.max(...lineMetrics.map((l) => l.width));
    const totalHeight = lineMetrics.reduce((sum, l) => sum + l.height, 0);

    return {
      width: totalWidth,
      height: totalHeight,
      lines: lineMetrics,
    };
  }

  private wrapText(
    text: string,
    style: TextStyle,
    maxWidth?: number,
  ): string[] {
    if (!maxWidth) {
      return text.split("\n");
    }

    if (!this.ctx) {
      this.initialize();
    }

    const ctx = this.ctx!;
    this.applyTextStyle(ctx, style);

    const paragraphs = text.split("\n");
    const lines: string[] = [];

    for (const paragraph of paragraphs) {
      const words = paragraph.split(" ");
      let currentLine = "";

      for (const word of words) {
        const testLine = currentLine ? `${currentLine} ${word}` : word;
        const metrics = ctx.measureText(testLine);

        if (metrics.width > maxWidth && currentLine) {
          lines.push(currentLine);
          currentLine = word;
        } else {
          currentLine = testLine;
        }
      }

      if (currentLine) {
        lines.push(currentLine);
      }
    }

    return lines.length > 0 ? lines : [""];
  }

  private applyTextStyle(
    ctx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D,
    style: TextStyle,
  ): void {
    const fontWeight =
      typeof style.fontWeight === "number"
        ? style.fontWeight.toString()
        : style.fontWeight;

    ctx.font = `${style.fontStyle} ${fontWeight} ${style.fontSize}px "${style.fontFamily}"`;
    ctx.fillStyle = style.color;
    ctx.textAlign = style.textAlign as CanvasTextAlign;
    ctx.textBaseline = "middle";
    if (style.shadowColor) {
      ctx.shadowColor = style.shadowColor;
      ctx.shadowBlur = style.shadowBlur ?? 0;
      ctx.shadowOffsetX = style.shadowOffsetX ?? 0;
      ctx.shadowOffsetY = style.shadowOffsetY ?? 0;
    } else {
      ctx.shadowColor = "transparent";
      ctx.shadowBlur = 0;
      ctx.shadowOffsetX = 0;
      ctx.shadowOffsetY = 0;
    }
    if ("letterSpacing" in ctx && style.letterSpacing !== 0) {
      (ctx as CanvasRenderingContext2D).letterSpacing =
        `${style.letterSpacing}px`;
    }
  }

  private generateId(): string {
    return `text-${Date.now()}-${Math.random().toString(36).slice(2, 11)}`;
  }

  clear(): void {
    this.textClips.clear();
  }

  loadTextClips(clips: TextClip[]): void {
    this.textClips.clear();
    for (const clip of clips) {
      this.textClips.set(clip.id, clip);
    }
  }

  exportTextClips(): TextClip[] {
    return Array.from(this.textClips.values());
  }

}
export const titleEngine = new TitleEngine();
