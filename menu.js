// SPDX-License-Identifier: GPL-2.0-or-later
//
// The top-bar menu and its two dialogs: Close confirmation and Save layout.
// The menu is hidden, and any dialog closed, while the screen is locked.

import Clutter from 'gi://Clutter';
import St from 'gi://St';
import * as CheckBox from 'resource:///org/gnome/shell/ui/checkBox.js';
import * as Dialog from 'resource:///org/gnome/shell/ui/dialog.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as ModalDialog from 'resource:///org/gnome/shell/ui/modalDialog.js';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';

import {capture, layoutCandidates, saveLayout} from './saving.js';
import {plural} from './util.js';

// A menu action's error goes to a notification; there is no D-Bus caller to
// return it to.
function menuAction(title, fn) {
    try {
        fn();
    } catch (e) {
        Main.notifyError(title, e.message);
    }
}

function now() {
    return global.display.get_current_time_roundtrip();
}

export class Indicator {
    constructor(ext) {
        this._ext = ext;
        this._dialog = null;
        this._button = new PanelMenu.Button(0.0, 'Locus', false);
        this._button.add_child(new St.Icon({
            icon_name: 'view-grid-symbolic',
            style_class: 'system-status-icon',
        }));
        // Built afresh on each open, so it always shows the current state.
        // Also built once now: PopupMenu.open() refuses an empty menu before
        // it emits open-state-changed, so a menu filled only on open never
        // opens. It is never empty after this ("Reload config" is always
        // there).
        this._button.menu.connect('open-state-changed', (_m, open) => {
            if (open)
                this._build();
        });
        this._build();
        Main.panel.addToStatusArea(ext.uuid, this._button);
        this._sessionId = Main.sessionMode.connect('updated', () => this._syncLocked());
        this._syncLocked();
    }

    destroy() {
        Main.sessionMode.disconnect(this._sessionId);
        this._closeDialog();
        this._button.destroy();
    }

    _syncLocked() {
        const locked = Main.sessionMode.isLocked;
        this._button.visible = !locked;
        if (locked) {
            this._button.menu.close();
            this._closeDialog();
        }
    }

    _build() {
        const ext = this._ext;
        const {layouts} = ext;
        const menu = this._button.menu;
        menu.removeAll();

        menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem(
            ext.config.source === 'default' ? 'Launch (built-in examples)' : 'Launch'));
        const names = [...ext.config.layouts.keys()];
        if (names.length === 0)
            menu.addAction('No layouts in config.json', () => {}).setSensitive(false);
        for (const name of names) {
            menu.addAction(name, () =>
                menuAction(`Locus: cannot launch ${name}`, () => layouts.launch(name)));
        }

        const insts = layouts.instances;
        if (insts.length > 0)
            menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem('Running'));
        for (const inst of insts) {
            const [id, , ws, wins, expected] = layouts.summary(inst);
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
                    menuAction(`Locus: cannot close ${id}`, () => layouts.close(inst.id));
            };
            // "quickClose": one item that closes, in place of the submenu.
            if (inst.layout.quickClose) {
                menu.addAction(`${wins > 0 ? 'Close' : 'Cancel'} ${label}${confirm ? '…' : ''}`, close);
                continue;
            }
            const sub = new PopupMenu.PopupSubMenuMenuItem(label);
            if (ws)
                sub.menu.addAction('Go to workspace', () => inst.workspace.activate(now()));
            sub.menu.addAction('Release (leave windows open)', () =>
                menuAction(`Locus: cannot release ${id}`, () => layouts.release(inst.id)));
            sub.menu.addAction(wins === 0 ? 'Cancel launch' : confirm ? 'Close windows…' : 'Close windows', close);
            menu.addMenuItem(sub);
        }

        menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
        menu.addAction('Save window positions as rules', () =>
            menuAction('Locus: cannot save window positions', () => capture(ext)));
        menu.addAction('Save this workspace as a layout…', () => this._saveLayoutDialog());
        menu.addAction('Edit config…', () =>
            menuAction('Locus: cannot open config.json', () => ext.editConfig()));
        menu.addAction('Reload config', () =>
            menuAction('Locus: cannot reload config.json', () => ext.reload()));
    }

    // Track the open dialog, so that locking or disabling can close it.
    _openDialog(dialog) {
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
        dialog?.close(now());
    }

    // The D-Bus Close acts at once; from the menu, show which windows will be
    // asked to close first. Only the windows listed here are closed, even if
    // the instance claims another while the dialog is open.
    _confirmClose(inst) {
        this._closeDialog();
        const {layouts} = this._ext;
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
        dialog.addButton({label: 'Cancel', action: () => dialog.close(now()), key: Clutter.KEY_Escape});
        dialog.addButton({
            label: 'Close windows',
            action: () => {
                dialog.close(now());
                if (layouts.isRunning(inst))   // it may have ended meanwhile
                    menuAction(`Locus: cannot close ${inst.id}`, () => layouts.close(inst.id, wins));
            },
        });
        this._openDialog(dialog);
    }

    // Ask for the layout's name, suggesting the apps' names.
    _saveLayoutDialog() {
        this._closeDialog();
        const ext = this._ext;
        const {items, names} = layoutCandidates(ext);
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
            const old = ext.config.layouts.get(n);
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
            dialog.close(now());
            const close = {quickClose: quick.checked, confirmClose: ask.checked};
            menuAction('Locus: cannot save the layout', () => saveLayout(ext, n, false, close));
        };
        entry.clutter_text.connect('activate', save);
        dialog.addButton({label: 'Cancel', action: () => dialog.close(now()), key: Clutter.KEY_Escape});
        dialog.addButton({label: 'Save', action: save, default: true});
        // Both before open(): its pushModal() hands key focus to the initial
        // key focus there and then, else to the Save button.
        entry.clutter_text.set_selection(0, -1);   // typing replaces the suggestion
        dialog.setInitialKeyFocus(entry.clutter_text);
        this._openDialog(dialog);
    }
}
