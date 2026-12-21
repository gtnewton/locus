// Minimal stand-ins for the GNOME Shell APIs extension.js uses, with a fake
// clock. Strict on purpose: removing a source or disconnecting a handler that
// doesn't exist throws, as GLib would warn about it.

// Three monitors, in Mutter's (out-of-order) numbering: 0 centre (primary,
// top bar), 1 right, 2 left (offset down in the global layout).
const THREE_MONITORS = [
    {x: 2560, y: 0, width: 3840, height: 2160, top: 32},
    {x: 6400, y: 0, width: 2560, height: 1440, top: 0},
    {x: 0, y: 360, width: 2560, height: 1440, top: 0},
];

export function makeEnv({legacy = true, files = {}, apps = [], monitors = THREE_MONITORS} = {}) {
    const MONITORS = monitors;
    let now = 0;
    let nextId = 1;
    const sources = new Map();
    const windows = [];
    const launches = [];
    const logs = [];
    const env = {files, launches, logs, windows, failCmd: null, dbus: null, opened: [], dirs: [], readOnly: false, stamp: '2026-12-18T120000', onlyPrimary: false};

    const GLib = {
        PRIORITY_DEFAULT: 0,
        PRIORITY_DEFAULT_IDLE: 200,
        SOURCE_REMOVE: false,
        timeout_add(prio, ms, fn) {
            const id = nextId++;
            sources.set(id, {due: now + ms, prio, fn});
            return id;
        },
        idle_add(prio, fn) {
            return GLib.timeout_add(prio, 0, fn);
        },
        source_remove(id) {
            if (!sources.delete(id))
                throw new Error(`source_remove: no source ${id}`);
        },
        get_monotonic_time: () => now * 1000,
        build_filenamev: parts => parts.join('/'),
        get_user_config_dir: () => '/home/u/.config',
        get_home_dir: () => '/home/u',
        FileTest: {EXISTS: 16},
        file_test: (path, test) => test === 16 && path in env.files,
        file_get_contents(path) {
            if (!(path in env.files))
                throw new Error('No such file or directory');
            return [true, new TextEncoder().encode(env.files[path])];
        },
        file_set_contents(path, contents) {
            if (env.readOnly)
                throw new Error('Permission denied');
            env.files[path] = typeof contents === 'string'
                ? contents : new TextDecoder().decode(contents);
            return true;
        },
        mkdir_with_parents(path, _mode) {
            env.dirs.push(path);
            return 0;
        },
        path_get_dirname: path => path.replace(/\/[^/]*$/, '') || '/',
        filename_to_uri: (path, _host) => `file://${path}`,
        shell_quote: s => `'${s.replace(/'/g, "'\\''")}'`,
        DateTime: {new_now_local: () => ({format: _fmt => env.stamp})},
    };

    // Run every source due within ms, in order; callbacks may add more.
    // Sources due at the same moment run by priority (lower first), as in
    // GLib: a ready timer at PRIORITY_DEFAULT beats a ready idle.
    env.tick = (ms = 0) => {
        const end = now + ms;
        for (let guard = 0; ; guard++) {
            if (guard > 10000)
                throw new Error('tick: runaway sources');
            let best = null;
            for (const [id, s] of sources) {
                if (s.due > end)
                    continue;
                if (!best || s.due < best[1].due ||
                    (s.due === best[1].due && s.prio < best[1].prio))
                    best = [id, s];
            }
            if (!best)
                break;
            const [id, s] = best;
            now = Math.max(now, s.due);
            sources.delete(id);
            if (s.fn() !== false)
                throw new Error('source callback must return SOURCE_REMOVE');
        }
        now = end;
    };
    env.sourceCount = () => sources.size;

    class Emitter {
        constructor() {
            this._handlers = new Map();
        }

        connect(sig, fn) {
            const id = nextId++;
            this._handlers.set(id, {sig, fn});
            return id;
        }

        disconnect(id) {
            if (!this._handlers.delete(id))
                throw new Error(`disconnect: no handler ${id}`);
        }

        emit(sig, ...args) {
            for (const [id, h] of [...this._handlers]) {
                if (h.sig === sig && this._handlers.has(id))
                    h.fn(this, ...args);
            }
        }

        handlerCount() {
            return this._handlers.size;
        }
    }
    env.Emitter = Emitter;

    const workArea = i => {
        const m = MONITORS[i];
        return {x: m.x, y: m.y + m.top, width: m.width, height: m.height - m.top};
    };
    env.workArea = workArea;

    class Workspace {
        constructor(mgr) {
            this.mgr = mgr;
        }

        index() {
            const i = this.mgr.list.indexOf(this);
            if (i < 0)
                throw new Error('index() on a removed workspace');
            return i;
        }

        activate(_time) {
            this.index();
            this.mgr.active = this;
        }

        list_windows() {
            return windows.filter(w => !w.gone && (w.sticky || w.ws === this));
        }
    }

    const wm = {
        list: [],
        active: null,
        get_n_workspaces() {
            return this.list.length;
        },
        get_workspace_by_index(i) {
            return this.list[i] ?? null;
        },
        get_active_workspace() {
            return this.active;
        },
        append_new_workspace(_activate, _time) {
            const ws = new Workspace(this);
            this.list.push(ws);
            return ws;
        },
    };
    wm.list.push(new Workspace(wm), new Workspace(wm));
    wm.active = wm.list[0];
    env.wm = wm;

    let nextSeq = 1;
    class Win extends Emitter {
        constructor({cls = '', title = '', type = 0, ws = wm.active, actor = true, client = 0,
            skipTaskbar = false} = {}) {
            super();
            this.skipTaskbar = skipTaskbar;
            this.seq = nextSeq++;
            this.client = client;   // Meta.WindowClientType: 0 Wayland, 1 X11
            this.cls = cls;
            this.title = title;
            this.type = type;
            this.rect = {x: 3000, y: 300, width: 800, height: 600};
            this.max = 0;
            this.full = false;
            this.ws = ws;
            this.sticky = false;
            this.deleted = 0;
            this.gone = false;
            this.actor = actor ? new Emitter() : null;
            windows.push(this);
        }

        setClass(c) {
            this.cls = c;
            this.emit('notify::wm-class');
        }

        setTitle(t) {
            this.title = t;
            this.emit('notify::title');
        }

        unmanage() {
            this.gone = true;
            this.emit('unmanaged');
        }

        get_wm_class() {
            return this.cls || null;
        }

        get_title() {
            return this.title;
        }

        get_window_type() {
            return this.type;
        }

        get_stable_sequence() {
            return this.seq;
        }

        get_client_type() {
            return this.client;
        }

        get_compositor_private() {
            return this.actor;
        }

        get_frame_rect() {
            return {...this.rect};
        }

        move_frame(_user, x, y) {
            this.rect = {...this.rect, x, y};
            this.emit('position-changed');
        }

        move_resize_frame(_user, x, y, width, height) {
            this.rect = {x, y, width, height};
            this.emit('position-changed');
            this.emit('size-changed');
        }

        get_work_area_for_monitor(i) {
            return workArea(i);
        }

        get_monitor() {
            const cx = this.rect.x + this.rect.width / 2;
            const cy = this.rect.y + this.rect.height / 2;
            const i = MONITORS.findIndex(m =>
                cx >= m.x && cx < m.x + m.width && cy >= m.y && cy < m.y + m.height);
            return i < 0 ? 0 : i;
        }

        move_to_monitor(i) {
            const wa = workArea(i);
            this.rect = {...this.rect, x: wa.x, y: wa.y};
            this.emit('position-changed');
        }

        get_maximized() {
            return this.max;
        }

        is_maximized() {
            return this.max === 3;
        }

        maximize(flags) {
            if (legacy && flags !== 3)
                throw new Error('legacy maximize() needs MaximizeFlags.BOTH');
            if (!legacy && flags !== undefined)
                throw new Error('maximize() takes no flags on GNOME 49+');
            this.max = 3;
            this.rect = {...workArea(this.get_monitor())};
            this.emit('size-changed');
        }

        unmaximize(_flags) {
            this.max = 0;
        }

        is_fullscreen() {
            return this.full;
        }

        is_skip_taskbar() {
            return this.skipTaskbar;
        }

        unmake_fullscreen() {
            this.full = false;
        }

        change_workspace(ws) {
            ws.index();
            this.ws = ws;
        }

        get_workspace() {
            return this.sticky ? null : this.ws;
        }

        // GNOME's "workspaces on primary display only" (env.onlyPrimary)
        // puts every window on another monitor on all workspaces.
        is_on_all_workspaces() {
            return this.sticky || (env.onlyPrimary && !this.is_on_primary_monitor());
        }

        is_on_primary_monitor() {
            return this.get_monitor() === 0;
        }

        stick() {
            this.sticky = true;
        }

        delete(_time) {
            this.deleted++;
        }
    }
    if (!legacy)
        delete Win.prototype.get_maximized;
    else
        delete Win.prototype.is_maximized;
    env.Win = Win;

    const display = new Emitter();
    Object.assign(display, {
        get_n_monitors: () => MONITORS.length,
        get_monitor_geometry: i => {
            const {x, y, width, height} = MONITORS[i];
            return {x, y, width, height};
        },
        get_monitor_index_for_rect: r => Math.max(0, MONITORS.findIndex(m =>
            r.x >= m.x && r.x < m.x + m.width && r.y >= m.y && r.y < m.y + m.height)),
        get_current_time_roundtrip: () => 1000 + now,
        // Mutter's order is not creation order; reverse it so that code
        // relying on it gets caught.
        list_all_windows: () => windows.filter(w => !w.gone).reverse(),
    });

    // A window opening: what Mutter does on window-created.
    env.open = opts => {
        const w = new Win(opts);
        display.emit('window-created', w);
        return w;
    };

    const Gio = {
        AppInfoCreateFlags: {SUPPORTS_STARTUP_NOTIFICATION: 4},
        DesktopAppInfo: {
            new: id => apps.includes(id)
                ? {
                    launch_uris(uris, ctx) {
                        launches.push({app: id, uris, ctx});
                        return true;
                    },
                }
                : null,
        },
        AppInfo: {
            launch_default_for_uri(uri, _ctx) {
                env.opened.push(uri);
                return true;
            },
            create_from_commandline: (cmd, _name, flags) => ({
                launch_uris(uris, ctx) {
                    if (env.failCmd && cmd.includes(env.failCmd))
                        throw new Error('Failed to execute child process');
                    launches.push({cmd, uris, ctx, flags});
                    return true;
                },
            }),
        },
        DBus: {session: {}},
        DBusExportedObject: {
            wrapJSObject(xml, impl) {
                env.dbus = {
                    xml, impl, exported: false,
                    export(_conn, path) {
                        this.exported = true;
                        this.path = path;
                    },
                    unexport() {
                        this.exported = false;
                    },
                };
                return env.dbus;
            },
        },
    };

    const GioUnix = {DesktopAppInfo: Gio.DesktopAppInfo};
    delete Gio.DesktopAppInfo;   // as if moved, so a use of the old name fails

    const Meta = {
        Window: Win,
        WindowType: {NORMAL: 0, DIALOG: 3},
        MaximizeFlags: {BOTH: 3},
        WindowClientType: {WAYLAND: 0, X11: 1},
        prefs_get_workspaces_only_on_primary: () => env.onlyPrimary,
    };

    const Mtk = {
        Rectangle: class {
            constructor(o) {
                Object.assign(this, o);
            }
        },
    };

    class Extension {
        constructor(metadata) {
            this.metadata = metadata;
        }

        get uuid() {
            return this.metadata.uuid;
        }

        get path() {
            return this.metadata.path;
        }
    }

    // ---- shell UI: just enough to drive the menu and the dialog ----

    class Actor extends Emitter {
        constructor(props = {}) {
            super();
            Object.assign(this, {visible: true, children: [], destroyed: false}, props);
        }

        add_child(c) {
            this.children.push(c);
        }

        destroy() {
            this.destroyed = true;
            this.emit('destroy');
        }
    }

    class MenuItem extends Actor {
        constructor(label = '', kind = 'item') {
            super({label, kind, sensitive: true});
        }

        setSensitive(v) {
            this.sensitive = v;
        }

        activate() {
            if (!this.sensitive)
                throw new Error(`activate on insensitive item "${this.label}"`);
            this.emit('activate');
        }
    }

    class Menu extends Emitter {
        constructor() {
            super();
            this.items = [];
            this.isOpen = false;
        }

        addMenuItem(item) {
            this.items.push(item);
        }

        addAction(title, cb) {
            const item = new MenuItem(title, 'action');
            item.connect('activate', () => cb());
            this.addMenuItem(item);
            return item;
        }

        removeAll() {
            for (const i of this.items)
                i.destroy();
            this.items = [];
        }

        // As in the shell (popupMenu.js): a menu with no visible
        // non-separator item refuses to open and emits nothing.
        isEmpty() {
            return !this.items.some(i => i.kind !== 'separator' && i.visible);
        }

        open() {
            if (this.isOpen || this.isEmpty())
                return;
            this.isOpen = true;
            this.emit('open-state-changed', true);
        }

        close() {
            if (!this.isOpen)
                return;
            this.isOpen = false;
            this.emit('open-state-changed', false);
        }
    }

    const PopupMenu = {
        PopupSeparatorMenuItem: class extends MenuItem {
            constructor(text = '') {
                super(text, 'separator');
            }
        },
        PopupSubMenuMenuItem: class extends MenuItem {
            constructor(text) {
                super(text, 'submenu');
                this.menu = new Menu();
            }
        },
    };

    const PanelMenu = {
        Button: class extends Actor {
            constructor(_align, name, _dontCreateMenu) {
                super({name});
                this.menu = new Menu();
            }
        },
    };

    env.dialogs = [];
    const ModalDialog = {
        ModalDialog: class extends Actor {
            constructor() {
                super({state: 'new', buttons: []});
                this.contentLayout = new Actor();
                env.dialogs.push(this);
            }

            addButton(info) {
                this.buttons.push(info);
            }

            // Like the shell's pushModal(): key focus goes to the initial key
            // focus as it stands when open() runs (else the default button),
            // so setInitialKeyFocus() after open() comes too late.
            open() {
                this.state = 'open';
                this.keyFocus = this.focus ?? 'default button';
                this.selectionAtFocus = this.focus?.selection ?? null;
            }

            setInitialKeyFocus(actor) {
                this.focus = actor;
            }

            // Every descendant of the content of this class, in order.
            findAll(cls) {
                const out = [];
                const walk = a => {
                    if (a instanceof cls)
                        out.push(a);
                    for (const c of a.children ?? [])
                        walk(c);
                };
                walk(this.contentLayout);
                return out;
            }

            // The first descendant of the content of this class.
            find(cls) {
                const walk = a => {
                    if (a instanceof cls)
                        return a;
                    for (const c of a.children ?? []) {
                        const f = walk(c);
                        if (f)
                            return f;
                    }
                    return null;
                };
                return walk(this.contentLayout);
            }

            close() {
                if (this.state !== 'open')
                    return;
                this.state = 'closed';
                this.emit('closed');
                this.destroy();
            }

            press(label) {
                const b = this.buttons.find(x => x.label === label);
                if (!b)
                    throw new Error(`no button "${label}"`);
                b.action();
            }

            // The texts shown, for checks.
            texts() {
                const out = [];
                const walk = a => {
                    for (const k of ['title', 'description'])
                        if (a[k] !== undefined)
                            out.push(a[k]);
                    for (const c of a.children ?? [])
                        walk(c);
                    if (a.list)
                        walk(a.list);
                };
                walk(this.contentLayout);
                return out;
            }
        },
    };

    const Dialog = {
        MessageDialogContent: class extends Actor {},
        ListSection: class extends Actor {
            constructor(props) {
                super(props);
                this.list = new Actor();
            }
        },
        ListSectionItem: class extends Actor {},
    };

    const CheckBox = {
        CheckBox: class extends Actor {
            constructor(label = '') {
                super({label, checked: false});
            }
        },
    };

    const sessionMode = new Emitter();
    sessionMode.isLocked = false;
    const layoutManager = new Emitter();
    layoutManager._startingUp = false;
    env.notifications = [];
    env.notices = [];   // Main.notify, as opposed to notifyError
    const Main = {
        panel: {
            statusArea: {},
            addToStatusArea(role, ind) {
                if (this.statusArea[role])
                    throw new Error(`role ${role} taken`);
                this.statusArea[role] = ind;
                ind.connect('destroy', () => delete this.statusArea[role]);
                return ind;
            },
        },
        sessionMode,
        layoutManager,
        notifyError: (title, body) => env.notifications.push([title, body]),
        notify: (title, body) => env.notices.push([title, body]),
    };
    env.Main = Main;
    env.setLocked = locked => {
        sessionMode.isLocked = locked;
        sessionMode.emit('updated');
    };
    // The menu as text, one line per item; submenu items indented.
    env.menuText = () => {
        const ind = Main.panel.statusArea['locus@gtnewton.github.io'];
        const lines = [];
        for (const i of ind.menu.items) {
            lines.push(i.kind === 'separator' ? `-- ${i.label}`.trimEnd() : i.label);
            for (const j of i.menu?.items ?? [])
                lines.push(`  ${j.label}`);
        }
        return lines;
    };
    // Open the menu and activate the item with this label path.
    env.menuActivate = (...path) => {
        const ind = Main.panel.statusArea['locus@gtnewton.github.io'];
        ind.menu.close();
        ind.menu.open();
        let items = ind.menu.items;
        let item;
        for (const label of path) {
            item = items.find(i => i.label === label);
            if (!item)
                throw new Error(`no menu item "${label}" in ${JSON.stringify(items.map(i => i.label))}`);
            items = item.menu?.items ?? [];
        }
        item.activate();
        ind.menu.close();
    };

    env.global = {
        display,
        workspace_manager: wm,
        create_app_launch_context: (time, ws) => ({time, ws}),
    };
    class ClutterText extends Emitter {
        constructor(text) {
            super();
            this.text = text;
            this.selection = null;
        }

        get_text() {
            return this.text;
        }

        set_text(t) {
            this.text = t;
            this.emit('text-changed');
        }

        set_selection(start, end) {
            this.selection = [start, end];
        }
    }
    const St = {
        Icon: class extends Actor {},
        Label: class extends Actor {},
        Entry: class extends Actor {
            constructor({text = '', ...props} = {}) {
                super(props);
                this.clutter_text = new ClutterText(text);
            }

            get_text() {
                return this.clutter_text.get_text();
            }
        },
    };
    // Shell.WindowTracker: a window's app is "<class>.desktop", named by
    // env.appNames or after its class; classes starting "weird" have no
    // desktop file (a window-backed app).
    env.appNames = {};
    const Shell = {
        WindowTracker: {
            get_default: () => ({
                get_window_app: w => ({
                    is_window_backed: () => w.cls.startsWith('weird'),
                    get_id: () => w.cls.startsWith('weird') ? `window:${w.seq}` : `${w.cls}.desktop`,
                    get_name: () => env.appNames[w.cls] ?? w.cls,
                }),
            }),
        },
    };
    const Clutter = {KEY_Escape: 0xff1b};

    env.mocks = {GLib, Gio, GioUnix, Meta, Mtk, Shell, St, Clutter, Extension, Main, PanelMenu, PopupMenu, ModalDialog, Dialog, CheckBox};
    env.captureConsole = {
        log: m => logs.push(['log', m]),
        warn: m => logs.push(['warn', m]),
        error: m => logs.push(['error', m]),
    };
    return env;
}
