"""Runs the real engine against a private PipeWire server and listens to the result.

The scenarios are independent and each has its own server, so they run at the same time. Name one
or more to run only those: python3 tests/test_engine.py outputs
"""
import json
import subprocess
import sys
import threading
import time
from pathlib import Path

from fake_audio import FakeAudio

ENGINE = Path(__file__).parent.parent / "build/tab-audio-mixer-engine"
SPEAKERS, HEADPHONES = "fake_speakers", "fake_headphones"
# A tone with amplitude 0.1 is -23 dB RMS.
PLAIN = -23.0
failures = 0


def check(what, ok, detail=""):
    global failures
    failures += not ok
    print(f"{'ok  ' if ok else 'FAIL'} {what}{f': {detail}' if detail != '' else ''}", flush=True)


def near(what, got, want, tolerance=0.6):
    check(what, abs(got - want) <= tolerance, f"{got:.1f} dB (expected {want:.1f})")


def silent(what, got):
    check(what, got < -70, f"{got:.1f} dB")


class Engine:
    def __init__(self, audio):
        self.process = subprocess.Popen(
            [ENGINE], env=audio.env, stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True, bufsize=1
        )
        self.state, self.levels, self.errors = {"apps": [], "devices": []}, {}, []
        threading.Thread(target=self._read, daemon=True).start()

    def _read(self):
        for line in self.process.stdout:
            event = json.loads(line)
            if event["type"] == "state":
                self.state = event
            elif event["type"] == "meters":
                self.levels = event["levels"]
            else:
                self.errors.append(event["message"])

    def app(self, name):
        return next((a for a in self.state["apps"] if a["name"] == name), None)

    def send(self, verb, *args):
        self.process.stdin.write("\t".join([verb, *map(str, args)]) + "\n")

    def tell(self, verb, name, *args):
        self.send(verb, self.app(name)["id"], *args)

    def wait(self, what, condition, seconds=5):
        end = time.time() + seconds
        while time.time() < end:
            if condition():
                return True
            time.sleep(0.02)
        check(f"waiting for {what}", False, self.state)
        return False

    def mix(self, name, *devices):
        self.tell("mix", name)
        self.settled(name, *(devices or [SPEAKERS]))

    def settled(self, name, *devices):
        self.wait(f"{name} on {devices}", lambda: self.app(name) and sorted(self.app(name)["playingOn"]) == sorted(devices))
        time.sleep(0.4)


def start(audio):
    engine = Engine(audio)
    engine.wait("Music", lambda: engine.app("Music") and engine.app("Music")["playing"])
    return engine


def target_of(audio, app):
    ids = {o["id"] for o in audio.dump() if o["type"].endswith(":Node") and o["info"]["props"].get("application.name") == app}
    entries = [e for o in audio.dump() if o.get("props", {}).get("metadata.name") == "default" for e in o["metadata"]]
    return [e["value"] for e in entries if e["subject"] in ids and e["key"] == "target.object"]


def virtual_sinks(audio):
    return [n for n in audio.nodes() if n and n.startswith("tab-audio-mixer.")]


def controls(audio):
    audio.play("Music", 1000, media_name='A "quoted" song')
    engine = Engine(audio)
    engine.wait("Music", lambda: engine.app("Music") and engine.app("Music")["playing"])

    app = engine.app("Music")
    check("finds the app and its title", app["titles"] == ['A "quoted" song'] and not app["mixed"], app["titles"])
    devices = [(d["label"], d["default"]) for d in engine.state["devices"]]
    check("finds the devices", devices == [("Fake Speakers", True), ("Fake Headphones", False)], devices)
    near("plays untouched before mixing", audio.hear(SPEAKERS, 1000), PLAIN)

    engine.mix("Music")
    near("mixing alone changes nothing", audio.hear(SPEAKERS, 1000), PLAIN)
    check("virtual sink is not offered as a device", len(engine.state["devices"]) == 2)
    engine.tell("gain", "Music", 2)
    near("volume 200%", audio.hear(SPEAKERS, 1000), PLAIN + 6)
    engine.tell("gain", "Music", 99)
    near("volume stops at 300%", audio.hear(SPEAKERS, 1000), PLAIN + 9.5)
    engine.tell("gain", "Music", 1)
    engine.tell("mute", "Music", 1)
    silent("mute", audio.hear(SPEAKERS, 1000))
    engine.tell("mute", "Music", 0)
    engine.tell("night", "Music", 1)
    check("night mode lifts quiet sound", audio.hear(SPEAKERS, 1000) > PLAIN + 7)
    engine.tell("night", "Music", 0)
    engine.send("meters", 1)
    time.sleep(1.5)
    near("meter", engine.levels[str(engine.app("Music")["id"])][0], PLAIN, 1)


def outputs(audio):
    audio.play("Music", 1000)
    engine = start(audio)
    engine.mix("Music")
    engine.tell("outputs", "Music", SPEAKERS, HEADPHONES)
    engine.settled("Music", SPEAKERS, HEADPHONES)
    near("two devices, first", audio.hear(SPEAKERS, 1000), PLAIN)
    near("two devices, second", audio.hear(HEADPHONES, 1000), PLAIN)
    engine.tell("outputs", "Music", HEADPHONES)
    engine.settled("Music", HEADPHONES)
    silent("one device leaves the other", audio.hear(SPEAKERS, 1000))
    near("one device", audio.hear(HEADPHONES, 1000), PLAIN)

    audio.unplug(HEADPHONES)
    engine.settled("Music", SPEAKERS)
    near("unplugged: falls back to the default", audio.hear(SPEAKERS, 1000), PLAIN)
    audio.plug(HEADPHONES, "Fake Headphones")
    engine.settled("Music", HEADPHONES)
    near("plugged in again: returns", audio.hear(HEADPHONES, 1000), PLAIN)
    audio.plug("fake_mono", "Fake Mono", "MONO")
    engine.tell("outputs", "Music", "*")
    engine.settled("Music", SPEAKERS, HEADPHONES, "fake_mono")
    check("all devices, including a mono one", audio.hear("fake_mono", 1000) > PLAIN - 1)
    engine.tell("outputs", "Music")
    engine.settled("Music", SPEAKERS)


