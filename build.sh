#!/usr/bin/env bash
# Pack the extension into dist/<uuid>.shell-extension.zip.
# Does not install. To install (takes effect at next login):
#   gnome-extensions install --force dist/<uuid>.shell-extension.zip
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
out="${root}/dist"

mkdir -p "${out}"
# Files other than extension.js, metadata.json, prefs.js and stylesheet.css
# must be named here or they are left out of the zip.
gnome-extensions pack --force --out-dir="${out}" \
    --extra-source=default-config.json \
    "${root}"
ls -l "${out}"/*.shell-extension.zip
