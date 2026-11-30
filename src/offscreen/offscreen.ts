import {
  ANALYSER_FFT_SIZE,
  DEVICE_POLL_MS,
  DUCKING,
  EQ_PRESETS,
  GAIN_MAX,
  GAIN_MIN,
  HIGHPASS_Q_DB,
  IDLE_CLOSE_MS,
  METER_INTERVAL_MS,
  NORMALIZER_OFF,
  NORMALIZER_ON,
  SILENCE_DB,
  SMOOTHING,
  rampTimeConstant,
  type CompressorCurve,
} from '../shared/dsp-presets';
import {
  DEFAULT_OUTPUT,
  DEFAULT_SETTINGS,
  METERING_PORT,
  MixerError,
  listOutputDevices,
  listen,
  send,
  type DspSettings,
  type EngineTab,
  type EqPreset,
  type MeterLevel,
  type MessageOf,
  type Outputs,
} from '../shared/types';

declare global {
  /** In Chrome since 110, missing from TypeScript's DOM types. */
  interface AudioContext {
    setSinkId(sinkId: string): Promise<void>;
  }
}

// ---------------------------------------------------------------------------
// DSP chain: source > high-pass > EQ band > compressor > volume > ducking > analyser > output(s)
//
// The analyser feeds the engine's own destination for the system default, and a bridge stream for
// every other device. An AudioContext plays to one device only, so each device has its own context
// that picks the bridge stream up.
// ---------------------------------------------------------------------------

/** How long to let a band's gain reach 0 dB before changing its filter type. */
const BAND_SWAP_MS = 80;

class TabChain {
  readonly settings: DspSettings = { ...DEFAULT_SETTINGS };
  priority: boolean;

  private readonly ctx: AudioContext;
  private readonly stream: MediaStream;
  private readonly source: MediaStreamAudioSourceNode;
  private readonly highpass: BiquadFilterNode;
  private readonly band: BiquadFilterNode;
  private readonly compressor: DynamicsCompressorNode;
  private readonly volume: GainNode;
  private readonly duck: GainNode;
  private readonly analyser: AnalyserNode;
  private readonly samples = new Float32Array(ANALYSER_FFT_SIZE);
  private bandSwap: ReturnType<typeof setTimeout> | undefined;
  private bridge: MediaStreamAudioDestinationNode | null = null;
  private readonly routes = new Map<string, MediaStreamAudioSourceNode>();
  private direct = true;
  private disposed = false;

  constructor(ctx: AudioContext, stream: MediaStream, options: { priority: boolean; ducked: boolean }) {
    this.ctx = ctx;
    this.stream = stream;
    this.priority = options.priority;

    const flat = EQ_PRESETS.flat;
    this.source = ctx.createMediaStreamSource(stream);
    this.highpass = new BiquadFilterNode(ctx, { type: 'highpass', frequency: flat.highpassHz, Q: HIGHPASS_Q_DB });
    this.band = new BiquadFilterNode(ctx, flat.band);
    this.compressor = new DynamicsCompressorNode(ctx, { ...NORMALIZER_OFF });
    this.volume = new GainNode(ctx, { gain: this.settings.gain });
    this.duck = new GainNode(ctx, { gain: options.ducked ? DUCKING.duckedGain : 1 });
    this.analyser = new AnalyserNode(ctx, { fftSize: ANALYSER_FFT_SIZE });

    this.source
      .connect(this.highpass)
      .connect(this.band)
      .connect(this.compressor)
      .connect(this.volume)
      .connect(this.duck)
      .connect(this.analyser)
      .connect(ctx.destination);
  }

  update(patch: Partial<DspSettings>): void {
    const s = this.settings;
    if (patch.gain !== undefined && Number.isFinite(patch.gain)) {
      s.gain = Math.min(GAIN_MAX, Math.max(GAIN_MIN, patch.gain));
    }
    if (patch.muted !== undefined) s.muted = patch.muted;
    if (patch.gain !== undefined || patch.muted !== undefined) this.glide(this.volume.gain, s.muted ? 0 : s.gain);

    if (patch.normalizer !== undefined && patch.normalizer !== s.normalizer) {
      s.normalizer = patch.normalizer;
      this.applyCompressor(s.normalizer ? NORMALIZER_ON : NORMALIZER_OFF);
    }
    if (patch.outputs === 'all') s.outputs = 'all';
    else if (Array.isArray(patch.outputs)) s.outputs = patch.outputs.length > 0 ? [...patch.outputs] : [DEFAULT_OUTPUT];

    if (patch.eqPreset !== undefined && patch.eqPreset !== s.eqPreset && patch.eqPreset in EQ_PRESETS) {
      s.eqPreset = patch.eqPreset;
      this.applyEq(s.eqPreset);
    }
  }

