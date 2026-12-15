// Place Windows — opens chosen apps at fixed geometry, then holds them there
// for a few seconds while the app and Mutter finish settling.
//
// Rules are read from ~/.config/place-windows/rules.json on enable().
//
// A slot is either:
//   monitor-relative — has "monitor": "left" | "centre" | "right" or a number
//     (0 = leftmost). x/y/width/height are pixels or "NN%" of that monitor's
//     work area (the part not taken by the top bar or dock), measured from
//     its top-left. width/height default to "100%", x/y to 0.
//   absolute — no "monitor"; x/y/width/height are logical pixels in the
//     global layout (Settings → Displays; origin top-left of the whole area).
// Either kind may use "maximize": true instead of a size.
//
// Reload rules without logging out:
//   gnome-extensions disable place-windows@local && gnome-extensions enable place-windows@local

import GLib from 'gi://GLib';
import Meta from 'gi://Meta';
import Mtk from 'gi://Mtk';
import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';

const TAG = '[place-windows]';
const DEFAULT_GUARD_MS = 4000;   // how long to hold a new window in place
const FIRST_FRAME_WAIT_MS = 1000; // fallback if first-frame never arrives
const ACTOR_POLL_MS = 50;
const ACTOR_POLL_MAX = 40;
const MAX_REAPPLY = 12;          // give up rather than fight forever
const TOLERANCE = 2;             // px slack when comparing geometry

// GNOME 46–48: maximize()/unmaximize() take Meta.MaximizeFlags and
// get_maximized() returns flags. GNOME 49+ removed get_maximized() and the
// flags argument, and added is_maximized().
const LEGACY_MAXIMIZE = typeof Meta.Window.prototype.get_maximized === 'function';

function isMaximized(win) {
    return LEGACY_MAXIMIZE
        ? win.get_maximized() === Meta.MaximizeFlags.BOTH
        : win.is_maximized();
}

function isAnyMaximized(win) {
    return LEGACY_MAXIMIZE ? win.get_maximized() !== 0 : win.is_maximized();
}

function maximize(win) {
    if (LEGACY_MAXIMIZE)
        win.maximize(Meta.MaximizeFlags.BOTH);
    else
        win.maximize();
}

// 1280 → 1280; "50%" of 2560 → 1280.
function resolveLength(v, total) {
    if (typeof v === 'string' && v.trim().endsWith('%'))
        return Math.round(parseFloat(v) * total / 100);
    return Number(v) || 0;
}

function unmaximize(win) {
    if (LEGACY_MAXIMIZE)
        win.unmaximize(Meta.MaximizeFlags.BOTH);
    else
        win.unmaximize();
}

export default class PlaceWindows extends Extension {
    enable() {
        this._config = this._loadConfig();
        this._slots = this._config.rules.map(r => new Array(r.slots.length).fill(null));
        this._tracked = new Map(); // MetaWindow -> state
        this._displayIds = [
            global.display.connect('window-created', (_d, win) => this._onWindowCreated(win)),
            // The user grabbed the window to move/resize it: stop holding it.
            global.display.connect('grab-op-begin', (_d, win) => {
                const st = win ? this._tracked.get(win) : null;
                if (st)
                    this._endGuard(st);
            }),
        ];
    }

    disable() {
        for (const id of this._displayIds ?? [])
            global.display.disconnect(id);
        this._displayIds = null;
        for (const st of this._tracked?.values() ?? [])
            this._forget(st);
        this._tracked = null;
        this._slots = null;
        this._config = null;
    }

    // ---- configuration -------------------------------------------------

    _loadConfig() {
        const path = GLib.build_filenamev(
            [GLib.get_user_config_dir(), 'place-windows', 'rules.json']);
        let parsed;
        try {
            const [, bytes] = GLib.file_get_contents(path);
            parsed = JSON.parse(new TextDecoder().decode(bytes));
        } catch (e) {
            console.error(`${TAG} cannot read ${path}: ${e.message}`);
            return {guardMs: DEFAULT_GUARD_MS, log: false, rules: []};
        }
        const rules = [];
        for (const r of parsed.rules ?? []) {
            try {
                rules.push({match: r.match, re: new RegExp(r.match, 'i'), slots: r.slots ?? []});
            } catch (e) {
                console.error(`${TAG} bad match pattern "${r.match}": ${e.message}`);
            }
        }
        return {
            guardMs: Number(parsed.guardMs) || DEFAULT_GUARD_MS,
            log: !!parsed.log,
            rules,
        };
    }

