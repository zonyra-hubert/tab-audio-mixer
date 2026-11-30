import type { EqPreset } from './types';

/** Seconds. Time constant for every user-driven parameter change (click-free). */
export const SMOOTHING = 0.015;

export const GAIN_MIN = 0;
export const GAIN_MAX = 3;

export const ANALYSER_FFT_SIZE = 256;

export interface EqCurve {
  /** High-pass corner. 10 Hz is below anything audible, so it acts as "off". */
  highpassHz: number;
  band: { type: 'peaking' | 'lowshelf'; frequency: number; gain: number; Q: number };
}

export const EQ_PRESETS: Record<EqPreset, EqCurve> = {
  flat: { highpassHz: 10, band: { type: 'peaking', frequency: 3000, gain: 0, Q: 1.2 } },
  voice: { highpassHz: 100, band: { type: 'peaking', frequency: 3000, gain: 4.5, Q: 1.2 } },
  bass: { highpassHz: 10, band: { type: 'lowshelf', frequency: 80, gain: 5, Q: 1.2 } },
};

/** Web Audio reads a high-pass Q in dB: -3.01 dB is Butterworth, with no bump at the corner. */
export const HIGHPASS_Q_DB = 20 * Math.log10(Math.SQRT1_2);

export interface CompressorCurve {
  threshold: number;
  knee: number;
  ratio: number;
  attack: number;
  release: number;
}

export const NORMALIZER_ON: CompressorCurve = { threshold: -24, knee: 12, ratio: 8, attack: 0.003, release: 0.25 };

/** Ratio 1 with no knee is a unity pass-through (and Chrome's makeup gain becomes 1). */
export const NORMALIZER_OFF: CompressorCurve = { threshold: 0, knee: 0, ratio: 1, attack: 0.003, release: 0.25 };

export const DUCKING = {
  pollMs: 50,
  thresholdDb: -35,
  /** Speech must last longer than this before anything ducks. */
  attackHoldMs: 200,
  /** A 256-sample window is about 5 ms, so one quiet reading between syllables is normal. */
  gapToleranceMs: 120,
  releaseHoldMs: 1200,
  duckedGain: 0.25,
  rampDownMs: 150,
  rampUpMs: 500,
} as const;

/** setTargetAtTime covers 95% of the distance in three time constants. */
export const rampTimeConstant = (ms: number): number => ms / 1000 / 3;

/** Level reported for digital silence. */
export const SILENCE_DB = -100;

export const METER_INTERVAL_MS = 33;

/** How often to look for plugged and unplugged devices. Chrome on Linux does not always report them. */
export const DEVICE_POLL_MS = 2000;

export const IDLE_CLOSE_MS = 60_000;
