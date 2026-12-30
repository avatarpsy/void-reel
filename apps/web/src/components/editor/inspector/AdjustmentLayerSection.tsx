import React, { useRef, useState } from "react";
import {
  Layers,
  Plus,
  Trash2,
  Eye,
  EyeOff,
  ChevronDown,
  ChevronRight,
  Palette,
  Droplet,
  Copy,
} from "lucide-react";
import { Slider } from "@openreel/ui";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@openreel/ui/components/popover";
import type { BlendMode } from "@openreel/core";
import type { VideoEffectType } from "../../../bridges/effects-bridge";
import { useProjectStore } from "../../../stores/project-store";
import { asUndoStep, startUndoStep } from "../../../services/clip-engine-state";
import { addAdjustmentLayer, adjustmentLayers, removeAdjustmentLayer, setAdjustmentLayer, type AdjustmentLayer } from "../../../services/adjustment-layers";
import { EffectItem } from "./VideoEffectsSection";

interface AdjustmentLayerSectionProps {
  clipId: string;
}

/** Exposure is the brightness effect, as it is for the agent's color-grading. */
const EFFECT_BUTTONS: Array<{ name: string; type: VideoEffectType }> = [
  { name: "Brightness", type: "brightness" },
  { name: "Contrast", type: "contrast" },
  { name: "Saturation", type: "saturation" },
  { name: "Exposure", type: "brightness" },
];

const BLEND_MODES: Array<{ id: BlendMode; name: string; group: string }> = [
  { id: "normal", name: "Normal", group: "Basic" },
  { id: "multiply", name: "Multiply", group: "Darken" },
  { id: "screen", name: "Screen", group: "Lighten" },
  { id: "overlay", name: "Overlay", group: "Contrast" },
  { id: "darken", name: "Darken", group: "Darken" },
  { id: "lighten", name: "Lighten", group: "Lighten" },
  { id: "color-dodge", name: "Color Dodge", group: "Lighten" },
  { id: "color-burn", name: "Color Burn", group: "Darken" },
  { id: "hard-light", name: "Hard Light", group: "Contrast" },
  { id: "soft-light", name: "Soft Light", group: "Contrast" },
  { id: "difference", name: "Difference", group: "Inversion" },
  { id: "exclusion", name: "Exclusion", group: "Inversion" },
  { id: "hue", name: "Hue", group: "Component" },
  { id: "saturation", name: "Saturation", group: "Component" },
  { id: "color", name: "Color", group: "Component" },
  { id: "luminosity", name: "Luminosity", group: "Component" },
];

