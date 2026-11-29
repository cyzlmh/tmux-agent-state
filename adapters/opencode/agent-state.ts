/**
 * opencode plugin: report agent state to tmux-agent-state.
 *
 * Writes the pane-scoped @agent-state option (see ../PROTOCOL.md) from
 * opencode's event bus. TUI only: the plugin runs in the TUI worker process
 * (a child of the `opencode` process that owns the pane), so $TMUX_PANE is the
 * pane the user is looking at. Headless/server modes (run / serve / attach /
 * debug …) are deliberately ignored: a shared server cannot prove which pane a
 * turn belongs to, and writing a guessed pane's state is worse than writing
 * none.
 *
 * Deterministic mapping (no screen content, no tool-name guessing):
 *   chat.message / session.status busy -> busy/working
 *   permission.asked | permission.updated -> waiting/asking
 *   permission.replied                -> busy/working (the tool runs next)
 *   session.idle / session.status idle -> waiting/done
 *   session.error                     -> waiting/truncated|error|done
 *   session.parentID                  -> child session: ignored (subagents)
 *
 * No heartbeat: readers decide liveness from the pane foreground command.
 * TUI quit kills the worker without running exit/signal handlers, so the last
 * state stays behind and readers report it as stale until the next adapter
 * writes or clears it (the same known gap as CodeBuddy's missing SessionEnd).
 *
 * Load (dev):   put this file in <project>/.opencode/plugins/ (or link it)
 * Load (install): symlink into ~/.config/opencode/plugins/ then restart the TUI
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const OPTION = "@agent-state";
const TOOL = "opencode";

// Where this plugin really lives. Installed as a symlink, __dirname/import.meta
// point at ~/.config/opencode/plugins/, so realpath is required for the
// repo-relative colorize.sh path (same trick as the pi extension).
const HERE: string = path.dirname(
  fs.realpathSync(
    typeof __filename !== "undefined"
      ? __filename
      : fileURLToPath(import.meta.url),
  ),
);

// Colorize the window-label chips on real transitions. TMUX_STATUS_COLORIZE
// overrides the path; an empty string disables it.
const COLORIZE = process.env.TMUX_STATUS_COLORIZE !== undefined
  ? process.env.TMUX_STATUS_COLORIZE
  : path.join(HERE, "..", "..", "statusbar", "scripts", "colorize.sh");

// opencode CLI subcommands that never run the interactive TUI. `opencode run`
// also reports state, but a one-shot run is not a pane the user sits in; the
// TUI worker is the only process we report from.
const NON_TUI = new Set([
  "run", "serve", "web", "acp", "debug", "models", "export", "import",
  "stats", "session", "plugin", "agent", "mcp", "auth", "providers",
  "github", "pr", "upgrade", "uninstall", "completion", "db",
]);

type State = "waiting" | "busy";

type EventEnvelope = {
  type?: string;
  properties?: Record<string, unknown>;
};

type Hooks = {
  event?: (input: { event: EventEnvelope }) => Promise<void>;
  "chat.message"?: (
    input: { sessionID?: string; agent?: string },
    output: { message?: unknown; parts?: Array<{ type?: string; text?: string }> },
  ) => Promise<void>;
};

/** The TUI worker is spawned with no subcommand; the CLI's first positional
 *  argument is a subcommand or (for the TUI) a project path. */
function isTuiInvocation(): boolean {
  for (const arg of process.argv.slice(2)) {
    if (arg.startsWith("-")) continue;
    return !NON_TUI.has(arg);
  }
  return true;
}

/** Async spawn so PATH changes in tests (and a non-blocking init) work. */
function run(
  command: string,
  args: string[],
): Promise<{ status: number; stdout: string }> {
  return new Promise((resolve) => {
    const p = spawn(command, args, { stdio: ["ignore", "pipe", "ignore"] });
    let out = "";
    p.stdout?.on("data", (d) => (out += String(d)));
    p.on("error", () => resolve({ status: -1, stdout: "" }));
    p.on("close", (code) => resolve({ status: code ?? -1, stdout: out }));
  });
}

/**
 * The plugin must run inside the pane it reports on. A dead/absent pane is a
 * no-op, and so is a shared server that inherited TMUX_PANE from an unrelated
 * launch: walking our ancestry against the pane's process proves the pane is
 * ours (the TUI worker's parent is the TUI, which owns the pane).
 */
async function inPane(pane: string): Promise<boolean> {
  const r = await run("tmux", [
    "list-panes",
    "-a",
    "-F",
    "#{pane_id}\t#{pane_pid}",
  ]);
  if (r.status !== 0) return false;
  let panePid = "";
  for (const line of r.stdout.split("\n")) {
    const [id, pid] = line.split("\t");
    if (id === pane) {
      panePid = pid ?? "";
      break;
    }
  }
  if (!panePid) return false;
  let pid = String(process.ppid);
  for (let i = 0; i < 16 && pid && pid !== "0" && pid !== "1"; i++) {
    if (pid === panePid) return true;
    const p = await run("ps", ["-o", "ppid=", "-p", pid]);
    if (p.status !== 0) return false;
    pid = p.stdout.trim();
  }
  return false;
}

