import math
import time
from pathlib import Path

from gi.repository import Adw, Gdk, Gio, GLib, Graphene, Gtk

from . import APP_ID
from .mixer import ALL_OUTPUTS, GAIN_MAX, Mixer, describe_outputs, is_call, subtitle, toggle_output

EQ_LABELS = {"flat": "Flat", "voice": "Voice", "bass": "Bass"}

CSS = """
.mixer-row { padding: 12px; }
.mixer-row .percent { font-feature-settings: "tnum"; }
.mixer-row .controls button { min-height: 28px; padding-top: 2px; padding-bottom: 2px; }
.mixer-row .call { padding: 0 8px; min-height: 24px; font-size: smaller; }
.mixer-row .subtitle { font-size: smaller; }
"""


def label_for(widget: Gtk.Accessible, text: str) -> None:
    widget.update_property([Gtk.AccessibleProperty.LABEL], [text])


def rgba(text: str) -> Gdk.RGBA:
    color = Gdk.RGBA()
    color.parse(text)
    return color


class Meter(Gtk.Widget):
    """Output level from the left, and how much night mode takes away from the right."""

    FLOOR_DB, WARN_DB, HOT_DB, CUT_RANGE_DB = -60, -18, -6, 24
    OK, WARN, HOT, CUT = (rgba(c) for c in ("#3fae5f", "#d9a514", "#e8772e", "#e5484d"))

    def __init__(self):
        super().__init__(height_request=6, hexpand=True, accessible_role=Gtk.AccessibleRole.IMG)
        label_for(self, "Output level")
        self._db, self._cut, self._last = -100.0, 0.0, time.monotonic()

    def show_level(self, db: float, cut: float) -> None:
        now = time.monotonic()
        elapsed, self._last = min(now - self._last, 0.2), now

        def follow(current, target):  # fast up, slow down, like a hardware meter
            return current + (target - current) * (1 - math.exp(-elapsed / (0.025 if target > current else 0.18)))

        old = self._db, self._cut
        self._db, self._cut = follow(max(self._db, -100), db), follow(self._cut, -cut)
        if any(abs(a - b) > 0.05 for a, b in zip(old, (self._db, self._cut))):
            self.queue_draw()

    def do_snapshot(self, snapshot):
        width, height = self.get_width(), self.get_height()

        def bar(start, end, color):
            if end > start:
                snapshot.append_color(color, Graphene.Rect().init(start * width, 0, (end - start) * width, height))

        def position(db):
            return min(1, max(0, 1 - db / self.FLOOR_DB))

        track = self.get_color()
        track.alpha = 0.12
        bar(0, 1, track)
        level, warn, hot = position(self._db), position(self.WARN_DB), position(self.HOT_DB)
        bar(0, min(level, warn), self.OK)
        bar(warn, min(level, hot), self.WARN)
        bar(hot, level, self.HOT)
        bar(1 - min(1, self._cut / self.CUT_RANGE_DB), 1, self.CUT)


def app_icon(app: dict) -> Gtk.Widget:
    theme = Gtk.IconTheme.get_for_display(Gdk.Display.get_default())
    names = [n for n in (app["icon"], app["binary"], app["name"]) if n]
    for name in names:
        if theme.has_icon(name.lower()):
            return Gtk.Image(icon_name=name.lower(), pixel_size=28)
    wanted = {n.lower() for n in names}
    for info in Gio.AppInfo.get_all():
        if info.get_icon() and info.get_name().lower() in wanted:
            return Gtk.Image(gicon=info.get_icon(), pixel_size=28)
    return Adw.Avatar(size=28, text=app["name"], show_initials=True)


