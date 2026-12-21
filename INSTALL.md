# Locus: install

Locus is a GNOME Shell extension that places chosen apps' windows at fixed
positions as they open, and launches named sets of apps onto their own
workspace. It isn't on extensions.gnome.org, so it is installed from a zip
with the `gnome-extensions` command, which comes with GNOME.

Run every command below in a terminal, as yourself (not with `sudo`).

## Quick install

```
curl -fsSL https://raw.githubusercontent.com/gtnewton/locus/main/install.sh | bash
```

or, if `curl` isn't installed (it isn't by default on Ubuntu):

```
wget -qO- https://raw.githubusercontent.com/gtnewton/locus/main/install.sh | bash
```

Then log out and back in. A grid icon appears in the top bar: go to step 6,
"Try it". The same command updates an installed copy.

[`install.sh`](install.sh) checks that your GNOME version is supported,
downloads the latest release, installs it, and switches it on from the next
login. If extensions are switched off for your account, it asks whether to
switch them on. It ends with what to do next. To read it before running it:

```
curl -fsSLO https://raw.githubusercontent.com/gtnewton/locus/main/install.sh
less install.sh
bash install.sh
```

`bash install.sh --dry-run` checks and downloads but changes nothing. From a
clone, `./build.sh && ./install.sh --zip dist/locus@gtnewton.github.io.shell-extension.zip`
installs what you built.

The steps below do the same by hand.

## 1. Check your desktop

```
gnome-shell --version
echo "$XDG_SESSION_TYPE"
```

You need GNOME Shell **46 to 51**, and the second line must say **wayland**.
Locus has been used on GNOME 46 and 50, and loaded without errors on 49.
GNOME 47, 48 and 51 are listed because nothing Locus uses changed in them, but
it hasn't been run on them.

## 2. Get the zip

You need `locus@gtnewton.github.io.shell-extension.zip`. **Don't unzip it**;
GNOME installs it as it is. Any one of these:

- **Latest release:**

  ```
  wget https://github.com/gtnewton/locus/releases/latest/download/locus@gtnewton.github.io.shell-extension.zip
  ```

- **From source:**

  ```
  git clone https://github.com/gtnewton/locus.git
  cd locus
  ./build.sh
  cd dist
  ```

- **A folder someone gave you:** it holds the zip already.

Run the rest of the commands in the folder that holds the zip.

## 3. Install

```
gnome-extensions install --force locus@gtnewton.github.io.shell-extension.zip
```

## 4. Log out and back in

This step is required. GNOME only picks up a newly installed extension, or a
new version of one, at login. Switching it off and on doesn't load new code.

## 5. Switch it on

```
gnome-extensions enable locus@gtnewton.github.io
gnome-extensions info locus@gtnewton.github.io | grep -E 'Version|State'
```

The second command should print `State: ACTIVE`, and a grid icon appears in
the top bar. If it doesn't, see "If something goes wrong" below.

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
  confirmation. The manual explains what it can and can't work out on its own
  (for example, which project a VS Code window had open).
- **Edit config…:** opens `~/.config/locus/config.json` to change rules and
  layouts by hand (creating it from the examples the first time). Save it,
  then choose **Reload config**.

The manual is the project's
[README](https://github.com/gtnewton/locus#readme) (`REFERENCE.md` in a
folder someone gave you). It covers the config format, the menu, D-Bus
commands and known limitations.

If you already have `~/.config/locus/config.json`, it's used as it is.
Installing or updating Locus never changes it.

## Updating

Run the quick install command again, or get the new zip and do steps 3 and 4.
There's no need to switch it on again.
To hear about new versions, use **Watch → Custom → Releases** on the GitHub
page.

## If something goes wrong

What Locus has logged since you logged in:

```
journalctl --user -b | grep -i locus
```

- `Extension “locus@gtnewton.github.io” does not exist` from step 5: you
  haven't logged out and back in since installing.
- Enabling seems to do nothing: extensions may be switched off as a whole
  (the main switch in the Extensions app). If
  `gsettings get org.gnome.shell disable-user-extensions` prints `true`, turn
  them back on:

  ```
  gsettings set org.gnome.shell disable-user-extensions false
  ```

- `State: ERROR`: the log usually names the problem.
- **VS Code or another Electron app jumps when clicked:** that's a known
  issue when it runs natively on Wayland. Locus tells you when it sees it.
  See "Known limitations" in the manual for the fix.
- The menu shows an error about `config.json`: the file isn't valid JSON.
  Choose **Edit config…** to fix it, or restore a `.bak` from
  `~/.config/locus/`.

## Removing Locus

```
curl -fsSL https://raw.githubusercontent.com/gtnewton/locus/main/install.sh | bash -s -- --uninstall
```

(or `bash install.sh --uninstall`). This also works before you've logged out
and back in after installing, and takes Locus out of GNOME's list of enabled
extensions. By hand, once Locus is running:

```
gnome-extensions uninstall locus@gtnewton.github.io
```

Either way, your config in `~/.config/locus/` is left behind. Delete that
folder too if you don't want it.
