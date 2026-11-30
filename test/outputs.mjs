// Output routing, checked by recording what each (fake) sound card actually plays.
import { mkdirSync } from 'node:fs';
import { createServer } from 'node:http';
import { join, resolve } from 'node:path';
import puppeteer from 'puppeteer-core';
import { startFakeAudio } from './fake-audio.mjs';

const SHOTS = process.env.SHOTS;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failed = 0;
const check = (name, ok, detail = '') => {
  if (!ok) failed++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail === '' ? '' : `  (${detail})`}`);
};
async function until(fn, ms = 6000) {
  const end = Date.now() + ms;
  for (;;) {
    const value = await fn().catch(() => undefined);
    if (value || Date.now() > end) return value;
    await sleep(60);
  }
}

const SINKS = [['spk', 'Speakers'], ['hp', 'Headphones'], ['bt', 'Bluetooth Speaker']];
const audio = await startFakeAudio(SINKS);
if ((await audio.nodes()).length < 4) {
  console.log('SKIP  output routing tests need pipewire, pipewire-pulse and wireplumber');
  await audio.stop();
  process.exit(0);
}

// Two tones, so each tab can be told apart in a recording.
const A = 1000, B = 3000;
const server = createServer((req, res) => {
  const f = Number(new URL(req.url, 'http://x').searchParams.get('f'));
  res.setHeader('content-type', 'text/html');
  res.end(`<title>${f === A ? 'Music' : 'Podcast'}</title><script>const ac=new AudioContext(),o=ac.createOscillator(),g=ac.createGain();o.frequency.value=${f || A};g.gain.value=.1;o.connect(g).connect(ac.destination);o.start()</script>`);
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${server.address().port}/`;

const DIST = resolve(import.meta.dirname, '../dist');
const launch = (args = []) => puppeteer.launch({
  executablePath: process.env.CHROME ?? '/usr/bin/google-chrome',
  headless: true, pipe: true, enableExtensions: true, defaultViewport: null,
  ignoreDefaultArgs: ['--mute-audio'],
  env: { ...process.env, ...audio.env },
  args: ['--autoplay-policy=no-user-gesture-required', '--no-first-run', '--window-size=1200,1000', '--screen-info={1600x1200}', ...args],
});

async function setup(browser) {
  const id = await browser.installExtension(DIST);
  const extension = (await browser.extensions()).get(id);
  const url = (path) => `chrome-extension://${id}/${path}`;
  const worker = await (await browser.waitForTarget((t) => t.type() === 'service_worker' && t.url().startsWith(url('')))).worker();
  const openPage = async (f) => {
    const page = await browser.newPage();
    await page.goto(`${base}?f=${f}`);
    const tabId = await worker.evaluate(async (a) => (await chrome.tabs.query({})).find((t) => t.url === a)?.id, page.url());
    return { page, tabId };
  };
  const openPopup = async ({ page }) => {
    await page.bringToFront();
    const opened = browser.waitForTarget((t) => t.url() === url('popup/popup.html'), { timeout: 8000 });
    await extension.triggerAction(page);
    const popup = await (await opened).asPage();
    await popup.waitForSelector('.row');
    return popup;
  };
  const closePopup = async (popup) => {
    await popup.evaluate(() => window.close()).catch(() => {});
    await until(async () => !browser.targets().some((t) => t.url() === url('popup/popup.html')));
  };
  return { id, url, worker, openPage, openPopup, closePopup };
}