    _log(msg) {
        if (this._config?.log)
            console.log(`${TAG} ${msg}`);
    }

    // ---- window lifecycle ----------------------------------------------

    _onWindowCreated(win) {
        if (win.get_window_type() !== Meta.WindowType.NORMAL)
            return;

        const st = {
            win,
            winIds: [],     // live until the window goes away
            guardIds: [],   // live only while guarding
            actor: null,
            actorId: 0,
            pollId: 0,
            pollCount: 0,
            timeoutId: 0,
            idleId: 0,
            ruleIdx: -1,
            slotIdx: -1,
            slot: null,
            count: 0,
            guarding: false,
            started: false,
        };
        this._tracked.set(win, st);
        st.winIds.push(win.connect('unmanaged', () => this._onUnmanaged(st)));

        if (win.get_wm_class()) {
            this._consider(st);
        } else {
            // On Wayland the app_id can arrive after the window is created.
            st.winIds.push(win.connect('notify::wm-class', () => {
                if (st.ruleIdx < 0 && win.get_wm_class())
                    this._consider(st);
            }));
        }
    }

    _consider(st) {
        const cls = st.win.get_wm_class() ?? '';
        const {rules} = this._config;
        for (let i = 0; i < rules.length; i++) {
            if (!rules[i].re.test(cls))
                continue;
            const free = this._slots[i].indexOf(null);
            if (free < 0) {
                this._log(`${cls}: all slots for "${rules[i].match}" in use; leaving it alone`);
                this._drop(st);
                return;
            }
            this._slots[i][free] = st.win;
            st.ruleIdx = i;
            st.slotIdx = free;
            st.slot = rules[i].slots[free];
            this._log(`${cls}: rule "${rules[i].match}" slot ${free}`);
            this._waitForFirstFrame(st);
            return;
        }
        this._log(`${cls}: no rule`);
        this._drop(st);
    }

