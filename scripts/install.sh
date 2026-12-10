#!/usr/bin/env bash
set -euo pipefail
root=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
app=${HERDR_APP_HOME:-"$HOME/.config/herdr-app"}
dry_run=false
force=false
while [ "$#" -gt 0 ]; do
    case "$1" in
        --dry-run) dry_run=true ;;
        --force) force=true ;;
        --help|-h) echo 'Usage: scripts/install.sh [--dry-run] [--force]'; echo '  --force  overwrite an existing, different theme file'; exit 0 ;;
        *) echo 'Unknown arguments' >&2; exit 2 ;;
    esac
    shift
done
# Validate all names and destinations before building or writing anything.
for mod in "$root"/mods/*; do
    [ -d "$mod" ] || continue
    name=${mod##*/}
    case "$name" in spaces|agents|tabs|menu|prompt|toast|help|confirm|files|changes|peek|picker|pane|worktree|workspace-chrome|workspace-status|new-menu|terminals-bar|terminals-pane|win98|machine-add)
        echo "Refusing shipped mod: $name" >&2; exit 1 ;; esac
    [ ! -L "$mod" ] && [ ! -L "$app/mods/$name" ] || { echo 'Refusing symlink mod directory' >&2; exit 1; }
done
for layout in "$root"/layouts/*.json; do
    [ -f "$layout" ] || continue
    name=${layout##*/}
    case "$name" in main.json|terminals.json|win98.json)
        echo "Refusing shipped layout: $name" >&2; exit 1 ;; esac
    [ ! -L "$app/layouts/$name" ] || { echo 'Refusing symlink layout' >&2; exit 1; }
