import React, { useCallback, useState, useEffect } from "react";

interface XY { x: number; y: number }
/** On the screen. */
interface ScreenPoint extends XY { in?: XY; out?: XY }

interface MotionPathHandlesProps {
  points: ScreenPoint[];
  selectedPoint: number | null;
  hoveredPoint: number | null;
  disabled: boolean;
  onPointSelect: (index: number) => void;
  onPointHover: (index: number | null) => void;
  onPointMove: (index: number, screenX: number, screenY: number) => void;
  onPointRemove: (index: number) => void;
  onHandleMove: (
    pointIndex: number,
    side: "in" | "out",
    screenX: number,
    screenY: number
  ) => void;
}

interface DragState {
  type: "point" | "in" | "out";
  pointIndex: number;
  startX: number;
  startY: number;
  initialX: number;
  initialY: number;
}

export const MotionPathHandles: React.FC<MotionPathHandlesProps> = ({
  points,
  selectedPoint,
  hoveredPoint,
  disabled,
  onPointSelect,
  onPointHover,
  onPointMove,
  onPointRemove,
  onHandleMove,
}) => {
  const [dragState, setDragState] = useState<DragState | null>(null);

  const handleMouseDown = useCallback(
    (
      e: React.MouseEvent,
      type: "point" | "in" | "out",
      pointIndex: number,
      initialX: number,
      initialY: number
    ) => {
      if (disabled) return;
      e.preventDefault();
      e.stopPropagation();

      setDragState({
        type,
        pointIndex,
        startX: e.clientX,
        startY: e.clientY,
        initialX,
        initialY,
      });

      if (type === "point") {
        onPointSelect(pointIndex);
      }
    },
    [disabled, onPointSelect]
  );

  const handleMouseMove = useCallback(
    (e: MouseEvent) => {
      if (!dragState) return;

      const deltaX = e.clientX - dragState.startX;
      const deltaY = e.clientY - dragState.startY;
      const newX = dragState.initialX + deltaX;
      const newY = dragState.initialY + deltaY;

      if (dragState.type === "point") {
        onPointMove(dragState.pointIndex, newX, newY);
      } else {
        onHandleMove(dragState.pointIndex, dragState.type, newX, newY);
      }
    },
    [dragState, onPointMove, onHandleMove]
  );

  const handleMouseUp = useCallback(() => {
    setDragState(null);
  }, []);

  useEffect(() => {
    if (dragState) {
      window.addEventListener("mousemove", handleMouseMove);
      window.addEventListener("mouseup", handleMouseUp);
      return () => {
        window.removeEventListener("mousemove", handleMouseMove);
        window.removeEventListener("mouseup", handleMouseUp);
      };
    }
  }, [dragState, handleMouseMove, handleMouseUp]);

  const handleContextMenu = useCallback(
    (e: React.MouseEvent, index: number) => {
      e.preventDefault();
      if (points.length > 2) {
        onPointRemove(index);
      }
    },
    [points.length, onPointRemove]
  );

  return (
    <g>
      {points.map((point, index) => {
        const isSelected = selectedPoint === index;
        const isHovered = hoveredPoint === index;

        return (
          <g key={`point-${index}`}>
            {isSelected && !disabled && (["in", "out"] as const).map((side) => {
              const handle = point[side];
              return handle && (
                <g key={side}>
                  <line x1={handle.x} y1={handle.y} x2={point.x} y2={point.y} stroke="#a855f7" strokeWidth="1" opacity="0.6" />
                  <circle
                    cx={handle.x}
                    cy={handle.y}
                    r="5"
                    fill="#a855f7"
                    stroke="white"
                    strokeWidth="1"
                    data-motion-path-handle={`${index}-${side}`}
                    className="cursor-move pointer-events-auto"
                    onMouseDown={(e) => handleMouseDown(e, side, index, handle.x, handle.y)}
                  />
                </g>
              );
            })}

            <g
              transform={`translate(${point.x}, ${point.y}) rotate(45)`}
              data-motion-path-point={index}
              className={disabled ? "" : "pointer-events-auto cursor-move"}
              onMouseDown={(e) =>
                handleMouseDown(e, "point", index, point.x, point.y)
              }
              onMouseEnter={() => onPointHover(index)}
              onMouseLeave={() => onPointHover(null)}
              onContextMenu={(e) => handleContextMenu(e, index)}
            >
              <rect
                x="-7"
                y="-7"
                width="14"
                height="14"
                fill={isSelected ? "#22d3ee" : isHovered ? "#67e8f9" : "white"}
                stroke={isSelected ? "white" : "#22d3ee"}
                strokeWidth="2"
                rx="2"
              />

              {index === 0 && (
                <text
                  transform="rotate(-45)"
                  x="0"
                  y="4"
                  textAnchor="middle"
                  fill={isSelected ? "white" : "#22d3ee"}
                  fontSize="8"
                  fontWeight="bold"
                  className="pointer-events-none select-none"
                >
                  S
                </text>
              )}
              {index === points.length - 1 && index !== 0 && (
                <text
                  transform="rotate(-45)"
                  x="0"
                  y="4"
                  textAnchor="middle"
                  fill={isSelected ? "white" : "#22d3ee"}
                  fontSize="8"
                  fontWeight="bold"
                  className="pointer-events-none select-none"
                >
                  E
                </text>
              )}
            </g>
          </g>
        );
      })}
    </g>
  );
};

export default MotionPathHandles;
