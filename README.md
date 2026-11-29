# tmux-agent-state

[![test](https://github.com/cyzlmh/tmux-agent-state/actions/workflows/test.yml/badge.svg)](https://github.com/cyzlmh/tmux-agent-state/actions/workflows/test.yml)

Let CLI agents running in tmux panes (pi / claude code / codex / kimi code /
codebuddy / qoder / qoder-cn / antigravity-cli (agy) / opencode) report whether
they are **waiting for user input** or **busy**, so an external visualiser /
monitor does not have to guess from screen content.

## Layout

```
tmux-agent-state/
  PROTOCOL.md          the shared @agent-state contract (read this first)
  tmux-agent-state.tmux  TPM entry point (delegates to statusbar/statusbar.tmux)
  tsconfig.json        type-check setup for the adapters
  adapters/
    agent-state.sh     shared hook adapter: writes @agent-state from hook events
    claude-hooks.json  claude hook template (SessionStart/UserPromptSubmit/PreToolUse/PostToolUse/
                       PostToolUseFailure/PermissionRequest/Elicitation/ElicitationResult/
                       Notification/Stop/StopFailure/SessionEnd)
    codex-tmux        Codex TUI launcher: binds daemon thread IDs to the originating pane
    codex.py          Unix WebSocket relay + native state reporting + local hook resolver (stdlib)
    codex-hooks.json   codex hook template (SessionStart/UserPromptSubmit/PreToolUse/PostToolUse/
                       PermissionRequest/Stop/Interrupt/SessionEnd)
    kimi-hooks.toml    kimi hook template (SessionStart/UserPromptSubmit/PreToolUse/PostToolUse/
                       PostToolUseFailure/PermissionRequest/PermissionResult/Stop/StopFailure/
                       Interrupt/SessionEnd)
    codebuddy-hooks.json / qoder-hooks.json / qoder-cn-hooks.json
                       Claude-compatible JSON hook templates (SessionStart/UserPromptSubmit/
                       PreToolUse/PostToolUse/PostToolUseFailure/PermissionRequest/Elicitation/
                       ElicitationResult/Notification/Stop/StopFailure/SessionEnd)
    antigravity-hooks.json
                       antigravity-cli hook template (SessionStart/PreInvocation/Stop)
    install.sh         merges hooks into ~/.claude/settings.json, ~/.codex/hooks.json,
                       ~/.kimi-code/config.toml, ~/.codebuddy/settings.json,
                       ~/.qoder/settings.json, ~/.qoder-cn/settings.json and
                       ~/.gemini/config/hooks.json; links the opencode plugin
    pi/
      agent-state.ts   pi extension (implemented)
      question.ts      optional example: asking reporting for blocking tools
      README.md        how to load + test it
    opencode/
      agent-state.ts   opencode plugin (TUI events -> @agent-state)
  statusbar/
    statusbar.tmux        tmux bootstrap (interpolates #{agent_status} + window-status formats)
    scripts/agent_state.py  shared classifier: the PROTOCOL.md reader rules, one module
                            used by the segment, chips, explain, wait and tmux-viz
    scripts/indicator.py  status segment: session-level agent statistics (?/✓/!/▶)
    scripts/colorize.sh   window-label colour chips: one per agent pane, in layout order
    scripts/explain.py    why does a pane show its state? (explain.py <pane_id> [--history N])
    scripts/wait.py       block until a pane reaches a state (wait.py %12 needs-input --timeout 60)
  examples/
    notify-on-input.sh  desktop notification when an agent pane starts waiting
                        for input (event-driven via the global wait-for channel)
  tmux-viz/
    tmux_viz.py           web visualiser: overview cards + per-window detail, same
                          reader rules as the status bar (python3 tmux-viz/tmux_viz.py)
  tests/               tmux-socket integration + unit tests (bash tests/run-all.sh)
```

Consumers: the status-bar segment in `statusbar/` (tmux-native, aligned with
[tmux-agent-indicator](https://github.com/accessd/tmux-agent-indicator)'s
model), and the web visualiser in `tmux-viz/` — both follow the PROTOCOL.md
reader rules (a live adapter's state is trusted regardless of age; liveness is
the pane foreground command, never `ts`) and report `stale` / `untracked`
explicitly for everything else (no heuristics).

## Install

Requirements: tmux ≥ 3.0, python3 (status segment + chips), and any supported
agent CLI you want to track. [pi](https://www.npmjs.com/package/@earendil-works/pi-coding-agent)
is needed only for the pi extension; the hook-based adapters do not depend on it.

```sh
git clone https://github.com/cyzlmh/tmux-agent-state.git ~/tmux-agent-state

# 1. status bar: add the placeholder, then load the bootstrap once per server
tmux set -g status-right '#{agent_status}'
tmux run-shell ~/tmux-agent-state/statusbar/statusbar.tmux

# 2. pi adapter: symlink the extension, then /reload inside pi
ln -s ~/tmux-agent-state/adapters/pi/agent-state.ts ~/.pi/agent/extensions/agent-state.ts
# optional: also symlink question.ts for asking reporting (see adapters/pi/README.md)

# 3. hook/plugin adapters (optional): merge hooks, link the opencode plugin
~/tmux-agent-state/adapters/install.sh          # all, or one of:
# install.sh claude | codex | kimi | codebuddy | qoder | qoder-cn | antigravity | opencode
# antigravity: hooks are global (~/.gemini/config/hooks.json); restart agy, check /hooks.
# opencode: links ~/.config/opencode/plugins/agent-state.ts; restart the TUI.
# CodeBuddy: review the externally added hooks in /hooks if prompted.
# Codex shared daemon (0.161+): launch through codex-tmux (native events, no hook trust needed)
~/tmux-agent-state/adapters/codex-tmux
# optional shell alias (put in ~/.zshrc or ~/.bashrc):
# alias codex="$HOME/tmux-agent-state/adapters/codex-tmux"
# later, after git pull: install.sh --check reports wiring drift and adapter
# versions (installed vX -> template vY), no writes
```

The `tmux set -g` commands above only apply to the running server; to keep
the status bar across restarts, put both lines in `~/.tmux.conf` and reload
with `tmux source-file ~/.tmux.conf`. The placeholder is plain text — append
your own segments after it if you want them (e.g. `'#{agent_status} | %H:%M'`
for a clock); the bootstrap interpolates in place and leaves the rest of the
value untouched.

### With TPM (optional)

With [TPM](https://github.com/tmux-plugins/tpm), the clone and the
status-bar bootstrap collapse into one plugin line in `~/.tmux.conf`:

```tmux
set -g @plugin 'cyzlmh/tmux-agent-state'
set -g status-right '#{agent_status}'   # the placeholder contract is unchanged
```

`prefix + I` clones the repo and runs the top-level `tmux-agent-state.tmux`,
which delegates to the same bootstrap. TPM tracks the default branch and
re-runs the entry on every `tmux source-file ~/.tmux.conf` — the bootstrap
is idempotent, so reloads are safe. Agent-side wiring (steps 2-3 above) is
deliberately not part of plugin load: run `adapters/install.sh` from
`~/.tmux/plugins/tmux-agent-state` yourself.

## Status bar

The tmux-native consumer, two complementary surfaces driven by the same
`@agent-state` pane option (no env-var state; staleness detection kept —
agent crashes surface as `stale` instead of a fake state that lingers):

```tmux
set -g status-right '#{agent_status}'
tmux run-shell ~/tmux-agent-state/statusbar/statusbar.tmux   # once per server
```

Want a clock or other segments? Append them after the placeholder — the
bootstrap only replaces `#{agent_status}` and leaves the rest of the value
untouched.

The bootstrap also owns the bar's look: if `status-style` is still tmux's
factory default (`bg=green,fg=black` — which makes green/blue states
unreadable), it is set to `bg=colour234,fg=colour250`, the dark background
the state colours are designed for. A customised `status-style` is left
untouched. The factory `window-status-separator` (a single space) becomes a
visible `|` so one window's chips don't blur into the next window's label;
a customised separator is left untouched. `set -g
@agent-status-theme off` opts out entirely.

**1. Statistics segment (status-right)** — the status bar shows the same
content in every window (it is scoped to the session), so it reports
aggregate counts instead of per-pane detail:

```
?3 ✓2 !1 ▶1     3 asking (waiting for your input) / 2 done / 1 stale / 1 running
```

Zero counts are omitted; an empty session shows nothing. Config:
`@agent-status-scope` (session|window), `@agent-status-color-*` (defaults:
needs-input colour180, done colour108, stale colour167, running colour68,
bg colour172),
`@agent-status-theme` (on|off).

**2. Window-label colour chips** — each window's label in the window list
shows one colour chip per agent pane, in pane layout order, so a glance at
the labels tells you how many agents each window holds and what state each
is in:

```
0:train▮▮▮|   3 agent panes: done / asking / done
1:tmux▮|       1 agent: asking
```

The chips are glued to the window name (no gap to mistake for a window
boundary) and the `|` marks the boundary to the next window — no extra
width is added to the labels.

Chips are pure information (no border/title styling, nothing to reset on
focus). The window-status formats are extended once by the bootstrap
(idempotent append — your own format customisation is preserved). The pi
extension spawns `colorize.sh` after state transitions — and the blocking
tools that write state themselves (e.g. `question.ts`) do too — to refresh
chips (`TMUX_STATUS_COLORIZE` overrides the path; empty string disables), and the
status segment re-runs it on status-bar redraws (throttled to 15s) — that
covers staleness and adapter shutdown, which are not transitions and would
otherwise leave a dead agent's chip stuck at its last colour.

Wire state -> display mapping (deterministic facts only):

| @agent-state            | display            |
| ----------------------- | ------------------ |
| `busy`                  | running (blue)     |
| `waiting` + asking      | needs-input (sand, bold)
| `waiting` + bg          | bg (orange) — idle, background tasks still running
| `waiting` + done        | done (sage)       |
| `waiting` + ready       | (not counted)      |
| adapter present, pane foreground is a shell | stale (soft red) |

`state` comes from adapter events only (input/agent_start -> busy,
agent_settled -> waiting); `detail=asking` is reliable too — the pi
`question` tool (optional example, `adapters/pi/question.ts`) writes
waiting/asking while it blocks on the user (see
`adapters/pi/README.md`). Other `detail` values are display hints only.

## Design language

One palette, shared by every consumer: the status bar uses tmux 256-colour
values, the web visualiser (`tmux-viz/`) uses their hex equivalents, so a
state is the same colour in both. Chrome is monochrome — state colours are
the only colours.

| display state | meaning                       | tmux      | hex       | symbol   |
| ------------- | ----------------------------- | --------- | --------- | -------- |
| needs-input   | agent is asking for input     | colour180 | `#d7af87` | `?` bold |
| truncated     | turn hit the output limit, unfinished | colour167 | `#d75f5f` | `…` |
| error         | turn failed, unfinished       | colour167 | `#d75f5f` | `✗`      |
| done          | agent finished a turn         | colour108 | `#87af87` | `✓`      |
| running       | agent is busy                 | colour68  | `#5f87d7` | `▶`      |
| bg            | idle, background tasks running | colour172 | `#d78700` | `◐`      |
| stale         | adapter gone, state lingering | colour167 | `#d75f5f` | `!`      |
| ready / shell / untracked / dead | informational only | — | muted grey | `·` / `✕` |

Chrome: background `#1c1c1c` (colour234), panel `#262626`, lines `#3a3a3a`,
text `#bcbcbc` (colour250), muted `#808080`.

Principles:

- **needs-input is the only attention colour** — the only bold/accented
  element anywhere. done/running are information, stale is an anomaly,
  everything else stays muted.
- **an unfinished turn is not a success** — `truncated`/`error` reuse stale's
  red rather than done's green, so a turn that hit the output limit or failed
  is visible at a glance (matching pi's own in-transcript warning) instead of
  looking like a clean finish.
- **explicit over implicit** — stale/untracked are shown as-is, never
  papered over with a friendlier colour.
- **minimal chrome** — no glow, no tinted borders, no badge pills; a 1px
  neutral border plus a coloured symbol carries the state.

## Status

| adapter | form | status |
| ------- | ---- | ------ |
| pi      | TS extension (`adapters/pi/agent-state.ts`) | done, e2e verified |
| claude  | hooks (`adapters/claude-hooks.json`) | done — `adapters/install.sh claude` |
| codex   | native JSON-RPC launcher + local hooks | shared daemon: launch via `codex-tmux`; local mode: install hooks and trust in `/hooks` |
| kimi    | hooks (`adapters/kimi-hooks.toml`) | done — `adapters/install.sh kimi` |
| codebuddy | hooks (`adapters/codebuddy-hooks.json`) | done — `adapters/install.sh codebuddy`; review in `/hooks` if prompted |
| qoder   | hooks (`adapters/qoder-hooks.json`) | done — `adapters/install.sh qoder` |
| qoder-cn | hooks (`adapters/qoder-cn-hooks.json`) | done — `adapters/install.sh qoder-cn` |
| antigravity (agy) | hooks (`adapters/antigravity-hooks.json`) | done (TUI) — `adapters/install.sh antigravity`; no asking/SessionEnd upstream |
| opencode | plugin (`adapters/opencode/agent-state.ts`) | done (TUI) — `adapters/install.sh opencode`; headless/shared-server modes intentionally untracked |
| zsh     | none (`pane_current_command` ⇒ waiting, exact) | n/a |

Adapter templates carry a version marker (`--adapter-version N`). It is ignored
at runtime; `install.sh --check` uses it to tell you that a config written by an
older template needs re-installing. Re-running `install.sh` rewrites the hooks
in place (idempotent) — for codex, run `/hooks` afterwards to trust the new
definitions, since codex pins a hash per hook.

### CodeBuddy / Qoder / Qoder CN

These three CLIs expose Claude-compatible JSON hooks and use the same event
mapping as the Claude adapter. The installer writes user-level hooks to
`~/.codebuddy/settings.json`, `~/.qoder/settings.json` and
`~/.qoder-cn/settings.json` respectively, preserving unrelated settings and
hooks. Qoder applies config edits immediately; CodeBuddy may ask you to review
external hook changes in its `/hooks` panel.

Subagent payloads (`agent_id`) are ignored and notifications are restricted to
needs-input types, just like Claude. None of these CLIs documents an `Interrupt`
hook, so the templates do not subscribe to one. CodeBuddy explicitly documents
that `Stop` does not fire after a user interruption; in that case its pane stays
`busy` until the next lifecycle event. Qoder versions with the same upstream
gap have the same limitation.

Lifecycle hooks were smoke-tested with CodeBuddy 2.184.0, Qoder 1.1.89 and
Qoder CN 1.1.81. CodeBuddy 2.184.0 did not emit `SessionEnd` after a
`--print` / `-p` run, so a one-shot headless invocation can leave its last
state behind; once its process exits and the shell returns, the reader reports
that residue as `stale` rather than a live state.

### antigravity-cli (`agy`)

agy ships a native `hooks.json` lifecycle hook system. The template registers
one named hook (`tmux-agent-state`) with three events: one `PreInvocation` per
model call and one `Stop` at the end of the turn, a few milliseconds each
(hooks run synchronously and block the agent loop):

| hook | state |
| --- | --- |
| `SessionStart` | `waiting/ready` |
| `PreInvocation` | `busy/working` |
| `Stop` | `waiting/done`, `waiting/error`, `waiting/truncated` or `waiting/bg` from the payload |

`Stop` carries the turn's outcome, so the detail is a fact, not a guess:
`error` on `ERROR`/non-empty `error`, `truncated` on `MAX_*` (stopped before
finishing), `bg` while `fullyIdle` is false (background tasks still running),
and `done` for a normal completion or a deliberate `USER_CANCELED`. A stop with
`continuationActive` means another Stop hook kept the loop alive; the adapter
writes nothing so the pane stays `busy`.

hooks.json is installed globally (`~/.gemini/config/hooks.json`, agy's
documented global customization root); the installer replaces only its own
named hook and preserves everything else. Hooks run as a child of the `agy`
process in the pane, so pane targeting uses real ancestry (no daemon binding).

Known upstream gaps: agy exposes no permission/`asking` hook, so the pane shows
`busy` while an approval prompt is open; and there is no `SessionEnd` event, so
quitting agy leaves the last state behind until the shell returns (`stale`).
Verified against agy 1.5.20.

### opencode

opencode is plugin-based: `adapters/opencode/agent-state.ts` subscribes to the
TUI's event bus. The installer links it into
`~/.config/opencode/plugins/agent-state.ts` (auto-discovered; nothing is
written to `opencode.json`). TUI only — the plugin refuses to run for
`run` / `serve` / `attach` / `debug` and friends, because a shared server
cannot prove which pane a turn belongs to.

| event | state |
| --- | --- |
| `chat.message`, `session.status: busy` | `busy/working` |
| `permission.asked` (1.19) / `permission.updated` (older) | `waiting/asking` |
| `permission.replied` | `busy/working` (allow and reject both resume the tool loop) |
| `session.idle`, `session.status: idle` | `waiting/done` |
| `session.error` | `waiting/truncated` (`MessageOutputLengthError`), `waiting/done` (`MessageAbortedError`) or `waiting/error` |

Failures are kept across the idle that follows them (an errored turn must not
read as success), a retry clears them, and a new prompt clears them. Child
sessions (`session.parentID`, e.g. task subagents) never settle the main pane;
permission prompts are still reported for them because they block the user.
Repeated `session.status: busy` events are deduped, so only transitions write.

Known gaps: quitting the TUI kills its worker without running exit handlers, so
the last state is left behind and the reader reports `stale` once the shell
returns. `@agent-io` is not emitted (the viewer falls back to the scrollback).
Verified against opencode 1.19.6.

### Codex shared daemon (0.161+)

The shared app-server runs hooks outside the TUI's process tree and inherits
`TMUX_PANE` from the daemon's original launch, not the current client. That
pane can be dead **or still belong to another agent**. Reinstalling/trusting
hooks alone cannot fix this.

Launch interactive sessions with `adapters/codex-tmux` (or the shell alias
above). It connects the TUI to the existing daemon through a private Unix
WebSocket relay. Successful replies to **this client's** `thread/start`,
`thread/resume` and `thread/fork` requests establish the thread→pane binding;
broadcast events never bind a pane. The relay forwards the original bytes
unchanged, including approval requests, and introduces no model requests,
terminal scraping, heartbeat or additional daemon. New sessions publish `ready`
from the explicit start result; resumed sessions use the reported thread status.
New sessions use the launcher's current working directory, not the daemon's.
Explicit `-C`/`--cd` paths are resolved on the client; `resume`/`fork` without
a directory override keep the session's recorded working directory.
Picker, preflight and TUI connections can overlap; each connection has its own
request tracking and thread binding, so picker traffic cannot change TUI state.

**Shared-daemon state comes from native JSON-RPC, not hooks.** Codex's
`--remote` TUI can disable `features.hooks` for its sessions even when `/hooks`
shows all definitions enabled and trusted. Therefore startup-only `ready` is
not sufficient verification. The relay reports the selected thread's:

| native event | state |
| --- | --- |
| `turn/started`, active thread without blocking flags | `busy/working` |
| blocking approval/input/elicitation request, active waiting flags | `waiting/asking` |
| request resolved (while the turn is active) | `busy/working` |
| `turn/completed`: completed/interrupted | `waiting/done` |
| `turn/completed`: failed / thread system error | `waiting/error` |

Only actual transitions write to tmux; token/tool output does not. Unrelated
thread/subagent events are ignored, and nonblocking input requests never cause
`asking`. An idle status after a failure does not turn `error` into success.
Thread switches invalidate old ownership. Each relay observes only its selected
thread, so broadcasts cannot steal another pane's identity.

V4 hooks remain available for local (`--no-daemon`) mode using verified process
ancestry. For hooks that do execute in a shared server, `session_id` can also use
the private binding, validated against socket, pane, launcher PID/start identity
and `@agent-codex-owner`. That compatibility hook route has one current owner per
thread (the most recent attachment); native reporting does not depend on it.

- **Existing TUIs:** reopen them using `codex-tmux` (e.g. `codex-tmux resume`);
  restarting the shared daemon is neither required nor recommended.
- **Local mode:** `codex --no-daemon` still works with v4 hooks via verified
  process ancestry, without the launcher. Plain shared-daemon `codex` does not
  register a binding and is intentionally untracked.
- **CLI utilities:** `codex-tmux exec`, `--help`, `--version`, `--no-daemon`, and
  invocations outside tmux pass through to the real Codex executable.
  `TMUX_AGENT_CODEX_BIN` overrides that executable. Remote servers (`--remote`)
  are not supported by the launcher; use Codex directly for those.
- **Files:** bindings live in `$CODEX_HOME/tmux-agent-state` (default
  `~/.codex/tmux-agent-state`), private to the user. Normal launcher exit removes
  its bindings and clears only its own Codex state; crashes may leave stale
  files/state, but stale bindings cannot target another pane. Relay sockets are
  private temporary directories under `/tmp`, removed on normal exit.
- **Upgrade:** reopen the TUI through `codex-tmux` to load updated relay code;
  shared-daemon native reporting requires no hook trust or daemon restart. For
  local mode, install/re-trust v4 hooks. The installer never grants hook trust
  or changes shell startup files.

### Codex local-hook caveats (not applicable to native reporting)

- **a failed turn stays `busy`.** codex fires `Stop` only when a turn
  completes normally and `Interrupt` only on Esc; its hook enum has no
  `StopFailure`/`PostToolUseFailure` (checked against 0.160 — unknown events
  in hooks.json are silently ignored, so the template doesn't subscribe
  them). A turn that dies on an API error leaves the pane `busy` until the
  next prompt or session end. `PostToolUse` likewise fires only on
  successful tool calls.
- **`asking` needs prompts enabled.** `PermissionRequest` fires only when
  codex actually asks for approval; with `approval_policy = "never"`
  nothing ever asks, so `waiting/asking` never appears.

## Verify

```sh
cd tmux-agent-state
# type-check (needs the pi package + @types/node resolvable; see adapters/pi/README.md)
bunx tsc -p tsconfig.json
# status segment + bootstrap on an isolated tmux socket
bash tests/run-all.sh
```

CI runs the same suite on macOS and Ubuntu for every push to main. TPM
tracks the default branch, so main is the release channel and must stay
green — `git config core.hooksPath .githooks` installs a pre-push hook that
gates pushes on the full suite.

## License

MIT — see [LICENSE](LICENSE).
