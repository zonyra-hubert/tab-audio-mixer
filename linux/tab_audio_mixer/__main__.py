import signal
import sys

import gi

gi.require_version("Gtk", "4.0")
gi.require_version("Adw", "1")

from gi.repository import Adw, Gio, GLib  # noqa: E402

from . import APP_ID, VERSION  # noqa: E402
from .mixer import Mixer  # noqa: E402
from .window import Window  # noqa: E402


class Application(Adw.Application):
    def __init__(self):
        super().__init__(application_id=APP_ID)
        self.mixer = self.window = None

    def do_startup(self):
        Adw.Application.do_startup(self)
        for name, handler in (("quit", self.quit), ("about", self.about), ("show", self.activate)):
            action = Gio.SimpleAction.new(name, None)
            action.connect("activate", lambda *_, h=handler: h())
            self.add_action(action)
        self.set_accels_for_action("app.quit", ["<Control>q"])
        self.set_accels_for_action("window.close", ["<Control>w"])
        for number in (signal.SIGINT, signal.SIGTERM):
            GLib.unix_signal_add(GLib.PRIORITY_DEFAULT, number, self.quit)

    def do_activate(self):
        if not self.window:
            self.mixer = Mixer()
            self.window = Window(self, self.mixer)
            self.window.connect("close-request", self.on_close)
            self.mixer.start()
        self.withdraw_notification("background")
        self.mixer.set_meters(True)
        self.window.present()

    def on_close(self, window):
        """Mixing goes on with the window closed. With nothing mixed there is no reason to stay."""
        if not self.mixer.active:
            self.quit()
            return True
        window.set_visible(False)
        self.mixer.set_meters(False)
        note = Gio.Notification.new("Still mixing")
        note.set_body("Your apps keep their settings. Open Tab Audio Mixer to change them.")
        note.set_default_action("app.show")
        note.add_button("Stop mixing and quit", "app.quit")
        self.send_notification("background", note)
        return True

    def about(self):
        Adw.AboutDialog(
            application_name="Tab Audio Mixer", application_icon=APP_ID, version=VERSION,
            comments="Volume, EQ, night mode and output devices for every app. Nothing is recorded or uploaded.",
        ).present(self.window)  # fmt: skip

    def do_shutdown(self):
        if self.mixer:
            self.withdraw_notification("background")
            self.mixer.stop()
        Adw.Application.do_shutdown(self)


def main() -> int:
    return Application().run(sys.argv)


if __name__ == "__main__":
    sys.exit(main())