  /** Call through queueRouting(), which runs one routing change at a time. */
  async applyRoutes(available: ReadonlySet<string>): Promise<void> {
    if (this.disposed) return;
    const wanted = resolveOutputs(this.settings.outputs, available);
    let failure: unknown;

    // New devices are connected before old ones are dropped, so a switch has no silent gap.
    for (const id of wanted) {
      if (id === DEFAULT_OUTPUT || this.routes.has(id)) continue;
      try {
        const output = await openOutput(id);
        if (this.disposed) return;
        if (!this.bridge) {
          this.bridge = new MediaStreamAudioDestinationNode(this.ctx);
          this.analyser.connect(this.bridge);
        }
        const node = output.createMediaStreamSource(this.bridge.stream);
        node.connect(output.destination);
        this.routes.set(id, node);
      } catch (error) {
        failure = error;
      }
    }
    for (const id of [...this.routes.keys()]) if (!wanted.has(id)) this.dropRoute(id);

    // With no working device left, the default is better than losing the tab's sound.
    const direct = wanted.has(DEFAULT_OUTPUT) || this.routes.size === 0;
    if (direct && !this.direct) this.analyser.connect(this.ctx.destination);
    if (!direct && this.direct) this.analyser.disconnect(this.ctx.destination);
    this.direct = direct;

    if (this.bridge && this.routes.size === 0) {
      this.analyser.disconnect(this.bridge);
      this.bridge = null;
    }
    if (failure) throw failure;
  }

  usesOnlyDefault(): boolean {
    const { outputs: chosen } = this.settings;
    return chosen !== 'all' && chosen.every((id) => id === DEFAULT_OUTPUT);
  }

  usesOutput(id: string): boolean {
    return this.routes.has(id);
  }

  dropRoute(id: string): void {
    this.routes.get(id)?.disconnect();
    this.routes.delete(id);
  }

  setDucked(ducked: boolean): void {
    this.glide(
      this.duck.gain,
      ducked ? DUCKING.duckedGain : 1,
      rampTimeConstant(ducked ? DUCKING.rampDownMs : DUCKING.rampUpMs),
    );
  }

  level(): MeterLevel {
    this.analyser.getFloatTimeDomainData(this.samples);
    let sum = 0;
    for (const x of this.samples) sum += x * x;
    const rms = Math.sqrt(sum / this.samples.length);
    return {
      rms: rms > 0 ? Math.max(SILENCE_DB, 20 * Math.log10(rms)) : SILENCE_DB,
      reduction: this.compressor.reduction,
    };
  }

  dispose(): void {
    this.disposed = true;
    clearTimeout(this.bandSwap);
    for (const id of [...this.routes.keys()]) this.dropRoute(id);
    for (const track of this.stream.getTracks()) {
      track.onended = null;
      track.stop();
    }
    const nodes = [this.source, this.highpass, this.band, this.compressor, this.volume, this.duck, this.analyser];
    for (const node of nodes) node.disconnect();
  }

  private glide(param: AudioParam, value: number, timeConstant = SMOOTHING): void {
    param.setTargetAtTime(value, this.ctx.currentTime, timeConstant);
  }

  private applyCompressor(curve: CompressorCurve): void {
    this.glide(this.compressor.threshold, curve.threshold);
    this.glide(this.compressor.knee, curve.knee);
    this.glide(this.compressor.ratio, curve.ratio);
    this.glide(this.compressor.attack, curve.attack);
    this.glide(this.compressor.release, curve.release);
  }

