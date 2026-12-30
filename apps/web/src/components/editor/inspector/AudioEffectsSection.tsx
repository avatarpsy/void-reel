import React, { useState } from "react";
import { ChevronDown, Volume2 } from "lucide-react";
import { AUDIO_EFFECTS, EQ_BANDS, setClipAudioEffect, type EqBand } from "../../../services/clip-audio-effects";
import { useProjectStore } from "../../../stores/project-store";
import { LabeledSlider as Slider } from "@openreel/ui";

const SubSection: React.FC<{
  title: string;
  enabled?: boolean;
  onToggle?: (enabled: boolean) => void;
  defaultOpen?: boolean;
  children: React.ReactNode;
}> = ({ title, enabled = true, onToggle, defaultOpen = false, children }) => {
  const [isOpen, setIsOpen] = useState(defaultOpen);

  return (
    <div
      className={`border rounded-lg overflow-hidden ${
        enabled ? "border-border" : "border-border/50 opacity-60"
      }`}
    >
      <div className="flex items-center gap-2 p-2 bg-background-tertiary">
        <button
          onClick={() => setIsOpen(!isOpen)}
          className="flex-1 flex items-center gap-1"
        >
          <ChevronDown
            size={12}
            className={`transition-transform ${
              isOpen ? "" : "-rotate-90"
            } text-text-muted`}
          />
          <span className="text-[10px] font-medium text-text-primary">
            {title}
          </span>
        </button>
        {onToggle && (
          <button
            onClick={() => onToggle(!enabled)}
            className={`w-8 h-4 rounded-full transition-colors ${
              enabled
                ? "bg-primary"
                : "bg-background-tertiary border border-border"
            }`}
          >
            <div
              className={`w-3 h-3 rounded-full bg-white shadow-sm transition-transform ${
                enabled ? "translate-x-4" : "translate-x-0.5"
              }`}
            />
          </button>
        )}
      </div>
      {isOpen && <div className="p-3 space-y-3">{children}</div>}
    </div>
  );
};

const EQBand: React.FC<{
  frequency: string;
  gain: number;
  onChange: (gain: number) => void;
}> = ({ frequency, gain, onChange }) => {
  const percentage = ((gain + 12) / 24) * 100;

  return (
    <div className="flex flex-col items-center gap-1">
      <div className="h-16 w-4 bg-background-tertiary rounded-full relative overflow-hidden">
        <input
          type="range"
          min={-12}
          max={12}
          value={gain}
          onChange={(e) => onChange(parseFloat(e.target.value))}
          className="absolute inset-0 w-full h-full opacity-0 cursor-pointer z-10"
          style={{ writingMode: "vertical-lr", direction: "rtl" }}
        />
        <div
          className="absolute bottom-0 left-0 right-0 bg-primary/50 rounded-full transition-all"
          style={{ height: `${percentage}%` }}
        />
        <div
          className="absolute left-1/2 -translate-x-1/2 w-3 h-3 bg-white rounded-full shadow-sm pointer-events-none transition-all"
          style={{ bottom: `calc(${percentage}% - 6px)` }}
        />
      </div>
      <span className="text-[8px] text-text-muted">{frequency}</span>
      <span className="text-[8px] font-mono text-text-secondary">
        {gain > 0 ? "+" : ""}
        {gain}
      </span>
    </div>
  );
};

interface AudioEffectsSectionProps {
  clipId: string;
}

const formatFrequency = (freq: number) => (freq >= 1000 ? `${freq / 1000}kHz` : `${freq}Hz`);
const HAS_GAIN = ["lowshelf", "highshelf", "peaking"];

/** The clip's sound effects, straight from the project: an undo, a reload or
 *  an agent's edit shows here at once. */
