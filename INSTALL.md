# Locus: install

Build @BUILD@.

Locus is a GNOME Shell extension that puts your windows where you want them,
every time they open, and launches named sets of apps onto their own workspace.
This folder has everything you need:

- `locus@gtnewton.github.io.shell-extension.zip`: the extension. **Don't unzip
  it**; GNOME installs it as it is.
- `README.md`: this file.
- `REFERENCE.md`: the full manual (config format, menu, D-Bus commands,
  known limitations).

Every command below is run in a terminal, in this folder.

## 1. Check your desktop

```
gnome-shell --version
echo "$XDG_SESSION_TYPE"
```

You need GNOME Shell **46 to 51**, and the second line must say **wayland**.
Locus has been tested most on GNOME 46.

## 2. Remove any other copy of Locus

```
gnome-extensions list | grep -i locus
```

If this prints anything other than `locus@gtnewton.github.io`, two copies
would fight over your windows. Switch off and remove each other one, putting
its name in place of `OTHER`:

```
gnome-extensions disable OTHER
gnome-extensions uninstall OTHER
```

## 3. Install

```
gnome-extensions install --force locus@gtnewton.github.io.shell-extension.zip
```

## 4. Log out and back in

This step is required. GNOME only picks up a newly installed extension, or a
new version of one, at login. Switching it off and on doesn't load new code.

## 5. Switch it on

After logging back in, open a terminal in this folder again:

```
gnome-extensions enable locus@gtnewton.github.io
gnome-extensions info locus@gtnewton.github.io | grep State
```

The second command should print `State: ACTIVE`, and a grid icon appears in
the top bar. If it prints `ERROR`, see "If something goes wrong" below.

## 6. Try it

Click the grid icon.

- With no config of your own, the menu heading reads **Launch (built-in
  examples)**. Choose **Files + Text Editor** to see a layout open on a new
  workspace, side by side.
- **Save window positions as rules:** arrange your windows how you want them,
  then choose this. Locus writes a rule for each app from where its windows
  are, and from then on puts that app's windows back there when they open.
  Your config is backed up first, to `~/.config/locus/config.json.<date>.bak`.
- **Save this workspace as a layout…:** turns the windows on the workspace
  you're looking at into a layout under **Launch**, named after its apps
  unless you type a name. Tick **One-click Close in the menu** for a single
  Close item once it's running, and untick **Ask before closing** to skip the
  confirmation. It's saved in `~/.config/locus/config.json`. `REFERENCE.md`
  explains what it can and can't work out on its own (for example, which
  project a VS Code window had open).
- **Edit config…:** opens `~/.config/locus/config.json` to change rules and
  layouts by hand (creating it from the examples the first time). Save it,
  then choose **Reload config**. `REFERENCE.md` describes the format.

If you already have `~/.config/locus/config.json`, it's used as it is.
Installing or updating Locus never changes it.

## Updating to a newer build

Do steps 3 and 4 with the new folder. There's no need to switch it on again.

## If something goes wrong

What Locus has logged since you logged in:

```
journalctl --user -b | grep -i locus
```

- `State: ERROR`, or no grid icon: the log usually names the problem.
- **VS Code or another Electron app jumps when clicked:** that's a known
  issue when it runs natively on Wayland. Locus tells you when it sees it.
  See "Known limitations" in `REFERENCE.md` for the fix.
- The menu shows an error about `config.json`: the file isn't valid JSON.
  Choose **Edit config…** to fix it, or restore a `.bak` from
  `~/.config/locus/`.

## Removing Locus

```
gnome-extensions disable locus@gtnewton.github.io
gnome-extensions uninstall locus@gtnewton.github.io
```

Your config in `~/.config/locus/` is left behind. Delete that folder too if you
don't want it.