class Row(Gtk.ListBoxRow):
    def __init__(self, mixer: Mixer, app: dict):
        super().__init__(activatable=False, selectable=False, focusable=False)
        self.mixer, self.app, self._loading = mixer, app, False
        self._devices: list[dict] | None = None
        name = app["name"]

        self.title = Gtk.Label(label=name, xalign=0, ellipsize=3, css_classes=["heading"])
        self.subtitle = Gtk.Label(xalign=0, ellipsize=3, css_classes=["subtitle", "dim-label"])
        titles = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, hexpand=True, valign=Gtk.Align.CENTER)
        titles.append(self.title)
        titles.append(self.subtitle)
        self.call = Gtk.ToggleButton(
            label="Call", valign=Gtk.Align.CENTER, css_classes=["call"], tooltip_text="Lower other apps while someone speaks here"
        )
        self.call.connect("toggled", lambda b: self._change(call=b.get_active()))
        self.stop = Gtk.Button(
            icon_name="window-close-symbolic", valign=Gtk.Align.CENTER, css_classes=["flat", "circular"], tooltip_text="Stop mixing this app"
        )
        label_for(self.stop, f"Stop mixing {name}")
        self.stop.connect("clicked", lambda _: self._release())
        head = Gtk.Box(spacing=10)
        for widget in (app_icon(app), titles, self.call, self.stop):
            head.append(widget)

        self.meter = Meter()

        self.mute = Gtk.ToggleButton(css_classes=["flat", "circular"], valign=Gtk.Align.CENTER)
        label_for(self.mute, f"Mute {name}")
        self.mute.connect("toggled", lambda b: self._change(muted=b.get_active()))
        self.volume = Gtk.Scale.new_with_range(Gtk.Orientation.HORIZONTAL, 0, GAIN_MAX * 100, 1)
        self.volume.set_hexpand(True)
        self.volume.add_mark(100, Gtk.PositionType.BOTTOM, None)
        self.volume.get_adjustment().set_page_increment(10)
        label_for(self.volume, f"Volume of {name}")
        self.volume.connect("value-changed", lambda s: self._change(gain=s.get_value() / 100))
        for controller in list(self.volume.observe_controllers()):
            # Scrolling the list must not change whichever volume is under the pointer.
            if isinstance(controller, Gtk.EventControllerScroll):
                controller.set_propagation_phase(Gtk.PropagationPhase.NONE)
        self.percent = Gtk.Label(width_chars=6, xalign=1, css_classes=["percent"])
        volume = Gtk.Box(spacing=4)
        for widget in (self.mute, self.volume, self.percent):
            volume.append(widget)

        eq = Gtk.Box(css_classes=["linked"], accessible_role=Gtk.AccessibleRole.GROUP)
        label_for(eq, f"EQ for {name}")
        self.eq: dict[str, Gtk.ToggleButton] = {}
        for preset, text in EQ_LABELS.items():
            button = Gtk.ToggleButton(label=text, group=next(iter(self.eq.values()), None))
            button.connect("toggled", lambda b, p=preset: b.get_active() and self._change(eq=p))
            self.eq[preset] = button
            eq.append(button)
        self.night = Gtk.ToggleButton(label="Night mode", tooltip_text="Evens out loud and quiet parts")
        self.night.connect("toggled", lambda b: self._change(night=b.get_active()))
        self.output_label = Gtk.Label(ellipsize=3, xalign=0, hexpand=True)
        content = Gtk.Box(spacing=6)
        content.append(Gtk.Image(icon_name="audio-speakers-symbolic"))
        content.append(self.output_label)
        content.append(Gtk.Image(icon_name="pan-down-symbolic"))
        self.output_list = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=4)
        self.output = Gtk.MenuButton(child=content, popover=Gtk.Popover(child=self.output_list), hexpand=True)
        controls = Gtk.Box(spacing=8, css_classes=["controls"])
        for widget in (eq, self.night, self.output):
            controls.append(widget)

        box = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=8, css_classes=["mixer-row"])
        for widget in (head, self.meter, volume, controls):
            box.append(widget)
        self.set_child(box)

    def update(self, app: dict) -> None:
        self.app = app
        settings, devices = self.mixer.settings_for(app["name"]), self.mixer.devices
        self._loading = True
        detail = subtitle(app) or ("" if app["playing"] else "Not playing")
        self.subtitle.set_label(detail)
        self.subtitle.set_visible(bool(detail))
        self.title.set_tooltip_text(app["name"])
        self.subtitle.set_tooltip_text(detail)
        self.call.set_active(is_call(app, settings))
        self.stop.set_visible(app["mixed"])
        percent = round(settings.gain * 100)
        self.mute.set_active(settings.muted)
        self.mute.set_icon_name("audio-volume-muted-symbolic" if settings.muted or percent == 0 else "audio-volume-high-symbolic")
        self.mute.set_tooltip_text("Unmute" if settings.muted else "Mute")
        if round(self.volume.get_value()) != percent:
            self.volume.set_value(percent)
        self.percent.set_label("Muted" if settings.muted else f"{percent}%")
        self.eq[settings.eq].set_active(True)
        self.night.set_active(settings.night)
        text = describe_outputs(settings.outputs, devices)
        self.output_label.set_label(text)
        self.output.set_tooltip_text(f"Plays on: {text}")
        label_for(self.output, f"Output of {app['name']}: {text}")
        self._update_outputs(settings.outputs, devices)
        self._loading = False
        if not app["mixed"]:
            self.meter.show_level(-100, 0)

    def _update_outputs(self, outputs: list[str], devices: list[dict]) -> None:
        if devices != self._devices:
            self._devices = devices
            while child := self.output_list.get_first_child():
                self.output_list.remove(child)
            self._checks = []
            choices = [("System default", None), ("All devices", ALL_OUTPUTS), *((d["label"], d["name"]) for d in devices)]
            for i, (text, name) in enumerate(choices):
                if i == 2:
                    self.output_list.append(Gtk.Separator())
                check = Gtk.CheckButton(label=text)
                check.connect("toggled", lambda _, n=name: self._toggle_output(n))
                self.output_list.append(check)
                self._checks.append((name, check))
        for name, check in self._checks:
            everywhere = outputs == [ALL_OUTPUTS]
            check.set_active(not outputs if name is None else everywhere or name in outputs)

    def _toggle_output(self, name: str | None) -> None:
        outputs = self.mixer.settings_for(self.app["name"]).outputs
        if name is None:
            self._change(outputs=[])
        elif name == ALL_OUTPUTS:
            self._change(outputs=[] if outputs == [ALL_OUTPUTS] else [ALL_OUTPUTS])
        else:
            self._change(outputs=toggle_output(outputs, name, self.mixer.devices))

    def _change(self, **patch) -> None:
        if not self._loading:
            self.mixer.change(self.app, **patch)
            self.update(self.app)

    def _release(self) -> None:
        self.mixer.release(self.app)
        self.update({**self.app, "mixed": False})


