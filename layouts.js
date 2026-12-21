// SPDX-License-Identifier: GPL-2.0-or-later
//
// Running layouts. Launching one starts each item's app on one workspace and
// records an expectation per item; the next matching window claims the
// oldest matching expectation (see placement.js), moves to the layout's
// workspace and goes into the item's slot. Windows are never matched by
// process ID: Firefox, Chrome, Thunderbird and GtkApplication apps hand a new
// launch to the copy already running, so the PID never matches. A claimed
// window that goes within claimMs of its claim is taken for a splash screen,
// and the item waits claimMs again for the next window.

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
// GioUnix, not Gio: GLib 2.86 (GNOME 49) warns on Gio.DesktopAppInfo; GioUnix
// has it from GLib 2.80 (GNOME 46).
import GioUnix from 'gi://GioUnix';
import Meta from 'gi://Meta';

import {TAG, describeItem, expandHome} from './util.js';

export class Layouts {
    constructor(ext) {
        this._ext = ext;
        this._instances = new Map();   // instance id -> running layout
        this._expectations = [];       // {inst, item}, oldest first
        this._launchQueue = [];        // instances waiting for a new workspace
        this._launchBusy = null;       // instance holding the new workspace
        this._seq = 0;
    }

    destroy() {
        for (const inst of this._instances.values())
            this._removeExpiry(inst);
        this._instances.clear();
    }

    // Running instances, oldest first.
    get instances() {
        return [...this._instances.values()];
    }

    isRunning(inst) {
        return this._instances.get(inst.id) === inst;
    }

    launch(name) {
        const layout = this._ext.config.layouts.get(name);
        if (!layout)
            throw new Error(`no layout named "${name}"`);
        const inst = {
            id: `${name}-${++this._seq}`,
            layout,
            workspace: null,
            windows: new Set(),
            pending: 0,
            expiryId: 0,
            queued: false,
            closing: false,
        };
        this._instances.set(inst.id, inst);
        // Two launches onto "new" must not pick the same empty workspace,
        // and with dynamic workspaces an empty one that is neither last nor
        // active gets removed. So each waits until the previous one has a
        // window on its workspace (or gives up).
        if (layout.workspace === 'new' && this._launchBusy) {
            inst.queued = true;
            this._launchQueue.push(inst);
            this._ext.log(`${inst.id}: queued behind ${this._launchBusy.id}`);
        } else {
            this._start(inst);
        }
        return inst.id;
    }

    // The oldest expectation this window fits: {exp}, or {titleWait: true}
    // when one would fit but for a title that hasn't arrived yet, or null.
    match(cls, title) {
        let titleWait = false;
        for (const exp of this._expectations) {
            if (!exp.item.re.test(cls))
                continue;
            if (exp.item.titleRe && !exp.item.titleRe.test(title)) {
                titleWait = true;
                continue;
            }
            return {exp};
        }
        return titleWait ? {titleWait} : null;
    }

    // Placement has given the window to exp's instance.
    claimed(st, exp) {
        const {inst} = exp;
        this._expectations = this._expectations.filter(x => x !== exp);
        inst.pending--;
        inst.windows.add(st.win);
        this.toWorkspace(st);
        if (inst.pending === 0)
            this._removeExpiry(inst);
        if (inst.windows.size === 1)
            this._freeLaunchSlot(inst);
    }

    toWorkspace(st) {
        const {win, inst} = st;
        if (!inst.workspace || win.is_on_all_workspaces())
            return;
        if (!this._workspaceAlive(inst.workspace)) {
            this._ext.log(`${win.get_wm_class()}: workspace of ${inst.id} is gone; leaving it where it is`);
            return;
        }
        if (win.get_workspace() !== inst.workspace)
            win.change_workspace(inst.workspace);
    }

