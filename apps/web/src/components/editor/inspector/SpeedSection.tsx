import React, { useState, useEffect } from "react";
import { RotateCcw } from "lucide-react";
import type { Clip } from "@openreel/core";
import { getSpeedEngine } from "@openreel/core";
import { useProjectStore } from "../../../stores/project-store";
import { retimeClip } from "../../../services/retime";
import { captureClipEngineState } from "../../../services/clip-engine-state";
import { Input, Switch, Label } from "@openreel/ui";

interface SpeedSectionProps {
  clip: Clip;
}

const SPEED_PRESETS = [
  { label: "0.25×", value: 0.25 },
  { label: "0.5×", value: 0.5 },
  { label: "0.75×", value: 0.75 },
  { label: "1×", value: 1 },
  { label: "1.25×", value: 1.25 },
  { label: "1.5×", value: 1.5 },
  { label: "2×", value: 2 },
  { label: "3×", value: 3 },
  { label: "5×", value: 5 },
];

export const SpeedSection: React.FC<SpeedSectionProps> = ({ clip }) => {
  const speedEngine = getSpeedEngine();
  const { project } = useProjectStore();

  const [currentSpeed, setCurrentSpeed] = useState(
    speedEngine.getClipSpeed(clip.id) || 1,
  );
  const [isReversed, setIsReversed] = useState(() => {
    const speedData = speedEngine.getClipSpeedData(clip.id);
    return speedData?.reverse || false;
  });

  const [customSpeed, setCustomSpeed] = useState<string>(
    currentSpeed.toString(),
  );
  const [affectAudio, setAffectAudio] = useState(true);

  useEffect(() => {
    setCustomSpeed(currentSpeed.toString());
  }, [currentSpeed]);

  // Undo/redo change the clip under us: show what the clip now has.
  useEffect(() => {
    setCurrentSpeed(Number(clip.speed) || speedEngine.getClipSpeed(clip.id) || 1);
    setIsReversed(clip.reversed === true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [clip.speed, clip.reversed]);

  const hasAudio = () => {
    const audioTrack = project.timeline.tracks.find(
      (track) =>
        track.type === "audio" &&
        track.clips.some((audioClip) => audioClip.mediaId === clip.mediaId),
    );
    return !!audioTrack;
  };

  /**
   * ── ONE RETIME IMPLEMENTATION, SHARED WITH THE AGENT ───────────────────────
   * These used to call `speedEngine.setClipSpeed(clip.id, speed, clip.duration)`
   * and then patch the tracks locally. Two problems, both fixed by going
   * through `services/retime`:
   *
   *  • `clip.duration` is the ON-TIMELINE length, but the SpeedEngine's third
   *    argument is the SOURCE span and it clamps playback to it. The two agree
   *    only on a clip that has never been retimed — which was every clip, until
   *    retiming started surviving reloads. The helper passes `outPoint - inPoint`.
   *  • The agent's `speed` surface needs the identical operation. A second copy
   *    of a two-writes-must-agree routine is how frame-accuracy bugs are born.
   *
   * The local `updateClipDuration` / `updateClipReverse` this section used to
   * carry are gone: the helper reproduces their linked-audio behaviour, and
   * leaving them behind would invite the next edit to use the wrong one.
   */
  /**
   * ONE UNDO STEP PER RETIME. retimeClip writes the project directly (the
   * agent records its own history), so the inspector records before → after
   * of every clip it touched as one clip/applyState entry. Ctrl+Z on a speed
   * change used to do nothing. The engine's half goes with it: a ramp lives only there.
   */
  const retimeUndoable = (req: Parameters<typeof retimeClip>[0], label: string) => {
    const snap = (ids?: string[]) =>
      useProjectStore.getState().project.timeline.tracks.flatMap((t) =>
        t.clips.filter((c) => !ids || ids.includes(c.id)).map((c) => ({ clipId: c.id, state: JSON.parse(JSON.stringify(c)) })),
      );
    const before = snap();
    const enginesBefore = before.map((b) => ({ clipId: b.clipId, state: captureClipEngineState(b.clipId) }));
    const res = retimeClip(req);
    if (!res.ok || !res.clipIds?.length) return res;
    const after = snap(res.clipIds);
    const touched = (x: { clipId: string }) => res.clipIds!.includes(x.clipId);
    const inv = before.filter(touched);
    const engines = res.clipIds.map((clipId) => ({ clipId, state: captureClipEngineState(clipId) }));
    const now = Date.now();
    (useProjectStore.getState() as any).actionHistory?.push(
      { id: `retime-${now.toString(36)}`, type: "clip/applyState", timestamp: now, params: { label, clips: after, textClips: [], engines } },
      { id: `retime-inv-${now.toString(36)}`, type: "clip/applyState", timestamp: now, params: { label, clips: inv, textClips: [], engines: enginesBefore.filter(touched) } },
    );
    useProjectStore.setState((s) => ({ project: { ...s.project, modifiedAt: Date.now() } }));
    return res;
  };

  const handleSpeedPreset = (speed: number) => {
    retimeUndoable({ clipId: clip.id, speed, affectLinkedAudio: affectAudio }, `Speed ${speed}×`);
    setCurrentSpeed(speed);
  };

  const handleCustomSpeed = () => {
    const speed = parseFloat(customSpeed);
    if (!isNaN(speed) && speed >= 0.1 && speed <= 100) {
      retimeUndoable({ clipId: clip.id, speed, affectLinkedAudio: affectAudio }, `Speed ${speed}×`);
      setCurrentSpeed(speed);
    }
  };

  const handleToggleReverse = () => {
    const newReversed = !isReversed;
    retimeUndoable({ clipId: clip.id, reversed: newReversed, affectLinkedAudio: affectAudio }, newReversed ? "Reverse clip" : "Play forward");
    setIsReversed(newReversed);
  };

  return (
    <div className="space-y-3">
      <div className="grid grid-cols-3 gap-2">
        {SPEED_PRESETS.map((preset) => (
          <button
            key={preset.value}
            onClick={() => handleSpeedPreset(preset.value)}
            className={`px-3 py-2 text-xs font-medium rounded-lg transition-all ${
              currentSpeed === preset.value
                ? "bg-primary text-white shadow-lg shadow-primary/20"
                : "bg-background-tertiary hover:bg-background-elevated text-text-secondary hover:text-text-primary border border-border"
            }`}
          >
            {preset.label}
          </button>
        ))}
      </div>

      <div className="space-y-2">
        <Label className="text-xs text-text-tertiary">Custom Speed</Label>
        <div className="flex gap-2">
          <Input
            type="number"
            min={0.1}
            max={100}
            step={0.1}
            value={customSpeed}
            onChange={(e) => setCustomSpeed(e.target.value)}
            onBlur={handleCustomSpeed}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                handleCustomSpeed();
              }
            }}
            className="flex-1 bg-background-tertiary border-border text-text-primary"
            placeholder="1.0"
          />
          <span className="flex items-center text-xs text-text-tertiary">
            ×
          </span>
        </div>
        <p className="text-xs text-text-tertiary">
          Range: 0.1× (slowest) to 100× (fastest)
        </p>
      </div>

      {hasAudio() && (
        <div className="flex items-center justify-between p-3 rounded-lg bg-background-tertiary border border-border">
          <Label htmlFor="affect-audio" className="text-xs text-text-secondary">
            Apply speed to audio
          </Label>
          <Switch
            id="affect-audio"
            checked={affectAudio}
            onCheckedChange={setAffectAudio}
          />
        </div>
      )}

      <button
        onClick={handleToggleReverse}
        className={`w-full px-3 py-2.5 rounded-lg text-sm font-medium transition-all flex items-center justify-center gap-2 ${
          isReversed
            ? "bg-primary text-white shadow-lg shadow-primary/20"
            : "bg-background-tertiary hover:bg-background-elevated text-text-secondary hover:text-text-primary border border-border"
        }`}
      >
        <RotateCcw size={14} />
        {isReversed ? "Reversed" : "Reverse Clip"}
      </button>

      {(currentSpeed !== 1 || isReversed) && (
        <div className="p-3 rounded-lg bg-background-tertiary border border-border">
          <div className="text-xs text-text-tertiary mb-1">
            Current Settings
          </div>
          <div className="text-sm text-text-primary">
            Speed: {currentSpeed}× {isReversed && "• Reversed"}
          </div>
        </div>
      )}
    </div>
  );
};
