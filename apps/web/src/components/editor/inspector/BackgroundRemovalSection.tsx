import React, { useEffect, useState } from "react";
import {
  User,
  ImageIcon,
  Palette,
  Droplets,
  Loader2,
  Info,
  Film,
} from "lucide-react";
import { Slider, Switch } from "@openreel/ui";
import { CUTOUT_DEFAULTS, type CutoutMode } from "@openreel/core";
import { CutoutCancelled } from "@openreel/cutout";
import { toast } from "../../../stores/notification-store";
import { useProjectStore } from "../../../stores/project-store";
import { backgroundRemovalOf, firstUse, removeBackground, setBackgroundRemoval, useCutoutJobs, type CutoutLook } from "../../../services/background-removal";
import { asUndoStep } from "../../../services/clip-engine-state";

interface BackgroundRemovalSectionProps {
  clipId: string;
}

const BACKGROUND_MODES: {
  value: CutoutMode;
  label: string;
  icon: React.ReactNode;
}[] = [
  { value: "original", label: "Original", icon: <Film size={14} /> },
  { value: "blur", label: "Blur", icon: <Droplets size={14} /> },
  { value: "color", label: "Color", icon: <Palette size={14} /> },
  { value: "image", label: "Image", icon: <ImageIcon size={14} /> },
  { value: "transparent", label: "Transparent", icon: <User size={14} /> },
];

const PRESET_COLORS = [
  "#00ff00",
  "#0000ff",
  "#ffffff",
  "#000000",
  "#ff0000",
  "#ffff00",
  "#00ffff",
  "#ff00ff",
];