export const AdjustmentLayerSection: React.FC<AdjustmentLayerSectionProps> = ({
  clipId,
}) => {
  const project = useProjectStore((state) => state.project);
  const store = useProjectStore.getState();
  const [expandedLayer, setExpandedLayer] = useState<string | null>(null);
  const [showBlendModes, setShowBlendModes] = useState(false);

  const currentTrack = project.timeline.tracks.find((t) => t.clips.some((c) => c.id === clipId)) ?? null;
  const currentClip = currentTrack?.clips.find((c) => c.id === clipId);
  // The layers over the selected clip, and the rest.
  const allLayers = adjustmentLayers();
  const trackLayers = allLayers.filter(({ clip }) =>
    currentClip && clip.startTime < currentClip.startTime + currentClip.duration && clip.startTime + clip.duration > currentClip.startTime);

  const handleCreateLayer = async () => {
    if (!currentTrack || !currentClip) return;
    setExpandedLayer(await addAdjustmentLayer(currentTrack.id, currentClip.startTime, currentClip.duration));
  };
  const handleDuplicateLayer = async (layerId: string) => {
    const had = new Set(adjustmentLayers().map((l) => l.clip.id));
    await store.duplicateClip(layerId);
    const copy = adjustmentLayers().find((l) => !had.has(l.clip.id));
    if (copy) setExpandedLayer(copy.clip.id);
  };

  /** One drag of a slider is one undo step. */
  const drag = useRef<(() => void) | null>(null);
  const slide = (layerId: string, edit: () => void) => {
    if (!drag.current) {
      drag.current = startUndoStep(layerId, "Adjustment layer");
      const end = () => setTimeout(() => {
        drag.current?.();
        drag.current = null;
      });
      window.addEventListener("pointerup", end, { once: true });
      window.addEventListener("keyup", end, { once: true });
    }
    edit();
  };

  const renderLayerItem = ({ clip: layer, name, hidden }: AdjustmentLayer) => {
    const effects = store.getVideoEffects(layer.id);
    const opacity = layer.transform.opacity ?? 1;
    const blendMode = layer.blendMode ?? "normal";
    const isExpanded = expandedLayer === layer.id;

    return (
      <div
        key={layer.id}
        className="bg-background-tertiary rounded-lg overflow-hidden"
      >
        <div
          className="flex items-center gap-2 p-2 cursor-pointer hover:bg-background-secondary transition-colors"
          onClick={() => setExpandedLayer(isExpanded ? null : layer.id)}
        >
          <ChevronRight
            size={12}
            className={`text-text-muted transition-transform ${
              isExpanded ? "rotate-90" : ""
            }`}
          />
          <Layers size={12} className="text-indigo-400" />
          <span className="flex-1 text-[10px] text-text-primary truncate">
            {name}
          </span>
          <button
            onClick={(e) => {
              e.stopPropagation();
              setAdjustmentLayer(layer.id, { hidden: !hidden });
            }}
            className={`p-1 rounded transition-colors ${
              !hidden ? "text-text-primary" : "text-text-muted opacity-50"
            }`}
          >
            {!hidden ? <Eye size={12} /> : <EyeOff size={12} />}
          </button>
        </div>

        {isExpanded && (
          <div className="px-2 pb-2 space-y-3">
            <div className="space-y-1.5">
              <div className="flex items-center justify-between">
                <label className="text-[10px] text-text-secondary">
                  Opacity
                </label>
                <span className="text-[10px] font-mono text-text-primary">
                  {Math.round(opacity * 100)}%
                </span>
              </div>
              <Slider
                min={0}
                max={100}
                step={1}
                value={[opacity * 100]}
                onValueChange={(value) =>
                  slide(layer.id, () => store.updateClipTransform(layer.id, { opacity: value[0] / 100 }))
                }
              />
            </div>

            <div className="space-y-1.5">
              <label className="text-[10px] text-text-secondary flex items-center gap-1">
                <Palette size={10} />
                Blend Mode
              </label>
              <Popover open={showBlendModes} onOpenChange={setShowBlendModes}>
                <PopoverTrigger asChild>
                  <button
                    type="button"
                    className="w-full flex items-center justify-between p-2 bg-background-secondary rounded text-[10px] text-text-primary hover:bg-background-tertiary transition-colors"
                  >
                    <span>
                      {BLEND_MODES.find((m) => m.id === blendMode)?.name ||
                        "Normal"}
                    </span>
                    <ChevronDown size={10} />
                  </button>
                </PopoverTrigger>
                <PopoverContent
                  align="start"
                  sideOffset={4}
                  className="w-[var(--radix-popover-trigger-width)] min-w-[180px] p-0 bg-background-secondary border-border max-h-48 overflow-y-auto"
                >
                  {BLEND_MODES.map((mode) => (
                    <button
                      key={mode.id}
                      type="button"
                      onClick={() => {
                        asUndoStep(layer.id, "Blend mode", () => store.updateClipBlendMode(layer.id, mode.id));
                        setShowBlendModes(false);
                      }}
                      className={`w-full text-left px-3 py-1.5 text-[10px] hover:bg-background-tertiary transition-colors ${
                        blendMode === mode.id
                          ? "text-indigo-400 bg-indigo-500/10"
                          : "text-text-secondary"
                      }`}
                    >
                      {mode.name}
                    </button>
                  ))}
                </PopoverContent>
              </Popover>
            </div>

            <div className="space-y-1.5">
              <label className="text-[10px] text-text-secondary flex items-center gap-1">
                <Droplet size={10} />
                Effects ({effects.length})
              </label>
              {effects.length > 0 && (
                <div className="space-y-1">
                  {effects.map((effect) => (
                    <EffectItem
                      key={effect.id}
                      effect={effect}
                      onUpdate={(id, params) => slide(layer.id, () => store.updateVideoEffect(layer.id, id, params))}
                      onToggle={(id, enabled) => asUndoStep(layer.id, "Toggle effect", () => store.toggleVideoEffect(layer.id, id, enabled))}
                      onRemove={(id) => asUndoStep(layer.id, "Remove effect", () => store.removeVideoEffect(layer.id, id))}
                    />
                  ))}
                </div>
              )}
              <div className="grid grid-cols-2 gap-1">
                {EFFECT_BUTTONS.map((preset) => (
                  <button
                    key={preset.name}
                    onClick={() => asUndoStep(layer.id, `Add ${preset.name}`, () => effects.some((e) => e.type === preset.type) || store.addVideoEffect(layer.id, preset.type))}
                    className="p-1.5 text-[9px] text-text-secondary bg-background-secondary rounded hover:bg-indigo-500/10 hover:text-indigo-400 transition-colors"
                  >
                    + {preset.name}
                  </button>
                ))}
              </div>
            </div>

            <div className="flex gap-1 pt-2 border-t border-border">
              <button
                onClick={() => void handleDuplicateLayer(layer.id)}
                className="flex-1 flex items-center justify-center gap-1 py-1.5 bg-background-secondary rounded text-[10px] text-text-secondary hover:text-text-primary transition-colors"
              >
                <Copy size={10} />
                Duplicate
              </button>
              <button
                onClick={() => void removeAdjustmentLayer(layer.id)}
                className="flex-1 flex items-center justify-center gap-1 py-1.5 bg-red-500/10 rounded text-[10px] text-red-400 hover:bg-red-500/20 transition-colors"
              >
                <Trash2 size={10} />
                Delete
              </button>
            </div>
          </div>
        )}
      </div>
    );
  };

  return (
    <div className="space-y-3">
      <div className="flex items-center gap-2 p-2 bg-gradient-to-r from-indigo-500/20 to-violet-500/20 rounded-lg border border-indigo-500/30">
        <Layers size={16} className="text-indigo-400" />
        <div className="flex-1">
          <span className="text-[11px] font-medium text-text-primary">
            Adjustment Layers
          </span>
          <p className="text-[9px] text-text-muted">
            Non-destructive effects on clips below
          </p>
        </div>
      </div>

      <button
        onClick={() => void handleCreateLayer()}
        disabled={!currentClip}
        className={`w-full py-2.5 rounded-lg text-[11px] font-medium flex items-center justify-center gap-2 transition-colors ${
          currentTrack
            ? "bg-indigo-500/20 border border-indigo-500/30 text-indigo-400 hover:bg-indigo-500/30"
            : "bg-background-tertiary text-text-muted cursor-not-allowed"
        }`}
      >
        <Plus size={14} />
        Add Adjustment Layer
      </button>

      {trackLayers.length > 0 && (
        <div className="space-y-2">
          <span className="text-[10px] font-medium text-text-secondary">
            Layers on this clip ({trackLayers.length})
          </span>
          <div className="space-y-1.5">{trackLayers.map(renderLayerItem)}</div>
        </div>
      )}

      {allLayers.length > trackLayers.length && (
        <div className="space-y-2 pt-2 border-t border-border">
          <span className="text-[10px] font-medium text-text-secondary">
            Other Layers
          </span>
          <div className="space-y-1.5">
            {allLayers
              .filter((l) => !trackLayers.some((tl) => tl.clip.id === l.clip.id))
              .map(renderLayerItem)}
          </div>
        </div>
      )}

      <div className="pt-2 border-t border-border">
        <p className="text-[9px] text-text-muted text-center">
          Apply color, effects to all clips below
        </p>
      </div>
    </div>
  );
};

export default AdjustmentLayerSection;