def calls(audio):
    audio.play("Music", 1000)
    engine = start(audio)
    engine.mix("Music")
    second = audio.play("Music", 2000)
    engine.tell("gain", "Music", 0.5)
    time.sleep(1.5)
    both = audio.hear(SPEAKERS, 1000, 2000)
    near("a new sound from the same app joins the mix", both[1], PLAIN - 6)
    near("next to the first one", both[0], PLAIN - 6)
    second.terminate()
    engine.tell("gain", "Music", 1)

    call = audio.play("Call", 440)
    engine.wait("Call", lambda: engine.app("Call") and engine.app("Call")["playing"])
    check("not recording yet", not engine.app("Call")["capturing"])
    mic = audio.record_mic("Call")
    check("notices a call by its microphone", engine.wait("capturing", lambda: engine.app("Call")["capturing"]))
    mic.terminate()
    engine.tell("priority", "Call", 1)
    engine.mix("Call")
    engine.wait("ducking", lambda: engine.state["ducking"])
    time.sleep(0.8)
    levels = audio.hear(SPEAKERS, 1000, 440)
    near("other apps duck during speech", levels[0], PLAIN - 12)
    near("the call itself does not", levels[1], PLAIN)
    engine.tell("mute", "Call", 1)
    engine.wait("end of ducking", lambda: not engine.state["ducking"])
    time.sleep(1)
    near("and come back afterwards", audio.hear(SPEAKERS, 1000), PLAIN)
    engine.tell("mute", "Call", 0)
    engine.wait("ducking again", lambda: engine.state["ducking"])
    engine.send("ducking", 0)
    check("auto-duck can be turned off", engine.wait("no ducking", lambda: not engine.state["ducking"]))
    call.terminate()
    engine.tell("release", "Call")
    check("a closed app leaves the list", engine.wait("Call to go", lambda: not engine.app("Call")))


def leaving(audio):
    audio.play("Music", 1000)
    engine = start(audio)
    engine.mix("Music")
    engine.tell("gain", "Music", 3)
    engine.tell("release", "Music")
    time.sleep(1.2)
    near("release gives the app its own sound back", audio.hear(SPEAKERS, 1000), PLAIN)
    check("release leaves nothing behind", not virtual_sinks(audio) and not target_of(audio, "Music"), virtual_sinks(audio))

    engine.tell("mix", "Music")
    time.sleep(0.1)
    engine.tell("release", "Music")
    time.sleep(0.1)
    engine.mix("Music")
    near("quick off and on", audio.hear(SPEAKERS, 1000), PLAIN + 9.5)

    engine.process.stdin.close()
    check("closing stdin exits cleanly", engine.process.wait(5) == 0)
    time.sleep(0.5)
    near("sound continues after exit", audio.hear(SPEAKERS, 1000), PLAIN)
    check("exit leaves nothing behind", not virtual_sinks(audio) and not target_of(audio, "Music"))


def interruptions(audio):
    music = audio.play("Music", 1000)
    engine = Engine(audio)
    engine.wait("Music", lambda: engine.app("Music"))
    engine.tell("gain", "Music", 3)
    engine.mix("Music")
    engine.process.kill()
    time.sleep(1)
    near("sound continues after a crash", audio.hear(SPEAKERS, 1000), PLAIN)

    engine = Engine(audio)
    engine.wait("Music", lambda: engine.app("Music"))
    engine.mix("Music")
    music.terminate()
    time.sleep(1.5)
    check("a mixed app stays listed while it is quiet", engine.app("Music") and not engine.app("Music")["playing"])
    # Null sinks always have a clock, so "running" with nothing playing would mean we hold them awake.
    awake = [name for name, n in audio.nodes().items() if n["state"] == "running"]
    check("devices can sleep when nothing plays", not awake, awake)
    engine.tell("gain", "Music", 0.5)
    audio.play("Music", 1000)
    engine.wait("Music to return", lambda: engine.app("Music")["playing"])
    time.sleep(0.5)
    near("and keeps its settings when it returns", audio.hear(SPEAKERS, 1000), PLAIN - 6)
    engine.process.stdin.close()
    check("exits cleanly", engine.process.wait(5) == 0 and not engine.errors, engine.errors)


SCENARIOS = {f.__name__: f for f in (controls, outputs, calls, leaving, interruptions)}


def run_one(name):
    audio = FakeAudio([(SPEAKERS, "Fake Speakers"), (HEADPHONES, "Fake Headphones")])
    try:
        SCENARIOS[name](audio)
    finally:
        audio.stop()
    return failures != 0


def main():
    names = sys.argv[1:] or list(SCENARIOS)
    if len(names) == 1:
        return run_one(names[0])
    runs = [
        (name, subprocess.Popen([sys.executable, __file__, name], stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True))
        for name in names
    ]
    failed = []
    for name, process in runs:
        output = process.communicate()[0]
        print(f"{name}\n{output}", flush=True)
        if process.returncode:
            failed.append(name)
    print(f"Failed: {', '.join(failed)}" if failed else "All passed")
    return bool(failed)


if __name__ == "__main__":
    sys.exit(main())