    // A claimed window has gone. One that went within claimMs of being
    // claimed was most likely a splash screen: Oxygen XML's is a normal
    // window of the app's own class and title, and the real window follows
    // it. Its item waits for the next matching window, claimMs again.
    windowGone(st, name) {
        const {inst, item} = st;
        inst.windows.delete(st.win);
        const splash = !inst.closing && this.isRunning(inst) &&
            GLib.get_monotonic_time() - st.claimedAt < this._ext.config.claimMs * 1000;
        if (splash) {
            this._expectations.push({inst, item});
            inst.pending++;
            this._armExpiry(inst);
            this._ext.log(`${name}: closed soon after it was claimed (a splash screen?); ` +
                `waiting for another window for ${describeItem(item)}`);
            return;
        }
        if (inst.windows.size === 0 && inst.pending === 0)
            this._endInstance(inst, 'all its windows closed');
    }

    // Ask every window the instance claimed to close: editors may prompt
    // about unsaved work, terminals end whatever runs in them. Only claimed
    // windows: a window the app reused, or one opened by hand, is not closed.
    // With `only`, just those of them (the ones a confirmation listed).
    // The instance ends when its last window has gone.
    close(arg, only = null) {
        const inst = this._resolve(arg);
        const wins = [...inst.windows].filter(w => !only || only.has(w));
        this._cancelExpectations(inst);
        if (inst.queued || wins.length === 0) {
            this._endInstance(inst, 'closed');
            return;
        }
        inst.closing = true;   // windows going now are not splash screens
        const time = global.display.get_current_time_roundtrip();
        for (const win of wins)
            win.delete(time);
        this._ext.log(`${inst.id}: asked ${wins.length} window(s) to close`);
    }

    // Stop managing the instance's windows and leave them open.
    release(arg) {
        const inst = this._resolve(arg);
        for (const win of inst.windows)
            this._ext.placement.release(win);
        inst.windows.clear();
        this._endInstance(inst, 'released');
    }

    // [instance, layout, workspace number from 1 or 0 if none, windows,
    // windows still expected]
    summary(inst) {
        return [
            inst.id,
            inst.layout.name,
            inst.workspace && this._workspaceAlive(inst.workspace) ? inst.workspace.index() + 1 : 0,
            inst.windows.size,
            inst.queued ? inst.layout.items.length : inst.pending,
        ];
    }

    _start(inst) {
        inst.queued = false;
        const time = global.display.get_current_time_roundtrip();
        const ws = this._pickWorkspace(inst.layout.workspace, time);
        inst.workspace = ws;
        if (inst.layout.workspace === 'new')
            this._launchBusy = inst;
        if (inst.layout.activate && ws !== global.workspace_manager.get_active_workspace())
            ws.activate(time);

        for (const item of inst.layout.items) {
            const exp = {inst, item};
            this._expectations.push(exp);
            inst.pending++;
            try {
                this._launchItem(item, ws, time);
            } catch (e) {
                console.error(`${TAG} ${inst.id}: cannot launch ${describeItem(item)}: ${e.message}`);
                this._expectations = this._expectations.filter(x => x !== exp);
                inst.pending--;
            }
        }
        if (inst.pending === 0) {
            this._endInstance(inst, 'nothing could be launched');
            return;
        }
        this._armExpiry(inst);
        this._ext.log(`${inst.id}: launched ${inst.pending} item(s) on workspace ${ws.index() + 1}`);
    }

