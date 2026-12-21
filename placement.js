// SPDX-License-Identifier: GPL-2.0-or-later
//
// Following each normal window from creation until it is placed. A new
// window goes to the first layout expecting it (see layouts.js), or else
// takes the next free slot of the first passive rule matching its app name.
// Once its first frame is drawn it is moved into its slot and held there for
// guardMs, put back each time the app or Mutter moves it.

import GLib from 'gi://GLib';
import Meta from 'gi://Meta';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {applySlot, describeTarget, inPlace} from './geometry.js';
import {TAG, describeItem} from './util.js';

const FIRST_FRAME_WAIT_MS = 1000;   // fallback if first-frame never arrives
const ACTOR_POLL_MS = 50;
const ACTOR_POLL_MAX = 40;
const MAX_REAPPLY = 12;             // give up rather than fight forever

// Apps known not to stay where they are put when they run natively on
// Wayland. Placing one that is a Wayland client logs a warning each time and
// shows a notification once per app per login. Add an app only after it has
// been seen to misbehave.
const WAYLAND_QUIRKS = [
    {
        re: /^(code|com\.microsoft\.VSCode)$/i,
        app: 'VS Code',
        problem: 'its windows jump to another position when clicked',
        fix: 'Quit every VS Code window, then start it with --ozone-platform=x11 ' +
             '(README, Known limitations).',
    },
];

// The shell keeps this module loaded until logout, so this lasts the login.
const quirksWarned = new Set();

function removeSource(obj, key) {
    if (obj[key]) {
        GLib.source_remove(obj[key]);
        obj[key] = 0;
    }
}

// How a window is named in the log: app name and title, so that two windows
// of one app can be told apart.
function windowName(win) {
    return `${win.get_wm_class()} "${win.get_title() ?? ''}"`;
}

export class Placement {
    constructor(ext) {
        this._ext = ext;
        this._tracked = new Map();   // MetaWindow -> window state
        this._resetSlots();
        this._displayIds = [
            global.display.connect('window-created', (_d, win) => this._track(win, false)),
            // The user grabbed the window to move/resize it: stop holding it.
            global.display.connect('grab-op-begin', (_d, win) => {
                const st = win ? this._tracked.get(win) : null;
                if (st)
                    this._endGuard(st, true);
            }),
        ];
    }

    destroy() {
        for (const id of this._displayIds)
            global.display.disconnect(id);
        for (const st of this._tracked.values())
            this._forget(st);
        this._tracked.clear();
    }

    // The window's state, if Locus is tracking it.
    get(win) {
        return this._tracked.get(win);
    }

    // The config has been reloaded: windows placed by the old rules are let
    // go, so that applyRulesToOpenWindows can give them to the new rules.
    reload() {
        for (const st of [...this._tracked.values()]) {
            if (st.state === 'rule')
                this._drop(st);
        }
        this._resetSlots();
    }

    // Run the passive rules over windows Locus isn't tracking: ones it
    // dropped (no rule matched, released, or a rule window on reload) and
    // ones opened before it was enabled. Claimed windows, and windows
    // waiting for a layout's title, are tracked, so they are left alone.
    // Oldest first, so slots fill in the order the windows were opened.
    applyRulesToOpenWindows() {
        const wins = global.display.list_all_windows()
            .filter(w => !this._tracked.has(w))
            .sort((a, b) => a.get_stable_sequence() - b.get_stable_sequence());
        let placed = 0;
        for (const win of wins) {
            if (this._track(win, true)?.state === 'rule')
                placed++;
        }
        if (placed > 0)
            this._ext.log(`rules applied to ${placed} open window${placed === 1 ? '' : 's'}`);
    }

    // A layout's expectations changed: windows held back for a title may
    // now match another expectation, or fall through to the passive rules.
    reconsiderWaiting() {
        for (const st of [...this._tracked.values()]) {
            if (st.state === 'waiting')
                this._consider(st);
        }
    }

    // Stop managing the window and leave it where it is.
    release(win) {
        const st = this._tracked.get(win);
        if (st)
            this._drop(st);
    }

    _resetSlots() {
        this._slots = this._ext.config.rules.map(r => new Array(r.slots.length).fill(null));
    }

