// SPDX-License-Identifier: GPL-2.0-or-later
//
// Locus — named window layouts for GNOME Shell on Wayland, plus passive
// placement rules for windows opened by hand.
//
// Configuration: ~/.config/locus/config.json, read on enable() and by the
// D-Bus Reload method. If that file doesn't exist, the built-in
// default-config.json in the extension's own directory is used instead; a
// user file that exists but can't be read or parsed is an error, never a
// silent fallback. The menu's "Edit config…" copies the default into place
// the first time. README.md documents the format and the commands.
//
// Passive rules ("rules"): a new window whose app name (WM_CLASS / app_id)
// matches a rule takes that rule's next free slot. Reload, and the first
// enable of a login, also run the rules over the windows already open.
//
// Known-quirky apps (WAYLAND_QUIRKS): placing one that runs natively on
// Wayland logs a warning and notifies once per login, naming the fix.
//
// Layouts ("layouts"): Launch(name) starts each item's app on one workspace
// and expects a matching window back within claimMs. The next matching window
// claims the expectation, moves to the layout's workspace and goes into the
// item's slot. A claimed window skips the passive rules. Windows are never
// matched by process ID: Firefox, Chrome, Thunderbird and GtkApplication apps
// hand a new launch to the copy already running, so the PID never matches.
// A claimed window that goes within claimMs of its claim is taken for a
// splash screen, and the item waits claimMs again for the next window.
//
// A slot is either:
//   monitor-relative — has "monitor": "left" | "centre" | "right" or a number
//     (0 = leftmost). x/y/width/height are pixels or "NN%" of that monitor's
//     work area (the part not taken by the top bar or dock), measured from
//     its top-left. width/height default to "100%", x/y to 0.
//   absolute — no "monitor"; x/y/width/height are logical pixels in the
//     global layout (Settings → Displays; origin top-left of the whole area).
// Either kind may use "maximize": true instead of a size, and "sticky": true
// to show the window on every workspace.
//
// D-Bus, on the shell's own bus name:
//   gdbus call --session --dest org.gnome.Shell --object-path /io/github/gtnewton/Locus \
//     --method io.github.gtnewton.Locus.Launch default
//
// Top-bar menu: launch a layout, and go to, release or close (after a
// confirmation listing the windows) a running instance. Per layout,
// "quickClose" swaps the submenu for one Close item and "confirmClose": false
// drops the confirmation.
//
// "autostart" in the config names layouts to launch once per login.
//
// Capture ("Save window positions as rules" in the menu, D-Bus Capture):
// rewrites the rules from where the open windows are now. Save layout ("Save
// this workspace as a layout…", D-Bus SaveLayout) writes the current
// workspace's windows as a named layout. Both copy config.json to a dated
// .bak first; with Edit config…'s first copy they are the only code that
// writes config.json.
//
// metadata.json lists the "unlock-dialog" session mode so that locking the
// screen doesn't disable the extension, which would forget every instance.
// The menu is hidden while the screen is locked.

import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
// GioUnix, not Gio: GLib 2.86 (GNOME 49) warns on Gio.DesktopAppInfo; GioUnix
// has it from GLib 2.80 (GNOME 46).
import GioUnix from 'gi://GioUnix';
import Meta from 'gi://Meta';
import Mtk from 'gi://Mtk';
import Shell from 'gi://Shell';
import St from 'gi://St';
import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';
import * as CheckBox from 'resource:///org/gnome/shell/ui/checkBox.js';
import * as Dialog from 'resource:///org/gnome/shell/ui/dialog.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as ModalDialog from 'resource:///org/gnome/shell/ui/modalDialog.js';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';

const TAG = '[locus]';
const DEFAULT_CONFIG = 'default-config.json';   // shipped in the extension dir
const DEFAULT_GUARD_MS = 4000;    // how long to hold a new window in place
const DEFAULT_CLAIM_MS = 15000;   // how long a launched item waits for its window
const FIRST_FRAME_WAIT_MS = 1000; // fallback if first-frame never arrives
const ACTOR_POLL_MS = 50;
const ACTOR_POLL_MAX = 40;
const MAX_REAPPLY = 12;           // give up rather than fight forever
const TOLERANCE = 2;              // px slack when comparing geometry

// The shell caches this module until logout, so this outlives disable() and
// enable(): autostart runs once per login, not again when the extension is
// switched off and on.
let autostartDone = false;

// Also once per login. The shell disables and re-enables Locus whenever an
// extension enabled before it is switched off (extensionSystem.js,
// _callExtensionDisable), so applying the rules on every enable would
// rearrange windows each time some other extension was toggled.
let openWindowsSwept = false;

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
const quirksWarned = new Set();   // app names already notified this login

const DBUS_PATH = '/io/github/gtnewton/Locus';
const DBUS_IFACE = `
<node>
  <interface name="io.github.gtnewton.Locus">
    <method name="Launch">
      <arg type="s" direction="in" name="layout"/>
      <arg type="s" direction="out" name="instance"/>
    </method>
    <method name="Close">
      <arg type="s" direction="in" name="instance"/>
    </method>
    <method name="Release">
      <arg type="s" direction="in" name="instance"/>
    </method>
    <method name="List">
      <arg type="a(ssiii)" direction="out" name="instances"/>
    </method>
    <method name="Layouts">
      <arg type="as" direction="out" name="layouts"/>
    </method>
    <method name="Reload"/>
    <method name="Capture">
      <arg type="b" direction="in" name="dry_run"/>
      <arg type="s" direction="out" name="result"/>
    </method>
    <method name="SaveLayout">
      <arg type="s" direction="in" name="name"/>
      <arg type="b" direction="in" name="dry_run"/>
      <arg type="s" direction="out" name="result"/>
    </method>
  </interface>
</node>`;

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
function isSticky(win) {
    return stickyKnown(win) && win.is_on_all_workspaces();
}

