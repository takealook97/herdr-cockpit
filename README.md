# Herdr Cockpit

A compact cockpit for Herdr.app: provider usage across the top, a machine/space/tab/pane tree on the left, and an agent list underneath. The standalone `herdr-hud` helper supplies system readings, usage, and terminal models. It works with ordinary CLI logins; cr and orch are optional.

Drag sibling tab rows to save their native Herdr order; the sidebar and Hub follow that order. Drag a tab to another space too: dropping on a tab row inserts it at that position (an insertion line shows where), and dropping on a space row appends it. Tabs that still hold live orch workers, tabs with mod panes, moves between machines, and moves involving the Hub are refused with a message. A moved tab with split panes is laid out side by side in one row. When a remote machine is unavailable, the cockpit tab bar's close button hides the tab on this screen while keeping its machine registration and remote tasks. Remote spaces with all tabs hidden disappear from the tree. Right-click the remote machine and choose **Show hidden tabs** to restore them.

Screenshot placeholder: a sanitized preview will be added after an installed-layout review. No screenshot or personal app state is bundled.

## Requirements

- Herdr.app with custom layout/mod support and its `hc` command.
- macOS or Linux on arm64 or amd64, Bash, rsync, and Python 3 (for safe key merging).
- Go 1.27+ to build, or a trusted prebuilt helper at `bin/<os>-<arch>/herdr-hud` (for example `bin/darwin-arm64/herdr-hud`).
- The provider CLIs and your own logins for the usage cards you want: `codex`, `claude`, and `agy` for Gemini. Missing providers show placeholders.
- Node.js for development tests; Go for the optional remote installer.

## Install

```sh
make setup
./scripts/install.sh --dry-run
make install
```

The installer builds the helper and installs it at `$HOME/.local/bin/herdr-hud`. If Go is absent, it uses the matching prebuilt instead. It copies `layouts/cockpit.json`, `themes/{styx,asphodel,elysium}.json`, and `mods/{usage-bar,space-tree,agent-list,hub-head,cockpit-tabs,nexus}` into `${HERDR_APP_HOME:-$HOME/.config/herdr-app}`. On macOS with `swiftc` the installer also builds `herdr-listen` into `$HOME/.local/bin`; it is skipped otherwise and never fails the install. Tests, package metadata, and generated editor files are excluded. Shipped mod/layout names are reserved and rejected before any writes. Repeating the install updates only these custom assets and the helper, preserving excluded editor files; it preserves app state, settings, and the selected layout. It merges missing bindings from `keys/*.json` into `keys.json`, backing up an existing file first. Existing custom bindings win, including a conflicting Cmd-Shift-H; built-in Cmd-Alt-arrow and Cmd-Shift-Enter actions migrate to hub-aware space-tree wrappers; the previous `cerberus.toggle` and `hub.toggle` bindings migrate to `space-tree.hub`. Hub uses Cmd-Shift-H, Nexus uses Cmd-Shift-N, and listening uses Cmd-Shift-Space. Exact previous Ctrl-Shift defaults for these actions are removed only when the matching Cmd binding is available; customized Ctrl bindings and Ctrl defaults whose Cmd replacement is occupied are preserved. Old `hub`, `hub-bar`, `hub-cell`, `cerberus`, `cerberus-bar`, and `cerberus-cell` directories are removed only when their complete file set and contents match the previous install; app-generated `gpui-kit.d.ts` and `jsconfig.json` are ignored during comparison, while modified directories and other extra files are preserved. `--dry-run` previews this merge without writing. Malformed key files are rejected before installation. Different existing theme files are preserved unless `--force` is given.

Select **cockpit** in Herdr's layout chooser (**Ctrl-Shift-L**), or invoke `layout.switch cockpit`. Keep the shipped layouts available as a fallback.

The mods call `sh -c 'exec "$HOME/.local/bin/herdr-hud" "$@"' hud ...`, so the same configuration works on another machine without personal paths or PATH assumptions. System readings, usage, and Linear follow the active space's machine. The sidebar reads terminal metadata from the local helper.

To install only the helper on connected Herdr machines:

```sh
./scripts/remote-install.sh --dry-run [machine ...]
./scripts/remote-install.sh [machine ...]
```

Omit machine names to target all connected machines. This explicitly writes to those machines. The script cross-builds for each detected Darwin/Linux arm64/amd64 platform, uploads in 7 MB parts with `hc file write`, verifies the joined SHA-256 before installation, and checks `sys`. It does not install remote mods or change layouts.

## Linear and top-bar settings

