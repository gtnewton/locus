#!/usr/bin/env bash
# Install, update or remove Locus for the current user. Run it as yourself,
# not with sudo:
#
#   curl -fsSL https://raw.githubusercontent.com/gtnewton/locus/main/install.sh | bash
#
# or download it, read it, and run `bash install.sh`. Options (after
# `bash -s --` when piping):
#   --zip FILE   install this extension zip instead of the latest release
#   --uninstall  remove Locus; your config in ~/.config/locus is kept
#   --dry-run    check (and download), but change nothing
set -euo pipefail

uuid='locus@gtnewton.github.io'
release_url="https://github.com/gtnewton/locus/releases/latest/download/${uuid}.shell-extension.zip"
script_url='https://raw.githubusercontent.com/gtnewton/locus/main/install.sh'
ext_dir="${XDG_DATA_HOME:-${HOME}/.local/share}/gnome-shell/extensions/${uuid}"
config_dir="${XDG_CONFIG_HOME:-${HOME}/.config}/locus"

zip=''
mode=install
dry_run=false
while (($#)); do
    case "$1" in
        --zip) zip="${2:?--zip needs a file}"; shift 2 ;;
        --uninstall) mode=uninstall; shift ;;
        --dry-run) dry_run=true; shift ;;
        -h|--help) echo "Options: --zip FILE, --uninstall, --dry-run. See ${script_url}"; exit 0 ;;
        *) echo "install.sh: unknown option: $1" >&2; exit 2 ;;
    esac
done

die() { echo "install.sh: $*" >&2; exit 1; }
run() {
    if "${dry_run}"; then
        printf '  would run:'; printf ' %q' "$@"; echo
    else
        "$@"
    fi
}

# Whether the running shell has loaded Locus: true after a login with it
# installed, false between installing and the next login.
shell_knows() {
    gnome-extensions info "${uuid}" > /dev/null 2>&1
}

# Add Locus to (add) or take it out of (remove) one of org.gnome.shell's
# extension lists. Writes the setting only if that changes it.
set_list() {
    local key="$1" action="$2" wanted
    wanted="$(python3 - "${action}" "${uuid}" "$(gsettings get org.gnome.shell "${key}")" <<'EOF'
import ast, sys
action, uuid, current = sys.argv[1:]
uuids = [] if current.strip().startswith('@as') else ast.literal_eval(current)
if action == 'add':
    new = uuids if uuid in uuids else uuids + [uuid]
else:
    new = [u for u in uuids if u != uuid]
if new != uuids:
    print('[' + ', '.join(repr(u) for u in new) + ']')
EOF
)"
    [[ -z "${wanted}" ]] || run gsettings set org.gnome.shell "${key}" "${wanted}"
}

# version-name from an installed copy's metadata.json, or nothing.
installed_version() {
    [[ -f "${ext_dir}/metadata.json" ]] || return 0
    python3 -c 'import json, sys; print(json.load(open(sys.argv[1])).get("version-name", "?"))' \
        "${ext_dir}/metadata.json" 2>/dev/null || echo '?'
}

# Ask a yes/no question on the terminal, even when the script itself arrives
# on stdin (curl | bash). No terminal, or anything but y: no.
ask() {
    local reply=''
    { exec 3< /dev/tty; } 2> /dev/null || return 1
    printf '%s [y/N] ' "$1" > /dev/tty
    read -r -u 3 reply || true
    exec 3<&-
    [[ "${reply}" == [yY]* ]]
}

((EUID != 0)) || die "run this as yourself, not as root: extensions are installed per user"
for cmd in gnome-shell gnome-extensions gsettings python3; do
    command -v "${cmd}" > /dev/null || die "${cmd} not found; Locus needs GNOME Shell"
done

# ---- uninstall ----------------------------------------------------------

if [[ "${mode}" == uninstall ]]; then
    if shell_knows; then
        echo "Removing Locus $(installed_version) (it stops now)…"
        run gnome-extensions uninstall "${uuid}"
    elif [[ -d "${ext_dir}" ]]; then
        echo "Removing Locus $(installed_version) from ${ext_dir}…"
        run rm -r -- "${ext_dir}"
    else
        echo "Locus isn't installed for this user."
    fi
    set_list enabled-extensions remove
    set_list disabled-extensions remove
    if [[ -d "${config_dir}" ]]; then
        echo "Your config is kept in ${config_dir}. To delete it as well:"
        echo "  rm -r ${config_dir}"
    fi
    if "${dry_run}"; then
        echo "Dry run: nothing was changed."
    else
        echo "Done."
    fi
    exit 0
