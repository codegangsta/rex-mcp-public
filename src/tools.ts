import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { errText } from "./rex/pool.js";
import type { RexService, ServerOverview } from "./rex/service.js";
import { preview } from "./rex/status.js";
import { DEFAULT_WAIT_STATES, WAIT_STATES, waitForAny, waitForStatus } from "./rex/wait.js";
import { DEFAULT_WAIT_MAX_SECONDS } from "./config.js";

export const SERVER_INFO = { name: "rex-mcp", version: "0.1.0" };

const INSTRUCTIONS = `This server gives status and control of Superlogical Rex terminal servers.
The hierarchy is server > session > tab > pane. Coding agents run in panes.
Start with get_overview: one line per tab with its state (working, done, blocked, error, idle), how long it has been in it, and for coding agents the final response, the question, or the current activity. Use activity_only=true to leave out idle tabs. Pass the cursor it returns as since on the next call to get only the tabs that changed.
Most check-ins need no pane reads. read_pane with response=true gives a pane's whole final response. Read the screen only when the overview does not say enough.
A pane in state "blocked" waits for input: ask says what it asks. Answer with send_input; read_pane shows the screen if the options are not listed.
"quiet" on a working pane means its last tool started that long ago: it may be stuck, such as on a hung test run.
"bg" lists background jobs, such as shells an agent left running. They do not change the state: a pane that is done with a shell still running shows done.
To wait for an agent, do not poll get_overview or read_pane. Call wait_for_status for one pane, or wait_for_any for every pane in a session or on a server. They return as soon as a pane reports done, blocked, or error, with its final response when there is one, else the last lines of its screen. A timeout returns normally with "still <state>": call again to keep waiting.
After send_input to a pane that is already done, call wait_for_status with require_change=true, so that the old "done" does not count.
A pane with attention "launch_ended" ran a command that create_session, create_tab, or create_pane started, and that command has ended. The agent may have failed to start: read the pane.
Address a session by its label or short id. Address a tab or a pane by its 1-based number, label, or short id.
If you omit the tab, the active tab is used. If you omit the pane, the focused pane is used.`;

const ref = {
  server: z.string().describe("The server name, as list_servers shows it."),
  session: z.string().describe("The session label or short id."),
};
const tab = z.union([z.string(), z.number().int()]).describe("The tab: a 1-based number, a label, or a short id. Omit it for the active tab.");
const pane = z.union([z.string(), z.number().int()]).describe("The pane: a 1-based number in the tab, a label, or a short id. Omit it for the focused pane.");
const startOpts = {
  label: z.string().max(128).optional().describe("A label for the new item. Use the project name."),
  cwd: z.string().optional().describe("The working directory on the server's machine. The default is the home directory."),
  command: z.string().optional().describe("A command to type into the new shell, such as \"claude\". The shell stays open after the command ends."),
};

function okText(text: string): CallToolResult {
  return { content: [{ type: "text", text }] };
}

/** The tree that get_overview gave before the compact form, with each response cut to a preview. */
function verboseTree(ovs: ServerOverview[]): ServerOverview[] {
  for (const ov of ovs) {
    for (const s of ov.sessions ?? []) {
      for (const t of s.tabs) {
        for (const p of t.panes) {
          delete p.pending;
          if (p.response !== undefined) {
            (p as { response_bytes?: number }).response_bytes = Buffer.byteLength(p.response);
            p.response = preview(p.response, 200);
          }
        }
      }
    }
  }
  return ovs;
}

function ok(value: unknown): CallToolResult {
  return { content: [{ type: "text", text: JSON.stringify(value, null, 1) }] };
}

function wrap<A>(fn: (args: A, extra: { signal?: AbortSignal }) => Promise<unknown>) {
  return async (args: A, extra?: { signal?: AbortSignal }): Promise<CallToolResult> => {
    try {
      return ok(await fn(args, extra ?? {}));
    } catch (e) {
      return { isError: true, content: [{ type: "text", text: errText(e) }] };
    }
  };
}

export interface ToolOptions {
  /** The longest a wait may block, in seconds. */
  waitMaxSeconds?: number;
}

