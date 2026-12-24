import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ensureWhisperModel } from "../services/teleprompter-asr";
import { canSaveToCloud, saveMediaToCloudFor } from "../services/cloud-save-host";
import { Teleprompter } from "../components/editor/Teleprompter";
import { Compositor } from "./core/compositor";
import { Recorder, recordingSupport, type RecorderState } from "./core/recorder";
import { outputFormat } from "./core/recordingLayout";
import { SoloCapture, type SoloSnapshot } from "./core/soloCapture";
import { deleteTake, listTakes, takeFile, takeFileName, type TakeSummary } from "./core/localTakes";
import {
  isFromParent,
  MAX_SCRIPT,
  PHONE_SENT_MESSAGE,
  postToParent,
  readInit,
  readParams,
  readPhoneResult,
  readTakeResult,
  shotAspect,
  type TakeResult,
} from "./protocol";
import "./recording.css";
import "./shot-recorder.css";

/**
 * The shot recorder: one board shot, as many takes as it takes.
 *
 * It records through the same core as the website's call and lesson recorder
 * (./core, a copy of the website's lib/recording): camera, screen, or the
 * screen with the camera in the corner, in ONE file at the board's frame
 * shape. Every take is kept on this device first (it survives a reload or a
 * crash and is offered again the next time this shot's recorder opens); Save
 * to Voidspace uploads it and puts it on the shot (./protocol.ts), Download
 * saves the file, Delete removes it. The look and words are the website's
 * (recording.css, components/recording/SoloRecorder + TakesDialog).
 */

type View = "camera" | "review";

interface Upload {
  phase: "uploading" | "done" | "error";
  progress: number;
  message?: string;
}

const SCRIPT_DEBOUNCE_MS = 800;
/** How long to wait for the board to confirm a take before calling it failed. */
const TAKE_RESULT_TIMEOUT_MS = 20000;
/** How long "Record on your phone" waits for the board to say it went out. */
const PHONE_RESULT_TIMEOUT_MS = 15000;
const NAME = "You";

const I = {
  close: "M19 6.41 17.59 5 12 10.59 6.41 5 5 6.41 10.59 12 5 17.59 6.41 19 12 13.41 17.59 19 19 17.59 13.41 12z",
  mic: "M12 14c1.66 0 3-1.34 3-3V5c0-1.66-1.34-3-3-3S9 3.34 9 5v6c0 1.66 1.34 3 3 3zm5-3c0 2.76-2.24 5-5 5s-5-2.24-5-5H5c0 3.53 2.61 6.43 6 6.92V21h2v-3.08c3.39-.49 6-3.39 6-6.92h-2z",
  micOff: "M19 11h-1.7c0 .74-.16 1.43-.43 2.05l1.23 1.23c.56-.98.9-2.09.9-3.28zm-4.02.17c0-.06.02-.11.02-.17V5c0-1.66-1.34-3-3-3S9 3.34 9 5v.18l5.98 5.99zM4.27 3 3 4.27l6.01 6.01V11c0 1.66 1.33 3 2.99 3 .22 0 .44-.03.65-.08l1.66 1.66c-.71.33-1.5.52-2.31.52-2.76 0-5.3-2.1-5.3-5.1H5c0 3.41 2.72 6.23 6 6.72V21h2v-3.28c.91-.13 1.77-.45 2.55-.9l4.17 4.18L21 19.73 4.27 3z",
  cam: "M17 10.5V7c0-.55-.45-1-1-1H4c-.55 0-1 .45-1 1v10c0 .55.45 1 1 1h12c.55 0 1-.45 1-1v-3.5l4 4v-11l-4 4z",
  camOff: "M21 6.5l-4 4V7c0-.55-.45-1-1-1H9.82L21 17.18V6.5zM3.27 2 2 3.27 4.73 6H4c-.55 0-1 .45-1 1v10c0 .55.45 1 1 1h12c.21 0 .39-.08.55-.18L19.73 21 21 19.73 3.27 2z",
  present: "M21 3H3c-1.11 0-2 .89-2 2v14c0 1.11.89 2 2 2h18c1.11 0 2-.89 2-2V5c0-1.11-.89-2-2-2zm0 16.02H3V4.98h18v14.04zM10 12H8l4-4 4 4h-2v4h-4v-4z",
  stopPresent: "M21 3H3c-1.11 0-2 .89-2 2v14c0 1.11.89 2 2 2h18c1.11 0 2-.89 2-2V5c0-1.11-.89-2-2-2zm0 16H3V5h18v14zM9.41 15.95 12 13.36l2.59 2.59L16 14.54l-2.59-2.59L16 9.36l-1.41-1.41L12 10.54 9.41 7.95 8 9.36l2.59 2.59L8 14.54z",
  gear: "M19.14 12.94c.04-.3.06-.61.06-.94 0-.32-.02-.64-.07-.94l2.03-1.58a.49.49 0 0 0 .12-.61l-1.92-3.32a.488.488 0 0 0-.59-.22l-2.39.96c-.5-.38-1.03-.7-1.62-.94l-.36-2.54a.484.484 0 0 0-.48-.41h-3.84c-.24 0-.43.17-.47.41l-.36 2.54c-.59.24-1.13.57-1.62.94l-2.39-.96c-.22-.08-.47 0-.59.22L2.74 8.87c-.12.21-.08.47.12.61l2.03 1.58c-.05.3-.09.63-.09.94s.02.64.07.94l-2.03 1.58a.49.49 0 0 0-.12.61l1.92 3.32c.12.22.37.29.59.22l2.39-.96c.5.38 1.03.7 1.62.94l.36 2.54c.05.24.24.41.48.41h3.84c.24 0 .44-.17.47-.41l.36-2.54c.59-.24 1.13-.56 1.62-.94l2.39.96c.22.08.47 0 .59-.22l1.92-3.32c.12-.22.07-.47-.12-.61l-2.01-1.58zM12 15.6c-1.98 0-3.6-1.62-3.6-3.6s1.62-3.6 3.6-3.6 3.6 1.62 3.6 3.6-1.62 3.6-3.6 3.6z",
  lines: "M3 17h12v-2H3v2zm0-10v2h18V7H3zm0 6h18v-2H3v2z",
  record: "M12 7a5 5 0 1 0 0 10 5 5 0 0 0 0-10z",
  stop: "M7 7h10v10H7z",
  pause: "M6 19h4V5H6v14zm8-14v14h4V5h-4z",
  play: "M8 5v14l11-7z",
  again: "M12 5V1L7 6l5 5V7c3.31 0 6 2.69 6 6s-2.69 6-6 6-6-2.69-6-6H4c0 4.42 3.58 8 8 8s8-3.58 8-8-3.58-8-8-8z",
  phone: "M17 1.01 7 1c-1.1 0-2 .9-2 2v18c0 1.1.9 2 2 2h10c1.1 0 2-.9 2-2V3c0-1.1-.9-1.99-2-1.99zM17 19H7V5h10v14z",
  takes: "M4 6H2v14c0 1.1.9 2 2 2h14v-2H4V6zm16-4H8c-1.1 0-2 .9-2 2v12c0 1.1.9 2 2 2h12c1.1 0 2-.9 2-2V4c0-1.1-.9-2-2-2zm-8 12.5v-9l6 4.5-6 4.5z",
  video: "M17 10.5V7c0-.55-.45-1-1-1H4c-.55 0-1 .45-1 1v10c0 .55.45 1 1 1h12c.55 0 1-.45 1-1v-3.5l4 4v-11l-4 4z",
  check: "M12 2C6.48 2 2 6.48 2 12s4.48 10 10 10 10-4.48 10-10S17.52 2 12 2zm-2 15-5-5 1.41-1.41L10 14.17l7.59-7.59L19 8l-9 9z",
  cloud: "M19.35 10.04A7.49 7.49 0 0 0 12 4C9.11 4 6.6 5.64 5.35 8.04A5.994 5.994 0 0 0 0 14c0 3.31 2.69 6 6 6h13c2.76 0 5-2.24 5-5 0-2.64-2.05-4.78-4.65-4.96zM14 13v4h-4v-4H7l5-5 5 5h-3z",
  download: "M5 20h14v-2H5v2zm14-11h-4V3H9v6H5l7 7 7-7z",
  trash: "M6 19c0 1.1.9 2 2 2h8c1.1 0 2-.9 2-2V7H6v12zM19 4h-3.5l-1-1h-5l-1 1H5v2h14V4z",
};

