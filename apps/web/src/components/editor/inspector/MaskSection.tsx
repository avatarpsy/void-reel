import React, { useEffect, useRef, useState } from "react";
import {
  Square,
  Circle,
  Pentagon,
  Pen,
  Trash2,
  Eye,
  EyeOff,
  ChevronDown,
  ChevronRight,
  Copy,
  RefreshCw,
  type LucideIcon,
} from "lucide-react";
import { Slider } from "@openreel/ui";
import { clipSourceTime, maskAt, type MaskParams, type MaskPlace, type MaskShape } from "@openreel/core";
import { asUndoStep, startUndoStep } from "../../../services/clip-engine-state";
import {
  addMask, masksOf, onNextPreviewStroke, polygonMask, removeMask, toClipFrame, updateMask, type ClipMask,
} from "../../../services/picture-tools";
import { useProjectStore } from "../../../stores/project-store";
import { useTimelineStore } from "../../../stores/timeline-store";

interface MaskSectionProps {
  clipId: string;
}

const MASK_SHAPES: { id: MaskShape; name: string; icon: LucideIcon }[] = [
  { id: "rectangle", name: "Rectangle", icon: Square },
  { id: "ellipse", name: "Ellipse", icon: Circle },
  { id: "polygon", name: "Polygon", icon: Pentagon },
];

const MaskSlider: React.FC<{
  label: string;
  value: number;
  min: number;
  max: number;
  unit: string;
  onChange: (value: number) => void;
  onDone: () => void;
}> = ({ label, value, min, max, unit, onChange, onDone }) => (
  <div className="space-y-1">
    <div className="flex items-center justify-between">
      <label className="text-[9px] text-text-muted">{label}</label>
      <span className="text-[9px] text-text-secondary">
        {Math.round(value)}
        {unit}
      </span>
    </div>
    <Slider
      aria-label={label}
      min={Math.min(min, Math.floor(value))}
      max={Math.max(max, Math.ceil(value))}
      step={1}
      value={[Math.round(value)]}
      onValueChange={(v) => onChange(v[0])}
      onValueCommit={onDone}
    />
  </div>
);

const MaskItem: React.FC<{
  mask: ClipMask;
  /** Where a moving mask is right now. */
  place: MaskPlace;
  /** Pixels on the frame's shorter side: what softness and expansion count in. */
  short: number;
  isSelected: boolean;
  isExpanded: boolean;
  onSelect: () => void;
  onToggleExpand: () => void;
  onDelete: () => void;
  onDuplicate: () => void;
  onChange: (params: Partial<MaskParams>) => void;
  onSlide: (params: Partial<MaskParams>) => void;
  onSlideDone: () => void;
}> = ({
  mask,
  place,
  short,
  isSelected,
  isExpanded,
  onSelect,
  onToggleExpand,
  onDelete,
  onDuplicate,
  onChange,
  onSlide,
  onSlideDone,
}) => {
  const shape = MASK_SHAPES.find((s) => s.id === mask.shape)!;
  const MaskIcon = mask.drawn ? Pen : shape.icon;
  const slider = (label: string, value: number, min: number, max: number, unit: string, params: (v: number) => Partial<MaskParams>) => (
    <MaskSlider label={label} value={value} min={min} max={max} unit={unit} onChange={(v) => onSlide(params(v))} onDone={onSlideDone} />
  );

  return (
    <div
      className={`border rounded-lg overflow-hidden transition-colors ${
        isSelected ? "border-primary bg-primary/10" : "border-border"
      }`}
    >
      <div
        onClick={onSelect}
        className="w-full flex items-center gap-2 p-2 cursor-pointer hover:bg-background-tertiary transition-colors"
      >
        <button
          onClick={(e) => {
            e.stopPropagation();
            onToggleExpand();
          }}
          className="p-0.5"
          title={isExpanded ? "Hide settings" : "Show settings"}
        >
          {isExpanded ? (
            <ChevronDown size={12} className="text-text-muted" />
          ) : (
            <ChevronRight size={12} className="text-text-muted" />
          )}
        </button>
        <MaskIcon size={12} className="text-primary" />
        <span className="flex-1 text-left text-[10px] font-medium text-text-primary">
          {mask.drawn ? "Freehand" : shape.name}
        </span>
        <button
          onClick={(e) => {
            e.stopPropagation();
            onChange({ inverted: !mask.inverted });
          }}
          className={`p-1 rounded transition-colors ${
            mask.inverted
              ? "bg-amber-500/20 text-amber-400"
              : "text-text-muted hover:text-text-primary"
          }`}
          title={mask.inverted ? "Mask Inverted" : "Mask Normal"}
        >
          {mask.inverted ? <EyeOff size={10} /> : <Eye size={10} />}
        </button>
        <button
          onClick={(e) => {
            e.stopPropagation();
            onDuplicate();
          }}
          className="p-1 text-text-muted hover:text-text-primary transition-colors"
          title="Duplicate Mask"
        >
          <Copy size={10} />
        </button>
        <button
          onClick={(e) => {
            e.stopPropagation();
            onDelete();
          }}
          className="p-1 text-text-muted hover:text-red-400 transition-colors"
          title="Delete Mask"
        >
          <Trash2 size={10} />
        </button>
      </div>

      {isExpanded && (
        <div className="p-2 space-y-3 border-t border-border bg-background-tertiary/50">
          {!mask.points && (
            <div className="grid grid-cols-2 gap-1">
              {MASK_SHAPES.filter((s) => s.id !== "polygon").map((s) => (
                <button
                  key={s.id}
                  onClick={() => onChange({ shape: s.id })}
                  aria-pressed={mask.shape === s.id}
                  className={`flex items-center justify-center gap-1 py-1.5 text-[9px] rounded transition-colors ${
                    mask.shape === s.id
                      ? "bg-primary/20 text-primary"
                      : "bg-background-secondary text-text-secondary hover:text-text-primary"
                  }`}
                >
                  <s.icon size={10} />
                  {s.name}
                </button>
              ))}
            </div>
          )}
          {slider("Left / right", place.x * 100, 0, 100, "%", (v) => ({ x: v / 100 }))}
          {slider("Up / down", place.y * 100, 0, 100, "%", (v) => ({ y: v / 100 }))}
          {slider("Width", place.width * 100, 1, 200, "%", (v) => ({ width: v / 100 }))}
          {slider("Height", place.height * 100, 1, 200, "%", (v) => ({ height: v / 100 }))}
          {slider("Softness", mask.feather * short, 0, 100, "px", (v) => ({ feather: v / short }))}
          {slider("Expansion", mask.expansion * short, -100, 100, "px", (v) => ({ expansion: v / short }))}
          {slider("Opacity", mask.opacity * 100, 0, 100, "%", (v) => ({ opacity: v / 100 }))}

          <div className="flex items-center gap-2 pt-2 border-t border-border">
            <button
              onClick={() => onChange({ inverted: !mask.inverted })}
              className={`flex-1 flex items-center justify-center gap-1 py-1.5 text-[9px] rounded transition-colors ${
                mask.inverted
                  ? "bg-amber-500/20 text-amber-400"
                  : "bg-background-secondary text-text-secondary hover:text-text-primary"
              }`}
            >
              {mask.inverted ? <EyeOff size={10} /> : <Eye size={10} />}
              {mask.inverted ? "Inverted" : "Invert"}
            </button>
            <span className="text-[8px] text-text-muted">
              {mask.motion?.length
                ? `${mask.motion.length} keyframes`
                : "No keyframes"}
            </span>
          </div>
        </div>
      )}
    </div>
  );
};

