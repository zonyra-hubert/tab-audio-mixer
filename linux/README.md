# Tab Audio Mixer for Ubuntu

A desktop app that gives every app playing sound its own volume, EQ and output devices. It does for apps what the Chrome extension does for tabs.

## Features

- **Volume** from 0% to 300% per app, with quick mute
- **EQ** presets: Flat, Voice, Bass
- **Night mode**, a compressor that evens out loud and quiet parts
- **Auto-duck**, which lowers other mixed apps to 25% while someone speaks in a call
- **Output devices**: play each app on one, several or all connected speakers and headphones, kept in step by PipeWire
- **Live meter** showing output level and gain reduction

Audio is processed live on your computer. Nothing is recorded or uploaded.

## Install

Made for Ubuntu 26.04, which has PipeWire 1.6. Older releases are not supported.

```bash
sudo apt install build-essential pkg-config libpipewire-0.3-dev
cd linux
make deb
sudo apt install ./build/tab-audio-mixer_0.1.1_amd64.deb
```

Then open **Tab Audio Mixer** from the app grid. To run it without installing, use `make run`.

## Use

1. Play something. The app appears in the list.
2. Move its slider or press any control. The app is now being mixed.
3. Click **×** to give the app its normal sound back.

Closing the window keeps mixing in the background. Choose **Quit** in the menu to stop and give every app its own sound back.

**Ducking** needs both the call app and the app to be lowered to be mixed. An app counts as a call if it is Zoom, Teams, Skype or Webex, or while it uses the microphone. Press **Call** on its row to change that.

## Known limits

- Browser tabs share one row, because the browser is one app. Use the extension for separate tabs.
- A call in a browser counts for the whole browser, so music in another tab of the same browser is not lowered.
- Settings are forgotten when you quit, except auto-duck.
- High volume settings can distort audio that is already loud. There is no limiter after the volume stage.
- Bluetooth may still sound later than wired, because of the delay in the headset itself.
- Ducking reacts to loudness, not to voices.

## How it works

| Part | Role |
|---|---|
| `engine/dsp.c` | The audio processing, with the same curves as the extension. No dependencies. |
| `engine/engine.c` | Finds apps and devices, and connects them through PipeWire. |
| `tab_audio_mixer` | The window, in Python with GTK 4 and libadwaita. Runs the engine and talks to it over a pipe. |

```
app > virtual sink > high-pass > EQ > compressor > volume > ducking > meter > chosen device(s)
```

If the engine stops for any reason, its virtual sinks disappear and PipeWire sends the apps back to the default device.

## Development

```bash
make        # build the engine
make test   # about 30 seconds
```

The tests run against a private PipeWire server with fake sound cards, so they do not touch your real audio. The window test needs a desktop session and shows the window for a few seconds.