Click **Linear** to the left of CPU/RAM to see your open assigned issues. The dropdown groups them by status and shows their priority, project, and due date. Click a row to expand its status, priority, due date, assignee, full project name, labels, and description inline. Click it again to collapse the details. The dropdown never opens the Linear app or site. **Refresh** fetches the list again and clears cached details. The button shows the issue count and a dot if any issue is blocked or overdue. The Linear button appears only on machines with a confirmed or expired connection and is hidden elsewhere, where the settings popup still offers connection controls.

Click an issue’s status mark to move it to Done. Use **Undo** to restore its previous status. The helper exposes the same actions as `herdr-hud linear complete <ID>` and `herdr-hud linear restore <ID> <token>`, using the token returned by complete. It writes through GraphQL with a saved API key or through Claude Code Linear MCP, then clears the issue cache on success. A read-only key returns `forbidden` when Linear denies the write.

Click the gear to the right of CPU/RAM to show or hide Codex, Claude, Gemini, Linear, or CPU/RAM. Changes apply immediately and persist across restarts. The gear stays visible.

The Linear dropdown and settings stay on the machine selected when they open. Settings shows the target machine's name for remote connections. The helper on that machine uses its saved Linear API key if available, then falls back to its default Claude Code Linear MCP session. Connecting through the masked input sends the key to that machine via Herdr exec and saves it there. **Disconnect** removes that machine's saved key. Install or update the helper on each remote machine with `scripts/remote-install.sh`.

You can turn Linear on from settings for the active machine once the popup confirms a connection. You can turn it off anytime. Connecting with an API key shows the Linear button if the target machine is still active.

## nexus

NEXUS is the locked top row above hub under **This computer**. Click it or press **Cmd-Shift-N** from any tab of the cockpit layout to open a dimmed, centered dialog with a dedicated Claude Code terminal. The same shortcut closes it. It works only in the cockpit layout, because the space-tree mod receives the bindings.

Each command is routed by one stateless model call that sees only the local Head roster (space · tab, status and model, plus current folder, report/title and the last three non-empty terminal lines for up to 8 Heads), the last 6 Nexus log entries and the command, so context never grows; terminal context is collected in parallel with a 1.5 s budget. Nexus sends with `hc send` only to a validated local Head (no remote Heads, workers or observers). It infers unnamed targets from topic overlap with Head context; when the target is ambiguous or confidence is below 0.6 it asks, with candidate chips, and naming a Head by voice within 90 seconds forwards the pending request. Status questions are forwarded as messages to that Head too; Nexus does not answer them itself. Routing preserves your wording, strips only the target naming and speech noise, and matches Head names by pronunciation as well as spelling. After a send the dialog closes and focuses the target Head.

Use `herdr-hud nexus route --dry-run --text "..." --roster '[...]'` to preview routing without touching any files, sending, logging or navigation.

Laughter and fillers are stripped locally before the model call. Input that is not a command is ignored without sending or logging.

Model: the `HERDR_NEXUS_MODEL` environment variable, or `${XDG_CONFIG_HOME:-~/.config}/herdr-hud/nexus.json` with `{"model":"<key>"}`; the default is `claude-medium-m`. It accepts orch catalog keys of the Claude or Codex families; `{"model":"claude-haiku"}` is an opt-in lighter option that may miss misheard Head names. Router effort defaults to `low`; set `"effort":"medium"` or `"high"` in `nexus.json` to override (Haiku omits effort). The CLI runs without user settings, MCP servers, tools or slash commands. A failure or the 20 s timeout sends nothing.

For voice input, press Cmd-Shift-Space to start Claude Code’s built-in dictation and speak Korean. Speaking and pausing for about 1.8 s sends automatically when the transcript is non-empty. The second Cmd-Shift-Space still ends recording immediately and always sends, including short phrases. Set `"autoSendSilenceMs":1800` in `nexus.json` to tune the pause (800–10000 ms); `0` disables automatic sending. A `UserPromptSubmit` hook routes the text and blocks the model call. Set `"voiceInput":"apple"` in `nexus.json` to keep the old `herdr-listen` bar.

