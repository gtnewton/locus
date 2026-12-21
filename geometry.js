// SPDX-License-Identifier: GPL-2.0-or-later
//
// Slots and monitors. A slot is either:
//   monitor-relative: has "monitor": "left" | "centre" | "right" or a number
//     (0 = leftmost). x/y/width/height are pixels or "NN%" of that monitor's
//     work area (the part not taken by the top bar or dock), measured from
//     its top-left. width/height default to "100%", x/y to 0.
//   absolute: no "monitor"; x/y/width/height are logical pixels in the
//     global layout.
// Either kind may use "maximize": true instead of a size, and "sticky": true
// to show the window on every workspace.

import Meta from 'gi://Meta';
import Mtk from 'gi://Mtk';

import {resolveLength} from './util.js';

const TOLERANCE = 2;   // px slack when comparing geometry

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

function unmaximize(win) {
    if (LEGACY_MAXIMIZE)
        win.unmaximize(Meta.MaximizeFlags.BOTH);
    else
        win.unmaximize();
}

// Whether is_on_all_workspaces() says anything about this window. With
// GNOME's "workspaces on primary display only" (the default), every window on
// another monitor is on all workspaces whether or not the user asked; the
// shell's own window menu (windowMenu.js) draws the same line.
function stickyKnown(win) {
    return !Meta.prefs_get_workspaces_only_on_primary() || win.is_on_primary_monitor();
}

// On every workspace because the user put it there ("Always on Visible
// Workspace", or a slot's "sticky"), not because of the monitor it is on.
export function isSticky(win) {
    return stickyKnown(win) && win.is_on_all_workspaces();
}

// A window a user would save the place of: an ordinary one with a class,
// shown in the taskbar. Windows kept out of the taskbar (the desktop-icons
// extension's one per monitor, a drop-down terminal) are no one's to arrange,
// so saving ignores them without counting them as skipped; alt-tab
// (altTab.js) leaves them out the same way.
export function saveable(win) {
    return win.get_window_type() === Meta.WindowType.NORMAL && win.get_wm_class() &&
        !win.is_skip_taskbar();
}

// Monitor indices, leftmost first.
function monitorOrder() {
    const d = global.display;
    return Array.from({length: d.get_n_monitors()}, (_, i) => i)
        .sort((a, b) => d.get_monitor_geometry(a).x - d.get_monitor_geometry(b).x);
}

function monitorFor(slot) {
    if (slot.monitor === undefined) {
        return global.display.get_monitor_index_for_rect(
            new Mtk.Rectangle({x: slot.x, y: slot.y, width: 1, height: 1}));
    }
    const order = monitorOrder();
    const last = order.length - 1;
    const names = {left: 0, centre: Math.floor(last / 2), center: Math.floor(last / 2), right: last};
    const pos = typeof slot.monitor === 'string'
        ? names[slot.monitor.toLowerCase()] ?? 0
        : Number(slot.monitor) || 0;
    return order[Math.max(0, Math.min(pos, last))];
}

// What a slot calls this monitor, the inverse of monitorFor: "left",
// "right", "centre" for the true middle of an odd number, else a number.
function monitorName(mon) {
    const order = monitorOrder();
    const pos = Math.max(0, order.indexOf(mon));
    const last = order.length - 1;
    if (last % 2 === 0 && pos === last / 2)
        return 'centre';
    if (pos === 0)
        return 'left';
    if (pos === last)
        return 'right';
    return pos;
}

// The slot in global pixels, clamped to the monitor's work area so a slot
// that overlaps the top bar or dock doesn't start an endless fight with
// Mutter's constraints.
function target(win, slot) {
    const wa = win.get_work_area_for_monitor(monitorFor(slot));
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

export function describeTarget(win, slot) {
    if (slot.maximize)
        return `maximized on monitor ${monitorFor(slot)}`;
    const t = target(win, slot);
    return `${t.x},${t.y} ${t.width}x${t.height}`;
}

export function inPlace(win, slot) {
    if (slot.maximize)
        return isMaximized(win) && win.get_monitor() === monitorFor(slot);
    if (isAnyMaximized(win) || win.is_fullscreen())
        return false;
    const r = win.get_frame_rect();
    const t = target(win, slot);
    return Math.abs(r.x - t.x) <= TOLERANCE &&
           Math.abs(r.y - t.y) <= TOLERANCE &&
           Math.abs(r.width - t.width) <= TOLERANCE &&
           Math.abs(r.height - t.height) <= TOLERANCE;
}

export function applySlot(win, slot) {
    if (win.is_fullscreen())
        win.unmake_fullscreen();

    if (slot.maximize) {
        const mon = monitorFor(slot);
        if (win.get_monitor() !== mon)
            win.move_to_monitor(mon);
        if (!isMaximized(win))
            maximize(win);
        return;
    }

    if (isAnyMaximized(win))
        unmaximize(win);
    const r = win.get_frame_rect();
    const t = target(win, slot);
    const sizeOk = Math.abs(r.width - t.width) <= TOLERANCE &&
                   Math.abs(r.height - t.height) <= TOLERANCE;
    // A pure move needs no client round-trip, so it can't be undone by a
    // late configure ack; only resize when the size is actually wrong.
    if (sizeOk)
        win.move_frame(false, t.x, t.y);
    else
        win.move_resize_frame(false, t.x, t.y, t.width, t.height);
}

// The slot already says where this window is, sticky or not (when that can
// be told; see stickyKnown).
export function describes(win, slot) {
    return !!slot && typeof slot === 'object' && !Array.isArray(slot) &&
        (!stickyKnown(win) || !!slot.sticky === win.is_on_all_workspaces()) &&
        inPlace(win, slot);
}

// A monitor-relative slot for where the window is now, clamped to the
// monitor's work area as target() would clamp it.
export function slotFromWindow(win) {
    const mon = win.get_monitor();
    const slot = {monitor: monitorName(mon)};
    if (isMaximized(win)) {
        slot.maximize = true;
    } else {
        const wa = win.get_work_area_for_monitor(mon);
        const r = win.get_frame_rect();
        const x = Math.min(Math.max(0, r.x - wa.x), wa.width - 1);
        const y = Math.min(Math.max(0, r.y - wa.y), wa.height - 1);
        slot.x = x;
        slot.y = y;
        slot.width = Math.min(r.width, wa.width - x);
        slot.height = Math.min(r.height, wa.height - y);
    }
    if (isSticky(win))
        slot.sticky = true;
    return slot;
}
