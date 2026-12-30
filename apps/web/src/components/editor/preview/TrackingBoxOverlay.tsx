import React from "react";
import { animateTransform, clipSourceTime } from "@openreel/core";
import { toFramePixels } from "../../../services/picture-tools";
import { placeAt, useTracking } from "../../../services/tracking";
import { useProjectStore } from "../../../stores/project-store";

/** The box being marked for tracking, or where the tracked thing was found, over the preview. Amber: check it. */
export const TrackingBoxOverlay: React.FC<{ currentTime: number }> = ({ currentTime }) => {
  const box = useTracking((s) => s.box);
  const track = useTracking((s) => (s.box ? s.tracks[s.box.clipId] : undefined));
  const { width, height } = useProjectStore((s) => s.project.settings);
  const clip = useProjectStore((s) => (box ? s.getClip(box.clipId) : undefined));
  const time = clip ? currentTime - clip.startTime : -1;
  if (!box || !clip || time < 0 || time > clip.duration) return null;

  const at = box.marked ?? (track && time >= track.from - 0.05 && time <= track.to + 0.05 ? placeAt(track.points, clipSourceTime(clip, time)) : null);
  if (!at) return null;
  const unsure = !box.marked && track && ((track.checkFrom !== null && time >= track.checkFrom) || (track.checkBefore !== null && time <= track.checkBefore));
  const now = { ...clip, transform: animateTransform(clip.transform, clip.keyframes, time) };
  const corners = [[-1, -1], [1, -1], [1, 1], [-1, 1]].map(([u, v]) => {
    const p = toFramePixels(now, { x: at.x + (u * at.width) / 2, y: at.y + (v * at.height) / 2 }, width, height);
    return `${p.x + width / 2},${p.y + height / 2}`;
  });
  return (
    <svg data-tracking-box viewBox={`0 0 ${width} ${height}`} preserveAspectRatio="none" className="absolute inset-0 w-full h-full pointer-events-none">
      <polygon points={corners.join(" ")} fill="none" stroke={unsure ? "#fbbf24" : "#22d3ee"} strokeWidth="2" vectorEffect="non-scaling-stroke" />
    </svg>
  );
};
