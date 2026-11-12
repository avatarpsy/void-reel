/**
 * "Uploading video… 42%" while a video goes to storage, and the reason when it
 * fails. A video is tens of megabytes; with no sign of progress the drop looks
 * ignored and people drop it again.
 */
import { Film, AlertCircle } from 'lucide-react';
import { useVideoUploads } from '../../services/video-layer';

export function VideoUploadPill() {
  const items = useVideoUploads((s) => s.items);
  if (!items.length) return null;
  return (
    <div className="fixed bottom-16 left-1/2 -translate-x-1/2 z-[90] flex flex-col gap-2 items-center pointer-events-none">
      {items.map((item) => (
        <div
          key={item.id}
          role="status"
          className={`flex items-center gap-2 rounded-full px-4 py-2 text-xs shadow-lg border ${
            item.error
              ? 'bg-red-950/90 border-red-800 text-red-100'
              : 'bg-background/95 border-border text-foreground'
          }`}
        >
          {item.error ? <AlertCircle size={14} /> : <Film size={14} className="text-primary" />}
          <span className="max-w-[220px] truncate">{item.name}</span>
          <span className="text-muted-foreground">
            {item.error ? item.error : `Uploading video… ${Math.round(item.fraction * 100)}%`}
          </span>
        </div>
      ))}
    </div>
  );
}
