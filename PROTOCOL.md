# tmux-agent-state protocol

A tiny contract so CLI agents (pi / claude code / codex / qoder / …) running inside tmux
panes can report **"am I waiting for the user or not"** to an external
visualiser/monitor, without the visualiser having to guess from screen content.

## Goal

Two states only:

| state    | meaning                                              |
| -------- | --------------------------------------------------- |
| `waiting`| the pane is blocked waiting for user input         |
| `busy`   | something is happening (model call, tool, command)  |

(`dead` is detected by the reader via `pane_dead`; adapters do not emit it.)

An adapter writes its state; the reader trusts it while the adapter's
process is alive, and reports `stale` explicitly once the process is gone.
Explicit is better than implicit: no screen-scraping, and liveness is a
fact (the pane foreground command), not a guess.

## Transport

A **tmux pane-scoped user option** named `@agent-state`.

tmux sets the env var `$TMUX_PANE` (e.g. `%287`) for processes running in a
pane. Detached/shared servers cannot use their inherited value as the client's
identity: Codex's shared daemon uses the launcher's explicit session→pane/socket
binding instead (see Per-tool adapters).

Write (adapter, from inside the pane):

```sh
tmux set-option -p -t "$TMUX_PANE" @agent-state '<json>'
```

Clear on shutdown:

```sh
tmux set-option -u -p -t "$TMUX_PANE" @agent-state
```

Read (visualiser) — folded into the existing `list-panes` call, no extra
polling:

```sh
tmux list-panes -a -F '#{pane_id}|#{pane_dead}|#{pane_current_command}|#{@agent-state}'
# %287|0|pi|{"tool":"pi","state":"waiting","ts":1718...}
# %447|0|zsh|        <- empty when no adapter / cleared
```

Why this channel: pane-scoped (one value per pane, isolated), lives in the tmux
server the reader already talks to, zero extra file/socket/IPC, and survives
adapter crashes as a stale value the reader can detect.

## Payload

A single-line JSON string (no tabs, no newlines) stored as the option value:

```jsonc
{
  "tool": "pi",            // required: "pi" | "claude" | "codex" | <short id>
  "state": "waiting",      // required: "waiting" | "busy"
  "ts": 1718000000.5,      // required: epoch seconds of THIS write (float ok; display only, never liveness)
  "since": 1718000000.0,   // optional: epoch seconds when current state began
  "detail": "done"       // optional: short human hint, e.g. "working" | "done" | "ready"
}
```

- `state` is the only thing the reader strictly needs.
- `tool` lets the reader label the pane without walking the process tree.
- `ts` must be written on every write, but is **informational only**
  (last-write time, for display such as "last updated X min ago") — readers
  MUST NOT use it for liveness. Liveness is decided by process presence, not
  by ts: adapters do not heartbeat (see Writer rules), so a long-idle agent
  would otherwise be misreported stale.
- `detail` is mostly a **display hint** (`ready` / `working` / `done`);
  readers MUST NOT use it to decide whether a pane needs attention — except
  `detail=asking`, which is reliable: it is written only while the agent is
  genuinely blocked on the user — by the blocking tool itself (e.g. pi's
  `question` extension) or by the agent's own "a blocking UI prompt is open"
  event (pi's `ui_prompt_start`/`ui_prompt_end`, claude's `Notification` with a
  needs-input type). Writers that do not actually block must never emit
  `asking`.
- `detail=bg` means the agent is idle for user input but reports background
  tasks still running (pi's `bg-tasks` extension publishes the count
  in-process). Readers may render it as a distinct display state (`bg`),
  but like `done` it is **not** an attention state.
