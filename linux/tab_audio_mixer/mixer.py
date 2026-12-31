"""What the user has chosen for each app, and the engine process that carries it out.

Settings are kept here by app name, because the engine only knows apps that are open right now and
forgets everything if it has to be restarted.
"""

import json
import os
from dataclasses import dataclass, field
from pathlib import Path

from gi.repository import Gio, GLib

GAIN_MAX = 3.0
ALL_OUTPUTS = "*"
MAX_RESTARTS = 5

# Always treated as calls. Anything else counts as one while it uses the microphone.
CALL_APPS = {"zoom", "zoom voiceengine", "teams", "teams-for-linux", "microsoft teams", "skype", "webex"}

# What programs call their sound when they have nothing better to say.
DULL_TITLES = {"playback", "audiostream", "audio stream", "audio-src", "playstream", "alsa playback", "(null)"}


@dataclass
class Settings:
    gain: float = 1.0
    muted: bool = False
    night: bool = False
    eq: str = "flat"
    # Device names. Empty means the system default, ["*"] means every device.
    outputs: list[str] = field(default_factory=list)
    # Whether the user said this is a call. None follows is_call().
    call: bool | None = None


def is_call(app: dict, settings: Settings) -> bool:
    """A call lowers the other apps while someone speaks in it."""
    if settings.call is not None:
        return settings.call
    names = {(app["name"] or "").lower(), (app["binary"] or "").lower()}
    return app["capturing"] or bool(names & CALL_APPS)


def subtitle(app: dict) -> str:
    """The songs, videos or pages the app says it is playing."""
    titles = dict.fromkeys(t.strip() for t in app["titles"])
    return " · ".join(t for t in titles if t and t.lower() not in DULL_TITLES and t != app["name"])


def describe_outputs(outputs: list[str], devices: list[dict]) -> str:
    if outputs == [ALL_OUTPUTS]:
        return "All devices"
    if not outputs:
        return "System default"
    connected = [d["label"] for d in devices if d["name"] in outputs]
    if not connected:
        return "Not connected, using system default"
    return connected[0] if len(connected) == 1 else f"{len(connected)} devices"


def toggle_output(outputs: list[str], name: str, devices: list[dict]) -> list[str]:
    """Choosing a device leaves "all" or the default. Removing the last returns to the default."""
    current = [d["name"] for d in devices] if outputs == [ALL_OUTPUTS] else outputs
    return [o for o in current if o != name] if name in current else [*current, name]


def commands(app_id: int, patch: dict) -> list[str]:
    """Engine commands for some changed settings."""
    lines = []
    for key, value in patch.items():
        if key == "gain":
            lines.append(f"gain\t{app_id}\t{value:.4f}")
        elif key == "muted":
            lines.append(f"mute\t{app_id}\t{int(value)}")
        elif key == "night":
            lines.append(f"night\t{app_id}\t{int(value)}")
        elif key == "eq":
            lines.append(f"eq\t{app_id}\t{value}")
        elif key == "outputs":
            lines.append("\t".join(["outputs", str(app_id), *value]))
    return lines


def find_engine() -> str:
    built = Path(__file__).parent.parent / "build/tab-audio-mixer-engine"
    installed = "/usr/libexec/tab-audio-mixer/tab-audio-mixer-engine"
    return os.environ.get("TAB_AUDIO_MIXER_ENGINE") or (str(built) if built.exists() else installed)


