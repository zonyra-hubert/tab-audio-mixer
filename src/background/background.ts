import {
  DEFAULT_SETTINGS,
  MixerError,
  listen,
  send,
  type EngineTab,
  type MessageOf,
  type TabAudioState,
} from '../shared/types';

const OFFSCREEN_PATH = 'offscreen/offscreen.html';
const AUTO_DUCKING_KEY = 'autoDucking';
const FULLSCREEN_KEY = 'fullscreenWindows';

// ---------------------------------------------------------------------------
// Offscreen document
// ---------------------------------------------------------------------------

let queue: Promise<unknown> = Promise.resolve();

/**
 * Captures and the idle shutdown run one at a time. Without this, two captures can both try to
 * create the document, or a shutdown can land between creating it and using it.
 */
function exclusive<T>(task: () => Promise<T>): Promise<T> {
  const run = queue.then(task, task);
  queue = run.catch(() => undefined);
  return run;
}

async function engineExists(): Promise<boolean> {
  const contexts = await chrome.runtime.getContexts({
    contextTypes: [chrome.runtime.ContextType.OFFSCREEN_DOCUMENT],
    documentUrls: [chrome.runtime.getURL(OFFSCREEN_PATH)],
  });
  return contexts.length > 0;
}

/** Call inside exclusive(). createDocument resolves once the page has loaded and is listening. */
async function ensureEngine(): Promise<void> {
  if (await engineExists()) return;
  await chrome.offscreen.createDocument({
    url: OFFSCREEN_PATH,
    reasons: [chrome.offscreen.Reason.USER_MEDIA],
    justification: 'Processes the audio of tabs you choose to mix.',
  });
}

async function engineTabs(): Promise<Record<number, EngineTab>> {
  if (!(await engineExists())) return {};
  try {
    return (await send('offscreen', { type: 'GET_ENGINE_STATE' })).tabs;
  } catch {
    return {}; // closed between the two calls
  }
}

// ---------------------------------------------------------------------------
// Capture
// ---------------------------------------------------------------------------

function isPriorityUrl(url: string | undefined): boolean {
  if (!url) return false;
  let host: string;
  try {
    host = new URL(url).hostname;
  } catch {
    return false;
  }
  return host === 'meet.google.com' || host === 'teams.microsoft.com' || host === 'zoom.us' || host.endsWith('.zoom.us');
}

async function autoDuckingEnabled(): Promise<boolean> {
  const stored = await chrome.storage.local.get({ [AUTO_DUCKING_KEY]: true });
  return stored[AUTO_DUCKING_KEY] !== false;
}

async function streamIdFor(tabId: number): Promise<string> {
  try {
    return await chrome.tabCapture.getMediaStreamId({ targetTabId: tabId });
  } catch (error) {
    const text = error instanceof Error ? error.message : String(error);
    if (/has not been invoked|activeTab/i.test(text)) {
      throw new MixerError('NOT_INVOKED', 'Chrome needs you to open the mixer from this tab once.');
    }
    if (/active stream/i.test(text)) {
      throw new MixerError('CAPTURE_FAILED', 'Another extension or app is already capturing this tab.');
    }
    if (/cannot be captured|Chrome pages/i.test(text)) {
      throw new MixerError('CAPTURE_FAILED', 'Chrome does not allow this page to be captured.');
    }
    throw new MixerError('CAPTURE_FAILED', text);
  }
}

async function ensureCaptured(tabId: number): Promise<void> {
  if (tabId in (await engineTabs())) return;
  const [tab, autoDucking] = await Promise.all([chrome.tabs.get(tabId), autoDuckingEnabled()]);
  // The id is requested first so a refused capture does not start the engine. It expires within
  // seconds, so nothing slow may come between here and INIT_TAB_CAPTURE.
  const streamId = await streamIdFor(tabId);
  await ensureEngine();
  await send('offscreen', {
    type: 'INIT_TAB_CAPTURE',
    tabId,
    streamId,
    priority: isPriorityUrl(tab.url),
    autoDucking,
  });
  await watchFullscreen(tabId);
}

async function release(tabId: number): Promise<void> {
  if (await engineExists()) await send('offscreen', { type: 'CLEANUP_TAB', tabId });
  await restoreWindow(tabId);
}

// ---------------------------------------------------------------------------
// Fullscreen fix: Chrome keeps the video inside the tab while the tab is captured, so put the
// whole window in fullscreen to match, and put it back afterwards.
// ---------------------------------------------------------------------------

/** Serialized and run in the page, so it must not use anything from this module. */
function fullscreenWatcher(): void {
  const flagged = globalThis as typeof globalThis & { __tabAudioMixerFullscreen?: boolean };
  if (flagged.__tabAudioMixerFullscreen) return;
  flagged.__tabAudioMixerFullscreen = true;
  const report = (): void => {
    try {
      const message = { type: 'FULLSCREEN_CHANGED', active: document.fullscreenElement !== null };
      chrome.runtime.sendMessage({ target: 'background', message }).catch(() => undefined);
    } catch {
      document.removeEventListener('fullscreenchange', report); // the extension was reloaded
    }
  };
  document.addEventListener('fullscreenchange', report);
}