try {
  console.log('\n# before permission');
  {
    const browser = await launch();
    const x = await setup(browser);
    const music = await x.openPage(A);
    const popup = await x.openPopup(music);
    await popup.click('.output-toggle');
    check('picker explains why devices are hidden and offers Allow', /Chrome hides/.test(await popup.$eval('.output', (e) => e.textContent)));
    if (SHOTS) { mkdirSync(SHOTS, { recursive: true }); await popup.screenshot({ path: join(SHOTS, 'out-locked.png') }); }
    await popup.evaluate(() => [...document.querySelectorAll('.output button')].find((b) => b.textContent === 'Allow').click());
    check('Allow opens the permission page', !!(await until(async () => browser.targets().some((t) => t.url() === x.url('devices/devices.html')))));
    await browser.close();
  }

  // Not --use-fake-ui-for-media-stream: that flag also answers, and breaks, tab capture.
  const browser = await launch();
  try {
    const x = await setup(browser);
    await browser.defaultBrowserContext().overridePermissions(x.url('').slice(0, -1), ['microphone']);
    const grant = await browser.newPage();
    await grant.goto(x.url('devices/devices.html'));
    await grant.evaluate(() => document.getElementById('allow').click());
    const listed = await until(async () => { const v = await grant.$$eval('#list li', (l) => l.map((i) => i.textContent)); return v.length === 3 && v; });
    console.log('\n# permission page');
    check('lists the three devices', listed?.length === 3, listed?.join(', '));
    check('leaves the microphone off', (await audio.nodes()).length === 4 && await grant.evaluate(async () => (await navigator.permissions.query({ name: 'microphone' })).state === 'granted'));
    const ids = await grant.evaluate(async () => Object.fromEntries((await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === 'audiooutput').map((d) => [d.label, d.deviceId])));
    const SPK = ids.Speakers, HP = ids.Headphones, BT = ids['Bluetooth Speaker'];
    const send = (target, message) => grant.evaluate((t, m) => chrome.runtime.sendMessage({ target: t, message: m }), target, message);
    const dsp = (tab, payload) => send('background', { type: 'UPDATE_DSP', tabId: tab.tabId, payload });

    const music = await x.openPage(A), podcast = await x.openPage(B);
    for (const tab of [music, podcast]) {
      const popup = await x.openPopup(tab);
      await x.closePopup(popup);
      const r = await dsp(tab, { gain: 1 });
      check('tab captured', r?.ok, r?.error ?? '');
    }

    /** Which sinks play each tone, e.g. "spk:AB hp: bt:A". Also checks levels against -23 dB. */
    const heard = async () => {
      const out = [];
      for (const [sink] of SINKS) {
        const h = await audio.hear(sink, [A, B]);
        const mark = (f, name) => (h[f] === null || h[f] < -70 ? '' : Math.abs(h[f] + 23) < 1 ? name : `${name}(${h[f]})`);
        out.push(`${sink}:${mark(A, 'A')}${mark(B, 'B')}`);
      }
      return out.join(' ');
    };
    // A busy machine drops audio on any path, so a spoiled recording is taken again.
    const expect = async (name, wanted) => {
      let got;
      for (let i = 0; i < 3 && got !== wanted; i++) { await sleep(700); got = await heard(); }
      check(name, got === wanted, got);
    };

    console.log('\n# routing (A = music, B = podcast)');
    await expect('both start on the system default', 'spk:AB hp: bt:');
    await dsp(music, { outputs: [HP] });
    await expect('separate: music on headphones, podcast stays', 'spk:B hp:A bt:');
    await dsp(podcast, { outputs: [BT] });
    await expect('separate: each tab on its own device', 'spk: hp:A bt:B');
    await dsp(music, { outputs: [HP, BT] });
    await expect('one tab on two devices', 'spk: hp:A bt:AB');
    await dsp(music, { outputs: 'all' });
    await expect('one tab on all devices', 'spk:A hp:A bt:AB');
    await dsp(podcast, { outputs: 'all' });
    await expect('everything everywhere', 'spk:AB hp:AB bt:AB');
    await dsp(podcast, { outputs: ['default'] });
    await dsp(music, { outputs: [SPK] });
    await expect('back to one device, at the original level (no doubling)', 'spk:AB hp: bt:');

    console.log('\n# DSP still applies on a chosen device');
    await dsp(music, { outputs: [HP], gain: 2 });
    await sleep(700);
    const loud = (await audio.hear('hp', [A]))[A];
    check('200% is +6 dB on the headphones', Math.abs(loud + 17) < 1, loud);
    await dsp(music, { muted: true });
    await sleep(700);
    check('mute silences it there', (await audio.hear('hp', [A]))[A] < -70);
    await dsp(music, { muted: false, gain: 1 });

    console.log('\n# failures');
    const bad = await dsp(music, { outputs: ['no-such-device'] });
    await expect('an unknown device falls back to the default', 'spk:AB hp: bt:');
    check('and is not an error', bad?.ok === true, JSON.stringify(bad));
    await dsp(music, { outputs: [HP] });
    const burst = await Promise.all([[BT], [HP], 'all', [SPK], [HP, BT], [HP]].map((outputs) => dsp(music, { outputs })));
    check('six rapid switches succeed', burst.every((r) => r?.ok));
    await expect('and the last one wins', 'spk:B hp:A bt:');

    console.log('\n# unplugging');
    await audio.unplug('hp');
    await sleep(4000);
    await expect('music falls back to the default', 'spk:AB hp: bt:');
    const state = (await send('offscreen', { type: 'GET_ENGINE_STATE' })).value.tabs[music.tabId];
    check('the choice is remembered', JSON.stringify(state.outputs) === JSON.stringify([HP]));
    let popup = await x.openPopup(music);
    check('popup says it is not connected', !!(await until(async () => /Not connected/.test(await popup.$eval('.row .output-value', (e) => e.textContent)))));
    await x.closePopup(popup);
    await audio.plug(['hp', 'Headphones']);
    await sleep(4000);
    await expect('music returns when it is plugged back in', 'spk:B hp:A bt:');
    await dsp(music, { outputs: 'all' });
    await audio.unplug('bt');
    await sleep(4000);
    await audio.plug(['bt', 'Bluetooth Speaker']);
    await sleep(4000);
    await expect('"All devices" picks up a newly connected device', 'spk:AB hp:A bt:A');
    await dsp(music, { outputs: ['default'] });

    console.log('\n# popup');
    popup = await x.openPopup(music);
    const row = (fn, ...args) => popup.evaluate((src, args) => new Function('row', 'args', `return (${src})(row, ...args)`)([...document.querySelectorAll('.row')].find((r) => r.querySelector('.title').textContent === 'Music'), args), fn.toString(), args);
    await row((r) => r.querySelector('.output-toggle').click());
    await until(() => row((r) => r.querySelector('.output-list') !== null));
    const pick = async (label) => { await row((r, l) => [...r.querySelectorAll('.output-list label')].find((e) => e.textContent.trim() === l).querySelector('input').click(), label); await sleep(400); };
    const shown = () => row((r) => r.querySelector('.output-value').textContent);
    const ticked = () => row((r) => [...r.querySelectorAll('.output-list label')].filter((e) => e.querySelector('input').checked).map((e) => e.textContent.trim()).join('+'));
    check('starts on System default', (await shown()) === 'System default' && (await ticked()) === 'System default', await ticked());
    await pick('Headphones');
    check('picking a device leaves the default', (await shown()) === 'Headphones' && (await ticked()) === 'Headphones', await ticked());
    await pick('Bluetooth Speaker');
    check('picking another adds it', (await shown()) === '2 devices', await shown());
    if (SHOTS) await popup.screenshot({ path: join(SHOTS, 'out-open.png') });
    await pick('All devices');
    check('All devices ticks everything', (await shown()) === 'All devices' && (await ticked()).split('+').length === 4, await ticked());
    await pick('Speakers');
    check('unticking one from All keeps the rest', (await shown()) === '2 devices', await ticked());
    await pick('Headphones');
    await pick('Bluetooth Speaker');
    check('unticking the last returns to System default', (await shown()) === 'System default', await ticked());
    await pick('Headphones');
    check('no sideways overflow', (await popup.evaluate(() => document.documentElement.scrollWidth)) <= 360);
    await x.closePopup(popup);
    await expect('the popup choice is what plays', 'spk:B hp:A bt:');

    console.log('\n# cleanup');
    await send('background', { type: 'CLEANUP_TAB', tabId: music.tabId });
    await expect('stopping the mix returns the tab to normal', 'spk:AB hp: bt:');
  } finally {
    await browser.close();
  }
} catch (error) {
  failed++;
  console.error(error);
} finally {
  server.close();
  await audio.stop();
}
console.log(failed ? `\n${failed} FAILED` : '\nAll passed');
process.exit(failed ? 1 : 0);