fi

# ---- install or update --------------------------------------------------

shell_major="$(gnome-shell --version | grep -oE '[0-9]+' | head -n 1)"
session="${XDG_SESSION_TYPE:-unknown}"
echo "This is GNOME ${shell_major}, ${session} session."

tmp="$(mktemp -d)"
trap 'rm -rf "${tmp}"' EXIT
if [[ -z "${zip}" ]]; then
    zip="${tmp}/${uuid}.shell-extension.zip"
    echo "Downloading the latest release…"
    if command -v curl > /dev/null; then
        curl -fsSL -o "${zip}" "${release_url}" || die "cannot download ${release_url}"
    elif command -v wget > /dev/null; then
        wget -q -O "${zip}" "${release_url}" || die "cannot download ${release_url}"
    else
        die "neither curl nor wget is installed"
    fi
fi
[[ -f "${zip}" ]] || die "no such file: ${zip}"

# The zip's own metadata says which GNOME versions it supports.
new_version="$(python3 - "${zip}" "${uuid}" "${shell_major}" <<'EOF'
import json, sys, zipfile
path, uuid, major = sys.argv[1:]
try:
    meta = json.loads(zipfile.ZipFile(path).read('metadata.json'))
except Exception as e:
    sys.exit(f'install.sh: {path} is not a GNOME extension zip ({e})')
if meta.get('uuid') != uuid:
    sys.exit(f'install.sh: {path} is {meta.get("uuid")!r}, not {uuid}')
versions = meta.get('shell-version', [])
if major not in versions:
    sys.exit(f'install.sh: this build of Locus supports GNOME {", ".join(versions)}, not {major}')
print(meta.get('version-name', '?'))
EOF
)"
[[ "${session}" == wayland ]] ||
    echo "Note: Locus is written and tested for Wayland sessions; this one is ${session}."

old_version="$(installed_version)"
if [[ -n "${old_version}" ]]; then
    echo "Updating Locus ${old_version} to ${new_version}…"
else
    echo "Installing Locus ${new_version}…"
fi
run gnome-extensions install --force "${zip}"

# gnome-extensions enable works only once the shell has loaded the extension,
# which for a new install is the next login. The shell reads these settings
# at login, so set them directly.
set_list enabled-extensions add
set_list disabled-extensions remove

# The main switch in the Extensions app: off means no user extension runs.
extensions_off=false
if [[ "$(gsettings get org.gnome.shell disable-user-extensions)" == true ]]; then
    echo
    echo "Extensions are switched off for your account (the main switch in the"
    echo "Extensions app), so Locus won't run until they are switched back on."
    if ask "Switch extensions on now? Other extensions you have enabled will start too."; then
        run gsettings set org.gnome.shell disable-user-extensions false
    else
        extensions_off=true
    fi
fi

echo
if "${dry_run}"; then
    echo "Dry run: nothing was changed."
    exit 0
fi
echo "Locus ${new_version} is installed in ${ext_dir}."
if [[ -f "${config_dir}/config.json" ]]; then
    echo "Your config, ${config_dir}/config.json, is used as it is."
fi
echo
echo "Next steps:"
step=1
if "${extensions_off}"; then
    echo "  ${step}. Switch extensions on: gsettings set org.gnome.shell disable-user-extensions false"
    step=$((step + 1))
fi
if [[ -n "${old_version}" ]] && shell_knows; then
    echo "  ${step}. Log out and back in. Until then the old version keeps running:"
    echo "     GNOME loads new extension code only at login."
else
    echo "  ${step}. Log out and back in (or just log in, if you installed over ssh)."
    echo "     GNOME loads new extensions only at login."
fi
step=$((step + 1))
if [[ -f "${config_dir}/config.json" ]]; then
    echo "  ${step}. Click the grid icon in the top bar: your layouts are under Launch."
else
    echo "  ${step}. Click the grid icon in the top bar. Launch \"Files + Text Editor\" to see a"
    echo "     built-in layout, or choose \"Edit config…\" to write your own."
fi
step=$((step + 1))
echo "  ${step}. No icon? Check:  gnome-extensions info ${uuid} | grep State"
echo "     and:            journalctl --user -b | grep -i locus"
echo
echo "Manual: https://github.com/gtnewton/locus#readme"
echo "To remove Locus:  curl -fsSL ${script_url} | bash -s -- --uninstall"
