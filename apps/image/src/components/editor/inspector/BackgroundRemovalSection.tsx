import { useEffect, useState } from 'react';
import { Wand2, Loader2 } from 'lucide-react';
import { Slider } from '@openreel/ui';
import { useProjectStore } from '../../../stores/project-store';
import type { CutoutArea, ImageLayer } from '../../../types/project';
import { useSelectionStore } from '../../../stores/selection-store';
import { BackgroundMode, DEFAULT_OPTIONS, firstUse } from '../../../services/background-removal-service';
import { areaOf, removeLayerBackground } from '../../../services/background-removal-apply';

interface Props {
  layer: ImageLayer;
  /** Beside a selection tool: only what works on the selection, and only once there is a cutout. */
  areasOnly?: boolean;
}

export function BackgroundRemovalSection({ layer, areasOnly }: Props) {
  const { project } = useProjectStore();
  const [isProcessing, setIsProcessing] = useState(false);
  const [progress, setProgress] = useState(0);
  const [error, setError] = useState('');
  const [advice, setAdvice] = useState({ assetId: '', text: '' });
  const [first, setFirst] = useState('');
  const selection = useSelectionStore((s) => s.active);
  const [mode, setMode] = useState<BackgroundMode>('transparent');
  const [backgroundColor, setBackgroundColor] = useState(DEFAULT_OPTIONS.backgroundColor!);
  const [blurAmount, setBlurAmount] = useState(DEFAULT_OPTIONS.blurAmount!);

  const asset = project?.assets[layer.sourceId];

  useEffect(() => { void firstUse().then(setFirst); }, [isProcessing]);
  useEffect(() => { setError(''); }, [selection]);

  const changeArea = (keep: boolean) => {
    const area = project && areaOf(layer, project, selection, keep);
    if (area) void run(area);
    else setError('Draw around the area with a selection tool first.');
  };

  const run = async (area?: CutoutArea) => {
    if (!asset?.dataUrl && !asset?.thumbnailUrl) return;

    setIsProcessing(true);
    setProgress(0);
    setError('');
    try {
      // Shared with the agent's img_remove_background — one implementation, so
      // the button and the assistant can never drift apart. It also registers
      // the new asset and repoints the layer in ONE undoable step, which this
      // inline version did not.
      const r = await removeLayerBackground(layer.id, {
        ...(area ? { area } : { mode, backgroundColor, blurAmount }),
        onProgress: setProgress,
      });
      if (!r.ok) setError(r.message ?? 'Background removal failed.');
      else setAdvice({ assetId: r.assetId!, text: r.advice! });
    } finally {
      setIsProcessing(false);
      setProgress(0);
    }
  };

  if (areasOnly && !asset?.cutout) return null;

  return (
    <div className="space-y-3">
      <h4 className="text-xs font-medium text-muted-foreground uppercase tracking-wide">
        Background Removal
      </h4>

      <div className="p-3 space-y-4 bg-secondary/50 rounded-lg">
        {!areasOnly && <div className="space-y-2">
          <label className="text-[10px] text-muted-foreground">Mode</label>
          <div className="grid grid-cols-3 gap-1">
            {(['transparent', 'color', 'blur'] as BackgroundMode[]).map((m) => (
              <button
                key={m}
                onClick={() => setMode(m)}
                className={`px-2 py-1.5 text-[10px] font-medium rounded transition-colors ${
                  mode === m
                    ? 'bg-primary text-primary-foreground'
                    : 'bg-background text-muted-foreground hover:text-foreground hover:bg-accent'
                }`}
              >
                {m.charAt(0).toUpperCase() + m.slice(1)}
              </button>
            ))}
          </div>
        </div>}

        {mode === 'color' && (
          <div className="flex items-center gap-2">
            <label className="text-[10px] text-muted-foreground">Background</label>
            <input
              type="color"
              value={backgroundColor}
              onChange={(e) => setBackgroundColor(e.target.value)}
              className="w-8 h-8 rounded border border-input cursor-pointer"
            />
            <input
              type="text"
              value={backgroundColor}
              onChange={(e) => setBackgroundColor(e.target.value)}
              className="flex-1 px-2 py-1 text-xs bg-background border border-input rounded-md font-mono"
            />
          </div>
        )}

        {mode === 'blur' && (
          <div>
            <div className="flex items-center justify-between mb-1.5">
              <label className="text-[10px] text-muted-foreground">Blur Amount</label>
              <span className="text-[10px] text-muted-foreground">{blurAmount}px</span>
            </div>
            <Slider
              value={[blurAmount]}
              onValueChange={([v]) => setBlurAmount(v)}
              min={5}
              max={30}
              step={1}
            />
          </div>
        )}

        {isProcessing && (
          <div className="space-y-1.5">
            <div className="h-1.5 bg-muted rounded-full overflow-hidden">
              <div
                className="h-full bg-primary transition-all duration-200"
                style={{ width: `${progress}%` }}
              />
            </div>
            <p className="text-[10px] text-muted-foreground text-center">
              {progress < 15 ? 'Loading AI model...' :
               progress < 90 ? 'Analyzing image...' :
               'Finalizing...'}
              {' '}{Math.round(progress)}%
            </p>
          </div>
        )}

        {error && <p className="text-[10px] text-destructive">{error}</p>}

        {!areasOnly && <button
          onClick={() => void run()}
          disabled={isProcessing}
          className="w-full flex items-center justify-center gap-2 px-4 py-2.5 bg-primary text-primary-foreground rounded-lg text-sm font-medium hover:bg-primary/90 disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
        >
          {isProcessing ? (
            <>
              <Loader2 size={16} className="animate-spin" />
              Processing...
            </>
          ) : (
            <>
              <Wand2 size={16} />
              Remove Background
            </>
          )}
        </button>}

        {asset?.cutout && (
          <div className="grid grid-cols-2 gap-1">
            {[true, false].map((keep) => (
              <button
                key={String(keep)}
                onClick={() => changeArea(keep)}
                disabled={isProcessing}
                title={selection ? undefined : 'Draw around the area with a selection tool first'}
                className="px-2 py-1.5 text-[10px] font-medium rounded transition-colors bg-background text-muted-foreground hover:text-foreground hover:bg-accent disabled:opacity-50"
              >
                {keep ? 'Keep selected area' : 'Remove selected area'}
              </button>
            ))}
          </div>
        )}

        {advice.text && advice.assetId === layer.sourceId && <p className="text-[9px] text-muted-foreground">{advice.text}</p>}

        {!areasOnly && <p className="text-[9px] text-muted-foreground text-center">
          {first || 'AI-powered background removal for any image'}
        </p>}
      </div>
    </div>
  );
}
