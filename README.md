# Locus

**Every window in its place, every time you log in.**

If you run GNOME across more than one monitor, you know the routine. You log in, and your mail lands on the wrong screen, chat opens at whatever size it fancies, and the browser sits on top of the editor. You drag everything back where it belongs. Tomorrow you do it again.

Locus does the dragging for you. Arrange your windows the way you like them once, choose **Save window positions as rules**, and from then on Locus puts each app's windows back there as they open. It can also start a whole set of apps at once, say an editor, a browser and a couple of terminals for one project, on a workspace of their own and laid out the way you like. When you're done, it closes the set in one go.

Only one monitor? It's for you too, if you have firm views on exactly where every window goes, down to the pixel.

To try it, install it (below), launch one of the built-in examples from its menu in the top bar, then choose **Edit config…** to make your own. Everything after this point is the detail.

## What it does

A GNOME Shell extension (`locus@gtnewton.github.io`) for Wayland, GNOME 46–51. It does two things:

- **Passive rules:** when a chosen app opens a window, it puts the window at a fixed position and size, or maximizes it on a given monitor.
- **Layouts:** a named set of apps, launched together onto one workspace and placed. Each running copy is an *instance* that can be closed or released as a unit.

Layouts are launched and closed from a top-bar menu or over D-Bus. Some can start at login.

On Wayland, only the compositor can place a top-level window, so this has to run inside the shell. `wmctrl`, `xdotool` and `--geometry` don't work.

## Files

| In this repo | Installed at |
|---|---|
| `extension.js`, `metadata.json`, `default-config.json` | `~/.local/share/gnome-shell/extensions/locus@gtnewton.github.io/` (via `build.sh` and `gnome-extensions install`) |
| — | `~/.config/locus/config.json`, your config. Created by **Edit config…** in the menu; until then the built-in `default-config.json` is used |
| `config.json` | not installed: a fuller example for a three-monitor desktop |
| `test/` | not installed: Node tests against mocked shell APIs |

## Install or update

```
./build.sh
gnome-extensions install --force dist/locus@gtnewton.github.io.shell-extension.zip
```

`build.sh` also makes `dist/locus-<commit>.zip`: a folder holding the extension zip, `INSTALL.md` as its `README.md` (copy-paste install steps for another machine), and this file as `REFERENCE.md`. A `-dirty` suffix means it was built from uncommitted changes.

After a **code change** (`extension.js`, `metadata.json`, `default-config.json`), log out and back in. The shell caches ES modules, so disabling and re-enabling does not load new code. A newly installed extension isn't visible until the next login either. Enable it with `gnome-extensions enable locus@gtnewton.github.io`.

## First run

With no `~/.config/locus/config.json`, Locus uses its built-in `default-config.json`, and the menu's Launch heading reads **Launch (built-in examples)**. The examples use only GNOME's own Files and Text Editor, and sizes in %, so they work on any screen and any number of monitors:

- **Files + Text Editor:** both on a new workspace, side by side.
- **Files, maximised:** on the current workspace.

The default has no passive rules, so nothing happens to windows you open yourself until you add some.

