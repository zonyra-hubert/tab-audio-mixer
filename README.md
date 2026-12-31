# Tab Audio Mixer

A Chrome extension (Manifest V3) that gives every tab its own volume, EQ and loudness control, and turns other tabs down while someone speaks in a call.

There is also a [desktop app for Ubuntu](linux/README.md) that does the same for every app, not only browser tabs.

## Features

- **Volume** from 0% to 300% per tab, with quick mute
- **EQ** presets: Flat, Voice, Bass
- **Night mode**, a compressor that evens out loud and quiet parts
- **Auto-duck**, which lowers other mixed tabs to 25% while someone speaks in Google Meet, Zoom or Microsoft Teams
- **Output devices**: send each tab to one, several or all connected speakers and headphones
- **Live meter** showing output level and gain reduction
- **Fullscreen fix** for videos in captured tabs

Audio is processed live on your computer. Nothing is recorded or uploaded.

## Install

You need [Node.js](https://nodejs.org) 22.12 or newer and Chrome 116 or newer.

```bash
npm install
npm run build
```

1. Open `chrome://extensions` and turn on **Developer mode**.
2. Click **Load unpacked** and select the `dist` folder.
3. Pin **Tab Audio Mixer** to the toolbar.

## Use

1. Go to a tab that is playing sound and click the extension icon **on that tab**. Chrome only lets an extension capture a tab it was opened on.
2. Move the slider or press any control. The tab is now being mixed and can be adjusted from any tab.
3. Click **×** on a row to give the tab its normal sound back.

For ducking, do this on both the call tab and the tab to be lowered.

To choose where a tab plays, open **Output** on its row. The first time, Chrome asks for microphone access, because it hides speakers and headphones until then. The microphone is switched off immediately and never recorded.

## Known limits

- Night mode raises quiet audio by about 10 dB, because the browser's compressor adds its own makeup gain.
- High volume settings can distort audio that is already loud. There is no limiter after the volume stage.
- Playing one tab on several devices does not keep them in sync. Bluetooth is usually noticeably later than wired.
- Chrome needs a microphone to be connected the first time, to ask for device access.
- Ducking reacts to loudness, not to voices.
- If a mixed tab moves to another site, the fullscreen fix stops until the mixer is opened there again.
- Firefox is not supported, because it does not implement `tabCapture`.
- Tested in Chrome 153 against local test pages, not yet on live calls.

## How it works

| Part | Role |
|---|---|
| `src/popup` | The interface. Handles no audio. |
| `src/background` | Service worker: gets access to tabs, starts and stops the engine. |
| `src/offscreen` | Hidden page that runs the audio. |
| `src/devices` | Page that asks for access to the list of audio devices. |
| `src/shared` | Message types and DSP constants. |

Each tab has its own chain:

```
tab > high-pass > EQ > compressor > volume > ducking > meter > chosen device(s)
```

## Development

```bash
npm run dev          # rebuild on change
npm run lint
npm run type-check
npm test             # end-to-end checks in headless Chrome, about 4 minutes
```

The output tests run against a private PipeWire server with fake sound cards, and are skipped where PipeWire is missing.

`npm test` uses `/usr/bin/google-chrome`. Set `CHROME` to use another path.