  private applyEq(preset: EqPreset): void {
    const { highpassHz, band } = EQ_PRESETS[preset];
    clearTimeout(this.bandSwap);
    this.glide(this.highpass.frequency, highpassHz);

    const glideBand = (): void => {
      this.glide(this.band.frequency, band.frequency);
      this.glide(this.band.Q, band.Q);
      this.glide(this.band.gain, band.gain);
    };
    if (this.band.type === band.type) {
      glideBand();
      return;
    }
    // Changing a filter's type while it is boosting clicks. At 0 dB both types are a
    // pass-through, so bring the gain there first.
    this.glide(this.band.gain, 0);
    this.bandSwap = setTimeout(() => {
      this.band.type = band.type;
      glideBand();
    }, BAND_SWAP_MS);
  }
}

// ---------------------------------------------------------------------------
// Audio context
// ---------------------------------------------------------------------------

const chains = new Map<number, TabChain>();
let ctx: AudioContext | null = null;

async function runningContext(): Promise<AudioContext> {
  if (!ctx || ctx.state === 'closed') {
    const created = new AudioContext({ latencyHint: 'interactive' });
    // The OS can suspend output (sleep, device change). Come back while anything is captured.
    created.onstatechange = () => {
      if (created.state !== 'running' && created.state !== 'closed' && chains.size > 0) {
        created.resume().catch((error: unknown) => console.warn('AudioContext resume failed', error));
      }
    };
    ctx = created;
  }
  if (ctx.state !== 'running') {
    // resume() stays pending if output is blocked, and a captured tab with no output is a
    // silenced tab, so give up instead of waiting forever.
    await Promise.race([ctx.resume(), new Promise((resolve) => setTimeout(resolve, 2000))]);
  }
  if ((ctx.state as AudioContextState) !== 'running') {
    throw new MixerError('CAPTURE_FAILED', 'Chrome could not start audio output.');
  }
  return ctx;
}

// ---------------------------------------------------------------------------
// Output devices
// ---------------------------------------------------------------------------

/** One running context per device in use, shared by every tab that plays there. */
const outputs = new Map<string, AudioContext>();
let routing: Promise<unknown> = Promise.resolve();
let knownDevices = '';
let deviceTimer: ReturnType<typeof setInterval> | undefined;

const deviceKey = (ids: Iterable<string>): string => [...ids].sort().join();

function resolveOutputs(chosen: Outputs, available: ReadonlySet<string>): Set<string> {
  const ids = chosen === 'all' ? [...available] : chosen.filter((id) => id === DEFAULT_OUTPUT || available.has(id));
  return new Set(ids.length > 0 ? ids : [DEFAULT_OUTPUT]);
}

async function openOutput(id: string): Promise<AudioContext> {
  const existing = outputs.get(id);
  if (existing) return existing;
  const output = new AudioContext({ latencyHint: 'interactive' });
  try {
    await output.setSinkId(id);
    await Promise.race([output.resume(), new Promise((resolve) => setTimeout(resolve, 2000))]);
    if (output.state !== 'running') throw new Error('The device did not start.');
  } catch (error) {
    await output.close().catch(() => undefined);
    console.warn('Could not open output device', error);
    throw new MixerError('OUTPUT_FAILED', 'That device could not be used, so this tab is not playing there.');
  }
  output.onstatechange = () => {
    if (output.state === 'suspended' && outputs.get(id) === output) output.resume().catch(() => undefined);
  };
  outputs.set(id, output);
  return output;
}

/** Routes the given tabs, then closes devices nobody plays to. Rejects if a device failed. */
function queueRouting(targets: () => Iterable<TabChain>): Promise<void> {
  const run = routing.then(async () => {
    const available = new Set((await listOutputDevices()).map((d) => d.deviceId));
    knownDevices = deviceKey(available);
    // An unplugged device's context is dead; plugging it back in needs a new one.
    for (const id of outputs.keys()) {
      if (!available.has(id)) for (const chain of chains.values()) chain.dropRoute(id);
    }
    let failure: unknown;
    for (const chain of targets()) {
      await chain.applyRoutes(available).catch((error: unknown) => {
        failure = error;
      });
    }
    const all = [...chains.values()];
    for (const [id, output] of outputs) {
      if (all.some((chain) => chain.usesOutput(id))) continue;
      outputs.delete(id);
      await output.close().catch(() => undefined);
    }
    if (failure) throw failure;
  });
  routing = run.catch(() => undefined);
  return run;
}

