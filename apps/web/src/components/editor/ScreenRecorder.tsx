import React, { useEffect, useRef, useState } from "react";
import {
  Monitor,
  Mic,
  MicOff,
  Volume2,
  VolumeX,
  Camera,
  Video,
  Headphones,
  Circle,
  Settings,
  AlertCircle,
  ScrollText,
  Smartphone,
} from "lucide-react";
import { useRecorderStore } from "../../stores/recorder-store";
import { useProjectStore } from "../../stores/project-store";
import {
  ScreenRecorderService,
  type VideoResolution,
  type FrameRate,
  type WebcamResolution,
  type RecordingMode,
  type WebcamAspect,
  type RecordingResult,
  WEBCAM_ASPECTS,
} from "../../services/screen-recorder";
import { RecordingControls } from "./RecordingControls";
import { Teleprompter } from "./Teleprompter";
import { ensureWhisperModel } from "../../services/teleprompter-asr";
import { toast } from "../../stores/notification-store";
import {
  canRecordOnPhone,
  sendRecordOnPhone,
  PHONE_EXPLAINER,
  PHONE_SENT_MESSAGE,
  type PhoneResult,
} from "../../services/record-on-phone";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  Select,
  SelectTrigger,
  SelectValue,
  SelectContent,
  SelectItem,
} from "@openreel/ui";

interface ScreenRecorderProps {
  isOpen: boolean;
  onClose: () => void;
  onRecordingComplete: (screenBlob: Blob, webcamBlob?: Blob, mode?: RecordingMode) => void;
}

const MODE_OPTIONS: { value: RecordingMode; label: string; Icon: typeof Monitor }[] = [
  { value: "screen", label: "Screen", Icon: Monitor },
  { value: "camera", label: "Webcam", Icon: Camera },
  { value: "both", label: "Both", Icon: Video },
  { value: "audio", label: "Audio", Icon: Headphones },
];

const RESOLUTION_OPTIONS: {
  value: VideoResolution;
  label: string;
  desc: string;
}[] = [
  { value: "720p", label: "720p HD", desc: "1280×720 - Smaller files" },
  { value: "1080p", label: "1080p Full HD", desc: "1920×1080 - Recommended" },
  { value: "1440p", label: "1440p QHD", desc: "2560×1440 - High quality" },
  { value: "4k", label: "4K Ultra HD", desc: "3840×2160 - Maximum quality" },
];

const FRAMERATE_OPTIONS: { value: FrameRate; label: string }[] = [
  { value: 30, label: "30 fps" },
  { value: 60, label: "60 fps" },
];

const WEBCAM_RESOLUTION_OPTIONS: { value: WebcamResolution; label: string }[] =
  [
    { value: "480p", label: "480p" },
    { value: "720p", label: "720p" },
    { value: "1080p", label: "1080p" },
  ];