To make your own, choose **Edit config…**. It copies the built-in default to `~/.config/locus/config.json` (only if that file doesn't exist yet) and opens it in your default app for JSON files. Edit it, save, then choose **Reload config**.

A `config.json` that exists but can't be read or parsed is an error: Locus logs it, notifies on Reload, and does **not** fall back to the built-in default. Delete the file to get the default back.

## Reloading

After a **config change**, choose **Reload config** in the menu, or over D-Bus. Running instances carry on. The rules apply straight away to every open window that no running layout has claimed, including windows you have since moved by hand:

```
gdbus call --session --dest org.gnome.Shell --object-path /io/github/gtnewton/Locus --method io.github.gtnewton.Locus.Reload
```

## Saving window positions

**Save window positions as rules** in the menu writes the rules for you from where your windows are now:

- Every ordinary window counts, on every workspace, oldest first. Windows a running layout launched are skipped, because they belong to the layout. So are full-screen windows and dialogs. Windows kept out of the taskbar and alt-tab, such as the desktop-icons extension's, are ignored.
- An app that already has a rule (the first rule that matches it) gets its slots replaced by where its windows are now, one slot per open window. If you have two Firefox slots but only one Firefox window open, the rule ends up with one slot. A slot that already describes where its window is stays exactly as you wrote it, so `"height": "100%"` stays `"100%"`.
- An app with no rule gets a new one, at the end, matching only that app's name.
- Rules for apps with no open window, layouts and every other setting are kept.
- A window you put on every workspace (**Always on Visible Workspace**) gets `"sticky": true`. GNOME's default setting "workspaces on primary display only" puts every window on another monitor on all workspaces as well. Those don't count as sticky, and on those monitors an existing slot's `sticky` is kept as you wrote it, because Locus can't tell the two apart. A maximised window gets `"maximize": true` on its monitor. Monitors are named `left`, `centre` and `right` when that's unambiguous, otherwise numbered from 0 at the leftmost.
- Positions are saved in pixels within the monitor's work area. A window that spills off its monitor is saved as if it were trimmed to fit, and is trimmed at the next Reload.

Before writing, Locus copies your current file to `config.json.<date and time>.bak` next to it. If nothing would change, nothing is written. With no config of your own yet, it starts from the built-in examples. It then reloads, which leaves every window where it is, and shows a notification with what changed.

The file is rewritten in Locus's own layout: an object with only plain values on one line, everything else spread out. Your keys, `_comment` entries and their order are kept, but your own spacing isn't. The `.bak` has the original.

To see the result without writing anything, run the dry run, which prints the new file:

```
busctl --user --json=short call org.gnome.Shell /io/github/gtnewton/Locus io.github.gtnewton.Locus Capture b true \
  | python3 -c 'import json, sys; print(json.load(sys.stdin)["data"][0], end="")'
```

Add `> preview.json` to save it, and `diff ~/.config/locus/config.json preview.json` to compare.

## Saving a workspace as a layout

**Save this workspace as a layout…** in the menu turns the windows on the workspace you're looking at into a layout you can launch later:

- It asks for a name, suggesting the apps' names joined with `+` (for example "Firefox + Text Editor"). Press Enter to accept it, or type your own. If a layout already has that name, the dialog says so, and saving replaces it.
- Two checkboxes set how the layout closes from the menu: **One-click Close in the menu** (`quickClose`) and **Ask before closing** (`confirmClose`, ticked by default). Typing the name of an existing layout shows its current settings.
- Windows put on every workspace, by you or by a rule's `"sticky": true` (such as Thunderbird in the example config), are left out, and so are full-screen windows and dialogs. Windows kept out of the taskbar and alt-tab, such as the desktop-icons extension's, are ignored and not counted as skipped. Windows on another monitor are kept, even though GNOME's default "workspaces on primary display only" shows them on every workspace.
- A window a running layout launched keeps that layout's item: its command, `match` and `title`, with the position brought up to date. To adjust a layout, launch it, move its windows, and save it under the same name.
- Any other window becomes an item that launches its app by desktop file ID, matching that app's name exactly. Locus can tell which app a window belongs to, but not how it was started. A VS Code window becomes `"app": "code"`, which opens VS Code, not that project: edit in an `argv` (see [Layout items](#layout-items)) to get it back. An `app` item also starts Electron apps natively on Wayland unless their desktop file has been overridden, so they can jump: see the Electron limitation under [How claiming works](#how-claiming-works). Windows with no desktop file are skipped.
- A new layout gets `"workspace": "new"` and `"activate": true` written out, with `quickClose` and `confirmClose` from the checkboxes, so you can see and change them in the file. A replaced layout keeps its own settings, takes the checkboxes' values, and gets new items. It's saved in `~/.config/locus/config.json` under `"layouts"`.

It backs up and reloads the same way as [Saving window positions](#saving-window-positions). Over D-Bus, `SaveLayout '<name>' true` is a dry run that returns the new file; an empty name means the suggested one.

## config.json

```json
{
  "log": true,
  "guardMs": 4000,
  "claimMs": 15000,
  "autostart": [ "<layout>", ... ],
  "rules":   [ { "match": "<regex>", "slots": [ <slot>, ... ] } ],
  "layouts": { "<name>": { "workspace": "new", "activate": true, "quickClose": false, "confirmClose": true, "items": [ <item>, ... ] } }
}
```

- `guardMs`: how long a newly placed window is held in place while the app and Mutter settle.
- `claimMs`: how long a launched layout item waits for its window.
- `autostart`: layouts to launch at login, in order. See [Autostart](#autostart).

### Matching

`match` is a case-insensitive regex on the app name (WM_CLASS on X11, app_id on Wayland). To find the names, open Looking Glass (Alt+F2, `lg`, Evaluator tab) and run:

```
console.log(global.get_window_actors().map(a => a.meta_window.get_wm_class()).join('\n'))
```

The output goes to the journal: `journalctl -o cat -b /usr/bin/gnome-shell | tail`.

### Slots

- **Monitor-relative:** set `"monitor"` to `"left"`, `"centre"`, `"right"`, or a number counting from 0 at the leftmost monitor.
  - `x`, `y`, `width` and `height` are pixels or `"NN%"` of the monitor's work area (the part not taken by the top bar or dock), measured from its top-left.
  - Sizes default to `"100%"` and positions to `0`.
- **Absolute:** no `"monitor"` key. Logical pixels in the global layout.
- Either kind may use:
  - `"maximize": true` instead of a size.
  - `"sticky": true` to show the window on every workspace. Use it for apps that should stay put when workspaces span all displays, such as Thunderbird and Chat.

### Passive rules

- The first rule that matches wins, and each new window takes that rule's next free slot.
- If every slot is taken, the window is left alone.
- A slot frees when its window closes.
- Windows that are already open get the rules too, oldest window first, in two cases: on **Reload config**, and when Locus is first switched on in a login (for example just after you install it). Other times Locus is switched off and on don't move anything. GNOME does that to Locus whenever you switch off an extension that was enabled before it.

### Layout items

Each item launches one app and expects one window back.

| Key | Meaning |
|---|---|
| `argv` | Command and arguments, e.g. `["code", "--ozone-platform=x11", "--new-window", "~/proj/foo"]` (see the Electron limitation below for why). There is no shell. `~` is expanded only when it is the whole argument or starts it as `~/`. |
| `app` | Instead of `argv`: a desktop file ID, e.g. `"org.gnome.Nautilus"` (`.desktop` optional). |
| `uris` | With `app`: URIs or files to open. |
| `match` | Regex on the app name, as for rules. Required. |
| `title` | Optional regex on the window title. Use it when several apps share an app name, which is common with Java apps under X11. The window is held, unplaced, until its title matches or `claimMs` runs out. |
| `slot` | Optional. Without it, the window is only moved to the layout's workspace. |

Layout-level keys:

- `workspace`:
  - `"new"` (the default): the empty last workspace, or a new one added at the end.
  - `"current"`.
  - A workspace number counting from 1. If that workspace doesn't exist, a new one is used.
- `activate`: switch to the layout's workspace when launching. Default `true`.
- `quickClose`: `true` shows each running copy in the menu as a single **Close …** item instead of a submenu (which has Go to workspace and Release as well). Default `false`.
- `confirmClose`: `false` closes without the confirmation that lists the windows, from the single item and from the submenu alike. Terminals in the layout end whatever is running in them, with no warning. Default `true`.

### How claiming works

- Launching records one *expectation* per item. The next window whose app name (and title, if given) matches claims the oldest matching expectation. It moves to the layout's workspace and goes into the item's slot.
- Claimed windows skip the passive rules entirely. That is how the default Firefox can sit on the right monitor while a layout's Firefox goes on the left.
- Windows are **not** matched by process ID. Firefox, Chrome, Thunderbird, VS Code and GtkApplication apps such as ptyxis pass a new launch to the copy already running.
- A claimed window that closes within `claimMs` of being claimed is taken for a splash screen. Oxygen XML's splash, for one, has the same app name and title as the editor. The item then waits `claimMs` again, and the next matching window takes its slot. Closing the layout doesn't count.

**Known limitations:**

- A window you open by hand within `claimMs` of a launch can be claimed if it matches an unclaimed item.
- Two items with the same `match` are interchangeable: whichever window appears first takes the first item's slot.
- An app that is already running and only raises its existing window when launched (Thunderbird does this) produces no new window, so the item claims nothing.
  - Its expectation stays open for `claimMs`. Any matching window in that time, such as a Thunderbird compose window, can be claimed.
  - Keep single-instance apps out of layouts. Use a sticky passive rule instead.
- When Firefox isn't running, its session restore can open several windows. The first one to appear is claimed, and it may not be the one the layout asked for.
- VS Code can open an extra window next to the ones a layout launches. This is its own session restore (`window.restoreWindows`, which defaults to `"all"`). Seen 2026-12-15 on GNOME Shell 46: `example` opened three VS Code windows for two items.
  - Items with a `title` pattern ignore it, so it's left unclaimed and unplaced, and **Close windows…** doesn't touch it. It does no harm here.
  - Without a `title`, it could take an item's slot (as with Firefox above). Give VS Code items a `title`.
  - If it gets in the way on another machine, set `"window.restoreWindows": "none"` in VS Code's settings.
- Electron and Chromium apps running natively on Wayland (VS Code, Chrome and other Electron apps) can be thrown off their place the first time focus changes after placement. Seen 2026-12-15 with VS Code on GNOME Shell 46 (Mutter 46.2): one click moved both VS Code windows off the centre monitor, one to each side monitor.
  - Cause: when focus changes, Mutter sends the app a new configure that still carries the last position requested for the window. The app redraws (and resizes itself by a pixel), and Mutter then moves the window. No extension is involved, and Locus can't reliably put the window back.
  - Fix: launch the app under XWayland with `--ozone-platform=x11` in `argv`. Under X11, VS Code also commits exactly the slot size, without the extra pixel.
  - VS Code (like Chrome) is single-instance, so the flag only takes effect when the command starts the first instance. If the app is already running on Wayland, for example opened from Files or the dock, its windows will still jump. To fix that as well, add the flag to the app's desktop file, so that every way of starting it uses XWayland:

    ```bash
    mkdir -p ~/.local/share/applications
    for f in com.microsoft.VSCode.desktop com.microsoft.VSCode.UrlHandler.desktop; do
      sed 's|^Exec=/usr/share/code/code |Exec=/usr/share/code/code --ozone-platform=x11 |' \
        "/usr/share/applications/$f" > "$HOME/.local/share/applications/$f"
    done
    ```

    These are the file names in Microsoft's `.deb` package (checked on Ubuntu 24.04). Other packages may name theirs differently: look in `/usr/share/applications/`. Quit every VS Code window for it to take effect. A plain `code` typed in a terminal doesn't read desktop files: use `alias code='code --ozone-platform=x11'` for that.
  - Locus warns you when this is happening. When it places a VS Code window that is running natively on Wayland, it logs a warning each time and shows one notification per login naming the fix. The list of apps it knows about is `WAYLAND_QUIRKS` at the top of `extension.js`. An app is added only once it has been seen to misbehave, so Chrome and other Electron apps aren't on it yet.
- Layouts that launch onto `"new"` start one at a time. Each waits until the previous one has a window on its workspace, or until that layout's `claimMs` runs out. This stops two layouts taking the same empty workspace, and stops GNOME removing a reserved workspace while it is still empty.
- Instances live in the shell's memory. Disabling the extension, or logging out, forgets them. The windows stay where they are. Locking the screen doesn't: Locus stays enabled while the screen is locked (the `unlock-dialog` session mode in `metadata.json`).

### Autostart

- Layouts in `autostart` launch once per login, after the shell has finished starting up. Layouts on `"new"` queue as usual, so each gets its own workspace.
- They don't launch again when you unlock the screen, run `Reload`, or switch the extension off and on.
- A name that isn't a usable layout is logged and skipped.
- Apps that restore their own session at login, such as Firefox, can open windows at the same moment. A layout can claim one of those instead of the window it launched. See the known limitations above.
- Use this instead of `~/.config/autostart` entries that call `gdbus`: those can run before the extension is ready.

## Top-bar menu

The grid icon in the top bar opens a menu:

- **Launch:** one entry per layout. The heading reads **Launch (built-in examples)** while no config of your own exists.
- **Running:** one entry per instance, for example `example-1 · workspace 2 · 3 windows`. "N expected" means windows not yet claimed. Each entry opens a submenu:
  - **Go to workspace**
  - **Release (leave windows open)**
  - **Close windows…** opens a confirmation that lists the windows, by title and app name. Only those windows are asked to close, even if the instance claims another while the confirmation is open. An instance with no windows yet shows **Cancel launch** instead, which acts at once. With `"confirmClose": false` it reads **Close windows** and acts at once.

  A layout with `"quickClose": true` has no submenu: its entry reads **Close example-1 · workspace 2 · 3 windows…** and closes in one click (with the confirmation unless `"confirmClose": false`).
- **Save window positions as rules:** see [Saving window positions](#saving-window-positions).
- **Save this workspace as a layout…:** see [Saving a workspace as a layout](#saving-a-workspace-as-a-layout).
- **Edit config…:** opens `~/.config/locus/config.json`, first creating it from the built-in default if it doesn't exist. It never overwrites an existing file.
- **Reload config**

Errors from the menu appear as notifications. The menu is hidden while the screen is locked.

## Commands (D-Bus)

All calls take this form:

```
gdbus call --session --dest org.gnome.Shell --object-path /io/github/gtnewton/Locus --method io.github.gtnewton.Locus.<Method> [args]
```

| Method | Does |
|---|---|
| `Launch <layout>` | Starts an instance and returns its ID, e.g. `'example-1'`. |
| `Close <instance>` | Asks each window the instance claimed to close, **without** the menu's confirmation. Editors may prompt about unsaved work; **terminals end whatever is running in them**. Windows it didn't claim are left alone. The instance ends when its last window closes. |
| `Release <instance>` | Stops managing the instance's windows and leaves them open. |
| `List` | Running instances as `(id, layout, workspace number or 0, windows, windows still expected)`. |
| `Layouts` | Layout names in the config. |
| `Capture <dry_run>` | `true`: returns the config that **Save window positions as rules** would write, and writes nothing. `false`: saves it, as the menu does, and returns the summary. For readable dry-run output, use the `busctl` command under [Saving window positions](#saving-window-positions). |
| `SaveLayout <name> <dry_run>` | Saves the current workspace as a layout, as the menu does; an empty name means the apps' names. `true`: returns the new config and writes nothing. |
| `Reload` | Re-reads `config.json` and applies the rules to open windows that no running layout has claimed. If the file is unreadable or invalid, the old config stays and the call fails. |

`Close` and `Release` also accept a layout name when exactly one instance of that layout is running.

Bind any of these to a key in Settings → Keyboard → Custom Shortcuts, with the full `gdbus call …` line as the command.

## Debugging

```
journalctl -o cat -b /usr/bin/gnome-shell | grep locus
```

With `"log": true`, the journal records:

- each rule or claim, with the slot chosen
- each re-apply and give-up, and the final "settled at" geometry, naming each window by app and title
- "grabbed by the user" when you move a window while it is still held
- launches, queueing, expiry and instance ends

Config errors, items whose window never appeared, failed launches, and windows that "ended out of place" (with the geometry they have and the one they should have) are logged whatever `log` is set to.

If an app moves its window just as the guard runs out (VS Code does this when it restores its own window position), Locus puts it back and holds it for another `guardMs`, up to the re-apply limit.

## Tests

```
node test/run.mjs
```

These run `extension.js` against the mocks in `test/mocks.mjs`, with a fake clock and a three-monitor layout in Mutter's out-of-order numbering (plus a single 1080p monitor for the built-in default). They check the built-in default and Edit config…, placement, claiming, title waits, the launch queue, Close, Release, Reload, applying rules to windows already open, the known-quirky-app warning, both maximize APIs, the top-bar menu and the Close confirmation, autostart, and locking. They also check that `disable()` leaves no signal handlers, GLib sources, indicator or open dialog behind. They prove the logic, not that it runs in a real shell.

## Licence

GPL-2.0-or-later. See [LICENSE](LICENSE).
