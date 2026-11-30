import { StrictMode, memo, useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import { createRoot } from 'react-dom/client';
import { DEVICE_POLL_MS, GAIN_MAX, METER_INTERVAL_MS, SILENCE_DB } from '../shared/dsp-presets';
import {
  DEFAULT_OUTPUT,
  METERING_PORT,
  MixerError,
  listOutputDevices,
  send,
  type DspSettings,
  type EqPreset,
  type ErrorCode,
  type MessageOf,
  type MeterLevel,
  type Outputs,
  type TabAudioState,
} from '../shared/types';

// ---------------------------------------------------------------------------
// Metering store: 30 updates a second, so it stays out of React state.
// ---------------------------------------------------------------------------

const levels = new Map<number, MeterLevel>();

const METER_FLOOR_DB = -60;
const REDUCTION_RANGE_DB = 24;
const WARN_DB = -18;
const HOT_DB = -6;
const SEGMENT_PX = 3;
const SEGMENT_GAP_PX = 1;

const meterPosition = (db: number): number => Math.min(1, Math.max(0, 1 - db / METER_FLOOR_DB));

/** Fast up, slow down, like a hardware meter. Frame-rate independent. */
function follow(current: number, target: number, elapsedMs: number): number {
  const tau = target > current ? 25 : 180;
  return current + (target - current) * (1 - Math.exp(-elapsedMs / tau));
}

interface MeterColors {
  off: string;
  ok: string;
  warn: string;
  hot: string;
  cut: string;
}

function readColors(): MeterColors {
  const style = getComputedStyle(document.documentElement);
  const token = (name: string): string => style.getPropertyValue(name).trim();
  return {
    off: token('--meter-off'),
    ok: token('--meter-ok'),
    warn: token('--meter-warn'),
    hot: token('--meter-hot'),
    cut: token('--meter-cut'),
  };
}

function drawMeter(canvas: HTMLCanvasElement, colors: MeterColors, db: number, reductionDb: number): void {
  const g = canvas.getContext('2d');
  if (!g) return;
  const dpr = window.devicePixelRatio || 1;
  const width = canvas.clientWidth;
  const height = canvas.clientHeight;
  if (canvas.width !== Math.round(width * dpr) || canvas.height !== Math.round(height * dpr)) {
    canvas.width = Math.round(width * dpr);
    canvas.height = Math.round(height * dpr);
  }
  g.setTransform(dpr, 0, 0, dpr, 0, 0);
  g.clearRect(0, 0, width, height);

  const levelHeight = height - 5;
  const lit = meterPosition(db) * width;
  const step = SEGMENT_PX + SEGMENT_GAP_PX;
  for (let x = 0; x + SEGMENT_PX <= width; x += step) {
    const at = x / width;
    const color = at >= meterPosition(HOT_DB) ? colors.hot : at >= meterPosition(WARN_DB) ? colors.warn : colors.ok;
    g.fillStyle = x + SEGMENT_PX <= lit ? color : colors.off;
    g.fillRect(x, 0, SEGMENT_PX, levelHeight);
  }

  // Gain reduction grows from the right, the direction it pushes the level.
  g.fillStyle = colors.off;
  g.fillRect(0, height - 3, width, 3);
  const cut = Math.min(1, -reductionDb / REDUCTION_RANGE_DB) * width;
  if (cut >= 0.5) {
    g.fillStyle = colors.cut;
    g.fillRect(width - cut, height - 3, cut, 3);
  }
}

function Meter({ tabId, captured }: { tabId: number; captured: boolean }) {
  const ref = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    const canvas = ref.current;
    if (!canvas) return;
    const colors = readColors();
    let shownDb: number = SILENCE_DB;
    let shownCut = 0;
    let last = performance.now();
    let frame = 0;
    const tick = (now: number): void => {
      frame = requestAnimationFrame(tick);
      const elapsed = now - last;
      if (elapsed < METER_INTERVAL_MS - 4) return; // 30 fps
      last = now;
      const level = levels.get(tabId);
      shownDb = follow(shownDb, level?.rms ?? SILENCE_DB, elapsed);
      shownCut = -follow(-shownCut, -(level?.reduction ?? 0), elapsed);
      drawMeter(canvas, colors, shownDb, shownCut);
    };
    drawMeter(canvas, colors, SILENCE_DB, 0);
    if (captured) frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  }, [tabId, captured]);

  return <canvas ref={ref} className="meter" role="img" aria-label="Output level and gain reduction" />;
}