// A window a user would save the place of: an ordinary one with a class,
// shown in the taskbar. Windows kept out of the taskbar (the desktop-icons
// extension's one per monitor, a drop-down terminal) are no one's to arrange,
// so saving ignores them without counting them as skipped; alt-tab
// (altTab.js) leaves them out the same way.
function saveable(win) {
    return win.get_window_type() === Meta.WindowType.NORMAL && win.get_wm_class() &&
        !win.is_skip_taskbar();
}

// 1280 → 1280; "50%" of 2560 → 1280.
function resolveLength(v, total) {
    if (typeof v === 'string' && v.trim().endsWith('%'))
        return Math.round(parseFloat(v) * total / 100);
    return Number(v) || 0;
}

// "~" or "~/x" as a whole argument; nothing else is expanded (there is no shell).
function expandHome(arg) {
    if (arg === '~')
        return GLib.get_home_dir();
    if (arg.startsWith('~/'))
        return GLib.build_filenamev([GLib.get_home_dir(), arg.slice(2)]);
    return arg;
}

function compilePattern(pattern, where) {
    if (typeof pattern !== 'string' || pattern === '')
        throw new Error(`${where}: pattern must be a non-empty string`);
    try {
        return new RegExp(pattern, 'i');
    } catch (e) {
        throw new Error(`${where}: bad pattern "${pattern}": ${e.message}`);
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

// "a.b" → "^a\.b$": an app name as a pattern that matches only that name.
function exactPattern(name) {
    return `^${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`;
}

// JSON laid out the way config.json is written by hand: an object or array
// holding only plain values goes on one line, anything else is spread out.
function formatJson(v, indent = '') {
    const plain = x => x === null || typeof x !== 'object';
    if (plain(v))
        return JSON.stringify(v);
    const inner = `${indent}  `;
    if (Array.isArray(v)) {
        if (v.every(plain))
            return `[${v.map(x => JSON.stringify(x)).join(', ')}]`;
        return `[\n${v.map(x => inner + formatJson(x, inner)).join(',\n')}\n${indent}]`;
    }
    const entries = Object.entries(v);
    if (entries.length === 0)
        return '{}';
    if (entries.every(([, x]) => plain(x)))
        return `{ ${entries.map(([k, x]) => `${JSON.stringify(k)}: ${JSON.stringify(x)}`).join(', ')} }`;
    return `{\n${entries.map(([k, x]) => `${inner}${JSON.stringify(k)}: ${formatJson(x, inner)}`).join(',\n')}\n${indent}}`;
}

function describeItem(item) {
    return item.app ?? item.argv.join(' ');
}

function plural(n, word) {
    return `${n} ${word}${n === 1 ? '' : 's'}`;
}

export default class Locus extends Extension {
    enable() {
        try {
            this._config = this._loadConfig();
        } catch (e) {
            console.error(`${TAG} ${e.message}`);
            this._config = {
                guardMs: DEFAULT_GUARD_MS, claimMs: DEFAULT_CLAIM_MS,
                log: false, rules: [], layouts: new Map(), autostart: [],
                source: 'none',
            };
        }
        this._slots = this._config.rules.map(r => new Array(r.slots.length).fill(null));
        this._tracked = new Map();     // MetaWindow -> window state
        this._instances = new Map();   // instance id -> running layout
        this._expectations = [];       // {inst, item}, oldest first
        this._launchQueue = [];        // instances waiting for a new workspace
        this._launchBusy = null;       // instance holding the new workspace
        this._seq = 0;

        this._displayIds = [
            global.display.connect('window-created', (_d, win) => this._onWindowCreated(win)),
            // The user grabbed the window to move/resize it: stop holding it.
            global.display.connect('grab-op-begin', (_d, win) => {
                const st = win ? this._tracked.get(win) : null;
                if (st)
                    this._endGuard(st, true);
            }),
        ];

        this._dbus = Gio.DBusExportedObject.wrapJSObject(DBUS_IFACE, {
            Launch: name => this._launch(name),
            Close: id => this._close(id),
            Release: id => this._release(id),
            List: () => this._list(),
            Layouts: () => [...this._config.layouts.keys()],
            Reload: () => this._reload(),
            Capture: dryRun => this._capture(dryRun),
            SaveLayout: (name, dryRun) => this._saveLayout(name, dryRun),
        });
        this._dbus.export(Gio.DBus.session, DBUS_PATH);

        this._dialog = null;
        this._indicator = new PanelMenu.Button(0.0, 'Locus', false);
        this._indicator.add_child(new St.Icon({
            icon_name: 'view-grid-symbolic',
            style_class: 'system-status-icon',
        }));
        // Built afresh on each open, so it always shows the current state.
        // Also built once now: PopupMenu.open() refuses an empty menu before
        // it emits open-state-changed, so a menu filled only on open never
        // opens. It is never empty after this ("Reload config" is always
        // there).
        this._indicator.menu.connect('open-state-changed', (_m, open) => {
            if (open)
                this._buildMenu();
        });
        this._buildMenu();
        Main.panel.addToStatusArea(this.uuid, this._indicator);
        this._sessionId = Main.sessionMode.connect('updated', () => this._syncLocked());
        this._syncLocked();

        // Locus switched on by hand, or the first enable after install: the
        // windows already open would otherwise wait until they are reopened.
        // At login there are none yet, so this does nothing then.
        if (!openWindowsSwept) {
            openWindowsSwept = true;
            this._applyRulesToOpenWindows();
        }

        // At login the extension is enabled before the shell has finished
        // starting up; launching then can race the startup animation.
        this._startupId = 0;
        if (!autostartDone) {
            if (Main.layoutManager._startingUp) {
                this._startupId = Main.layoutManager.connect('startup-complete', () => {
                    Main.layoutManager.disconnect(this._startupId);
                    this._startupId = 0;
                    this._autostart();
                });
            } else {
                this._autostart();
            }
        }
    }

    disable() {
        if (this._startupId)
            Main.layoutManager.disconnect(this._startupId);
        this._startupId = 0;
        if (this._sessionId)
            Main.sessionMode.disconnect(this._sessionId);
        this._sessionId = 0;
        this._closeDialog();
        this._indicator?.destroy();
        this._indicator = null;
        this._dbus?.unexport();
        this._dbus = null;
        for (const id of this._displayIds ?? [])
            global.display.disconnect(id);
        this._displayIds = null;
        for (const inst of this._instances?.values() ?? [])
            this._removeSource(inst, 'expiryId');
        this._instances = null;
        this._expectations = null;
        this._launchQueue = null;
        this._launchBusy = null;
        for (const st of this._tracked?.values() ?? [])
            this._forget(st);
        this._tracked = null;
        this._slots = null;
        this._config = null;
    }

    // ---- configuration -------------------------------------------------

    _userConfigPath() {
        return GLib.build_filenamev([GLib.get_user_config_dir(), 'locus', 'config.json']);
    }

    // The user's config, or the built-in default when the user has none.
    // Throws if the file can't be read or parsed; a bad rule, layout or item
    // is logged and skipped.
    _loadConfig() {
        let path = this._userConfigPath();
        let source = 'user';
        if (!GLib.file_test(path, GLib.FileTest.EXISTS)) {
            path = GLib.build_filenamev([this.path, DEFAULT_CONFIG]);
            source = 'default';
        }
        let parsed;
        try {
            const [, bytes] = GLib.file_get_contents(path);
            parsed = JSON.parse(new TextDecoder().decode(bytes));
        } catch (e) {
            throw new Error(`cannot read ${path}: ${e.message}`);
        }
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

    // Open the user's config in the default app for JSON files, creating it
    // from the built-in default first if it doesn't exist. Never overwrites.
    _editConfig() {
        const path = this._userConfigPath();
        if (!GLib.file_test(path, GLib.FileTest.EXISTS)) {
            const [, bytes] = GLib.file_get_contents(
                GLib.build_filenamev([this.path, DEFAULT_CONFIG]));
            GLib.mkdir_with_parents(GLib.path_get_dirname(path), 0o755);
            GLib.file_set_contents(path, bytes);
            this._reload();   // same layouts, now read from the user's file
        }
        Gio.AppInfo.launch_default_for_uri(GLib.filename_to_uri(path, null), null);
    }

    // ---- capturing window positions ------------------------------------

    // Rewrite the rules from where the windows are now. Each ordinary window
    // that no running layout has claimed becomes a slot, oldest window first
    // (the order Reload fills slots in): in the first rule that matches its
    // app, whose slots are all replaced, or in a new rule for an app that has
    // none. Rules for apps with no open window stay as they are, and so does
    // everything else in the file. An old slot that still describes where its
    // window is stays as written, so "100%" stays "100%".
    //
    // The old file is copied to a dated .bak before it is replaced; with no
    // user file yet, the built-in default is the starting point. Then the
    // config is reloaded, which leaves every captured window where it is.
    // dryRun: return the new file's text and write nothing.
    _capture(dryRun = false) {
        const file = this._readConfigForWrite();
        const {from, raw} = file;
        if (raw.rules !== undefined && !Array.isArray(raw.rules))
            throw new Error(`${from}: "rules" must be an array`);
        const rules = raw.rules ?? [];
        const patterns = new Map();   // rule -> RegExp; a broken rule has none
        for (const r of rules) {
            try {
                patterns.set(r, compilePattern(r?.match, 'rule'));
            } catch {
                // left as it is, as _loadConfig skips it
            }
        }

        const captured = new Map();   // rule -> its new slots
        const added = [];
        let skipped = 0;
        const wins = global.display.list_all_windows()
            .filter(saveable)
            .sort((a, b) => a.get_stable_sequence() - b.get_stable_sequence());
        for (const win of wins) {
            const st = this._tracked.get(win);
            if (st?.state === 'claimed' || st?.state === 'waiting' || win.is_fullscreen()) {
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
                .find(s => !slots.includes(s) && this._describes(win, s));
            slots.push(old ?? this._slotFromWindow(win));
            this._log(`capture: ${cls} "${win.get_title() ?? ''}": rule "${rule.match}" ` +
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
            this._log(`capture: ${summary} Nothing changed; config.json left alone`);
            return `${summary} Nothing changed.`;
        }
        return this._writeConfig(file, text, summary, 'Locus: window positions saved');
    }

    // The file Capture and Save layout start from: the user's config, or
    // the built-in default when there is none yet. Throws if it can't be
    // read or isn't a JSON object, before anything is written.
    _readConfigForWrite() {
        const path = this._userConfigPath();
        const exists = GLib.file_test(path, GLib.FileTest.EXISTS);
        const from = exists ? path : GLib.build_filenamev([this.path, DEFAULT_CONFIG]);
        let bytes, raw;
        try {
            [, bytes] = GLib.file_get_contents(from);
            raw = JSON.parse(new TextDecoder().decode(bytes));
        } catch (e) {
            throw new Error(`cannot read ${from}: ${e.message}`);
        }
        if (!raw || typeof raw !== 'object' || Array.isArray(raw))
            throw new Error(`${from}: not a JSON object`);
        return {path, exists, from, bytes, raw};
    }

    // Copy the old file to a dated .bak, write the new text, reload, and
    // notify. Returns the summary, with where the backup went.
    _writeConfig({path, exists, bytes}, text, summary, title) {
        if (exists) {
            const stamp = GLib.DateTime.new_now_local().format('%Y-%m-%dT%H%M%S');
            let backup = `${path}.${stamp}.bak`;
            for (let n = 2; GLib.file_test(backup, GLib.FileTest.EXISTS); n++)
                backup = `${path}.${stamp}-${n}.bak`;   // never overwrite an older backup
            GLib.file_set_contents(backup, bytes);   // throws before anything is replaced
            summary += ` Old config saved as ${backup}.`;
        } else {
            GLib.mkdir_with_parents(GLib.path_get_dirname(path), 0o755);
        }
        GLib.file_set_contents(path, text);
        this._log(summary);
        this._reload();
        try {
            Main.notify(title, summary);
        } catch (e) {
            console.error(`${TAG} cannot show a notification: ${e.message}`);
        }
        return summary;
    }

    // ---- saving a workspace as a layout --------------------------------

    // What a layout saved from the current workspace would hold: its
    // ordinary windows, oldest first, as layout items. Windows put on every
    // workspace, by the user (isSticky) or by a "sticky" slot, belong to no
    // one workspace and are left out, as
    // are full-screen windows and ones waiting for a layout's title. A
    // window a layout claimed keeps its item (command, title pattern) with
    // its position brought up to date; any other is launched by its app.
    _layoutCandidates() {
        const tracker = Shell.WindowTracker.get_default();
        const items = [];
        const names = [];
        let skipped = 0;
        const wins = global.workspace_manager.get_active_workspace().list_windows()
            .filter(w => saveable(w) && !isSticky(w) && !this._tracked.get(w)?.slot?.sticky)
            .sort((a, b) => a.get_stable_sequence() - b.get_stable_sequence());
        for (const win of wins) {
            const st = this._tracked.get(win);
            const app = tracker.get_window_app(win);
            const known = app && !app.is_window_backed();
            const claimed = st?.state === 'claimed' && st.item;
            if (st?.state === 'waiting' || win.is_fullscreen() || (!claimed && !known)) {
                skipped++;
                continue;
            }
            const old = claimed ? st.item.raw.slot : null;
            const slot = this._describes(win, old) ? old : this._slotFromWindow(win);
            items.push(claimed
                ? {...st.item.raw, slot}
                : {app: app.get_id().replace(/\.desktop$/, ''), match: exactPattern(win.get_wm_class()), slot});
            const name = known ? app.get_name() : win.get_wm_class();
            if (!names.includes(name))
                names.push(name);
        }
        return {items, names, skipped};
    }

    // Save the current workspace's windows as the layout called name, or by
    // its apps' names if name is empty. A layout of that name is replaced,
    // keeping its own settings (workspace, activate, …); a new one gets the
    // defaults written out, so they can be found and changed. close: the
    // dialog's checkboxes, {quickClose, confirmClose}, which win over both.
    // dryRun: return the new file's text and write nothing.
    _saveLayout(name = '', dryRun = false, close = {}) {
        const {items, names, skipped} = this._layoutCandidates();
        const skipNote = skipped ? `; ${plural(skipped, 'window')} skipped ` +
            '(full screen, or no app to launch it with)' : '';
        if (items.length === 0)
            throw new Error(`no windows on this workspace to save${skipNote}`);
        name = String(name ?? '').trim() || names.join(' + ');

        const file = this._readConfigForWrite();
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
            this._log(`save layout: ${summary} Nothing changed; config.json left alone`);
            return `${summary} Nothing changed.`;
        }
        return this._writeConfig(file, text, summary, 'Locus: layout saved');
    }

    // The menu's way in: ask for a name, suggesting the apps' names.
    _saveLayoutDialog() {
        this._closeDialog();
        const {items, names} = this._layoutCandidates();
        if (items.length === 0) {
            Main.notifyError('Locus: nothing to save',
                'This workspace has no windows a layout could launch.');
            return;
        }
        const suggested = names.join(' + ');
        const dialog = new ModalDialog.ModalDialog();
        const content = new Dialog.MessageDialogContent({
            title: 'Save this workspace as a layout',
            description: `${plural(items.length, 'window')}: ${names.join(', ')}. ` +
                'The layout appears under Launch with this name.',
        });
        dialog.contentLayout.add_child(content);
        const entry = new St.Entry({text: suggested, hint_text: suggested, can_focus: true});
        content.add_child(entry);
        const note = new St.Label({text: ''});
        content.add_child(note);
        const quick = new CheckBox.CheckBox('One-click Close in the menu');
        const ask = new CheckBox.CheckBox('Ask before closing');
        quick.checked = false;
        ask.checked = true;
        content.add_child(quick);
        content.add_child(ask);
        // Typing the name of an existing layout shows its settings; a new
        // name keeps whatever the boxes say.
        let shown = null;
        const update = () => {
            const n = entry.get_text().trim() || suggested;
            const old = this._config.layouts.get(n);
            note.text = old ? `This replaces the layout "${n}".` : '';
            if (old && shown !== n) {
                quick.checked = old.quickClose;
                ask.checked = old.confirmClose;
            }
            shown = old ? n : null;
        };
        entry.clutter_text.connect('text-changed', update);
        update();
        const save = () => {
            const n = entry.get_text();
            dialog.close(global.display.get_current_time_roundtrip());
            const close = {quickClose: quick.checked, confirmClose: ask.checked};
            this._menuAction('Locus: cannot save the layout', () => this._saveLayout(n, false, close));
        };
        entry.clutter_text.connect('activate', save);
        dialog.addButton({
            label: 'Cancel',
            action: () => dialog.close(global.display.get_current_time_roundtrip()),
            key: Clutter.KEY_Escape,
        });
        dialog.addButton({label: 'Save', action: save, default: true});
        dialog.connect('closed', () => {
            if (this._dialog === dialog)
                this._dialog = null;
        });
        this._dialog = dialog;
        // Both before open(): its pushModal() hands key focus to the initial
        // key focus there and then, else to the Save button.
        entry.clutter_text.set_selection(0, -1);   // typing replaces the suggestion
        dialog.setInitialKeyFocus(entry.clutter_text);
        dialog.open();
    }

    // The slot already says where this window is, sticky or not (when that
    // can be told; see stickyKnown).
    _describes(win, slot) {
        return !!slot && typeof slot === 'object' && !Array.isArray(slot) &&
            (!stickyKnown(win) || !!slot.sticky === win.is_on_all_workspaces()) &&
            this._inPlace({win, slot});
    }

    // A monitor-relative slot for where the window is now, clamped to the
    // monitor's work area as _target would clamp it.
    _slotFromWindow(win) {
        const mon = win.get_monitor();
        const slot = {monitor: this._monitorName(mon)};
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

    _autostart() {
        autostartDone = true;
        for (const name of this._config.autostart) {
            try {
                this._log(`autostart: ${this._launch(name)}`);
            } catch (e) {
                console.error(`${TAG} autostart ${name}: ${e.message}`);
            }
        }
    }

    // Layouts take effect at the next Launch; running instances carry on.
    // The new rules apply at once to every open window that no running
    // layout has claimed, including windows the user has since moved by hand.
    _reload() {
        const config = this._loadConfig();   // on failure, keep the old config
        for (const st of [...this._tracked.values()]) {
            if (st.state === 'rule')
                this._drop(st);
        }
        this._config = config;
        this._slots = config.rules.map(r => new Array(r.slots.length).fill(null));
        this._log(`reloaded ${config.source} config: ` +
            `${config.rules.length} rule(s), ${config.layouts.size} layout(s)`);
        this._applyRulesToOpenWindows();
    }

    // Run the passive rules over windows Locus isn't tracking: ones it
    // dropped (no rule matched, released, or a rule window on Reload) and
    // ones opened before it was enabled. Claimed windows, and windows
    // waiting for a layout's title, are tracked, so they are left alone.
    // Oldest first, so slots fill in the order the windows were opened.
    _applyRulesToOpenWindows() {
        const wins = global.display.list_all_windows()
            .filter(w => !this._tracked.has(w))
            .sort((a, b) => a.get_stable_sequence() - b.get_stable_sequence());
        let placed = 0;
        for (const win of wins) {
            if (this._track(win, true)?.state === 'rule')
                placed++;
        }
        if (placed > 0)
            this._log(`rules applied to ${plural(placed, 'open window')}`);
    }

    _log(msg) {
        if (this._config?.log)
            console.log(`${TAG} ${msg}`);
    }

    // ---- layout instances ----------------------------------------------

    _launch(name) {
        const layout = this._config.layouts.get(name);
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
        };
        this._instances.set(inst.id, inst);
        // Two launches onto "new" must not pick the same empty workspace,
        // and with dynamic workspaces an empty one that is neither last nor
        // active gets removed. So each waits until the previous one has a
        // window on its workspace (or gives up).
        if (layout.workspace === 'new' && this._launchBusy) {
            inst.queued = true;
            this._launchQueue.push(inst);
            this._log(`${inst.id}: queued behind ${this._launchBusy.id}`);
        } else {
            this._start(inst);
        }
        return inst.id;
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
        this._log(`${inst.id}: launched ${inst.pending} item(s) on workspace ${ws.index() + 1}`);
    }

    // Give the instance's pending items claimMs (from now) to show a window.
    _armExpiry(inst) {
        this._removeSource(inst, 'expiryId');
        inst.expiryId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, this._config.claimMs, () => {
            inst.expiryId = 0;
            this._expire(inst);
            return GLib.SOURCE_REMOVE;
        });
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

    // "new": the last workspace if it is empty and nobody is waiting on it
    // (with dynamic workspaces there is always an empty last one), else a new
    // one at the end. A number past the last workspace also gets a new one.
    _pickWorkspace(spec, time) {
        const wm = global.workspace_manager;
        if (spec === 'current')
            return wm.get_active_workspace();
        const n = wm.get_n_workspaces();
        if (typeof spec === 'number') {
            if (spec <= n)
                return wm.get_workspace_by_index(spec - 1);
            this._log(`workspace ${spec} does not exist; using a new one`);
        }
        const last = wm.get_workspace_by_index(n - 1);
        if (this._isEmpty(last) && !this._isReserved(last))
            return last;
        return wm.append_new_workspace(false, time);
    }

    _isEmpty(ws) {
        return ws.list_windows().every(w =>
            w.is_on_all_workspaces() || w.get_window_type() !== Meta.WindowType.NORMAL);
    }

    _isReserved(ws) {
        for (const inst of this._instances.values()) {
            if (inst.workspace === ws && inst.windows.size === 0 && inst.pending > 0)
                return true;
        }
        return false;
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

    _claim(st, exp) {
        const {inst, item} = exp;
        this._expectations = this._expectations.filter(x => x !== exp);
        inst.pending--;
        this._stopTitleWait(st);
        st.state = 'claimed';
        st.claimedAt = GLib.get_monotonic_time();
        st.inst = inst;
        st.item = item;
        st.slot = item.slot;
        inst.windows.add(st.win);
        this._log(`${this._name(st)}: claimed by ${inst.id} (${describeItem(item)})`);
        this._toWorkspace(st);
        if (inst.pending === 0)
            this._removeSource(inst, 'expiryId');
        if (inst.windows.size === 1)
            this._freeLaunchSlot(inst);
        if (st.slot)
            this._waitForFirstFrame(st);
    }

    _toWorkspace(st) {
        const {win, inst} = st;
        if (!inst?.workspace || win.is_on_all_workspaces())
            return;
        if (!this._workspaceAlive(inst.workspace)) {
            this._log(`${win.get_wm_class()}: workspace of ${inst.id} is gone; leaving it where it is`);
            return;
        }
        if (win.get_workspace() !== inst.workspace)
            win.change_workspace(inst.workspace);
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
        this._removeSource(inst, 'expiryId');
        if (inst.pending === 0)
            return;
        this._expectations = this._expectations.filter(x => x.inst !== inst);
        inst.pending = 0;
        // Windows held back for a title only this instance wanted can now
        // fall through to the passive rules.
        for (const st of [...this._tracked.values()]) {
            if (st.state === 'waiting')
                this._consider(st);
        }
    }

    _freeLaunchSlot(inst) {
        if (this._launchBusy !== inst)
            return;
        this._launchBusy = null;
        while (!this._launchBusy && this._launchQueue.length > 0)
            this._start(this._launchQueue.shift());
    }

    _endInstance(inst, why) {
        if (this._instances.get(inst.id) !== inst)
            return;
        this._instances.delete(inst.id);
        this._launchQueue = this._launchQueue.filter(x => x !== inst);
        this._cancelExpectations(inst);
        this._freeLaunchSlot(inst);
        this._log(`${inst.id}: ended (${why})`);
    }

    // An instance id, or a layout name with exactly one running instance.
    _resolveInstance(arg) {
        const inst = this._instances.get(arg);
        if (inst)
            return inst;
        const byName = [...this._instances.values()].filter(i => i.layout.name === arg);
        if (byName.length === 1)
            return byName[0];
        if (byName.length > 1)
            throw new Error(`"${arg}" has ${byName.length} instances: ${byName.map(i => i.id).join(', ')}`);
        throw new Error(`no instance "${arg}"`);
    }

    // Ask every window the instance claimed to close: editors may prompt
    // about unsaved work, terminals end whatever runs in them. Only claimed
    // windows: a window the app reused, or one opened by hand, is not closed.
    // With `only`, just those of them (the ones a confirmation listed).
    // The instance ends when its last window has gone.
    _close(arg, only = null) {
        const inst = this._resolveInstance(arg);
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
        this._log(`${inst.id}: asked ${wins.length} window(s) to close`);
    }

    // Stop managing the instance's windows and leave them open.
    _release(arg) {
        const inst = this._resolveInstance(arg);
        for (const win of inst.windows) {
            const st = this._tracked.get(win);
            if (st)
                this._drop(st);
        }
        inst.windows.clear();
        this._endInstance(inst, 'released');
    }

    // (instance, layout, workspace number from 1 or 0 if none, windows,
    // windows still expected)
    _list() {
        return [...this._instances.values()].map(i => this._summary(i));
    }

    _summary(inst) {
        return [
            inst.id,
            inst.layout.name,
            inst.workspace && this._workspaceAlive(inst.workspace) ? inst.workspace.index() + 1 : 0,
            inst.windows.size,
            inst.queued ? inst.layout.items.length : inst.pending,
        ];
    }

    // ---- top-bar menu --------------------------------------------------

    _syncLocked() {
        const locked = Main.sessionMode.isLocked;
        this._indicator.visible = !locked;
        if (locked) {
            this._indicator.menu.close();
            this._closeDialog();
        }
    }

    _buildMenu() {
        const menu = this._indicator.menu;
        menu.removeAll();

        menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem(
            this._config.source === 'default' ? 'Launch (built-in examples)' : 'Launch'));
        const names = [...this._config.layouts.keys()];
        if (names.length === 0)
            menu.addAction('No layouts in config.json', () => {}).setSensitive(false);
        for (const name of names) {
            menu.addAction(name, () =>
                this._menuAction(`Locus: cannot launch ${name}`, () => this._launch(name)));
        }

        const insts = [...this._instances.values()];
        if (insts.length > 0)
            menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem('Running'));
        for (const inst of insts) {
            const [id, , ws, wins, expected] = this._summary(inst);
            const parts = [id];
            if (inst.queued)
                parts.push('queued');
            else if (ws)
                parts.push(`workspace ${ws}`);
            parts.push(plural(wins, 'window'));
            if (expected)
                parts.push(`${expected} expected`);
            const label = parts.join(' · ');
            const confirm = wins > 0 && inst.layout.confirmClose;
            const close = () => {
                if (confirm)
                    this._confirmClose(inst);
                else
                    this._menuAction(`Locus: cannot close ${id}`, () => this._close(inst.id));
            };
            // "quickClose": one item that closes, in place of the submenu.
            if (inst.layout.quickClose) {
                menu.addAction(`${wins > 0 ? 'Close' : 'Cancel'} ${label}${confirm ? '…' : ''}`, close);
                continue;
            }
            const sub = new PopupMenu.PopupSubMenuMenuItem(label);
            if (ws) {
                sub.menu.addAction('Go to workspace', () =>
                    inst.workspace.activate(global.display.get_current_time_roundtrip()));
            }
            sub.menu.addAction('Release (leave windows open)', () =>
                this._menuAction(`Locus: cannot release ${id}`, () => this._release(inst.id)));
            sub.menu.addAction(wins === 0 ? 'Cancel launch' : confirm ? 'Close windows…' : 'Close windows', close);
            menu.addMenuItem(sub);
        }

        menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
        menu.addAction('Save window positions as rules', () =>
            this._menuAction('Locus: cannot save window positions', () => this._capture()));
        menu.addAction('Save this workspace as a layout…', () => this._saveLayoutDialog());
        menu.addAction('Edit config…', () =>
            this._menuAction('Locus: cannot open config.json', () => this._editConfig()));
        menu.addAction('Reload config', () =>
            this._menuAction('Locus: cannot reload config.json', () => this._reload()));
    }

    // A menu action's error goes to a notification; there is no D-Bus
    // caller to return it to.
    _menuAction(title, fn) {
        try {
            fn();
        } catch (e) {
            Main.notifyError(title, e.message);
        }
    }

    // The D-Bus Close acts at once; from the menu, show which windows will
    // be asked to close first. Only the windows listed here are closed, even
    // if the instance claims another while the dialog is open.
    _confirmClose(inst) {
        this._closeDialog();
        const wins = new Set(inst.windows);
        const dialog = new ModalDialog.ModalDialog();
        dialog.contentLayout.add_child(new Dialog.MessageDialogContent({
            title: `Close ${inst.id}?`,
            description: 'Each window below will be asked to close. Editors may ' +
                'ask about unsaved work. Terminals end whatever is running in them.',
        }));
        const list = new Dialog.ListSection({title: plural(wins.size, 'window')});
        for (const win of wins) {
            list.list.add_child(new Dialog.ListSectionItem({
                title: win.get_title() || '(untitled)',
                description: win.get_wm_class() ?? '',
            }));
        }
        dialog.contentLayout.add_child(list);
        dialog.addButton({
            label: 'Cancel',
            action: () => dialog.close(global.display.get_current_time_roundtrip()),
            key: Clutter.KEY_Escape,
        });
        dialog.addButton({
            label: 'Close windows',
            action: () => {
                dialog.close(global.display.get_current_time_roundtrip());
                if (this._instances?.get(inst.id) !== inst)
                    return;   // ended meanwhile
                this._menuAction(`Locus: cannot close ${inst.id}`, () => this._close(inst.id, wins));
            },
        });
        dialog.connect('closed', () => {
            if (this._dialog === dialog)
                this._dialog = null;
        });
        this._dialog = dialog;
        dialog.open();
    }

    _closeDialog() {
        const dialog = this._dialog;
        this._dialog = null;
        dialog?.close(global.display.get_current_time_roundtrip());
    }

    // ---- window lifecycle ----------------------------------------------

    _onWindowCreated(win) {
        this._track(win, false);
    }

    // existing: the window was already open (see _applyRulesToOpenWindows).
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
            actorId: 0,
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

        // Layout expectations first, oldest first. A window that was already
        // open can't be the one a launch is waiting for.
        const title = st.win.get_title() ?? '';
        let titleWait = false;
        for (const exp of st.existing ? [] : this._expectations) {
            if (!exp.item.re.test(cls))
                continue;
            if (exp.item.titleRe && !exp.item.titleRe.test(title)) {
                titleWait = true;
                continue;
            }
            this._claim(st, exp);
            return;
        }
        // The title often arrives after the app name, or changes after the
        // first frame. Hold the window until the expectation is met or
        // cancelled (claimMs at most).
        if (titleWait) {
            if (st.state !== 'waiting') {
                st.state = 'waiting';
                st.titleId = st.win.connect('notify::title', () => {
                    if (st.state === 'waiting')
                        this._consider(st);
                });
                this._log(`${cls} "${title}": waiting for a title a layout expects`);
            }
            return;
        }
        this._stopTitleWait(st);

        // Then the passive rules.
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
            st.state = 'rule';
            st.ruleIdx = i;
            st.slotIdx = free;
            st.slot = rules[i].slots[free];
            this._log(`${cls}: rule "${rules[i].match}" slot ${free}` +
                (st.existing ? ' (already open)' : ''));
            if (st.existing)
                this._startGuard(st);   // its first frame is long past
            else
                this._waitForFirstFrame(st);
            return;
        }
        if (!st.existing)   // a sweep would log every window on the desktop
            this._log(`${cls}: no rule`);
        this._drop(st);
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

        // Some apps pick their own workspace once mapped; put it back.
        if (st.state === 'claimed')
            this._toWorkspace(st);
        if (st.slot.sticky && !st.win.is_on_all_workspaces())
            st.win.stick();
        this._warnIfQuirky(st);

        st.guarding = true;
        const check = () => this._queueCheck(st);
        st.guardIds.push(st.win.connect('position-changed', check));
        st.guardIds.push(st.win.connect('size-changed', check));

        this._apply(st);

        this._armGuardTimer(st);
    }

    // A known-quirky app placed while running natively on Wayland: Locus
    // will put it in its slot, but it won't stay there, so say why.
    _warnIfQuirky(st) {
        const q = WAYLAND_QUIRKS.find(x => x.re.test(st.win.get_wm_class() ?? ''));
        if (!q || st.win.get_client_type() !== Meta.WindowClientType.WAYLAND)
            return;
        const why = `${q.app} is running natively on Wayland, so ${q.problem}.`;
        console.warn(`${TAG} ${this._name(st)}: ${why} ${q.fix}`);
        if (quirksWarned.has(q.app))
            return;
        quirksWarned.add(q.app);
        try {
            Main.notify(`Locus: ${q.app} won't stay in place`, `${why} ${q.fix}`);
        } catch (e) {
            console.error(`${TAG} cannot show a notification: ${e.message}`);
        }
    }

    _armGuardTimer(st) {
        st.timeoutId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, this._config.guardMs, () => {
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
            if (st.guarding && !this._inPlace(st))
                this._reapply(st, 'moved away');
            return GLib.SOURCE_REMOVE;
        });
    }

    // Put the window back, or give up once MAX_REAPPLY is spent.
    // Returns false when it gave up.
    _reapply(st, why) {
        if (st.count++ < MAX_REAPPLY) {
            this._log(`${this._name(st)}: ${why}, re-applying (${st.count})`);
            this._apply(st);
            return true;
        }
        this._log(`${this._name(st)}: giving up after ${MAX_REAPPLY} tries`);
        this._endGuard(st);
        return false;
    }

    // The guard's time is up. A move in the same main-loop pass queues an
    // idle check that a ready timer always beats, so check here before
    // letting go; if the window was moved, put it back and guard again.
    _guardExpired(st) {
        if (!st.guarding)
            return;
        this._removeSource(st, 'idleId');
        if (this._inPlace(st)) {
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
        this._removeSource(st, 'idleId');
        this._removeSource(st, 'timeoutId');
        const r = st.win.get_frame_rect();
        const at = `${r.x},${r.y} ${r.width}x${r.height}`;
        if (byUser)
            this._log(`${this._name(st)}: grabbed by the user at ${at}; no longer holding it`);
        else if (this._inPlace(st))
            this._log(`${this._name(st)}: settled at ${at}`);
        else
            console.warn(`${TAG} ${this._name(st)}: ended out of place at ${at}; wanted ${this._describeTarget(st)}`);
    }

    // How a window is named in the log: app name and title, so that two
    // windows of one app can be told apart.
    _name(st) {
        return `${st.win.get_wm_class()} "${st.win.get_title() ?? ''}"`;
    }

    _describeTarget(st) {
        if (st.slot.maximize)
            return `maximized on monitor ${this._monitorFor(st.slot)}`;
        const t = this._target(st);
        return `${t.x},${t.y} ${t.width}x${t.height}`;
    }

    // ---- geometry ------------------------------------------------------

    _monitorFor(slot) {
        if (slot.monitor === undefined) {
            return global.display.get_monitor_index_for_rect(
                new Mtk.Rectangle({x: slot.x, y: slot.y, width: 1, height: 1}));
        }
        const order = this._monitorOrder();
        const last = order.length - 1;
        const names = {left: 0, centre: Math.floor(last / 2), center: Math.floor(last / 2), right: last};
        const pos = typeof slot.monitor === 'string'
            ? names[slot.monitor.toLowerCase()] ?? 0
            : Number(slot.monitor) || 0;
        return order[Math.max(0, Math.min(pos, last))];
    }

    // Monitor indices, leftmost first.
    _monitorOrder() {
        const d = global.display;
        return Array.from({length: d.get_n_monitors()}, (_, i) => i)
            .sort((a, b) => d.get_monitor_geometry(a).x - d.get_monitor_geometry(b).x);
    }

    // What a slot calls this monitor, the inverse of _monitorFor: "left",
    // "right", "centre" for the true middle of an odd number, else a number.
    _monitorName(mon) {
        const order = this._monitorOrder();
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
        if (st.state === 'rule' && st.ruleIdx >= 0 &&
            this._slots?.[st.ruleIdx]?.[st.slotIdx] === st.win)
            this._slots[st.ruleIdx][st.slotIdx] = null;
        const inst = st.state === 'claimed' ? st.inst : null;
        const splash = inst && !inst.closing && this._instances.get(inst.id) === inst &&
            GLib.get_monotonic_time() - st.claimedAt < this._config.claimMs * 1000;
        const name = this._name(st);
        this._drop(st);
        if (!inst)
            return;
        inst.windows.delete(st.win);
        if (splash) {
            this._rearm(inst, st.item, name);
            return;
        }
        if (inst.windows.size === 0 && inst.pending === 0)
            this._endInstance(inst, 'all its windows closed');
    }

    // A claimed window that went within claimMs of being claimed was most
    // likely a splash screen: Oxygen XML's is a normal window of the app's
    // own class and title, and the real window follows it. Wait for the next
    // matching window in its place, claimMs again.
    _rearm(inst, item, name) {
        this._expectations.push({inst, item});
        inst.pending++;
        this._armExpiry(inst);
        this._log(`${name}: closed soon after it was claimed (a splash screen?); ` +
            `waiting for another window for ${describeItem(item)}`);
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
        this._stopTitleWait(st);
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

    _removeSource(obj, key) {
        if (obj[key]) {
            GLib.source_remove(obj[key]);
            obj[key] = 0;
        }
    }
}
