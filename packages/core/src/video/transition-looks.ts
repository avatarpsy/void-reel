/**
 * The transitions whose first drawing looked poor: a dissolve that dimmed half
 * way, a zoom with a small framed picture in it, blurs with dark edges, a
 * ripple cut into steps, a spin with black corners, a colour split without
 * colours. A transition made or changed from now on carries `v` and is drawn
 * here; one saved without it keeps the picture it was saved with.
 */
import type { Transition } from "../types/timeline";
import { blurred, motionBlurred } from "./picture-looks";

type Ctx = OffscreenCanvasRenderingContext2D;

export const TRANSITION_VERSION = 2;
export const isCurrentTransition = (params: object | undefined): boolean =>
  ((params as { v?: number } | undefined)?.v ?? 0) >= TRANSITION_VERSION;

const blank = (w: number, h: number): Ctx => new OffscreenCanvas(w, h).getContext("2d")!;

/** Two pictures in shares that add up to one, so nothing dims half way. */
function mix(ctx: Ctx, share: number, out: (c: Ctx) => void, into: (c: Ctx) => void): void {
  for (const [alpha, draw] of [[1 - share, out], [share, into]] as const) {
    if (alpha <= 0) continue;
    ctx.save();
    ctx.globalCompositeOperation = "lighter";
    ctx.globalAlpha = alpha;
    draw(ctx);
    ctx.restore();
  }
}

const smooth = (from: number, to: number, x: number): number => {
  const t = Math.max(0, Math.min(1, (x - from) / (to - from)));
  return t * t * (3 - 2 * t);
};

/** Draws the transition and says true, or false when the engine's own drawing stands. */
export function drawTransition(
  ctx: Ctx, outgoing: CanvasImageSource, incoming: CanvasImageSource, transition: Transition, p: number,
): boolean {
  const { width: w, height: h } = ctx.canvas;
  const params = transition.params as Record<string, unknown>;
  const num = (name: string, or: number) => (typeof params[name] === "number" ? (params[name] as number) : or);
  const peak = Math.sin(p * Math.PI);
  const whole = (picture: CanvasImageSource) => (c: Ctx) => c.drawImage(picture, 0, 0, w, h);
  const about = (picture: CanvasImageSource, x: number, y: number, scale: number, turn: number) => (c: Ctx) => {
    c.translate(x, y);
    c.rotate(turn);
    c.scale(scale, scale);
    c.drawImage(picture, -x, -y, w, h);
  };

  switch (transition.type) {
    case "crossfade":
      mix(ctx, p, whole(outgoing), whole(incoming));
      return true;

    case "zoom": {
      const by = Math.max(1, num("scale", 2)) - 1;
      const center = (params.center as { x: number; y: number } | undefined) ?? { x: 0.5, y: 0.5 };
      // Both pictures always fill the frame: in on the first, settling on the second.
      mix(ctx, smooth(0.25, 0.75, p),
        about(outgoing, w * center.x, h * center.y, 1 + by * p, 0),
        about(incoming, w * center.x, h * center.y, 1 + by * 0.5 * (1 - p), 0));
      return true;
    }

    case "blur": {
      const both = blank(w, h);
      mix(both, smooth(0.2, 0.8, p), whole(outgoing), whole(incoming));
      const radius = peak * Math.max(w, h) * 0.02 * Math.max(0, Math.min(2, num("intensity", 1)));
      ctx.drawImage(radius > 0.3 ? blurred(both.canvas, radius) : both.canvas, 0, 0);
      return true;
    }

    case "whipPan": {
      const direction = String(params.direction ?? "left");
      const across = direction === "left" || direction === "right";
      const sign = direction === "right" || direction === "down" ? 1 : -1;
      const span = across ? w : h;
      const both = blank(w, h);
      for (const [picture, at] of [[outgoing, sign * span * p], [incoming, sign * span * (p - 1)]] as const) {
        both.drawImage(picture, across ? at : 0, across ? 0 : at, w, h);
      }
      const smear = peak * span * 0.25 * Math.max(0, Math.min(2, num("blurIntensity", 1)));
      ctx.drawImage(motionBlurred(both.canvas, smear, across ? 0 : 90), 0, 0);
      return true;
    }

    case "spin": {
      const turn = Math.PI * 2 * num("rotations", 1);
      const cover = (angle: number) =>
        Math.abs(Math.cos(angle)) + Math.abs(Math.sin(angle)) * Math.max(w / h, h / w);
      mix(ctx, smooth(0.35, 0.65, p),
        about(outgoing, w / 2, h / 2, cover(turn * p), turn * p),
        about(incoming, w / 2, h / 2, cover(turn * (p - 1)), turn * (p - 1)));
      return true;
    }

    case "ripple": {
      const reach = Math.max(0, Math.min(0.2, num("amplitude", 0.04))) * w * peak;
      const waves = Math.max(0.5, Math.min(12, num("waves", 3)));
      // Every line moves on its own, on a picture just wide enough to cover the edges.
      const bent = (picture: CanvasImageSource, side: 1 | -1) => (c: Ctx) => {
        for (let y = 0; y < h; y += 2) {
          const shift = Math.sin((y / h) * Math.PI * 2 * waves + p * Math.PI * 2) * reach * side;
          const tall = Math.min(2, h - y);
          c.drawImage(picture, 0, y, w, tall, shift - reach, y, w + 2 * reach, tall);
        }
      };
      mix(ctx, smooth(0.2, 0.8, p), bent(outgoing, 1), bent(incoming, -1));
      return true;
    }

    case "colorSplit": {
      const both = blank(w, h);
      mix(both, smooth(0.25, 0.75, p), whole(outgoing), whole(incoming));
      const apart = Math.max(0, Math.min(80, num("maxOffset", 18))) * peak * (Math.max(w, h) / 960);
      const angle = (num("angle", 0) * Math.PI) / 180;
      ctx.save();
      ctx.globalCompositeOperation = "lighter";
      for (const [colour, side] of [["#f00", -1], ["#0f0", 0], ["#00f", 1]] as const) {
        const moved = blank(w, h);
        moved.drawImage(both.canvas, 0, 0);
        moved.drawImage(both.canvas, Math.cos(angle) * apart * side, Math.sin(angle) * apart * side);
        const one = blank(w, h);
        one.drawImage(moved.canvas, 0, 0);
        one.globalCompositeOperation = "multiply";
        one.fillStyle = colour;
        one.fillRect(0, 0, w, h);
        one.globalCompositeOperation = "destination-in";
        one.drawImage(moved.canvas, 0, 0);
        ctx.drawImage(one.canvas, 0, 0);
      }
      ctx.restore();
      return true;
    }

    default:
      return false;
  }
}