class Window(Adw.ApplicationWindow):
    def __init__(self, application: Adw.Application, mixer: Mixer):
        super().__init__(application=application, title="Tab Audio Mixer", default_width=560, default_height=600)
        self.set_size_request(400, 300)
        self.mixer = mixer
        self.rows: dict[str, Row] = {}

        provider = Gtk.CssProvider()
        provider.load_from_data(CSS, -1)
        Gtk.StyleContext.add_provider_for_display(self.get_display(), provider, Gtk.STYLE_PROVIDER_PRIORITY_APPLICATION)

        # Only there when running from the source folder. The package installs the logo system-wide.
        icons = Path(__file__).parent.parent / "data/icons"
        if icons.exists():
            Gtk.IconTheme.get_for_display(self.get_display()).add_search_path(str(icons))

        self.heading = Adw.WindowTitle(title="Tab Audio Mixer")
        header = Adw.HeaderBar(title_widget=self.heading)
        self.duck_label = Gtk.Label(label="Auto-duck")
        duck = Gtk.Switch(active=mixer.auto_duck, valign=Gtk.Align.CENTER)
        label_for(duck, "Auto-duck")
        duck.connect("notify::active", lambda s, _: mixer.set_auto_duck(s.get_active()))
        duck_box = Gtk.Box(spacing=8, tooltip_text="Lower other mixed apps while someone speaks in a call")
        duck_box.append(duck)
        duck_box.append(self.duck_label)
        header.pack_start(duck_box)
        menu = Gio.Menu()
        menu.append("About Tab Audio Mixer", "app.about")
        menu.append("Quit", "app.quit")
        header.pack_end(Gtk.MenuButton(icon_name="open-menu-symbolic", menu_model=menu, primary=True, tooltip_text="Main menu"))

        self.list = Gtk.ListBox(selection_mode=Gtk.SelectionMode.NONE, css_classes=["boxed-list"], valign=Gtk.Align.START)
        self.list.set_sort_func(lambda a, b: self._order(a) - self._order(b))
        clamp = Adw.Clamp(child=self.list, maximum_size=640, margin_top=12, margin_bottom=12, margin_start=12, margin_end=12)
        self.empty = Adw.StatusPage(
            icon_name=APP_ID, title="Nothing is playing", description="Apps appear here when they play sound."
        )
        retry = Gtk.Button(label="Try again", halign=Gtk.Align.CENTER, css_classes=["pill", "suggested-action"])
        retry.connect("clicked", lambda _: (self.stack.set_visible_child(self.empty), mixer.retry()))
        self.lost = Adw.StatusPage(
            icon_name="dialog-warning-symbolic", title="Can’t reach the sound system",
            description="Tab Audio Mixer needs PipeWire, which may not be running.", child=retry,
        )  # fmt: skip
        self.stack = Gtk.Stack()
        self.scroller = Gtk.ScrolledWindow(child=clamp, hscrollbar_policy=Gtk.PolicyType.NEVER)
        for page in (self.empty, self.scroller, self.lost):
            self.stack.add_child(page)
        self.toasts = Adw.ToastOverlay(child=self.stack)
        view = Adw.ToolbarView(content=self.toasts)
        view.add_top_bar(header)
        self.set_content(view)

        mixer.on_state = self.refresh
        mixer.on_meters = self.show_levels
        mixer.on_error = lambda message: self.toasts.add_toast(Adw.Toast(title=GLib.markup_escape_text(message)))
        mixer.on_lost = lambda: self.stack.set_visible_child(self.lost)

    @staticmethod
    def _order(row: Row) -> int:
        # By age, so rows never jump around while they are being used.
        return row.app["id"]

    def refresh(self) -> None:
        apps = {app["name"]: app for app in self.mixer.apps}
        for name in [n for n in self.rows if n not in apps]:
            self.list.remove(self.rows.pop(name))
        for name, app in apps.items():
            row = self.rows.get(name)
            if not row:
                row = self.rows[name] = Row(self.mixer, app)
                row.update(app)
                self.list.append(row)
            else:
                row.update(app)
        active = self.mixer.active
        self.heading.set_subtitle(f"{active} being mixed" if active else "")
        self.duck_label.set_label("Ducking now" if self.mixer.ducking else "Auto-duck")
        self.stack.set_visible_child(self.scroller if apps else self.empty)

    def show_levels(self, levels: dict[str, list[float]]) -> None:
        for row in self.rows.values():
            if level := levels.get(str(row.app["id"])):
                row.meter.show_level(*level)
