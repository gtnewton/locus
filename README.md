# Locus

A GNOME Shell extension (`locus@local`) for Wayland, GNOME 46–51. It does two things:

- **Passive rules:** when a chosen app opens a window, it puts the window at a fixed position and size, or maximizes it on a given monitor.
- **Layouts:** a named set of apps, launched together onto one workspace and placed. Each running copy is an *instance* that can be closed or released as a unit.

On Wayland, only the compositor can place a top-level window, so this has to run inside the shell. `wmctrl`, `xdotool` and `--geometry` don't work.

## Files

| In this repo | Installed at |
|---|---|
| `extension.js`, `metadata.json` | `~/.local/share/gnome-shell/extensions/locus@local/` (via `build.sh` and `gnome-extensions install`) |
| `config.json` | `~/.config/locus/config.json`, the only copy the extension reads |
| `test/` | not installed: Node tests against mocked shell APIs |

## Install or update

```
./build.sh
gnome-extensions install --force dist/locus@local.shell-extension.zip
```

After a **code change** (`extension.js`, `metadata.json`), log out and back in. The shell caches ES modules, so disabling and re-enabling does not load new code. A newly installed extension isn't visible until the next login either. Enable it with `gnome-extensions enable locus@local`.

After a **config change**, reload. Running instances carry on:

```
gdbus call --session --dest org.gnome.Shell --object-path /io/github/gtnewton/Locus --method io.github.gtnewton.Locus.Reload
```

## config.json

```json
{
  "log": true,
  "guardMs": 4000,
  "claimMs": 15000,
  "rules":   [ { "match": "<regex>", "slots": [ <slot>, ... ] } ],
  "layouts": { "<name>": { "workspace": "new", "activate": true, "items": [ <item>, ... ] } }
}
```

- `guardMs`: how long a newly placed window is held in place while the app and Mutter settle.
- `claimMs`: how long a launched layout item waits for its window.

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

### Layout items

Each item launches one app and expects one window back.

| Key | Meaning |
|---|---|
| `argv` | Command and arguments, e.g. `["code", "--new-window", "~/proj/foo"]`. There is no shell. `~` is expanded only when it is the whole argument or starts it as `~/`. |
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

### How claiming works

- Launching records one *expectation* per item. The next window whose app name (and title, if given) matches claims the oldest matching expectation. It moves to the layout's workspace and goes into the item's slot.
- Claimed windows skip the passive rules entirely. That is how the default Firefox can sit on the right monitor while a layout's Firefox goes on the left.
- Windows are **not** matched by process ID. Firefox, Chrome, Thunderbird, VS Code and GtkApplication apps such as ptyxis pass a new launch to the copy already running.

**Known limitations:**

- A window you open by hand within `claimMs` of a launch can be claimed if it matches an unclaimed item.
- Two items with the same `match` are interchangeable: whichever window appears first takes the first item's slot.
- An app that is already running and only raises its existing window when launched (Thunderbird does this) produces no new window, so the item claims nothing.
  - Its expectation stays open for `claimMs`. Any matching window in that time, such as a Thunderbird compose window, can be claimed.
  - Keep single-instance apps out of layouts. Use a sticky passive rule instead.
- When Firefox isn't running, its session restore can open several windows. The first one to appear is claimed, and it may not be the one the layout asked for.
- Layouts that launch onto `"new"` start one at a time. Each waits until the previous one has a window on its workspace, or until that layout's `claimMs` runs out. This stops two layouts taking the same empty workspace, and stops GNOME removing a reserved workspace while it is still empty.
- Instances live in the shell's memory. Disabling the extension, or logging out, forgets them. The windows stay where they are.

## Commands (D-Bus)

All calls take this form:

```
gdbus call --session --dest org.gnome.Shell --object-path /io/github/gtnewton/Locus --method io.github.gtnewton.Locus.<Method> [args]
```

| Method | Does |
|---|---|
| `Launch <layout>` | Starts an instance and returns its ID, e.g. `'example-1'`. |
| `Close <instance>` | Asks each window the instance claimed to close. Editors may prompt about unsaved work; **terminals end whatever is running in them**. Windows it didn't claim are left alone. The instance ends when its last window closes. |
| `Release <instance>` | Stops managing the instance's windows and leaves them open. |
| `List` | Running instances as `(id, layout, workspace number or 0, windows, windows still expected)`. |
| `Layouts` | Layout names in the config. |
| `Reload` | Re-reads `config.json`. If the file is unreadable or invalid, the old config stays and the call fails. |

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

These run `extension.js` against the mocks in `test/mocks.mjs`, with a fake clock and a three-monitor layout in Mutter's out-of-order numbering. They check placement, claiming, title waits, the launch queue, Close, Release, Reload, both maximize APIs, and that `disable()` leaves no signal handlers or GLib sources behind. They prove the logic, not that it runs in a real shell.