export const ScreenRecorder: React.FC<ScreenRecorderProps> = ({
  isOpen,
  onClose,
  onRecordingComplete,
}) => {
  const {
    status,
    options,
    error,
    previewStream,
    audioDevices,
    videoDevices,
    setOptions,
    setVideoOption,
    setAudioOption,
    setWebcamOption,
    setMic,
    setCamera,
    startPreview,
    stopPreview,
    teleprompterEnabled,
    teleprompterScript,
    setTeleprompter,
    requestPermissions,
    startRecording,
    stopRecording,
    cancelRecording,
    pauseRecording,
    resumeRecording,
    reset,
  } = useRecorderStore();

  const webcamVideoRef = useRef<HTMLVideoElement>(null);
  // Support is per mode: a phone browser can record webcam and audio but has
  // no screen sharing, so only the modes this browser can do are offered.
  const modeOptions = MODE_OPTIONS.filter((m) => ScreenRecorderService.isSupported(m.value));
  const isSupported = ScreenRecorderService.isSupported(options.mode ?? "screen");
  /**
   * "Phone": send a notification to the person's phone and record there. Needs
   * no camera or screen access here, so it is offered on every browser, but
   * only inside the studio page, which is what can reach the phone. Kept out
   * of the saved recorder options on purpose: the next open starts on a real
   * recording mode, not on a send button.
   */
  const phoneAvailable = React.useMemo(() => canRecordOnPhone(), []);
  const [phoneMode, setPhoneMode] = useState(false);
  const [phoneSend, setPhoneSend] = useState<
    { state: "idle" } | { state: "sending" } | ({ state: "done" } & PhoneResult)
  >({ state: "idle" });
  /** A camera take that came out as a near-still: the user decides, we never drop it. */
  const [badTake, setBadTake] = useState<{ result: RecordingResult; message: string } | null>(null);
  const features = ScreenRecorderService.getSupportedFeatures();

  // The project's aspect ratio drives webcam capture so the recorded clip
  // fills the project frame (portrait project → portrait take). Read live so
  // a mid-session aspect change is reflected on the next recording. This only
  // CONSTRAINS capture — it never writes back to the project settings.
  const projectAspect = useProjectStore(
    (s) => (s.project.settings.width || 16) / (s.project.settings.height || 9),
  );
  useEffect(() => {
    if (isOpen) setOptions({ targetAspect: projectAspect });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isOpen, projectAspect]);

  /** "16:9", "9:16", … for the "Match project" row, so the default is legible. */
  const projectAspectLabel = (() => {
    const near = WEBCAM_ASPECTS.find(
      (a) => a.ratio !== null && Math.abs(a.ratio - projectAspect) <= 0.02 * a.ratio,
    );
    if (near) return near.value;
    return `${projectAspect.toFixed(2)}:1`;
  })();

  // Re-acquire the preview when the chosen shape or quality changes, so what
  // the user sees is what the take will be. The measured mode is cached per
  // camera+aspect+tier, so a repeat selection costs one getUserMedia, not a
  // full re-probe.
  const webcamAspect = options.webcam.aspect ?? "project";
  const webcamRes = options.webcam.resolution;
  /** The shape the take will be — drives the preview frame. */
  const previewAspect =
    WEBCAM_ASPECTS.find((a) => a.value === webcamAspect)?.ratio ?? projectAspect;
  const didMountRef = useRef(false);
  useEffect(() => {
    if (!didMountRef.current) {
      didMountRef.current = true;
      return;
    }
    if (!isOpen) return;
    const m = options.mode ?? "screen";
    if (m === "camera" || m === "both") void startPreview(m);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [webcamAspect, webcamRes]);

  // Belt-and-suspenders: make sure the on-device Whisper model is being fetched
  // (silently, in the background) by the time the Record dialog opens with the
  // teleprompter on. Idempotent + shares the browser cache, so it never causes a
  // redundant download — in the common case it's already installed site-wide.
  useEffect(() => {
    if (isOpen && teleprompterEnabled) ensureWhisperModel();
  }, [isOpen, teleprompterEnabled]);

  const mode: RecordingMode = options.mode ?? "screen";
  const showScreenSettings = !phoneMode && (mode === "screen" || mode === "both");
  const showWebcam = !phoneMode && (mode === "camera" || mode === "both");
  const showAudioOnly = !phoneMode && mode === "audio";
  // Every mode but screen-only always records the mic; screen-only has a toggle.
  const micUsed = options.audio.microphone || mode !== "screen";

  // Picking a mode keeps the legacy webcam.enabled / microphone flags in sync so
  // the rest of the recorder + previews behave consistently.
  const setMode = (next: RecordingMode) => {
    setPhoneMode(false);
    setPhoneSend({ state: "idle" });
    setOptions({
      mode: next,
      webcam: { ...options.webcam, enabled: next === "camera" || next === "both" },
      audio: {
        ...options.audio,
        microphone: next !== "screen" ? true : options.audio.microphone,
      },
    });
    // Show a live preview (and reveal device names) the moment a media mode is
    // chosen; release it for screen-only.
    if (next === "camera" || next === "both" || next === "audio") {
      void startPreview(next);
    } else {
      stopPreview();
    }
  };

  useEffect(() => {
    if (webcamVideoRef.current && previewStream) {
      webcamVideoRef.current.srcObject = previewStream;
    }
  }, [previewStream]);

  // Acquire the config preview when the dialog opens on a media mode; release
  // on close / unmount. Mode-change previews are handled in setMode.
  useEffect(() => {
    if (isOpen && (mode === "camera" || mode === "both" || mode === "audio")) {
      void startPreview(mode);
    } else {
      stopPreview();
    }
    return () => stopPreview();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isOpen]);

  // The saved mode may not work in this browser (screen on a phone): switch to
  // the first one that does. Runs after the effect above, so its preview wins.
  // A browser that can record nothing at all still has the phone.
  useEffect(() => {
    // A VERTICAL project is someone talking to camera, not a screen capture:
    // opening on Screen at 1920x1080 (the default) was the wrong first offer.
    if (isOpen && projectAspect < 0.9 && mode === "screen" && ScreenRecorderService.isSupported("camera")) {
      setMode("camera");
    } else if (isOpen && !ScreenRecorderService.isSupported(mode) && modeOptions.length > 0) {
      setMode(modeOptions[0].value);
    } else if (isOpen && modeOptions.length === 0 && phoneAvailable) {
      choosePhone();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isOpen]);

  // Every open starts fresh: not on the phone panel, no old "Sent" line.
  useEffect(() => {
    if (!isOpen) {
      setPhoneMode(false);
      setPhoneSend({ state: "idle" });
    }
  }, [isOpen]);

  /** Show the phone panel; the camera preview is not needed for it. */
  function choosePhone() {
    stopPreview();
    setPhoneMode(true);
    setPhoneSend({ state: "idle" });
  }

  const handleSendToPhone = async () => {
    if (phoneSend.state === "sending") return;
    setPhoneSend({ state: "sending" });
    const r = await sendRecordOnPhone({ script: teleprompterScript, aspect: projectAspectLabel });
    setPhoneSend({
      state: "done",
      ok: r.ok,
      message: r.ok ? PHONE_SENT_MESSAGE : r.message || "Couldn't reach your phone. Try again.",
    });
  };

  useEffect(() => {
    if (!isOpen) {
      if (status === "idle" || status === "error") {
        reset();
      }
    }
  }, [isOpen, status, reset]);

  const handleStartRecording = async () => {
    // Release the preview so recording acquires fresh streams with the chosen
    // devices (permission is already granted, so re-acquire is instant).
    stopPreview();
    const hasPermissions = await requestPermissions();
    if (hasPermissions) {
      await startRecording();
    }
  };

  /** Hand a finished take to the editor and close. */
  const finishTake = (result: RecordingResult) => {
    const cap = result.capture;
    // We record at the PROJECT's aspect by default. If the camera had no mode
      // at that aspect it could sustain, say so plainly — the user should know
      // the clip will be framed by the compositor rather than shot that way.
      if (cap && cap.matchedAspect === false && cap.width && cap.height) {
        toast.info(
          "Recorded at your camera's own shape",
          `Your camera couldn't run at this project's aspect ratio, so the take is ${cap.width}×${cap.height}. ` +
            "It'll be fitted to the project frame on the timeline.",
        );
      }
    onRecordingComplete(result.screenBlob, result.webcamBlob, result.mode);
    onClose();
  };

  const handleStopRecording = async () => {
    const result = await stopRecording();
    if (result) {
      // A camera can report a healthy track while delivering almost no frames
      // (a bad capture geometry does exactly this). The file then looks fine —
      // right size, audio intact — and only reveals itself as a static image
      // when the user plays it back. Catch it here, while they can still just
      // record again, but let them keep it: it's their take. `capture` is only
      // set for camera streams (screen capture sends frames only on change).
      const cap = result.capture;
      if (cap && cap.frames !== null && cap.durationSec > 2) {
        const fps = cap.frames / cap.durationSec;
        if (fps < 5) {
          setBadTake({
            result,
            message:
              `Your camera only sent ${fps.toFixed(1)} frames per second at ${cap.width}×${cap.height}, ` +
              "so the video may play back like a still image. You can keep it, or delete it and try a different camera resolution.",
          });
          return;
        }
      }
      finishTake(result);
    }
  };

  const handleCancel = () => {
    cancelRecording();
    onClose();
  };

  if (!isOpen) return null;

  if (badTake) {
    return (
      <Dialog open onOpenChange={() => {/* a choice is required */}}>
        <DialogContent className="max-w-md p-6 gap-4 bg-background-secondary border-border">
          <DialogHeader className="space-y-0">
            <DialogTitle className="text-base font-bold text-text-primary">
              This take may not have recorded properly
            </DialogTitle>
          </DialogHeader>
          <p className="text-sm text-text-muted">{badTake.message}</p>
          <div className="flex justify-end gap-3">
            <button
              onClick={() => {
                setBadTake(null);
                onClose();
              }}
              className="px-4 py-2 text-sm text-text-secondary hover:text-text-primary transition-colors"
            >
              Delete take
            </button>
            <button
              onClick={() => {
                const { result } = badTake;
                setBadTake(null);
                finishTake(result);
              }}
              className="px-4 py-2 bg-primary hover:bg-primary-hover text-white text-sm font-medium rounded-lg transition-colors"
            >
              Keep anyway
            </button>
          </div>
        </DialogContent>
      </Dialog>
    );
  }

  if (status === "countdown" || status === "recording" || status === "paused") {
    // The live webcam preview + countdown are rendered INSIDE the editor's
    // player window (InlineRecordingPreview in Preview.tsx) — framed to the
    // project aspect so the user sees exactly what the take will look like on
    // the timeline. No fullscreen overlay. Here we only float the teleprompter
    // (draggable, speech-tracked) + the top-center controls. Countdown uses the
    // same tree, so the prompter shows at its start position during the 3-2-1
    // and stays mounted (and listening) into the take.
    return (
      <>
        {teleprompterEnabled && teleprompterScript.trim() && (
          <Teleprompter
            script={teleprompterScript}
            active={status === "recording"}
            live
            holdLabel={status === "countdown" ? "Starting…" : "Paused"}
            onClose={() => setTeleprompter({ enabled: false })}
          />
        )}
        <RecordingControls
          onStop={handleStopRecording}
          onPause={pauseRecording}
          onResume={resumeRecording}
          onCancel={handleCancel}
        />
      </>
    );
  }

  return (
    <Dialog open onOpenChange={(open) => !open && handleCancel()}>
      <DialogContent className="max-w-2xl p-0 gap-0 bg-background-secondary border-border overflow-hidden flex flex-col max-h-[90vh]">
        <DialogHeader className="p-4 border-b border-border bg-background-tertiary space-y-0 flex-shrink-0">
          <div className="flex items-center gap-3">
            <Circle size={20} className="text-error fill-error animate-pulse" />
            <DialogTitle className="text-lg font-bold text-text-primary">
              Record
            </DialogTitle>
          </div>
        </DialogHeader>

        {/* Scrollable body — the dialog can be taller than the viewport
            (webcam mode shows mode + audio + camera + preview + teleprompter);
            without this the fixed-centered Radix content overflows top AND
            bottom and the footer's Start Recording button is unreachable. */}
        <div className="p-6 space-y-6 flex-1 overflow-y-auto min-h-0">
          {!isSupported && !phoneMode && (
            <div className="flex items-start gap-3 p-4 bg-error/10 border border-error/30 rounded-lg">
              <AlertCircle
                size={20}
                className="text-error flex-shrink-0 mt-0.5"
              />
              <div>
                <p className="text-sm font-medium text-error">
                  Recording not supported
                </p>
                <p className="text-xs text-text-muted mt-1">
                  This browser can't record this way. Please use Chrome, Edge,
                  or Firefox.
                </p>
              </div>
            </div>
          )}

          {error && !phoneMode && (
            <div className="flex items-start gap-3 p-4 bg-error/10 border border-error/30 rounded-lg">
              <AlertCircle
                size={20}
                className="text-error flex-shrink-0 mt-0.5"
              />
              <div>
                <p className="text-sm font-medium text-error">
                  Recording Error
                </p>
                <p className="text-xs text-text-muted mt-1">{error}</p>
              </div>
            </div>
          )}

          {/* What to record — screen / webcam / both / audio */}
          <div className="space-y-3">
            <div className="flex items-center gap-2 text-sm font-medium text-text-primary">
              <Circle size={14} className="text-error fill-error" />
              <span>What to record</span>
            </div>
            <div
              className="grid gap-2"
              style={{
                gridTemplateColumns: `repeat(${Math.max(1, modeOptions.length + (phoneAvailable ? 1 : 0))}, minmax(0, 1fr))`,
              }}
            >
              {modeOptions.map(({ value, label, Icon }) => (
                <button
                  key={value}
                  onClick={() => setMode(value)}
                  className={`flex flex-col items-center justify-center gap-1.5 px-1 py-3 rounded-lg border transition-all ${
                    !phoneMode && mode === value
                      ? "bg-primary/10 border-primary text-primary"
                      : "bg-background-tertiary border-border text-text-secondary hover:border-text-muted"
                  }`}
                >
                  <Icon size={18} />
                  <span className="text-xs font-medium">{label}</span>
                </button>
              ))}
              {phoneAvailable && (
                <button
                  onClick={choosePhone}
                  className={`flex flex-col items-center justify-center gap-1.5 px-1 py-3 rounded-lg border transition-all ${
                    phoneMode
                      ? "bg-primary/10 border-primary text-primary"
                      : "bg-background-tertiary border-border text-text-secondary hover:border-text-muted"
                  }`}
                >
                  <Smartphone size={18} />
                  <span className="text-xs font-medium">Phone</span>
                </button>
              )}
            </div>
            {showAudioOnly && (
              <p className="text-[10px] text-text-muted">
                Audio-only — records your microphone as a voiceover track. No video, no screen prompt.
              </p>
            )}
          </div>

          {phoneMode && (
            <div className="space-y-3">
              <p className="text-sm text-text-secondary">{PHONE_EXPLAINER}</p>
              <div>
                <label className="block text-xs text-text-muted mb-2" htmlFor="phone-lines">
                  Your lines (optional)
                </label>
                <textarea
                  id="phone-lines"
                  value={teleprompterScript}
                  onChange={(e) => setTeleprompter({ script: e.target.value })}
                  placeholder="What you want to say. It shows on your phone while you record."
                  rows={4}
                  className="w-full bg-background-tertiary border border-border rounded-lg p-3 text-sm text-text-primary placeholder:text-text-muted resize-y focus:outline-none focus:border-primary"
                />
              </div>
              {phoneSend.state === "done" && (
                <p role="status" className={`text-sm ${phoneSend.ok ? "text-green-500" : "text-error"}`}>
                  {phoneSend.message}
                </p>
              )}
            </div>
          )}

          {showScreenSettings && (
          <div className="space-y-4">
            <div className="flex items-center gap-2 text-sm font-medium text-text-primary">
              <Monitor size={16} />
              <span>Video Settings</span>
            </div>

            <div className="grid grid-cols-2 gap-4">
              <div>
                <label className="block text-xs text-text-muted mb-2">
                  Resolution
                </label>
                <Select
                  value={options.video.resolution}
                  onValueChange={(v) => setVideoOption("resolution", v as VideoResolution)}
                  disabled={!isSupported}
                >
                  <SelectTrigger className="w-full bg-background-tertiary border-border text-text-primary">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent className="bg-background-secondary border-border">
                    {RESOLUTION_OPTIONS.map((opt) => (
                      <SelectItem key={opt.value} value={opt.value}>
                        {opt.label}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                <p className="text-[10px] text-text-muted mt-1">
                  {
                    RESOLUTION_OPTIONS.find(
                      (o) => o.value === options.video.resolution,
                    )?.desc
                  }
                </p>
              </div>

              <div>
                <label className="block text-xs text-text-muted mb-2">
                  Frame Rate
                </label>
                <Select
                  value={String(options.video.frameRate)}
                  onValueChange={(v) => setVideoOption("frameRate", parseInt(v) as FrameRate)}
                  disabled={!isSupported}
                >
                  <SelectTrigger className="w-full bg-background-tertiary border-border text-text-primary">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent className="bg-background-secondary border-border">
                    {FRAMERATE_OPTIONS.map((opt) => (
                      <SelectItem key={opt.value} value={String(opt.value)}>
                        {opt.label}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
            </div>
          </div>
          )}

          {!phoneMode && (
          <div className="space-y-4">
            <div className="flex items-center gap-2 text-sm font-medium text-text-primary">
              <Settings size={16} />
              <span>Audio Settings</span>
            </div>

            <div className="flex gap-4">
              {showScreenSettings && (
              <button
                onClick={() =>
                  setAudioOption("systemAudio", !options.audio.systemAudio)
                }
                disabled={!isSupported || !features.systemAudio}
                className={`flex-1 flex items-center justify-center gap-2 p-3 rounded-lg border transition-all ${
                  options.audio.systemAudio
                    ? "bg-primary/10 border-primary text-primary"
                    : "bg-background-tertiary border-border text-text-secondary hover:border-text-muted"
                } ${(!isSupported || !features.systemAudio) && "opacity-50 cursor-not-allowed"}`}
              >
                {options.audio.systemAudio ? (
                  <Volume2 size={18} />
                ) : (
                  <VolumeX size={18} />
                )}
                <span className="text-sm">System Audio</span>
              </button>
              )}

              {mode === "screen" && (
              <button
                onClick={() =>
                  setAudioOption("microphone", !options.audio.microphone)
                }
                disabled={!isSupported}
                className={`flex-1 flex items-center justify-center gap-2 p-3 rounded-lg border transition-all ${
                  options.audio.microphone
                    ? "bg-primary/10 border-primary text-primary"
                    : "bg-background-tertiary border-border text-text-secondary hover:border-text-muted"
                } ${!isSupported && "opacity-50 cursor-not-allowed"}`}
              >
                {options.audio.microphone ? (
                  <Mic size={18} />
                ) : (
                  <MicOff size={18} />
                )}
                <span className="text-sm">Microphone</span>
              </button>
              )}
            </div>

            {micUsed && audioDevices.length > 0 && (
              <div>
                <label className="block text-xs text-text-muted mb-2">
                  Microphone device
                </label>
                <Select
                  value={options.audioDeviceId || "default"}
                  onValueChange={(v) => setMic(v === "default" ? "" : v)}
                >
                  <SelectTrigger className="w-full bg-background-tertiary border-border text-text-primary">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent className="bg-background-secondary border-border">
                    <SelectItem value="default">System default</SelectItem>
                    {audioDevices.map((d) => (
                      <SelectItem key={d.deviceId} value={d.deviceId}>
                        {d.label}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
            )}

            {!features.systemAudio && (
              <p className="text-[10px] text-text-muted">
                System audio capture is only available in Chrome and Edge
                browsers.
              </p>
            )}
          </div>
          )}

          {showWebcam && (
          <div className="space-y-4">
            <div className="flex items-center gap-2 text-sm font-medium text-text-primary">
              <Camera size={16} />
              <span>Webcam{mode === "both" ? " (separate file)" : ""}</span>
            </div>

            {videoDevices.length > 0 && (
              <div>
                <label className="block text-xs text-text-muted mb-2">Camera</label>
                <Select
                  value={options.videoDeviceId || "default"}
                  onValueChange={(v) => setCamera(v === "default" ? "" : v)}
                >
                  <SelectTrigger className="w-full bg-background-tertiary border-border text-text-primary">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent className="bg-background-secondary border-border">
                    <SelectItem value="default">System default</SelectItem>
                    {videoDevices.map((d) => (
                      <SelectItem key={d.deviceId} value={d.deviceId}>
                        {d.label}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
            )}

            <div className="flex gap-4 items-end">
              <div className="flex-1 space-y-3">
                <div>
                  <label className="block text-xs text-text-muted mb-2">
                    Shape
                  </label>
                  <Select
                    value={options.webcam.aspect ?? "project"}
                    onValueChange={(v) => setWebcamOption("aspect", v as WebcamAspect)}
                  >
                    <SelectTrigger className="w-full bg-background-tertiary border-border text-text-primary">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent className="bg-background-secondary border-border">
                      {WEBCAM_ASPECTS.map((opt) => (
                        <SelectItem key={opt.value} value={opt.value}>
                          {opt.value === "project" ? `${opt.label} (${projectAspectLabel})` : opt.label}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
                <div>
                  <label className="block text-xs text-text-muted mb-2">
                    Webcam Resolution
                  </label>
                  <Select
                    value={options.webcam.resolution}
                    onValueChange={(v) => setWebcamOption("resolution", v as WebcamResolution)}
                  >
                    <SelectTrigger className="w-full bg-background-tertiary border-border text-text-primary">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent className="bg-background-secondary border-border">
                      {WEBCAM_RESOLUTION_OPTIONS.map((opt) => (
                        <SelectItem key={opt.value} value={opt.value}>
                          {opt.label}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
              </div>

              {/* Framed to the shape the take will actually be, so the user is
                  previewing their composition and not a 16:9 crop of it. */}
              <div
                className="bg-background-tertiary rounded-lg overflow-hidden border border-border flex items-center justify-center flex-shrink-0"
                style={
                  previewAspect >= 1
                    ? { width: 160, height: Math.round(160 / previewAspect) }
                    : { height: 160, width: Math.round(160 * previewAspect) }
                }
              >
                {previewStream ? (
                  <video
                    ref={webcamVideoRef}
                    autoPlay
                    muted
                    playsInline
                    className="w-full h-full object-cover"
                    style={{ transform: "scaleX(-1)" }}
                  />
                ) : (
                  <span className="text-[10px] text-text-muted px-2 text-center">
                    Camera preview
                  </span>
                )}
              </div>
            </div>

            <p className="text-[10px] text-text-muted">
              {mode === "both"
                ? "Your webcam is saved as a separate file alongside the screen recording, giving you full control in the editor."
                : "Records your webcam (and mic) as a talking-head clip — no screen-share prompt."}
            </p>
          </div>
          )}

          {(showWebcam || showAudioOnly) && (
            <div className="space-y-3">
              <div className="flex items-center justify-between">
                <div className="flex items-center gap-2 text-sm font-medium text-text-primary">
                  <ScrollText size={16} />
                  <span>Teleprompter</span>
                </div>
                <button
                  type="button"
                  onClick={() => setTeleprompter({ enabled: !teleprompterEnabled })}
                  className={`relative w-12 h-6 rounded-full transition-colors ${
                    teleprompterEnabled ? "bg-primary" : "bg-background-tertiary"
                  }`}
                >
                  <div
                    className={`absolute top-1 w-4 h-4 bg-white rounded-full transition-transform ${
                      teleprompterEnabled ? "translate-x-7" : "translate-x-1"
                    }`}
                  />
                </button>
              </div>
              {teleprompterEnabled && (
                <textarea
                  value={teleprompterScript}
                  onChange={(e) => setTeleprompter({ script: e.target.value })}
                  placeholder="Paste or write your script here…"
                  rows={4}
                  className="w-full bg-background-tertiary border border-border rounded-lg p-3 text-sm text-text-primary placeholder:text-text-muted resize-y focus:outline-none focus:border-primary"
                />
              )}
              <p className="text-[10px] text-text-muted">
                Shows your script over the player while you record and scrolls
                as you speak. The speed setting is only used when voice follow
                is off.
              </p>
            </div>
          )}
        </div>

        <div className="flex items-center justify-between p-4 border-t border-border bg-background-tertiary flex-shrink-0">
          <p className="text-xs text-text-muted">
            {phoneMode ? "" : "Recording will start after a 3-second countdown"}
          </p>

          <div className="flex gap-3">
            <button
              onClick={handleCancel}
              className="px-4 py-2 text-sm text-text-secondary hover:text-text-primary transition-colors"
            >
              {phoneMode && phoneSend.state === "done" && phoneSend.ok ? "Close" : "Cancel"}
            </button>
            {phoneMode ? (
              <button
                onClick={handleSendToPhone}
                disabled={phoneSend.state === "sending"}
                className="flex items-center gap-2 px-5 py-2 bg-primary hover:bg-primary-hover text-white font-bold rounded-lg transition-all disabled:opacity-50 disabled:cursor-not-allowed"
              >
                <Smartphone size={14} />
                <span>{phoneSend.state === "sending" ? "Sending…" : "Send to my phone"}</span>
              </button>
            ) : (
            <button
              onClick={handleStartRecording}
              disabled={!isSupported || status === "requesting"}
              className="flex items-center gap-2 px-6 py-2 bg-red-600 hover:bg-red-700 text-white font-bold rounded-lg transition-all disabled:opacity-50 disabled:cursor-not-allowed"
            >
              {status === "requesting" ? (
                <>
                  <div className="w-4 h-4 border-2 border-white/30 border-t-white rounded-full animate-spin" />
                  <span>Requesting Access...</span>
                </>
              ) : (
                <>
                  <Circle size={14} className="fill-current" />
                  <span>Start Recording</span>
                </>
              )}
            </button>
            )}
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
};
