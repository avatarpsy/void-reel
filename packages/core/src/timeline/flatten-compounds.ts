import type { Project, Timeline, Track, Clip } from "../types";
import { compoundIdOfClip, isAdjustmentClip } from "../types/timeline";
import { particlesAfter } from "../effects/particles";
import { clipLevels, clipPan, gainAt, panAt, throughGroup, withLine, withPan, withVolume } from "../audio/clip-levels";
import type { HeardClip } from "../audio/heard-timeline";
import { hasSpeedChanges, isRetimed, sourceMap } from "../audio/retimed-audio";

/** When a retimed clip `length` seconds long plays moment `at` of its source. */
function whenPlayed(played: (t: number) => number, length: number, at: number): number {
  const backwards = played(length) < played(0);
  let lo = 0, hi = length;
  for (let i = 0; i < 40; i++) {
    const mid = (lo + hi) / 2;
    if (played(mid) < at !== backwards) lo = mid;
    else hi = mid;
  }
  return (lo + hi) / 2;
}

/**
 * A timeline with every nested sequence replaced by the clips inside it.
 *
 * ── WHY THIS EXISTS: SOUND ──────────────────────────────────────────────────
 * The picture of a nested sequence is rendered by recursion — the compound's
 * tracks go through a whole `renderFrame` on a nested engine, so a sequence
 * looks right and can contain anything, including more sequences.
 *
 * Audio has no equivalent. `renderAudio` walks `timeline.tracks` and reads
 * clips off them; a compound instance is one clip whose `mediaId` names a
 * sequence rather than a file, so the mixer finds no media and contributes
 * silence. **A nested sequence would render with a picture and no sound.**
 * Upstream has this gap too — `git grep compound` over their audio package
 * returns nothing.
 *
 * Rather than teach the mixer about sequences, this hands it a timeline that
 * has none: the inner clips, offset to where the instance sits, on tracks it
 * already understands. The mixer stays a mixer.
 *
 * ── WHAT IS PRESERVED, AND WHY EACH MATTERS ────────────────────────────────
 *  • OFFSET — an inner clip at 2s inside an instance placed at 30s plays at
 *    32s. Get this wrong and the dialogue is in the wrong scene.
 *  • TRIM — an instance trimmed to its middle three seconds contributes only
 *    the inner audio inside that window, clipped at both ends. Otherwise
 *    trimming a sequence would shorten the picture and not the sound.
 *  • VOLUME — the instance's own volume, volume line and fades multiply what is
 *    inside it, the way a group fader does. Muting an instance silences the
 *    sequence. The faders, pans and solos inside the sequence count too.
 *  • DEPTH — a sequence inside a sequence flattens all the way down.
 *
 * ── WHY 8, AND WHAT HAPPENS PAST IT ────────────────────────────────────────
 * The picture has no matching number: `renderCompoundFrame` bounds itself
 * STRUCTURALLY, by dropping the current compound from the project it hands
 * down, so it can recurse at most once per compound that exists. This is a flat
 * cap instead, and past it a sequence renders its picture with no sound — the
 * same divergence this file exists to close.
 *
 * That needs a burlesque of nesting to reach: eight sequences inside one
 * another, which no cut of a film has. It is a backstop against a malformed
 * document, not a limit anyone edits into. If it is ever raised, raise it
 * knowing the two paths disagree above it.
 *
 * Returns the timeline UNCHANGED when there is nothing nested, so the ordinary
 * project pays nothing for this.
 */