const Icon: React.FC<{ d: string }> = ({ d }) => (
  <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
    <path d={d} />
  </svg>
);

/** Largest box of `ratio` that fits in w×h. */
function fitBox(w: number, h: number, ratio: number): { width: number; height: number } {
  if (w <= 0 || h <= 0) return { width: 0, height: 0 };
  return w / h > ratio
    ? { width: Math.round(h * ratio), height: Math.round(h) }
    : { width: Math.round(w), height: Math.round(w / ratio) };
}

function clock(sec: number) {
  const t = Math.max(0, Math.floor(sec));
  const h = Math.floor(t / 3600);
  const m = Math.floor((t % 3600) / 60);
  const ss = String(t % 60).padStart(2, "0");
  return h ? `${h}:${String(m).padStart(2, "0")}:${ss}` : `${m}:${ss}`;
}
function size(b: number) {
  if (b >= 1024 ** 3) return `${(b / 1024 ** 3).toFixed(1)} GB`;
  if (b >= 1024 ** 2) return `${Math.round(b / 1024 ** 2)} MB`;
  return `${Math.max(1, Math.round(b / 1024))} KB`;
}
function when(ms: number) {
  return new Date(ms).toLocaleString([], { day: "numeric", month: "short", hour: "numeric", minute: "2-digit" });
}
/** "Intro · Take 3" → "Take 3" (what the board shows on the shot). */
function takeLabel(t: { title: string }) {
  return /\b(Take \d+)$/.exec(t.title)?.[1] ?? t.title;
}
function takeNumber(t: { title: string }) {
  const m = /\bTake (\d+)$/.exec(t.title);
  return m ? Number(m[1]) : 0;
}

