"""A private PipeWire server with fake sound cards.

It has its own runtime folder, no hardware monitors and no D-Bus, so the machine's real audio is
neither used nor touched. The Python counterpart of test/fake-audio.mjs.
"""
import array
import json
import math
import os
import shutil
import subprocess
import tempfile
import time
import wave
from pathlib import Path

RATE = 48000
HARDWARE = ("alsa", "alsa-midi", "bluez", "bluez-midi", "v4l2", "libcamera")


def _node(name, description, media_class, priority, position="FL FR"):
    return (
        f'{{ factory.name = support.null-audio-sink node.name = "{name}" node.description = "{description}" '
        f"media.class = {media_class} audio.position = [ {position} ] monitor.channel-volumes = true "
        f"priority.session = {priority} object.linger = true }}"
    )


class FakeAudio:
    def __init__(self, sinks):
        self.dir = Path(tempfile.mkdtemp(prefix="fake-audio-"))
        for d in ("config/wireplumber/wireplumber.conf.d", "config/pipewire/pipewire.conf.d", "state"):
            (self.dir / d).mkdir(parents=True)
        self.env = {
            **os.environ,
            "XDG_RUNTIME_DIR": str(self.dir),
            "PIPEWIRE_RUNTIME_DIR": str(self.dir),
            "XDG_CONFIG_HOME": str(self.dir / "config"),
            "XDG_STATE_HOME": str(self.dir / "state"),
            "DBUS_SESSION_BUS_ADDRESS": "unix:path=/nonexistent",
        }
        self.env.pop("PIPEWIRE_REMOTE", None)
        objects = [_node(n, d, "Audio/Sink", 2000 - i * 100) for i, (n, d) in enumerate(sinks)]
        objects.append(_node("fake_mic", "Fake Mic", "Audio/Source/Virtual", 2000))
        body = "\n".join(f"{{ factory = adapter args = {o} }}" for o in objects)
        (self.dir / "config/pipewire/pipewire.conf.d/fake.conf").write_text(f"context.objects = [\n{body}\n]\n")
        off = " ".join(f"monitor.{m} = disabled" for m in HARDWARE)
        (self.dir / "config/wireplumber/wireplumber.conf.d/no-hardware.conf").write_text(
            f"wireplumber.profiles = {{ main = {{ {off} support.reserve-device = disabled }} }}\n"
        )
        self.children = []
        for server in ("pipewire", "wireplumber"):
            self.spawn(server)
            time.sleep(0.8)

    def spawn(self, *command, **kwargs):
        kwargs = {"stdout": subprocess.DEVNULL, "stderr": subprocess.DEVNULL, "stdin": subprocess.DEVNULL, **kwargs}
        child = subprocess.Popen(command, env=self.env, **kwargs)
        self.children.append(child)
        return child

    def play(self, app, hz, amplitude=0.1, seconds=120, **props):
        """Starts a program that plays a tone, named like a real app."""
        path = self.dir / f"{hz}-{amplitude}.wav"
        if not path.exists():
            second = array.array("h", (int(32767 * amplitude * math.sin(2 * math.pi * hz * i / RATE)) for i in range(RATE) for _ in "LR"))
            with wave.open(str(path), "wb") as f:
                f.setnchannels(2)
                f.setsampwidth(2)
                f.setframerate(RATE)
                f.writeframes(second.tobytes() * seconds)
        extra = " ".join(f'{k.replace("_", ".")} = {json.dumps(v)}' for k, v in props.items())
        return self.spawn("pw-play", "-P", f'{{ application.name = "{app}" {extra} }}', str(path))

    def record_mic(self, app):
        return self.spawn("pw-record", "--target", "fake_mic", "-P", f'{{ application.name = "{app}" }}', "/dev/null")

    def dump(self):
        out = subprocess.run(["pw-dump"], env=self.env, capture_output=True, text=True, check=False).stdout
        return json.loads(out or "[]")

    def nodes(self):
        found = {}
        for o in self.dump():
            if o["type"].endswith(":Node"):
                props = o["info"]["props"]
                found[props.get("node.name")] = {"id": o["id"], "state": o["info"]["state"], **props}
        return found

    def hear(self, sink, *freqs):
        """What a sink is playing, in dB RMS per frequency, measured over half a second."""
        child = self.spawn(
            "pw-record", "--target", sink, "-P", "{ stream.capture.sink = true node.dont-reconnect = true }",
            "--rate", str(RATE), "--channels", "1", "--format", "s16", "--raw", "-", stdout=subprocess.PIPE,
        )  # fmt: skip
        time.sleep(1.1)
        child.terminate()
        raw = child.communicate()[0]
        n = RATE // 2
        samples = array.array("h", raw[len(raw) % 2 :])[-n:]
        assert len(samples) == n, f"recorded only {len(samples)} samples of {sink}"
        levels = []
        for f in freqs:
            re = im = 0.0
            for i, x in enumerate(samples):
                w = (1 - math.cos(2 * math.pi * i / n)) * x / 32768
                re += w * math.cos(2 * math.pi * f * i / RATE)
                im += w * math.sin(2 * math.pi * f * i / RATE)
            levels.append(max(-100.0, 20 * math.log10(2 / n * math.hypot(re, im) / math.sqrt(2) + 1e-9)))
        return levels[0] if len(levels) == 1 else levels

    def unplug(self, sink):
        subprocess.run(["pw-cli", "destroy", str(self.nodes()[sink]["id"])], env=self.env, capture_output=True, check=True)

    def plug(self, name, description, position="FL FR"):
        subprocess.run(
            ["pw-cli", "create-node", "adapter", _node(name, description, "Audio/Sink", 500, position)],
            env=self.env, capture_output=True, check=True,
        )  # fmt: skip

    def stop(self):
        for child in reversed(self.children):
            if child.poll() is None:
                child.terminate()
        for child in self.children:
            try:
                child.wait(3)
            except subprocess.TimeoutExpired:
                child.kill()
        shutil.rmtree(self.dir, ignore_errors=True)