// ---------------------------------------------------------------------------
// Output devices
// ---------------------------------------------------------------------------

interface Device {
  id: string;
  label: string;
}

function useDevices(): readonly Device[] {
  const [devices, setDevices] = useState<readonly Device[]>([]);
  useEffect(() => {
    let live = true;
    const load = async (): Promise<void> => {
      const found = await listOutputDevices();
      const next = found.map((d, i) => ({ id: d.deviceId, label: d.label || `Device ${i + 1}` }));
      // Keep the same array when nothing changed, so polling does not redraw every row.
      if (live) setDevices((old) => (JSON.stringify(old) === JSON.stringify(next) ? old : next));
    };
    const onChange = (): void => void load();
    void load();
    const poll = setInterval(onChange, DEVICE_POLL_MS);
    navigator.mediaDevices.addEventListener('devicechange', onChange);
    return () => {
      live = false;
      clearInterval(poll);
      navigator.mediaDevices.removeEventListener('devicechange', onChange);
    };
  }, []);
  return devices;
}

function describeOutputs(outputs: Outputs, devices: readonly Device[]): string {
  if (outputs === 'all') return 'All devices';
  if (outputs.includes(DEFAULT_OUTPUT)) return 'System default';
  const connected = devices.filter((d) => outputs.includes(d.id));
  if (connected.length === 0) return 'Not connected, using system default';
  return connected.length === 1 ? (connected[0]?.label ?? '') : `${connected.length} devices`;
}

/** Choosing a device leaves "System default" or "All devices"; removing the last returns to the default. */
function toggleOutput(outputs: Outputs, id: string, devices: readonly Device[]): Outputs {
  const current = outputs === 'all' ? devices.map((d) => d.id) : outputs.filter((o) => o !== DEFAULT_OUTPUT);
  const next = current.includes(id) ? current.filter((o) => o !== id) : [...current, id];
  return next.length > 0 ? next : [DEFAULT_OUTPUT];
}

interface OutputPickerProps {
  tab: TabAudioState;
  devices: readonly Device[];
  onChange: RowProps['onChange'];
}

