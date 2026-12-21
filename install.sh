#!/usr/bin/env bash
# Install or update Locus for the current user, switched on from the next
# login. Run it as yourself, not with sudo:
#
#   curl -fsSL https://raw.githubusercontent.com/gtnewton/locus/main/install.sh | bash
#
# or download it, read it, and run `bash install.sh`. Options:
#   --zip FILE   install this extension zip instead of the latest release
#   --dry-run    check and download, but change nothing
set -euo pipefail

uuid='locus@gtnewton.github.io'
release_url="https://github.com/gtnewton/locus/releases/latest/download/${uuid}.shell-extension.zip"

zip=''
dry_run=false
while (($#)); do
    case "$1" in
        --zip) zip="${2:?--zip needs a file}"; shift 2 ;;
        --dry-run) dry_run=true; shift ;;
        -h|--help) sed -n '2,10p' "${BASH_SOURCE[0]:-/dev/null}" 2>/dev/null || true; exit 0 ;;
        *) echo "install.sh: unknown option: $1" >&2; exit 2 ;;
    esac
done

die() { echo "install.sh: $*" >&2; exit 1; }
run() {
    if "${dry_run}"; then
        printf 'would run:'; printf ' %q' "$@"; echo
    else
        "$@"
    fi
}

((EUID != 0)) || die "run this as yourself, not as root: extensions are installed per user"
for cmd in gnome-shell gnome-extensions gsettings python3; do
    command -v "${cmd}" > /dev/null || die "${cmd} not found; Locus needs GNOME Shell"
done
if [[ "${XDG_SESSION_TYPE:-}" != wayland ]]; then
    echo "Note: this session is '${XDG_SESSION_TYPE:-unknown}', not wayland. Locus is written and tested for Wayland."
fi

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
shell_major="$(gnome-shell --version | grep -oE '[0-9]+' | head -n 1)"
python3 - "${zip}" "${uuid}" "${shell_major}" <<'EOF' || exit 1
import json, sys, zipfile
path, uuid, major = sys.argv[1:]
try:
    meta = json.loads(zipfile.ZipFile(path).read('metadata.json'))
except Exception as e:
    sys.exit(f'install.sh: {path} is not a GNOME extension zip ({e})')
if meta.get('uuid') != uuid:
    sys.exit(f'install.sh: {path} is {meta.get("uuid")!r}, not {uuid}')
versions = meta.get('shell-version', [])
print(f'Locus {meta.get("version-name", "")}, for GNOME {", ".join(versions)}.')
if major not in versions:
    sys.exit(f'install.sh: this is GNOME {major}; this build of Locus supports {", ".join(versions)}')
EOF

run gnome-extensions install --force "${zip}"

# gnome-extensions enable only works once the shell has loaded the extension,
# which for a new install is the next login. The shell reads these settings
# at login, so set them directly: Locus in enabled-extensions and out of
# disabled-extensions.
for key in enabled-extensions disabled-extensions; do
    # Prints the list with Locus added (enabled) or removed (disabled), or
    # nothing if it is already as it should be.
    wanted="$(python3 - "${key}" "${uuid}" "$(gsettings get org.gnome.shell "${key}")" <<'EOF'
import ast, sys
key, uuid, current = sys.argv[1:]
uuids = [] if current.strip().startswith('@as') else ast.literal_eval(current)
if key == 'enabled-extensions':
    new = uuids if uuid in uuids else uuids + [uuid]
else:
    new = [u for u in uuids if u != uuid]
if new != uuids:
    print('[' + ', '.join(repr(u) for u in new) + ']')
EOF
)"
    [[ -z "${wanted}" ]] || run gsettings set org.gnome.shell "${key}" "${wanted}"
done

if [[ "$(gsettings get org.gnome.shell disable-user-extensions)" == true ]]; then
    echo "Note: extensions are switched off as a whole. To switch them on:"
    echo "  gsettings set org.gnome.shell disable-user-extensions false"
fi

if "${dry_run}"; then
    echo "Dry run: nothing was changed."
else
    echo "Installed. Log out and back in to start Locus; a grid icon appears in the top bar."
fi