export const BackgroundRemovalSection: React.FC<BackgroundRemovalSectionProps> = ({ clipId }) => {
  useProjectStore((s) => s.project);
  const job = useCutoutJobs((s) => s.jobs[clipId]);
  useCutoutJobs((s) => s.onlyHere);
  const settings = { ...CUTOUT_DEFAULTS, enabled: false, backgroundImageId: undefined, inFront: false as boolean | string, notes: [] as string[], kept: 0, parts: "", ...backgroundRemovalOf(clipId) };
  const [first, setFirst] = useState("");
  useEffect(() => { void firstUse().then(setFirst); }, [job]);
  const again = settings.notes.some((n) => /again/i.test(n));

  const updateSettings = (updates: CutoutLook) =>
    asUndoStep(clipId, "Background removal", () => setBackgroundRemoval(clipId, updates));

  const run = () => {
    removeBackground(clipId).catch((error) => {
      if (!(error instanceof CutoutCancelled)) toast.error("Background Removal", error instanceof Error ? error.message : String(error));
    });
  };

  const handleToggleEnabled = () => {
    if (settings.enabled) updateSettings({ enabled: false });
    else if (backgroundRemovalOf(clipId) && !again) updateSettings({ enabled: true });
    else run();
  };

  const chooseImage = () => {
    const input = document.createElement("input");
    input.type = "file";
    input.accept = "image/*";
    input.onchange = async () => {
      const file = input.files?.[0];
      if (!file) return;
      const items = () => useProjectStore.getState().project.mediaLibrary.items;
      const had = new Set(items().map((m) => m.id));
      const added = await useProjectStore.getState().importMedia(file);
      const image = items().find((m) => !had.has(m.id));
      if (added.success && image) updateSettings({ mode: "image", backgroundImageId: image.id });
      else toast.error("Background Removal", "The picture could not be opened.");
    };
    input.click();
  };

  const small = "px-2 py-1 text-[10px] font-medium rounded transition-colors bg-background-secondary hover:bg-background-primary text-text-primary";

  return (
    <div className="space-y-3">
      <div className="flex justify-end">
        <button
          onClick={handleToggleEnabled}
          disabled={!!job}
          className={`px-3 py-1 text-[10px] font-medium rounded transition-colors ${
            settings.enabled
              ? "bg-primary text-white"
              : "bg-background-tertiary text-text-secondary hover:bg-background-secondary"
          }`}
        >
          {job ? (
            <Loader2 size={12} className="animate-spin" />
          ) : settings.enabled ? (
            "On"
          ) : (
            "Off"
          )}
        </button>
      </div>

      {first && !job && !settings.enabled && <p className="text-[9px] text-text-muted">{first}</p>}

      {job && (
        <div className="flex items-center gap-2 p-2 bg-primary/10 rounded border border-primary/20">
          <p className="flex-1 text-[9px] text-text-muted">
            {job.text}
            {job.state === "running" && job.done > 0 && ` ${Math.round(job.done * 100)}%`}
          </p>
          {job.state === "ask" && (
            <button className={small} onClick={() => job.answer?.(true)}>
              Start
            </button>
          )}
          <button className={small} onClick={job.cancel}>
            Cancel
          </button>
        </div>
      )}

      <div className="flex items-center justify-between">
        <span className="text-[10px] text-text-secondary">In front of titles</span>
        <Switch
          aria-label="In front of titles"
          checked={settings.enabled && !!settings.inFront}
          disabled={!settings.enabled}
          onCheckedChange={(inFront) => updateSettings({ inFront })}
        />
      </div>

      {settings.enabled && (
        <div className="space-y-3 p-3 bg-background-tertiary rounded-lg">
          <div>
            <label className="text-[10px] text-text-secondary block mb-2">
              Background Mode
            </label>
            <div className="grid grid-cols-[repeat(5,minmax(max-content,1fr))] gap-0.5">
              {BACKGROUND_MODES.map((mode) => (
                <button
                  key={mode.value}
                  onClick={() => updateSettings({ mode: mode.value })}
                  className={`flex flex-col items-center gap-1 px-0.5 py-2 rounded transition-colors ${
                    settings.mode === mode.value
                      ? "bg-primary/20 border border-primary"
                      : "bg-background-secondary hover:bg-background-primary border border-transparent"
                  }`}
                >
                  {mode.icon}
                  <span className="text-[9px] text-text-primary">
                    {mode.label}
                  </span>
                </button>
              ))}
            </div>
            {settings.mode === "original" && !settings.inFront && (
              <p className="mt-2 text-[9px] text-text-muted">
                Keeps your background. Turn on In front of titles to put a title behind the person.
              </p>
            )}
          </div>

          {settings.mode === "blur" && (
            <div>
              <div className="flex items-center justify-between mb-1">
                <label className="text-[10px] text-text-secondary">
                  Blur Amount
                </label>
                <span className="text-[10px] text-text-muted font-mono">
                  {settings.blurAmount}px
                </span>
              </div>
              <Slider
                min={0}
                max={50}
                step={1}
                value={[settings.blurAmount]}
                onValueChange={(value) => updateSettings({ blurAmount: value[0] })}
              />
            </div>
          )}

          {settings.mode === "color" && (
            <div>
              <label className="text-[10px] text-text-secondary block mb-2">
                Background Color
              </label>
              <div className="grid grid-cols-8 gap-1 mb-2">
                {PRESET_COLORS.map((color) => (
                  <button
                    key={color}
                    onClick={() => updateSettings({ backgroundColor: color })}
                    className={`w-6 h-6 rounded border-2 transition-all ${
                      settings.backgroundColor === color
                        ? "border-primary scale-110"
                        : "border-transparent hover:scale-105"
                    }`}
                    style={{ backgroundColor: color }}
                  />
                ))}
              </div>
              <input
                type="color"
                value={settings.backgroundColor}
                onChange={(e) => updateSettings({ backgroundColor: e.target.value })}
                className="w-full h-8 rounded cursor-pointer"
              />
            </div>
          )}

          {settings.mode === "image" && (
            <div>
              <label className="text-[10px] text-text-secondary block mb-2">
                Background Image
              </label>
              <button
                onClick={chooseImage}
                className="w-full py-2 bg-background-secondary hover:bg-background-primary text-text-primary rounded text-[10px] transition-colors flex items-center justify-center gap-2"
              >
                <ImageIcon size={14} />
                Choose Image
              </button>
              {settings.backgroundImageId && (
                <div className="mt-2 text-[9px] text-text-muted truncate">
                  Image loaded
                </div>
              )}
            </div>
          )}

          <div>
            <div className="flex items-center justify-between mb-1">
              <label className="text-[10px] text-text-secondary">
                Edge Smoothing
              </label>
              <span className="text-[10px] text-text-muted font-mono">
                {settings.edgeBlur}
              </span>
            </div>
            <Slider
              min={0}
              max={10}
              step={1}
              value={[settings.edgeBlur]}
              onValueChange={(value) => updateSettings({ edgeBlur: value[0] })}
            />
          </div>

          <div>
            <div className="flex items-center justify-between mb-1">
              <label className="text-[10px] text-text-secondary">
                Detection Threshold
              </label>
              <span className="text-[10px] text-text-muted font-mono">
                {Math.round(settings.threshold * 100)}%
              </span>
            </div>
            <Slider
              min={0}
              max={100}
              step={1}
              value={[settings.threshold * 100]}
              onValueChange={(value) => updateSettings({ threshold: value[0] / 100 })}
            />
          </div>

          <div className="flex items-start gap-2 p-2 bg-primary/10 rounded border border-primary/20">
            <Info size={14} className="text-primary flex-shrink-0 mt-0.5" />
            <p className="text-[9px] text-text-muted">
              {[`${Math.round(settings.kept * 100)}% of the picture is kept.`, ...settings.notes].join(" ")}
            </p>
            {again && !job && (
              <button className={small} onClick={run}>
                Run again
              </button>
            )}
          </div>
        </div>
      )}
    </div>
  );
};

export default BackgroundRemovalSection;
