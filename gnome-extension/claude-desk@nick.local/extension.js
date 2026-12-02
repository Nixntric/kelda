import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Pango from 'gi://Pango';
import Shell from 'gi://Shell';
import GObject from 'gi://GObject';
import St from 'gi://St';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';

// The overlay must be invisible to picking: drag-and-drop (dnd.js) finds drop
// targets with Clutter.PickMode.ALL, which ignores `reactive`, so the
// full-screen border and the drawn cursor would swallow every drop. Only the
// status pill (the Stop button) stays pickable.
const OverlayRoot = GObject.registerClass(
class OverlayRoot extends St.Widget {
    vfunc_pick(context) {
        for (const child of this.get_children()) {
            if (child._claudePickable && child.visible)
                child.pick(context);
        }
    }
});

// Desktop side of Kelda (~/Apps/kelda).
//
// The Python harness talks to Claude's computer-use API and calls the D-Bus
// methods below to see and drive the desktop. While a session is active
// (Begin → End) this draws a pulsing orange border on the working monitor,
// an orange "Claude" cursor that glides to each target, click ripples, and a
// status pill with a Stop button. The overlay is hidden for the one frame a
// screenshot takes, so Claude never sees it.
//
// Input goes through Clutter virtual devices, so no uinput permissions are
// needed. The session ends by itself if the harness process goes away.

const IFACE = `<node><interface name="org.nick.ClaudeDesk">
  <method name="Begin">
    <arg type="i" name="monitor" direction="in"/>
    <arg type="i" name="index" direction="out"/>
    <arg type="i" name="x" direction="out"/>
    <arg type="i" name="y" direction="out"/>
    <arg type="i" name="width" direction="out"/>
    <arg type="i" name="height" direction="out"/>
  </method>
  <method name="End"/>
  <method name="Monitors"><arg type="s" direction="out"/></method>
  <method name="Screenshot">
    <arg type="b" name="withOverlay" direction="in"/>
    <arg type="s" name="path" direction="out"/>
  </method>
  <method name="SetStatus"><arg type="s" name="text" direction="in"/></method>
  <method name="MoveTo">
    <arg type="d" name="x" direction="in"/>
    <arg type="d" name="y" direction="in"/>
  </method>
  <method name="Click">
    <arg type="u" name="button" direction="in"/>
    <arg type="i" name="count" direction="in"/>
    <arg type="au" name="modifiers" direction="in"/>
  </method>
  <method name="Button">
    <arg type="u" name="button" direction="in"/>
    <arg type="b" name="pressed" direction="in"/>
  </method>
  <method name="Scroll">
    <arg type="s" name="direction" direction="in"/>
    <arg type="i" name="amount" direction="in"/>
    <arg type="au" name="modifiers" direction="in"/>
  </method>
  <method name="Keys">
    <arg type="au" name="keyvals" direction="in"/>
    <arg type="i" name="repeat" direction="in"/>
  </method>
  <method name="HoldKeys">
    <arg type="au" name="keyvals" direction="in"/>
    <arg type="b" name="pressed" direction="in"/>
  </method>
  <method name="Type"><arg type="s" name="text" direction="in"/></method>
  <method name="GetPointer">
    <arg type="d" name="x" direction="out"/>
    <arg type="d" name="y" direction="out"/>
  </method>
  <method name="StopRequested"><arg type="b" direction="out"/></method>
</interface></node>`;

const BUS_NAME = 'org.nick.ClaudeDesk';
const OBJ_PATH = '/org/nick/ClaudeDesk';
const ERR = 'org.nick.ClaudeDesk.Error';
const CURSOR_SIZE = 32;
// Hands-off guard: real input from the user pauses Claude for this long.
const USER_COOLDOWN_MS = 4000;
// Input within this long after Claude's own injected events counts as Claude's.
const INJECT_MARGIN_MS = 250;
// How far the pointer may be from where Claude left it before a click refuses.
const DRIFT_PX = 3;
const USER_ACTIVE_MSG = 'USER_ACTIVE: The user is using the mouse or keyboard right now, ' +
    'so nothing was done. Their input wins. Wait a few seconds (the wait tool), take a ' +
    'fresh screenshot, then try again; if it keeps happening, stop and ask the user.';
