// SPDX-License-Identifier: GPL-2.0-or-later
//
// Writing config.json from where the windows are now: Capture rewrites the
// passive rules, Save layout writes the current workspace as a named layout.
// Both return the new file's text on a dry run and write nothing.

import Shell from 'gi://Shell';

import {readConfigForWrite} from './config.js';
import {describes, isSticky, saveable, slotFromWindow} from './geometry.js';
import {compilePattern, exactPattern, formatJson, plural} from './util.js';

function oldestFirst(a, b) {
    return a.get_stable_sequence() - b.get_stable_sequence();
}

// Rewrite the rules from where the windows are now. Each ordinary window that
// no running layout has claimed becomes a slot, oldest window first (the
// order a reload fills slots in): in the first rule that matches its app,
// whose slots are all replaced, or in a new rule for an app that has none.
// Rules for apps with no open window stay as they are, and so does everything
// else in the file. An old slot that still describes where its window is
// stays as written, so "100%" stays "100%".
export function capture(ext, dryRun = false) {
    const file = readConfigForWrite(ext.path);
    const {from, raw} = file;
    if (raw.rules !== undefined && !Array.isArray(raw.rules))
        throw new Error(`${from}: "rules" must be an array`);
    const rules = raw.rules ?? [];
    const patterns = new Map();   // rule -> RegExp; a broken rule has none
    for (const r of rules) {
        try {
            patterns.set(r, compilePattern(r?.match, 'rule'));
        } catch {
            // left as it is, as loadConfig skips it
        }
    }

    const captured = new Map();   // rule -> its new slots
    const added = [];
    let skipped = 0;
    const wins = global.display.list_all_windows().filter(saveable).sort(oldestFirst);
    for (const win of wins) {
        const state = ext.placement.get(win)?.state;
        if (state === 'claimed' || state === 'waiting' || win.is_fullscreen()) {
            skipped++;
            continue;
        }
        const cls = win.get_wm_class();
        let rule = [...rules, ...added].find(r => patterns.get(r)?.test(cls));
        if (!rule) {
            rule = {match: exactPattern(cls), slots: []};
            patterns.set(rule, compilePattern(rule.match, 'rule'));
            added.push(rule);
        }
        const slots = captured.get(rule) ?? [];
        captured.set(rule, slots);
        const old = (Array.isArray(rule.slots) ? rule.slots : [])
            .find(s => !slots.includes(s) && describes(win, s));
        slots.push(old ?? slotFromWindow(win));
        ext.log(`capture: ${cls} "${win.get_title() ?? ''}": rule "${rule.match}" ` +
            `slot ${slots.length - 1}${old ? ' (as before)' : ''}`);
    }

    let updated = 0;
    for (const [rule, slots] of captured) {
        const before = Array.isArray(rule.slots) ? rule.slots : [];
        if (!added.includes(rule) &&
            (slots.length !== before.length || slots.some((s, i) => s !== before[i])))
            updated++;
        rule.slots = slots;
    }
    const saved = [...captured.values()].reduce((n, s) => n + s.length, 0);
    const skipNote = skipped ? `; ${plural(skipped, 'window')} skipped ` +
        '(launched by a running layout, or full screen)' : '';
    if (saved === 0)
        throw new Error(`no windows to save${skipNote}`);
    raw.rules = [...rules, ...added];
    const text = `${formatJson(raw)}\n`;
    if (dryRun)
        return text;

    const summary = `${plural(saved, 'window')}: ${plural(updated, 'rule')} updated, ` +
        `${added.length} added${skipNote}.`;
    if (updated === 0 && added.length === 0) {
        ext.log(`capture: ${summary} Nothing changed; config.json left alone`);
        return `${summary} Nothing changed.`;
    }
    return ext.saveConfig(file, text, summary, 'Locus: window positions saved');
}

// What a layout saved from the current workspace would hold: its ordinary
// windows, oldest first, as layout items. Windows put on every workspace, by
// the user (isSticky) or by a "sticky" slot, belong to no one workspace and
// are left out, as are full-screen windows and ones waiting for a layout's
// title. A window a layout claimed keeps its item (command, title pattern)
// with its position brought up to date; any other is launched by its app.
export function layoutCandidates(ext) {
    const tracker = Shell.WindowTracker.get_default();
    const items = [];
    const names = [];
    let skipped = 0;
    const wins = global.workspace_manager.get_active_workspace().list_windows()
        .filter(w => saveable(w) && !isSticky(w) && !ext.placement.get(w)?.slot?.sticky)
        .sort(oldestFirst);
    for (const win of wins) {
        const st = ext.placement.get(win);
        const app = tracker.get_window_app(win);
        const known = app && !app.is_window_backed();
        const claimed = st?.state === 'claimed' && st.item;
        if (st?.state === 'waiting' || win.is_fullscreen() || (!claimed && !known)) {
            skipped++;
            continue;
        }
        const old = claimed ? st.item.raw.slot : null;
        const slot = describes(win, old) ? old : slotFromWindow(win);
        items.push(claimed
            ? {...st.item.raw, slot}
            : {app: app.get_id().replace(/\.desktop$/, ''), match: exactPattern(win.get_wm_class()), slot});
        const name = known ? app.get_name() : win.get_wm_class();
        if (!names.includes(name))
            names.push(name);
    }
    return {items, names, skipped};
}

// Save the current workspace's windows as the layout called name, or by its
// apps' names if name is empty. A layout of that name is replaced, keeping
// its own settings (workspace, activate, …); a new one gets the defaults
// written out, so they can be found and changed. close: the dialog's
// checkboxes, {quickClose, confirmClose}, which win over both.
export function saveLayout(ext, name = '', dryRun = false, close = {}) {
    const {items, names, skipped} = layoutCandidates(ext);
    const skipNote = skipped ? `; ${plural(skipped, 'window')} skipped ` +
        '(full screen, or no app to launch it with)' : '';
    if (items.length === 0)
        throw new Error(`no windows on this workspace to save${skipNote}`);
    name = String(name ?? '').trim() || names.join(' + ');

    const file = readConfigForWrite(ext.path);
    const {from, raw} = file;
    if (raw.layouts !== undefined &&
        (!raw.layouts || typeof raw.layouts !== 'object' || Array.isArray(raw.layouts)))
        throw new Error(`${from}: "layouts" must be an object`);
    raw.layouts ??= {};
    const old = raw.layouts[name];
    const keep = old && typeof old === 'object' && !Array.isArray(old) ? old : null;
    const {items: _old, ...settings} = keep ??
        {workspace: 'new', activate: true, quickClose: false, confirmClose: true};
    const layout = {...settings, ...close, items};
    const text = `${formatJson({...raw, layouts: {...raw.layouts, [name]: layout}})}\n`;
    if (dryRun)
        return text;

    const summary = `Layout "${name}": ${plural(items.length, 'window')}` +
        `${old !== undefined ? ', replacing the old one' : ''}${skipNote}.`;
    if (keep && JSON.stringify(keep) === JSON.stringify(layout)) {
        ext.log(`save layout: ${summary} Nothing changed; config.json left alone`);
        return `${summary} Nothing changed.`;
    }
    return ext.saveConfig(file, text, summary, 'Locus: layout saved');
}
