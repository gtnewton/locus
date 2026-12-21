// SPDX-License-Identifier: GPL-2.0-or-later
//
// Locus: named window layouts for GNOME Shell on Wayland, plus passive
// placement rules for windows opened by hand. README.md documents the
// config, the menu and the D-Bus commands.
//
//   config.js     reading and writing config.json
//   placement.js  following new windows into their slots and holding them
//   layouts.js    launching, claiming, closing and releasing layouts
//   saving.js     writing rules and layouts from where windows are
//   geometry.js   slots, monitors and window state
//   menu.js       the top-bar menu and its dialogs

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {EMPTY_CONFIG, createUserConfig, loadConfig, userConfigPath, writeConfig} from './config.js';
import {Layouts} from './layouts.js';
import {Indicator} from './menu.js';
import {Placement} from './placement.js';
import {capture, saveLayout} from './saving.js';
import {TAG} from './util.js';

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

// The shell keeps this module loaded until logout, so these outlive
// disable() and enable(). Autostart runs once per login, not again when the
// extension is switched off and on. Applying the rules to the windows already
// open is also once per login: the shell disables and re-enables Locus
// whenever an extension enabled before it is switched off
// (extensionSystem.js, _callExtensionDisable), and windows would be
// rearranged each time.
let autostartDone = false;
let openWindowsSwept = false;

export default class Locus extends Extension {
    enable() {
        try {
            this._config = loadConfig(this.path);
        } catch (e) {
            console.error(`${TAG} ${e.message}`);
            this._config = EMPTY_CONFIG;
        }
        this._placement = new Placement(this);
        this._layouts = new Layouts(this);

        const layouts = this._layouts;
        this._dbus = Gio.DBusExportedObject.wrapJSObject(DBUS_IFACE, {
            Launch: name => layouts.launch(name),
            Close: id => layouts.close(id),
            Release: id => layouts.release(id),
            List: () => layouts.instances.map(i => layouts.summary(i)),
            Layouts: () => [...this._config.layouts.keys()],
            Reload: () => this.reload(),
            Capture: dryRun => capture(this, dryRun),
            SaveLayout: (name, dryRun) => saveLayout(this, name, dryRun),
        });
        this._dbus.export(Gio.DBus.session, DBUS_PATH);

        this._indicator = new Indicator(this);

        // Locus switched on by hand, or the first enable after install: the
        // windows already open would otherwise wait until they are reopened.
        // At login there are none yet, so this does nothing then.
        if (!openWindowsSwept) {
            openWindowsSwept = true;
            this._placement.applyRulesToOpenWindows();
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

    // metadata.json lists the "unlock-dialog" session mode so that locking
    // the screen doesn't disable Locus. Running layouts live only in this
    // extension's memory, so a disable at every lock would forget them all:
    // their windows could no longer be closed or released as a unit. While
    // locked, the menu is hidden and any dialog closed (menu.js), and Locus
    // listens for no keyboard events.
    disable() {
        if (this._startupId)
            Main.layoutManager.disconnect(this._startupId);
        this._startupId = 0;
        this._indicator.destroy();
        this._indicator = null;
        this._dbus.unexport();
        this._dbus = null;
        this._layouts.destroy();
        this._layouts = null;
        this._placement.destroy();
        this._placement = null;
        this._config = null;
    }

    get config() {
        return this._config;
    }

    get layouts() {
        return this._layouts;
    }

    get placement() {
        return this._placement;
    }

    log(msg) {
        if (this._config.log)
            console.log(`${TAG} ${msg}`);
    }

    // Layouts take effect at the next launch; running instances carry on.
    // The new rules apply at once to every open window that no running
    // layout has claimed, including windows the user has since moved by hand.
    // If the file can't be read, the old config stays and this throws.
    reload() {
        const config = loadConfig(this.path);
        this._config = config;
        this._placement.reload();
        this.log(`reloaded ${config.source} config: ` +
            `${config.rules.length} rule(s), ${config.layouts.size} layout(s)`);
        this._placement.applyRulesToOpenWindows();
    }

    // Write config.json (after a dated backup), reload it and say what
    // changed. Returns the summary, with where the backup went.
    saveConfig(file, text, summary, title) {
        const backup = writeConfig(file, text);
        if (backup)
            summary += ` Old config saved as ${backup}.`;
        this.log(summary);
        this.reload();
        Main.notify(title, summary);
        return summary;
    }

    // Open the user's config in the default app for JSON files, creating it
    // from the built-in default first if it doesn't exist.
    editConfig() {
        if (createUserConfig(this.path))
            this.reload();   // same layouts, now read from the user's file
        Gio.AppInfo.launch_default_for_uri(GLib.filename_to_uri(userConfigPath(), null), null);
    }

    _autostart() {
        autostartDone = true;
        for (const name of this._config.autostart) {
            try {
                this.log(`autostart: ${this._layouts.launch(name)}`);
            } catch (e) {
                console.error(`${TAG} autostart ${name}: ${e.message}`);
            }
        }
    }
}
