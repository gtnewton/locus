#!/usr/bin/env bash
# Pack the extension into dist/<uuid>.shell-extension.zip, then wrap it with
# INSTALL.md (as README.md) and README.md (as REFERENCE.md) in
# dist/locus-<commit>.zip, a folder to carry to another machine.
# Does not install. To install here (takes effect at next login):
#   gnome-extensions install --force dist/<uuid>.shell-extension.zip
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
out="${root}/dist"
uuid="$(python3 -c 'import json, sys; print(json.load(open(sys.argv[1]))["uuid"])' "${root}/metadata.json")"
ext_zip="${out}/${uuid}.shell-extension.zip"

mkdir -p "${out}"
# Files other than extension.js, metadata.json, prefs.js and stylesheet.css
# must be named here or they are left out of the zip: every other .js module
# at the top level, and the default config.
extra=(--extra-source=default-config.json)
for f in "${root}"/*.js; do
    case "$(basename "${f}")" in
        extension.js|prefs.js) ;;
        *) extra+=("--extra-source=$(basename "${f}")") ;;
    esac
done
gnome-extensions pack --force --out-dir="${out}" "${extra[@]}" "${root}"

if ! command -v zip > /dev/null; then
    echo "zip is not installed: built ${ext_zip} only, without the bundle for other machines" >&2
    ls -l "${ext_zip}"
    exit 0
fi

# The bundle is named after the commit, with "-dirty" if the files that go
# into the extension or the bundle differ from it.
rev="$(git -C "${root}" rev-parse --short HEAD)"
dirty=""
if ! git -C "${root}" diff --quiet HEAD -- \
        ./*.js metadata.json default-config.json INSTALL.md README.md; then
    dirty="-dirty"
fi
name="locus-${rev}${dirty}"

stage="$(mktemp -d)"
trap 'rm -rf "${stage}"' EXIT
mkdir "${stage}/${name}"
cp "${ext_zip}" "${stage}/${name}/"
version="$(python3 -c 'import json, sys; print(json.load(open(sys.argv[1])).get("version-name", "?"))' "${root}/metadata.json")"
{
    head -n 1 "${root}/INSTALL.md"
    printf '\nVersion %s, build %s, %s.\n' "${version}" "${rev}${dirty}" "$(date '+%Y-%m-%d %H:%M')"
    tail -n +2 "${root}/INSTALL.md"
} > "${stage}/${name}/README.md"
cp "${root}/README.md" "${stage}/${name}/REFERENCE.md"

rm -f "${out}"/locus-*.zip   # earlier bundles; rebuilt from git if needed
(cd "${stage}" && zip -qr "${out}/${name}.zip" "${name}")

ls -l "${ext_zip}" "${out}/${name}.zip"