export function flattenCompoundAudio(project: Project, depthLimit = 8): Timeline {
  const compounds = project.compoundClips ?? [];
  if (!compounds.length) return project.timeline;

  const byId = new Map(compounds.map((c) => [c.id, c]));
  const hasNested = project.timeline.tracks.some((t) =>
    t.clips.some((c) => {
      const id = compoundIdOfClip(c);
      return !!id && byId.has(id);
    }),
  );
  if (!hasNested) return project.timeline;

  /**
   * Expand one instance into the audible clips inside it.
   *
   * `seen` is the cycle guard, and it is per-branch rather than global: a
   * sequence may legitimately appear twice side by side, and a global set would
   * silence the second one. What is illegal is a sequence containing ITSELF,
   * which is the same id already on the current path.
   */
  function expand(instance: Clip, depth: number, seen: ReadonlySet<string>): HeardClip[] {
    const compoundId = compoundIdOfClip(instance);
    if (!compoundId) return [instance];

    const compound = byId.get(compoundId);
    // An instance pointing at a sequence that no longer exists contributes
    // nothing — the same as its picture, which renders as nothing.
    if (!compound) return [];
    if (depth >= depthLimit || seen.has(compoundId)) return [];

    const nextSeen = new Set(seen).add(compoundId);
    const windowStart = instance.inPoint ?? 0;
    const sequence = { clipId: instance.id, duration: instance.duration, speed: instance.speed, reversed: instance.reversed };
    const retimed = isRetimed(sequence);
    /** Seconds into the instance → seconds into the part of the sequence it plays. */
    const played = retimed ? sourceMap(sequence) : (t: number) => t;
    const windowEnd = windowStart + Math.max(played(0), played(instance.duration));
    const out: HeardClip[] = [];

    const solo = compound.content.tracks.some((t) => t.solo && (t.type === "audio" || t.type === "video"));
    for (const track of compound.content.tracks) {
      // Only what can make a sound. A compound's image tracks are the picture,
      // and the picture is handled by the renderer.
      if (track.type !== "audio" && track.type !== "video") continue;
      if (track.muted || (solo && !track.solo)) continue;

      for (const inner of track.clips) {
        for (const piece of expand(inner, depth + 1, nextSeen)) {
          const innerStart = piece.startTime;
          const innerEnd = innerStart + piece.duration;
          // Outside the part of the sequence this instance actually plays.
          if (innerEnd <= windowStart || innerStart >= windowEnd) continue;

          // Clip it to the instance's window, then move it to where the
          // instance sits on the parent timeline.
          const head = Math.max(0, windowStart - innerStart);
          const tail = Math.max(0, innerEnd - windowEnd);
          const duration = piece.duration - head - tail;
          if (duration <= 0) continue;

          const speed = piece.speed || 1;
          const own = clipPan(piece), whole = clipPan(instance);
          /** `into`: seconds into what is placed → seconds into the piece. `stops`: the piece's line, in placed seconds. */
          const group = (placed: HeardClip, offset: number, into: (t: number) => number, stops: number[]) => {
            const outer = (whole.panLine ?? []).map((p) => p.time - offset);
            const line = [...stops, ...outer].filter((t) => t > 0 && t < placed.duration);
            const moves = stops.length + outer.length > 0;
            const at = withPan(placed, moves ? [0, ...line, placed.duration] : [], (t) => panAt(own, into(t)) + (track.pan ?? 0) + panAt(whole, t + offset));
            out.push(throughGroup(track.volume === undefined ? at : withVolume(at, (at.volume ?? 1) * track.volume), instance, offset));
          };

          // Neither a sequence with a speed of its own nor a cut ramp has one
          // speed to move the source by: the clip keeps its whole source, and
          // says how it is reached.
          if (retimed || piece.via || ((head > 0 || tail > 0) && hasSpeedChanges(piece.id))) {
            const start = innerStart - windowStart;
            const reach = [start + head, start + head + duration].map((at) => whenPlayed(played, instance.duration, at));
            const from = Math.min(...reach), length = Math.max(...reach) - from;
            if (length < 1e-4) continue;
            const levels = clipLevels(piece);
            const into = (t: number) => Math.max(0, Math.min(piece.duration, played(from + t) - start));
            const placed: HeardClip = {
              ...piece,
              id: `${instance.id}::${piece.id}`,
              startTime: instance.startTime + from,
              duration: length,
              muted: piece.muted || instance.muted,
              via: [{ sequence, from, start, length: piece.duration }, ...(piece.via ?? [])],
            };
            const evenly = Array.from({ length: 21 }, (_, i) => (length * i) / 20);
            const panStops = own.panLine?.length
              ? [...evenly, ...own.panLine.map((p) => whenPlayed(played, instance.duration, start + p.time) - from)]
              : [];
            const { fadeIn = 0, fadeOut = 0, automationVolume: line = [] } = levels;
            if (!line.length && !fadeIn && !fadeOut) {
              group(placed, from, into, panStops);
              continue;
            }
            const corners = line.map((p) => p.time);
            for (let i = 0; i <= 10; i++) corners.push((fadeIn * i) / 10, piece.duration - (fadeOut * i) / 10);
            const stops = corners.map((at) => whenPlayed(played, instance.duration, start + at) - from);
            stops.push(...evenly);
            group(withLine(placed, stops.filter((t) => t >= 0 && t <= length), (t) => gainAt(levels, piece.duration, into(t))), from, into, panStops);
            continue;
          }
          const placed: HeardClip = {
            ...piece,
            id: `${instance.id}::${piece.id}`,
            startTime: instance.startTime + (innerStart + head - windowStart),
            duration,
            // Source-crop moves with the head trim, so the audio still starts
            // at the right point in its own file. Backwards, the head is the
            // end of the source.
            inPoint: (piece.inPoint ?? 0) + (piece.reversed ? tail : head) * speed,
            outPoint: (piece.inPoint ?? 0) + ((piece.reversed ? tail : head) + duration) * speed,
            muted: piece.muted || instance.muted,
            /**
             * Envelopes are in CLIP-LOCAL seconds, so a head trim shifts them
             * with the audio — otherwise a volume dip drawn on a line plays
             * `head` seconds late. A fade belongs to the clip edge it was drawn
             * on: cut that edge off and the fade goes with it.
             */
            keyframes: head > 0
              ? (piece.keyframes ?? []).map((k) => ({ ...k, time: k.time - head }))
              : piece.keyframes,
            ...(piece.fade
              ? {
                  fade: {
                    ...piece.fade,
                    fadeIn: head > 0 ? 0 : piece.fade.fadeIn,
                    fadeOut: tail > 0 ? 0 : piece.fade.fadeOut,
                  },
                }
              : {}),
          };
          // The instance is a group fader over everything inside it.
          group(placed, innerStart + head - windowStart, (t) => t + head, (own.panLine ?? []).map((p) => p.time - head));
        }
      }
    }
    return out;
  }

  const tracks: Track[] = project.timeline.tracks.map((track) => {
    let changed = false;
    const clips: Clip[] = [];
    for (const clip of track.clips) {
      const id = compoundIdOfClip(clip);
      if (!id || !byId.has(id)) { clips.push(clip); continue; }
      changed = true;
      // The expanded audio rides on the track the INSTANCE was on, so track
      // mute and solo keep applying to it as a whole.
      for (const piece of expand(clip, 0, new Set())) {
        clips.push({ ...piece, trackId: track.id });
      }
    }
    return changed ? { ...track, clips } : track;
  });

  return { ...project.timeline, tracks };
}

