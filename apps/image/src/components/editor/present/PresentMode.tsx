/**
 * Show the deck.
 *
 * ── WHY THIS EXISTS ──────────────────────────────────────────────────────────
 * The product's promise is a presentation you give from your laptop, and until
 * this there was no way to give one. Export produced a file to open in
 * something else; the editor showed a canvas with panels down both sides. The
 * last step of the job happened in another application.
 *
 * It also fixes a quieter hole. A slide can declare an entrance animation, and
 * the animation had no playback surface anywhere: the canvas overlay poses
 * every frame to its end so stills stay repeatable, page thumbnails are baked
 * images, and every export format is static. You could set an animation and
 * never once see it. Here the frame is mounted `live`, so a slide plays exactly
 * as it will when somebody is watching.
 *
 * ── IT BEHAVES LIKE THE PRESENTER PEOPLE ALREADY KNOW ────────────────────────
 * Arrows, space, Enter and clicks move; a number then Enter jumps; B and W
 * blank the screen; videos start when their slide appears and a click on one
 * pauses it. Somebody who has given a PowerPoint talk should not have to learn
 * anything here, and `?` lists the keys for anyone who wants them.
 *
 * ── THE RULE FOR WHAT GETS DRAWN ─────────────────────────────────────────────
 * EVERY designed block on the slide runs as its own live document, every video
 * plays as a real <video>, and the ordinary layers between them are drawn with
 * the same renderer the export uses, grouped into runs so the stacking order
 * survives. See `presentPieces`.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { CSSProperties } from 'react';
import {
  ChevronLeft, ChevronRight, X, Maximize2, Minimize2, Play, Pause, Volume2, VolumeX, Keyboard,
  StickyNote, Minus, Plus,
} from 'lucide-react';
import { useProjectStore } from '../../../stores/project-store';
import { renderLayersToDataURL } from '../../../services/export-service';
import { resolveComposition } from '../../../services/composition/block-source';
import { prepareFromSource } from '../../../services/composition/document';
import { CompositionHost } from '../../../services/composition/frame-host';
import { layerVideo, formatClock } from '../../../services/video-layer';
import type { Artboard, ImageLayer, Project, VideoSource } from '../../../types/project';

interface PresentModeProps {
  onClose: () => void;
  /** Page to open on, so presenting starts where the user was working. */
  startArtboardId?: string | null;
}

/**
 * One drawable piece of a slide, in z-order.
 *
 * `live` is a block, running as its own document so its entrance plays.
 * `video` is a layer whose picture is a video's poster; here the video plays.
 * `raster` is a RUN of ordinary layers — text, photos, shapes — drawn together
 * into one image.
 */
export type PresentPiece =
  | { kind: 'live'; layerId: string }
  | { kind: 'video'; layerId: string }
  | { kind: 'raster'; layerIds: string[] };

/**
 * How to draw a slide, piece by piece.
 *
 * ── WHY THIS REPLACED "IS THIS PAGE ONE BLOCK?" ──────────────────────────────
 * The first version ran a live frame only when the page was EXACTLY one
 * full-page composition, and drew a flat still for anything else. That is fine
 * for a deck the agent built and wrong the moment a person touches it: drop a
 * logo onto a slide, or add a second block, and the slide silently stopped
 * animating — with nothing to say why, because a still of a posed block looks
 * very like the finished frame of an animated one. Reported from a real slide
 * with a block plus a graphic on it.
 *
 * So every composition and every video on the page runs, and the ordinary
 * layers between them are grouped into runs and rasterised. Splitting into RUNS
 * rather than one image per layer is what preserves z-order exactly: a caption
 * above a video and a frame below it both stay where they were put.
 *
 * ── THE ORDER IS TOP-FIRST ───────────────────────────────────────────────────
 * `artboard.layerIds` holds the TOP layer at index 0 — the canvas reverses it
 * before painting, and every add inserts at 0 so new work lands on top. Pieces
 * come out in that same order, so piece 0 is the frontmost and the renderer
 * gives it the highest z-index. Reading the array as bottom-to-top stacks the
 * slide upside-down, which is exactly how a block placed onto a slide ended up
 * hidden behind it.
 */
export function presentPieces(project: Project, artboard: Artboard): PresentPiece[] {
  const pieces: PresentPiece[] = [];
  for (const id of artboard.layerIds) {
    const layer = project.layers[id];
    if (!layer || layer.visible === false) continue;

    if (layerVideo(layer)) {
      pieces.push({ kind: 'video', layerId: id });
      continue;
    }

    if ((layer as ImageLayer).composition) {
      pieces.push({ kind: 'live', layerId: id });
      continue;
    }

    const last = pieces[pieces.length - 1];
    if (last && last.kind === 'raster') last.layerIds.push(id);
    else pieces.push({ kind: 'raster', layerIds: [id] });
  }
  return pieces;
}