export const ShotRecorder: React.FC = () => {
  const params = useMemo(() => readParams(window.location.search), []);
  const embedded = window.parent !== window;
  const takeRef = `shot:${params.boardId}:${params.shotId}`;

  const cap = useMemo(() => new SoloCapture(), []);
  const [snap, setSnap] = useState<SoloSnapshot>(() => cap.snapshot());
  const [rec, setRec] = useState<Recorder | null>(null);
  const [state, setState] = useState<RecorderState>({ phase: "idle" });
  const [count, setCount] = useState(0);
  const [, setNow] = useState(0);
  const [message, setMessage] = useState("");

  const [title, setTitle] = useState("");
  const [script, setScript] = useState("");
  const [aspect, setAspect] = useState(params.aspect);
  /** Typing lines in place of a prompter (an empty shot opens on this). */
  const [editingLines, setEditingLines] = useState(false);
  const [showLines, setShowLines] = useState(true);
  const [devicesOpen, setDevicesOpen] = useState(false);
  const [confirmClose, setConfirmClose] = useState(false);

  const [view, setView] = useState<View>("camera");
  const [takes, setTakes] = useState<TakeSummary[]>([]);
  /** Saved to Voidspace this session (no longer on the device): shown as done. */
  const [savedTakes, setSavedTakes] = useState<TakeSummary[]>([]);
  const [uploads, setUploads] = useState<Record<string, Upload>>({});
  const [confirming, setConfirming] = useState<string | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [reviewUrl, setReviewUrl] = useState<string | null>(null);
  const [takesOpen, setTakesOpen] = useState(false);
  /** The takes list opened by itself because earlier takes were found. */
  const [fromLastTime, setFromLastTime] = useState(false);
  /** "Record on your phone": nothing yet, on its way, or the board's answer. */
  /** "Saved" after a take lands on the shot: the review closes, so say where it went. */
  const [savedNote, setSavedNote] = useState("");
  const [phone, setPhone] = useState<{ state: "idle" | "sending" | "done"; ok?: boolean; message?: string }>({
    state: "idle",
  });

  const recording = state.phase === "recording" || state.phase === "paused";
  const paused = state.phase === "paused";
  const busy = state.phase === "starting" || state.phase === "stopping";
  const live = count > 0 || recording || busy;
  const support = useMemo(() => recordingSupport(), []);
  const ratio = shotAspect(aspect) ?? 16 / 9;

  const recRef = useRef<Recorder | null>(null);
  recRef.current = rec;
  const recordingRef = useRef(false);
  recordingRef.current = recording;
  const takeCounter = useRef(0);
  const takesRef = useRef<TakeSummary[]>([]);
  takesRef.current = takes;
  const titleRef = useRef(title);
  titleRef.current = title;
  const ratioRef = useRef(ratio);
  ratioRef.current = ratio;

  // ── The picture: a preview compositor until Record, then the recorder's ──
  const canvasHost = useRef<HTMLDivElement>(null);
  const preview = useRef<Compositor | null>(null);

  const mount = useCallback((canvas: HTMLCanvasElement | null) => {
    const host = canvasHost.current;
    if (!host) return;
    for (const c of Array.from(host.querySelectorAll("canvas"))) if (c !== canvas) c.remove();
    if (canvas && canvas.parentElement !== host) {
      canvas.className = "shot__canvas";
      host.prepend(canvas);
    }
  }, []);

  const startPreview = useCallback(() => {
    preview.current?.stop();
    const fmt = outputFormat({ screenShare: false, aspect: ratioRef.current });
    const p = new Compositor({ ...fmt, pip: true, labels: false });
    p.setSources(cap.sources(NAME), "me");
    p.start();
    preview.current = p;
    mount(p.canvas);
  }, [cap, mount]);

  const refreshTakes = useCallback(async () => {
    const all = await listTakes().catch(() => [] as TakeSummary[]);
    const mine = all.filter((t) => t.ref === takeRef);
    setTakes(mine);
    return mine;
  }, [takeRef]);

  useEffect(() => {
    cap.onChange = (s) => {
      setSnap(s);
      if (s.problem) setMessage(s.problem);
      const sources = cap.sources(NAME);
      if (recRef.current && recordingRef.current) recRef.current.update(sources, "me");
      else preview.current?.setSources(sources, "me");
    };
    startPreview();
    void cap.open();
    ensureWhisperModel();
    // Takes left on this device for this shot (also ones a closed or crashed
    // tab was recording) are offered again.
    void refreshTakes().then((mine) => {
      if (mine.length) {
        setFromLastTime(true);
        setTakesOpen(true);
      }
    });
    return () => {
      preview.current?.stop();
      preview.current = null;
      const r = recRef.current;
      if (r && recordingRef.current) void r.stop();
      setTimeout(() => cap.dispose(), recordingRef.current ? 3000 : 0);
    };
  }, [cap, startPreview, refreshTakes]);

  // A new frame shape (from the board) rebuilds the preview; never mid-take.
  const previewRatio = useRef(ratio);
  useEffect(() => {
    if (previewRatio.current === ratio) return;
    previewRatio.current = ratio;
    if (!recordingRef.current && preview.current) startPreview();
  }, [ratio, startPreview]);

  // The timer.
  useEffect(() => {
    if (!recording) return;
    const t = setInterval(() => setNow(Date.now()), 500);
    return () => clearInterval(t);
  }, [recording]);

  // ── Talking to the board ──────────────────────────────────────────────────
  const userEditedScript = useRef(false);
  /** Waiting for the board to confirm the take we just sent (one at a time). */
  const takeResultWaiter = useRef<((r: TakeResult) => void) | null>(null);
  const phoneResultWaiter = useRef<((r: TakeResult) => void) | null>(null);
  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      if (!isFromParent(event)) return;
      const phoneResult = readPhoneResult(event.data, params.shotId);
      if (phoneResult) {
        const resolve = phoneResultWaiter.current;
        phoneResultWaiter.current = null;
        resolve?.(phoneResult);
        return;
      }
      const result = readTakeResult(event.data, params.shotId);
      if (result) {
        const resolve = takeResultWaiter.current;
        takeResultWaiter.current = null;
        resolve?.(result);
        return;
      }
      const init = readInit(event.data, params.shotId);
      if (!init) return;
      setTitle(init.title);
      // A second session on the same shot goes on from its takes ("Take 3"),
      // instead of adding another "Take 1" beside the first one.
      takeCounter.current = Math.max(takeCounter.current, init.takeCount);
      if (!userEditedScript.current) {
        setScript(init.script);
        setEditingLines(!init.script.trim());
      }
      if (init.aspect) setAspect(init.aspect);
    };
    window.addEventListener("message", onMessage);
    postToParent({ type: "voidspace:recorder-ready", shotId: params.shotId });
    // Opened on its own (no board): start with the lines box, since no script will arrive.
    if (!embedded) setEditingLines(true);
    return () => window.removeEventListener("message", onMessage);
  }, [params.shotId, embedded]);

  // Debounced script edits go back to the shot.
  const scriptTimer = useRef<number | null>(null);
  const pendingScript = useRef<string | null>(null);
  const flushScript = useCallback(() => {
    if (scriptTimer.current) window.clearTimeout(scriptTimer.current);
    scriptTimer.current = null;
    if (pendingScript.current !== null) {
      postToParent({ type: "voidspace:recorder-script", shotId: params.shotId, script: pendingScript.current });
      pendingScript.current = null;
    }
  }, [params.shotId]);
  const onScriptChange = (raw: string) => {
    const next = raw.slice(0, MAX_SCRIPT);
    userEditedScript.current = true;
    setScript(next);
    pendingScript.current = next;
    if (scriptTimer.current) window.clearTimeout(scriptTimer.current);
    scriptTimer.current = window.setTimeout(flushScript, SCRIPT_DEBOUNCE_MS);
  };
  useEffect(() => () => flushScript(), [flushScript]);

  // ── Stage sizing ──────────────────────────────────────────────────────────
  const areaRef = useRef<HTMLDivElement>(null);
  const [area, setArea] = useState({ w: 0, h: 0 });
  useEffect(() => {
    const el = areaRef.current;
    if (!el) return;
    const ro = new ResizeObserver(([entry]) => {
      const r = entry.contentRect;
      setArea({ w: r.width, h: r.height });
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  const box = fitBox(area.w, area.h, ratio);
  // The teleprompter pins itself over [data-tour='preview'] and re-measures on
  // window resize; tell it when the stage moves for any other reason.
  useEffect(() => {
    const id = requestAnimationFrame(() => window.dispatchEvent(new Event("resize")));
    return () => cancelAnimationFrame(id);
  }, [box.width, box.height, view, editingLines, takes.length, phone.state]);

  // ── Review: play a take from this device ─────────────────────────────────
  useEffect(() => {
    if (view !== "review" || !selectedId) return;
    let url: string | null = null;
    let gone = false;
    void takeFile(selectedId).then((f) => {
      if (gone || !f) return;
      url = URL.createObjectURL(f.blob);
      setReviewUrl(url);
    });
    return () => {
      gone = true;
      if (url) URL.revokeObjectURL(url);
      setReviewUrl(null);
    };
  }, [view, selectedId]);

  const review = (id: string) => {
    setSelectedId(id);
    setView("review");
    setTakesOpen(false);
    setConfirming(null);
  };

  const backToCamera = () => {
    setView("camera");
    setConfirming(null);
  };

  // ── Recording ─────────────────────────────────────────────────────────────
  const cancelled = useRef(false);

  const finished = useCallback(
    async (take: TakeSummary, why?: string) => {
      setRec(null);
      startPreview();
      await refreshTakes();
      if (why) setMessage(why);
      review(take.id);
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [refreshTakes, startPreview],
  );

  const start = async () => {
    const n = Math.max(takeCounter.current, ...takesRef.current.map(takeNumber)) + 1;
    takeCounter.current = n;
    const r = new Recorder({
      title: `${titleRef.current.trim() || "Shot"} · Take ${n}`,
      ref: takeRef,
      hd: false, // 1080p when a screen is shared, else 720p (decided at start)
      aspect: ratioRef.current,
      pip: true,
      labels: false,
      onState: (s) => {
        setState({ ...s });
        if (s.phase === "error") {
          if (s.message) setMessage(s.message);
          setRec(null);
          startPreview();
        }
        if (s.phase === "done" && s.take) void finished(s.take, s.message);
      },
    });
    setRec(r);
    recRef.current = r;
    await r.start(cap.sources(NAME), "me");
    if (r.state.phase === "recording") {
      recordingRef.current = true;
      preview.current?.stop();
      preview.current = null;
      mount(r.canvas);
    }
  };

  const record = async () => {
    if (!support.ok) {
      setMessage(support.why || "This browser cannot record.");
      return;
    }
    setMessage("");
    setSavedNote("");
    setDevicesOpen(false);
    setEditingLines(false);
    setView("camera");
    flushScript();
    cancelled.current = false;
    for (let n = 3; n > 0; n--) {
      setCount(n);
      await new Promise((r) => setTimeout(r, 1000));
      if (cancelled.current) return;
    }
    setCount(0);
    await start();
  };

  const cancelCountdown = () => {
    cancelled.current = true;
    setCount(0);
  };

  const stop = async () => {
    setConfirmClose(false);
    await recRef.current?.stop();
  };

  // ── Takes ─────────────────────────────────────────────────────────────────
  const patchUpload = (id: string, u: Upload | null) =>
    setUploads((all) => {
      const next = { ...all };
      if (u) next[id] = u;
      else delete next[id];
      return next;
    });

  /** Post a take and wait for the board to say it is on the shot. */
  const sendTake = (msg: Parameters<typeof postToParent>[0]): Promise<TakeResult> =>
    new Promise((resolve) => {
      // A previous wait that never got its answer is over.
      takeResultWaiter.current?.({ ok: false });
      const timer = window.setTimeout(() => {
        if (takeResultWaiter.current === done) takeResultWaiter.current = null;
        resolve({ ok: false, message: "The board didn't answer. Your take is still on this device. Try again." });
      }, TAKE_RESULT_TIMEOUT_MS);
      const done = (r: TakeResult) => {
        window.clearTimeout(timer);
        resolve(r);
      };
      takeResultWaiter.current = done;
      postToParent(msg);
    });

  /** Uploaded already: a retry after the board said no re-sends, never re-uploads. */
  const uploadedUrl = useRef<Record<string, string>>({});

  const saveTake = async (t: TakeSummary) => {
    if (!embedded || !params.boardId || !canSaveToCloud()) {
      patchUpload(t.id, {
        phase: "error",
        progress: 0,
        message: "This page can't save takes on its own. Open the recorder from a shot on your board.",
      });
      return;
    }
    patchUpload(t.id, { phase: "uploading", progress: 0 });
    const label = takeLabel(t);
    let url = uploadedUrl.current[t.id];
    if (!url) {
      const file = await takeFile(t.id).catch(() => null);
      const saved = file
        ? await saveMediaToCloudFor(file.blob, t.title, t.ext, "recordings", {
            projectId: params.boardId,
            // Pressing "Save to Voidspace" IS the consent to store it.
            confirmed: true,
            onProgress: (f) => patchUpload(t.id, { phase: "uploading", progress: Math.min(1, Math.max(0, f)) }),
          })
        : null;
      if (!saved) {
        patchUpload(t.id, {
          phase: "error",
          progress: 0,
          message: "Couldn't save this take. It's still on this device. Check your connection and try again.",
        });
        return;
      }
      url = saved.url;
      uploadedUrl.current[t.id] = url;
    }
    patchUpload(t.id, { phase: "uploading", progress: 1 });
    const answer = await sendTake({
      type: "voidspace:recorder-take",
      shotId: params.shotId,
      url,
      durationSec: Math.round(t.durationSec * 10) / 10,
      label,
      keepOpen: true,
    });
    if (!answer.ok) {
      patchUpload(t.id, {
        phase: "error",
        progress: 0,
        message: answer.message || "The board couldn't add this take. It's still on this device. Try again.",
      });
      return;
    }
    // On the shot: the copy on this device is no longer needed.
    patchUpload(t.id, { phase: "done", progress: 1 });
    setSavedTakes((s) => [t, ...s.filter((x) => x.id !== t.id)]);
    setSavedNote(`${label} is saved and on this shot.`);
    if (selectedId === t.id) backToCamera();
    await deleteTake(t.id).catch(() => {});
    await refreshTakes();
  };

  const downloadTake = async (t: TakeSummary) => {
    const f = await takeFile(t.id).catch(() => null);
    if (!f) {
      setMessage("This recording could not be read from this device.");
      return;
    }
    const url = URL.createObjectURL(f.blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = takeFileName(f.meta);
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 60_000);
  };

  const removeTake = async (id: string) => {
    setConfirming(null);
    if (selectedId === id) backToCamera();
    await deleteTake(id).catch(() => {});
    await refreshTakes();
  };

  // ── Leaving ───────────────────────────────────────────────────────────────
  const anyUploading = Object.values(uploads).some((u) => u.phase === "uploading");
  const leave = () => {
    flushScript();
    postToParent({ type: "voidspace:recorder-close" });
  };
  const close = () => {
    if (recording || busy) {
      setConfirmClose(true);
      return;
    }
    if (anyUploading && !window.confirm("A take is still saving. Leave anyway? It stays on this device.")) return;
    cancelCountdown();
    leave();
  };
  const stopAndLeave = async () => {
    await stop();
    leave();
  };
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      if (devicesOpen) setDevicesOpen(false);
      else if (confirming) setConfirming(null);
      else if (takesOpen) setTakesOpen(false);
      else if (confirmClose) setConfirmClose(false);
      else close();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });
  useEffect(() => {
    const onBefore = (e: BeforeUnloadEvent) => {
      if (recordingRef.current) {
        e.preventDefault();
        e.returnValue = "";
      }
    };
    window.addEventListener("beforeunload", onBefore);
    return () => window.removeEventListener("beforeunload", onBefore);
  }, []);

  /**
   * Send this shot to the person's phone. The board does the sending (it has
   * the shot and the session); the app records there, and its takes land on
   * this shot by themselves. Lines being typed go first, so the phone gets them.
   */
  const sendToPhone = () => {
    if (phone.state === "sending") return;
    flushScript();
    setPhone({ state: "sending" });
    new Promise<TakeResult>((resolve) => {
      phoneResultWaiter.current?.({ ok: false });
      const timer = window.setTimeout(() => {
        if (phoneResultWaiter.current === done) phoneResultWaiter.current = null;
        resolve({ ok: false, message: "The board didn't answer. Try again." });
      }, PHONE_RESULT_TIMEOUT_MS);
      const done = (r: TakeResult) => {
        window.clearTimeout(timer);
        resolve(r);
      };
      phoneResultWaiter.current = done;
      postToParent({ type: "voidspace:recorder-phone", shotId: params.shotId });
    }).then((r) =>
      setPhone({
        state: "done",
        ok: r.ok,
        message: r.ok ? PHONE_SENT_MESSAGE : r.message || "Couldn't reach your phone. Try again.",
      }),
    );
  };

  const getMicStream = useCallback(() => (cap.mic ? new MediaStream([cap.mic]) : null), [cap]);

  // ── Render ────────────────────────────────────────────────────────────────
  const selected = takes.find((t) => t.id === selectedId) ?? null;
  const reviewing = view === "review" && selected !== null && !live;
  const prompterOn = !reviewing && !takesOpen && showLines && !editingLines && script.trim().length > 0;
  const allTakes = [...takes, ...savedTakes.filter((s) => !takes.some((t) => t.id === s.id))];
  const elapsed = rec?.elapsedMs ?? 0;

  const takeActions = (t: TakeSummary) => (
    <TakeActions
      take={t}
      upload={uploads[t.id]}
      confirming={confirming === t.id}
      onSave={() => void saveTake(t)}
      onDownload={() => void downloadTake(t)}
      onAskDelete={() => setConfirming(t.id)}
      onCancelDelete={() => setConfirming(null)}
      onDelete={() => void removeTake(t.id)}
    />
  );

  return (
    <div className="vsr vsr-rec shot" role="main" aria-label="Record a take">
      <header className="shot__head">
        <div className="shot__title">
          <div className="vsr-hint">Record</div>
          <div className="vsr-h">{title || "This shot"}</div>
        </div>
        {embedded && params.boardId && (
          <button
            type="button"
            className="vsr-btn vsr-btn--ghost shot__head-btn"
            onClick={sendToPhone}
            disabled={live || phone.state === "sending"}
            title="Record on your phone"
          >
            <Icon d={I.phone} />
            <span className="shot__wide">{phone.state === "sending" ? "Sending…" : "Record on phone"}</span>
          </button>
        )}
        <button
          type="button"
          className="vsr-btn vsr-btn--ghost shot__head-btn"
          onClick={() => {
            setEditingLines(true);
            setView("camera");
          }}
          disabled={live}
          title="Edit lines"
        >
          <Icon d={I.lines} />
          <span className="shot__wide">Edit lines</span>
        </button>
        {allTakes.length > 0 && (
          <button
            type="button"
            className="vsr-btn vsr-btn--ghost shot__head-btn"
            onClick={() => {
              setFromLastTime(false);
              setTakesOpen(true);
            }}
            disabled={live}
          >
            <Icon d={I.takes} />
            Takes<span className="shot__count">{allTakes.length}</span>
          </button>
        )}
        <button
          type="button"
          className="vsr-btn vsr-btn--ghost vsr-btn--icon"
          aria-label="Close"
          title="Close"
          disabled={busy}
          onClick={close}
        >
          <Icon d={I.close} />
        </button>
      </header>

      {savedNote && (
        <div role="status" className="shot__note shot__note--ok">
          <span>{savedNote}</span>
          <button type="button" className="vsr-link" onClick={() => setSavedNote("")}>
            Dismiss
          </button>
        </div>
      )}

      {phone.state === "done" && phone.message && (
        <div role="status" className={`shot__note ${phone.ok ? "shot__note--ok" : "shot__note--warn"}`}>
          <span>{phone.message}</span>
          <button type="button" className="vsr-link" onClick={() => setPhone({ state: "idle" })}>
            Dismiss
          </button>
        </div>
      )}

      <div ref={areaRef} className="shot__area">
        <div
          data-tour="preview"
          className="vsr-rec__stage shot__stage"
          style={{ width: box.width, height: box.height }}
        >
          <div ref={canvasHost} className="shot__canvas-host" style={{ display: reviewing ? "none" : undefined }} />
          {reviewing && reviewUrl && (
            <video key={selected!.id} src={reviewUrl} controls autoPlay playsInline className="shot__player" />
          )}
          {recording && (
            <div
              className={`vsr-pill vsr-rec__pill${paused ? " vsr-pill--paused" : ""}`}
              style={prompterOn ? { top: "auto", bottom: 12 } : undefined}
              role="status"
              aria-label="Recording"
            >
              <span className="vsr-pill__dot" aria-hidden="true" />
              {paused ? "PAUSED" : "REC"}
              <span className="vsr-pill__time">{clock(elapsed / 1000)}</span>
            </div>
          )}
          {count > 0 && (
            <div className="shot__count-down" aria-live="assertive">
              {count}
            </div>
          )}
          {editingLines && !live && !reviewing && (
            <div className="shot__lines">
              <label htmlFor="shot-lines" className="shot__lines-label">
                Your lines
              </label>
              <textarea
                id="shot-lines"
                value={script}
                onChange={(e) => onScriptChange(e.target.value)}
                placeholder="Type or paste what you'll say. It scrolls with your voice while you record."
                maxLength={MAX_SCRIPT}
                className="shot__lines-box"
              />
              <div className="shot__lines-actions">
                <button type="button" className="vsr-btn vsr-btn--primary" onClick={() => setEditingLines(false)}>
                  {script.trim() ? "Done" : "Skip"}
                </button>
              </div>
            </div>
          )}
        </div>
      </div>

      {message ? (
        <p className="shot__msg" role="alert">
          {message}
        </p>
      ) : !recording && !count && !reviewing ? (
        <p className="shot__msg shot__msg--hint">
          Turn on your camera, share your screen, or both. Press Record when you are ready.
        </p>
      ) : null}

      {prompterOn && (
        <Teleprompter
          script={script}
          active={state.phase === "recording"}
          live={live}
          holdLabel={count > 0 ? "Starting…" : "Paused"}
          coverTop={0.42}
          getMicStream={getMicStream}
          onClose={() => setShowLines(false)}
        />
      )}

      {reviewing && selected ? (
        <div className="vsr-rec__bar shot__bar shot__bar--review">
          <button type="button" className="vsr-btn" onClick={backToCamera} disabled={uploads[selected.id]?.phase === "uploading"}>
            <Icon d={I.again} />
            Record again
          </button>
          <div className="shot__review-info">
            <div className="vsr-title">{selected.title}</div>
            <div className="vsr-meta">
              {clock(selected.durationSec)} · {size(selected.bytes)}
            </div>
          </div>
          <div className="shot__review-actions">{takeActions(selected)}</div>
        </div>
      ) : (
        <div className="vsr-rec__bar shot__bar">
          <button
            type="button"
            className={`vsr-toggle${snap.micOn ? "" : " vsr-toggle--off"}`}
            aria-pressed={!snap.micOn}
            onClick={() => void cap.setMic(!snap.micOn)}
          >
            <span className="vsr-toggle__ico">
              <Icon d={snap.micOn ? I.mic : I.micOff} />
            </span>
            {snap.micOn ? "Mic on" : "Mic off"}
          </button>
          <button
            type="button"
            className={`vsr-toggle${snap.camOn ? "" : " vsr-toggle--off"}`}
            aria-pressed={!snap.camOn}
            onClick={() => void cap.setCamera(!snap.camOn)}
          >
            <span className="vsr-toggle__ico">
              <Icon d={snap.camOn ? I.cam : I.camOff} />
            </span>
            {snap.camOn ? "Camera on" : "Camera off"}
          </button>
          {cap.canShare && (
            <button
              type="button"
              className={`vsr-toggle${snap.screen ? " vsr-toggle--on" : ""}`}
              aria-pressed={!!snap.screen}
              disabled={busy}
              onClick={() => (snap.screen ? cap.stopShare() : void cap.share())}
            >
              <span className="vsr-toggle__ico">
                <Icon d={snap.screen ? I.stopPresent : I.present} />
              </span>
              {snap.screen ? "Stop sharing" : "Share screen"}
            </button>
          )}
          {script.trim() && (
            <button
              type="button"
              className={`vsr-toggle${showLines ? " vsr-toggle--on" : ""}`}
              aria-pressed={showLines}
              onClick={() => setShowLines((v) => !v)}
            >
              <span className="vsr-toggle__ico">
                <Icon d={I.lines} />
              </span>
              {showLines ? "Lines on" : "Lines off"}
            </button>
          )}
          <div className="shot__more">
            <button
              type="button"
              className={`vsr-toggle${devicesOpen ? " vsr-toggle--on" : ""}`}
              aria-expanded={devicesOpen}
              disabled={live}
              onClick={() => setDevicesOpen((o) => !o)}
            >
              <span className="vsr-toggle__ico">
                <Icon d={I.gear} />
              </span>
              Devices
            </button>
            {devicesOpen && (
              <div className="shot__menu" role="group" aria-label="Devices">
                <label className="shot__field">
                  Camera
                  <select className="vsr-select" value={snap.camId} onChange={(e) => void cap.chooseCamera(e.target.value)}>
                    {snap.cameras.map((d) => (
                      <option key={d.id} value={d.id}>
                        {d.label}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="shot__field">
                  Microphone
                  <select className="vsr-select" value={snap.micId} onChange={(e) => void cap.chooseMic(e.target.value)}>
                    {snap.mics.map((d) => (
                      <option key={d.id} value={d.id}>
                        {d.label}
                      </option>
                    ))}
                  </select>
                </label>
              </div>
            )}
          </div>

          <span className="vsr-rec__spacer" />

          {recording || state.phase === "stopping" ? (
            <>
              <button
                type="button"
                className="vsr-btn"
                disabled={busy}
                onClick={() => (paused ? rec?.resume() : rec?.pause())}
              >
                <Icon d={paused ? I.play : I.pause} />
                {paused ? "Resume" : "Pause"}
              </button>
              <button type="button" className="vsr-btn vsr-btn--rec" disabled={busy} onClick={() => void stop()}>
                <Icon d={I.stop} />
                Stop
              </button>
            </>
          ) : count > 0 ? (
            <button type="button" className="vsr-btn" onClick={cancelCountdown}>
              Cancel
            </button>
          ) : (
            <button
              type="button"
              className="vsr-btn vsr-btn--rec"
              disabled={busy || !support.ok || !cap.ready}
              onClick={() => void record()}
            >
              <Icon d={I.record} />
              Record
            </button>
          )}
        </div>
      )}

      {takesOpen && (
        <div className="vsr-overlay" onClick={(e) => e.target === e.currentTarget && setTakesOpen(false)}>
          <div className="vsr-dialog" role="dialog" aria-modal="true" aria-label="Takes">
            <header className="vsr-head">
              <div className="vsr-head__text">
                <h2 className="vsr-h">{fromLastTime ? "Recordings on this device" : "Takes"}</h2>
                <p className="vsr-sub">
                  {!takes.length
                    ? "Removed from this device now that it is saved."
                    : fromLastTime
                      ? "From last time. Save one to Voidspace to use it on this shot."
                      : "Kept on this device only. Save one to Voidspace to use it on this shot."}
                </p>
              </div>
              <button
                type="button"
                className="vsr-btn vsr-btn--ghost vsr-btn--icon"
                aria-label="Close"
                onClick={() => setTakesOpen(false)}
              >
                <Icon d={I.close} />
              </button>
            </header>
            {allTakes.length ? (
              <ul className="vsr-list">
                {allTakes.map((t) => {
                  const onDevice = takes.some((x) => x.id === t.id);
                  return (
                    <li key={t.id} className={`vsr-take${t.id === selectedId ? " vsr-take--focus" : ""}`}>
                      <button
                        type="button"
                        className="vsr-thumb shot__thumb"
                        onClick={() => onDevice && review(t.id)}
                        disabled={!onDevice}
                        aria-label={`Watch ${takeLabel(t)}`}
                      >
                        {t.cover ? <img src={`data:image/jpeg;base64,${t.cover}`} alt="" /> : <Icon d={I.video} />}
                        <span className="vsr-dur">{clock(t.durationSec)}</span>
                      </button>
                      <div className="vsr-info">
                        <div className="vsr-title" title={t.title}>
                          {t.title}
                        </div>
                        <div className="vsr-meta">
                          {when(t.createdAt)} · {size(t.bytes)}
                        </div>
                        {takeActions(t)}
                      </div>
                    </li>
                  );
                })}
              </ul>
            ) : (
              <div className="vsr-empty">No recordings on this device.</div>
            )}
            {anyUploading && (
              <footer className="vsr-foot">Keep this open until it finishes saving.</footer>
            )}
          </div>
        </div>
      )}

      {confirmClose && (
        <div className="vsr-overlay" onClick={(e) => e.target === e.currentTarget && setConfirmClose(false)}>
          <div className="vsr-dialog shot__confirm" role="alertdialog" aria-modal="true" aria-label="Stop recording?">
            <div className="vsr-head">
              <div className="vsr-head__text">
                <h2 className="vsr-h">Stop recording?</h2>
                <p className="vsr-sub">What you recorded so far stays on this device for you to save.</p>
              </div>
            </div>
            <div className="vsr-actions shot__confirm-actions">
              <button type="button" className="vsr-btn" onClick={() => setConfirmClose(false)}>
                Keep recording
              </button>
              <button type="button" className="vsr-btn vsr-btn--solid-danger" onClick={() => void stopAndLeave()}>
                Stop recording
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};

/** Save to Voidspace / Download / Delete for one take, with its saving and deleting states. */
const TakeActions: React.FC<{
  take: TakeSummary;
  upload?: Upload;
  confirming: boolean;
  onSave: () => void;
  onDownload: () => void;
  onAskDelete: () => void;
  onCancelDelete: () => void;
  onDelete: () => void;
}> = ({ upload, confirming, onSave, onDownload, onAskDelete, onCancelDelete, onDelete }) => {
  if (upload?.phase === "done") {
    return (
      <div className="vsr-done" role="status">
        <Icon d={I.check} />
        <span>Saved to Voidspace and on this shot</span>
      </div>
    );
  }
  if (upload?.phase === "uploading") {
    const pct = Math.round(upload.progress * 100);
    return (
      <div className="vsr-progress" role="status" aria-live="polite">
        <div className="vsr-progress__bar">
          <div className="vsr-progress__fill" style={{ width: `${pct}%` }} />
        </div>
        <div className="vsr-progress__row">
          <span>{pct >= 100 ? "Finishing…" : `Saving to Voidspace… ${pct}%`}</span>
        </div>
      </div>
    );
  }
  if (confirming) {
    return (
      <div className="vsr-confirm" role="alertdialog" aria-label="Delete this recording?">
        <p>Delete this recording from this device? This cannot be undone.</p>
        <div className="vsr-actions">
          <button type="button" className="vsr-btn" onClick={onCancelDelete}>
            Cancel
          </button>
          <button type="button" className="vsr-btn vsr-btn--solid-danger" onClick={onDelete}>
            Delete
          </button>
        </div>
      </div>
    );
  }
  return (
    <>
      {upload?.phase === "error" && (
        <div className="vsr-error" role="alert">
          {upload.message}
        </div>
      )}
      <div className="vsr-actions">
        <button type="button" className="vsr-btn vsr-btn--primary" onClick={onSave}>
          <Icon d={I.cloud} />
          {upload?.phase === "error" ? "Try again" : "Save to Voidspace"}
        </button>
        <button type="button" className="vsr-btn" onClick={onDownload}>
          <Icon d={I.download} />
          Download
        </button>
        <button type="button" className="vsr-btn vsr-btn--danger" onClick={onAskDelete}>
          <Icon d={I.trash} />
          Delete
        </button>
      </div>
    </>
  );
};