function rerouteAll(): void {
  queueRouting(() => [...chains.values()]).catch((error: unknown) => console.warn('Rerouting failed', error));
}

navigator.mediaDevices.addEventListener('devicechange', rerouteAll);

/**
 * A context whose device disappears still says "running" and plays to nobody, and Chrome on Linux
 * may not fire devicechange. Looking is the only reliable way to notice.
 */
async function pollDevices(): Promise<void> {
  const ids = (await listOutputDevices()).map((d) => d.deviceId);
  if (deviceKey(ids) !== knownDevices) rerouteAll();
}

// ---------------------------------------------------------------------------
// Capture lifecycle
// ---------------------------------------------------------------------------

/** Captures waiting on getUserMedia. CLEANUP_TAB removes the token to cancel one. */
const pending = new Map<number, symbol>();

function tabStream(streamId: string): Promise<MediaStream> {
  // Chrome's non-standard tab-capture constraints are missing from the DOM types.
  const constraints = { audio: { mandatory: { chromeMediaSource: 'tab', chromeMediaSourceId: streamId } } };
  return navigator.mediaDevices.getUserMedia(constraints as unknown as MediaStreamConstraints);
}

function describeMediaError(error: unknown): MixerError {
  if (error instanceof MixerError) return error;
  if (error instanceof DOMException) {
    if (error.name === 'NotAllowedError') {
      return new MixerError('CAPTURE_FAILED', 'Chrome refused access to this tab’s audio.');
    }
    if (error.name === 'AbortError' || error.name === 'NotReadableError' || error.name === 'NotFoundError') {
      return new MixerError('CAPTURE_FAILED', 'This tab’s audio is not available. Reload the tab and try again.');
    }
  }
  return new MixerError('CAPTURE_FAILED', error instanceof Error ? error.message : String(error));
}

async function capture(message: MessageOf<'INIT_TAB_CAPTURE'>): Promise<void> {
  const { tabId, streamId, priority } = message;
  autoDucking = message.autoDucking;
  if (chains.has(tabId)) return;

  const token = Symbol(String(tabId));
  pending.set(tabId, token);
  scheduleIdleCheck();
  let stream: MediaStream | null = null;
  try {
    const audio = await runningContext();
    stream = await tabStream(streamId);
    if (pending.get(tabId) !== token) throw new MixerError('CAPTURE_FAILED', 'The tab was closed.');

    chains.set(tabId, new TabChain(audio, stream, { priority, ducked: ducking && !priority }));
    for (const track of stream.getTracks()) {
      // Fires when Chrome ends the capture itself: tab closed, or sharing stopped.
      track.onended = () => {
        release(tabId);
        send('background', { type: 'TAB_RELEASED', tabId }).catch(() => undefined);
      };
    }
  } catch (error) {
    for (const track of stream?.getTracks() ?? []) track.stop(); // gives the tab its own sound back
    throw describeMediaError(error);
  } finally {
    if (pending.get(tabId) === token) pending.delete(tabId);
    refreshLoops();
  }
}

function release(tabId: number): void {
  pending.delete(tabId);
  chains.get(tabId)?.dispose();
  chains.delete(tabId);
  speech.delete(tabId);
  refreshLoops();
  if (outputs.size > 0) queueRouting(() => []).catch(() => undefined);
}

// ---------------------------------------------------------------------------
// Auto-ducking
// ---------------------------------------------------------------------------

interface Speech {
  startedAt: number | null;
  lastLoudAt: number;
}

const speech = new Map<number, Speech>();
let autoDucking = true;
let ducking = false;
let lastSpeechAt = 0;
let duckTimer: ReturnType<typeof setInterval> | undefined;

function setDucking(next: boolean): void {
  if (ducking === next) return;
  ducking = next;
  for (const chain of chains.values()) if (!chain.priority) chain.setDucked(next);
}

function pollDucking(): void {
  const now = performance.now();
  for (const [tabId, chain] of chains) {
    if (!chain.priority) continue;
    const state = speech.get(tabId) ?? { startedAt: null, lastLoudAt: 0 };
    speech.set(tabId, state);

    if (chain.level().rms > DUCKING.thresholdDb) {
      state.startedAt ??= now;
      state.lastLoudAt = now;
      if (ducking || now - state.startedAt > DUCKING.attackHoldMs) {
        lastSpeechAt = now;
        setDucking(true);
      }
    } else if (now - state.lastLoudAt > DUCKING.gapToleranceMs) {
      state.startedAt = null;
    }
  }
  if (ducking && now - lastSpeechAt >= DUCKING.releaseHoldMs) setDucking(false);
}

