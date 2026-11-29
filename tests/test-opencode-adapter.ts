/**
 * Tests for adapters/opencode/agent-state.ts — the opencode plugin's state
 * machine.
 *
 * The plugin only touches the outside world through `tmux` (set-option /
 * list-panes), so it runs under plain bun with a stub `tmux` on PATH and fake
 * bus events. Assertions read the last @agent-state write, which is exactly
 * what a reader would see.
 *
 *   bun tests/test-opencode-adapter.ts
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// --- harness -----------------------------------------------------------------

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "tas-opencode-"));
const STUB = path.join(TMP, "bin");
const CALLS = path.join(TMP, "calls.log");
fs.mkdirSync(STUB, { recursive: true });
fs.writeFileSync(
  path.join(STUB, "tmux"),
  `#!/usr/bin/env bash
printf '%s\\n' "$*" >> "$TAS_CALLS"
case "$1" in
  list-panes) printf '%%1\\t%s\\n' "$TAS_PANE_PID" ;;
  set-option) exit 0 ;;
esac
exit 0
`,
  { mode: 0o755 },
);
fs.writeFileSync(CALLS, "");

process.env.PATH = `${STUB}:${process.env.PATH}`;
process.env.TAS_CALLS = CALLS;
process.env.TMUX = `/tmp/tas-test-socket,1,0`;
process.env.TMUX_PANE = "%1";
process.env.TMUX_STATUS_COLORIZE = ""; // colorize.sh off: it needs a real tmux
process.env.TMUX_AGENT_STATE_LOG = "";
// The pane is owned by this test's parent process, so the plugin's ancestry
// check (process.ppid == pane_pid) passes exactly like it does in a TUI.
process.env.TAS_PANE_PID = String(process.ppid);

const PANE = "%1";

let failures = 0;
function check(ok: boolean, what: string): void {
  if (ok) {
    console.log(`  ok   ${what}`);
  } else {
    console.log(`  FAIL ${what}`);
    failures++;
  }
}

/** Last payload written to @agent-state, or null when the option was cleared. */
function lastState(): Record<string, unknown> | null {
  const lines = fs.readFileSync(CALLS, "utf8").split("\n").filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i];
    if (!line.includes("@agent-state")) continue;
    if (line.includes("-u")) return null; // cleared
    const m = line.match(/\{.*\}$/);
    if (!m) continue;
    return JSON.parse(m[0]) as Record<string, unknown>;
  }
  return null;
}

function calls(): string {
  return fs.readFileSync(CALLS, "utf8");
}

function resetCalls(): void {
  fs.writeFileSync(CALLS, "");
}

/** tmux is spawned detached; give it a moment to land in the log. */
async function settle(): Promise<void> {
  for (let i = 0; i < 50; i++) {
    await new Promise((r) => setTimeout(r, 10));
    if (fs.readFileSync(CALLS, "utf8").length > 0) {
      await new Promise((r) => setTimeout(r, 20));
      return;
    }
  }
}

async function pause(ms = 120): Promise<void> {
  await new Promise((r) => setTimeout(r, ms));
}

// --- plugin under test -------------------------------------------------------

const mod = await import("../adapters/opencode/agent-state.ts");
const hooks = await mod.AgentState();
await settle();

async function ev(type: string, properties: any = {}): Promise<void> {
  if (!hooks.event) throw new Error("plugin registered no event hook");
  await hooks.event({ event: { type, properties } });
  await settle();
}

async function chat(sessionID: string): Promise<void> {
  const h = hooks["chat.message"];
  if (!h) throw new Error("plugin registered no chat.message hook");
  await h({ sessionID }, { parts: [] });
  await settle();
}

// --- checks ------------------------------------------------------------------

console.log("opencode plugin state machine");

// 1. a fresh TUI reports ready; nothing else is inferred
let s = lastState();
check(s?.tool === "opencode" && s?.state === "waiting" && s?.detail === "ready",
  "plugin start writes waiting/ready");

