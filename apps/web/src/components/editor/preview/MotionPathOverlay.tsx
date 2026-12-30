import React, { useEffect, useMemo, useRef, useState } from "react";
import { curveOf, positionAt, withPath, type PathPoint } from "@openreel/core";
import { useProjectStore } from "../../../stores/project-store";
import { insertAt, movePathHandle, movePathPoint, readMotionPath, removePathPoint } from "../../../services/motion-path";
import { MotionPathHandles } from "./MotionPathHandles";

interface MotionPathOverlayProps {
  clipId: string;
  /** On the timeline. */
  currentTime: number;
  /** Shown, not to be touched. */
  disabled?: boolean;
}

/** The clip's path over the preview. Everything is kept in frame pixels and only drawn in screen ones. */
export const MotionPathOverlay: React.FC<MotionPathOverlayProps> = ({ clipId, currentTime, disabled = false }) => {
  const project = useProjectStore((s) => s.project);
  const svgRef = useRef<SVGSVGElement>(null);
  const [box, setBox] = useState({ width: 0, height: 0 });
  const [selectedPoint, setSelectedPoint] = useState<number | null>(null);
  const [hoveredPoint, setHoveredPoint] = useState<number | null>(null);

  const path = useMemo(() => readMotionPath(clipId), [clipId, project]);
  const has = !!path?.points.length;
  useEffect(() => {
    if (!svgRef.current) return;
    const watch = new ResizeObserver(([entry]) => setBox({ width: entry.contentRect.width, height: entry.contentRect.height }));
    watch.observe(svgRef.current);
    return () => watch.disconnect();
  }, [has]);

  if (!path || !has) return null;

  const { width, height } = project.settings;
  const kx = box.width / width, ky = box.height / height;
  const toScreen = (p: { x: number; y: number }) => ({ x: (p.x + width / 2) * kx, y: (p.y + height / 2) * ky });
  const toFrame = (x: number, y: number) => ({ x: x / kx - width / 2, y: y / ky - height / 2 });
  const { points, rest, clip } = path;
  const keyframes = withPath([], points);
  const at = (time: number) => toScreen(positionAt(rest, keyframes, time));

  const line = points.map((p, i) => {
    const to = toScreen(p), curve = i ? curveOf(points[i - 1], p) : null;
    if (!i) return `M${to.x},${to.y}`;
    if (!curve) return `L${to.x},${to.y}`;
    const a = toScreen(curve[1]), b = toScreen(curve[2]);
    return `C${a.x},${a.y} ${b.x},${b.y} ${to.x},${to.y}`;
  }).join(" ");

  /** A click on the line adds a point where the clip passes it. */
  const addHere = (e: React.MouseEvent) => {
    const frame = svgRef.current!.getBoundingClientRect(), x = e.clientX - frame.left, y = e.clientY - frame.top;
    const from = points[0].time, span = points[points.length - 1].time - from;
    let best = from, least = Infinity;
    for (let i = 0; i <= 400; i++) {
      const time = from + (span * i) / 400, p = at(time), far = Math.hypot(p.x - x, p.y - y);
      if (far < least) [best, least] = [time, far];
    }
    insertAt(clipId, best);
  };

  const shown = points.map((p: PathPoint) => {
    const s = toScreen(p), handle = (h?: { x: number; y: number }) => h && toScreen({ x: p.x + h.x, y: p.y + h.y });
    return { x: s.x, y: s.y, in: handle(p.in), out: handle(p.out) };
  });
  const now = at(currentTime - clip.startTime);

  return (
    <svg ref={svgRef} className="absolute inset-0 w-full h-full pointer-events-none" style={{ overflow: "visible" }}>
      <path d={line} fill="none" stroke="#22d3ee" strokeWidth="2" strokeDasharray="6 3" opacity="0.8" />
      {!disabled && (
        <path
          d={line}
          fill="none"
          stroke="transparent"
          strokeWidth="16"
          data-motion-path-line
          className="pointer-events-auto cursor-crosshair"
          onClick={(e) => { e.stopPropagation(); addHere(e); }}
        />
      )}

      <MotionPathHandles
        points={shown}
        selectedPoint={selectedPoint}
        hoveredPoint={hoveredPoint}
        disabled={disabled}
        onPointSelect={setSelectedPoint}
        onPointHover={setHoveredPoint}
        onPointMove={(i, x, y) => movePathPoint(clipId, i, toFrame(x, y))}
        onPointRemove={(i) => { setSelectedPoint(null); removePathPoint(clipId, i); }}
        onHandleMove={(i, side, x, y) => movePathHandle(clipId, i, side, toFrame(x, y))}
      />

      <g transform={`translate(${now.x}, ${now.y})`}>
        <circle r="8" fill="#22d3ee" opacity="0.3" />
        <circle r="5" fill="#22d3ee" />
        <circle r="3" fill="white" />
      </g>

      {shown.map((p, i) => (
        <text key={i} x={p.x + 12} y={p.y - 12} fill="white" fontSize="10" fontFamily="system-ui" className="select-none">
          {((points[i].time / clip.duration) * 100).toFixed(0)}%
        </text>
      ))}
    </svg>
  );
};

export default MotionPathOverlay;