function errorDetail(error: { name?: string } | undefined): string {
  switch (error?.name) {
    case "MessageOutputLengthError":
      return "truncated";
    // The user cancelled on purpose; that is not a fault to flag.
    case "MessageAbortedError":
      return "done";
    default:
      return "error";
  }
}

export const AgentState = async (): Promise<Hooks> => {
  const pane = process.env.TMUX_PANE;
  if (!pane || !process.env.TMUX) return {}; // not inside tmux -> no-op
  if (!isTuiInvocation()) return {}; // run/serve/... -> no pane identity
  if (!(await inPane(pane))) return {}; // not the pane's process -> never guess

  let state: State | null = null;
  let detail = "";
  let since = Date.now();

  // The root session the pane is showing. Child sessions (task subagents) are
  // tracked so their idle/error events can never settle the main pane.
  let active: string | null = null;
  const children = new Set<string>();
  // The detail a failed turn must keep when idle arrives: error/truncated are
  // facts about the turn that just ended, not momentary events. Cleared when a
  // new turn starts or a retry supersedes the failure.
  const pendingDetail = new Map<string, string>();

  function tmux(args: string[]): void {
    const p = spawn("tmux", args, { stdio: "ignore" });
    p.unref();
    p.on("error", () => {});
  }

  function colorize(): void {
    if (!COLORIZE) return;
    const p = spawn("bash", [COLORIZE, pane], { stdio: "ignore" });
    p.unref();
    p.on("error", () => {});
  }

  function write(): void {
    if (!state) return;
    const payload = JSON.stringify({
      tool: TOOL,
      state,
      ts: Date.now() / 1000,
      since: since / 1000,
      detail,
    });
    tmux(["set-option", "-p", "-t", pane, OPTION, payload]);
  }

  function set(next: State, nextDetail: string): void {
    if (state === next && detail === nextDetail) return;
    if (state !== next) {
      state = next;
      since = Date.now();
    }
    detail = nextDetail;
    write();
    colorize();
  }

  function clear(): void {
    state = null;
    detail = "";
    tmux(["set-option", "-u", "-p", "-t", pane, OPTION]);
  }

  function trackSession(info: unknown): void {
    if (!info || typeof info !== "object") return;
    const s = info as { id?: unknown; parentID?: unknown };
    if (typeof s.id !== "string") return;
    if (s.parentID) children.add(s.id);
    else children.delete(s.id);
  }

  /** Adopt a root session as the pane's session. Returns false for children. */
  function adopt(sessionID: string | undefined): boolean {
    if (!sessionID || children.has(sessionID)) return false;
    if (active !== sessionID) {
      active = sessionID;
      pendingDetail.delete(sessionID);
    }
    return true;
  }

  /** End of turn: idle/done, or the failure the turn ended with. */
  function settle(sessionID: string): void {
    set("waiting", pendingDetail.get(sessionID) ?? "done");
  }

  // Fresh TUI: nothing has run in this pane yet.
  set("waiting", "ready");

  return {
    event: async ({ event }) => {
      const p = (event?.properties ?? {}) as Record<string, any>;
      switch (event?.type) {
        case "session.created":
        case "session.updated":
          trackSession(p.info);
          return;

        case "session.status": {
          // Only the pane's own session drives its state.
          if (p.sessionID !== active) return;
          const status = p.status?.type;
          if (status === "idle") {
            settle(p.sessionID);
          } else if (status === "busy") {
            set("busy", "working");
          } else if (status === "retry") {
            // A retry supersedes the failure that triggered it.
            pendingDetail.delete(p.sessionID);
            set("busy", "working");
          }
          return;
        }

        case "session.idle": {
          if (p.sessionID === active) settle(p.sessionID);
          return;
        }

        case "session.error": {
          const sid: string | undefined = p.sessionID;
          if (sid && sid !== active) {
            // Errors from other/child sessions are not this pane's turn. The
            // one exception is a session that predates the plugin (TUI already
            // running): adopt it only when we have no session at all.
            if (active !== null || children.has(sid)) return;
            active = sid;
          }
          if (!active) return;
          const d = errorDetail(p.error);
          pendingDetail.set(active, d);
          set("waiting", d);
          return;
        }

        // opencode 1.19 emits permission.asked; the SDK still names the event
        // permission.updated. Both mean the user is blocked on a prompt now.
        case "permission.asked":
        case "permission.updated":
          set("waiting", "asking");
          return;

        case "permission.replied":
          // allow and reject both lead straight back into the tool loop
          set("busy", "working");
          return;

        case "server.instance.disposed":
          clear();
          return;
      }
    },

    "chat.message": async (input) => {
      // A new user turn (or a child agent's prompt). Only root sessions may
      // claim the pane; a child's prompt must not reset the main state.
      const sid = input?.sessionID;
      if (!sid || !adopt(sid)) return;
      pendingDetail.delete(sid);
      set("busy", "working");
    },
  };
};