// ---------------------------------------------------------------------------
// Metering, only while a popup is open
// ---------------------------------------------------------------------------

const ports = new Set<chrome.runtime.Port>();
let meterTimer: ReturnType<typeof setInterval> | undefined;

function pushMeters(): void {
  const levels: Record<number, MeterLevel> = {};
  for (const [tabId, chain] of chains) levels[tabId] = chain.level();
  const data: MessageOf<'METERING_DATA'> = { type: 'METERING_DATA', levels, ducking };
  for (const port of ports) port.postMessage(data);
}

chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== METERING_PORT) return;
  ports.add(port);
  port.onDisconnect.addListener(() => {
    ports.delete(port);
    refreshLoops();
  });
  refreshLoops();
});

// ---------------------------------------------------------------------------
// Loops and idle shutdown
// ---------------------------------------------------------------------------

let idleTimer: ReturnType<typeof setTimeout> | undefined;

/** Starts or stops each loop to match the current state, so an idle engine does no work. */
function refreshLoops(): void {
  const all = [...chains.values()];
  const canDuck = autoDucking && all.some((c) => c.priority) && all.some((c) => !c.priority);
  if (canDuck) {
    duckTimer ??= setInterval(pollDucking, DUCKING.pollMs);
  } else {
    clearInterval(duckTimer);
    duckTimer = undefined;
    speech.clear();
    setDucking(false);
  }

  if (all.some((c) => !c.usesOnlyDefault())) {
    deviceTimer ??= setInterval(() => void pollDevices().catch(() => undefined), DEVICE_POLL_MS);
  } else {
    clearInterval(deviceTimer);
    deviceTimer = undefined;
  }

  if (ports.size > 0) {
    meterTimer ??= setInterval(pushMeters, METER_INTERVAL_MS);
  } else {
    clearInterval(meterTimer);
    meterTimer = undefined;
  }

  if (chains.size === 0) void ctx?.suspend();
  scheduleIdleCheck();
}

/** The timer lives here because the service worker can be shut down after 30 s. */
function scheduleIdleCheck(): void {
  clearTimeout(idleTimer);
  if (chains.size > 0 || pending.size > 0) return;
  idleTimer = setTimeout(() => {
    send('background', { type: 'ENGINE_IDLE' }).catch(() => scheduleIdleCheck());
  }, IDLE_CLOSE_MS);
}

// ---------------------------------------------------------------------------
// Messages
// ---------------------------------------------------------------------------

listen('offscreen', async (message) => {
  switch (message.type) {
    case 'INIT_TAB_CAPTURE':
      await capture(message);
      return null;
    case 'UPDATE_DSP': {
      const chain = chains.get(message.tabId);
      if (!chain) throw new MixerError('CAPTURE_FAILED', 'This tab is no longer captured.');
      chain.update(message.payload);
      if (message.payload.outputs !== undefined) {
        refreshLoops();
        await queueRouting(() => [chain]);
      }
      return null;
    }
    case 'SET_PRIORITY': {
      const chain = chains.get(message.tabId);
      if (chain && chain.priority !== message.priority) {
        chain.priority = message.priority;
        chain.setDucked(ducking && !message.priority);
        speech.delete(message.tabId);
        refreshLoops();
      }
      return null;
    }
    case 'SET_AUTO_DUCKING':
      autoDucking = message.enabled;
      refreshLoops();
      return null;
    case 'CLEANUP_TAB':
      release(message.tabId);
      return null;
    case 'GET_ENGINE_STATE': {
      const tabs: Record<number, EngineTab> = {};
      for (const [tabId, chain] of chains) tabs[tabId] = { ...chain.settings, priority: chain.priority };
      return { type: 'ENGINE_SNAPSHOT', tabs };
    }
    default:
      throw new MixerError('INTERNAL', `The engine does not handle ${message.type}`);
  }
});

scheduleIdleCheck();
