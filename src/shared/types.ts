export type EqPreset = 'flat' | 'voice' | 'bass';

/** Chrome's id for whatever the operating system currently uses. */
export const DEFAULT_OUTPUT = 'default';

/** 'all' follows every connected device; otherwise a list of device ids. */
export type Outputs = 'all' | readonly string[];

export interface DspSettings {
  /** Linear, 0.0 to 3.0. */
  gain: number;
  normalizer: boolean;
  eqPreset: EqPreset;
  muted: boolean;
  outputs: Outputs;
}

export const DEFAULT_SETTINGS: Readonly<DspSettings> = {
  gain: 1,
  normalizer: false,
  eqPreset: 'flat',
  muted: false,
  outputs: [DEFAULT_OUTPUT],
};

/** What the popup shows for one tab. */
export interface TabAudioState extends DspSettings {
  tabId: number;
  windowId: number;
  title: string;
  favIconUrl?: string;
  audible: boolean;
  captured: boolean;
  /** A call tab (Meet, Zoom, Teams) that ducks the others. */
  priority: boolean;
  /** The tab the popup was opened on. */
  active: boolean;
}

export type EngineTab = DspSettings & { priority: boolean };

/** Both in dB: rms is dBFS after all gains, reduction is <= 0. */
export interface MeterLevel {
  rms: number;
  reduction: number;
}

export type ExtensionMessage =
  // Background -> offscreen
  | { type: 'INIT_TAB_CAPTURE'; tabId: number; streamId: string; priority: boolean; autoDucking: boolean }
  | { type: 'SET_PRIORITY'; tabId: number; priority: boolean }
  | { type: 'GET_ENGINE_STATE' }
  // Popup -> background -> offscreen
  | { type: 'UPDATE_DSP'; tabId: number; payload: Partial<DspSettings> }
  | { type: 'CLEANUP_TAB'; tabId: number }
  | { type: 'SET_AUTO_DUCKING'; enabled: boolean }
  // Popup -> background
  | { type: 'GET_STATE' }
  // Offscreen -> background
  | { type: 'ENGINE_IDLE' }
  | { type: 'TAB_RELEASED'; tabId: number }
  // Content script -> background
  | { type: 'FULLSCREEN_CHANGED'; active: boolean }
  // Replies
  | { type: 'STATE_SNAPSHOT'; tabs: Record<number, TabAudioState>; autoDucking: boolean }
  | { type: 'ENGINE_SNAPSHOT'; tabs: Record<number, EngineTab> }
  // Offscreen -> popup, over the metering port
  | { type: 'METERING_DATA'; levels: Record<number, MeterLevel>; ducking: boolean };

export type MessageOf<T extends ExtensionMessage['type']> = Extract<ExtensionMessage, { type: T }>;

export type ErrorCode = 'NOT_INVOKED' | 'CAPTURE_FAILED' | 'OUTPUT_FAILED' | 'INTERNAL';

export type Result<T> = { ok: true; value: T } | { ok: false; code: ErrorCode; error: string };

/** runtime.sendMessage reaches every extension page, so each message names its receiver. */
export type Target = 'background' | 'offscreen';

export interface Envelope {
  target: Target;
  message: ExtensionMessage;
}

interface Replies {
  GET_STATE: MessageOf<'STATE_SNAPSHOT'>;
  GET_ENGINE_STATE: MessageOf<'ENGINE_SNAPSHOT'>;
}

export type ReplyOf<M extends ExtensionMessage> = M['type'] extends keyof Replies ? Replies[M['type']] : null;

/**
 * The physical output devices. Empty until the extension has microphone permission, because Chrome
 * hides ids and names before that. The aliases are left out: they repeat a device that is already
 * listed, and playing to both would double its sound.
 */
export async function listOutputDevices(): Promise<MediaDeviceInfo[]> {
  const devices = await navigator.mediaDevices.enumerateDevices();
  return devices.filter(
    (d) => d.kind === 'audiooutput' && d.deviceId && d.deviceId !== DEFAULT_OUTPUT && d.deviceId !== 'communications',
  );
}

export const METERING_PORT = 'metering';

/** An error that keeps its code across the message boundary. */
export class MixerError extends Error {
  readonly code: ErrorCode;
  constructor(code: ErrorCode, message: string) {
    super(message);
    this.code = code;
  }
}

export function toFailure(error: unknown): { ok: false; code: ErrorCode; error: string } {
  return {
    ok: false,
    code: error instanceof MixerError ? error.code : 'INTERNAL',
    error: error instanceof Error ? error.message : String(error),
  };
}

export async function send<M extends ExtensionMessage>(target: Target, message: M): Promise<ReplyOf<M>> {
  const envelope: Envelope = { target, message };
  const result = (await chrome.runtime.sendMessage(envelope)) as Result<ReplyOf<M>> | undefined;
  if (!result) throw new MixerError('INTERNAL', `No reply to ${message.type}`);
  if (!result.ok) throw new MixerError(result.code, result.error);
  return result.value;
}

type Handler = (message: ExtensionMessage, sender: chrome.runtime.MessageSender) => Promise<ExtensionMessage | null>;

export function listen(target: Target, handler: Handler): void {
  chrome.runtime.onMessage.addListener((raw: unknown, sender, sendResponse) => {
    const envelope = raw as Partial<Envelope> | null;
    if (envelope?.target !== target || !envelope.message) return false;
    handler(envelope.message, sender).then(
      (value) => sendResponse({ ok: true, value }),
      (error: unknown) => sendResponse(toFailure(error)),
    );
    return true; // the reply is asynchronous
  });
}
