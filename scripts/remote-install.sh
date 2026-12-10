#!/usr/bin/env bash
set -euo pipefail

# Dry-run performs only machine discovery and uname; every mutation is printed.
dry_run=false
machines=()
for arg in "$@"; do
    case "$arg" in
        --dry-run) dry_run=true ;;
        --help|-h) echo "Usage: $0 [--dry-run] [machine ...]"; exit 0 ;;
        -*) echo "Unknown option: $arg" >&2; exit 2 ;;
        *) machines+=("$arg") ;;
    esac
done
root=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
command -v hc >/dev/null || { echo 'hc is required' >&2; exit 1; }
command -v python3 >/dev/null || { echo 'python3 is required' >&2; exit 1; }
listing=$(hc machine ls --json)
connected=$(printf '%s' "$listing" | python3 -c '
import json, sys
value = json.load(sys.stdin)
for machine in value["machines"]:
    if machine.get("state") == "connected":
        print(machine.get("name") or machine["id"])
')
if [[ -z "$connected" ]]; then
    echo 'no connected machines' >&2
    exit 2
fi
print_command() {
    printf '+ '
    printf '%q ' "$@"
    printf '\n'
}
run() {
    if "$dry_run"; then print_command "$@"; else "$@"; fi
}
# hc file write takes at most 8 MB per call: send 7 MB parts, join them remotely and
# install only when the joined file has the local sha256.
upload() {
    local machine=$1 binary=$2 parts sum part upload_status n=0 remote=.local/bin/herdr-hud
    parts=$(mktemp -d) || return 1
    split -b 7m "$binary" "$parts/p." || { rm -rf "$parts"; return 1; }
    sum=$(shasum -a 256 "$binary" | cut -d' ' -f1)
    for part in "$parts"/p.*; do
        if hc file write --on "$machine" "$remote.part.$n" < "$part" >/dev/null; then
            n=$((n + 1))
        else
            upload_status=$?
            if ! hc exec --on "$machine" sh -c 'rm -f "$HOME"/.local/bin/herdr-hud.part.*'; then
                echo "$machine: could not clean up remote upload parts" >&2
            fi
            rm -rf "$parts"
            echo "$machine: upload of part $n failed (exit $upload_status)" >&2
            return "$upload_status"
        fi
    done
    rm -rf "$parts"
    hc exec --on "$machine" sh -c '
        dir="$HOME/.local/bin"; n=$1; want=$2; i=0; : > "$dir/herdr-hud.new"
        while [ "$i" -lt "$n" ]; do cat "$dir/herdr-hud.part.$i" >> "$dir/herdr-hud.new"; i=$((i + 1)); done
        rm -f "$dir"/herdr-hud.part.*
        got=$( (sha256sum "$dir/herdr-hud.new" 2>/dev/null || shasum -a 256 "$dir/herdr-hud.new") | cut -d" " -f1)
        [ "$got" = "$want" ] || { rm -f "$dir/herdr-hud.new"; echo "sha256 mismatch" >&2; exit 1; }
        chmod +x "$dir/herdr-hud.new" && mv "$dir/herdr-hud.new" "$dir/herdr-hud"
    ' sh "$n" "$sum"
}
built=' ' 
install_machine() {
    local machine=$1 platform target goos goarch binary output
    if ! platform=$(hc exec --on "$machine" uname -sm); then
        echo "$machine: FAILED (uname)" >&2
        return 1
    fi
    case "$platform" in
        'Darwin arm64') target=darwin-arm64; goos=darwin; goarch=arm64 ;;
        'Darwin x86_64') target=darwin-amd64; goos=darwin; goarch=amd64 ;;
        'Linux x86_64') target=linux-amd64; goos=linux; goarch=amd64 ;;
        'Linux aarch64') target=linux-arm64; goos=linux; goarch=arm64 ;;
        *) echo "$machine: SKIPPED (unsupported platform: $platform)"; return 0 ;;
    esac
    binary="$root/bin/$target/herdr-hud"
    if [[ "$built" != *" $target "* ]]; then
        run mkdir -p "$root/bin/$target" || return 1
        run env GOOS="$goos" GOARCH="$goarch" CGO_ENABLED=0 go -C "$root/hud" build -trimpath -ldflags "-s -w" -o "$binary" ./cmd/herdr-hud || return 1
        built+="$target "
    fi
    run hc exec --on "$machine" sh -c 'mkdir -p "$HOME/.local/bin"' || return 1
    if "$dry_run"; then
        printf '+ upload %q to %q:.local/bin/herdr-hud in 7 MB parts, verify sha256, install\n' "$binary" "$machine"
    else
        upload "$machine" "$binary" || return 1
    fi
    if "$dry_run"; then
        print_command hc exec --on "$machine" sh -c '"$HOME/.local/bin/herdr-hud" sys'
        echo "$machine: DRY-RUN ($target)"
    else
        output=$(hc exec --on "$machine" sh -c '"$HOME/.local/bin/herdr-hud" sys') || return 1
        printf '%s' "$output" | python3 -c '
import json, sys
value = json.load(sys.stdin)
assert isinstance(value.get("cpu_pct"), (int, float)), "missing cpu_pct"
assert not value.get("error"), value.get("error")
assert value.get("mem_total_bytes", 0) > 0, "missing memory total"
' || return 1
        echo "$machine: OK ($target)"
    fi
}
failed=0
if ((${#machines[@]})); then
    for machine in "${machines[@]}"; do
        if ! printf '%s\n' "$connected" | python3 -c 'import sys; sys.exit(sys.argv[1] not in sys.stdin.read().splitlines())' "$machine"; then
            echo "$machine: FAILED (not connected)" >&2
            failed=1
            continue
        fi
        if ! install_machine "$machine"; then echo "$machine: FAILED" >&2; failed=1; fi
    done
else
    while IFS= read -r machine; do
        [[ -n "$machine" ]] || continue
        if ! install_machine "$machine"; then echo "$machine: FAILED" >&2; failed=1; fi
    done <<< "$connected"
fi
exit "$failed"
