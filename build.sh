#!/usr/bin/env bash
# Pack the extension into dist/<uuid>.shell-extension.zip.
# Does not install. To install (takes effect at next login):
#   gnome-extensions install --force dist/<uuid>.shell-extension.zip
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
out="${root}/dist"

mkdir -p "${out}"
gnome-extensions pack --force --out-dir="${out}" "${root}"
ls -l "${out}"/*.shell-extension.zip