async function watchFullscreen(tabId: number): Promise<void> {
  try {
    await chrome.scripting.executeScript({ target: { tabId }, func: fullscreenWatcher });
  } catch {
    // The tab moved to another site, which ends our access until the mixer is opened there.
  }
}

type SavedWindow = { windowId: number; state: `${chrome.windows.WindowState}` };

async function savedWindows(): Promise<Record<string, SavedWindow>> {
  const stored = await chrome.storage.session.get(FULLSCREEN_KEY);
  return (stored[FULLSCREEN_KEY] as Record<string, SavedWindow> | undefined) ?? {};
}

async function expandWindow(tab: chrome.tabs.Tab): Promise<void> {
  if (tab.id === undefined || !(tab.id in (await engineTabs()))) return;
  const win = await chrome.windows.get(tab.windowId);
  if (!win.state || win.state === 'fullscreen') return;
  const saved = await savedWindows();
  saved[tab.id] = { windowId: tab.windowId, state: win.state };
  await chrome.storage.session.set({ [FULLSCREEN_KEY]: saved });
  await chrome.windows.update(tab.windowId, { state: 'fullscreen' });
}

async function restoreWindow(tabId: number): Promise<void> {
  const saved = await savedWindows();
  const entry = saved[tabId];
  if (!entry) return;
  delete saved[tabId];
  await chrome.storage.session.set({ [FULLSCREEN_KEY]: saved });
  try {
    const win = await chrome.windows.get(entry.windowId);
    if (win.state === 'fullscreen') await chrome.windows.update(entry.windowId, { state: entry.state });
  } catch {
    // The window is gone.
  }
}

// ---------------------------------------------------------------------------
// State for the popup
// ---------------------------------------------------------------------------

async function snapshot(): Promise<MessageOf<'STATE_SNAPSHOT'>> {
  const [allTabs, [current], engine, autoDucking] = await Promise.all([
    chrome.tabs.query({}),
    chrome.tabs.query({ active: true, lastFocusedWindow: true }),
    engineTabs(),
    autoDuckingEnabled(),
  ]);
  const tabs: Record<number, TabAudioState> = {};
  for (const tab of allTabs) {
    if (tab.id === undefined) continue;
    const settings = engine[tab.id];
    const active = tab.id === current?.id;
    const isWebPage = /^https?:/.test(tab.url ?? '');
    // The current page is listed even when silent: a call has to be captured before anyone speaks.
    if (!settings && !tab.audible && !(active && isWebPage)) continue;
    tabs[tab.id] = {
      ...(settings ?? DEFAULT_SETTINGS),
      tabId: tab.id,
      windowId: tab.windowId,
      title: tab.title || tab.url || 'Untitled tab',
      favIconUrl: tab.favIconUrl,
      audible: tab.audible ?? false,
      captured: settings !== undefined,
      priority: isPriorityUrl(tab.url),
      active,
    };
  }
  // Opening the popup grants access to the current page again, so a lost hook can be put back.
  if (current?.id !== undefined && current.id in engine) void watchFullscreen(current.id);
  return { type: 'STATE_SNAPSHOT', tabs, autoDucking };
}

// ---------------------------------------------------------------------------
// Events
// ---------------------------------------------------------------------------

const EXTENSION_ORIGIN = chrome.runtime.getURL('');

listen('background', async (message, sender) => {
  if (message.type === 'FULLSCREEN_CHANGED') {
    if (!sender.tab) return null;
    if (message.active) await expandWindow(sender.tab);
    else if (sender.tab.id !== undefined) await restoreWindow(sender.tab.id);
    return null;
  }
  // Everything else comes from our own pages, never from a script inside a website.
  if (!sender.url?.startsWith(EXTENSION_ORIGIN)) throw new MixerError('INTERNAL', 'Sender not allowed');

  switch (message.type) {
    case 'GET_STATE':
      return snapshot();
    case 'UPDATE_DSP':
      await exclusive(async () => {
        await ensureCaptured(message.tabId);
        await send('offscreen', message);
      });
      return null;
    case 'CLEANUP_TAB':
      await release(message.tabId);
      return null;
    case 'SET_AUTO_DUCKING':
      await chrome.storage.local.set({ [AUTO_DUCKING_KEY]: message.enabled });
      if (await engineExists()) await send('offscreen', message);
      return null;
    case 'TAB_RELEASED':
      await restoreWindow(message.tabId);
      return null;
    case 'ENGINE_IDLE':
      await exclusive(async () => {
        if (Object.keys(await engineTabs()).length === 0 && (await engineExists())) {
          await chrome.offscreen.closeDocument();
        }
      });
      return null;
    default:
      throw new MixerError('INTERNAL', `The background does not handle ${message.type}`);
  }
});

chrome.tabs.onRemoved.addListener((tabId) => {
  release(tabId).catch(() => undefined);
});

chrome.tabs.onUpdated.addListener((tabId, change, tab) => {
  if (change.url === undefined && change.status !== 'complete') return;
  void (async () => {
    if (!(tabId in (await engineTabs()))) return;
    if (change.url !== undefined) {
      await send('offscreen', { type: 'SET_PRIORITY', tabId, priority: isPriorityUrl(tab.url) });
    }
    // Navigation replaced the document and took the fullscreen listener with it.
    if (change.status === 'complete') await watchFullscreen(tabId);
  })().catch(() => undefined);
});
