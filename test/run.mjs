// Exercise extension.js against the mocks in mocks.mjs: node test/run.mjs
// Checks the logic only. Nothing here proves it runs in a real shell.

import {readFileSync} from 'node:fs';
import {makeEnv} from './mocks.mjs';

const SRC = readFileSync(new URL('../extension.js', import.meta.url), 'utf8');
const CONFIG_PATH = '/home/u/.config/locus/config.json';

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
        files: {[CONFIG_PATH]: JSON.stringify(opts.config ?? CONFIG)},
        ...opts,
    });
    globalThis.__mocks = env.mocks;
    globalThis.global = env.global;
    Object.assign(console, env.captureConsole);
    const code = SRC
        .replace(/^import (\w+) from 'gi:\/\/\w+';$/gm, 'const $1 = globalThis.__mocks.$1;')
        .replace(/^import \{Extension\} from '[^']+';$/m, 'const {Extension} = globalThis.__mocks;')
        + `\n// load ${++loadCount}`;
    if (/^import /m.test(code))
        throw new Error('an import was not rewritten');
    const mod = await import(`data:text/javascript,${encodeURIComponent(code)}`);
    const ext = new mod.default({uuid: 'locus@local'});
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

    async dialogsIgnored() {
        const env = await setup();
        env.dbusCall('Launch', 'proj');
        const d = env.open({cls: 'org.gnome.Ptyxis', type: 3});
        eq('dialog not claimed', env.dbusCall('List')[0][3], 0);
        eq('dialog not tracked', d.handlerCount(), 0);
        noLeaks('dialogsIgnored', env);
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