/** Scale that fits a slide into the viewport, letterboxed, allowed to enlarge. */
export function presentScale(
  slide: { width: number; height: number },
  view: { width: number; height: number },
): number {
  if (!(slide.width > 0) || !(slide.height > 0)) return 1;
  if (!(view.width > 0) || !(view.height > 0)) return 1;
  // Unlike the canvas overlay this MAY scale past 1: a 1920×1080 deck on a
  // larger display should fill it, which is the entire point of presenting.
  return Math.min(view.width / slide.width, view.height / slide.height);
}

/**
 * The slide a typed number names ("12" then Enter), as an index, or null when
 * it names no slide. Counted from 1, as the counter in the corner shows.
 */
export function slideFromTyped(typed: string, count: number): number | null {
  if (!/^\d{1,4}$/.test(typed)) return null;
  const n = Number(typed);
  return n >= 1 && n <= count ? n - 1 : null;
}

const SHORTCUTS: [string, string][] = [
  ['→  Space  Enter  click right', 'Next slide'],
  ['←  Backspace  click left', 'Previous slide'],
  ['Number, then Enter', 'Go to that slide'],
  ['Home  End', 'First  ·  last slide'],
  ['B  or  .', 'Black screen'],
  ['W  or  ,', 'White screen'],
  ['K  or  click the video', 'Play  ·  pause the video'],
  ['M', 'Sound on  ·  off'],
  ['S', 'Speaker notes on  ·  off'],
  ['+  −', 'Bigger  ·  smaller notes'],
  ['F', 'Full screen'],
  ['Esc', 'Stop presenting'],
];

/**
 * Height of the speaker-notes strip for a window this tall.
 *
 * About a third of the screen: never so small the notes are a postage stamp,
 * never so large the slide above stops being the thing on screen.
 */
export function notesStripHeight(viewHeight: number): number {
  return Math.round(Math.min(380, Math.max(190, viewHeight * 0.32)));
}

const NOTES_MIN_PX = 14;
const NOTES_MAX_PX = 34;

/** Minutes and seconds since presenting began; ticks on its own so the slide does not re-render. */
function Elapsed({ since }: { since: number }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, []);
  return <>{formatClock(Math.max(0, (now - since) / 1000))}</>;
}

// ── One video on the slide ──────────────────────────────────────────────────

interface PresentVideoProps {
  video: VideoSource;
  poster?: string;
  style: CSSProperties;
  showControls: boolean;
  register: (el: HTMLVideoElement | null) => void;
}

/**
 * A real <video> in the box the poster occupies.
 *
 * Starts on its own when `autoplay` (the default), from the top every time the
 * slide is shown, the way a presenter expects a clip to behave. If the browser
 * refuses to start it with sound (it has not seen a click yet), the poster
 * stays up with a play button rather than silently playing muted: a presenter
 * who planned on sound must not discover it is missing mid-talk.
 */