const POINTER_MOVED_MSG = 'POINTER_MOVED: The pointer is not where you left it (the user ' +
    'probably moved it), so nothing was clicked. Take a fresh screenshot before acting again.';
// Tip of the arrow inside cursor.svg (32x32 viewBox).
const TIP_X = 4.5, TIP_Y = 3;

const sleep = ms => new Promise(resolve => {
    GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, () => {
        resolve();
        return GLib.SOURCE_REMOVE;
    });
});
const now = () => GLib.get_monotonic_time();
const easeInOutCubic = t => t < 0.5 ? 4 * t * t * t : 1 - (-2 * t + 2) ** 3 / 2;

export default class ClaudeDesk extends Extension {
    enable() {
        const seat = global.stage.context.get_backend().get_default_seat();
        this._ptr = seat.create_virtual_device(Clutter.InputDeviceType.POINTER_DEVICE);
        this._kbd = seat.create_virtual_device(Clutter.InputDeviceType.KEYBOARD_DEVICE);
        this._tracker = global.backend.get_cursor_tracker();
        this._idleMonitor = global.backend.get_core_idle_monitor();
        this._heldKeys = new Set();
        this._heldButtons = new Set();
        this._active = false;
        this._busy = 0;
        this._shotDir = GLib.build_filenamev([GLib.get_user_runtime_dir(), 'claude-desk']);
        GLib.mkdir_with_parents(this._shotDir, 0o700);

        this._dbus = Gio.DBusExportedObject.wrapJSObject(IFACE, this);
        this._dbus.export(Gio.DBus.session, OBJ_PATH);
        this._owner = Gio.bus_own_name(Gio.BusType.SESSION, BUS_NAME,
            Gio.BusNameOwnerFlags.REPLACE, null, null, null);
    }

    disable() {
        this._end();
        this._dbus?.unexport();
        this._dbus = null;
        if (this._owner)
            Gio.bus_unown_name(this._owner);
        this._owner = 0;
        this._ptr?.run_dispose();
        this._kbd?.run_dispose();
        this._ptr = this._kbd = null;
        this._tracker = null;
        this._idleMonitor = null;
    }

    // ---------------------------------------------------------------- overlay

    _buildOverlay(mon) {
        const root = new OverlayRoot({reactive: false, x: 0, y: 0});
        Main.layoutManager.uiGroup.add_child(root);

        // Glow: a crisp border plus wider, fainter bands fading inward.
        const border = new St.Widget({reactive: false});
        for (const [w, a] of [[38, 0.08], [22, 0.14], [11, 0.26], [3, 1.0]]) {
            border.add_child(new St.Widget({
                reactive: false, x: 0, y: 0, width: mon.width, height: mon.height,
                style: `border: ${w}px solid rgba(217, 119, 87, ${a});`,
            }));
        }
        border.set_position(mon.x, mon.y);
        root.add_child(border);
        border.ease({
            opacity: 135, duration: 1300, mode: Clutter.AnimationMode.EASE_IN_OUT_SINE,
            repeatCount: -1, autoReverse: true,
        });

        // Status pill with a Stop button, bottom-centre of the working monitor.
        const pill = new St.BoxLayout({style_class: 'claude-desk-pill', reactive: true});
        const spark = new St.Label({text: '✻', style_class: 'claude-desk-spark',
            y_align: Clutter.ActorAlign.CENTER});
        spark.set_pivot_point(0.5, 0.5);
        spark.ease({
            rotation_angle_z: 360, duration: 2400, mode: Clutter.AnimationMode.LINEAR,
            repeatCount: -1,
        });
        const status = new St.Label({text: 'Claude is working…', style_class: 'claude-desk-status',
            y_align: Clutter.ActorAlign.CENTER});
        status.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        const stop = new St.Button({label: 'Stop', style_class: 'claude-desk-stop',
            y_align: Clutter.ActorAlign.CENTER, can_focus: false});
        stop.connect('clicked', () => {
            this._stopRequested = true;
            status.text = 'Stopping…';
        });
        pill._claudePickable = true;
        pill.add_child(spark);
        pill.add_child(status);
        pill.add_child(stop);
        root.add_child(pill);
        const maxLabel = Math.floor(mon.width * 0.45);
        const placePill = () => {
            status.width = -1;
            const [, natW] = status.get_preferred_width(-1);
            if (natW > maxLabel)
                status.width = maxLabel;
        };
        const centerPill = () => {
            pill.set_position(Math.round(mon.x + (mon.width - pill.width) / 2),
                Math.round(mon.y + mon.height - pill.height - 28));
        };
        status.connect('notify::text', placePill);
        pill.connect('notify::width', centerPill);
        pill.connect('notify::height', centerPill);

        // Claude's cursor: orange arrow with a small name tag.
        const cursor = new St.Widget({reactive: false});
        const arrow = new St.Icon({
            gicon: Gio.FileIcon.new(this.dir.get_child('cursor.svg')),
            icon_size: CURSOR_SIZE, reactive: false,
        });
        const tag = new St.Label({text: 'Claude', style_class: 'claude-desk-tag',
            x: 20, y: 26, reactive: false});
        cursor.add_child(arrow);
        cursor.add_child(tag);
        cursor.set_pivot_point(0.1, 0.1);
        root.add_child(cursor);

        this._root = root;
        this._border = border;
        this._pill = pill;
        this._status = status;
        this._cursor = cursor;
        placePill();
        centerPill();
        const [px, py] = global.get_pointer();
        this._placeCursor(px, py);
    }