    // existing: the window was already open (see applyRulesToOpenWindows).
    // Returns the window state, or null for a window Locus never handles.
    _track(win, existing) {
        if (win.get_window_type() !== Meta.WindowType.NORMAL)
            return null;

        const st = {
            win,
            existing,
            winIds: [],     // live until the window goes away
            guardIds: [],   // live only while guarding
            titleId: 0,     // live only while waiting for a title
            actor: null,
            actorIds: [],   // live only while waiting for the first frame
            pollId: 0,
            pollCount: 0,
            timeoutId: 0,
            idleId: 0,
            state: 'new',   // new | waiting (for a title) | rule | claimed
            ruleIdx: -1,
            slotIdx: -1,
            slot: null,
            inst: null,
            item: null,
            claimedAt: 0,
            count: 0,
            guarding: false,
            started: false,
        };
        this._tracked.set(win, st);
        st.winIds.push(win.connect('unmanaged', () => this._onUnmanaged(st)));
        // On Wayland the app_id can arrive after the window is created.
        st.winIds.push(win.connect('notify::wm-class', () => {
            if (st.state === 'new' || st.state === 'waiting')
                this._consider(st);
        }));
        this._consider(st);
        return st;
    }

    _consider(st) {
        const cls = st.win.get_wm_class() ?? '';
        if (!cls)
            return;   // notify::wm-class brings it back here

        // Layout expectations first. A window that was already open can't be
        // the one a launch is waiting for.
        const title = st.win.get_title() ?? '';
        const found = st.existing ? null : this._ext.layouts.match(cls, title);
        if (found?.exp) {
            this._claim(st, found.exp);
            return;
        }
        // The title often arrives after the app name, or changes after the
        // first frame. Hold the window until the expectation is met or
        // cancelled (claimMs at most).
        if (found?.titleWait) {
            if (st.state !== 'waiting') {
                st.state = 'waiting';
                st.titleId = st.win.connect('notify::title', () => {
                    if (st.state === 'waiting')
                        this._consider(st);
                });
                this._ext.log(`${cls} "${title}": waiting for a title a layout expects`);
            }
            return;
        }
        this._stopTitleWait(st);

        const {rules} = this._ext.config;
        for (let i = 0; i < rules.length; i++) {
            if (!rules[i].re.test(cls))
                continue;
            const free = this._slots[i].indexOf(null);
            if (free < 0) {
                this._ext.log(`${cls}: all slots for "${rules[i].match}" in use; leaving it alone`);
                this._drop(st);
                return;
            }
            this._slots[i][free] = st.win;
            st.state = 'rule';
            st.ruleIdx = i;
            st.slotIdx = free;
            st.slot = rules[i].slots[free];
            this._ext.log(`${cls}: rule "${rules[i].match}" slot ${free}` +
                (st.existing ? ' (already open)' : ''));
            if (st.existing)
                this._startGuard(st);   // its first frame is long past
            else
                this._waitForFirstFrame(st);
            return;
        }
        if (!st.existing)   // a sweep would log every window on the desktop
            this._ext.log(`${cls}: no rule`);
        this._drop(st);
    }

    _claim(st, exp) {
        const {inst, item} = exp;
        this._stopTitleWait(st);
        st.state = 'claimed';
        st.claimedAt = GLib.get_monotonic_time();
        st.inst = inst;
        st.item = item;
        st.slot = item.slot;
        this._ext.log(`${windowName(st.win)}: claimed by ${inst.id} (${describeItem(item)})`);
        this._ext.layouts.claimed(st, exp);
        if (st.slot)
            this._waitForFirstFrame(st);
    }

