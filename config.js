// SPDX-License-Identifier: GPL-2.0-or-later
//
// Reading and writing ~/.config/locus/config.json. If that file doesn't
// exist, the built-in default-config.json in the extension's directory is
// used instead; a user file that exists but can't be read or parsed is an
// error, never a silent fallback. README.md documents the format.

import GLib from 'gi://GLib';

import {TAG, compilePattern} from './util.js';

const DEFAULT_CONFIG = 'default-config.json';
const DEFAULT_GUARD_MS = 4000;    // how long to hold a new window in place
const DEFAULT_CLAIM_MS = 15000;   // how long a launched item waits for its window

// What Locus runs with when no config can be read.
export const EMPTY_CONFIG = Object.freeze({
    guardMs: DEFAULT_GUARD_MS, claimMs: DEFAULT_CLAIM_MS,
    log: false, rules: [], layouts: new Map(), autostart: [],
    source: 'none',
});

export function userConfigPath() {
    return GLib.build_filenamev([GLib.get_user_config_dir(), 'locus', 'config.json']);
}

function defaultConfigPath(extPath) {
    return GLib.build_filenamev([extPath, DEFAULT_CONFIG]);
}

function readJson(path) {
    try {
        const [, bytes] = GLib.file_get_contents(path);
        return {bytes, raw: JSON.parse(new TextDecoder().decode(bytes))};
    } catch (e) {
        throw new Error(`cannot read ${path}: ${e.message}`);
    }
}

function parseItem(it, where) {
    if (!it || typeof it !== 'object')
        throw new Error(`${where}: must be an object`);
    if (!it.app === !it.argv)
        throw new Error(`${where}: needs exactly one of "app" or "argv"`);
    if (it.argv && (!Array.isArray(it.argv) || it.argv.length === 0))
        throw new Error(`${where}: "argv" must be a non-empty array`);
    if (it.uris !== undefined && !Array.isArray(it.uris))
        throw new Error(`${where}: "uris" must be an array`);
    return {
        app: it.app ? (it.app.endsWith('.desktop') ? it.app : `${it.app}.desktop`) : null,
        argv: it.argv ? it.argv.map(String) : null,
        uris: it.uris ?? [],
        match: it.match,
        re: compilePattern(it.match, `${where} "match"`),
        titleRe: it.title === undefined ? null : compilePattern(it.title, `${where} "title"`),
        slot: it.slot ?? null,
        raw: it,   // as written, for Save layout
    };
}

function parseLayout(name, l) {
    if (!l || typeof l !== 'object')
        throw new Error(`layout "${name}": must be an object`);
    const workspace = l.workspace ?? 'new';
    if (!(workspace === 'new' || workspace === 'current' ||
          (Number.isInteger(workspace) && workspace >= 1)))
        throw new Error(`layout "${name}": "workspace" must be "new", "current" or a number from 1`);
    const items = [];
    for (const [i, it] of (Array.isArray(l.items) ? l.items : []).entries()) {
        try {
            items.push(parseItem(it, `layout "${name}" item ${i + 1}`));
        } catch (e) {
            console.error(`${TAG} ${e.message}; skipping the item`);
        }
    }
    if (items.length === 0)
        throw new Error(`layout "${name}": no usable items`);
    return {
        name, workspace, activate: l.activate ?? true, items,
        quickClose: l.quickClose === true,
        confirmClose: l.confirmClose !== false,
    };
}

// The user's config, or the built-in default when the user has none.
// Throws if the file can't be read or parsed; a bad rule, layout or item is
// logged and skipped.
export function loadConfig(extPath) {
    let path = userConfigPath();
    let source = 'user';
    if (!GLib.file_test(path, GLib.FileTest.EXISTS)) {
        path = defaultConfigPath(extPath);
        source = 'default';
    }
    const {raw: parsed} = readJson(path);
    const rules = [];
    for (const [i, r] of (parsed.rules ?? []).entries()) {
        try {
            rules.push({
                match: r.match,
                re: compilePattern(r.match, `rule ${i + 1}`),
                slots: Array.isArray(r.slots) ? r.slots : [],
            });
        } catch (e) {
            console.error(`${TAG} ${e.message}; skipping the rule`);
        }
    }
    const layouts = new Map();
    for (const [name, l] of Object.entries(parsed.layouts ?? {})) {
        try {
            layouts.set(name, parseLayout(name, l));
        } catch (e) {
            console.error(`${TAG} ${e.message}; skipping the layout`);
        }
    }
    const autostart = [];
    if (parsed.autostart !== undefined && !Array.isArray(parsed.autostart)) {
        console.error(`${TAG} "autostart" must be an array of layout names; ignoring it`);
    } else {
        for (const name of parsed.autostart ?? []) {
            if (layouts.has(name))
                autostart.push(name);
            else
                console.error(`${TAG} autostart: no usable layout named "${name}"; skipping it`);
        }
    }
    return {
        guardMs: Number(parsed.guardMs) || DEFAULT_GUARD_MS,
        claimMs: Number(parsed.claimMs) || DEFAULT_CLAIM_MS,
        log: !!parsed.log,
        rules,
        layouts,
        autostart,
        source,
    };
}

// Copy the built-in default into place if the user has no config yet.
// Never overwrites. Returns whether it made the file.
export function createUserConfig(extPath) {
    const path = userConfigPath();
    if (GLib.file_test(path, GLib.FileTest.EXISTS))
        return false;
    const [, bytes] = GLib.file_get_contents(defaultConfigPath(extPath));
    GLib.mkdir_with_parents(GLib.path_get_dirname(path), 0o755);
    GLib.file_set_contents(path, bytes);
    return true;
}

// The file Capture and Save layout start from: the user's config, or the
// built-in default when there is none yet. Throws if it can't be read or
// isn't a JSON object, before anything is written.
export function readConfigForWrite(extPath) {
    const path = userConfigPath();
    const exists = GLib.file_test(path, GLib.FileTest.EXISTS);
    const from = exists ? path : defaultConfigPath(extPath);
    const {bytes, raw} = readJson(from);
    if (!raw || typeof raw !== 'object' || Array.isArray(raw))
        throw new Error(`${from}: not a JSON object`);
    return {path, exists, from, bytes, raw};
}

// Copy the old file to a dated .bak, then write the new text. Returns the
// backup's path, or null when there was no user file to back up.
export function writeConfig({path, exists, bytes}, text) {
    let backup = null;
    if (exists) {
        const stamp = GLib.DateTime.new_now_local().format('%Y-%m-%dT%H%M%S');
        backup = `${path}.${stamp}.bak`;
        for (let n = 2; GLib.file_test(backup, GLib.FileTest.EXISTS); n++)
            backup = `${path}.${stamp}-${n}.bak`;   // never overwrite an older backup
        GLib.file_set_contents(backup, bytes);   // throws before anything is replaced
    } else {
        GLib.mkdir_with_parents(GLib.path_get_dirname(path), 0o755);
    }
    GLib.file_set_contents(path, text);
    return backup;
}