/**
 * A nested sequence's PICTURE as ordinary clips, for the realtime preview.
 *
 * ── WHY ─────────────────────────────────────────────────────────────────────
 * The preview's playback loop decodes one media file per active clip, with a
 * decoder opened shortly before a clip starts and closed when it ends. A
 * compound instance names no file, so during PLAYBACK a nest drew nothing and
 * the picture froze on the last paused frame. Expanding instances into their
 * inner clips — offset to where the instance sits, clipped to its in/out —
 * lets that same loop play them: only the clips at and just after the playhead
 * hold decoders, exactly as on a flat timeline, however long the film is.
 *
 * ── SHAPE ───────────────────────────────────────────────────────────────────
 * Each inner picture track becomes its own track, placed directly before
 * (above) the host track, so layering inside the sequence is kept. Inner clip
 * ids are `${instanceId}::${innerId}` — stable across rebuilds, so a decoder
 * survives an unrelated edit.
 *
 * An instance whose OWN look changes the picture (a transform other than
 * identity, opacity, keyframes, effects, blend) is left as an instance: the
 * caller renders those frames through the full engine instead.
 *
 * MEMOISED on the (tracks, compoundClips) pair: called every frame, it does the
 * work once per edit.
 */
const pictureCache = new WeakMap<object, { compounds: unknown; result: Track[] }>();

export function isPlainInstance(clip: Clip): boolean {
  const t = clip.transform;
  const identity = !t || (
    (t.position?.x ?? 0) === 0 && (t.position?.y ?? 0) === 0
    && (t.scale?.x ?? 1) === 1 && (t.scale?.y ?? 1) === 1
    && (t.rotation ?? 0) === 0 && (t.opacity ?? 1) === 1
  );
  return identity
    && !isRetimed({ clipId: clip.id, speed: clip.speed, reversed: clip.reversed })
    && !(clip.keyframes?.length)
    && !(clip.effects?.length)
    && !(clip.particles?.length)
    && !((clip as { blendMode?: string }).blendMode && (clip as { blendMode?: string }).blendMode !== "normal")
    && !((clip as { emphasisAnimation?: { type?: string } }).emphasisAnimation?.type && (clip as { emphasisAnimation?: { type?: string } }).emphasisAnimation!.type !== "none");
}