    _stopTitleWait(st) {
        if (st.titleId) {
            st.win.disconnect(st.titleId);
            st.titleId = 0;
        }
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
        st.actorIds = [
            actor.connect('first-frame', () => this._startGuard(st)),
            // A window that closes before its first frame can take its actor
            // with it; there is nothing left to disconnect from then.
            actor.connect('destroy', () => {
                st.actor = null;
                st.actorIds = [];
            }),
        ];
        // In case the first frame was already drawn before we connected.
        st.timeoutId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, FIRST_FRAME_WAIT_MS, () => {
            st.timeoutId = 0;
            this._startGuard(st);
            return GLib.SOURCE_REMOVE;
        });
    }

    _startGuard(st) {
        if (st.started)
            return;
        st.started = true;
        this._disconnectActor(st);
        removeSource(st, 'timeoutId');
        removeSource(st, 'pollId');

        // Some apps pick their own workspace once mapped; put it back.
        if (st.state === 'claimed')
            this._ext.layouts.toWorkspace(st);
        if (st.slot.sticky && !st.win.is_on_all_workspaces())
            st.win.stick();

        st.guarding = true;
        const check = () => this._queueCheck(st);
        st.guardIds.push(st.win.connect('position-changed', check));
        st.guardIds.push(st.win.connect('size-changed', check));
        applySlot(st.win, st.slot);
        this._armGuardTimer(st);
        this._warnIfQuirky(st);
    }

    // A known-quirky app placed while running natively on Wayland: Locus
    // will put it in its slot, but it won't stay there, so say why.
    _warnIfQuirky(st) {
        const q = WAYLAND_QUIRKS.find(x => x.re.test(st.win.get_wm_class() ?? ''));
        if (!q || st.win.get_client_type() !== Meta.WindowClientType.WAYLAND)
            return;
        const why = `${q.app} is running natively on Wayland, so ${q.problem}.`;
        console.warn(`${TAG} ${windowName(st.win)}: ${why} ${q.fix}`);
        if (quirksWarned.has(q.app))
            return;
        quirksWarned.add(q.app);
        Main.notify(`Locus: ${q.app} won't stay in place`, `${why} ${q.fix}`);
    }

    _armGuardTimer(st) {
        st.timeoutId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, this._ext.config.guardMs, () => {
            st.timeoutId = 0;
            this._guardExpired(st);
            return GLib.SOURCE_REMOVE;
        });
    }

    _queueCheck(st) {
        if (!st.guarding || st.idleId)
            return;
        st.idleId = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
            st.idleId = 0;
            if (st.guarding && !inPlace(st.win, st.slot))
                this._reapply(st, 'moved away');
            return GLib.SOURCE_REMOVE;
        });
    }

    // Put the window back, or give up once MAX_REAPPLY is spent.
    // Returns false when it gave up.
    _reapply(st, why) {
        if (st.count++ < MAX_REAPPLY) {
            this._ext.log(`${windowName(st.win)}: ${why}, re-applying (${st.count})`);
            applySlot(st.win, st.slot);
            return true;
        }
        this._ext.log(`${windowName(st.win)}: giving up after ${MAX_REAPPLY} tries`);
        this._endGuard(st);
        return false;
    }

    // The guard's time is up. A move in the same main-loop pass queues an
    // idle check that a ready timer always beats, so check here before
    // letting go; if the window was moved, put it back and guard again.
    _guardExpired(st) {
        if (!st.guarding)
            return;
        removeSource(st, 'idleId');
        if (inPlace(st.win, st.slot)) {
            this._endGuard(st);
            return;
        }
        if (this._reapply(st, 'moved away at the end of the guard'))
            this._armGuardTimer(st);
    }

    // byUser: the user grabbed the window, so where it is now is their choice.
    _endGuard(st, byUser = false) {
        if (!st.guarding)
            return;
        st.guarding = false;
        for (const id of st.guardIds)
            st.win.disconnect(id);
        st.guardIds = [];
        removeSource(st, 'idleId');
        removeSource(st, 'timeoutId');
        const r = st.win.get_frame_rect();
        const at = `${r.x},${r.y} ${r.width}x${r.height}`;
        const name = windowName(st.win);
        if (byUser)
            this._ext.log(`${name}: grabbed by the user at ${at}; no longer holding it`);
        else if (inPlace(st.win, st.slot))
            this._ext.log(`${name}: settled at ${at}`);
        else
            console.warn(`${TAG} ${name}: ended out of place at ${at}; wanted ${describeTarget(st.win, st.slot)}`);
    }

    _onUnmanaged(st) {
        if (st.state === 'rule' && this._slots[st.ruleIdx][st.slotIdx] === st.win)
            this._slots[st.ruleIdx][st.slotIdx] = null;
        const name = windowName(st.win);
        this._drop(st);
        if (st.state === 'claimed')
            this._ext.layouts.windowGone(st, name);
    }

    _drop(st) {
        this._forget(st);
        this._tracked.delete(st.win);
    }

    _forget(st) {
        for (const id of [...st.winIds, ...st.guardIds])
            st.win.disconnect(id);
        st.winIds = [];
        st.guardIds = [];
        st.guarding = false;
        this._stopTitleWait(st);
        this._disconnectActor(st);
        for (const key of ['pollId', 'timeoutId', 'idleId'])
            removeSource(st, key);
    }

    _disconnectActor(st) {
        for (const id of st.actorIds)
            st.actor.disconnect(id);
        st.actor = null;
        st.actorIds = [];
    }
}