The Apple voice option is macOS only, with on-device ko-KR speech recognition through `herdr-listen`. The default `speechEngine: "auto"` uses SpeechAnalyzer on macOS 26 when the locale and assets are available, falling back to legacy SFSpeechRecognizer otherwise. Asset preparation is bounded to 20 s; `"speechEngine":"legacy"` or `"analyzer"` selects the preferred engine explicitly (analyzer still falls back when unavailable). Head names are supplied as contextual hints, including spaced and joined variants. The latest non-empty recognition survives an empty final result. Apple’s on-device SoundAnalysis classifier detects laughter and trims overlapping transcript segments before routing; laughter-only input sends nothing. Very short words right next to laughter may be trimmed with it; `--laugh-threshold` (0.1–0.99, default 0.5) tunes detection. The text fallback filter remains in place. Five dots follow the input level (dimmed during laughter) and partial text fills the input. 1.2 s of silence ends listening, and the text is sent after a 1.0 s countdown that Esc or editing cancels. It requires System Settings > Keyboard > Dictation to be enabled and microphone and speech recognition permission for “herdr-listen”. macOS asks once for each permission; reinstalling may prompt again because the ad-hoc signature changes. Without `herdr-listen` the mic button is hidden. Optional `"serverSpeech":true` in `nexus.json` selects legacy recognition with Apple server recognition permitted: audio may be sent to Apple. This is off by default. Optional `keepAudio` in `nexus.json` (off by default) keeps the newest N audio samples locally for [laughter evaluation](scripts/laugh-eval/README.md).

## hub

Click **hub**, the locked section under **This computer**, or press **Cmd-Shift-H** to show your Head terminals inside the cockpit layout. Click the header to open; click a Head row to open and focus that terminal. Cmd-Shift-H toggles back to normal work. Selecting a space, tab or pane in the tree also closes hub. The normal tab bar stays hidden while hub is open.

Herdr renders the original interactive terminals in native-style cards, with a program icon, source tab/space name and dim cwd; clicking the header focuses the source terminal. Input goes directly to the Head. The grid uses one row for one or two Heads, and two rows for larger sets, with `ceil(count / rows)` columns. Empty hub shows a placeholder. There is no hub space, observer process or managed terminal to create or kill. Existing spaces from an earlier version remain yours to remove manually.

**Cmd-Alt-arrow** moves between neighboring hub cells; **Cmd-Shift-Enter** toggles the focused cell to a full hub view and back. Outside hub these shortcuts call the original `pane.go` and `pane.zoom` commands. **Cmd-[ / Cmd-]** retain their built-in agent navigation. The installer adds missing bindings and rewrites only exact built-in values, preserving custom shortcuts and backing up keys first.

Hub shows eligible Heads across all spaces and tabs on the current PC. Remote Heads never appear, even when a remote space is selected. Heads exclude orch workers and legacy observers. Space-tree polls each machine's helper every three seconds for sidebar metadata and rebuilds changed grid membership after a 500 ms debounce. Failed polls retain the last known metadata. Hub requires cockpit's `work-stack` layout and uses the Herdr CLI to write the grid, avoiding the mod host's argument nesting limit.

## report