export function createMcpServer(rex: RexService, opts: ToolOptions = {}): McpServer {
  const server = new McpServer(SERVER_INFO, { instructions: INSTRUCTIONS });
  const waitMax = opts.waitMaxSeconds ?? DEFAULT_WAIT_MAX_SECONDS;
  const waitStates = z
    .array(z.enum(WAIT_STATES))
    .min(1)
    .optional()
    .describe(`The states to wait for. The default is ${DEFAULT_WAIT_STATES.join(", ")}.`);
  const waitTimeout = z
    .number()
    .int()
    .min(1)
    .max(waitMax)
    .optional()
    .describe(`How long to wait, in seconds. The default and the maximum are ${waitMax}. On timeout the result says "still <state>"; it is not an error.`);
  const waitLines = z.number().int().min(0).max(500).optional().describe("How many of the pane's last lines to return with the result. The default is 20, or none when the pane reported its final response. Use 0 for none.");

  server.registerTool(
    "list_servers",
    {
      title: "List Rex servers",
      description: "List the Rex servers that this MCP server knows, with their online status, Rex version, and number of sessions.",
      inputSchema: {},
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    wrap(async () => {
      const servers = await rex.listServers();
      const err = rex.discoveryError;
      return err ? { servers, discovery_error: err } : { servers };
    }),
  );

  server.registerTool(
    "get_overview",
    {
      title: "Get the overview",
      description:
        'Get every tab on all servers, or on one, with one status each, in compact JSON: one line per tab. Each line has the tab number and short id (pass either as tab), its label, state (working, done, blocked, error, or idle), "for" (how long in that state), and when they apply: response (a preview of a coding agent\'s final response), ask (what a blocked pane asks: kind question or permission, text, options), doing (what a working pane does now), quiet (a working pane whose last tool started that long ago: it may be stuck), bg (background jobs with how long each has run; they never change the state), msg, attention, and proc (the process of a pane with no status). "pane" appears only in tabs with more than one pane. A pane where rex-mcp started a command that has ended, with the shell back at its prompt, has attention "launch_ended": the agent may have exited at a prompt, such as a folder trust question. Every call returns a cursor; pass it as since on the next call to list only the tabs whose state, response or question changed, plus the ones that are gone. verbose=true gives the full tree of sessions > tabs > panes with ids, cwd, titles, launch commands and status details, as before. To wait for a change, use wait_for_status or wait_for_any instead of calling this again.',
      inputSchema: {
        server: z.string().optional().describe("Only this server. Omit it for all servers."),
        session: z.string().optional().describe("Only this session (label or short id). Requires server."),
        activity_only: z.boolean().optional().describe("Leave out idle tabs that have no attention flag."),
        since: z.string().optional().describe("A cursor from an earlier get_overview call: list only the tabs that changed since then."),
        verbose: z.boolean().optional().describe("Return the full tree with every id, cwd, title, launch command and status field."),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async (a: { server?: string; session?: string; activity_only?: boolean; since?: string; verbose?: boolean }): Promise<CallToolResult> => {
      try {
        if (a.session && !a.server) throw new Error("session requires server");
        if (a.verbose) return ok(verboseTree(await rex.overview({ server: a.server, session: a.session, activityOnly: a.activity_only })));
        return okText(await rex.compactOverview({ server: a.server, session: a.session, activityOnly: a.activity_only, since: a.since }));
      } catch (e) {
        return { isError: true, content: [{ type: "text", text: errText(e) }] };
      }
    },
  );

  server.registerTool(
    "read_pane",
    {
      title: "Read a pane",
      description:
        "Get a pane's text. With response=true, the final response that its coding agent reported in its status (up to 2048 bytes, no screen read). By default, the last lines of its screen and scrollback. With all=true, the whole screen and scrollback from the oldest line, as `rex capture` prints it, in pages: a page holds whole lines up to max_bytes, and next_start_line, when present, is where the next page starts.",
      inputSchema: {
        ...ref,
        tab: tab.optional(),
        pane: pane.optional(),
        lines: z.number().int().min(1).max(5000).optional().describe("The number of last lines. The default is 80. Not used with all=true."),
        all: z.boolean().optional().describe("Read the whole scrollback, from the oldest line, in pages."),
        start_line: z.number().int().min(1).optional().describe("With all=true: the 1-based line to start the page at. The default is 1. Use next_start_line from the previous page."),
        max_bytes: z.number().int().min(1024).max(1_000_000).optional().describe("With all=true: the most bytes of text in the page. The default is 200000."),
        response: z.boolean().optional().describe("Return the agent's last final response from its status instead of the screen. cut_bytes says how much the status had to leave out."),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    wrap(async (a: { server: string; session: string; tab?: string | number; pane?: string | number; lines?: number; all?: boolean; start_line?: number; max_bytes?: number; response?: boolean }) => {
      if (a.response) return rex.lastResponse(a);
      if (a.all) return rex.readScrollback(a, { startLine: a.start_line, maxBytes: a.max_bytes });
      const r = await rex.readPane(a, a.lines ?? 80);
      return { target: r.target, lines: r.lines, total_lines: r.total_lines, text: r.text };
    }),
  );

  server.registerTool(
    "wait_for_status",
    {
      title: "Wait for a pane's status",
      description:
        'Block until one pane reports one of the states, then return its state, status message, and its final response when its agent reported one (else its last lines). Use it instead of polling get_overview or read_pane. It returns at once if the pane is already in one of the states, unless require_change=true. It also returns when the pane closes (outcome "closed") and when a command that rex-mcp launched in the pane ends (outcome "launch_ended"). On timeout it returns normally with outcome "timeout" and a summary such as "still working after 300 s": call it again to keep waiting.',
      inputSchema: {
        ...ref,
        tab: tab.optional(),
        pane: pane.optional(),
        states: waitStates,
        timeout_seconds: waitTimeout,
        require_change: z
          .boolean()
          .optional()
          .describe("Ignore the state the pane is in now, and wait for a new status report. Use it after send_input to a pane that is already done."),
        lines: waitLines,
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    wrap(
      async (
        a: { server: string; session: string; tab?: string | number; pane?: string | number; states?: (typeof WAIT_STATES)[number][]; timeout_seconds?: number; require_change?: boolean; lines?: number },
        extra,
      ) => waitForStatus(rex, a, { states: a.states, timeoutSeconds: a.timeout_seconds, maxSeconds: waitMax, requireChange: a.require_change, lines: a.lines, signal: extra.signal }),
    ),
  );

  server.registerTool(
    "wait_for_any",
    {
      title: "Wait for any pane",
      description:
        'Block until any pane in a session, or on the whole server, reports one of the states, then return which pane it is (in target), its state, status message, and its final response when there is one (else its last lines). When several panes change together, the top-level fields describe the first and panes lists every one. A background job that changes on a pane that was already done does not count. Only panes whose programs report a status, such as coding agents, can wake it. Only reports that arrive during the wait count, so a pane that sits at done does not end it at once; set include_current=true to also return the panes that are already in one of the states. On timeout it returns normally with outcome "timeout". To keep watching after it returns, handle the pane and call it again.',
      inputSchema: {
        server: ref.server,
        session: z.string().optional().describe("Only this session (label or short id). Omit it for every session on the server."),
        states: waitStates,
        timeout_seconds: waitTimeout,
        include_current: z.boolean().optional().describe("Return at once with every pane that is already in one of the states."),
        ignore_panes: z.array(z.string()).max(100).optional().describe("Panes to leave out, by short id or block id, such as your own pane."),
        lines: waitLines,
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    wrap(
      async (
        a: { server: string; session?: string; states?: (typeof WAIT_STATES)[number][]; timeout_seconds?: number; include_current?: boolean; ignore_panes?: string[]; lines?: number },
        extra,
      ) =>
        waitForAny(rex, a, {
          states: a.states,
          timeoutSeconds: a.timeout_seconds,
          maxSeconds: waitMax,
          includeCurrent: a.include_current,
          ignore: a.ignore_panes,
          lines: a.lines,
          signal: extra.signal,
        }),
    ),
  );

  server.registerTool(
    "send_input",
    {
      title: "Send input to a pane",
      description:
        'Send text and keys to a pane. The text goes first as a paste, then the keys in order. Key examples: "enter", "esc", "tab", "shift+tab", "up", "down", "ctrl+c", "ctrl+d", "y", "1", "f5". Set submit=true to press Enter after the text. To answer an agent prompt, send the text with submit=true.',
      inputSchema: {
        ...ref,
        tab: tab.optional(),
        pane: pane.optional(),
        text: z.string().max(100_000).optional().describe("The text to send."),
        keys: z.array(z.string()).max(100).optional().describe("Keys to press after the text, in order."),
        submit: z.boolean().optional().describe("Press Enter after the text and keys."),
        mode: z.enum(["paste", "type"]).optional().describe('"paste" (default) sends the text as one paste. "type" types it as raw terminal input, where "\\r" is Enter.'),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    },
    wrap(async (a: { server: string; session: string; tab?: string | number; pane?: string | number; text?: string; keys?: string[]; submit?: boolean; mode?: "paste" | "type" }) =>
      rex.sendInput(a, { text: a.text, keys: a.keys, submit: a.submit, mode: a.mode }),
    ),
  );

  server.registerTool(
    "create_session",
    {
      title: "Create a session",
      description: "Create a session on a server with one tab and one shell pane. Optionally start a command in the shell.",
      inputSchema: { server: ref.server, ...startOpts, tab_label: z.string().max(128).optional().describe("A label for the first tab.") },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    },
    wrap(async (a: { server: string; label?: string; cwd?: string; command?: string; tab_label?: string }) =>
      rex.createSession(a.server, { label: a.label, cwd: a.cwd, command: a.command, tabLabel: a.tab_label }),
    ),
  );

  server.registerTool(
    "create_tab",
    {
      title: "Create a tab",
      description: "Create a tab in a session with one shell pane. Optionally start a command in the shell. The new tab does not become active unless focus=true.",
      inputSchema: { ...ref, ...startOpts, focus: z.boolean().optional().describe("Make the new tab the active tab.") },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    },
    wrap(async (a: { server: string; session: string; label?: string; cwd?: string; command?: string; focus?: boolean }) => rex.createTab(a, a)),
  );

  server.registerTool(
    "create_pane",
    {
      title: "Create a pane",
      description: "Create a shell pane in a tab. The server splits the largest pane along its longer side. Optionally start a command in the shell.",
      inputSchema: { ...ref, tab: tab.optional(), ...startOpts },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    },
    wrap(async (a: { server: string; session: string; tab?: string | number; label?: string; cwd?: string; command?: string }) => rex.createPane(a, a)),
  );

  // Closing is no more "destructive" than the input send_input sends, and a destructive hint makes
  // clients ask every time, even when the user set the tool to always allow. MCP reads a missing
  // destructiveHint as true for a tool that is not read-only, so it must say false.
  const CLOSE_ANNOTATIONS = { readOnlyHint: false, destructiveHint: false, openWorldHint: false };

  server.registerTool(
    "close_session",
    {
      title: "Close a session",
      description: "Close a session and stop every program in it.",
      inputSchema: { ...ref },
      annotations: CLOSE_ANNOTATIONS,
    },
    wrap(async (a: { server: string; session: string }) => rex.closeSession(a)),
  );

  server.registerTool(
    "close_tab",
    {
      title: "Close a tab",
      description: "Close a tab and stop every program in it.",
      inputSchema: { ...ref, tab: tab },
      annotations: CLOSE_ANNOTATIONS,
    },
    wrap(async (a: { server: string; session: string; tab: string | number }) => rex.closeTab(a)),
  );

  server.registerTool(
    "close_pane",
    {
      title: "Close a pane",
      description: "Close a pane and stop the program in it. If it is the last pane in its tab, the tab closes too.",
      inputSchema: { ...ref, tab: tab.optional(), pane: pane },
      annotations: CLOSE_ANNOTATIONS,
    },
    wrap(async (a: { server: string; session: string; tab?: string | number; pane: string | number }) => rex.closePane(a)),
  );

  server.registerTool(
    "rename",
    {
      title: "Rename a session, tab, or pane",
      description: "Set the label of a session, a tab, or a pane. Use labels to keep work organized by project.",
      inputSchema: {
        ...ref,
        target: z.enum(["session", "tab", "pane"]).describe("What to rename."),
        tab: tab.optional(),
        pane: pane.optional(),
        label: z.string().min(1).max(128).describe("The new label."),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    wrap(async (a: { server: string; session: string; target: "session" | "tab" | "pane"; tab?: string | number; pane?: string | number; label: string }) =>
      rex.rename(a, a.target, a.label),
    ),
  );

  return server;
}
