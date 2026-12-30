import React, { useMemo } from "react";
import { Route, Trash2, Plus, Eye, EyeOff } from "lucide-react";
import { useProjectStore } from "../../../stores/project-store";
import { useUIStore } from "../../../stores/ui-store";
import { addPathPoint, clearPath, readMotionPath, setPathLine, switchPath } from "../../../services/motion-path";
import { Button, Switch } from "@openreel/ui";

interface MotionPathSectionProps {
  clipId: string;
}

export const MotionPathSection: React.FC<MotionPathSectionProps> = ({
  clipId,
}) => {
  const { project, updateClipTransform } = useProjectStore();
  const { motionPathMode, motionPathClipId, setMotionPathMode } = useUIStore();
  const path = useMemo(() => readMotionPath(clipId), [clipId, project]);
  const showPath = motionPathClipId === clipId;
  const isEditing = motionPathMode && showPath;

  if (!path) {
    return (
      <div className="text-center py-8 text-text-muted text-xs">
        No clip selected
      </div>
    );
  }

  const isEnabled = path.points.length > 0;

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-2">
          <Route size={14} className="text-primary" />
          <span className="text-xs font-medium text-text-primary">
            Motion Path
          </span>
        </div>
        <Switch checked={isEnabled} onCheckedChange={(on) => {
          switchPath(clipId, on);
          if (!on) setMotionPathMode(false);
        }} />
      </div>

      {isEnabled && (
        <>
          <div className="p-3 bg-background-tertiary rounded-lg space-y-3">
            <div className="flex items-center justify-between">
              <span className="text-[10px] text-text-secondary">Show Path</span>
              <div className="flex items-center gap-2">
                <button
                  onClick={() => setMotionPathMode(false, showPath ? undefined : clipId)}
                  className={`p-1.5 rounded transition-colors ${
                    showPath
                      ? "bg-primary/20 text-primary"
                      : "bg-background-elevated text-text-muted"
                  }`}
                >
                  {showPath ? <Eye size={12} /> : <EyeOff size={12} />}
                </button>
              </div>
            </div>

            <div className="flex items-center justify-between">
              <span className="text-[10px] text-text-secondary">
                Auto Orient
              </span>
              <Switch
                checked={path.clip.transform.followPath ?? false}
                onCheckedChange={(followPath) => updateClipTransform(clipId, { followPath })}
              />
            </div>

            <div className="space-y-1">
              <span className="text-[10px] text-text-secondary">Path Type</span>
              <div className="grid grid-cols-3 gap-1">
                {([["straight", "linear"], ["curves", "bezier"], ["smooth", "Smooth"]] as const).map(([line, name]) => (
                  <button
                    key={line}
                    onClick={() => setPathLine(clipId, line)}
                    className={`py-1.5 rounded text-[9px] capitalize transition-colors ${
                      path.line === line
                        ? "bg-primary text-white"
                        : "bg-background-elevated border border-border text-text-secondary hover:text-text-primary"
                    }`}
                  >
                    {name}
                  </button>
                ))}
              </div>
            </div>
          </div>

          <div className="flex items-center justify-between p-3 bg-background-tertiary rounded-lg">
            <div>
              <span className="text-[10px] text-text-secondary">
                Path Points
              </span>
              <p className="text-sm font-medium text-text-primary">
                {path.points.length} points
              </p>
            </div>
            <div className="flex items-center gap-1">
              <button
                onClick={() => addPathPoint(clipId)}
                className="p-1.5 rounded bg-primary/20 text-primary hover:bg-primary/30 transition-colors"
                title="Add point"
              >
                <Plus size={12} />
              </button>
              <button
                onClick={() => {
                  clearPath(clipId);
                  setMotionPathMode(false);
                }}
                className="p-1.5 rounded bg-red-500/20 text-red-400 hover:bg-red-500/30 transition-colors"
                title="Clear path"
              >
                <Trash2 size={12} />
              </button>
            </div>
          </div>

          <Button
            onClick={() => setMotionPathMode(!isEditing, isEditing ? undefined : clipId)}
            className={`w-full ${
              isEditing
                ? "bg-primary text-white"
                : "bg-background-tertiary text-text-primary border border-border hover:bg-background-elevated"
            }`}
            size="sm"
          >
            <Route size={14} className="mr-2" />
            {isEditing ? "Exit Edit Mode" : "Edit Path on Canvas"}
          </Button>

          {isEditing && (
            <div className="p-2 bg-primary/10 border border-primary/30 rounded-lg">
              <p className="text-[9px] text-primary">
                <span className="font-medium">Editing:</span> Click on the path
                to add points. Drag points to move them. Right-click to remove.
                Drag handles to adjust curves.
              </p>
            </div>
          )}

          <div className="p-2 bg-background-tertiary/50 border border-border rounded-lg">
            <p className="text-[9px] text-text-muted">
              <span className="text-text-secondary font-medium">Tip:</span>{" "}
              Motion paths animate the clip's position along a curved path over
              time. Use bezier handles for smooth curves.
            </p>
          </div>
        </>
      )}
    </div>
  );
};

export default MotionPathSection;