    _placeCursor(x, y) {
        if (!this._cursor)
            return;
        const s = St.ThemeContext.get_for_stage(global.stage).scale_factor;
        this._cursor.set_position(Math.round(x - TIP_X * s), Math.round(y - TIP_Y * s));
    }

    _ripple(x, y) {
        if (!this._root)
            return;
        const size = 44;
        const r = new St.Widget({style_class: 'claude-desk-ripple', reactive: false,
            width: size, height: size, x: x - size / 2, y: y - size / 2, opacity: 255});
        r.set_pivot_point(0.5, 0.5);
        r.set_scale(0.25, 0.25);
        this._root.insert_child_below(r, this._cursor);
        r.ease({
            scale_x: 1.5, scale_y: 1.5, opacity: 0, duration: 480,
            mode: Clutter.AnimationMode.EASE_OUT_QUAD,
            onStopped: () => r.destroy(),
        });
        this._cursor.ease({
            scale_x: 0.82, scale_y: 0.82, duration: 70, mode: Clutter.AnimationMode.EASE_OUT_QUAD,
            onComplete: () => this._cursor?.ease({scale_x: 1, scale_y: 1, duration: 140,
                mode: Clutter.AnimationMode.EASE_OUT_BACK}),
        });
    }

    _setBusy(on) {
        // While Claude is acting, the pill must not catch Claude's own clicks
        // (Claude can't see it in screenshots).
        this._busy += on ? 1 : -1;
        if (this._pill)
            this._pill.reactive = this._busy === 0;
        if (this._pill)
            this._pill.get_children().at(-1).reactive = this._busy === 0;
    }

    _end() {
        if (!this._active)
            return;
        this._active = false;
        for (const kv of this._heldKeys)
            this._kbd?.notify_keyval(now(), kv, Clutter.KeyState.RELEASED);
        this._heldKeys.clear();
        for (const b of this._heldButtons)
            this._ptr?.notify_button(now(), b, Clutter.ButtonState.RELEASED);
        this._heldButtons.clear();
        if (this._watchId)
            Gio.bus_unwatch_name(this._watchId);
        this._watchId = 0;
        if (this._trackerId)
            this._tracker.disconnect(this._trackerId);
        this._trackerId = 0;
        if (this._glideId)
            GLib.source_remove(this._glideId);
        this._glideId = 0;
        if (this._guardId)
            GLib.source_remove(this._guardId);
        this._guardId = 0;
        this._root?.destroy();
        this._root = this._border = this._pill = this._status = this._cursor = null;
    }

    // ---------------------------------------------------------- input guard

    _key(kv, state) {
        this._lastInject = now();
        this._kbd.notify_keyval(now(), kv, state);
    }