    // Give the instance's pending items claimMs (from now) to show a window.
    _armExpiry(inst) {
        this._removeExpiry(inst);
        inst.expiryId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, this._ext.config.claimMs, () => {
            inst.expiryId = 0;
            this._expire(inst);
            return GLib.SOURCE_REMOVE;
        });
    }

    _removeExpiry(inst) {
        if (inst.expiryId) {
            GLib.source_remove(inst.expiryId);
            inst.expiryId = 0;
        }
    }

    _launchItem(item, ws, time) {
        const ctx = global.create_app_launch_context(time, ws.index());
        let info;
        if (item.app) {
            info = GioUnix.DesktopAppInfo.new(item.app);
            if (!info)
                throw new Error(`no application ${item.app}`);
        } else {
            // A desktop-entry command line: quoted, with % doubled.
            const cmd = item.argv
                .map(a => GLib.shell_quote(expandHome(a)).replace(/%/g, '%%'))
                .join(' ');
            info = Gio.AppInfo.create_from_commandline(
                cmd, null, Gio.AppInfoCreateFlags.SUPPORTS_STARTUP_NOTIFICATION);
        }
        info.launch_uris(item.uris, ctx);
    }

    // "new" (and a number past the last workspace): a free workspace, that is
    // one that is empty and that no launch is waiting on.
    _pickWorkspace(spec, time) {
        const wm = global.workspace_manager;
        if (spec === 'current')
            return wm.get_active_workspace();
        const n = wm.get_n_workspaces();
        if (typeof spec === 'number') {
            if (spec <= n)
                return wm.get_workspace_by_index(spec - 1);
            this._ext.log(`workspace ${spec} does not exist; using a new one`);
        }
        // The one in view, else the last one (with dynamic workspaces there is
        // always an empty last one), else a new one at the end.
        for (const ws of [wm.get_active_workspace(), wm.get_workspace_by_index(n - 1)]) {
            if (this._isEmpty(ws) && !this._isReserved(ws))
                return ws;
        }
        return wm.append_new_workspace(false, time);
    }

    // Windows kept out of the taskbar, such as the desktop-icons extension's
    // one per monitor, sit on whichever workspace is in view; they don't make
    // it occupied.
    _isEmpty(ws) {
        return ws.list_windows().every(w => w.is_on_all_workspaces() ||
            w.get_window_type() !== Meta.WindowType.NORMAL || w.is_skip_taskbar());
    }

    _isReserved(ws) {
        return this.instances.some(inst =>
            inst.workspace === ws && inst.windows.size === 0 && inst.pending > 0);
    }

    // Workspaces can be removed (dynamic workspaces, or the user) while an
    // instance holds one, so check by identity rather than calling index().
    _workspaceAlive(ws) {
        const wm = global.workspace_manager;
        for (let i = 0; i < wm.get_n_workspaces(); i++) {
            if (wm.get_workspace_by_index(i) === ws)
                return true;
        }
        return false;
    }

    _expire(inst) {
        for (const exp of this._expectations) {
            if (exp.inst === inst)
                console.warn(`${TAG} ${inst.id}: no window matching "${exp.item.match}" appeared for ${describeItem(exp.item)}`);
        }
        this._cancelExpectations(inst);
        this._freeLaunchSlot(inst);
        if (inst.windows.size === 0)
            this._endInstance(inst, 'no windows appeared');
    }

    _cancelExpectations(inst) {
        this._removeExpiry(inst);
        if (inst.pending === 0)
            return;
        this._expectations = this._expectations.filter(x => x.inst !== inst);
        inst.pending = 0;
        this._ext.placement.reconsiderWaiting();
    }

    _freeLaunchSlot(inst) {
        if (this._launchBusy !== inst)
            return;
        this._launchBusy = null;
        while (!this._launchBusy && this._launchQueue.length > 0)
            this._start(this._launchQueue.shift());
    }

    _endInstance(inst, why) {
        if (!this.isRunning(inst))
            return;
        this._instances.delete(inst.id);
        this._launchQueue = this._launchQueue.filter(x => x !== inst);
        this._cancelExpectations(inst);
        this._freeLaunchSlot(inst);
        this._ext.log(`${inst.id}: ended (${why})`);
    }

    // An instance id, or a layout name with exactly one running instance.
    _resolve(arg) {
        const inst = this._instances.get(arg);
        if (inst)
            return inst;
        const byName = this.instances.filter(i => i.layout.name === arg);
        if (byName.length === 1)
            return byName[0];
        if (byName.length > 1)
            throw new Error(`"${arg}" has ${byName.length} instances: ${byName.map(i => i.id).join(', ')}`);
        throw new Error(`no instance "${arg}"`);
    }
}