export function expandCompoundPictures(project: Project, depthLimit = 8): Track[] {
  const tracks = project.timeline.tracks;
  const compounds = project.compoundClips ?? [];
  if (!compounds.length) return tracks;
  const hit = pictureCache.get(tracks);
  if (hit && hit.compounds === compounds) return hit.result;

  const byId = new Map(compounds.map((c) => [c.id, c]));
  const isPicture = (t: Track) => t.type === "video" || t.type === "image";
  // Spread out, an adjustment layer inside a sequence would reach the film below it, and a retimed clip
  // the sequence cuts into would start over: its speed counts from its own start.
  const staysWhole = (instance: Clip, depth = 0): boolean => {
    const from = instance.inPoint ?? 0;
    return depth < depthLimit && !!byId.get(compoundIdOfClip(instance) ?? "")?.content.tracks.some((t) => !t.hidden && t.clips.some((c) => {
      const head = Math.max(0, from - c.startTime);
      return isAdjustmentClip(c)
        || (head > 0 && head < c.duration && isRetimed({ clipId: c.id, speed: c.speed, reversed: c.reversed }))
        || staysWhole({ ...c, inPoint: (c.inPoint ?? 0) + head }, depth + 1);
    }));
  };

  /** Inner picture tracks of one instance, already offset/clipped, by inner track id. */
  const expand = (instance: Clip, depth: number, seen: ReadonlySet<string>, out: Map<string, { track: Track; clips: Clip[]; transitions: Track["transitions"] }>, prefix: string) => {
    const cid = compoundIdOfClip(instance);
    const comp = cid ? byId.get(cid) : undefined;
    if (!comp || depth >= depthLimit || seen.has(comp.id)) return;
    const nextSeen = new Set(seen).add(comp.id);
    const winStart = instance.inPoint ?? 0;
    const winEnd = winStart + instance.duration;
    for (const t of comp.content.tracks) {
      if (!isPicture(t) || t.hidden) continue;
      const key = `${prefix}${t.id}`;
      for (const c of t.clips) {
        const s = c.startTime, e = c.startTime + c.duration;
        if (e <= winStart || s >= winEnd) continue;
        const head = Math.max(0, winStart - s);
        const tail = Math.max(0, e - winEnd);
        const placed: Clip = {
          ...c,
          id: `${instance.id}::${c.id}`,
          startTime: instance.startTime + (s + head - winStart),
          duration: c.duration - head - tail,
          inPoint: (c.inPoint ?? 0) + head,
          outPoint: (c.inPoint ?? 0) + head + (c.duration - head - tail),
          ...(head > 0 ? { keyframes: (c.keyframes ?? []).map((k) => ({ ...k, time: k.time - head })) } : {}),
          ...particlesAfter(c, head),
        };
        if (compoundIdOfClip(c) && isPlainInstance(c)) {
          expand(placed, depth + 1, nextSeen, out, `${key}::`);
          continue;
        }
        const slot = out.get(key) ?? { track: t, clips: [], transitions: [] };
        slot.clips.push(placed);
        out.set(key, slot);
      }
      // Cuts inside the sequence keep their transitions, re-pointed at the
      // expanded clip ids (both ends must have made it into the window).
      const slot = out.get(key);
      if (slot) {
        const have = new Set(slot.clips.map((x) => x.id));
        for (const tr of t.transitions) {
          const a = `${instance.id}::${tr.clipAId}`;
          const b = tr.clipBId ? `${instance.id}::${tr.clipBId}` : undefined;
          if (have.has(a) && (!b || have.has(b))) {
            slot.transitions.push({ ...tr, id: `${instance.id}::${tr.id}`, clipAId: a, ...(b ? { clipBId: b } : {}) });
          }
        }
      }
    }
  };

  const result: Track[] = [];
  let changed = false;
  for (const track of tracks) {
    if (!isPicture(track) || !track.clips.some((c) => compoundIdOfClip(c) && byId.has(compoundIdOfClip(c)!))) {
      result.push(track);
      continue;
    }
    const inner = new Map<string, { track: Track; clips: Clip[]; transitions: Track["transitions"] }>();
    const kept: Clip[] = [];
    // A nest that a transition blends into or out of stays whole: the blend
    // needs its full picture, which the engine path provides.
    const inTransition = new Set(track.transitions.flatMap((x) => [x.clipAId, x.clipBId ?? ""]));
    for (const c of track.clips) {
      if (compoundIdOfClip(c) && byId.has(compoundIdOfClip(c)!) && isPlainInstance(c) && !inTransition.has(c.id) && !staysWhole(c)) {
        expand(c, 0, new Set(), inner, `${track.id}::`);
      } else {
        kept.push(c);
      }
    }
    changed = true;
    for (const [key, { track: t, clips, transitions }] of inner) {
      result.push({
        ...t,
        id: key,
        hidden: track.hidden,
        clips: clips.sort((a, b) => a.startTime - b.startTime),
        transitions,
      });
    }
    result.push({ ...track, clips: kept });
  }
  const out = changed ? result : tracks;
  pictureCache.set(tracks, { compounds, result: out });
  return out;
}