    _btn(button, state) {
        this._lastInject = now();
        this._ptr.notify_button(now(), button, state);
    }

    _motion(x, y) {
        this._lastInject = now();
        this._ptr.notify_absolute_motion(now(), x, y);
    }

    _pollUser() {
        // Keyboard or mouse: the core idle monitor resets on any input. Input
        // newer than both the session start and Claude's last injected event
        // (plus a margin for Claude's own events) came from the user.
        const idleMs = this._idleMonitor?.get_idletime() ?? Infinity;
        const lastInput = now() - idleMs * 1000;
        // Count each input once (it stays "newest" while Claude is paused).
        const after = Math.max(this._beginAt, this._lastInject + INJECT_MARGIN_MS * 1000,
            this._userInputSeen + 50 * 1000);
        if (lastInput > after) {
            this._userInputSeen = lastInput;
            this._markUser(lastInput);
        }
        // Mouse: only Claude's glides move the pointer, so any other motion is
        // the user (also catches motion masked by Claude's own events).
        if (!this._glideId) {
            const [x, y] = global.get_pointer();
            if (Math.hypot(x - this._lastSeen[0], y - this._lastSeen[1]) > DRIFT_PX)
                this._markUser();
            this._lastSeen = [x, y];
        }
    }

    _markUser(at = now()) {
        const fresh = !this._userRecent();
        this._userAt = Math.max(this._userAt, at);
        if (fresh && this._status)
            this._status.text = 'Paused: you\'re using the computer';
    }

    _userRecent(since = 0) {
        return this._userAt > since && now() - this._userAt < USER_COOLDOWN_MS * 1000;
    }

    // Throws if the user has touched the mouse/keyboard recently (or since t0).
    _checkUser(t0 = 0) {
        this._pollUser();
        if (this._userRecent() || (t0 && this._userAt > t0))
            throw new Error(USER_ACTIVE_MSG);
    }

    // Before pressing a button: the pointer must still be where Claude put it.
    _checkPointer() {
        const [x, y] = global.get_pointer();
        if (Math.hypot(x - this._expected[0], y - this._expected[1]) > DRIFT_PX) {
            this._markUser();
            throw new Error(POINTER_MOVED_MSG);
        }
    }

    _require() {
        if (!this._active)
            throw new Error('No active session; call Begin first');
    }

    // ------------------------------------------------------------- D-Bus API

