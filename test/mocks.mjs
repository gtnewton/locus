// Minimal stand-ins for the GNOME Shell APIs extension.js uses, with a fake
// clock. Strict on purpose: removing a source or disconnecting a handler that
// doesn't exist throws, as GLib would warn about it.

// Three monitors, in Mutter's (out-of-order) numbering: 0 centre (primary,
// top bar), 1 right, 2 left (offset down in the global layout).
const MONITORS = [
    {x: 2560, y: 0, width: 3840, height: 2160, top: 32},
    {x: 6400, y: 0, width: 2560, height: 1440, top: 0},
    {x: 0, y: 360, width: 2560, height: 1440, top: 0},
];

export function makeEnv({legacy = true, files = {}, apps = []} = {}) {
    let now = 0;
    let nextId = 1;
    const sources = new Map();
    const windows = [];
    const launches = [];
    const logs = [];
    const env = {files, launches, logs, windows, failCmd: null, dbus: null};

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
        build_filenamev: parts => parts.join('/'),
        get_user_config_dir: () => '/home/u/.config',
        get_home_dir: () => '/home/u',
        file_get_contents(path) {
            if (!(path in env.files))
                throw new Error('No such file or directory');
            return [true, new TextEncoder().encode(env.files[path])];
        },
        shell_quote: s => `'${s.replace(/'/g, "'\\''")}'`,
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

    class Win extends Emitter {
        constructor({cls = '', title = '', type = 0, ws = wm.active, actor = true} = {}) {
            super();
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

        is_on_all_workspaces() {
            return this.sticky;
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

    const Meta = {
        Window: Win,
        WindowType: {NORMAL: 0, DIALOG: 3},
        MaximizeFlags: {BOTH: 3},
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
    }

    env.global = {
        display,
        workspace_manager: wm,
        create_app_launch_context: (time, ws) => ({time, ws}),
    };
    env.mocks = {GLib, Gio, Meta, Mtk, Extension};
    env.captureConsole = {
        log: m => logs.push(['log', m]),
        warn: m => logs.push(['warn', m]),
        error: m => logs.push(['error', m]),
    };
    return env;
}