done
command -v python3 >/dev/null || { echo 'Python 3 is required to merge key snippets' >&2; exit 1; }
[ ! -L "$app/keys.json" ] || { echo 'Refusing symlink keys.json' >&2; exit 1; }
merge_keys() {
    python3 - "$root/keys" "$app/keys.json" "$1" <<'PYKEYS'
import glob, json, os, shutil, stat, sys, tempfile, time
snippets, destination, mode = sys.argv[1:]
def object_json(path):
    with open(path, encoding="utf-8") as source:
        data = json.load(source)
    if not isinstance(data, dict):
        raise ValueError("Key config must be an object: " + path)
    return data
existing = os.path.exists(destination)
data = object_json(destination) if existing else {}
changes = []
builtins = {"cmd-alt-" + direction: "pane.go:" + direction for direction in ("left", "right", "up", "down")}
builtins["cmd-shift-enter"] = "pane.zoom"
# Normalize the older hub action before moving its exact default shortcut.
if isinstance(data.get("global"), dict):
    target = data["global"]
    if target.get("ctrl-shift-h") in ("cerberus.toggle", "hub.toggle"):
        previous = target["ctrl-shift-h"]
        target["ctrl-shift-h"] = "space-tree.hub"
        changes.append("global:ctrl-shift-h (migrate " + previous + ")")
for path in sorted(glob.glob(os.path.join(snippets, "*.json"))):
    for section, bindings in object_json(path).items():
        if not isinstance(bindings, dict) or not isinstance(data.get(section, {}), dict):
            raise ValueError("Key section must be an object: " + section)
        target = data.setdefault(section, {})
        for key, action in bindings.items():
            if section == "global" and key in builtins and target.get(key) == builtins[key]:
                previous = target[key]
                target[key] = action
                changes.append(section + ":" + key + " (migrate " + previous + ")")
            elif key not in target:
                target[key] = action
                changes.append(section + ":" + key)
# Remove only shipped Ctrl defaults once the replacement action is available.
target = data.get("global", {})
for suffix, action in (("h", "space-tree.hub"), ("n", "space-tree.nexus"), ("space", "space-tree.nexus-listen")):
    old, new = "ctrl-shift-" + suffix, "cmd-shift-" + suffix
    if target.get(old) == action and target.get(new) == action:
        del target[old]
        changes.append("global:" + old + " (remove " + action + ")")
if mode == "validate":
    sys.exit(0)
if not changes:
    print("Key bindings already present; preserving existing bindings")
    sys.exit(0)
if mode == "dry-run":
    print("Merge missing keys: " + ", ".join(changes))
    print("Back up existing keys.json before merging" if existing else "Create keys.json")
    sys.exit(0)
os.makedirs(os.path.dirname(destination), exist_ok=True)
if existing:
    backup = destination + ".bak-" + str(time.time_ns())
    shutil.copy2(destination, backup)
    print("Backed up keys.json: " + backup)
fd, staged = tempfile.mkstemp(prefix=".keys-", dir=os.path.dirname(destination))
try:
    with os.fdopen(fd, "w", encoding="utf-8") as output:
        json.dump(data, output, indent=2)
        output.write("\n")
    os.chmod(staged, stat.S_IMODE(os.stat(destination).st_mode) if existing else 0o600)
    os.replace(staged, destination)
finally:
    if os.path.exists(staged):
        os.unlink(staged)
print("Merged missing keys: " + ", ".join(changes))
PYKEYS
}
legacy_mods() {
    python3 - "$root/scripts/legacy-cerberus.json" "$app/mods" "$1" <<'PYLEGACY'
import hashlib, json, pathlib, shutil, sys
manifest, mods, mode = sys.argv[1:]
legacy = json.loads(pathlib.Path(manifest).read_text())
# Exact previous in-layout hub assets; preserve any user changes.
legacy.update({'hub-bar': {'mod.json': '2d4318e56bcc9b7a96e5af2da1173a4c16c56e412a17382882658beb04830d33', 'RECIPE.md': 'f09d17b9a6f1bf9bd872d29b7c3db00696ac5599e6b1743a2146079513120adb', 'main.js': '7fa119b316c980475931a64fb5bd89d8323abe725cb22de384e533345ea0ff00', 'model.js': '283fc3179f1f6416e4db88a379b98bd2f54bfbf770862bfe7bd9c566dfe92413'}, 'hub-cell': {'mod.json': '3a6baf344cf9980aa6338efaace426a180df6d84e78772000f1461a48eff38b9', 'RECIPE.md': '4e592724b39a760d269b739b0d9fcad851e0ac8d1a7050ac822d16e0849e591c', 'main.js': '4e5b79ccfd36502ad12bedeba77eb71f84745e423b22b70965a3905899cb0ad7'}})
for name, expected in legacy.items():
    folder = pathlib.Path(mods) / name
    if not folder.exists() and not folder.is_symlink():
        continue
    entries = list(folder.rglob("*")) if folder.is_dir() and not folder.is_symlink() else []
    if folder.is_symlink() or not folder.is_dir() or any(p.is_symlink() for p in entries):
        print("Preserve legacy mod (not an unmodified install): " + str(folder))
        continue
    files = {str(p.relative_to(folder)): hashlib.sha256(p.read_bytes()).hexdigest()
             for p in entries if p.is_file() and str(p.relative_to(folder)) not in {"gpui-kit.d.ts", "jsconfig.json"}}
    # Ignore only the app-generated root editor files; other extras belong to the user.
    dirs = {str(p.relative_to(folder)) for p in entries if p.is_dir()}
    expected_dirs = {str(parent) for file in expected for parent in pathlib.Path(file).parents if str(parent) != "."}
    if files != expected or dirs != expected_dirs:
        print("Preserve legacy mod (modified or extra files): " + str(folder))
        continue
    print(("Would remove" if mode == "dry-run" else "Remove") + " unmodified legacy mod: " + str(folder))
    if mode != "dry-run":
        shutil.rmtree(folder)
PYLEGACY
}
backup_layout() {
    python3 - "$1" "$layout_backups" <<'PYLAYOUT'
import os, pathlib, re, shutil, sys, tempfile, time

source, backups = map(pathlib.Path, sys.argv[1:])
backups.mkdir(parents=True, exist_ok=True)
seconds, nanos = divmod(time.time_ns(), 10**9)
timestamp = time.strftime("%Y%m%dT%H%M%S", time.gmtime(seconds)) + f".{nanos:09d}Z"
backup = backups / f"{source.name}.{timestamp}"
with tempfile.NamedTemporaryFile(dir=backups, prefix=".layout-") as staged:
    with source.open("rb") as installed:
        shutil.copyfileobj(installed, staged)
    staged.flush()
    # Publish the completed backup without replacing an existing one.
    os.link(staged.name, backup)
pattern = re.compile(re.escape(source.name) + r"\.\d{8}T\d{6}\.\d{9}Z")
versions = sorted(path for path in backups.iterdir()
                  if pattern.fullmatch(path.name) and path.is_file() and not path.is_symlink())
for expired in versions[:-3]:
    try:
        expired.unlink()
    except FileNotFoundError:
        # Another installer may already have pruned this version.
        pass
print("Backed up layout: " + str(backup))
PYLAYOUT
}
copy_layouts() {
    local source destination
    for source in "$root"/layouts/*.json; do
        [ -f "$source" ] || continue
        destination="$app/layouts/${source##*/}"
        if [ -e "$destination" ] && ! cmp -s "$source" "$destination"; then
            if "$dry_run"; then
                echo "Back up $destination to $layout_backups"
            else
                backup_layout "$destination"
            fi
        fi
        if ! "$dry_run"; then cp "$source" "$destination"; fi
    done
    if "$dry_run"; then echo "Copy custom layouts: $app/layouts"; fi
}
layout_backups="$app/backups/herdr-cockpit/layouts"
merge_keys validate
# Themes: only the shipped names; never replace a different file unless --force.
theme_names='styx asphodel elysium'
themes_to_copy=
for name in $theme_names; do
    src="$root/themes/$name.json"
    dest="$app/themes/$name.json"
    [ -f "$src" ] || continue
    [ ! -L "$dest" ] || { echo "Refusing symlink theme: $dest" >&2; exit 1; }
    if [ -e "$dest" ] && ! cmp -s "$src" "$dest" && ! "$force"; then
        echo "Refusing to overwrite a different theme: $dest (use --force)" >&2; exit 1
    fi
    themes_to_copy="$themes_to_copy $name"