Click **Report** in the top bar, right after Linear (or in Linear's place when Linear is hidden), to swap the work area for the run report of the current Head. Click it again to return to the code view; the button stays highlighted while the report is open. Opening it from hub closes hub first, and opening hub from the report returns to hub.

The report shows the run's summary, key figures, a timeline of workers and tasks with their status spelled out in words, and the report tables, scrollable. It reads `orch report --for-terminal <Head terminal> --json` every five seconds, only while it is on screen. If a read fails, the last data stays and a one-line error appears above it. **브라우저에서 보기** runs `orch report --run <id> --html --open`. It needs `orch` on the mod host's login-shell `PATH`.

## Themes

`themes/` ships three Herdr themes: `styx` (very dark blue-black), `asphodel` (muted grey-green dark) and `elysium` (warm paper light with a soft gold accent). `scripts/install.sh` copies them into the app's `themes/` folder, refusing to overwrite a different file of the same name unless `--force` is given. Pick one from the theme menu, with `app.theme {name}`, or set a layout's root `theme`. Contrast ratios and details are in [themes/README.md](themes/README.md).

## Data collection

Successful subcommands emit JSON. Operational failures are represented by bounded errors so the UI can show placeholders or stale readings.

```sh
herdr-hud sys
herdr-hud panes
herdr-hud usage --selected --max-age 120s
herdr-hud usage --terminals t1,t2 --max-age 120s
herdr-hud usage --refresh
herdr-hud linear status
herdr-hud linear issues [--max-age D] [--refresh]
herdr-hud linear issue IDENTIFIER
herdr-hud linear connect --key KEY
herdr-hud linear disconnect
herdr-hud nexus route --text TEXT --roster ROSTER_JSON
herdr-hud nexus send --to ADDRESS --text MESSAGE --roster ROSTER_JSON
herdr-hud nexus log [--limit N]
herdr-hud nexus context warm
herdr-hud nexus listen start [--hints "wiki-island,ontology"]
herdr-hud nexus listen stop|status
```

The `nexus` subcommands back the Nexus dialog: `route` and `send` call the configured model and `hc send`, `log` reads the local command log, and `listen` controls `herdr-listen`.

`sys` measures CPU tick deltas and memory using gopsutil plus `vm_stat` on macOS or `/proc/meminfo` on Linux. Cache files live only in `${XDG_CACHE_HOME:-$HOME/.cache}/herdr-hud`; cache directories/files use private permissions.

`usage` reads Codex rate limits through `codex app-server`, Claude usage through its OAuth usage endpoint using the existing macOS keychain or credential file, and Gemini usage through `agy -p /usage`. The usage bar shows remaining Claude Limit resets and their nearest expiry alongside Codex reset credits. It does not redeem credits. Provider backoff and minimum refresh floors apply, including 120 seconds for Claude and 300 seconds for Gemini. `--refresh` still respects provider floors and retry backoff.

With no cr registry, `usage` and `usage --selected` use ordinary homes (`~/.codex`, the default Claude login, and agy's own login). With a cr registry (`${CR_HOME:-$HOME/.local/share/cr}/registry.json`), `--selected` follows its current account-selection rules. An intentionally empty registry stays empty. `--terminals` identifies local terminal processes and their account homes, excludes remote addresses, and treats an explicit empty terminal list as empty; Gemini remains a machine-wide source.

`panes` reads `hc ls/get` for agent programs and launch model/effort. Without orch run files, `runs` is empty and terminals still appear. The HEAD tag marks Head sessions: agent panes (Claude, Codex, agy) on a machine where orch is installed that are not orch workers, Hub observers or voice terminals; it no longer depends on an active orch run, and an aliased Head keeps its alias text with the tag beside it. If `${ORCH_HOME:-$HOME/.orch}/runs/*/run.json` exists, active runs add worker roles. Worker models come from `orch models --json` (found on `PATH` or at `~/.local/bin/orch` for GUI hosts with a bare `PATH`); because Space Tree starts a fresh helper per poll, the result is also cached in `${XDG_CACHE_HOME:-~/.cache}/herdr-hud/orch-catalog.json` (a success for 5 minutes, a failed or empty lookup for 30 s), keyed by a digest of the resolved orch executable, the models file (`ORCH_MODELS_FILE` or `${ORCH_HOME:-~/.orch}/models.yaml`) and `ORCH_*`/`CODEX_*`/`CLAUDE_*` environment overrides; no environment values are stored. Without a writable cache directory the helper keeps the result in memory only. Meanwhile the raw worker key is shown. Live Claude model/effort comes from that process's `sessions/<pid>.json` and a bounded transcript tail. Before the first turn, session model/effort metadata takes precedence over launch argv; missing fields fall back to the process's `CLAUDE_MODEL` or `ANTHROPIC_MODEL`, then project `.claude/settings.local.json`, project `.claude/settings.json`, and the Claude config directory's `settings.json` (`model` and `effortLevel`). These small metadata reads are bounded to 64 KiB; malformed or unavailable files are ignored. Claude family aliases such as `opus`, `sonnet`, `haiku`, `fable`, and `opusplan` resolve through `orch models --json` to concrete IDs and use the same display formatting as transcript models (for example `opus-5.5`). Unresolved aliases retain their text. `CLAUDE_CODE_EFFORT_LEVEL` overrides settings effort; launch `--effort` overrides that environment value. Later transcript metadata overrides these fallbacks. For local Codex terminals, live model/effort metadata from the native process’s single open `rollout-*.jsonl` overrides launch argv and matching worker catalog values, preserving exact model IDs (including Astra). Only complete `turn_context` records in a bounded 4 MiB tail are used; a `/model` change may remain invisible until the next turn records that context. A bounded metadata-only `codex-models.json` cache (at most 256 entries) tracks PID, session path, file identity, size and modification time; unchanged sessions reuse it, and growing sessions retain verified metadata when it falls outside the tail. Ambiguous or unavailable process/session information leaves launch/catalog fallbacks intact. These integrations are read-only and no orch code is linked into the helper.

On temporary failures the top bar keeps the last usage reading; it dims a card when the reading is older than 15 minutes, when login is needed, or when there is no usable reading yet (for example after a first failure), and hovering shows the reason. Usage state changes are logged to `usage-events.jsonl` in the helper cache directory (`~/.cache/herdr-hud/` by default, `$XDG_CACHE_HOME/herdr-hud/` when set; last 200 entries). The usage bar polls system readings every second and selected-account usage every minute (`--max-age 45s`). Machine switches and agent completion trigger debounced reads. The space tree polls pane metadata every three seconds and the agent list every five seconds. See each mod's recipe for UI behavior.

`linear issues` fetches open assigned issues on the target machine. The bar polls every 30 minutes while the Linear button is visible. Opening the dropdown refreshes the issues if the cache is older than one minute. Refresh requests an immediate fetch. `linear issue` reads one issue by identifier, such as `ABC-123`, using the same connection. The dropdown reuses each in-memory detail reply for 60 seconds. Linear calls use no AI tokens.

An accent border on the Linear button marks issues newly assigned since the dropdown was last opened. Opening the dropdown clears the border and shows a dot next to those issues until the dropdown closes. The first successful read establishes a baseline for the current account.

## Privacy

There is no hosted collector or telemetry. Data is gathered and cached on the machine where the helper runs. Usage queries contact provider services only through your own existing logins; the mods receive JSON, never credentials. Account labels, paths, usage, model names, and terminal addresses may appear in local JSON/cache files. Claude and Codex transcript inspection emits no message contents; Codex reads only `turn_context` model/effort metadata from its bounded tail. The hub renders interactive terminal content inside the local layout. Herdr persists the grid layout and Head metadata in shared mod state. Hub does not save terminal screens or message text. Nexus sends the Head roster (including bounded current-folder, report/title and recent terminal context for up to 8 Heads), the last 6 log entries and your command to the configured model provider through your own CLI login. Bounded Head context is cached privately with 20 s freshness in `nexus-context.json`; each cache write drops entries older than 10 minutes, keeping only recent entries for at most 10 minutes. Voice ensure and recording start warm it in a detached process. Cache misses fetch in parallel with a 1 s budget. It stores up to 50 command entries (text, target, reply) locally in `${XDG_CACHE_HOME:-$HOME/.cache}/herdr-hud/nexus-log.json` with private permissions. Voice audio is recognized on device by default (`serverSpeech` explicitly permits sending audio to Apple); it is stored only when `keepAudio` is explicitly enabled, as private local WAV/JSON pairs with the newest N retained (see [laughter evaluation](scripts/laugh-eval/README.md)); turning it off does not delete existing samples. Review screenshots before sharing them.

On the target machine, Linear stores a validated API key in the macOS keychain under `herdr-hud-linear`, or in `${XDG_CONFIG_HOME:-$HOME/.config}/herdr-hud/linear.json` with mode 0600 on other platforms. The helper reads the Claude Code Linear MCP token in place without refreshing or writing it. Assigned issues are cached privately per credential generation. Herdr's shared state stores display preferences and revision metadata. For unread tracking, it stores account identifiers and open issue identifiers locally for up to eight accounts, ordered by the last update to each seen list.

Connecting sends the API key to the target machine through Herdr exec. It is briefly visible in that machine's `linear connect --key` process arguments and macOS keychain command arguments. Running the command manually can also put the key in shell history.

## Develop

```sh
make build
make test
herdr-app check "$PWD/mods/usage-bar"
herdr-app check "$PWD/mods/space-tree"
herdr-app check "$PWD/mods/agent-list"
herdr-app check "$PWD/mods/hub-head"
```

`make setup` enables the tracked commit-message hook: English `type: imperative summary`, up to 72 characters, without a trailing period. Tests use synthetic fixtures and fake commands, with no provider network requests or personal app state.

## Uninstall

Switch to a shipped layout first. Remove only the installed `layouts/cockpit.json`, `themes/{styx,asphodel,elysium}.json`, `mods/usage-bar`, `mods/space-tree`, `mods/agent-list`, `mods/cockpit-tabs`, and `mods/hub*` from your Herdr app home, plus `$HOME/.local/bin/herdr-hud`. Optionally remove `${XDG_CACHE_HOME:-$HOME/.cache}/herdr-hud`. Remove `global.cmd-shift-h` from `keys.json` only if it still points to `space-tree.hub`; keep any replacement shortcut. Restore only bindings that still point to the installed wrappers:

| Key | Installed wrapper | Restore built-in |
| --- | --- | --- |
| `cmd-alt-left` | `space-tree.go-left` | `pane.go:left` |
| `cmd-alt-right` | `space-tree.go-right` | `pane.go:right` |
| `cmd-alt-up` | `space-tree.go-up` | `pane.go:up` |
| `cmd-alt-down` | `space-tree.go-down` | `pane.go:down` |
| `cmd-shift-enter` | `space-tree.zoom` | `pane.zoom` |

Keep any custom replacement binding. On remote machines remove the helper there as well. Your provider logins, cr/orch data, and other Herdr settings stay in place.

MIT licensed; see [LICENSE](LICENSE).