/**
 * Titles, captions and graphics INSIDE nested sequences, placed on the master
 * clock (offset to the instance, clipped to its in/out) — the realtime
 * preview's counterpart of `expandCompoundPictures`. Word timings and
 * keyframes are clip-relative, so a head trim shifts them with the clip.
 * Only plain instances (see `isPlainInstance`); others render through the
 * engine, which draws their overlays itself. Memoised per (tracks, compounds).
 */
type OverlayLists = { textClips: any[]; shapeClips: any[]; svgClips: any[]; stickerClips: any[] };
const overlayCache = new WeakMap<object, { compounds: unknown; result: OverlayLists }>();

export function expandCompoundOverlays(project: Project, depthLimit = 8): OverlayLists {
  const empty: OverlayLists = { textClips: [], shapeClips: [], svgClips: [], stickerClips: [] };
  const compounds = project.compoundClips ?? [];
  if (!compounds.length) return empty;
  const tracks = project.timeline.tracks;
  const hit = overlayCache.get(tracks);
  if (hit && hit.compounds === compounds) return hit.result;
  const byId = new Map(compounds.map((c) => [c.id, c]));
  const out: OverlayLists = { textClips: [], shapeClips: [], svgClips: [], stickerClips: [] };

  const place = (o: any, inst: Clip, winStart: number, winEnd: number) => {
    const s = o.startTime, e = o.startTime + o.duration;
    if (e <= winStart || s >= winEnd) return null;
    const head = Math.max(0, winStart - s), tail = Math.max(0, e - winEnd);
    return {
      ...o,
      id: `${inst.id}::${o.id}`,
      startTime: inst.startTime + (s + head - winStart),
      duration: o.duration - head - tail,
      ...(head > 0 && Array.isArray(o.words)
        ? { words: o.words.map((w: any) => ({ ...w, start: w.start - head, end: w.end - head })) }
        : {}),
      ...(head > 0 && Array.isArray(o.keyframes)
        ? { keyframes: o.keyframes.map((k: any) => ({ ...k, time: k.time - head })) }
        : {}),
      ...particlesAfter(o, head),
    };
  };

  const visit = (inst: Clip, depth: number, seen: ReadonlySet<string>) => {
    const cid = compoundIdOfClip(inst);
    const comp = cid ? byId.get(cid) : undefined;
    if (!comp || depth >= depthLimit || seen.has(comp.id) || !isPlainInstance(inst)) return;
    const next = new Set(seen).add(comp.id);
    const winStart = inst.inPoint ?? 0;
    const winEnd = winStart + inst.duration;
    const visibleTracks = new Set(comp.content.tracks.filter((t) => !t.hidden).map((t) => t.id));
    for (const key of ["textClips", "shapeClips", "svgClips", "stickerClips"] as const) {
      for (const o of (comp.content[key] ?? []) as any[]) {
        if (o.trackId && !visibleTracks.has(o.trackId)) continue;
        const p = place(o, inst, winStart, winEnd);
        if (p) out[key].push(p);
      }
    }
    for (const t of comp.content.tracks) {
      for (const c of t.clips) {
        if (!compoundIdOfClip(c)) continue;
        const s = c.startTime, e = c.startTime + c.duration;
        if (e <= winStart || s >= winEnd) continue;
        const head = Math.max(0, winStart - s), tail = Math.max(0, e - winEnd);
        visit({
          ...c,
          id: `${inst.id}::${c.id}`,
          startTime: inst.startTime + (s + head - winStart),
          duration: c.duration - head - tail,
          inPoint: (c.inPoint ?? 0) + head,
        }, depth + 1, next);
      }
    }
  };
  for (const t of tracks) if (!t.hidden) for (const c of t.clips) visit(c, 0, new Set());
  overlayCache.set(tracks, { compounds, result: out });
  return out;
}