done
command -v rsync >/dev/null || { echo 'rsync is required' >&2; exit 1; }
case $(uname -s) in Darwin) goos=darwin ;; Linux) goos=linux ;; *) echo 'Unsupported OS' >&2; exit 1 ;; esac
case $(uname -m) in arm64|aarch64) goarch=arm64 ;; x86_64|amd64) goarch=amd64 ;; *) echo 'Unsupported architecture' >&2; exit 1 ;; esac
prebuilt="$root/bin/$goos-$goarch/herdr-hud"
if command -v go >/dev/null; then
    build=true
elif [ -f "$prebuilt" ]; then
    build=false
else
    echo "Go is required, or supply $prebuilt" >&2; exit 1
fi
if "$dry_run"; then
    if "$build"; then echo "Build hud/cmd/herdr-hud for $goos/$goarch"; else echo "Use prebuilt $prebuilt"; fi
    if [ "$goos" = darwin ] && command -v swiftc >/dev/null; then
        echo "Build herdr-listen"
        if [ "${HERDR_SKIP_LISTEN_PREPARE:-}" = 1 ]; then
            echo "Skip herdr-listen prepare (HERDR_SKIP_LISTEN_PREPARE)"
        else
            echo "nohup \"$HOME/.local/bin/herdr-listen\" --prepare --locale ko-KR >/dev/null 2>&1 &"
        fi
    else
        echo "Skip herdr-listen (needs macOS swiftc)"
    fi
    echo "Sync custom mods: $app/mods (exclude tests and editor files)"
    copy_layouts
    merge_keys dry-run
    legacy_mods dry-run
    for name in $themes_to_copy; do
        if [ -e "$app/themes/$name.json" ]; then
            if cmp -s "$root/themes/$name.json" "$app/themes/$name.json"; then echo "Theme $name: unchanged"; else echo "Theme $name: overwrite (--force)"; fi
        else
            echo "Theme $name: copy to $app/themes/$name.json"
        fi
    done
    echo "Install helper: $HOME/.local/bin/herdr-hud"
    exit 0
