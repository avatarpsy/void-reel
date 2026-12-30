import React, { useEffect, useRef, useState } from "react";
import {
  Target,
  X,
  Check,
  AlertTriangle,
  Move,
  Pen,
  Maximize2,
  ChevronDown,
  ChevronRight,
  Settings2,
  RefreshCw,
} from "lucide-react";
import { Slider, Checkbox, Label, Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@openreel/ui";
import { animateTransform, isAdjustmentClip, type Clip } from "@openreel/core";
import { allGraphicClips } from "../../../services/clip-engine-state";
import { masksOf, onNextPreviewStroke, toClipFrame } from "../../../services/picture-tools";
import { TrackingStopped, putOn, stillOn, takeOff, track, trackNotes, useTracking, type Target as Followed, type TrackedBox } from "../../../services/tracking";
import { useProjectStore } from "../../../stores/project-store";
import { useTimelineStore } from "../../../stores/timeline-store";

interface MotionTrackingSectionProps {
  clipId: string;
}

/** In pixels of the clip's own picture, from its top left corner. */
interface Region { x: number; y: number; width: number; height: number }
const START: Region = { x: 100, y: 100, width: 200, height: 200 };
const FIELDS = [["x", "X Position"], ["y", "Y Position"], ["width", "Width"], ["height", "Height"]] as const;

type Follower = Followed & { name: string };

/** What can follow something in this clip: its masks, and all that shows while it does. */
function followersOf(clip: Clip): Follower[] {
  const { project, getMediaItem } = useProjectStore.getState();
  const shows = (c: { startTime: number; duration: number }) => c.startTime < clip.startTime + clip.duration && c.startTime + c.duration > clip.startTime;
  const GRAPHIC: Record<string, string> = { shape: "Shape", svg: "SVG", sticker: "Sticker", emoji: "Emoji" };
  return [
    ...masksOf(clip.id).map((m, i) => ({ kind: "mask" as const, id: m.id, name: `Mask ${i + 1} (${m.drawn ? "freehand" : m.shape})` })),
    ...(project.textClips ?? []).filter(shows).map((t) => ({ kind: "clip" as const, id: t.id, name: `Title: ${t.text}` })),
    ...(allGraphicClips() as Array<ReturnType<typeof allGraphicClips>[number] & { startTime: number; duration: number; shapeType?: string }>).filter(shows)
      .map((g) => ({ kind: "clip" as const, id: g.id, name: `${GRAPHIC[g.type] ?? "Graphic"}${g.shapeType ? `: ${g.shapeType}` : ""}` })),
    ...project.timeline.tracks.filter((t) => t.type === "video" || t.type === "image").flatMap((t) => t.clips)
      .filter((c) => c.id !== clip.id && !isAdjustmentClip(c) && shows(c))
      .map((c) => ({ kind: "clip" as const, id: c.id, name: `Clip: ${getMediaItem(c.mediaId)?.name ?? "video"}` })),
  ];
}

export const MotionTrackingSection: React.FC<MotionTrackingSectionProps> = ({
  clipId,
}) => {
  const { settings } = useProjectStore((s) => s.project);
  const clip = useProjectStore((s) => s.getClip(clipId));
  const media = useProjectStore((s) => (clip ? s.getMediaItem(clip.mediaId)?.metadata : undefined));
  const job = useTracking((s) => s.jobs[clipId]);
  const found = useTracking((s) => s.tracks[clipId]);
  const applied = useTracking((s) => s.applied);
  const followers = clip ? followersOf(clip) : [];

  const [region, setRegion] = useState(START);
  /** The box is over the preview from the first change on. */
  const [marking, setMarking] = useState(false);
  const [again, setAgain] = useState(false);
  const [isDrawing, setIsDrawing] = useState(false);
  const stopDrawing = useRef<(() => void) | null>(null);
  const [confidenceThreshold, setConfidenceThreshold] = useState(70);
  const [showAdvanced, setShowAdvanced] = useState(false);
  const [offset, setOffset] = useState({ x: 0, y: 0 });
  const [applyScale, setApplyScale] = useState(true);
  const [smoothing, setSmoothing] = useState(0);
  const [chosen, setChosen] = useState("");
  const [error, setError] = useState<string | null>(null);

  const hasTrackingData = !!found && !again;
  const target = followers.find((f) => f.id === chosen) ?? followers.find((f) => stillOn(clipId, applied[f.id])) ?? (followers.length === 1 ? followers[0] : undefined);
  const isApplied = !!target && stillOn(clipId, applied[target.id]);
  const pw = media?.width || settings.width, ph = media?.height || settings.height;
  const box: TrackedBox = { x: (region.x + region.width / 2) / pw, y: (region.y + region.height / 2) / ph, width: region.width / pw, height: region.height / ph };

  useEffect(() => () => stopDrawing.current?.(), [clipId]);
  useEffect(() => {
    useTracking.setState({ box: hasTrackingData || marking ? { clipId, ...(hasTrackingData ? {} : { marked: box }) } : null });
  }, [clipId, hasTrackingData, marking, region, pw, ph]);
  useEffect(() => () => useTracking.setState({ box: null }), []);

  const localTime = () => useTimelineStore.getState().playheadPosition - (clip?.startTime ?? 0);

  const changeRegion = (next: Region) => {
    setMarking(true);
    setRegion(next);
  };

  /** The next box drawn on the preview is the region. */
  const drawRegion = () => {
    if (stopDrawing.current) return stopDrawing.current();
    const toRegion = (line: Array<{ x: number; y: number }>) => {
      if (!clip) return;
      const now = { ...clip, transform: animateTransform(clip.transform, clip.keyframes, localTime()) };
      const [a, b] = [line[0], line[line.length - 1]].map((p) => toClipFrame(now, p, settings.width, settings.height))
        .map((p) => ({ x: Math.min(1, Math.max(0, p.x)) * pw, y: Math.min(1, Math.max(0, p.y)) * ph }));
      const next = { x: Math.round(Math.min(a.x, b.x)), y: Math.round(Math.min(a.y, b.y)), width: Math.round(Math.abs(a.x - b.x)), height: Math.round(Math.abs(a.y - b.y)) };
      if (next.width > 4 && next.height > 4) changeRegion(next);
    };
    const cancel = onNextPreviewStroke((line) => {
      toRegion(line);
      end();
    }, toRegion);
    const end = () => {
      cancel();
      stopDrawing.current = null;
      setIsDrawing(false);
    };
    stopDrawing.current = end;
    setIsDrawing(true);
  };

  const attempt = (edit: () => void) => {
    try {
      edit();
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  const handleStartTracking = async () => {
    const time = localTime();
    if (!clip || time < 0 || time >= clip.duration) return setError("Move the playhead onto this clip, to where the box fits.");
    if (!(region.width > 0 && region.height > 0)) return setError("The box needs a width and a height.");
    setError(null);
    try {
      const goOn = found && found.lostAfter !== null && time > found.to ? found : undefined;
      await track(clipId, box, { time, strictness: confidenceThreshold / 100, goOn });
      setAgain(false);
      setMarking(false);
    } catch (e) {
      if (!(e instanceof TrackingStopped)) setError(e instanceof Error ? e.message : String(e));
    }
  };

  const apply = (use: { offset?: { x: number; y: number }; followSize?: boolean } = {}) => {
    if (target) attempt(() => putOn(clipId, target, { offset, followSize: applyScale, smoothing: smoothing / 10, ...use }));
  };

  const handleOffsetChange = (axis: "x" | "y", value: number) => {
    const next = { ...offset, [axis]: value };
    setOffset(next);
    if (isApplied) apply({ offset: next });
  };

  return (
    <div className="space-y-3">
      <div className="flex items-center gap-2 p-2 bg-primary/10 rounded-lg border border-primary/30">
        <Target size={16} className="text-primary" />
        <div className="flex-1">
          <span className="text-[11px] font-medium text-text-primary">
            Motion Tracking
          </span>
          <p className="text-[9px] text-text-muted">
            Track objects to attach elements
          </p>
        </div>
      </div>

      {!job && !hasTrackingData && (
        <>
          <div className="space-y-2">
            <label className="text-[10px] font-medium text-text-secondary">
              Tracking Region
            </label>
            <div className="grid grid-cols-2 gap-2">
              {FIELDS.map(([key, name]) => (
                <div key={key} className="space-y-0.5">
                  <label htmlFor={`track-${key}`} className="text-[9px] text-text-muted">{name}</label>
                  <input
                    id={`track-${key}`}
                    type="number"
                    value={region[key]}
                    onChange={(e) =>
                      changeRegion({ ...region, [key]: Number(e.target.value) })
                    }
                    className="w-full px-2 py-1.5 text-[10px] bg-background-secondary border border-border rounded focus:border-primary focus:outline-none"
                  />
                </div>
              ))}
            </div>
            <button
              onClick={drawRegion}
              aria-pressed={isDrawing}
              className={`w-full flex items-center justify-center gap-1 py-1.5 text-[9px] rounded transition-colors ${
                isDrawing
                  ? "bg-primary/20 text-primary"
                  : "bg-background-secondary text-text-secondary hover:text-text-primary"
              }`}
            >
              <Pen size={10} />
              {isDrawing ? "Drag a box on the preview" : "Draw region in preview"}
            </button>
            <p className="text-[9px] text-text-muted text-center">
              Draw close round the object, or enter coordinates
            </p>
          </div>

          <button
            onClick={() => setShowAdvanced(!showAdvanced)}
            className="w-full flex items-center gap-2 py-1.5 text-[10px] text-text-secondary hover:text-text-primary transition-colors"
          >
            {showAdvanced ? (
              <ChevronDown size={12} />
            ) : (
              <ChevronRight size={12} />
            )}
            <Settings2 size={12} />
            Advanced Options
          </button>

          {showAdvanced && (
            <div className="space-y-3 p-2 bg-background-tertiary rounded-lg">
              <div className="space-y-1.5">
                <div className="flex items-center justify-between">
                  <label className="text-[10px] text-text-secondary">
                    Confidence Threshold
                  </label>
                  <span className="text-[10px] font-mono text-text-primary">
                    {confidenceThreshold}%
                  </span>
                </div>
                <Slider
                  min={30}
                  max={95}
                  step={5}
                  value={[confidenceThreshold]}
                  onValueChange={(value) => setConfidenceThreshold(value[0])}
                />
                <p className="text-[8px] text-text-muted">
                  Higher = more accurate but may lose track easier
                </p>
              </div>

              <div className="space-y-1.5">
                <div className="flex items-center justify-between">
                  <label className="text-[10px] text-text-secondary">
                    Path Smoothing
                  </label>
                  <span className="text-[10px] font-mono text-text-primary">
                    {smoothing}
                  </span>
                </div>
                <Slider
                  min={0}
                  max={10}
                  step={1}
                  value={[smoothing]}
                  onValueChange={(value) => setSmoothing(value[0])}
                />
                <p className="text-[8px] text-text-muted">
                  Reduces jitter in tracking path
                </p>
              </div>
            </div>
          )}

          <button
            onClick={handleStartTracking}
            className="w-full py-2.5 bg-primary hover:bg-primary-hover rounded-lg text-[11px] font-medium text-white flex items-center justify-center gap-2 transition-colors"
          >
            <Target size={14} />
            Start Tracking
          </button>
        </>
      )}

      {job && (
        <div className="space-y-3 p-3 bg-background-tertiary rounded-lg">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2">
              <div className="w-2 h-2 bg-primary rounded-full animate-pulse" />
              <span className="text-[11px] font-medium text-primary">
                Tracking in Progress
              </span>
            </div>
            <button
              onClick={job.cancel}
              className="p-1.5 text-text-muted hover:text-red-400 hover:bg-red-400/10 rounded transition-colors"
              title="Cancel Tracking"
            >
              <X size={14} />
            </button>
          </div>

          <div className="space-y-1">
            <div className="flex items-center justify-between text-[10px]">
              <span className="text-text-muted">Analyzing frames...</span>
              <span className="font-mono text-text-primary">
                {Math.round(job.done * 100)}%
              </span>
            </div>
            <div className="w-full h-2 bg-background-secondary rounded-full overflow-hidden">
              <div
                className="h-full bg-primary transition-all duration-200"
                style={{ width: `${job.done * 100}%` }}
              />
            </div>
          </div>
        </div>
      )}

      {error && (
        <div className="p-3 bg-red-500/10 border border-red-500/30 rounded-lg text-[10px] text-red-400">
          <div className="flex items-center gap-2 font-medium mb-1">
            <AlertTriangle size={12} />
            {hasTrackingData ? "Could not apply it" : "Tracking Failed"}
          </div>
          <p className="text-[9px] text-red-300/80">{error}</p>
        </div>
      )}

      {hasTrackingData && !job && (
        <div className="space-y-3">
          <div className="flex items-center gap-2 p-2 bg-green-500/10 border border-green-500/30 rounded-lg">
            <Check size={14} className="text-green-400" />
            <div className="flex-1">
              <span className="text-[10px] font-medium text-green-400">
                Tracking Complete
              </span>
              <p className="text-[9px] text-green-300/70">
                {`Followed from ${found.from.toFixed(1)} s to ${found.to.toFixed(1)} s`}
              </p>
            </div>
          </div>

          {trackNotes(found).map((note) => (
            <div key={note} className="flex items-start gap-2 p-2 bg-amber-500/10 border border-amber-500/20 rounded text-[10px] text-amber-400">
              <AlertTriangle size={12} className="shrink-0 mt-0.5" />
              {note}
            </div>
          ))}

          <div className="space-y-2">
            <label className="text-[10px] font-medium text-text-secondary flex items-center gap-2">
              <Move size={12} />
              Position Offset
            </label>
            <div className="grid grid-cols-2 gap-2">
              <div className="space-y-0.5">
                <label className="text-[9px] text-text-muted">X Offset</label>
                <input
                  type="number"
                  value={offset.x}
                  onChange={(e) =>
                    handleOffsetChange("x", Number(e.target.value))
                  }
                  className="w-full px-2 py-1.5 text-[10px] bg-background-secondary border border-border rounded focus:border-primary focus:outline-none"
                />
              </div>
              <div className="space-y-0.5">
                <label className="text-[9px] text-text-muted">Y Offset</label>
                <input
                  type="number"
                  value={offset.y}
                  onChange={(e) =>
                    handleOffsetChange("y", Number(e.target.value))
                  }
                  className="w-full px-2 py-1.5 text-[10px] bg-background-secondary border border-border rounded focus:border-primary focus:outline-none"
                />
              </div>
            </div>
          </div>

          <div className="space-y-2">
            <Label className="text-[10px] font-medium text-text-secondary">
              Transform Options
            </Label>
            <div className="grid grid-cols-2 gap-2">
              <div className="flex items-center gap-2 p-2 bg-background-tertiary rounded-lg">
                <Checkbox
                  id="apply-scale"
                  checked={applyScale}
                  onCheckedChange={(checked) => {
                    const value = checked === true;
                    setApplyScale(value);
                    if (isApplied) apply({ followSize: value });
                  }}
                />
                <Label
                  htmlFor="apply-scale"
                  className="flex items-center gap-1 cursor-pointer"
                >
                  <Maximize2 size={10} className="text-text-muted" />
                  <span className="text-[10px] text-text-secondary">Scale</span>
                </Label>
              </div>
            </div>
          </div>

          <div className="space-y-1">
            <Label className="text-[10px] font-medium text-text-secondary">
              What should follow
            </Label>
            <Select value={target?.id ?? ""} onValueChange={setChosen} disabled={!followers.length}>
              <SelectTrigger aria-label="What should follow" className="w-full h-8 text-xs min-w-0 [&>span]:truncate">
                <SelectValue placeholder={followers.length ? "Choose a mask, title or clip..." : "Add a mask, title or graphic first"} />
              </SelectTrigger>
              <SelectContent>
                {followers.map((f) => (
                  <SelectItem key={f.id} value={f.id}>{f.name}</SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>

          {!isApplied ? (
            <button
              onClick={() => apply()}
              disabled={!target}
              className="w-full py-2.5 bg-primary/20 border border-primary/30 rounded-lg text-[11px] font-medium text-primary hover:bg-primary/30 transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
            >
              Apply Tracking to Clip
            </button>
          ) : (
            <div className="space-y-2">
              <div className="flex items-center gap-2 p-2 bg-primary/10 border border-primary/20 rounded-lg">
                <Check size={12} className="text-primary" />
                <span className="text-[10px] text-primary">
                  Tracking Applied
                </span>
              </div>
              <button
                onClick={() => attempt(() => target && takeOff(clipId, target))}
                className="w-full py-2 bg-red-500/10 border border-red-500/30 rounded-lg text-[10px] text-red-400 hover:bg-red-500/20 transition-colors"
              >
                Remove Tracking
              </button>
            </div>
          )}

          <button
            onClick={() => setAgain(true)}
            className="w-full flex items-center justify-center gap-2 py-1.5 text-[9px] text-text-muted hover:text-text-secondary transition-colors"
          >
            <RefreshCw size={10} />
            Re-track with Different Settings
          </button>
        </div>
      )}

      <div className="pt-2 border-t border-border">
        <p className="text-[9px] text-text-muted text-center">
          Track objects to pin graphics, text, or effects
        </p>
      </div>
    </div>
  );
};

export default MotionTrackingSection;
