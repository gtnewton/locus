// Exercise extension.js against the mocks in mocks.mjs: node test/run.mjs
// Checks the logic only. Nothing here proves it runs in a real shell.

import {mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {makeEnv} from './mocks.mjs';

// The extension's modules, with their shell imports rewritten to read the
// mocks. Each setup() loads them afresh from a directory of its own, so
// module-level state (once-per-login flags) starts clean, as at a login.
const ROOT = new URL('..', import.meta.url);
const SOURCES = readdirSync(ROOT).filter(f => f.endsWith('.js')).map(f => {
    const code = readFileSync(new URL(f, ROOT), 'utf8')
        .replace(/^import (\w+) from 'gi:\/\/\w+';$/gm, 'const $1 = globalThis.__mocks.$1;')
        .replace(/^import \{Extension\} from '[^']+';$/m, 'const {Extension} = globalThis.__mocks;')
        .replace(/^import \* as (\w+) from 'resource:[^']+';$/gm, 'const $1 = globalThis.__mocks.$1;');
    if (/^import .* from '(?!\.\/)/m.test(code))
        throw new Error(`${f}: an import was not rewritten`);
    return [f, code];
});
const LOAD_ROOT = mkdtempSync(join(tmpdir(), 'locus-test-'));
process.on('exit', () => rmSync(LOAD_ROOT, {recursive: true, force: true}));
const CONFIG_PATH = '/home/u/.config/locus/config.json';
const EXT_PATH = '/home/u/.local/share/gnome-shell/extensions/locus@gtnewton.github.io';
const DEFAULT_PATH = `${EXT_PATH}/default-config.json`;
const DEFAULT_TEXT = readFileSync(new URL('../default-config.json', import.meta.url), 'utf8');
// One 1920x1080 monitor with a 32px top bar.
const ONE_MONITOR = [{x: 0, y: 0, width: 1920, height: 1080, top: 32}];

const CONFIG = {
    log: true,
    guardMs: 4000,
    claimMs: 15000,
    rules: [
        {match: '^thunderbird', slots: [{monitor: 'left', x: 725, width: 1765, sticky: true}]},
        {match: '^org\\.gnome\\.Ptyxis$', slots: [{monitor: 'centre', maximize: true}]},
        {
            match: '^firefox', slots: [
                {monitor: 'right', width: 1920, height: 1080},
                {monitor: 'right', x: 640, y: 360, width: 1920, height: 1080},
            ],
        },
        {match: '^oxygen', slots: [{monitor: 'centre'}]},
    ],
    layouts: {
        proj: {
            items: [
                {
                    argv: ['ptyxis', '--working-directory', "~/proj/it's 100%"],
                    match: '^org\\.gnome\\.Ptyxis$', slot: {monitor: 'centre', width: '50%'},
                },
                {argv: ['ptyxis'], match: '^org\\.gnome\\.Ptyxis$', slot: {monitor: 'centre', x: '50%', width: '50%'}},
                {app: 'firefox', uris: ['https://example.org'], match: '^firefox', slot: {monitor: 'left', maximize: true}},
            ],
        },
        xml: {
            workspace: 'current',
            items: [{argv: ['oxygen'], match: '^oxygen', title: 'Oxygen XML Editor', slot: {monitor: 'centre', maximize: true}}],
        },
        broken: {items: [{app: 'x', argv: ['y'], match: 'a'}]},
        partial: {items: [{argv: ['ok'], match: '^ok$'}, {match: '^nolaunch'}]},
        nowin: {items: [{argv: ['ghost'], match: '^ghost$'}]},
        fixed: {workspace: 9, items: [{argv: ['ptyxis'], match: '^org\\.gnome\\.Ptyxis$'}]},
        badws: {workspace: 0, items: [{argv: ['ptyxis'], match: 'x'}]},
    },
};

let loadCount = 0;
let failures = 0;
let passes = 0;

async function setup(opts = {}) {
    const env = makeEnv({
        apps: ['firefox.desktop'],
        files: {[CONFIG_PATH]: JSON.stringify(opts.config ?? CONFIG), [DEFAULT_PATH]: DEFAULT_TEXT},
        ...opts,
    });
    opts.beforeEnable?.(env);
    globalThis.__mocks = env.mocks;
    globalThis.global = env.global;
    Object.assign(console, env.captureConsole);
    const dir = join(LOAD_ROOT, String(++loadCount));
    mkdirSync(dir);
    for (const [f, code] of SOURCES)
        writeFileSync(join(dir, f), code);
    const mod = await import(pathToFileURL(join(dir, 'extension.js')).href);
    const ext = new mod.default({uuid: 'locus@gtnewton.github.io', path: EXT_PATH});
    ext.enable();
    env.ext = ext;
    env.dbusCall = (method, ...args) => env.dbus.impl[method](...args);
    // A window on workspace 1 so that it isn't empty.
    env.other = new env.Win({cls: 'other', ws: env.wm.list[0]});
    return env;
}

// Open a window and let first-frame (fallback timer) and the guard run.
function openSettled(env, opts) {
    const w = env.open(opts);
    env.tick(1000);
    env.tick(0);
    return w;
}

function check(name, cond, detail = '') {
    if (cond) {
        passes++;
    } else {
        failures++;
        process.stdout.write(`FAIL ${name}${detail ? `: ${detail}` : ''}\n`);
    }
}

function eq(name, actual, expected) {
    const a = JSON.stringify(actual), e = JSON.stringify(expected);
    check(name, a === e, `got ${a}, expected ${e}`);
}

function throws(name, fn, re) {
    try {
        fn();
        check(name, false, 'did not throw');
    } catch (e) {
        check(name, re.test(e.message), `threw "${e.message}"`);
    }
}

function noLeaks(name, env) {
    env.ext.disable();
    eq(`${name}: sources after disable`, env.sourceCount(), 0);
    eq(`${name}: display handlers after disable`, env.global.display.handlerCount(), 0);
    eq(`${name}: shell handlers after disable`,
        env.Main.sessionMode.handlerCount() + env.Main.layoutManager.handlerCount(), 0);
    eq(`${name}: indicator removed`, Object.keys(env.Main.panel.statusArea), []);
    check(`${name}: no dialog left open`, env.dialogs.every(d => d.state !== 'open'));
    const winHandlers = env.windows.reduce((n, w) => n + w.handlerCount() + (w.actor?.handlerCount() ?? 0), 0);
    eq(`${name}: window handlers after disable`, winHandlers, 0);
    check(`${name}: D-Bus unexported`, !env.dbus.exported);
}

const scenarios = {
    async configParsing() {
        const env = await setup();
        eq('layouts loaded (broken and badws skipped)', env.dbusCall('Layouts'),
            ['proj', 'xml', 'partial', 'nowin', 'fixed']);
        check('error logged for broken item', env.logs.some(([l, m]) => l === 'error' && /layout "broken" item 1/.test(m)));
        check('error logged for bad workspace', env.logs.some(([l, m]) => l === 'error' && /layout "badws": "workspace"/.test(m)));
        check('error logged for partial item 2', env.logs.some(([l, m]) => l === 'error' && /layout "partial" item 2/.test(m)));
        check('D-Bus exported at /io/github/gtnewton/Locus', env.dbus.exported && env.dbus.path === '/io/github/gtnewton/Locus');
        throws('Launch unknown layout', () => env.dbusCall('Launch', 'broken'), /no layout named "broken"/);
        noLeaks('configParsing', env);
    },

    async shippedConfig() {
        const shipped = JSON.parse(readFileSync(new URL('../config.json', import.meta.url), 'utf8'));
        const env = await setup({config: shipped});
        eq('no config errors', env.logs.filter(([l]) => l === 'error'), []);
        env.dbusCall('Launch', 'example');
        eq('example launches three items', env.launches.length, 3);
        const ff = openSettled(env, {cls: 'firefox'});
        check('layout firefox on the left monitor', ff.max === 3 && ff.get_monitor() === 2);
        const ffHand = openSettled(env, {cls: 'firefox'});
        eq('hand-opened firefox on the right monitor', [ffHand.rect.x, ffHand.rect.y], [6400, 0]);
        noLeaks('shippedConfig', env);
    },

    async missingConfig() {
        const env = await setup({files: {}});
        eq('no layouts', env.dbusCall('Layouts'), []);
        check('error logged', env.logs.some(([l, m]) => l === 'error' && /cannot read/.test(m)));
        const w = openSettled(env, {cls: 'thunderbird'});
        eq('window untouched', w.rect, {x: 3000, y: 300, width: 800, height: 600});
        noLeaks('missingConfig', env);
    },

    async passiveStickyAndLateClass() {
        const env = await setup();
        const w = env.open({cls: ''});
        w.setClass('thunderbird');
        env.tick(1000);
        env.tick(0);
        eq('thunderbird in its slot', w.rect, {x: 725, y: 360, width: 1765, height: 1440});
        check('thunderbird sticky', w.sticky);
        env.tick(4000);
        eq('guard over: no sources left', env.sourceCount(), 0);
        noLeaks('passiveSticky', env);
    },

    async launchAndClaim() {
        const env = await setup();
        const id = env.dbusCall('Launch', 'proj');
        eq('instance id', id, 'proj-1');
        const ws2 = env.wm.list[1];
        check('empty last workspace activated', env.wm.active === ws2);
        eq('three launches', env.launches.length, 3);
        eq('argv quoted, ~ expanded, % doubled', env.launches[0].cmd,
            "'ptyxis' '--working-directory' '/home/u/proj/it'\\''s 100%%'");
        eq('startup notification flag', env.launches[0].flags, 4);
        eq('launch context workspace', env.launches.map(l => l.ctx.ws), [1, 1, 1]);
        eq('desktop app with uris', [env.launches[2].app, env.launches[2].uris], ['firefox.desktop', ['https://example.org']]);

        // Firefox hands off to the running copy, whose window lands on workspace 1.
        const ff = openSettled(env, {cls: 'firefox', ws: env.wm.list[0]});
        check('firefox moved to the layout workspace', ff.ws === ws2);
        eq('firefox maximized on the left monitor', [ff.max, ff.get_monitor()], [3, 2]);

        const t1 = openSettled(env, {cls: 'org.gnome.Ptyxis'});
        const t2 = openSettled(env, {cls: 'org.gnome.Ptyxis'});
        eq('ptyxis 1 left half of centre', t1.rect, {x: 2560, y: 32, width: 1920, height: 2128});
        eq('ptyxis 2 right half of centre', t2.rect, {x: 4480, y: 32, width: 1920, height: 2128});
        eq('List', env.dbusCall('List'), [['proj-1', 'proj', 2, 3, 0]]);

        // Passive slots were not used by the claimed windows.
        const ffHand = openSettled(env, {cls: 'firefox'});
        eq('hand-opened firefox gets passive slot 0', ffHand.rect, {x: 6400, y: 0, width: 1920, height: 1080});
        const tHand = openSettled(env, {cls: 'org.gnome.Ptyxis'});
        check('hand-opened ptyxis gets the passive rule', tHand.max === 3);

        env.tick(20000);
        eq('instance outlives claimMs once complete', env.dbusCall('List').length, 1);

        env.dbusCall('Close', 'proj');
        eq('claimed windows asked to close', [ff.deleted, t1.deleted, t2.deleted], [1, 1, 1]);
        eq('other windows left alone', [ffHand.deleted, tHand.deleted], [0, 0]);
        ff.unmanage();
        t1.unmanage();
        eq('instance stays while a window is open', env.dbusCall('List').length, 1);
        t2.unmanage();
        eq('instance ends with its last window', env.dbusCall('List'), []);
        noLeaks('launchAndClaim', env);
    },

    async titleWait() {
        const env = await setup();
        env.dbusCall('Launch', 'xml');
        check('"current" does not switch workspace', env.wm.active === env.wm.list[0]);
        const splash = env.open({cls: 'oxygen', title: ''});
        env.tick(2000);
        check('held while the title is wrong', splash.max === 0 && splash.rect.x === 3000);
        splash.setTitle('Untitled - Oxygen XML Editor');
        env.tick(1000);
        env.tick(0);
        check('claimed once the title matches', splash.max === 3);
        eq('List', env.dbusCall('List'), [['xml-1', 'xml', 1, 1, 0]]);

        // A title that never matches falls back to the passive rule at expiry.
        env.dbusCall('Launch', 'xml');
        const other = env.open({cls: 'oxygen', title: 'Licence'});
        env.tick(14000);
        check('still held before expiry', other.rect.x === 3000);
        env.tick(1000);
        check('warned about the missing window', env.logs.some(([l, m]) => l === 'warn' && /xml-2: no window matching/.test(m)));
        env.tick(1000);
        env.tick(0);
        eq('then placed by the passive rule', other.rect, {x: 2560, y: 32, width: 3840, height: 2128});
        env.tick(4000);
        eq('title handler gone once placed (unmanaged + wm-class remain)', other.handlerCount(), 2);
        eq('xml-2 ended', env.dbusCall('List').map(r => r[0]), ['xml-1']);
        noLeaks('titleWait', env);
    },

    // Oxygen XML on GNOME 50: the splash is a normal window of the app's own
    // class and title, claimed first; the real window follows it.
    async splashScreen() {
        const env = await setup();
        env.dbusCall('Launch', 'xml');
        const splash = env.open({cls: 'oxygen', title: 'Oxygen XML Editor'});
        env.tick(3000);
        eq('splash claimed', env.dbusCall('List'), [['xml-1', 'xml', 1, 1, 0]]);
        splash.unmanage();
        eq('splash gone: waiting again, instance kept', env.dbusCall('List'), [['xml-1', 'xml', 1, 0, 1]]);
        check('logged the re-arm', env.logs.some(([, m]) => /closed soon after it was claimed/.test(m)));
        env.tick(14000);   // a fresh claimMs from the splash going, not from the launch
        const main = openSettled(env, {cls: 'oxygen', title: 'Untitled - Oxygen XML Editor'});
        check('real window claimed and placed', main.max === 3);
        eq('List', env.dbusCall('List'), [['xml-1', 'xml', 1, 1, 0]]);
        env.dbusCall('Close', 'xml-1');
        eq('Close asks the real window', main.deleted, 1);
        main.unmanage();
        eq('instance ends', env.dbusCall('List'), []);

        // Closing the layout before claimMs is up is not a splash: no re-arm.
        env.dbusCall('Launch', 'xml');
        const w = openSettled(env, {cls: 'oxygen', title: 'Oxygen XML Editor'});
        env.dbusCall('Close', 'xml-2');
        w.unmanage();
        eq('closed by Close: instance ends', env.dbusCall('List'), []);

        // A window closed by hand after claimMs is gone for good.
        env.dbusCall('Launch', 'xml');
        const late = openSettled(env, {cls: 'oxygen', title: 'Oxygen XML Editor'});
        env.tick(15000);
        late.unmanage();
        eq('closed after claimMs: instance ends', env.dbusCall('List'), []);

        // Re-armed but no window comes: the usual expiry warning, then the end.
        env.dbusCall('Launch', 'xml');
        const s2 = env.open({cls: 'oxygen', title: 'Oxygen XML Editor'});
        env.tick(1000);
        s2.unmanage();
        env.tick(15000);
        check('expiry warns after a re-arm', env.logs.some(([l, m]) => l === 'warn' && /xml-4: no window matching/.test(m)));
        eq('and the instance ends', env.dbusCall('List'), []);
        noLeaks('splashScreen', env);
    },

    async newUsesEmptyWorkspaceInView() {
        const env = await setup();
        const ws3 = env.wm.append_new_workspace(false, 0);
        new env.Win({cls: 'busy', ws: ws3});
        const ws2 = env.wm.list[1];
        ws2.activate(1);
        env.dbusCall('Launch', 'proj');
        check('the empty workspace in view, though not the last', env.wm.active === ws2);
        eq('no workspace added', env.wm.list.length, 3);
        eq('launch context workspace', env.launches.map(l => l.ctx.ws), [1, 1, 1]);
        env.tick(15000);
        noLeaks('newUsesEmptyWorkspaceInView', env);
    },

    async desktopIconsDontOccupy() {
        const env = await setup();
        // Desktop icons: one skip-taskbar window per monitor, on the workspace in view.
        const ws2 = env.wm.list[1];
        ws2.activate(1);
        for (let i = 0; i < 3; i++)
            new env.Win({cls: 'gjs', ws: ws2, skipTaskbar: true});
        env.dbusCall('Launch', 'proj');
        check('launched where the icons are', env.wm.active === ws2);
        eq('no workspace added', env.wm.list.length, 2);
        env.tick(15000);
        noLeaks('desktopIconsDontOccupy', env);
    },

    async desktopIconsOnLastWorkspace() {
        const env = await setup();
        new env.Win({cls: 'gjs', ws: env.wm.list[1], skipTaskbar: true});
        env.dbusCall('Launch', 'proj');
        check('from a busy workspace, the empty last one is used', env.wm.active === env.wm.list[1]);
        eq('and none added', env.wm.list.length, 2);
        env.tick(15000);
        noLeaks('desktopIconsOnLastWorkspace', env);
    },

    async launchQueue() {
        const env = await setup();
        env.dbusCall('Launch', 'proj');
        const id2 = env.dbusCall('Launch', 'nowin');
        eq('second launch queued', env.dbusCall('List'), [['proj-1', 'proj', 2, 0, 3], ['nowin-2', 'nowin', 0, 0, 1]]);
        eq('queued layout not launched yet', env.launches.length, 3);
        throws('Close ambiguous? no: distinct layouts resolve', () => env.dbusCall('Close', 'missing'), /no instance "missing"/);

        openSettled(env, {cls: 'org.gnome.Ptyxis'});
        eq('queued layout launched after the first window', env.launches.length, 4);
        eq('onto a new workspace', env.wm.list.length, 3);
        check('which is now active', env.wm.active === env.wm.list[2]);
        eq('List', env.dbusCall('List'), [['proj-1', 'proj', 2, 1, 2], [id2, 'nowin', 3, 0, 1]]);

        env.tick(15000);
        eq('nowin and proj expectations expired', env.dbusCall('List'), [['proj-1', 'proj', 2, 1, 0]]);
        noLeaks('launchQueue', env);
    },

    async queueFreedByExpiry() {
        const env = await setup();
        env.dbusCall('Launch', 'nowin');
        env.dbusCall('Launch', 'proj');
        env.tick(15000);
        eq('nowin ended, proj started', env.dbusCall('List'), [['proj-2', 'proj', 2, 0, 3]]);
        eq('proj reuses the empty workspace', env.wm.list.length, 2);
        noLeaks('queueFreedByExpiry', env);
    },

    async launchFailure() {
        const env = await setup();
        env.failCmd = 'ghost';
        eq('id still returned', env.dbusCall('Launch', 'nowin'), 'nowin-1');
        eq('instance ended at once', env.dbusCall('List'), []);
        check('error logged', env.logs.some(([l, m]) => l === 'error' && /cannot launch ghost/.test(m)));
        env.dbusCall('Launch', 'proj');
        eq('launch slot released after the failure', env.dbusCall('List'), [['proj-2', 'proj', 2, 0, 3]]);
        noLeaks('launchFailure', env);
    },

    async release() {
        const env = await setup();
        env.dbusCall('Launch', 'proj');
        const t1 = env.open({cls: 'org.gnome.Ptyxis'});
        env.tick(1000);          // guard running now
        env.dbusCall('Release', 'proj-1');
        eq('released window untracked', t1.handlerCount() + t1.actor.handlerCount(), 0);
        eq('instance gone', env.dbusCall('List'), []);
        eq('no sources left', env.sourceCount(), 0);
        const t2 = openSettled(env, {cls: 'org.gnome.Ptyxis'});
        check('expectations cancelled: next ptyxis follows the passive rule', t2.max === 3);
        check('released window not closed', t1.deleted === 0);
        noLeaks('release', env);
    },

    async ambiguousAndQueuedClose() {
        const env = await setup();
        env.dbusCall('Launch', 'proj');
        env.dbusCall('Launch', 'proj');
        throws('layout name with two instances', () => env.dbusCall('Close', 'proj'), /has 2 instances: proj-1, proj-2/);
        env.dbusCall('Close', 'proj-2');
        eq('queued instance closed', env.dbusCall('List').map(r => r[0]), ['proj-1']);
        env.dbusCall('Close', 'proj');
        eq('instance with no windows ends on Close', env.dbusCall('List'), []);
        eq('nothing launched for the closed queued instance', env.launches.length, 3);
        noLeaks('ambiguousAndQueuedClose', env);
    },

    async reload() {
        const env = await setup();
        env.files[CONFIG_PATH] = JSON.stringify({rules: [], layouts: {only: {items: [{argv: ['a'], match: 'a'}]}}});
        env.dbusCall('Reload');
        eq('layouts replaced', env.dbusCall('Layouts'), ['only']);
        env.files[CONFIG_PATH] = '{not json';
        throws('bad JSON rejected', () => env.dbusCall('Reload'), /cannot read/);
        eq('old config kept', env.dbusCall('Layouts'), ['only']);
        noLeaks('reload', env);
    },

    async reloadWithPlacedWindow() {
        const env = await setup();
        const tb = openSettled(env, {cls: 'thunderbird'});
        env.dbusCall('Reload');
        tb.unmanage();
        const tb2 = openSettled(env, {cls: 'thunderbird'});
        eq('slot usable after reload', tb2.rect, {x: 725, y: 360, width: 1765, height: 1440});
        noLeaks('reloadWithPlacedWindow', env);
    },

    async workspaceRemoved() {
        const env = await setup();
        env.dbusCall('Launch', 'proj');
        env.wm.list.splice(1, 1);          // the shell removed it
        env.wm.active = env.wm.list[0];
        const t = openSettled(env, {cls: 'org.gnome.Ptyxis'});
        check('claimed but left on its own workspace', t.ws === env.wm.list[0] && t.rect.width === 1920);
        eq('List reports no workspace', env.dbusCall('List')[0][2], 0);
        noLeaks('workspaceRemoved', env);
    },

    async fixedWorkspacePastEnd() {
        const env = await setup();
        env.dbusCall('Launch', 'fixed');
        eq('falls back to the empty last workspace', env.dbusCall('List'), [['fixed-1', 'fixed', 2, 0, 1]]);
        noLeaks('fixedWorkspacePastEnd', env);
    },

    async disableMidFlight() {
        const env = await setup();
        env.dbusCall('Launch', 'proj');
        env.dbusCall('Launch', 'xml');
        env.open({cls: 'oxygen', title: ''});           // waiting for a title
        env.open({cls: 'org.gnome.Ptyxis'});               // waiting for first frame
        const g = env.open({cls: 'thunderbird'});
        env.tick(1000);                                 // guarding
        check('guard active', g.handlerCount() > 2);
        noLeaks('disableMidFlight', env);
    },

    async modernMaximizeApi() {
        const env = await setup({legacy: false});
        env.dbusCall('Launch', 'proj');
        const ff = openSettled(env, {cls: 'firefox'});
        check('GNOME 49+ maximize path', ff.is_maximized() && ff.get_monitor() === 2);
        noLeaks('modernMaximizeApi', env);
    },

    // The app moves the window in the same main-loop pass as the guard's
    // timer (seen with VS Code restoring its own bounds). The idle check
    // queued by the move loses to the timer, so the guard must check again
    // itself before letting go.
    async lateMoveAtGuardEnd() {
        const env = await setup();
        const slot = {x: 725, y: 360, width: 1765, height: 1440};
        const w = env.open({cls: 'thunderbird', title: 'Inbox'});
        env.tick(1000);                                 // first frame: guard starts, due at 5000
        eq('placed', w.rect, slot);
        env.mocks.GLib.timeout_add(-100, 4000, () => {  // the app, at 5000, ahead of the timer
            w.move_frame(false, 6400, 0);
            return false;
        });
        env.tick(4000);
        eq('late move put back', w.rect, slot);
        check('re-apply logged with the title',
            env.logs.some(([, m]) => /thunderbird "Inbox": moved away at the end of the guard, re-applying \(1\)/.test(m)));
        check('still guarding after the late move', env.sourceCount() > 0);
        env.tick(4000);
        eq('guard over', env.sourceCount(), 0);
        check('settled in its slot',
            env.logs.some(([, m]) => /thunderbird "Inbox": settled at 725,360 1765x1440$/.test(m)));
        noLeaks('lateMoveAtGuardEnd', env);
    },

    // An app that keeps moving itself: give up, and say it ended out of place.
    async stubbornWindow() {
        const env = await setup();
        const w = env.open({cls: 'thunderbird', title: 'Inbox'});
        const stuck = {x: 6400, y: 0, width: 800, height: 600};
        w.rect = {...stuck};
        w.move_frame = w.move_resize_frame = function () {
            this.emit('position-changed');
        };
        env.tick(1000);
        env.tick(60000);
        eq('guard over', env.sourceCount(), 0);
        check('gave up after the limit',
            env.logs.some(([, m]) => /thunderbird "Inbox": giving up after 12 tries/.test(m)));
        check('out-of-place warning names actual and wanted geometry',
            env.logs.some(([l, m]) => l === 'warn' &&
                /thunderbird "Inbox": ended out of place at 6400,0 800x600; wanted 725,360 1765x1440/.test(m)));
        check('no "settled" for a window out of place', !env.logs.some(([, m]) => /settled at/.test(m)));
        noLeaks('stubbornWindow', env);
    },

    async menuStructure() {
        const env = await setup();
        eq('indicator in the panel', Object.keys(env.Main.panel.statusArea), ['locus@gtnewton.github.io']);
        env.menuActivate('proj');
        eq('menu launched proj', env.dbusCall('List').map(r => r[0]), ['proj-1']);
        env.Main.panel.statusArea['locus@gtnewton.github.io'].menu.open();
        eq('menu while windows are expected', env.menuText(), [
            '-- Launch', 'proj', 'xml', 'partial', 'nowin', 'fixed',
            '-- Running', 'proj-1 · workspace 2 · 0 windows · 3 expected',
            '  Go to workspace', '  Release (leave windows open)', '  Cancel launch',
            '--', 'Save window positions as rules', 'Save this workspace as a layout…', 'Edit config…', 'Reload config',
        ]);
        openSettled(env, {cls: 'org.gnome.Ptyxis'});
        env.Main.panel.statusArea['locus@gtnewton.github.io'].menu.close();
        env.Main.panel.statusArea['locus@gtnewton.github.io'].menu.open();
        eq('menu rebuilt on open', env.menuText()[7], 'proj-1 · workspace 2 · 1 window · 2 expected');
        eq('close item once it has a window', env.menuText()[10], '  Close windows…');

        env.wm.active = env.wm.list[0];
        env.menuActivate('proj-1 · workspace 2 · 1 window · 2 expected', 'Go to workspace');
        check('Go to workspace activates it', env.wm.active === env.wm.list[1]);

        env.files[CONFIG_PATH] = '{not json';
        env.menuActivate('Reload config');
        eq('menu error becomes a notification', env.notifications.map(n => n[0]), ['Locus: cannot reload config.json']);
        noLeaks('menuStructure', env);
    },

    async menuNoLayouts() {
        const env = await setup({files: {}});
        env.Main.panel.statusArea['locus@gtnewton.github.io'].menu.open();
        eq('placeholder when there are no layouts', env.menuText(), ['-- Launch', 'No layouts in config.json', '--', 'Save window positions as rules', 'Save this workspace as a layout…', 'Edit config…', 'Reload config']);
        check('placeholder insensitive', !env.Main.panel.statusArea['locus@gtnewton.github.io'].menu.items[1].sensitive);
        noLeaks('menuNoLayouts', env);
    },

    async defaultConfigFallback() {
        // No user config: the built-in default, on a single 1080p monitor.
        const env = await setup({files: {[DEFAULT_PATH]: DEFAULT_TEXT}, monitors: ONE_MONITOR});
        eq('no config errors', env.logs.filter(([l]) => l === 'error'), []);
        eq('default layouts', env.dbusCall('Layouts'), ['Files + Text Editor', 'Files, maximised']);
        env.Main.panel.statusArea['locus@gtnewton.github.io'].menu.open();
        eq('menu says the config is the built-in one', env.menuText()[0], '-- Launch (built-in examples)');
        env.menuActivate('Files + Text Editor');
        eq('two items launched', env.launches.map(l => l.cmd),
            ["'nautilus' '--new-window' '/home/u'", "'gnome-text-editor' '--new-window'"]);
        const files = openSettled(env, {cls: 'org.gnome.Nautilus'});
        const editor = openSettled(env, {cls: 'org.gnome.TextEditor'});
        eq('Files on the left half', files.rect, {x: 0, y: 32, width: 960, height: 1048});
        eq('Text Editor on the right half', editor.rect, {x: 960, y: 32, width: 960, height: 1048});
        env.dbusCall('Launch', 'Files, maximised');
        const big = openSettled(env, {cls: 'org.gnome.Nautilus'});
        check('maximised Files', big.max === 3 && big.get_monitor() === 0);
        noLeaks('defaultConfigFallback', env);
    },

    async defaultConfigOnThreeMonitors() {
        const env = await setup({files: {[DEFAULT_PATH]: DEFAULT_TEXT}});
        env.dbusCall('Launch', 'Files + Text Editor');
        const files = openSettled(env, {cls: 'org.gnome.Nautilus'});
        const editor = openSettled(env, {cls: 'org.gnome.TextEditor'});
        eq('Files on the centre monitor, left half', files.rect, {x: 2560, y: 32, width: 1920, height: 2128});
        eq('Text Editor on the centre monitor, right half', editor.rect, {x: 4480, y: 32, width: 1920, height: 2128});
        noLeaks('defaultConfigOnThreeMonitors', env);
    },

    async brokenUserConfigDoesNotFallBack() {
        const env = await setup({files: {[CONFIG_PATH]: '{not json', [DEFAULT_PATH]: DEFAULT_TEXT}});
        check('error names the user file',
            env.logs.some(([l, m]) => l === 'error' && m.includes(`cannot read ${CONFIG_PATH}`)));
        eq('no layouts, not the default ones', env.dbusCall('Layouts'), []);
        noLeaks('brokenUserConfigDoesNotFallBack', env);
    },

    async reloadFallsBackWhenUserConfigRemoved() {
        const env = await setup();
        delete env.files[CONFIG_PATH];
        env.dbusCall('Reload');
        eq('default layouts after the user file is gone', env.dbusCall('Layouts'),
            ['Files + Text Editor', 'Files, maximised']);
        noLeaks('reloadFallsBackWhenUserConfigRemoved', env);
    },

    async editConfigCreatesFromDefault() {
        const env = await setup({files: {[DEFAULT_PATH]: DEFAULT_TEXT}});
        env.menuActivate('Edit config…');
        eq('default copied verbatim', env.files[CONFIG_PATH], DEFAULT_TEXT);
        eq('config dir created', env.dirs, ['/home/u/.config/locus']);
        eq('opened in the default app', env.opened, [`file://${CONFIG_PATH}`]);
        env.Main.panel.statusArea['locus@gtnewton.github.io'].menu.open();
        eq('menu now reads the user file', env.menuText()[0], '-- Launch');
        env.files[CONFIG_PATH] = JSON.stringify({layouts: {mine: {items: [{argv: ['a'], match: 'a'}]}}});
        env.menuActivate('Edit config…');
        eq('existing file not overwritten', JSON.parse(env.files[CONFIG_PATH]).layouts.mine.items.length, 1);
        eq('opened again', env.opened.length, 2);
        eq('no notifications', env.notifications, []);
        noLeaks('editConfigCreatesFromDefault', env);
    },

    async editConfigFailure() {
        const env = await setup({files: {[DEFAULT_PATH]: DEFAULT_TEXT}});
        env.readOnly = true;
        env.menuActivate('Edit config…');
        eq('error becomes a notification', env.notifications.map(n => n[0]), ['Locus: cannot open config.json']);
        eq('nothing opened', env.opened, []);
        eq('still on the default', env.dbusCall('Layouts'), ['Files + Text Editor', 'Files, maximised']);
        noLeaks('editConfigFailure', env);
    },

    async menuCancelAndRelease() {
        const env = await setup();
        env.dbusCall('Launch', 'nowin');
        env.menuActivate('nowin-1 · workspace 2 · 0 windows · 1 expected', 'Cancel launch');
        eq('cancelled without a dialog', [env.dbusCall('List'), env.dialogs.length], [[], 0]);

        env.dbusCall('Launch', 'proj');
        const t = openSettled(env, {cls: 'org.gnome.Ptyxis'});
        env.menuActivate('proj-2 · workspace 2 · 1 window · 2 expected', 'Release (leave windows open)');
        eq('released from the menu', env.dbusCall('List'), []);
        check('released window left open', t.deleted === 0);
        noLeaks('menuCancelAndRelease', env);
    },

    async confirmClose() {
        const env = await setup();
        env.dbusCall('Launch', 'proj');
        const t1 = openSettled(env, {cls: 'org.gnome.Ptyxis', title: 'build'});
        const t2 = openSettled(env, {cls: 'org.gnome.Ptyxis', title: ''});
        const row = 'proj-1 · workspace 2 · 2 windows · 1 expected';

        env.menuActivate(row, 'Close windows…');
        const d1 = env.dialogs.at(-1);
        eq('dialog open', d1.state, 'open');
        eq('nothing closed before confirming', [t1.deleted, t2.deleted], [0, 0]);
        check('dialog names the instance and warns about terminals',
            d1.texts()[0] === 'Close proj-1?' && /Terminals end whatever is running/.test(d1.texts()[1]));
        eq('dialog lists the windows', d1.texts().slice(2), ['2 windows', 'build', 'org.gnome.Ptyxis', '(untitled)', 'org.gnome.Ptyxis']);
        eq('Escape cancels', d1.buttons.find(b => b.label === 'Cancel').key, 0xff1b);
        d1.press('Cancel');
        eq('cancel closes nothing', [d1.state, t1.deleted, t2.deleted], ['closed', 0, 0]);

        env.menuActivate(row, 'Close windows…');
        const d2 = env.dialogs.at(-1);
        // A window claimed while the dialog is open wasn't listed: keep it.
        const ff = openSettled(env, {cls: 'firefox'});
        d2.press('Close windows');
        eq('listed windows asked to close', [t1.deleted, t2.deleted], [1, 1]);
        eq('window claimed after the dialog opened left alone', ff.deleted, 0);

        // Confirming after the instance ended does nothing.
        env.menuActivate('proj-1 · workspace 2 · 3 windows', 'Close windows…');
        const d3 = env.dialogs.at(-1);
        env.dbusCall('Release', 'proj-1');
        d3.press('Close windows');
        eq('no close after the instance ended', [t1.deleted, ff.deleted, env.notifications], [1, 0, []]);
        noLeaks('confirmClose', env);
    },

    async lockKeepsState() {
        const env = await setup();
        env.dbusCall('Launch', 'proj');
        const t = openSettled(env, {cls: 'org.gnome.Ptyxis'});
        env.menuActivate('proj-1 · workspace 2 · 1 window · 2 expected', 'Close windows…');
        const ind = env.Main.panel.statusArea['locus@gtnewton.github.io'];
        ind.menu.open();
        env.setLocked(true);
        check('indicator hidden while locked', !ind.visible);
        check('menu closed on lock', !ind.menu.isOpen);
        eq('dialog closed on lock', env.dialogs[0].state, 'closed');
        eq('nothing closed by locking', t.deleted, 0);
        env.setLocked(false);
        check('indicator back after unlock', ind.visible);
        eq('instance survives the lock', env.dbusCall('List').map(r => r[0]), ['proj-1']);
        noLeaks('lockKeepsState', env);
    },

    async disableWithDialogOpen() {
        const env = await setup();
        env.dbusCall('Launch', 'proj');
        openSettled(env, {cls: 'org.gnome.Ptyxis'});
        env.menuActivate('proj-1 · workspace 2 · 1 window · 2 expected', 'Close windows…');
        noLeaks('disableWithDialogOpen', env);
    },

    async autostartAtLogin() {
        const config = {...CONFIG, autostart: ['proj', 'missing', 'broken', 'nowin']};
        const env = await setup({config, beforeEnable: e => (e.Main.layoutManager._startingUp = true)});
        eq('nothing launched while the shell starts up', env.launches.length, 0);
        check('unknown and broken layouts reported',
            ['missing', 'broken'].every(n => env.logs.some(([l, m]) => l === 'error' && m.includes(`autostart: no usable layout named "${n}"`))));
        env.Main.layoutManager._startingUp = false;
        env.Main.layoutManager.emit('startup-complete');
        eq('autostart launched at startup-complete', env.dbusCall('List').map(r => r[0]), ['proj-1', 'nowin-2']);
        eq('startup handler gone', env.Main.layoutManager.handlerCount(), 0);
        env.ext.disable();
        env.ext.enable();
        eq('not again on re-enable', env.launches.length, 3);
        noLeaks('autostartAtLogin', env);
    },

    async autostartWhenEnabledLater() {
        const env = await setup({config: {...CONFIG, autostart: ['xml']}});
        eq('launched at once when the shell is up', env.dbusCall('List').map(r => r[0]), ['xml-1']);
        noLeaks('autostartWhenEnabledLater', env);
    },

    async autostartDisabledBeforeStartup() {
        const env = await setup({config: {...CONFIG, autostart: ['xml']},
            beforeEnable: e => (e.Main.layoutManager._startingUp = true)});
        env.ext.disable();
        env.Main.layoutManager._startingUp = false;
        env.ext.enable();
        eq('still runs if it never got the chance', env.dbusCall('List').map(r => r[0]), ['xml-1']);
        noLeaks('autostartDisabledBeforeStartup', env);
    },

    async autostartNotAnArray() {
        const env = await setup({config: {...CONFIG, autostart: 'proj'}});
        eq('nothing launched', env.launches.length, 0);
        check('error logged', env.logs.some(([l, m]) => l === 'error' && /"autostart" must be an array/.test(m)));
        noLeaks('autostartNotAnArray', env);
    },

    // Locus switched on with windows already open.
    async sweepOnFirstEnable() {
        let tb, ff1, ff2, stray, dlg;
        const env = await setup({beforeEnable: e => {
            ff1 = new e.Win({cls: 'firefox'});
            tb = new e.Win({cls: 'thunderbird'});
            stray = new e.Win({cls: 'gedit'});
            dlg = new e.Win({cls: 'firefox', type: 3});
            ff2 = new e.Win({cls: 'firefox'});
        }});
        eq('thunderbird placed at once', tb.rect, {x: 725, y: 360, width: 1765, height: 1440});
        check('thunderbird made sticky', tb.sticky);
        eq('older firefox takes slot 0', ff1.rect, {x: 6400, y: 0, width: 1920, height: 1080});
        eq('newer firefox takes slot 1', ff2.rect, {x: 7040, y: 360, width: 1920, height: 1080});
        eq('unmatched window untouched', stray.rect, {x: 3000, y: 300, width: 800, height: 600});
        eq('unmatched window not tracked', stray.handlerCount(), 0);
        eq('dialog untouched', dlg.rect, {x: 3000, y: 300, width: 800, height: 600});
        check('summary logged', env.logs.some(([, m]) => /rules applied to 3 open windows/.test(m)));
        check('no "no rule" lines from the sweep', !env.logs.some(([, m]) => /no rule/.test(m)));
        check('marked as already open', env.logs.some(([, m]) => /thunderbird: rule .* slot 0 \(already open\)/.test(m)));
        env.tick(4000);
        check('settled after the guard', env.logs.some(([, m]) => /thunderbird "": settled at 725,360/.test(m)));

        // The shell re-enables Locus when an earlier extension is toggled:
        // that must not drag windows back.
        tb.move_frame(false, 0, 360);
        env.ext.disable();
        env.ext.enable();
        env.tick(5000);
        eq('re-enable leaves a moved window alone', tb.rect.x, 0);
        const ff3 = openSettled(env, {cls: 'firefox'});
        eq('new windows still placed after re-enable', ff3.rect, {x: 6400, y: 0, width: 1920, height: 1080});
        noLeaks('sweepOnFirstEnable', env);
    },

    async reloadAppliesRules() {
        const env = await setup();
        const ff = openSettled(env, {cls: 'firefox'});
        env.tick(4000);
        env.global.display.emit('grab-op-begin', ff);
        ff.move_frame(false, 100, 400);   // the user moves it by hand
        const stray = openSettled(env, {cls: 'gedit'});

        // A running layout's windows, and one launch still waiting.
        env.dbusCall('Launch', 'proj');
        const t1 = openSettled(env, {cls: 'org.gnome.Ptyxis'});
        const t2 = openSettled(env, {cls: 'org.gnome.Ptyxis'});
        const fl = openSettled(env, {cls: 'firefox'});
        env.tick(4000);
        const claimed = [t1, t2, fl].map(w => ({...w.rect}));
        env.dbusCall('Launch', 'nowin');
        const ghost = new env.Win({cls: 'ghost'});   // opened while Locus wasn't looking

        const cfg = structuredClone(CONFIG);
        cfg.rules[2].slots[0] = {monitor: 'right', x: 100, width: 1000, height: 800};
        cfg.rules.push({match: '^gedit$', slots: [{monitor: 'centre', width: 1000, height: 700}]});
        env.files[CONFIG_PATH] = JSON.stringify(cfg);
        env.dbusCall('Reload');

        eq('moved rule window goes to its new slot', ff.rect, {x: 6500, y: 0, width: 1000, height: 800});
        eq('window under a new rule placed', stray.rect, {x: 2560, y: 32, width: 1000, height: 700});
        eq('claimed windows not moved', [t1, t2, fl].map(w => w.rect), claimed);
        const proj = env.dbusCall('List').find(r => r[1] === 'proj');
        eq('instance keeps its 3 windows', proj[3], 3);
        const nowin = env.dbusCall('List').find(r => r[1] === 'nowin');
        eq('open window does not claim a pending launch', [nowin[3], nowin[4]], [0, 1]);
        eq('and is not tracked', ghost.handlerCount(), 0);

        // Slots were rebuilt from the open windows: a new firefox gets the
        // one slot left, not the one ff holds.
        const ff2 = openSettled(env, {cls: 'firefox'});
        eq('next firefox takes the free slot', ff2.rect, {x: 7040, y: 360, width: 1920, height: 1080});
        noLeaks('reloadAppliesRules', env);
    },

    async quirkWarning() {
        const config = {
            ...CONFIG,
            rules: [{match: '^(code|com\\.microsoft\\.VSCode)$',
                slots: [{monitor: 'centre', width: '50%'}, {monitor: 'centre', x: '50%', width: '50%'}]}],
            layouts: {ed: {workspace: 'current', items: [
                {argv: ['code', '--new-window'], match: '^com\\.microsoft\\.VSCode$', slot: {monitor: 'left'}}]}},
        };
        const env = await setup({config});
        const warns = () => env.logs.filter(([l, m]) => l === 'warn' && /VS Code is running natively on Wayland/.test(m));

        const x11 = openSettled(env, {cls: 'code', client: 1});
        eq('X11 VS Code: no warning', warns().length, 0);
        eq('X11 VS Code: no notification', env.notices.length, 0);
        env.tick(4000);
        x11.unmanage();

        openSettled(env, {cls: 'code'});
        eq('Wayland VS Code: warned', warns().length, 1);
        eq('Wayland VS Code: one notification', env.notices.length, 1);
        check('notification names the fix', /--ozone-platform=x11/.test(env.notices[0]?.[1] ?? ''),
            JSON.stringify(env.notices[0]));
        const w2 = openSettled(env, {cls: 'code'});
        eq('second window: warned again in the log', warns().length, 2);
        eq('second window: no second notification', env.notices.length, 1);
        check('still placed', w2.rect.x === 2560 + 1920, JSON.stringify(w2.rect));

        env.ext.disable();
        env.ext.enable();
        env.dbusCall('Launch', 'ed');
        openSettled(env, {cls: 'com.microsoft.VSCode', title: 'x'});
        eq('claimed window: warned in the log', warns().length, 3);
        eq('once per login, across disable/enable', env.notices.length, 1);

        openSettled(env, {cls: 'codium'});
        eq('unlisted app: nothing', warns().length, 3);
        env.tick(5000);
        noLeaks('quirkWarning', env);
    },

    async dialogsIgnored() {
        const env = await setup();
        env.dbusCall('Launch', 'proj');
        const d = env.open({cls: 'org.gnome.Ptyxis', type: 3});
        eq('dialog not claimed', env.dbusCall('List')[0][3], 0);
        eq('dialog not tracked', d.handlerCount(), 0);
        noLeaks('dialogsIgnored', env);
    },

    async captureRewritesRules() {
        let tb, ff, gedit, dlg;
        const env = await setup({beforeEnable: e => {
            tb = new e.Win({cls: 'thunderbird'});
            ff = new e.Win({cls: 'firefox'});
            gedit = new e.Win({cls: 'org.gnome.gedit'});
            dlg = new e.Win({cls: 'firefox', type: 3});
        }});
        env.tick(5000);
        ff.move_frame(false, 6500, 100);   // by hand, after its guard
        env.dbusCall('Launch', 'xml');
        const oxy = openSettled(env, {cls: 'oxygen', title: 'Oxygen XML Editor'});
        env.tick(5000);
        const before = env.files[CONFIG_PATH];
        const rects = () => [tb, ff, gedit, oxy, env.other, dlg].map(w => w.rect);
        const placed = rects();

        const dry = env.dbusCall('Capture', true);
        eq('dry run writes nothing', env.files[CONFIG_PATH], before);
        eq('dry run makes no backup', Object.keys(env.files).filter(f => f.endsWith('.bak')), []);
        const out = JSON.parse(dry);

        const rule = m => out.rules.find(r => r.match === m);
        eq('rule kept as written when its window is in place',
            rule('^thunderbird').slots, CONFIG.rules[0].slots);
        eq('moved window: its rule gets the new position, and only the slots in use',
            rule('^firefox').slots, [{monitor: 'right', x: 100, y: 100, width: 1920, height: 1080}]);
        eq('rule with no open window untouched', rule('^org\\.gnome\\.Ptyxis$'), CONFIG.rules[1]);
        eq('window a layout claimed is not captured', rule('^oxygen'), CONFIG.rules[3]);
        eq('new rule for an app with none, matching only that name',
            rule('^org\\.gnome\\.gedit$')?.slots, [{monitor: 'centre', x: 440, y: 268, width: 800, height: 600}]);
        check('new rules match their app', new RegExp(rule('^org\\.gnome\\.gedit$').match, 'i').test('org.gnome.gedit') &&
            !new RegExp(rule('^org\\.gnome\\.gedit$').match, 'i').test('orgXgnomeXgedit'));
        eq('new rules go after the old, oldest window first',
            out.rules.map(r => r.match), ['^thunderbird', '^org\\.gnome\\.Ptyxis$', '^firefox', '^oxygen', '^org\\.gnome\\.gedit$', '^other$']);
        eq('everything else kept, in order', Object.keys(out), Object.keys(CONFIG));
        eq('layouts kept', out.layouts, CONFIG.layouts);
        check('a slot is written on one line', dry.includes('{ "monitor": "left", "x": 725, "width": 1765, "sticky": true }'), dry);
        check('argv arrays on one line', dry.includes('"argv": ["oxygen"]'));

        const summary = env.dbusCall('Capture', false);
        eq('summary', summary, '4 windows: 1 rule updated, 2 added; 1 window skipped ' +
            '(launched by a running layout, or full screen). ' +
            `Old config saved as ${CONFIG_PATH}.2026-12-18T120000.bak.`);
        eq('old file backed up byte for byte', env.files[`${CONFIG_PATH}.2026-12-18T120000.bak`], before);
        eq('written file is the dry run', env.files[CONFIG_PATH], dry);
        eq('one notice', env.notices, [['Locus: window positions saved', summary]]);
        check('reloaded', env.logs.some(([, m]) => /reloaded user config: 6 rule\(s\)/.test(m)));
        env.tick(5000);
        eq('no window moved', rects(), placed);
        check('nothing re-applied', !env.logs.some(([, m]) => /re-applying/.test(m)));
        const fresh = openSettled(env, {cls: 'org.gnome.gedit'});
        env.tick(5000);
        eq('a second gedit is left alone (one slot)', fresh.rect, {x: 3000, y: 300, width: 800, height: 600});

        env.stamp = '2026-12-18T120500';
        fresh.unmanage();
        const again = env.dbusCall('Capture', false);
        check('nothing changed: said so', /Nothing changed\.$/.test(again), again);
        eq('nothing changed: no backup', Object.keys(env.files).filter(f => f.endsWith('.bak')).length, 1);
        eq('nothing changed: file left alone', env.files[CONFIG_PATH], dry);
        noLeaks('captureRewritesRules', env);
    },

    async captureFromDefault() {
        let ed, files;
        const env = await setup({
            monitors: ONE_MONITOR,
            files: {[DEFAULT_PATH]: DEFAULT_TEXT},
            beforeEnable: e => {
                files = new e.Win({cls: 'org.gnome.Nautilus'});
                files.rect = {x: 100, y: 50, width: 900, height: 700};
                ed = new e.Win({cls: 'org.gnome.TextEditor'});
                ed.maximize(3);
                ed.stick();
            },
        });
        env.other.unmanage();
        env.menuActivate('Save window positions as rules');
        const out = JSON.parse(env.files[CONFIG_PATH]);
        eq('user file made from the default plus rules', out.rules, [
            {match: '^org\\.gnome\\.Nautilus$', slots: [{monitor: 'centre', x: 100, y: 18, width: 900, height: 700}]},
            {match: '^org\\.gnome\\.TextEditor$', slots: [{monitor: 'centre', maximize: true, sticky: true}]},
        ]);
        eq('default layouts carried over', Object.keys(out.layouts), Object.keys(JSON.parse(DEFAULT_TEXT).layouts));
        eq('no backup without a user file', Object.keys(env.files).filter(f => f.endsWith('.bak')), []);
        check('directory made', env.dirs.includes('/home/u/.config/locus'));
        env.Main.panel.statusArea['locus@gtnewton.github.io'].menu.open();
        eq('menu now reads the user file', env.menuText()[0], '-- Launch');
        eq('no error', env.notifications, []);
        noLeaks('captureFromDefault', env);
    },

    async captureFourMonitors() {
        const mons = [0, 1, 2, 3].map(i => ({x: i * 1920, y: 0, width: 1920, height: 1080, top: i === 0 ? 32 : 0}));
        let wins;
        const env = await setup({
            monitors: mons, config: {log: true, rules: []},
            beforeEnable: e => {
                wins = [3, 1, 0, 2].map(i => {
                    const w = new e.Win({cls: `app${i}`});
                    w.rect = {x: i * 1920 + 10, y: 40, width: 600, height: 400};
                    return w;
                });
            },
        });
        env.other.unmanage();
        const out = JSON.parse(env.dbusCall('Capture', true));
        eq('monitors named left, 1, 2, right (no true middle)',
            out.rules.map(r => r.slots[0].monitor), ['right', 1, 'left', 2]);
        env.dbusCall('Capture', false);
        env.tick(5000);
        eq('every window stays put after the reload', wins.map(w => w.rect.x), [5770, 1930, 10, 3850]);
        noLeaks('captureFourMonitors', env);
    },

    async captureFailures() {
        const env = await setup();
        const good = env.files[CONFIG_PATH];
        env.other.rect = {x: 100, y: 500, width: 300, height: 300};

        env.readOnly = true;
        env.menuActivate('Save window positions as rules');
        eq('backup failure: config untouched', env.files[CONFIG_PATH], good);
        check('backup failure: error shown', env.notifications.some(([t, b]) =>
            t === 'Locus: cannot save window positions' && /Permission denied/.test(b)));
        eq('backup failure: no notice', env.notices, []);
        env.readOnly = false;

        env.files[CONFIG_PATH] = '{ broken';
        throws('broken config: refused', () => env.dbusCall('Capture', false), /cannot read .*config\.json/);
        eq('broken config: left as it was', env.files[CONFIG_PATH], '{ broken');
        eq('broken config: no backup', Object.keys(env.files).filter(f => f.endsWith('.bak')), []);

        env.files[CONFIG_PATH] = good;
        env.other.full = true;
        new env.Win({cls: 'gjs', skipTaskbar: true});   // desktop icons: neither saved nor counted
        throws('nothing to save', () => env.dbusCall('Capture', false), /no windows to save; 1 window skipped \(launched/);
        noLeaks('captureFailures', env);
    },

    async saveLayoutFromRunning() {
        const env = await setup();
        env.appNames = {'org.gnome.Ptyxis': 'ptyxis', firefox: 'Firefox'};
        env.dbusCall('Launch', 'proj');
        const t1 = openSettled(env, {cls: 'org.gnome.Ptyxis', title: 'a'});
        const t2 = openSettled(env, {cls: 'org.gnome.Ptyxis', title: 'b'});
        const ff = openSettled(env, {cls: 'firefox'});
        env.tick(5000);
        t2.move_resize_frame(false, 4480, 100, 1000, 800);   // by hand
        const before = env.files[CONFIG_PATH];

        const out = JSON.parse(env.dbusCall('SaveLayout', '', true));
        eq('dry run writes nothing', env.files[CONFIG_PATH], before);
        const proj = CONFIG.layouts.proj.items;
        eq('named after its apps, with the defaults written out', out.layouts['ptyxis + Firefox'], {
            workspace: 'new', activate: true, quickClose: false, confirmClose: true,
            items: [
                proj[0],
                {...proj[1], slot: {monitor: 'centre', x: 1920, y: 68, width: 1000, height: 800}},
                proj[2],
            ],
        });
        eq('other layouts kept', Object.keys(out.layouts), [...Object.keys(CONFIG.layouts), 'ptyxis + Firefox']);
        eq('rules kept', out.rules, CONFIG.rules);

        const s1 = env.dbusCall('SaveLayout', 'Proj tweaked', false);
        eq('summary', s1, `Layout "Proj tweaked": 3 windows. Old config saved as ${CONFIG_PATH}.2026-12-18T120000.bak.`);
        eq('notice', env.notices.at(-1), ['Locus: layout saved', s1]);
        check('new layout under Launch', env.ext._config.layouts.has('Proj tweaked'));
        eq('running instance carries on', env.dbusCall('List').length, 1);
        eq('no window moved', [t1.rect.x, t2.rect, ff.rect.x], [2560, {x: 4480, y: 100, width: 1000, height: 800}, 0]);

        const s2 = env.dbusCall('SaveLayout', 'proj', false);
        check('same-second save gets its own backup', s2.endsWith(`${CONFIG_PATH}.2026-12-18T120000-2.bak.`), s2);
        eq('first backup kept', env.files[`${CONFIG_PATH}.2026-12-18T120000.bak`], before);
        check('replacing said so', /^Layout "proj": 3 windows, replacing the old one\./.test(s2), s2);
        eq('replaced layout keeps its own keys, gains none',
            Object.keys(JSON.parse(env.files[CONFIG_PATH]).layouts.proj), ['items']);
        const s3 = env.dbusCall('SaveLayout', 'proj', false);
        check('unchanged: nothing written', /Nothing changed\.$/.test(s3), s3);
        noLeaks('saveLayoutFromRunning', env);
    },

    async saveLayoutUnclaimed() {
        let tb;
        const env = await setup({beforeEnable: e => {
            tb = new e.Win({cls: 'thunderbird'});
        }});
        env.appNames = {'org.gnome.gedit': 'Text Editor', other: 'Other'};
        check('thunderbird is sticky', tb.sticky);
        const gedit = new env.Win({cls: 'org.gnome.gedit'});
        gedit.rect = {x: 2600, y: 100, width: 700, height: 500};
        new env.Win({cls: 'weird-tool'});
        new env.Win({cls: 'gjs', skipTaskbar: true});   // desktop icons: neither saved nor counted
        const out = JSON.parse(env.dbusCall('SaveLayout', '  ', true));
        eq('launched by app ID, matched exactly; sticky and window-backed left out', out.layouts['Other + Text Editor'].items, [
            {app: 'other', match: '^other$', slot: {monitor: 'centre', x: 440, y: 268, width: 800, height: 600}},
            {app: 'org.gnome.gedit', match: '^org\\.gnome\\.gedit$', slot: {monitor: 'centre', x: 40, y: 68, width: 700, height: 500}},
        ]);
        const sum = env.dbusCall('SaveLayout', '', false);
        check('skipped window counted', /2 windows; 1 window skipped/.test(sum), sum);

        gedit.full = true;
        env.other.full = true;
        throws('nothing to save', () => env.dbusCall('SaveLayout', 'x', false), /no windows on this workspace to save; 3 windows skipped/);
        noLeaks('saveLayoutUnclaimed', env);
    },

    async saveLayoutDialog() {
        const config = structuredClone(CONFIG);
        Object.assign(config.layouts.xml, {quickClose: true, confirmClose: false});
        const env = await setup({config});
        env.appNames = {other: 'Other'};
        const before = env.files[CONFIG_PATH];
        env.menuActivate('Save this workspace as a layout…');
        const d = env.dialogs.at(-1);
        const entry = d.find(env.mocks.St.Entry);
        const note = d.find(env.mocks.St.Label);
        eq('dialog open', d.state, 'open');
        eq('suggests the apps\' names', entry.get_text(), 'Other');
        eq('suggestion selected when the entry gets focus, so typing replaces it',
            d.selectionAtFocus, [0, -1]);
        check('entry has the key focus when the dialog opens', d.keyFocus === entry.clutter_text);
        check('says what is saved', /1 window: Other\./.test(d.texts()[1]), d.texts()[1]);
        entry.clutter_text.set_text('proj');
        eq('warns before replacing', note.text, 'This replaces the layout "proj".');
        entry.clutter_text.set_text('');
        eq('no warning for a new name', note.text, '');
        const [quick, ask] = d.findAll(env.mocks.CheckBox.CheckBox);
        eq('checkboxes', [quick?.label, ask?.label], ['One-click Close in the menu', 'Ask before closing']);
        eq('a new name starts with the defaults', [quick.checked, ask.checked], [false, true]);
        entry.clutter_text.set_text('xml');
        eq('an existing layout\'s name shows its settings', [quick.checked, ask.checked], [true, false]);
        ask.checked = true;
        entry.clutter_text.set_text('xml ');
        eq('typing on in the same name keeps what was ticked', [quick.checked, ask.checked], [true, true]);
        entry.clutter_text.set_text('Brand new');
        eq('a new name keeps the boxes as they are', [quick.checked, ask.checked], [true, true]);
        d.press('Cancel');
        eq('cancel writes nothing', env.files[CONFIG_PATH], before);

        env.menuActivate('Save this workspace as a layout…');
        const d2 = env.dialogs.at(-1);
        d2.find(env.mocks.St.Entry).clutter_text.set_text('  Mine ');
        const [q2, a2] = d2.findAll(env.mocks.CheckBox.CheckBox);
        q2.checked = true;
        a2.checked = false;
        d2.find(env.mocks.St.Entry).clutter_text.emit('activate');
        eq('Enter saves and closes', d2.state, 'closed');
        const mine = JSON.parse(env.files[CONFIG_PATH]).layouts.Mine;
        check('saved under the typed name, trimmed', !!mine);
        eq('checkboxes written, before the items', Object.keys(mine), ['workspace', 'activate', 'quickClose', 'confirmClose', 'items']);
        eq('checkbox values written', [mine.quickClose, mine.confirmClose], [true, false]);
        check('takes effect at once', env.ext._config.layouts.get('Mine').quickClose === true);

        env.menuActivate('Save this workspace as a layout…');
        const d3 = env.dialogs.at(-1);
        d3.find(env.mocks.St.Entry).clutter_text.set_text('proj');
        d3.press('Save');
        eq('replacing a layout: its keys kept, the boxes\' settings added before its items',
            Object.keys(JSON.parse(env.files[CONFIG_PATH]).layouts.proj), ['quickClose', 'confirmClose', 'items']);

        env.wm.list[1].activate(1);
        env.menuActivate('Save this workspace as a layout…');
        eq('empty workspace: no dialog', env.dialogs.length, 3);
        eq('empty workspace: says so', env.notifications.at(-1)?.[0], 'Locus: nothing to save');

        env.wm.list[0].activate(1);
        env.menuActivate('Save this workspace as a layout…');
        noLeaks('saveLayoutDialog', env);
    },

    async quickClose() {
        const config = structuredClone(CONFIG);
        Object.assign(config.layouts, {
            quick: {quickClose: true, items: [{argv: ['q1'], match: '^q1$'}]},
            quick2: {quickClose: true, confirmClose: false, items: [{argv: ['q2'], match: '^q2$'}]},
            plain2: {confirmClose: false, items: [{argv: ['q3'], match: '^q3$'}]},
        });
        const env = await setup({config});
        const line = prefix => {
            env.Main.panel.statusArea['locus@gtnewton.github.io'].menu.open();
            const l = env.menuText().find(x => x.startsWith(prefix));
            env.Main.panel.statusArea['locus@gtnewton.github.io'].menu.close();
            return l;
        };
        env.dbusCall('Launch', 'quick');
        check('before its window: one Cancel item, no submenu', /^Cancel quick-1 · workspace \d · 0 windows · 1 expected$/.test(line('Cancel quick-1') ?? ''), line('Cancel quick-1'));
        const w1 = openSettled(env, {cls: 'q1'});
        const l1 = line('Close quick-1');
        check('one Close item, confirming', /^Close quick-1 · workspace \d · 1 window…$/.test(l1 ?? ''), l1);
        check('no submenu entries', !env.menuText().some(x => x.startsWith('  ')));
        env.menuActivate(l1);
        const d = env.dialogs.at(-1);
        eq('confirmation shown', [d?.state, w1.deleted], ['open', 0]);
        d.press('Close windows');
        eq('closed after confirming', w1.deleted, 1);

        env.dbusCall('Launch', 'quick2');
        const w2 = openSettled(env, {cls: 'q2'});
        const l2 = line('Close quick2-');
        check('no ellipsis without confirmation', /^Close quick2-\d · workspace \d · 1 window$/.test(l2 ?? ''), l2);
        const dialogs = env.dialogs.length;
        env.menuActivate(l2);
        eq('closed at once, no dialog', [w2.deleted, env.dialogs.length], [1, dialogs]);

        env.dbusCall('Launch', 'plain2');
        const w3 = openSettled(env, {cls: 'q3'});
        const row = line('plain2-');
        env.menuActivate(row, 'Close windows');
        eq('submenu Close without confirmation acts at once', [w3.deleted, env.dialogs.length], [1, dialogs]);
        noLeaks('quickClose', env);
    },

    async workspacesOnlyOnPrimary() {
        let tb, right, pinned;
        const env = await setup({beforeEnable: e => {
            e.onlyPrimary = true;
            tb = new e.Win({cls: 'thunderbird'});   // its rule makes it sticky, on the left (not primary)
            right = new e.Win({cls: 'editor-x'});
            right.rect = {x: 6500, y: 100, width: 1000, height: 700};
            pinned = new e.Win({cls: 'pinned'});
            pinned.rect = {x: 2600, y: 100, width: 500, height: 400};
            pinned.stick();
        }});
        env.tick(5000);
        check('a window on another monitor reads as on all workspaces', right.is_on_all_workspaces());

        const out = JSON.parse(env.dbusCall('Capture', true));
        const rule = m => out.rules.find(r => r.match === m);
        eq('window on another monitor: no "sticky" written',
            rule('^editor-x$')?.slots, [{monitor: 'right', x: 100, y: 100, width: 1000, height: 700}]);
        eq('window the user stuck on the primary: "sticky" written',
            rule('^pinned$')?.slots, [{monitor: 'centre', x: 40, y: 68, width: 500, height: 400, sticky: true}]);
        eq('"sticky" in a slot on another monitor kept as written', rule('^thunderbird').slots, CONFIG.rules[0].slots);

        env.appNames = {'editor-x': 'Editor'};
        const layout = JSON.parse(env.dbusCall('SaveLayout', 'x', true)).layouts.x;
        eq('save layout keeps the window on another monitor, leaves out the stuck ones (by the user or a rule)',
            layout.items.map(i => i.match), ['^editor-x$', '^other$']);
        noLeaks('workspacesOnlyOnPrimary', env);
    },
};

const realConsole = {log: console.log, warn: console.warn, error: console.error};
for (const [name, fn] of Object.entries(scenarios)) {
    const before = failures;
    try {
        await fn();
    } catch (e) {
        failures++;
        process.stdout.write(`FAIL ${name}: threw ${e.stack}\n`);
    }
    Object.assign(console, realConsole);
    process.stdout.write(`${failures === before ? 'ok  ' : 'FAIL'} ${name}\n`);
}
process.stdout.write(`\n${passes} checks passed, ${failures} failed\n`);
process.exit(failures ? 1 : 0);
