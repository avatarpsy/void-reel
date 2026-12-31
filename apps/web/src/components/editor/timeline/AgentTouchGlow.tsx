import React, { useEffect, useRef } from "react";
import { TOUCH_MS, useAgentTouch } from "../../../services/agent-touch";
import { useTimelineStore } from "../../../stores/timeline-store";

/** Someone who used the editor this recently is not scrolled away from where they are. */
const HANDS_OFF_MS = 4000;

const quoted = (id: string) => id.replace(/["\\]/g, "\\$&");

/** Two names for one animation: a clip changed again while lit switches name, which starts it again. */
const KEYFRAMES = [0, 1].map((n) => `
@keyframes agent-touch-ring-${n} { 0% { opacity: 0.3 } 8%, 70% { opacity: 1 } 100% { opacity: 0 } }
@keyframes agent-touch-sweep-${n} { from { background-position: 160% 0 } to { background-position: -60% 0 } }`).join("");

/**
 * Lights the clips the agent just changed, and brings the first into view.
 * One stylesheet rule on `data-clip-id`, so every kind of clip has it and it
 * survives a clip being drawn again.
 */
export const AgentTouchGlow: React.FC<{ scroller: React.RefObject<HTMLDivElement> }> = ({ scroller }) => {
  const lit = useAgentTouch((s) => s.lit);
  const lastHand = useRef(0);
  const shown = useRef<Record<string, number>>({});

  useEffect(() => {
    const hand = () => { lastHand.current = Date.now(); };
    const events = ["pointerdown", "wheel", "keydown"] as const;
    events.forEach((e) => window.addEventListener(e, hand, { capture: true, passive: true }));
    return () => events.forEach((e) => window.removeEventListener(e, hand, { capture: true }));
  }, []);

  useEffect(() => {
    const fresh = Object.keys(lit).filter((id) => lit[id] !== shown.current[id]);
    shown.current = lit;
    const box = scroller.current;
    if (!box || !fresh.length || Date.now() - lastHand.current < HANDS_OFF_MS) return;
    // While it plays, the view follows the playhead (Timeline.tsx).
    if (useTimelineStore.getState().playbackState === "playing") return;
    const view = box.getBoundingClientRect();
    const rects = fresh
      .map((id) => box.querySelector(`[data-clip-id="${quoted(id)}"]`)?.getBoundingClientRect())
      .filter((r): r is DOMRect => !!r);
    const seen = (r: DOMRect) => r.right > view.left + 20 && r.left < view.right - 20 && r.bottom > view.top + 8 && r.top < view.bottom - 8;
    if (!rects.length) return;
    if (rects.some(seen)) {
      // Already here: stop a glide still on its way to an earlier edit.
      box.scrollTo({ left: box.scrollLeft, top: box.scrollTop, behavior: "auto" });
      return;
    }
    const smooth = !document.hidden && !window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    box.scrollTo({
      left: Math.max(0, box.scrollLeft + rects[0].left - view.left - view.width / 3),
      top: Math.max(0, box.scrollTop + rects[0].top - view.top - view.height / 3),
      behavior: smooth ? "smooth" : "auto",
    });
  }, [lit, scroller]);

  const ids = Object.keys(lit);
  if (!ids.length) return null;
  const clips = (list: string[]) => list.map((id) => `[data-clip-id="${quoted(id)}"]::after`).join(",");
  const start = [0, 1].map((n) => {
    const these = ids.filter((id) => lit[id] % 2 === n);
    return these.length ? `${clips(these)} { animation-name: agent-touch-ring-${n}, agent-touch-sweep-${n}; }` : "";
  }).join("\n");
  return (
    <style>{`${KEYFRAMES}
${clips(ids)} {
  content: ""; position: absolute; inset: 0; z-index: 30; border-radius: inherit; pointer-events: none;
  box-shadow: inset 0 0 0 2px hsl(var(--primary)), inset 0 0 0 3px rgba(255, 255, 255, 0.45), inset 0 0 18px 3px hsl(var(--primary) / 0.9);
  background: linear-gradient(100deg, transparent 35%, rgba(255, 255, 255, 0.45) 50%, transparent 65%) 160% 0 / 250% 100% no-repeat;
  animation: ${TOUCH_MS}ms ease-out both, 900ms ease-out both;
}
${start}
@media (prefers-reduced-motion: reduce) { ${clips(ids)} { animation: none; background: none; } }`}</style>
  );
};