// 2. the first user prompt is busy; a second identical status is deduped
resetCalls();
await ev("session.created", { info: { id: "ses_main" } });
await chat("ses_main");
s = lastState();
check(s?.state === "busy" && s?.detail === "working", "chat.message -> busy/working");

resetCalls();
await ev("session.status", { sessionID: "ses_main", status: { type: "busy" } });
await pause();
check(calls() === "", "repeated session.status busy is not rewritten (transitions only)");

// 3. permission request -> asking; reply -> back to working
resetCalls();
await ev("permission.asked", { sessionID: "ses_main", id: "per_1" });
s = lastState();
check(s?.state === "waiting" && s?.detail === "asking",
  "permission.asked -> waiting/asking");

resetCalls();
await ev("permission.updated", { sessionID: "ses_main", id: "per_2" });
await pause();
check(calls() === "", "legacy permission.updated is deduped while already asking");

resetCalls();
await ev("permission.replied", { sessionID: "ses_main", permissionID: "per_2", response: "once" });
s = lastState();
check(s?.state === "busy" && s?.detail === "working", "permission.replied -> busy/working");

// 4. failures are facts about the turn: idle must not turn them into done
resetCalls();
await ev("session.error", { sessionID: "ses_main", error: { name: "APIError" } });
s = lastState();
check(s?.state === "waiting" && s?.detail === "error", "session.error -> waiting/error");

resetCalls();
await ev("session.status", { sessionID: "ses_main", status: { type: "idle" } });
await ev("session.idle", { sessionID: "ses_main" });
await pause();
check(calls() === "", "idle after an error keeps detail=error (deduped, not done)");

// 5. a new prompt clears the failure marker; its idle is a clean done
resetCalls();
await chat("ses_main");
await ev("session.idle", { sessionID: "ses_main" });
s = lastState();
check(s?.state === "waiting" && s?.detail === "done", "new turn clears a previous error -> done");

// 6. output-limit and user-cancelled turns map to truncated / done
resetCalls();
await chat("ses_main");
await ev("session.error", { sessionID: "ses_main", error: { name: "MessageOutputLengthError" } });
s = lastState();
check(s?.detail === "truncated", "MessageOutputLengthError -> truncated");

resetCalls();
await chat("ses_main");
await ev("session.error", { sessionID: "ses_main", error: { name: "MessageAbortedError" } });
s = lastState();
check(s?.detail === "done", "MessageAbortedError -> done (deliberate cancel)");

// 7. a retry supersedes the failure, and the retried turn settles as done
resetCalls();
await chat("ses_main");
await ev("session.error", { sessionID: "ses_main", error: { name: "APIError" } });
await ev("session.status", { sessionID: "ses_main", status: { type: "retry" } });
await ev("session.status", { sessionID: "ses_main", status: { type: "idle" } });
s = lastState();
check(s?.detail === "done", "retry clears the failure marker for the retried turn");

// 8. child sessions (task subagents) never drive the pane
resetCalls();
await chat("ses_main");
resetCalls();
await ev("session.created", { info: { id: "ses_child", parentID: "ses_main" } });
await chat("ses_child");
await ev("session.status", { sessionID: "ses_child", status: { type: "busy" } });
await ev("session.error", { sessionID: "ses_child", error: { name: "APIError" } });
await ev("session.idle", { sessionID: "ses_child" });
await pause();
check(calls() === "", "child session prompts/status/errors/idle are ignored");

// 9. but a child's permission prompt still blocks the user -> asking
resetCalls();
await ev("permission.asked", { sessionID: "ses_child", id: "per_child" });
s = lastState();
check(s?.detail === "asking", "child permission prompt is still reported as asking");

// 10. shutdown clears the option
resetCalls();
await ev("server.instance.disposed");
check(lastState() === null, "server.instance.disposed clears @agent-state");

fs.rmSync(TMP, { recursive: true, force: true });

if (failures > 0) {
  console.log(`FAIL: ${failures} check(s)`);
  process.exit(1);
}
console.log("PASS: opencode plugin state machine");
