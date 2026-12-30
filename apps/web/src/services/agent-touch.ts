/**
 * Which clips the agent just changed, so the timeline can light them up
 * (components/editor/timeline/AgentTouchGlow.tsx).
 *
 * Every agent edit arrives as one `voidspace:*` message (`useVideoRpc` in
 * App.tsx). The clips are compared before and after it, so no tool has to say
 * what it changed and a new tool needs nothing here.
 */
import { create } from "zustand";

/** How long a changed clip stays lit. */
export const TOUCH_MS = 2600;

type AnyClip = { id: string; startTime?: number; trackId?: string };
type Clips = Map<string, AnyClip>;

export function clipsOf(project: any): Clips {
  const out: Clips = new Map();
  for (const track of project?.timeline?.tracks ?? []) for (const c of track.clips ?? []) out.set(c.id, c);
  for (const list of [project?.textClips, project?.shapeClips, project?.svgClips, project?.stickerClips]) {
    for (const c of list ?? []) out.set(c.id, c);
  }
  return out;
}

const withoutPlace = ({ startTime: _s, trackId: _t, ...rest }: AnyClip) => JSON.stringify(rest);

/**
 * The clips that are new or different. A clip that only moved counts when the
 * edit named it or it is the only one: cutting a second near the start slides
 * every later clip along, and lighting all of them would say nothing.
 */
export function touchedClips(before: Clips, after: Clips, named: readonly string[] = []): string[] {
  const changed: string[] = [];
  const moved: string[] = [];
  for (const [id, now] of after) {
    const was = before.get(id);
    if (was === now) continue;
    if (!was || withoutPlace(was) !== withoutPlace(now)) changed.push(id);
    else if (was.startTime !== now.startTime || was.trackId !== now.trackId) moved.push(id);
  }
  const chosen = moved.filter((id) => named.includes(id));
  return [...changed, ...(chosen.length ? chosen : !changed.length && moved.length === 1 ? moved : [])];
}

/** The clips a message is about, by the names our messages use. */
export function namedClips(msg: any): string[] {
  return [msg?.clipId, ...(Array.isArray(msg?.clipIds) ? msg.clipIds : [])].filter((id) => typeof id === "string");
}

/** The lit clips, each with how often it was changed while lit: a second change starts its light again. */
export const useAgentTouch = create<{ lit: Record<string, number> }>(() => ({ lit: {} }));

const until = new Map<string, { at: number; times: number }>();
let timer: ReturnType<typeof setTimeout> | undefined;

function settle() {
  const now = Date.now();
  for (const [id, { at }] of until) if (at <= now) until.delete(id);
  useAgentTouch.setState({ lit: Object.fromEntries([...until].map(([id, { times }]) => [id, times])) });
  clearTimeout(timer);
  if (until.size) timer = setTimeout(settle, Math.min(...[...until.values()].map((u) => u.at)) - now);
}

export function lightUp(ids: readonly string[]): void {
  if (!ids.length) return;
  for (const id of ids) until.set(id, { at: Date.now() + TOUCH_MS, times: (until.get(id)?.times ?? 0) + 1 });
  settle();
}