function OutputPicker({ tab, devices, onChange }: OutputPickerProps) {
  const [open, setOpen] = useState(false);
  const { tabId, outputs } = tab;
  const isDefault = outputs !== 'all' && outputs.includes(DEFAULT_OUTPUT);
  const set = (next: Outputs): void => onChange(tabId, { outputs: next });

  return (
    <div className="output">
      <button type="button" className="output-toggle" aria-expanded={open} onClick={() => setOpen(!open)}>
        <span className="output-label">Output</span>
        <span className="output-value">{describeOutputs(outputs, devices)}</span>
        <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true">
          <path d="m4 6 4 4 4-4" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      </button>
      {open &&
        (devices.length > 0 ? (
          <fieldset className="output-list">
            <legend>Play {tab.title} on</legend>
            <label>
              <input type="checkbox" checked={isDefault} onChange={() => set([DEFAULT_OUTPUT])} />
              System default
            </label>
            <label>
              <input
                type="checkbox"
                checked={outputs === 'all'}
                onChange={() => set(outputs === 'all' ? [DEFAULT_OUTPUT] : 'all')}
              />
              All devices
            </label>
            {devices.map((device, i) => (
              <label key={device.id} className={i === 0 ? 'output-first' : undefined}>
                <input
                  type="checkbox"
                  checked={outputs === 'all' || outputs.includes(device.id)}
                  onChange={() => set(toggleOutput(outputs, device.id, devices))}
                />
                <span title={device.label}>{device.label}</span>
              </label>
            ))}
          </fieldset>
        ) : (
          <div className="row-error">
            <span>Chrome hides your audio devices until you allow access once.</span>
            <button type="button" onClick={() => void chrome.tabs.create({ url: chrome.runtime.getURL('devices/devices.html') })}>
              Allow
            </button>
          </div>
        ))}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Row
// ---------------------------------------------------------------------------

interface RowError {
  code: ErrorCode;
  text: string;
}

interface RowProps {
  tab: TabAudioState;
  devices: readonly Device[];
  error: RowError | undefined;
  onChange: (tabId: number, patch: Partial<DspSettings>) => void;
  onRelease: (tabId: number) => void;
}

const EQ_LABELS: ReadonlyArray<[EqPreset, string]> = [
  ['flat', 'Flat'],
  ['voice', 'Voice'],
  ['bass', 'Bass'],
];

function Favicon({ url, title }: { url: string | undefined; title: string }) {
  const [failedUrl, setFailedUrl] = useState<string>();
  if (!url || url === failedUrl || url.startsWith('chrome:')) {
    return <span className="favicon favicon-letter">{title.slice(0, 1).toUpperCase()}</span>;
  }
  return <img className="favicon" src={url} alt="" onError={() => setFailedUrl(url)} />;
}

function SpeakerIcon({ off }: { off: boolean }) {
  return (
    <svg viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true">
      <path d="M2 6h2.5L8 3v10L4.5 10H2z" strokeLinejoin="round" />
      {off ? <path d="m10.5 6 4 4m0-4-4 4" strokeLinecap="round" /> : <path d="M10.5 5.5a3.5 3.5 0 0 1 0 5M12.5 3.5a6.4 6.4 0 0 1 0 9" strokeLinecap="round" />}
    </svg>
  );
}

const Row = memo(function Row({ tab, devices, error, onChange, onRelease }: RowProps) {
  const percent = Math.round(tab.gain * 100);
  const silent = tab.muted || percent === 0;

  const goToTab = async (): Promise<void> => {
    await chrome.tabs.update(tab.tabId, { active: true });
    await chrome.windows.update(tab.windowId, { focused: true });
  };

  return (
    <li className="row" data-captured={tab.captured}>
      <div className="row-head">
        <Favicon url={tab.favIconUrl} title={tab.title} />
        <h2 className="title" title={tab.title}>
          {tab.title}
        </h2>
        {tab.priority && (
          <span className="tag" title="Lowers the other tabs while someone speaks here">
            Call
          </span>
        )}
        {tab.captured && (
          <button
            type="button"
            className="release"
            onClick={() => onRelease(tab.tabId)}
            title="Stop mixing this tab"
            aria-label={`Stop mixing ${tab.title}`}
          >
            <svg viewBox="0 0 16 16" width="14" height="14" stroke="currentColor" strokeWidth="1.5" aria-hidden="true">
              <path d="m4 4 8 8m0-8-8 8" strokeLinecap="round" />
            </svg>
          </button>
        )}
      </div>

      <Meter tabId={tab.tabId} captured={tab.captured} />

      <div className="row-volume">
        <button
          type="button"
          className="mute"
          aria-pressed={tab.muted}
          aria-label={`Mute ${tab.title}`}
          title={tab.muted ? 'Unmute' : 'Mute'}
          onClick={() => onChange(tab.tabId, { muted: !tab.muted })}
        >
          <SpeakerIcon off={silent} />
        </button>
        <div className="fader" style={{ '--pos': percent / (GAIN_MAX * 100) } as CSSProperties} data-silent={silent}>
          <span className="fader-fill" />
          <span className="fader-unity" />
          <input
            type="range"
            min={0}
            max={GAIN_MAX * 100}
            step={1}
            value={percent}
            aria-label={`Volume of ${tab.title}`}
            aria-valuetext={`${percent}%`}
            onChange={(e) => onChange(tab.tabId, { gain: e.currentTarget.valueAsNumber / 100 })}
          />
        </div>
        <output className="percent">{tab.muted ? 'Muted' : `${percent}%`}</output>
      </div>

      <div className="row-controls">
        <div className="segments" role="group" aria-label={`EQ for ${tab.title}`}>
          {EQ_LABELS.map(([preset, label]) => (
            <button
              key={preset}
              type="button"
              aria-pressed={tab.eqPreset === preset}
              onClick={() => onChange(tab.tabId, { eqPreset: preset })}
            >
              {label}
            </button>
          ))}
        </div>
        <button
          type="button"
          className="night"
          aria-pressed={tab.normalizer}
          title="Evens out loud and quiet parts"
          onClick={() => onChange(tab.tabId, { normalizer: !tab.normalizer })}
        >
          Night mode
        </button>
      </div>

      <OutputPicker tab={tab} devices={devices} onChange={onChange} />

      {error && (
        <div className="row-error" role="alert">
          <span>{error.text}</span>
          {error.code === 'NOT_INVOKED' && !tab.active && (
            <button type="button" onClick={() => void goToTab()}>
              Go to tab
            </button>
          )}
        </div>
      )}
    </li>
  );
});

// ---------------------------------------------------------------------------
// App
// ---------------------------------------------------------------------------

type Tabs = Record<number, TabAudioState>;

function App() {
  const [tabs, setTabs] = useState<Tabs | null>(null);
  const [autoDucking, setAutoDucking] = useState(true);
  const [ducking, setDucking] = useState(false);
  const devices = useDevices();
  const [errors, setErrors] = useState<Record<number, RowError>>({});

  /** Changes not sent yet, and the tabs with a message in flight. */
  const queued = useRef(new Map<number, Partial<DspSettings>>());
  const inFlight = useRef(new Set<number>());
  const refreshing = useRef<Promise<void> | null>(null);
  const captured = useRef(new Set<number>());
  const port = useRef<chrome.runtime.Port | null>(null);

  const refresh = useCallback((): Promise<void> => {
    refreshing.current ??= send('background', { type: 'GET_STATE' })
      .then((state) => {
        captured.current = new Set(Object.values(state.tabs).filter((t) => t.captured).map((t) => t.tabId));
        setAutoDucking(state.autoDucking);
        setTabs((previous) => {
          const next: Tabs = { ...state.tabs };
          // Keep what the user is dragging right now instead of jumping back to an older value.
          for (const id of [...queued.current.keys(), ...inFlight.current]) {
            const shown = previous?.[id];
            const fresh = next[id];
            if (shown && fresh) {
              const { gain, muted, normalizer, eqPreset, outputs } = shown;
              next[id] = { ...fresh, gain, muted, normalizer, eqPreset, outputs };
            }
          }
          return next;
        });
      })
      .catch((error: unknown) => console.error('Could not read mixer state', error))
      .finally(() => {
        refreshing.current = null;
      });
    return refreshing.current;
  }, []);

  /** Fails harmlessly while the engine is not running; called again after the first capture. */
  const connectMeters = useCallback((): void => {
    if (port.current) return;
    const p = chrome.runtime.connect({ name: METERING_PORT });
    port.current = p;
    p.onDisconnect.addListener(() => {
      void chrome.runtime.lastError; // "Receiving end does not exist" is expected
      port.current = null;
      levels.clear();
      setDucking(false);
    });
    p.onMessage.addListener((data: MessageOf<'METERING_DATA'>) => {
      levels.clear();
      const ids = Object.entries(data.levels).map(([id, level]) => {
        levels.set(Number(id), level);
        return Number(id);
      });
      setDucking(data.ducking);
      // The engine is the truth about what is captured. Catch up if a capture ended on its own.
      if (ids.length !== captured.current.size || ids.some((id) => !captured.current.has(id))) void refresh();
    });
  }, [refresh]);

  useEffect(() => {
    void refresh().then(() => {
      if (captured.current.size > 0) connectMeters();
    });
    const onUpdated = (_id: number, change: { audible?: boolean; title?: string; favIconUrl?: string }): void => {
      if (change.audible !== undefined || change.title !== undefined || change.favIconUrl !== undefined) void refresh();
    };
    const onRemoved = (): void => void refresh();
    chrome.tabs.onUpdated.addListener(onUpdated);
    chrome.tabs.onRemoved.addListener(onRemoved);
    return () => {
      chrome.tabs.onUpdated.removeListener(onUpdated);
      chrome.tabs.onRemoved.removeListener(onRemoved);
      port.current?.disconnect();
      port.current = null;
    };
  }, [refresh, connectMeters]);

  /** One message at a time per tab; drags in between are merged into the next one. */
  const flush = useCallback(
    async (tabId: number): Promise<void> => {
      if (inFlight.current.has(tabId)) return;
      inFlight.current.add(tabId);
      let failure: RowError | null = null;
      let payload: Partial<DspSettings> | undefined;
      while (!failure && (payload = queued.current.get(tabId))) {
        queued.current.delete(tabId);
        try {
          await send('background', { type: 'UPDATE_DSP', tabId, payload });
        } catch (error) {
          failure = {
            code: error instanceof MixerError ? error.code : 'INTERNAL',
            text: error instanceof Error ? error.message : String(error),
          };
        }
      }
      queued.current.delete(tabId);
      inFlight.current.delete(tabId);

      setErrors((all) => {
        const next = { ...all };
        delete next[tabId];
        if (failure) next[tabId] = failure;
        return next;
      });
      if (failure || !captured.current.has(tabId)) await refresh();
      if (!failure) connectMeters();
    },
    [refresh, connectMeters],
  );

  const change = useCallback(
    (tabId: number, patch: Partial<DspSettings>): void => {
      // Moving the fader is a request to hear it.
      const full = patch.gain !== undefined ? { ...patch, muted: false } : patch;
      setTabs((all) => {
        const tab = all?.[tabId];
        return tab ? { ...all, [tabId]: { ...tab, ...full } } : all;
      });
      queued.current.set(tabId, { ...queued.current.get(tabId), ...full });
      void flush(tabId);
    },
    [flush],
  );

  const releaseTab = useCallback(
    (tabId: number): void => {
      send('background', { type: 'CLEANUP_TAB', tabId })
        .catch((error: unknown) => console.error('Could not stop mixing the tab', error))
        .finally(() => void refresh());
    },
    [refresh],
  );

  const toggleDucking = (): void => {
    const enabled = !autoDucking;
    setAutoDucking(enabled);
    send('background', { type: 'SET_AUTO_DUCKING', enabled }).catch(() => void refresh());
  };

  const rows = useMemo(
    () =>
      Object.values(tabs ?? {}).sort(
        (a, b) => Number(b.active) - Number(a.active) || Number(b.captured) - Number(a.captured) || a.tabId - b.tabId,
      ),
    [tabs],
  );
  const active = rows.filter((t) => t.captured).length;

  return (
    <main>
      <header>
        <h1>Tab Audio Mixer</h1>
        <span className="count" title="Tabs being mixed">
          {active} active
        </span>
        <button
          type="button"
          role="switch"
          className="duck"
          aria-checked={autoDucking}
          onClick={toggleDucking}
          title="Lower other tabs while someone speaks in a call"
        >
          <span>{ducking ? 'Ducking now' : 'Auto-duck'}</span>
          <span className="switch" />
        </button>
      </header>

      {rows.length > 0 ? (
        <ul>
          {rows.map((tab) => (
            <Row key={tab.tabId} tab={tab} devices={devices} error={errors[tab.tabId]} onChange={change} onRelease={releaseTab} />
          ))}
        </ul>
      ) : (
        tabs && <p className="empty">No tab is playing sound. Start something, then open the mixer from that tab.</p>
      )}
    </main>
  );
}

const root = document.getElementById('root');
if (root) {
  createRoot(root).render(
    <StrictMode>
      <App />
    </StrictMode>,
  );
}