fi
scratch=$(mktemp -d)
trap 'rm -rf "$scratch"' EXIT
if "$build"; then
    CGO_ENABLED=0 go -C "$root/hud" build -trimpath -ldflags '-s -w' -o "$scratch/herdr-hud" ./cmd/herdr-hud
else
    cp "$prebuilt" "$scratch/herdr-hud"
    # Copies can restore quarantine, which prevents the helper from running.
    if [ "$goos" = darwin ]; then xattr -d com.apple.quarantine "$scratch/herdr-hud" 2>/dev/null || true; fi
fi
mkdir -p "$HOME/.local/bin" "$app/mods" "$app/layouts"
# Stage next to the destination so the final rename is atomic.
helper_tmp=$(mktemp "$HOME/.local/bin/.herdr-hud.XXXXXX")
trap 'rm -f "${helper_tmp:-}"; rm -rf "$scratch"' EXIT
cp "$scratch/herdr-hud" "$helper_tmp"
if [ "$goos" = darwin ]; then xattr -d com.apple.quarantine "$helper_tmp" 2>/dev/null || true; fi
chmod 755 "$helper_tmp"
if [ "$goos" = darwin ] && command -v swiftc >/dev/null; then
    echo "Build herdr-listen"
    if swiftc -O "$root/hud/listen-macos/main.swift" "$root/hud/listen-macos/LaughFilter.swift" "$root/hud/listen-macos/TranscriptKeeper.swift" "$root/hud/listen-macos/AnalyzerSpeech.swift" -o "$scratch/herdr-listen" \
        -Xlinker -sectcreate -Xlinker __TEXT -Xlinker __info_plist \
        -Xlinker "$root/hud/listen-macos/Info.plist"; then
        if ! codesign --force -s - --identifier dev.herdr-cockpit.listen "$scratch/herdr-listen"; then
            echo "Warning: could not sign herdr-listen; continuing" >&2
        fi
        listen_tmp=
        if listen_tmp=$(mktemp "$HOME/.local/bin/.herdr-listen.XXXXXX") && \
            cp "$scratch/herdr-listen" "$listen_tmp" && chmod 755 "$listen_tmp" && \
            mv -f "$listen_tmp" "$HOME/.local/bin/herdr-listen"; then
            echo "Install helper: $HOME/.local/bin/herdr-listen"
            if [ "${HERDR_SKIP_LISTEN_PREPARE:-}" = 1 ]; then
                echo "Skip herdr-listen prepare (HERDR_SKIP_LISTEN_PREPARE)"
            else
                nohup "$HOME/.local/bin/herdr-listen" --prepare --locale ko-KR >/dev/null 2>&1 &
            fi
        else
            echo "Warning: could not install herdr-listen; continuing" >&2
        fi
        if [ -n "$listen_tmp" ]; then rm -f "$listen_tmp"; fi
    else
        echo "Warning: could not build herdr-listen; continuing" >&2
    fi
else
    echo "Skip herdr-listen (needs macOS swiftc)"
fi
for mod in "$root"/mods/*; do
    [ -d "$mod" ] || continue
    mkdir -p "$app/mods/${mod##*/}"
    rsync -a --delete --exclude='*.test.mjs' --exclude=package.json --exclude=gpui-kit.d.ts --exclude=jsconfig.json "$mod/" "$app/mods/${mod##*/}/"
done
copy_layouts
merge_keys write
legacy_mods write
if [ -n "$themes_to_copy" ]; then
    mkdir -p "$app/themes"
    for name in $themes_to_copy; do
        cp "$root/themes/$name.json" "$app/themes/$name.json"
    done
fi
mv -f "$helper_tmp" "$HOME/.local/bin/herdr-hud"
echo "Installed herdr-hud and cockpit files. Select cockpit in the layout chooser."
