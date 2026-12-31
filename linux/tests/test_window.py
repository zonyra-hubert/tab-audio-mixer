"""Clicks through the real window, with the real engine on a private PipeWire server.

Needs a desktop session, and shows the window for a few seconds. With a path as its argument it
also saves a screenshot there.
"""
import os
import sys
from pathlib import Path

from fake_audio import FakeAudio

sys.path.insert(0, str(Path(__file__).parent.parent))
failures = 0


def check(what, ok, detail=""):
    global failures
    failures += not ok
    print(f"{'ok  ' if ok else 'FAIL'} {what}{f': {detail}' if detail != '' and not ok else ''}", flush=True)


def main():
    if not (os.environ.get("WAYLAND_DISPLAY") or os.environ.get("DISPLAY")):
        print("Skipped: no display")
        return 0
    audio = FakeAudio([("speakers", "Fake Speakers"), ("headphones", "Fake Headphones")])
    try:
        for key in ("PIPEWIRE_RUNTIME_DIR", "XDG_CONFIG_HOME"):
            os.environ[key] = audio.env[key]
        audio.play("Music", 1000, media_name="A song")
        audio.play("Browser", 2000, media_name="Playback")
        audio.play("ZOOM VoiceEngine", 440, media_name="Meeting")
        run(audio)
    finally:
        audio.stop()
    print(f"{failures} failed" if failures else "All passed")
    return failures != 0


def run(audio):
    from tab_audio_mixer.__main__ import Application, Gio, GLib

    app = Application()
    app.set_flags(Gio.ApplicationFlags.NON_UNIQUE)

    def state(name):
        return next((a for a in app.mixer.apps if a["name"] == name), {})

    def row(name):
        return app.window.rows[name]

    def steps():
        """Yields what to wait for, then carries on."""
        yield "the apps", lambda: len(app.window.rows) == 3
        check("shows the title, but not a meaningless one", row("Music").subtitle.get_label() == "A song" and not row("Browser").subtitle.get_visible())
        check("knows Zoom is a call", row("ZOOM VoiceEngine").call.get_active() and not row("Music").call.get_active())
        check("mixes nothing by itself", app.mixer.active == 0)

        row("Music").volume.set_value(200)
        row("Music")._checks[3][1].set_active(True)
        row("ZOOM VoiceEngine").mute.set_active(True)
        yield "the new output", lambda: state("Music").get("playingOn") == ["headphones"] and state("ZOOM VoiceEngine")["mixed"]
        check("shows the output", row("Music").output_label.get_label() == "Fake Headphones")
        check("the slider and output reach the engine", abs(audio.hear("headphones", 1000) + 17) < 0.6)

        row("ZOOM VoiceEngine").volume.set_value(110)
        check("moving the slider unmutes", not row("ZOOM VoiceEngine").mute.get_active())
        yield "ducking", lambda: app.mixer.ducking
        if len(sys.argv) > 1:
            screenshot(app.window, sys.argv[1])

        app.mixer.set_auto_duck(False)
        app.mixer._process.force_exit()
        yield "the crash", lambda: not app.mixer.apps
        yield "recovery", lambda: state("Music").get("playingOn") == ["headphones"] and state("ZOOM VoiceEngine").get("mixed")
        check("settings survive an engine crash", abs(audio.hear("headphones", 1000) + 17) < 0.6)

        app.window.close()
        check("closing keeps mixing in the background", not app.window.get_visible() and app.mixer.active == 2)
        app.activate()
        for name in ("Music", "ZOOM VoiceEngine"):
            row(name).stop.emit("clicked")
        yield "release", lambda: app.mixer.active == 0
        check("stopping resets the row", row("Music").volume.get_value() == 100 and not row("Music").stop.get_visible())
        app.window.close()
        done.append(True)

    done = []
    todo = steps()
    waiting = {"for": next(todo), "ticks": 0}

    def tick():
        what, ready = waiting["for"]
        waiting["ticks"] += 1
        if app.window and ready():
            try:
                waiting.update({"for": next(todo), "ticks": 0})
            except StopIteration:
                return False
            except Exception as error:
                check("steps", False, repr(error))
                app.quit()
                raise
        elif waiting["ticks"] > 200:
            check(f"waiting for {what}", False, app.mixer and app.mixer.apps)
            app.quit()
            return False
        return True

    GLib.timeout_add(50, tick)
    app.run([])
    check("closing with nothing mixed quits", bool(done))


def screenshot(window, path):
    from gi.repository import Graphene, Gtk

    width, height = window.get_width(), window.get_height()
    snapshot = Gtk.Snapshot()
    Gtk.WidgetPaintable.new(window).snapshot(snapshot, width, height)
    area = Graphene.Rect().init(0, 0, width, height)
    window.get_renderer().render_texture(snapshot.to_node(), area).save_to_png(path)


if __name__ == "__main__":
    sys.exit(main())