    BeginAsync([monitor], invocation) {
        try {
            const monitors = Main.layoutManager.monitors;
            let index = monitor;
            if (monitor === -1) {
                index = Main.layoutManager.primaryIndex;
            } else if (monitor === -2) {
                // Auto: a monitor other than the focused window's (that is
                // usually the terminal running the harness), else the primary.
                const focus = global.display.focus_window?.get_monitor() ?? -1;
                index = Main.layoutManager.primaryIndex;
                if (monitors.length > 1 && index === focus)
                    index = monitors.findIndex((_m, i) => i !== focus);
            }
            if (index < 0 || index >= monitors.length)
                throw new Error(`No monitor ${monitor} (have ${monitors.length})`);

            this._end();
            const m = monitors[index];
            this._mon = {x: m.x, y: m.y, width: m.width, height: m.height};
            this._active = true;
            this._stopRequested = false;
            this._busy = 0;
            this._beginAt = this._lastInject = now();
            this._userAt = this._userInputSeen = 0;
            this._expected = this._lastSeen = global.get_pointer().slice(0, 2);
            this._guardId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 100, () => {
                this._pollUser();
                return GLib.SOURCE_CONTINUE;
            });
            this._buildOverlay(this._mon);

            // Don't inhibit the real cursor: while it is hidden, Mutter gives
            // no client pointer focus, so apps would get no enter/click events.
            // Claude's cursor is drawn over the real one at the same tip.
            this._trackerId = this._tracker.connect('position-invalidated', () => {
                if (!this._glideId) {
                    const [x, y] = global.get_pointer();
                    this._placeCursor(x, y);
                }
            });
            this._watchId = Gio.bus_watch_name_on_connection(Gio.DBus.session,
                invocation.get_sender(), Gio.BusNameWatcherFlags.NONE, null,
                () => this._end());

            invocation.return_value(new GLib.Variant('(iiiii)',
                [index, m.x, m.y, m.width, m.height]));
        } catch (e) {
            invocation.return_dbus_error(ERR, e.message);
        }
    }

    End() {
        this._end();
    }

    Monitors() {
        const focus = global.display.focus_window?.get_monitor() ?? -1;
        return JSON.stringify(Main.layoutManager.monitors.map((m, i) => ({
            index: i, x: m.x, y: m.y, width: m.width, height: m.height,
            scale: m.geometry_scale, primary: i === Main.layoutManager.primaryIndex,
            focused: i === focus,
        })));
    }

    SetStatus(text) {
        if (this._status)
            this._status.text = text.replace(/\s+/g, ' ').trim().slice(0, 140) || 'Claude is working…';
    }

    StopRequested() {
        return !!this._stopRequested;
    }

    GetPointer() {
        const [x, y] = global.get_pointer();
        return [x, y];
    }

    async ScreenshotAsync([withOverlay], invocation) {
        try {
            this._require();
            const {x, y, width, height} = this._mon;
            this._shotN = ((this._shotN ?? 0) + 1) % 4;
            const path = GLib.build_filenamev([this._shotDir, `shot-${this._shotN}.png`]);
            const file = Gio.File.new_for_path(path);
            const stream = file.replace(null, false, Gio.FileCreateFlags.NONE, null);
            if (!withOverlay)
                this._root.hide();
            try {
                const shooter = new Shell.Screenshot();
                await new Promise((resolve, reject) => {
                    shooter.screenshot_area(x, y, width, height, stream, (o, res) => {
                        try {
                            o.screenshot_area_finish(res);
                            resolve();
                        } catch (e) {
                            reject(e);
                        }
                    });
                });
            } finally {
                stream.close(null);
                this._root?.show();
            }
            invocation.return_value(new GLib.Variant('(s)', [path]));
        } catch (e) {
            invocation.return_dbus_error(ERR, `Screenshot failed: ${e.message}`);
        }
    }

    _glide(tx, ty) {
        const [sx, sy] = global.get_pointer();
        const dist = Math.hypot(tx - sx, ty - sy);
        const duration = Math.min(650, Math.max(160, 170 + dist * 0.33)) * 1000;
        if (this._glideId)
            GLib.source_remove(this._glideId);
        return new Promise(resolve => {
            const t0 = now();
            const step = () => {
                if (!this._active) {
                    this._glideId = 0;
                    resolve();
                    return GLib.SOURCE_REMOVE;
                }
                const t = Math.min(1, (now() - t0) / duration);
                const k = easeInOutCubic(t);
                const x = sx + (tx - sx) * k, y = sy + (ty - sy) * k;
                this._motion(x, y);
                this._placeCursor(x, y);
                if (t >= 1) {
                    this._glideId = 0;
                    resolve();
                    return GLib.SOURCE_REMOVE;
                }
                return GLib.SOURCE_CONTINUE;
            };
            this._glideId = GLib.timeout_add(GLib.PRIORITY_HIGH, 8, step);
        });
    }

    async _run(invocation, fn, guard = true) {
        try {
            this._require();
            if (guard)
                this._checkUser();
            this._setBusy(true);
            try {
                await fn();
            } finally {
                this._setBusy(false);
            }
            invocation.return_value(null);
        } catch (e) {
            invocation.return_dbus_error(ERR, e.message);
        }
    }

    MoveToAsync([x, y], invocation) {
        this._run(invocation, async () => {
            await this._glide(x, y);
            this._expected = this._lastSeen = global.get_pointer().slice(0, 2);
        });
    }

    _pressMods(mods, state) {
        const list = state === Clutter.KeyState.PRESSED ? mods : [...mods].reverse();
        for (const kv of list) {
            this._key(kv, state);
            if (state === Clutter.KeyState.PRESSED)
                this._heldKeys.add(kv);
            else
                this._heldKeys.delete(kv);
        }
    }

    ClickAsync([button, count, mods], invocation) {
        this._run(invocation, async () => {
            this._checkPointer();
            const [x, y] = global.get_pointer();
            this._pressMods(mods, Clutter.KeyState.PRESSED);
            if (mods.length)
                await sleep(30);
            for (let i = 0; i < Math.max(1, count); i++) {
                if (i === 0)
                    this._ripple(x, y);
                this._btn(button, Clutter.ButtonState.PRESSED);
                await sleep(45);
                this._btn(button, Clutter.ButtonState.RELEASED);
                if (i < count - 1)
                    await sleep(70);
            }
            if (mods.length)
                await sleep(30);
            this._pressMods(mods, Clutter.KeyState.RELEASED);
        });
    }

    ButtonAsync([button, pressed], invocation) {
        this._run(invocation, async () => {
            if (pressed) {
                this._checkPointer();
                const [x, y] = global.get_pointer();
                this._ripple(x, y);
                this._heldButtons.add(button);
            } else {
                this._heldButtons.delete(button);
            }
            this._btn(button, pressed ? Clutter.ButtonState.PRESSED : Clutter.ButtonState.RELEASED);
            await sleep(30);
        }, pressed); // releasing is always allowed
    }

    ScrollAsync([direction, amount, mods], invocation) {
        this._run(invocation, async () => {
            const dir = {
                up: Clutter.ScrollDirection.UP, down: Clutter.ScrollDirection.DOWN,
                left: Clutter.ScrollDirection.LEFT, right: Clutter.ScrollDirection.RIGHT,
            }[direction];
            if (dir === undefined)
                throw new Error(`Bad scroll direction ${direction}`);
            this._checkPointer();
            const t0 = now();
            this._pressMods(mods, Clutter.KeyState.PRESSED);
            try {
            for (let i = 0; i < Math.max(1, amount); i++) {
                this._checkUser(t0);
                this._lastInject = now();
                this._ptr.notify_discrete_scroll(now(), dir, Clutter.ScrollSource.WHEEL);
                await sleep(35);
            }
            } finally {
                this._pressMods(mods, Clutter.KeyState.RELEASED);
            }
        });
    }

    KeysAsync([keyvals, repeat], invocation) {
        this._run(invocation, async () => {
            const t0 = now();
            for (let r = 0; r < Math.max(1, repeat); r++) {
                if (r > 0)
                    this._checkUser(t0);
                for (const kv of keyvals) {
                    this._key(kv, Clutter.KeyState.PRESSED);
                    await sleep(12);
                }
                await sleep(25);
                for (const kv of [...keyvals].reverse()) {
                    this._key(kv, Clutter.KeyState.RELEASED);
                    await sleep(12);
                }
                await sleep(30);
            }
        });
    }

    HoldKeysAsync([keyvals, pressed], invocation) {
        this._run(invocation, async () => {
            this._pressMods(keyvals, pressed ? Clutter.KeyState.PRESSED : Clutter.KeyState.RELEASED);
            await sleep(20);
        }, pressed); // releasing is always allowed
    }

    TypeAsync([text], invocation) {
        this._run(invocation, async () => {
            // ASCII goes out as real key events (works everywhere, terminals
            // included). Other characters are committed through the input
            // method when a text field has IM focus, like the on-screen
            // keyboard does; otherwise they are sent as keyvals too.
            let pending = '';
            const flush = () => {
                if (pending)
                    Main.inputMethod.commit(pending);
                pending = '';
            };
            const t0 = now();
            for (const ch of text) {
                this._checkUser(t0);
                const cp = ch.codePointAt(0);
                if (cp > 0x7e && Main.inputMethod.currentFocus) {
                    pending += ch;
                    continue;
                }
                flush();
                let kv;
                if (ch === '\n')
                    kv = Clutter.KEY_Return;
                else if (ch === '\t')
                    kv = Clutter.KEY_Tab;
                else
                    kv = Clutter.unicode_to_keysym(cp);
                this._key(kv, Clutter.KeyState.PRESSED);
                await sleep(4);
                this._key(kv, Clutter.KeyState.RELEASED);
                await sleep(ch === '\n' ? 40 : 6);
            }
            flush();
        });
    }
}