function PresentVideo({ video, poster, style, showControls, register }: PresentVideoProps) {
  const ref = useRef<HTMLVideoElement>(null);
  const [playing, setPlaying] = useState(false);
  const [time, setTime] = useState(0);
  const [duration, setDuration] = useState(video.durationSec ?? 0);
  const [muted, setMuted] = useState(!!video.muted);
  const [failed, setFailed] = useState(false);

  const play = useCallback(() => {
    const el = ref.current;
    if (!el) return;
    if (el.ended) el.currentTime = 0;
    void el.play().catch(() => { /* refused: the play button stays up */ });
  }, []);

  const toggle = useCallback(() => {
    const el = ref.current;
    if (!el) return;
    if (el.paused || el.ended) play(); else el.pause();
  }, [play]);

  useEffect(() => {
    const el = ref.current;
    if (!el) return undefined;
    register(el);
    el.muted = !!video.muted;
    if (video.autoplay !== false) {
      el.currentTime = 0;
      play();
    }
    return () => {
      el.pause();
      register(null);
    };
    // Re-run only when the clip itself changes; the slide remounts this anyway.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [video.url]);

  const stop = (e: { stopPropagation: () => void }) => e.stopPropagation();

  return (
    <div
      className="absolute"
      style={{ ...style, pointerEvents: 'auto' }}
      onClick={(e) => { e.stopPropagation(); toggle(); }}
    >
      <video
        ref={ref}
        src={video.url}
        poster={poster}
        playsInline
        preload="auto"
        loop={!!video.loop}
        className="block w-full h-full"
        style={{ objectFit: 'fill', background: '#000' }}
        onPlay={() => setPlaying(true)}
        onPause={() => setPlaying(false)}
        onEnded={() => setPlaying(false)}
        onTimeUpdate={(e) => setTime(e.currentTarget.currentTime)}
        onLoadedMetadata={(e) => {
          const d = e.currentTarget.duration;
          if (Number.isFinite(d) && d > 0) setDuration(d);
        }}
        onVolumeChange={(e) => setMuted(e.currentTarget.muted)}
        onError={() => setFailed(true)}
      />

      {failed ? (
        <div className="absolute inset-0 flex items-center justify-center bg-black/70 text-white/90 text-sm px-4 text-center">
          This video could not be played. Check the connection, then go back a slide and forward again.
        </div>
      ) : !playing ? (
        <button
          type="button"
          aria-label="Play video"
          onClick={(e) => { e.stopPropagation(); play(); }}
          className="absolute left-1/2 top-1/2 -translate-x-1/2 -translate-y-1/2 rounded-full bg-black/55 hover:bg-black/70 text-white p-5 transition-colors"
        >
          <Play size={34} fill="currentColor" />
        </button>
      ) : null}

      {showControls && !failed && (
        <div
          className="absolute inset-x-0 bottom-0 flex items-center gap-2 px-3 py-2 text-white text-xs"
          style={{ background: 'linear-gradient(to top, rgba(0,0,0,0.7), transparent)' }}
          onClick={stop}
        >
          <button
            type="button"
            aria-label={playing ? 'Pause video' : 'Play video'}
            onClick={(e) => { e.stopPropagation(); toggle(); }}
            className="p-1 rounded hover:bg-white/15"
          >
            {playing ? <Pause size={16} /> : <Play size={16} />}
          </button>
          <input
            type="range"
            aria-label="Video position"
            min={0}
            max={Math.max(0.1, duration)}
            step={0.1}
            value={Math.min(time, duration || time)}
            onChange={(e) => {
              const el = ref.current;
              if (el) el.currentTime = Number(e.target.value);
            }}
            // Arrows must keep moving slides, not this slider.
            onMouseUp={(e) => e.currentTarget.blur()}
            onKeyDown={(e) => e.preventDefault()}
            className="flex-1 min-w-0 accent-white h-1 cursor-pointer"
          />
          <span className="tabular-nums whitespace-nowrap opacity-90">
            {formatClock(time)} / {formatClock(duration)}
          </span>
          <button
            type="button"
            aria-label={muted ? 'Sound on' : 'Sound off'}
            onClick={(e) => {
              e.stopPropagation();
              const el = ref.current;
              if (el) el.muted = !el.muted;
            }}
            className="p-1 rounded hover:bg-white/15"
          >
            {muted ? <VolumeX size={16} /> : <Volume2 size={16} />}
          </button>
        </div>
      )}
    </div>
  );
}

function posterOf(project: Project, layer: ImageLayer | undefined): string | undefined {
  if (!layer) return undefined;
  const a = project.assets[layer.sourceId];
  return a?.dataUrl || a?.blobUrl || a?.thumbnailUrl || undefined;
}

export function PresentMode({ onClose, startArtboardId }: PresentModeProps) {
  const project = useProjectStore((s) => s.project);
  const artboards = useMemo(() => project?.artboards ?? [], [project]);

  const startIndex = Math.max(0, artboards.findIndex((a) => a.id === startArtboardId));
  const [index, setIndex] = useState(startIndex);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [chromeVisible, setChromeVisible] = useState(true);
  /** PowerPoint's B and W: the slide is hidden behind black or white. */
  const [blank, setBlank] = useState<null | 'black' | 'white'>(null);
  const [typed, setTyped] = useState('');
  const [showHelp, setShowHelp] = useState(false);
  /**
   * SPEAKER NOTES ARE OFF UNTIL ASKED FOR, EVERY TIME.
   *
   * Presenting from one laptop means the room sees exactly what the presenter
   * sees, so notes appear only on S (for rehearsing, or a glance between
   * slides) and are never remembered as "on" from a rehearsal into the talk.
   */
  const [showNotes, setShowNotes] = useState(false);
  const [notesPx, setNotesPx] = useState(20);
  const startedAt = useRef(Date.now());

  const rootRef = useRef<HTMLDivElement>(null);
  /** One live frame per composition layer, and the node each mounts into. */
  const hostsRef = useRef<Map<string, CompositionHost>>(new Map());
  const mountsRef = useRef<Map<string, HTMLDivElement>>(new Map());
  /** The videos on the slide on screen, for K and M. */
  const videosRef = useRef<Map<string, HTMLVideoElement>>(new Map());
  const hideTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const typedTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const current = artboards[index];
  const pieces = useMemo(
    () => (project && current ? presentPieces(project, current) : []),
    [project, current],
  );
  /** Videos on the NEXT slide, fetched ahead so they start the moment it shows. */
  const upcomingVideos = useMemo(() => {
    const next = artboards[index + 1];
    if (!project || !next) return [] as string[];
    return presentPieces(project, next)
      .filter((p): p is { kind: 'video'; layerId: string } => p.kind === 'video')
      .map((p) => layerVideo(project.layers[p.layerId])?.url)
      .filter((u): u is string => !!u);
  }, [project, artboards, index]);
  /** Raster pieces, drawn once per slide and keyed by their position in the stack. */
  const [rasters, setRasters] = useState<Record<number, string>>({});

  const [view, setView] = useState({ width: 1, height: 1 });
  useEffect(() => {
    const measure = () => setView({ width: window.innerWidth, height: window.innerHeight });
    measure();
    window.addEventListener('resize', measure);
    return () => window.removeEventListener('resize', measure);
  }, []);

  // While the notes strip is up the slide shares the screen with it: it scales
  // into the space above rather than sliding underneath.
  const notesVisible = showNotes && !blank;
  const notesH = notesVisible ? notesStripHeight(view.height) : 0;
  const stageH = Math.max(1, view.height - notesH);
  const scale = current ? presentScale(current.size, { width: view.width, height: stageH }) : 1;

  const go = useCallback((delta: number) => {
    setIndex((i) => Math.min(artboards.length - 1, Math.max(0, i + delta)));
  }, [artboards.length]);

  /**
   * Chrome hides itself while presenting and comes back on any pointer move.
   * A control strip sitting over somebody's slide during a talk is the thing
   * that makes home-made decks look home-made.
   */
  const wakeChrome = useCallback(() => {
    setChromeVisible(true);
    if (hideTimer.current) clearTimeout(hideTimer.current);
    hideTimer.current = setTimeout(() => setChromeVisible(false), 2400);
  }, []);

  useEffect(() => {
    wakeChrome();
    return () => {
      if (hideTimer.current) clearTimeout(hideTimer.current);
      if (typedTimer.current) clearTimeout(typedTimer.current);
    };
  }, [wakeChrome]);

  const toggleVideos = useCallback(() => {
    const els = [...videosRef.current.values()];
    if (!els.length) return;
    const anyPlaying = els.some((v) => !v.paused && !v.ended);
    for (const v of els) {
      if (anyPlaying) v.pause();
      else { if (v.ended) v.currentTime = 0; void v.play().catch(() => {}); }
    }
  }, []);

  const toggleMute = useCallback(() => {
    const els = [...videosRef.current.values()];
    if (!els.length) return;
    const to = !els.every((v) => v.muted);
    for (const v of els) v.muted = to;
  }, []);

  // ── Fullscreen ────────────────────────────────────────────────────────────
  /**
   * PRESENTING GOES FULL SCREEN BY ITSELF.
   *
   * The editor runs inside an iframe on the website, so an overlay that is
   * merely `fixed inset-0` covers the editor pane and leaves the chat column
   * and the site's own sidebar on screen beside the slide. That is not
   * presenting, and asking the user to find a second button to make it so is
   * exactly the kind of step this product should not have.
   *
   * Requested on mount rather than from the Present button because the overlay
   * element does not exist until now; the click is still within the browser's
   * transient activation window, which is what makes the request legal.
   *
   * If it is refused — an embedding without the permission, or a browser that
   * has decided the gesture expired — presenting continues in the pane, and the
   * toggle in the corner (or F) is still there. `autoEntered` tracks whether we
   * were the ones who asked, so leaving fullscreen only ends the presentation
   * when entering it began one.
   */
  const autoEntered = useRef(false);

  useEffect(() => {
    const el = rootRef.current;
    // Take focus from whatever opened this (the Present button, a page thumb):
    // a focused control behind the overlay would act on Enter and Space too.
    el?.focus({ preventScroll: true });
    if (!el?.requestFullscreen) return;
    el.requestFullscreen()
      .then(() => { autoEntered.current = true; })
      .catch(() => { autoEntered.current = false; });
  }, []);

  useEffect(() => {
    const sync = () => {
      const on = !!document.fullscreenElement;
      setIsFullscreen(on);
      // Escape leaves fullscreen before any keydown handler sees it, so this is
      // the only place that can treat "left fullscreen" as "done presenting".
      if (!on && autoEntered.current) {
        autoEntered.current = false;
        onClose();
      }
    };
    document.addEventListener('fullscreenchange', sync);
    return () => document.removeEventListener('fullscreenchange', sync);
  }, [onClose]);

  // Leaving by any other route (the X, or Escape while not fullscreen) should
  // not stay fullscreen behind an editor nobody is presenting from.
  useEffect(() => () => {
    if (document.fullscreenElement) void document.exitFullscreen().catch(() => {});
  }, []);

  const toggleFullscreen = useCallback(() => {
    const el = rootRef.current;
    if (!el) return;
    // Failures are swallowed: some embeddings refuse fullscreen outright, and
    // presenting in the pane still works.
    if (document.fullscreenElement) {
      // Asked for by hand, so leaving must NOT end the presentation — only the
      // automatic entry on mount carries that meaning.
      autoEntered.current = false;
      void document.exitFullscreen().catch(() => {});
    } else {
      void el.requestFullscreen?.().catch(() => {});
    }
  }, []);

  // ── Keyboard ──────────────────────────────────────────────────────────────
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.ctrlKey || e.metaKey) return;
      const key = e.key;

      // Alt+P / Alt+U are PowerPoint's own play and mute keys.
      if (e.altKey) {
        if (key === 'p' || key === 'P') { e.preventDefault(); toggleVideos(); }
        else if (key === 'u' || key === 'U') { e.preventDefault(); toggleMute(); }
        return;
      }

      if (/^[0-9]$/.test(key)) {
        e.preventDefault();
        setTyped((t) => (t + key).slice(-4));
        if (typedTimer.current) clearTimeout(typedTimer.current);
        typedTimer.current = setTimeout(() => setTyped(''), 2500);
        return;
      }

      const isNav = ['ArrowRight', 'ArrowDown', ' ', 'PageDown', 'Enter', 'ArrowLeft', 'ArrowUp',
        'PageUp', 'Backspace', 'Home', 'End', 'n', 'N', 'p', 'P'].includes(key);

      // A blanked screen comes back on the next key, without moving on — the
      // presenter pressed it to bring the slide back, not to skip it.
      if (blank && (isNav || key === 'Escape')) {
        e.preventDefault();
        setBlank(null);
        return;
      }

      switch (key) {
        case 'Enter': {
          e.preventDefault();
          if (typed) {
            const to = slideFromTyped(typed, artboards.length);
            setTyped('');
            if (to !== null) setIndex(to);
          } else go(1);
          wakeChrome();
          break;
        }
        case 'ArrowRight': case 'ArrowDown': case ' ': case 'PageDown': case 'n': case 'N':
          e.preventDefault(); setTyped(''); go(1); wakeChrome(); break;
        case 'ArrowLeft': case 'ArrowUp': case 'PageUp': case 'Backspace': case 'p': case 'P':
          e.preventDefault(); setTyped(''); go(-1); wakeChrome(); break;
        case 'Home': e.preventDefault(); setIndex(0); wakeChrome(); break;
        case 'End': e.preventDefault(); setIndex(artboards.length - 1); wakeChrome(); break;
        case 'b': case 'B': case '.':
          e.preventDefault(); setBlank((b) => (b === 'black' ? null : 'black')); break;
        case 'w': case 'W': case ',':
          e.preventDefault(); setBlank((b) => (b === 'white' ? null : 'white')); break;
        case 'k': case 'K':
          e.preventDefault(); toggleVideos(); break;
        case 'm': case 'M':
          e.preventDefault(); toggleMute(); break;
        case 'f': case 'F':
          e.preventDefault(); toggleFullscreen(); break;
        case '?': case 'h': case 'H':
          e.preventDefault(); setShowHelp((s) => !s); wakeChrome(); break;
        case 's': case 'S':
          e.preventDefault(); setShowNotes((v) => !v); break;
        case '+': case '=':
          if (showNotes) { e.preventDefault(); setNotesPx((px) => Math.min(NOTES_MAX_PX, px + 2)); }
          break;
        case '-': case '_':
          if (showNotes) { e.preventDefault(); setNotesPx((px) => Math.max(NOTES_MIN_PX, px - 2)); }
          break;
        case 'Escape':
          if (showHelp) { setShowHelp(false); break; }
          // Browsers leave fullscreen on Escape themselves; closing as well
          // would exit presenting on the keypress meant to leave fullscreen.
          if (!document.fullscreenElement) onClose();
          break;
        default: break;
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [go, onClose, artboards.length, wakeChrome, blank, typed, showHelp, showNotes,
      toggleVideos, toggleMute, toggleFullscreen]);

  // ── The slide itself ──────────────────────────────────────────────────────
  /**
   * Every composition on the slide runs; the ordinary layers between them are
   * drawn as images. Both halves are rebuilt whenever the slide changes, and
   * every frame is torn down on the way out — a live document left mounted
   * behind the next slide keeps animating and keeps its memory. Videos mount
   * and unmount with their slide, which is what stops them.
   */
  useEffect(() => {
    let cancelled = false;
    for (const h of hostsRef.current.values()) h.destroy();
    hostsRef.current.clear();
    setRasters({});

    if (!project || !current) return undefined;

    void (async () => {
      for (const [i, piece] of pieces.entries()) {
        if (cancelled) return;

        if (piece.kind === 'raster') {
          const url = await renderLayersToDataURL(
            project, piece.layerIds, current.size.width, current.size.height,
          ).catch(() => '');
          if (cancelled || !url) continue;
          setRasters((prev) => ({ ...prev, [i]: url }));
          continue;
        }
        if (piece.kind === 'video') continue;

        const layer = project.layers[piece.layerId] as ImageLayer | undefined;
        const source = layer?.composition;
        const mount = mountsRef.current.get(piece.layerId);
        if (!source || !mount) continue;

        const resolved = await resolveComposition(source);
        if (cancelled || !resolved) continue;
        const prepared = prepareFromSource(resolved.html, source, resolved.manifest, {
          // The whole reason this screen exists: let the entrance play.
          poseTime: 'live',
        });
        const host = new CompositionHost(mount, {
          html: prepared.html,
          frameWidth: prepared.width,
          frameHeight: prepared.height,
        });
        hostsRef.current.set(piece.layerId, host);
        void host.mount();
        if (cancelled) { host.destroy(); hostsRef.current.delete(piece.layerId); }
      }
    })();

    return () => {
      cancelled = true;
      for (const h of hostsRef.current.values()) h.destroy();
      hostsRef.current.clear();
    };
  }, [project, current, pieces]);

  if (!project || !current) return null;

  const atStart = index === 0;
  const atEnd = index === artboards.length - 1;

  return (
    <div
      ref={rootRef}
      tabIndex={-1}
      className="fixed inset-0 z-[100] bg-black select-none outline-none"
      onMouseMove={wakeChrome}
      style={{ cursor: chromeVisible ? 'default' : 'none' }}
    >
      {/* The stage: the space the slide is centred in (all of it, or the part
          above the notes strip). Clicks pass through to the halves below. */}
      <div
        className="absolute inset-x-0 top-0 flex items-center justify-center pointer-events-none"
        style={{ height: stageH, zIndex: 1 }}
      >
      {/* The slide, letterboxed. It sits ABOVE the click halves but lets
          clicks through (pointer-events: none), so a click anywhere moves the
          deck — except on a video, which takes its own clicks. */}
      <div
        className="relative overflow-hidden"
        style={{
          width: current.size.width * scale,
          height: current.size.height * scale,
          backgroundColor:
            current.background.type === 'color' ? current.background.color : '#000000',
          zIndex: 1,
          pointerEvents: 'none',
        }}
      >
        {/* The slide's pieces, stacked in the page's own z-order. Absolutely
            positioned rather than flowed, so a block and the graphic over it
            land exactly where the canvas puts them. */}
        {pieces.map((piece, i) => {
          if (piece.kind === 'raster') {
            const url = rasters[i];
            return url ? (
              <img
                key={`raster-${i}`}
                src={url}
                alt=""
                draggable={false}
                className="absolute inset-0 w-full h-full"
                style={{ zIndex: pieces.length - i }}
              />
            ) : null;
          }

          const layer = project.layers[piece.layerId] as ImageLayer | undefined;
          if (!layer) return null;
          const box = layer.transform;

          if (piece.kind === 'video') {
            const video = layerVideo(layer);
            if (!video) return null;
            return (
              <PresentVideo
                key={`${current.id}:${piece.layerId}`}
                video={video}
                poster={posterOf(project, layer)}
                showControls={chromeVisible}
                register={(el) => {
                  if (el) videosRef.current.set(piece.layerId, el);
                  else videosRef.current.delete(piece.layerId);
                }}
                style={{
                  left: box.x * scale,
                  top: box.y * scale,
                  width: box.width * scale,
                  height: box.height * scale,
                  opacity: box.opacity ?? 1,
                  transform: box.rotation ? `rotate(${box.rotation}deg)` : undefined,
                  transformOrigin: 'center center',
                  zIndex: pieces.length - i,
                }}
              />
            );
          }

          const frameW = layer.composition?.frameWidth || box.width || current.size.width;
          const frameH = layer.composition?.frameHeight || box.height || current.size.height;
          // The document lays out at its own frame, then scales into the box the
          // layer occupies — the same two-step the canvas overlay uses, so a
          // block presents at the size it was designed and placed at.
          const fit = Math.min(box.width / Math.max(1, frameW), box.height / Math.max(1, frameH));
          return (
            <div
              key={piece.layerId}
              className="absolute origin-top-left"
              style={{
                left: box.x * scale,
                top: box.y * scale,
                width: frameW,
                height: frameH,
                transform: `scale(${fit * scale})`,
                opacity: box.opacity ?? 1,
                zIndex: pieces.length - i,
              }}
              ref={(el) => {
                if (el) mountsRef.current.set(piece.layerId, el);
                else mountsRef.current.delete(piece.layerId);
              }}
            />
          );
        })}
      </div>
      </div>

      {/* The next slide's videos, loading ahead and never shown. */}
      {upcomingVideos.map((url) => (
        <video key={`ahead:${url}`} src={url} preload="auto" muted playsInline className="hidden" aria-hidden />
      ))}

      {/* Click targets: the halves of the screen, which is how every other
          presenter behaves and needs no explaining. */}
      <button
        aria-label="Previous slide"
        onClick={() => go(-1)}
        disabled={atStart}
        className="absolute inset-y-0 left-0 w-1/3 cursor-default focus:outline-none focus-visible:ring-2 focus-visible:ring-white/40"
      />
      <button
        aria-label="Next slide"
        onClick={() => go(1)}
        disabled={atEnd}
        className="absolute inset-y-0 right-0 w-2/3 cursor-default focus:outline-none focus-visible:ring-2 focus-visible:ring-white/40"
      />

      {/* B / W: the whole screen, above the slide, below the controls. */}
      {blank && (
        <button
          aria-label="Show the slide again"
          onClick={() => setBlank(null)}
          className="absolute inset-0 cursor-default"
          style={{ zIndex: 2, background: blank === 'black' ? '#000' : '#fff' }}
        />
      )}

      {/* A slide number being typed, before Enter. */}
      {typed && (
        <div className="absolute top-6 left-1/2 -translate-x-1/2 rounded-md bg-black/70 px-4 py-2 text-white text-lg tabular-nums" style={{ zIndex: 4 }}>
          Go to slide {typed}
        </div>
      )}

      {showHelp && (
        <div
          className="absolute left-1/2 top-1/2 -translate-x-1/2 -translate-y-1/2 rounded-xl bg-black/85 border border-white/15 px-6 py-5 text-white text-sm shadow-2xl"
          style={{ zIndex: 4, minWidth: 380 }}
          onClick={() => setShowHelp(false)}
        >
          <div className="text-xs uppercase tracking-wider text-white/60 mb-3">Presenting</div>
          <table className="w-full">
            <tbody>
              {SHORTCUTS.map(([keys, what]) => (
                <tr key={keys}>
                  <td className="py-1 pr-6 text-white/70 whitespace-nowrap">{keys}</td>
                  <td className="py-1">{what}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {/* Speaker notes: the presenter's own strip under the slide, on S. */}
      {notesVisible && (
        <div
          data-testid="present-notes"
          className="absolute inset-x-0 bottom-0 flex flex-col border-t border-white/10"
          style={{ height: notesH, zIndex: 3, background: '#0c0c0e', cursor: 'default' }}
          onClick={(e) => e.stopPropagation()}
        >
          <div className="flex items-center justify-between gap-4 px-6 pt-3 pb-2 text-xs">
            <div className="flex items-center gap-3 min-w-0 text-white/55">
              <span className="uppercase tracking-wider text-white/70">Notes</span>
              <span className="tabular-nums">Slide {index + 1} of {artboards.length}</span>
              <span className="truncate">
                {atEnd ? 'Last slide' : <>Next: <span className="text-white/75">{artboards[index + 1]?.name}</span></>}
              </span>
            </div>
            <div className="flex items-center gap-1 text-white/70">
              <span className="tabular-nums mr-2" title="Time since you started presenting">
                <Elapsed since={startedAt.current} />
              </span>
              <button
                onClick={() => setNotesPx((px) => Math.max(NOTES_MIN_PX, px - 2))}
                aria-label="Smaller notes"
                title="Smaller notes (−)"
                className="p-1.5 rounded-md hover:text-white hover:bg-white/10 transition-colors"
              >
                <Minus size={14} />
              </button>
              <button
                onClick={() => setNotesPx((px) => Math.min(NOTES_MAX_PX, px + 2))}
                aria-label="Bigger notes"
                title="Bigger notes (+)"
                className="p-1.5 rounded-md hover:text-white hover:bg-white/10 transition-colors"
              >
                <Plus size={14} />
              </button>
              <button
                onClick={() => setShowNotes(false)}
                aria-label="Hide notes"
                title="Hide notes (S)"
                className="p-1.5 rounded-md hover:text-white hover:bg-white/10 transition-colors"
              >
                <X size={14} />
              </button>
            </div>
          </div>
          <div
            key={current.id}
            className="flex-1 overflow-y-auto px-6 pb-4"
            style={{ fontSize: notesPx, lineHeight: 1.55 }}
          >
            {current.notes?.trim() ? (
              <div className="text-white/90 whitespace-pre-wrap max-w-[1400px]">{current.notes}</div>
            ) : (
              <div className="text-white/35 italic">No notes for this slide.</div>
            )}
          </div>
        </div>
      )}

      {/* Chrome. Fades rather than moving, so nothing shifts under the cursor.
          It sits on top of the notes strip when that is open. */}
      <div
        className={`absolute inset-x-0 flex items-center justify-between px-5 py-4 transition-opacity duration-300 ${
          chromeVisible ? 'opacity-100' : 'opacity-0 pointer-events-none'
        }`}
        style={{ bottom: notesH, background: 'linear-gradient(to top, rgba(0,0,0,0.55), transparent)', zIndex: 3 }}
      >
        <div className="flex items-center gap-1">
          <button
            onClick={() => go(-1)}
            disabled={atStart}
            aria-label="Previous slide"
            className="p-2 rounded-md text-white/80 hover:text-white hover:bg-white/10 disabled:opacity-30 disabled:hover:bg-transparent transition-colors"
          >
            <ChevronLeft size={20} />
          </button>
          <button
            onClick={() => go(1)}
            disabled={atEnd}
            aria-label="Next slide"
            className="p-2 rounded-md text-white/80 hover:text-white hover:bg-white/10 disabled:opacity-30 disabled:hover:bg-transparent transition-colors"
          >
            <ChevronRight size={20} />
          </button>
          <span className="ml-2 text-sm text-white/70 tabular-nums">
            {index + 1} / {artboards.length}
          </span>
        </div>

        <div className="flex items-center gap-1">
          <button
            onClick={() => setShowNotes((v) => !v)}
            aria-pressed={showNotes}
            aria-label="Speaker notes"
            title="Speaker notes (S)"
            className={`p-2 rounded-md hover:text-white hover:bg-white/10 transition-colors ${showNotes ? 'text-white bg-white/10' : 'text-white/80'}`}
          >
            <StickyNote size={18} />
          </button>
          <button
            onClick={() => setShowHelp((s) => !s)}
            aria-label="Keyboard shortcuts"
            title="Keyboard shortcuts (?)"
            className="p-2 rounded-md text-white/80 hover:text-white hover:bg-white/10 transition-colors"
          >
            <Keyboard size={18} />
          </button>
          <button
            onClick={toggleFullscreen}
            aria-label={isFullscreen ? 'Leave fullscreen' : 'Fullscreen'}
            title={isFullscreen ? 'Leave full screen (F)' : 'Full screen (F)'}
            className="p-2 rounded-md text-white/80 hover:text-white hover:bg-white/10 transition-colors"
          >
            {isFullscreen ? <Minimize2 size={18} /> : <Maximize2 size={18} />}
          </button>
          <button
            onClick={onClose}
            aria-label="Exit presenting"
            title="Stop presenting (Esc)"
            className="p-2 rounded-md text-white/80 hover:text-white hover:bg-white/10 transition-colors"
          >
            <X size={18} />
          </button>
        </div>
      </div>
    </div>
  );
}