const NEW_MASKS: Record<MaskShape, Partial<MaskParams>> = {
  rectangle: { shape: "rectangle" },
  ellipse: { shape: "ellipse" },
  polygon: polygonMask([{ x: 0.5, y: 0.2 }, { x: 0.8, y: 0.5 }, { x: 0.5, y: 0.8 }, { x: 0.2, y: 0.5 }]),
};

export const MaskSection: React.FC<MaskSectionProps> = ({ clipId }) => {
  const project = useProjectStore((state) => state.project);
  const { width, height } = project.settings;
  const short = Math.min(width, height);
  const masks = masksOf(clipId);
  const clip = useProjectStore((state) => state.getClip(clipId));
  // Only a moving mask needs to know the time; 0 keeps the panel still otherwise.
  const playhead = useTimelineStore((state) => (masks.some((m) => m.motion?.length) ? state.playheadPosition : 0));
  const sourceTime = clip ? clipSourceTime(clip, Math.min(clip.duration, Math.max(0, playhead - clip.startTime))) : 0;
  const [selectedMaskId, setSelectedMaskId] = useState<string | null>(null);
  const [expandedMasks, setExpandedMasks] = useState<Set<string>>(new Set());
  const [isDrawing, setIsDrawing] = useState(false);
  const stopDrawing = useRef<(() => void) | null>(null);
  useEffect(() => () => stopDrawing.current?.(), [clipId]);

  const add = (params: Partial<MaskParams>) => {
    const id = asUndoStep(clipId, "Add mask", () => addMask(clipId, params));
    if (!id) return;
    setSelectedMaskId(id);
    setExpandedMasks((prev) => new Set([...prev, id]));
  };
  const change = (mask: ClipMask, params: Partial<MaskParams>) =>
    asUndoStep(clipId, "Change mask", () => updateMask(clipId, mask.id, params, sourceTime));

  /** One drag of a slider is one undo step. */
  const drag = useRef<(() => void) | null>(null);
  const endDrag = () => {
    drag.current?.();
    drag.current = null;
  };
  useEffect(() => endDrag, [clipId]);
  const slide = (mask: ClipMask, params: Partial<MaskParams>) => {
    if (!drag.current) {
      drag.current = startUndoStep(clipId, "Change mask");
      // A drag that ends where it began sends no commit.
      window.addEventListener("pointerup", () => setTimeout(endDrag), { once: true });
    }
    updateMask(clipId, mask.id, params, sourceTime);
  };
  const remove = (ids: string[]) =>
    asUndoStep(clipId, "Delete mask", () => ids.forEach((id) => removeMask(clipId, id)));

  /** The next line drawn on the preview, closed, is the mask. */
  const drawFreehand = () => {
    if (stopDrawing.current) return stopDrawing.current();
    const cancel = onNextPreviewStroke((line) => {
      end();
      const clip = useProjectStore.getState().getClip(clipId);
      const corners = clip ? line.map((p) => toClipFrame(clip, p, width, height)) : [];
      if (corners.length > 5) add({ ...polygonMask(corners), drawn: true });
    });
    const end = () => {
      cancel();
      stopDrawing.current = null;
      setIsDrawing(false);
    };
    stopDrawing.current = end;
    setIsDrawing(true);
  };

  const toggleMaskExpanded = (maskId: string) => {
    setExpandedMasks((prev) => {
      const next = new Set(prev);
      if (next.has(maskId)) {
        next.delete(maskId);
      } else {
        next.add(maskId);
      }
      return next;
    });
  };

  return (
    <div className="space-y-3">
      <div className="flex items-center gap-2 p-2 bg-gradient-to-r bg-primary/10 rounded-lg border border-primary/30">
        <Square size={16} className="text-primary" />
        <div className="flex-1">
          <span className="text-[11px] font-medium text-text-primary">
            Masking
          </span>
          <p className="text-[9px] text-text-muted">
            Control visible regions of clip
          </p>
        </div>
      </div>

      <div className="space-y-2">
        <div className="flex items-center justify-between">
          <span className="text-[10px] font-medium text-text-secondary">
            Add Mask Shape
          </span>
        </div>
        <div className="grid grid-cols-4 gap-1">
          {MASK_SHAPES.map((shape) => {
            const Icon = shape.icon;
            return (
              <button
                key={shape.id}
                onClick={() => add(NEW_MASKS[shape.id])}
                className="flex flex-col items-center gap-1 p-2 rounded-lg bg-background-tertiary hover:bg-primary/20 border border-transparent hover:border-primary/30 transition-colors"
                title={shape.name}
              >
                <Icon size={14} className="text-text-secondary" />
                <span className="text-[8px] text-text-muted">{shape.name}</span>
              </button>
            );
          })}
          <button
            onClick={drawFreehand}
            className={`flex flex-col items-center gap-1 p-2 rounded-lg hover:bg-primary/20 border hover:border-primary/30 transition-colors ${
              isDrawing ? "bg-primary/20 border-primary/30" : "bg-background-tertiary border-transparent"
            }`}
            title={isDrawing ? "Draw around the part to keep, on the preview" : "Draw Freehand"}
          >
            <Pen size={14} className="text-text-secondary" />
            <span className="text-[8px] text-text-muted">Freehand</span>
          </button>
        </div>
      </div>

      {masks.length > 0 ? (
        <div className="space-y-2">
          <div className="flex items-center justify-between">
            <span className="text-[10px] font-medium text-text-secondary">
              Masks ({masks.length})
            </span>
            <button
              onClick={() => remove(masks.map((m) => m.id))}
              className="flex items-center gap-1 px-2 py-1 text-[9px] text-red-400 hover:bg-red-400/10 rounded transition-colors"
            >
              <RefreshCw size={10} />
              Clear All
            </button>
          </div>

          <div className="space-y-2">
            {masks.map((mask) => (
              <MaskItem
                key={mask.id}
                mask={mask}
                place={maskAt(mask, sourceTime)}
                short={short}
                isSelected={selectedMaskId === mask.id}
                isExpanded={expandedMasks.has(mask.id)}
                onSelect={() => setSelectedMaskId(mask.id)}
                onToggleExpand={() => toggleMaskExpanded(mask.id)}
                onDelete={() => remove([mask.id])}
                onDuplicate={() => {
                  const { id: _, ...params } = mask;
                  add(params);
                }}
                onChange={(params) => change(mask, params)}
                onSlide={(params) => slide(mask, params)}
                onSlideDone={endDrag}
              />
            ))}
          </div>
        </div>
      ) : (
        <div className="text-center py-4">
          <Square
            size={24}
            className="mx-auto mb-2 text-text-muted opacity-50"
          />
          <p className="text-[10px] text-text-muted">No masks on this clip</p>
          <p className="text-[9px] text-text-muted mt-1">
            Click a shape above to add a mask
          </p>
        </div>
      )}

      <div className="pt-2 border-t border-border">
        <p className="text-[9px] text-text-muted text-center">
          Masks control which parts of the clip are visible
        </p>
      </div>
    </div>
  );
};

export default MaskSection;