class Mixer:
    """Calls on_state(), on_meters(levels), on_error(message) and on_lost() when things happen."""

    def __init__(self, config: Path | None = None):
        self.apps: list[dict] = []
        self.devices: list[dict] = []
        self.ducking = False
        self.settings: dict[str, Settings] = {}
        self.on_state = self.on_error = self.on_meters = self.on_lost = lambda *_: None
        self._config = config or Path(GLib.get_user_config_dir()) / "tab-audio-mixer/settings.json"
        self._mixed: set[str] = set()
        self._asked: set[str] = set()
        self._meters = False
        self._process: Gio.Subprocess | None = None
        self._restarts = 0
        self.auto_duck = self._load()

    # Engine process

    def start(self) -> None:
        self._asked.clear()
        flags = Gio.SubprocessFlags.STDIN_PIPE | Gio.SubprocessFlags.STDOUT_PIPE
        try:
            self._process = Gio.Subprocess.new([find_engine()], flags)
        except GLib.Error as error:
            self.on_error(error.message)
            self.on_lost()
            return
        self._send(f"ducking\t{int(self.auto_duck)}", f"meters\t{int(self._meters)}")
        reader = Gio.DataInputStream.new(self._process.get_stdout_pipe())
        reader.read_line_async(GLib.PRIORITY_DEFAULT, None, self._on_line, self._process)

    def retry(self) -> None:
        self._restarts = 0
        self.start()

    def stop(self) -> None:
        """Closing its input makes the engine give every app its own sound back and exit."""
        process, self._process = self._process, None
        if process:
            process.get_stdin_pipe().close(None)

    def _send(self, *lines: str) -> None:
        if not self._process or not lines:
            return
        try:
            self._process.get_stdin_pipe().write_all("".join(f"{line}\n" for line in lines).encode(), None)
        except GLib.Error:
            pass  # it exited; _on_line sees the end of its output and restarts it

    def _on_line(self, reader, result, process) -> None:
        try:
            line = reader.read_line_finish_utf8(result)[0]
        except GLib.Error:
            line = None
        if process is not self._process:
            return
        if line is None:
            self._process = None
            self.apps, self.ducking = [], False
            self._restarts += 1
            if self._restarts > MAX_RESTARTS:
                self.on_lost()
            else:
                GLib.timeout_add(500 * self._restarts, lambda: self.start())
            return
        self._handle(json.loads(line))
        reader.read_line_async(GLib.PRIORITY_DEFAULT, None, self._on_line, process)

    def _handle(self, event: dict) -> None:
        if event["type"] == "meters":
            self.on_meters(event["levels"])
        elif event["type"] == "error":
            self.on_error(event["message"])
        else:
            self._restarts = 0
            self.apps, self.devices, self.ducking = event["apps"], event["devices"], event["ducking"]
            self._follow_up()
            self.on_state()

    def _follow_up(self) -> None:
        """Tells the engine about calls, and about apps that were mixed before it restarted."""
        for app in self.apps:
            name, settings = app["name"], self.settings_for(app["name"])
            call = is_call(app, settings)
            if call != app["priority"]:
                self._send(f"priority\t{app['id']}\t{int(call)}")
            # Never learn what should be mixed from the engine: a report sent just before the user
            # pressed stop would switch it back on.
            if app["mixed"]:
                self._asked.discard(name)
            elif name in self._mixed and name not in self._asked:
                self._asked.add(name)
                self._send(*commands(app["id"], vars(settings)), f"mix\t{app['id']}")

    # What the user does

    def settings_for(self, name: str) -> Settings:
        return self.settings.setdefault(name, Settings())

    @property
    def active(self) -> int:
        return sum(app["mixed"] for app in self.apps)

    def change(self, app: dict, **patch) -> None:
        """Applies new settings, and starts mixing the app if it was not mixed yet."""
        if "gain" in patch:
            patch["muted"] = False  # moving the slider is a request to hear it
        settings = self.settings_for(app["name"])
        for key, value in patch.items():
            setattr(settings, key, value)
        lines = commands(app["id"], patch)
        if "call" in patch:
            lines.append(f"priority\t{app['id']}\t{int(is_call(app, settings))}")
        if app["name"] not in self._mixed:
            self._mixed.add(app["name"])
            self._asked.add(app["name"])
            lines = [*commands(app["id"], vars(settings)), f"mix\t{app['id']}", *lines]
        self._send(*lines)

    def release(self, app: dict) -> None:
        self._mixed.discard(app["name"])
        self._asked.discard(app["name"])
        self.settings.pop(app["name"], None)
        self._send(f"release\t{app['id']}", *commands(app["id"], vars(Settings())))

    def set_meters(self, on: bool) -> None:
        self._meters = on
        self._send(f"meters\t{int(on)}")

    def set_auto_duck(self, on: bool) -> None:
        self.auto_duck = on
        self._send(f"ducking\t{int(on)}")
        try:
            self._config.parent.mkdir(parents=True, exist_ok=True)
            self._config.write_text(json.dumps({"autoDucking": on}))
        except OSError as error:
            self.on_error(f"Could not save the setting: {error.strerror}")

    def _load(self) -> bool:
        try:
            return bool(json.loads(self._config.read_text())["autoDucking"])
        except (OSError, ValueError, KeyError, TypeError):
            return True