    _waitForFirstFrame(st) {
        const actor = st.win.get_compositor_private();
        if (!actor) {
            if (st.pollCount++ >= ACTOR_POLL_MAX) {
                this._startGuard(st);
                return;
            }
            st.pollId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, ACTOR_POLL_MS, () => {
                st.pollId = 0;
                this._waitForFirstFrame(st);
                return GLib.SOURCE_REMOVE;
            });
            return;
        }
        st.actor = actor;
        st.actorId = actor.connect('first-frame', () => this._startGuard(st));
        // In case the first frame was already drawn before we connected.
        st.timeoutId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, FIRST_FRAME_WAIT_MS, () => {
            st.timeoutId = 0;
            this._startGuard(st);
            return GLib.SOURCE_REMOVE;
        });
    }

    // ---- holding the window in place -----------------------------------

    _startGuard(st) {
        if (st.started)
            return;
        st.started = true;
        this._disconnectActor(st);
        this._removeSource(st, 'timeoutId');
        this._removeSource(st, 'pollId');

        st.guarding = true;
        const check = () => this._queueCheck(st);
        st.guardIds.push(st.win.connect('position-changed', check));
        st.guardIds.push(st.win.connect('size-changed', check));

        this._apply(st);

        st.timeoutId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, this._config.guardMs, () => {
            st.timeoutId = 0;
            this._endGuard(st);
            return GLib.SOURCE_REMOVE;
        });
    }

    _queueCheck(st) {
        if (!st.guarding || st.idleId)
            return;
        st.idleId = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
            st.idleId = 0;
            if (st.guarding && !this._inPlace(st)) {
                if (st.count++ < MAX_REAPPLY) {
                    this._log(`${st.win.get_wm_class()}: moved away, re-applying (${st.count})`);
                    this._apply(st);
                } else {
                    this._log(`${st.win.get_wm_class()}: giving up after ${MAX_REAPPLY} tries`);
                    this._endGuard(st);
                }
            }
            return GLib.SOURCE_REMOVE;
        });
    }

    _endGuard(st) {
        if (!st.guarding)
            return;
        st.guarding = false;
        for (const id of st.guardIds)
            st.win.disconnect(id);
        st.guardIds = [];
        this._removeSource(st, 'idleId');
        this._removeSource(st, 'timeoutId');
        const r = st.win.get_frame_rect();
        this._log(`${st.win.get_wm_class()}: settled at ${r.x},${r.y} ${r.width}x${r.height}`);
    }

    // ---- geometry ------------------------------------------------------

    _monitorFor(slot) {
        if (slot.monitor === undefined) {
            return global.display.get_monitor_index_for_rect(
                new Mtk.Rectangle({x: slot.x, y: slot.y, width: 1, height: 1}));
        }
        const d = global.display;
        const order = Array.from({length: d.get_n_monitors()}, (_, i) => i)
            .sort((a, b) => d.get_monitor_geometry(a).x - d.get_monitor_geometry(b).x);
        const last = order.length - 1;
        const names = {left: 0, centre: Math.floor(last / 2), center: Math.floor(last / 2), right: last};
        const pos = typeof slot.monitor === 'string'
            ? names[slot.monitor.toLowerCase()] ?? 0
            : Number(slot.monitor) || 0;
        return order[Math.max(0, Math.min(pos, last))];
    }

    // Resolve the slot to global pixels, clamped to the monitor's work area
    // so a slot that overlaps the top bar or dock doesn't trigger an endless
    // fight with Mutter's constraints.
    _target(st) {
        const {win, slot} = st;
        const wa = win.get_work_area_for_monitor(this._monitorFor(slot));
        let x, y, w, h;
        if (slot.monitor === undefined) {
            ({x, y, width: w, height: h} = slot);
        } else {
            x = wa.x + resolveLength(slot.x ?? 0, wa.width);
            y = wa.y + resolveLength(slot.y ?? 0, wa.height);
            w = resolveLength(slot.width ?? '100%', wa.width);
            h = resolveLength(slot.height ?? '100%', wa.height);
        }
        x = Math.max(x, wa.x);
        y = Math.max(y, wa.y);
        return {
            x,
            y,
            width: Math.min(w, wa.x + wa.width - x),
            height: Math.min(h, wa.y + wa.height - y),
        };
    }

    _inPlace(st) {
        const {win, slot} = st;
        if (slot.maximize)
            return isMaximized(win) && win.get_monitor() === this._monitorFor(slot);
        if (isAnyMaximized(win) || win.is_fullscreen())
            return false;
        const r = win.get_frame_rect();
        const t = this._target(st);
        return Math.abs(r.x - t.x) <= TOLERANCE &&
               Math.abs(r.y - t.y) <= TOLERANCE &&
               Math.abs(r.width - t.width) <= TOLERANCE &&
               Math.abs(r.height - t.height) <= TOLERANCE;
    }

    _apply(st) {
        const {win, slot} = st;
        if (win.is_fullscreen())
            win.unmake_fullscreen();

        if (slot.maximize) {
            const mon = this._monitorFor(slot);
            if (win.get_monitor() !== mon)
                win.move_to_monitor(mon);
            if (!isMaximized(win))
                maximize(win);
            return;
        }

        if (isAnyMaximized(win))
            unmaximize(win);
        const r = win.get_frame_rect();
        const t = this._target(st);
        const sizeOk = Math.abs(r.width - t.width) <= TOLERANCE &&
                       Math.abs(r.height - t.height) <= TOLERANCE;
        // A pure move needs no client round-trip, so it can't be undone by a
        // late configure ack; only resize when the size is actually wrong.
        if (sizeOk)
            win.move_frame(false, t.x, t.y);
        else
            win.move_resize_frame(false, t.x, t.y, t.width, t.height);
    }

    // ---- cleanup -------------------------------------------------------

    _onUnmanaged(st) {
        if (st.ruleIdx >= 0 && this._slots?.[st.ruleIdx]?.[st.slotIdx] === st.win)
            this._slots[st.ruleIdx][st.slotIdx] = null;
        this._drop(st);
    }

    _drop(st) {
        this._forget(st);
        this._tracked?.delete(st.win);
    }

    _forget(st) {
        for (const id of [...st.winIds, ...st.guardIds])
            st.win.disconnect(id);
        st.winIds = [];
        st.guardIds = [];
        st.guarding = false;
        this._disconnectActor(st);
        for (const key of ['pollId', 'timeoutId', 'idleId'])
            this._removeSource(st, key);
    }

    _disconnectActor(st) {
        if (st.actor && st.actorId) {
            try {
                st.actor.disconnect(st.actorId);
            } catch {
                // actor already destroyed
            }
        }
        st.actor = null;
        st.actorId = 0;
    }

    _removeSource(st, key) {
        if (st[key]) {
            GLib.source_remove(st[key]);
            st[key] = 0;
        }
    }
}