- `detail=truncated` / `detail=error` mean the turn ended **without
  finishing**: `truncated` is the model stopping at its output limit (pi's
  `stopReason: "length"`, which pi's own UI shows as "Response was truncated
  before completion."), `error` is a failed run. Both are written with
  `state=waiting` — the agent really is idle and waiting for you — but they are
  **not** `done`: readers SHOULD surface them as a distinct non-success display
  state so an unfinished turn is visible without reading the transcript. A new
  turn (a fresh `busy` write) supersedes them, so they never linger past the
  next prompt. A user-cancelled turn (`stopReason: "aborted"`) is deliberate
  and reports plain `done`.

Reliability: `state` and `asking` are driven by deterministic facts only
(events + the blocking tool's own knowledge). Nothing is inferred from tool
names or screen content. `truncated`/`error` come from the agent's own
reported stop reason, not from inspecting the output text.

## Writer rules

1. **Write on state transitions only** (waiting→busy, busy→waiting). Do not
   write on every token / tool update — that would spam `tmux`.
2. **No heartbeat.** The reader determines liveness itself: while the agent
   process occupies the pane (foreground is not a shell), the last written
   state is trusted regardless of age — an idle agent waiting for input
   never goes stale. (Hook-based adapters have no way to run a periodic
   re-write anyway; requiring one would force a background process per
   agent.)
3. **Clear on shutdown** (`set-option -u -p`) so stale data does not linger
   after the agent exits and the shell returns.
4. Without a verified tmux target the adapter is a no-op. In-process adapters
   use `$TMUX_PANE`; shared-daemon hooks require an explicit session binding.
5. **Subagent events are not state.** Hook payloads carrying a subagent id
   (claude: `agent_id`) belong to a nested agent and must not overwrite the
   main pane's state (`--guard` in `agent-state.sh`). Do not subscribe to
   subagent lifecycle events (claude: `SubagentStop`) at all — a recap event
   after the main turn would otherwise revive an idle pane.

## Side channels (optional)

Writers that use `adapters/agent-state.sh` also produce, best effort:

- **wait-for channel**: every write/clear signals the per-pane tmux channel
  `agent-state-<pane_id>` and the global channel `agent-state`.
  `statusbar/scripts/wait.py <pane> STATE... [--timeout N]` blocks on the
  per-pane channel and re-classifies after each wake — the building block
  for scripts ("notify me when the agent asks") without any daemon. The
  global channel drives `examples/notify-on-input.sh` (desktop notification
  on needs-input); signals are edges but scans are levels, so consumers must
  treat wakes as hints and dedup on the payload `ts`.
- **transition log**: every write/clear appends one JSONL line
  (`{"ts","pane","tool","state","detail"}`, `state:"cleared"` on clear) to
  `$TMUX_AGENT_STATE_LOG` (default `${TMPDIR:-/tmp}/tmux-agent-state.log`,
  empty disables). `explain.py <pane> --history N` prints a pane's last N
  transitions from it.

## Reader rules (precedence)

For each pane, the reader decides the final state in this order:

1. `pane_dead == 1` → **dead** (always wins).
2. `@agent-state` present and `pane_current_command` is **not** a shell →
   use the adapter's `state` (and `tool`/`detail` for display). The process
   is alive, so the state is live even if written minutes ago.
3. `@agent-state` present but `pane_current_command` is a shell → **stale**
   (adapter process gone; reported as-is, no guessing).
4. no `@agent-state` and `pane_current_command` is a shell → **waiting**
   (tmux fact, exact).
5. otherwise → **untracked** (no adapter on this pane; reported honestly).

Liveness is a tmux fact (`pane_current_command` is the foreground process),
so a killed adapter shows `stale` immediately rather than after N missed
heartbeats. There is no heuristic fallback: panes without a live adapter
are `stale`/`untracked`, never inferred.

## Reference values

| constant                | default | meaning                          |
| ----------------------- | ------- | -------------------------------- |
| option name             | `@agent-state` | tmux pane user option     |
| pane id env (writer)    | `$TMUX_PANE` | tmux-provided, per-pane      |

(There is no heartbeat interval or staleness threshold: liveness is decided
by the pane foreground command, see Reader rules.)

## Last interaction I/O (`@agent-io`)

Optional second pane option carrying the **last** user input and assistant
output of the most recent turn, so a viewer can show just that instead of
the whole scrollback.

```sh
tmux set-option -p -t "$TMUX_PANE" @agent-io '<json>'
```

Payload (single-line JSON):

```jsonc
{ "input": "hi", "output": "OK", "ts": 1718... }
```

- written by the adapter at turn end (`agent_settled` / `Stop`), and refreshed
  with `output: ""` at the start of a new turn so the viewer can show
  "input submitted, output pending".
- `input` is the raw user text (pre skill/template expansion); `output` is the
  final assistant text (tool-call blocks excluded). Both are truncated
  (~500 / ~4000 chars by default).
- same liveness idea as `@agent-state`: the reader trusts it while the agent
  process occupies the pane (foreground is not a shell), else falls back to
  the raw captured terminal.
- only pi emits this so far (it has the `input` text + `message_end` content).
  claude/codex hooks can fill it from their session/transcript if desired.

## Per-tool adapters

| tool        | adapter form                         | events / hooks that map to states                         |
| ----------- | ------------------------------------ | --------------------------------------------------------- |
| **pi**      | TypeScript extension (this repo)     | `input`/`agent_start`→busy, `agent_settled`→waiting (`done` / `truncated` / `error` from the turn's stop reason), `ui_prompt_start`/`ui_prompt_end`→waiting/asking (pi ≥ 0.84.4), blocking tool→waiting/asking |
| **claude**  | `~/.claude/settings.json` hooks      | `UserPromptSubmit`/`PreToolUse`/`PostToolUse`/`PostToolUseFailure`/`ElicitationResult`→busy, `PermissionRequest`/`Elicitation`→waiting/asking, `Notification` (needs-input types only)→waiting/asking, `Stop`/`StopFailure`→waiting/done, `SessionStart`→ready, `SessionEnd`→clear |
| **codex**   | `codex-tmux` native JSON-RPC; hooks for local mode | native: turn start/active→busy, blocking requests/waiting flags→asking, completion/interruption→done, failed completion/system error→error; local hooks: prompt/tools→busy, permission→asking, Stop/Interrupt→done, SessionStart→ready, SessionEnd→clear |
| **kimi**    | `~/.kimi-code/config.toml` hooks     | `UserPromptSubmit`/`PreToolUse`/`PostToolUse`/`PostToolUseFailure`/`PermissionResult`→busy, `PermissionRequest`→waiting/asking, `Stop`/`StopFailure`/`Interrupt`→waiting/done, `SessionStart`→ready, `SessionEnd`→clear |
| **codebuddy** | `~/.codebuddy/settings.json` hooks | same event mapping as claude; needs `/hooks` review when CodeBuddy prompts for external changes |
| **qoder**   | `~/.qoder/settings.json` hooks     | same event mapping as claude |
| **qoder-cn** | `~/.qoder-cn/settings.json` hooks | same event mapping as claude |
| **antigravity** (`agy`) | `~/.gemini/config/hooks.json` hooks | `SessionStart`→waiting/ready, `PreInvocation`→busy/working, `Stop`→waiting (`done` / `error` / `truncated` / `bg` from `terminationReason`/`error`/`fullyIdle`; `continuationActive`→no write) |
| **opencode** | TS plugin (`~/.config/opencode/plugins/agent-state.ts`) | `chat.message`/`session.status:busy`→busy/working, `permission.asked`/`permission.updated`→waiting/asking, `permission.replied`→busy/working, `session.idle`/`session.status:idle`→waiting/done, `session.error`→waiting (`truncated` / `error` / `done`); child sessions (`parentID`) ignored |
| **zsh**     | none — `pane_current_command=zsh` ⇒ waiting (tmux fact, exact) | |

Notes on the hook adapters:

- **Codex shared-daemon targeting (v4).** `codex-tmux` transparently relays the
  TUI's local Unix WebSocket connection to the existing daemon. Only successful
  responses to this client's start/resume/fork requests bind thread IDs to the
  originating pane and tmux socket; broadcasts never establish ownership.
  Hooks route `session_id` using private `$CODEX_HOME/tmux-agent-state` files,
  checking launcher PID/start identity, pane existence and `@agent-codex-owner`.
  Thread switches invalidate old ownership; stale/ambiguous events are dropped,
  never guessed from the daemon's environment, cwd or terminal text. One thread
  has one current compatibility-hook owner (the most recent explicit attachment).
  **Native reporting is authoritative in shared mode:** `--remote` clients can
  disable per-session hooks despite enabled/trusted definitions. The relay
  instead consumes selected-thread `turn/started`, `turn/completed`,
  `thread/status/changed`, blocking approval/input/elicitation requests and their
  resolution. Failed completions report `error`; idle following failure preserves
  that detail. Nonblocking requests and unrelated thread events are ignored;
  repeated states are deduplicated. Non-daemon hooks prove their pane from real
  ancestry. The wire payload and reader rules are unchanged. See README.md.

- **Interrupt/StopFailure matter.** A turn that ends by interrupt (Esc) or by an
  API error does not always fire the agent's normal `Stop` event. codex does not
  fire `Stop` on interrupt at all, and claude fires `StopFailure` instead of
  `Stop` on API errors — without those events the pane would stay `busy` until
  something else happened. claude has no interrupt event, so an Esc'd claude
  turn stays busy until the next prompt; that is an upstream gap, not a bug here.
  codebuddy/qoder/qoder-cn likewise have no documented `Interrupt` hook;
  CodeBuddy explicitly documents that user interruption does not fire `Stop`.
- **CodeBuddy headless cleanup gap.** In a 2.184.0 `--print` / `-p` smoke test,
  CodeBuddy did not emit `SessionEnd`. The last state can therefore remain after
  a one-shot run; the reader correctly calls it `stale` once the shell returns.
- **Codex's local hooks have no failure events.** Its hook enum (checked against 0.160) has
  no `StopFailure`/`PostToolUseFailure`, and unknown events in hooks.json are
  silently ignored — the template deliberately doesn't subscribe them.
  `Stop` fires only on a normally completed turn and `Interrupt` only on Esc,
  so a codex turn that dies on an API error leaves the pane `busy` until the
  next prompt or `SessionEnd`. `PostToolUse` likewise fires only on
  successful tool calls. These gaps affect local hooks only; the shared-daemon
  native reporter handles failed `turn/completed` events explicitly.
- **codex `PermissionRequest` needs prompts enabled.** It fires only when
  codex actually asks for approval; with `approval_policy = "never"` nothing
  ever asks, so `waiting/asking` never appears.
- **claude `Notification` is filtered.** It carries many unrelated types
  (`auth_success`, `agent_completed`, `quota_*`, …), so the hook passes
  `--notify` and only the needs-input types (`permission_prompt`, `idle_prompt`,
  `agent_needs_input`, `elicitation_dialog`, `elicitation_url_dialog`,
  `worker_permission_prompt`) are reported. The same filter is used by
  codebuddy/qoder/qoder-cn. kimi's `Notification` is not subscribed at all: it
  only reports background-task status (`task.<status>`), which is not an
  attention state.
- **Subagent events are dropped** (`--guard`) for claude and the three
  Claude-compatible adapters, see Writer rule 5. opencode's plugin does the same
  by tracking `session.parentID`: a child session's prompts, status and errors
  never settle the main pane; only its permission prompt is reported (it blocks
  the user either way).
- **antigravity has no asking and no SessionEnd.** Its hook enum has
  `SessionStart`/`PreInvocation`/`PreToolUse`/`PostToolUse`/`PostInvocation`/
  `Stop` only — no permission event — so a pane parked on an approval prompt
  reads `busy`. There is no exit event either: quitting `agy` leaves the last
  state behind and the reader reports `stale` once the shell returns (same
  cleanup gap as CodeBuddy). The `Stop` payload provides the turn outcome
  (`terminationReason`, `error`, `fullyIdle`), so `truncated`/`error`/`bg` are
  deterministic facts, not guesses. Hooks run as a child of the `agy` process in
  the pane, so ancestry targeting works without a session binding.
- **opencode is TUI-only.** The plugin runs in the TUI worker process (a child
  of the pane's `opencode` process) and refuses to load for `run`, `serve`,
  `attach`, `debug`, …: a shared server cannot prove which pane a turn belongs
  to. opencode 1.19 emits `permission.asked` (the SDK still names it
  `permission.updated`); both are handled. Quitting the TUI kills the worker
  without running exit handlers, so the last state is left behind and reads as
  `stale` once the shell returns. `@agent-io` is not emitted.

All adapters write the **same** `@agent-state` payload, so the reader is
tool-agnostic: it just trusts the freshest writer on the pane.