export const AudioEffectsSection: React.FC<AudioEffectsSectionProps> = ({
  clipId,
}) => {
  const effects = useProjectStore((state) => state.getClip(clipId)?.audioEffects);
  const effect = (type: string) => effects?.find((e) => e.type === type);
  const isOn = (type: string) => effect(type)?.enabled ?? false;
  const values = (type: string) =>
    ({ ...AUDIO_EFFECTS[type].defaults, ...effect(type)?.params }) as Record<string, number>;
  const toggle = (type: string) => (enabled: boolean) => setClipAudioEffect(clipId, type, type === "eq" ? { bands: eqBands } : {}, enabled);
  const change = (type: string) => (key: string, value: number) => setClipAudioEffect(clipId, type, { [key]: value });

  // Bands somebody else set (an agent's highpass, a 3 kHz dip) stay as they
  // are; those with a gain get a fader beside the five usual ones.
  const saved = (effect("eq")?.params as { bands?: EqBand[] } | undefined)?.bands ?? [];
  const eqBands = [
    ...saved,
    ...EQ_BANDS.filter((b) => !saved.some((s) => s.frequency === b.frequency && s.type === b.type)),
  ].sort((a, b) => a.frequency - b.frequency);
  const handleEqBandChange = (index: number, gain: number) =>
    setClipAudioEffect(clipId, "eq", { bands: eqBands.map((b, i) => (i === index ? { ...b, gain } : b)) });

  const compressor = values("compressor");
  const reverb = values("reverb");
  const delay = values("delay");

  return (
    <div className="space-y-3">
      <div className="flex items-center gap-2 p-2 bg-background-tertiary rounded-lg">
        <Volume2 size={14} className="text-text-secondary" />
        <span className="text-[10px] text-text-secondary">
          Audio clip: {clipId.substring(0, 8)}...
        </span>
      </div>

      <SubSection
        title="Equalizer"
        enabled={isOn("eq")}
        onToggle={toggle("eq")}
        defaultOpen
      >
        <div className="flex justify-around py-2">
          {eqBands.map((band, index) => HAS_GAIN.includes(band.type) && (
            <EQBand
              key={`${band.type}-${band.frequency}-${index}`}
              frequency={formatFrequency(band.frequency)}
              gain={band.gain}
              onChange={(gain) => handleEqBandChange(index, gain)}
            />
          ))}
        </div>
      </SubSection>

      <SubSection
        title="Noise Reduction"
        enabled={isOn("noiseReduction")}
        onToggle={toggle("noiseReduction")}
      >
        <Slider
          label="Reduction"
          value={values("noiseReduction").reduction * 100}
          onChange={(v) => change("noiseReduction")("reduction", v / 100)}
          min={0}
          max={100}
          unit="%"
        />
        <p className="text-[9px] text-text-muted">
          Good on steady room noise, like a fan or an air conditioner. Weak on
          traffic.
        </p>
      </SubSection>

      <SubSection
        title="Compressor"
        enabled={isOn("compressor")}
        onToggle={toggle("compressor")}
      >
        <div className="space-y-2">
          <Slider
            label="Threshold"
            value={compressor.threshold}
            onChange={(v) => change("compressor")("threshold", v)}
            min={-60}
            max={0}
            unit="dB"
          />
          <Slider
            label="Ratio"
            value={compressor.ratio}
            onChange={(v) => change("compressor")("ratio", v)}
            min={1}
            max={20}
            step={0.5}
            unit=":1"
          />
          <Slider
            label="Attack"
            value={compressor.attack * 1000}
            onChange={(v) => change("compressor")("attack", v / 1000)}
            min={1}
            max={100}
            step={1}
            unit="ms"
          />
          <Slider
            label="Release"
            value={compressor.release * 1000}
            onChange={(v) => change("compressor")("release", v / 1000)}
            min={10}
            max={1000}
            unit="ms"
          />
        </div>
      </SubSection>

      <SubSection
        title="Reverb"
        enabled={isOn("reverb")}
        onToggle={toggle("reverb")}
      >
        <div className="space-y-2">
          <Slider
            label="Room Size"
            value={reverb.roomSize * 100}
            onChange={(v) => change("reverb")("roomSize", v / 100)}
            min={0}
            max={100}
            unit="%"
          />
          <Slider
            label="Damping"
            value={reverb.damping * 100}
            onChange={(v) => change("reverb")("damping", v / 100)}
            min={0}
            max={100}
            unit="%"
          />
          <Slider
            label="Wet/Dry"
            value={reverb.wetLevel * 100}
            onChange={(v) => change("reverb")("wetLevel", v / 100)}
            min={0}
            max={100}
            unit="%"
          />
        </div>
      </SubSection>

      <SubSection
        title="Delay"
        enabled={isOn("delay")}
        onToggle={toggle("delay")}
      >
        <div className="space-y-2">
          <Slider
            label="Time"
            value={delay.time * 1000}
            onChange={(v) => change("delay")("time", v / 1000)}
            min={1}
            max={2000}
            unit="ms"
          />
          <Slider
            label="Feedback"
            value={delay.feedback * 100}
            onChange={(v) => change("delay")("feedback", v / 100)}
            min={0}
            max={95}
            unit="%"
          />
          <Slider
            label="Wet Level"
            value={delay.wetLevel * 100}
            onChange={(v) => change("delay")("wetLevel", v / 100)}
            min={0}
            max={100}
            unit="%"
          />
        </div>
      </SubSection>
    </div>
  );
};

export default AudioEffectsSection;
