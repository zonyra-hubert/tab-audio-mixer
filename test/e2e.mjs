// End-to-end checks against the built extension in a real (headless) Chrome.
// Tabs are captured through a real toolbar click, so the activeTab rules apply as they do for users.
import { mkdtempSync, rmSync, mkdirSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import puppeteer from 'puppeteer-core';

const DIST = resolve(import.meta.dirname, '../dist');
const SHOTS = process.env.SHOTS;
const only = process.env.ONLY?.split(',');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let failed = 0;
function check(name, ok, detail = '') {
  if (!ok) failed++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail === '' ? '' : `  (${detail})`}`);
}
const near = (a, b, tolerance) => Math.abs(a - b) <= tolerance;
async function until(fn, ms = 6000) {
  const end = Date.now() + ms;
  for (;;) {
    const value = await fn().catch(() => undefined);
    if (value || Date.now() > end) return value;
    await sleep(60);
  }
}

// A page with one oscillator per frequency; tone(freq, dB) sets its peak level.
const PAGE = (title) => `<!doctype html><meta charset=utf-8><title>${title}</title><div id=v style="width:200px;height:100px;background:#333"></div>
<script>const ac=new AudioContext(),o=ac.createOscillator(),g=ac.createGain();g.gain.value=0;o.connect(g).connect(ac.destination);o.start();
window.tone=(f,db)=>{o.frequency.value=f;g.gain.value=db===null?0:10**(db/20)};</script>`;
const server = createServer((req, res) => {
  res.setHeader('content-type', 'text/html');
  res.end(PAGE(decodeURIComponent(req.url.slice(1)) || 'Page'));
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${server.address().port}/`;

const profile = mkdtempSync(join(tmpdir(), 'tab-audio-mixer-'));
const browser = await puppeteer.launch({
  executablePath: process.env.CHROME ?? '/usr/bin/google-chrome',
  headless: true,
  pipe: true,
  enableExtensions: true,
  userDataDir: profile,
  defaultViewport: null,
  // Muting Chrome also silences tab capture, so it plays into a dead audio server instead.
  ignoreDefaultArgs: ['--mute-audio'],
  env: { ...process.env, PULSE_SERVER: 'unix:/nonexistent', PIPEWIRE_REMOTE: 'none', ALSA_CONFIG_PATH: '/dev/null' },
  args: ['--autoplay-policy=no-user-gesture-required', '--no-first-run', '--window-size=1200,800'],
});

const problems = [];
try {
  const id = await browser.installExtension(DIST);
  const extension = (await browser.extensions()).get(id);
  const url = (path) => `chrome-extension://${id}/${path}`;
  const workerTarget = await browser.waitForTarget((t) => t.type() === 'service_worker' && t.url().startsWith(url('')));
  const worker = await workerTarget.worker();
  const inWorker = (fn, ...args) => worker.evaluate(fn, ...args);

  async function openPage(title, address = base + encodeURIComponent(title)) {
    const page = await browser.newPage();
    if (!address.startsWith(base)) {
      // Serves the priority hosts locally; nothing leaves the machine.
      await page.setRequestInterception(true);
      page.on('request', (r) => r.respond({ contentType: 'text/html', body: PAGE(title) }));
    }
    await page.goto(address);
    const tabId = await inWorker(async (a) => (await chrome.tabs.query({})).find((t) => t.url === a)?.id, page.url());
    return { page, tabId, tone: (f, db) => page.evaluate((f, db) => window.tone(f, db), f, db) };
  }

  async function popupFor({ page }) {
    await page.bringToFront();
    const opened = browser.waitForTarget((t) => t.url() === url('popup/popup.html'), { timeout: 8000 });
    await extension.triggerAction(page);
    const target = await opened;
    const popup = await target.asPage();
    popup.on('pageerror', (e) => problems.push(`popup: ${e.message}`));
    popup.on('console', (m) => m.type() === 'error' && problems.push(`popup console: ${m.text()}`));
    await popup.waitForSelector('main');
    await until(() => popup.$('.row, .empty'));
    return popup;
  }
  async function closePopup(popup) {
    await popup.evaluate(() => window.close()).catch(() => {});
    await until(async () => !browser.targets().some((t) => t.url() === url('popup/popup.html')));
  }

  const offscreenCount = () => inWorker(async () => (await chrome.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'] })).length);

  // A second extension page, used to send messages and read the metering port.
  const probe = await browser.newPage();
  await probe.goto(url('popup/popup.html?probe'));
  const send = (target, message) => probe.evaluate((t, m) => chrome.runtime.sendMessage({ target: t, message: m }), target, message);
  const dsp = (tab, payload) => send('background', { type: 'UPDATE_DSP', tabId: tab.tabId, payload });
  const engine = async () => (await send('offscreen', { type: 'GET_ENGINE_STATE' }))?.value?.tabs ?? {};
  /** Mean power of one tab over a period, plus the deepest gain reduction. */
  const measure = (tab, ms = 900) =>
    probe.evaluate(
      (tabId, ms) =>
        new Promise((done) => {
          const p = chrome.runtime.connect({ name: 'metering' });
          let power = 0, n = 0, reduction = 0, ducking = false;
          p.onMessage.addListener((m) => {
            const l = m.levels[tabId];
            if (!l) return;
            power += 10 ** (l.rms / 10); n++;
            reduction = Math.min(reduction, l.reduction);
            ducking ||= m.ducking;
          });
          setTimeout(() => { p.disconnect(); done({ db: n ? 10 * Math.log10(power / n) : null, n, reduction, ducking }); }, ms);
        }),
      tab.tabId,
      ms,
    );
  const settled = async (tab, ms) => { await sleep(700); return measure(tab, ms); };

  const section = async (name, fn) => {
    if (only && !only.includes(name)) return;
    console.log(`\n# ${name}`);
    await fn();
  };

  const music = await openPage('Music – a long title that has to be truncated in the row');
  await music.tone(1000, -20);

  await section('capture', async () => {
    const refused = await dsp(music, { gain: 1 });
    check('uninvoked tab is refused with NOT_INVOKED', refused?.ok === false && refused.code === 'NOT_INVOKED', JSON.stringify(refused));
    check('refusal does not start the engine', (await offscreenCount()) === 0);
  });

  let popup = await popupFor(music);
  check('popup is 360px wide', (await popup.evaluate(() => document.body.clientWidth)) === 360);
  check('popup lists the audible tab', !!(await popup.$('.row')));
  await popup.evaluate(() => [...document.querySelectorAll('.segments button')].find((b) => b.textContent === 'Flat').click());
  check('first control touch captures the tab', !!(await until(async () => music.tabId in (await engine()))));
  check('row turns captured', !!(await until(() => popup.$('.row[data-captured="true"]'))));
  check('badge counts the stream', (await popup.$eval('.count', (e) => e.textContent)) === '1 active');
  check('popup still open and unresized', (await popup.evaluate(() => document.documentElement.scrollWidth)) <= 360);

  await section('meter', async () => {
    const lit = () => popup.$eval('.meter', (c) => {
      const d = c.getContext('2d').getImageData(0, 2, c.width, 1).data;
      let n = 0;
      for (let i = 0; i < d.length; i += 4) if (d[i + 1] > 150) n++;
      return n / c.width;
    });
    const on = await until(async () => { const v = await lit(); return v > 0.2 && v; });
    check('canvas meter lights up', on > 0.2, on);
  });
  if (SHOTS) { mkdirSync(SHOTS, { recursive: true }); await popup.screenshot({ path: join(SHOTS, 'one.png') }); }
  await closePopup(popup);

  let reference;
  await section('gain', async () => {
    await music.tone(1000, -20);
    const r = await settled(music);
    reference = r.db;
    check('chain at defaults is unity: -20 dB peak sine reads about -23 dB RMS', near(r.db, -23, 1), r.db?.toFixed(2));
    check('meter streams near 30 Hz', r.n >= 20, `${r.n} in 900 ms`);
    for (const [gain, expected] of [[3, 9.54], [0.5, -6.02], [1, 0]]) {
      await dsp(music, { gain });
      const d = (await settled(music)).db - reference;
      check(`gain ${gain} changes level by ${expected} dB`, near(d, expected, 0.7), d.toFixed(2));
    }
    await dsp(music, { gain: 99 });
    check('gain is clamped to 3', (await engine())[music.tabId].gain === 3);
    await dsp(music, { gain: 1, muted: true });
    check('mute silences', (await settled(music)).db < -90);
    await dsp(music, { muted: false });
    check('unmute restores', near((await settled(music)).db, reference, 0.7));
  });

  await section('eq', async () => {
    const at = async (f, preset) => { await music.tone(f, -20); await dsp(music, { eqPreset: preset }); return (await settled(music, 1500)).db; };
    for (const [preset, f, expected, tol] of [['voice', 3000, 4.5, 0.8], ['voice', 40, -16, 2.5], ['bass', 40, 4.6, 2], ['bass', 3000, 0, 0.8]]) {
      const flat = await at(f, 'flat');
      const d = (await at(f, preset)) - flat;
      check(`${preset} at ${f} Hz is about ${expected} dB`, near(d, expected, tol), d.toFixed(2));
    }
    await dsp(music, { eqPreset: 'flat' });
    await music.tone(1000, -20);
    check('flat is transparent again', near((await settled(music)).db, -23, 1));
  });

  await section('normalizer', async () => {
    const at = async (db, normalizer) => { await music.tone(1000, db); await dsp(music, { normalizer }); await sleep(600); return settled(music); };
    const [offQuiet, offLoud] = [await at(-40, false), await at(-3, false)];
    const [onQuiet, onLoud] = [await at(-40, true), await at(-3, true)];
    const before = offLoud.db - offQuiet.db, after = onLoud.db - onQuiet.db;
    check('off: no gain reduction', offLoud.reduction > -0.5, offLoud.reduction.toFixed(2));
    check('on: loud signal is reduced', onLoud.reduction < -8, onLoud.reduction.toFixed(2));
    check('on: 37 dB of input range shrinks by more than 10 dB', before - after > 10, `${before.toFixed(1)} -> ${after.toFixed(1)}`);
    console.log(`info  makeup gain on quiet audio: ${(onQuiet.db - offQuiet.db).toFixed(1)} dB; loud: ${(onLoud.db - offLoud.db).toFixed(1)} dB`);
    await music.tone(1000, -20);
    await dsp(music, { normalizer: false });
    await sleep(500);
    check('bypass is transparent again', near((await settled(music)).db, -23, 1));
  });

  await section('concurrency', async () => {
    await send('background', { type: 'CLEANUP_TAB', tabId: music.tabId });
    const all = await Promise.all(Array.from({ length: 6 }, (_, i) => dsp(music, { gain: 0.5 + i / 10 })));
    check('six simultaneous updates all succeed', all.every((r) => r?.ok), JSON.stringify(all.find((r) => !r?.ok) ?? ''));
    check('one offscreen document, last value wins', (await offscreenCount()) === 1 && near((await engine())[music.tabId].gain, 1, 1e-6));
  });

  await section('ducking', async () => {
    const call = await openPage('Weekly call', 'https://meet.google.com/abc');
    popup = await popupFor(call);
    check('silent call tab is listed, tagged as a call', !!(await popup.$('.row .tag')));
    await closePopup(popup);
    check('call tab captured', (await dsp(call, { gain: 1 }))?.ok);
    check('engine marks it as priority', (await engine())[call.tabId]?.priority === true);
    await music.tone(1000, -20);
    const open = (await settled(music)).db;
    // Time the transitions from inside one metering session.
    const timed = async (act, wanted, limit) =>
      probe.evaluate(
        (wanted, limit) => new Promise((done) => {
          const p = chrome.runtime.connect({ name: 'metering' });
          const t0 = performance.now();
          const end = (v) => { p.disconnect(); done(v); };
          p.onMessage.addListener((m) => m.ducking === wanted && end(performance.now() - t0));
          setTimeout(() => end(null), limit);
        }), wanted, limit, await act());
    const down = await timed(() => call.tone(300, -15), true, 5000);
    check('speech ducks after the 200 ms hold', down !== null && down > 120 && down < 1200, `${Math.round(down)} ms`);
    const ducked = (await settled(music)).db;
    check('other tab drops to 0.25 (-12 dB)', near(ducked - open, -12.04, 1), (ducked - open).toFixed(2));
    const callLevel = (await measure(call)).db;
    check('call itself is not ducked', near(callLevel, -18, 1.5), callLevel?.toFixed(2));
    const up = await timed(() => call.tone(300, null), false, 6000);
    check('releases about 1200 ms after silence', up !== null && up > 900 && up < 2200, `${Math.round(up)} ms`);
    await sleep(800);
    check('other tab returns to full level', near((await settled(music)).db, open, 0.8));

    await call.tone(300, -15); await sleep(90); await call.tone(300, null);
    check('a 90 ms blip does not duck', (await measure(music, 900)).ducking === false);

    await call.tone(300, -15);
    await until(async () => (await measure(music, 200)).ducking);
    await send('background', { type: 'SET_AUTO_DUCKING', enabled: false });
    await sleep(900);
    check('turning Auto-duck off restores the level', near((await measure(music)).db, open, 0.8));
    await send('background', { type: 'SET_AUTO_DUCKING', enabled: true });
    check('turning it on ducks again', !!(await until(async () => (await measure(music, 200)).ducking)));
    if (SHOTS) {
      await dsp(music, { gain: 1.4, eqPreset: 'bass', normalizer: true });
      await music.tone(120, -2);
      popup = await popupFor(call);
      await sleep(900);
      await popup.screenshot({ path: join(SHOTS, 'two.png') });
      await closePopup(popup);
      await dsp(music, { gain: 1, eqPreset: 'flat', normalizer: false });
      await music.tone(1000, -20);
    }
    await call.page.goto(base + 'left-the-call');
    check('leaving the call site drops priority', !!(await until(async () => (await engine())[call.tabId]?.priority === false)));
    await sleep(900);
    check('and releases the ducking', (await measure(music, 400)).ducking === false);
    await call.page.close();
    check('closing a tab removes it from the engine', !!(await until(async () => !(call.tabId in (await engine())))));
  });

  await section('denied', async () => {
    const other = await openPage('Other tab');
    await other.tone(500, -20);
    await until(() => inWorker(async (t) => (await chrome.tabs.get(t)).audible, other.tabId));
    popup = await popupFor(music);
    await until(() => popup.evaluate(() => [...document.querySelectorAll('.title')].some((t) => t.textContent === 'Other tab')));
    await popup.evaluate(() => [...document.querySelectorAll('.row')].find((r) => r.textContent.includes('Other tab')).querySelector('.mute').click());
    const text = await until(() => popup.$eval('.row-error', (e) => e.textContent));
    check('uninvoked row explains itself and offers Go to tab', /Go to tab/.test(text ?? ''), text);
    check('its control snaps back', (await popup.evaluate(() => [...document.querySelectorAll('.row')].find((r) => r.textContent.includes('Other tab')).querySelector('.mute').getAttribute('aria-pressed'))) === 'false');
    if (SHOTS) await popup.screenshot({ path: join(SHOTS, 'denied.png') });
    await closePopup(popup);
    await other.page.close();
  });

  await section('fullscreen', async () => {
    await music.page.bringToFront();
    const state = () => inWorker(async (t) => (await chrome.windows.get((await chrome.tabs.get(t)).windowId)).state, music.tabId);
    const enter = async () => {
      const r = await music.page.evaluate(() => document.getElementById('v').requestFullscreen().then(() => 'ok', (e) => String(e)));
      return r;
    };
    const cdp = await music.page.createCDPSession();
    const go = () => cdp.send('Runtime.evaluate', { expression: "document.getElementById('v').requestFullscreen()", userGesture: true, awaitPromise: true });
    const exit = () => cdp.send('Runtime.evaluate', { expression: 'document.exitFullscreen()', awaitPromise: true });
    void enter;
    const before = await state();
    await go();
    check('window goes fullscreen with the video', !!(await until(async () => (await state()) === 'fullscreen')), `${before} -> ${await state()}`);
    await sleep(500);
    check('video is still fullscreen afterwards', await music.page.evaluate(() => !!document.fullscreenElement));
    await exit();
    check('window returns to its previous state', !!(await until(async () => (await state()) === before)), await state());
    await music.page.reload();
    await sleep(700);
    await go();
    check('still works after a reload', !!(await until(async () => (await state()) === 'fullscreen')));
    await exit();
    await until(async () => (await state()) === before);
    await music.tone(1000, -20);
    check('capture survives a reload', near((await settled(music)).db, -23, 1));
  });

  await section('worker-restart', async () => {
    await workerTarget.worker().then((w) => w.close());
    await sleep(500);
    check('engine keeps running without the service worker', music.tabId in (await engine()));
    const r = await dsp(music, { gain: 0.5 });
    check('service worker wakes and controls the tab', r?.ok && near((await engine())[music.tabId].gain, 0.5, 1e-6), JSON.stringify(r));
  });

  await section('cleanup', async () => {
    await send('background', { type: 'CLEANUP_TAB', tabId: music.tabId });
    check('stopping a tab releases it', !(music.tabId in (await engine())));
    const alive = async () => browser.targets().some((t) => t.url() === url('offscreen/offscreen.html'));
    check('engine is still warm right after', await alive());
    const t0 = Date.now();
    await until(async () => !(await alive()), 75_000);
    check('idle engine closes after about 60 s', !(await alive()) && Date.now() - t0 > 50_000, `${Math.round((Date.now() - t0) / 1000)} s`);
    const again = await dsp(music, { gain: 1 });
    check('and starts again on the next change', again?.ok, JSON.stringify(again));
  });

  check('no errors in the popup', problems.length === 0, problems.join(' | '));
} catch (error) {
  failed++;
  console.error(error);
} finally {
  await browser.close();
  server.close();
  rmSync(profile, { recursive: true, force: true });
}
console.log(failed ? `\n${failed} FAILED` : '\nAll passed');
process.exit(failed ? 1 : 0);
