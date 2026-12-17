import { setTimeout as sleep } from "node:timers/promises";
import { RexApiError, type RexControl } from "./control.js";
import { parseKey } from "./keys.js";
import { errText, type ServerPool, type ServerState } from "./pool.js";
import { randomBytes } from "node:crypto";
import { fingerprint, formatCompact, tabPanes } from "./compact.js";
import { STATE_RANK, maxState, rollup, type ActivityState, type Ask, type BackgroundJob, type StatusRecord } from "./status.js";

export type { ActivityState } from "./status.js";
export const SHELL_FLAVOR = "com.superlogical.terminal.shell";
const TERMINAL_CREATOR = "com.superlogical.terminal";

interface ViewBlock {
  block_id: string | null;
  creator_name?: string;
  flavor?: string;
  label?: string;
}

interface LayoutNode {
  rect: [number, number, number, number];
  block_id?: string | null;
  split?: { before: LayoutNode; after: LayoutNode } | null;
}

interface ViewLayer {
  layer_id: string;
  kind: string;
  layout: LayoutNode | null;
  blocks: ViewBlock[] | null;
}

interface ViewWindow {
  window_id: string | null;
  label?: string;
  focused_block_id?: string | null;
  zoomed_block_id?: string | null;
  layers: ViewLayer[] | null;
}

export interface SessionView {
  session_id: string | null;
  label?: string;
  active_window_id?: string | null;
  windows: ViewWindow[] | null;
}

interface ProcInfo {
  pid?: number;
  name?: string;
  argv0?: string;
  script?: string;
  cwd?: string;
}

interface ProcessResult {
  foreground?: ProcInfo | null;
  child?: ProcInfo | null;
  last_exit?: { exit_code: number; error?: string } | null;
}

export interface PaneRef {
  server: string;
  session: string;
  tab?: string | number;
  pane?: string | number;
}

export interface PaneInfo {
  pane: number;
  id: string;
  block_id: string;
  label?: string;
  title?: string;
  process?: string;
  cwd?: string;
  state: ActivityState;
  waiting_for?: string;
  app?: string;
  message?: string;
  progress?: number;
  /** When the record that decided the state was last reported. */
  updated_at?: string;
  /** The final response of the last turn, from the Claude Code hook. Up to 2048 bytes. */
  response?: string;
  /** Bytes cut from the end of response to fit the status. */
  response_cut?: number;
  /** What a working pane is doing now, if its program says. */
  activity?: string;
  /** When the current activity started. */
  activity_since?: string;
  /** What a blocked pane asks. */
  ask?: Ask;
  /** Background jobs, such as shells and agents Claude Code started. They never change the state. */
  background?: BackgroundJob[];
  /** The background jobs the hook listed at the end of the turn, when Rex has no records for them. */
  background_note?: string;
  /** True when the Claude Code status hook reports this pane. */
  hook?: boolean;
  /** The hook's report for the latest change has not arrived yet. Waits look again. Not shown. */
  pending?: boolean;
  exited?: string;
  launched?: string;
  attention?: "launch_ended";
  focused?: boolean;
  floating?: boolean;
  error?: string;
}

export interface TabInfo {
  tab: number;
  id: string;
  window_id: string;
  label?: string;
  active: boolean;
  state: ActivityState;
  panes: PaneInfo[];
}

export interface SessionInfo {
  id: string;
  session_id: string;
  label?: string;
  state: ActivityState;
  tabs: TabInfo[];
}

export interface ServerOverview {
  server: string;
  online: boolean;
  error?: string;
  counts?: Record<ActivityState, number>;
  sessions?: SessionInfo[];
}

export function shortId(id: string): string {
  return id.replace(/-/g, "").slice(-6);
}

export function matchById(id: string, ref: string): boolean {
  if (id === ref) return true;
  const bare = id.replace(/^[a-z_]+:/, "");
  if (bare === ref) return true;
  const compact = bare.replace(/-/g, "");
  return ref.length >= 4 && /^[0-9a-f]+$/i.test(ref) && compact.toLowerCase().endsWith(ref.toLowerCase());
}

function pick<T>(kind: string, ref: string, items: T[], id: (t: T) => string, label: (t: T) => string | undefined): T {
  const byId = items.filter((t) => matchById(id(t), ref));
  if (byId.length === 1) return byId[0]!;
  const byLabel = items.filter((t) => label(t)?.toLowerCase() === ref.toLowerCase());
  if (byLabel.length === 1) return byLabel[0]!;
  const hits = byId.length > 1 ? byId : byLabel;
  if (hits.length > 1) {
    throw new Error(`${kind} "${ref}" is ambiguous: ${hits.map((h) => `${label(h) ?? ""} (${shortId(id(h))})`).join(", ")}`);
  }
  const all = items.map((t) => `${label(t) ?? ""} (${shortId(id(t))})`).join(", ") || "none";
  throw new Error(`no ${kind} matches "${ref}". Available: ${all}`);
}

function asIndex(ref: string | number | undefined): number | undefined {
  if (typeof ref === "number") return ref;
  if (typeof ref === "string" && /^\d{1,3}$/.test(ref)) return Number(ref);
  return undefined;
}

export function tabWindows(view: SessionView): ViewWindow[] {
  return (view.windows ?? []).filter((w) => w.window_id);
}

export function windowBlocks(w: ViewWindow): { block: ViewBlock; floating: boolean }[] {
  const out: { block: ViewBlock; floating: boolean }[] = [];
  for (const layer of w.layers ?? []) {
    for (const b of layer.blocks ?? []) if (b.block_id) out.push({ block: b, floating: layer.kind !== "tiled" });
  }
  return out;
}

function leafRects(node: LayoutNode | null, out: { block_id: string; rect: LayoutNode["rect"] }[] = []) {
  if (!node) return out;
  if (node.block_id) out.push({ block_id: node.block_id, rect: node.rect });
  if (node.split) {
    leafRects(node.split.before, out);
    leafRects(node.split.after, out);
  }
  return out;
}

export function chooseSplit(w: ViewWindow): { anchor_id?: string; direction: "horizontal" | "vertical" } {
  const tiled = (w.layers ?? []).find((l) => l.kind === "tiled");
  const leaves = leafRects(tiled?.layout ?? null);
  if (leaves.length === 0) return { direction: "horizontal" };
  const largest = leaves.reduce((a, b) => (b.rect[2] * b.rect[3] > a.rect[2] * a.rect[3] ? b : a));
  // Terminal windows are about twice as wide as tall in pixels, so a fractional width of w counts as 2w.
  return { anchor_id: largest.block_id, direction: largest.rect[2] * 2 >= largest.rect[3] ? "horizontal" : "vertical" };
}

export function procLabel(p: ProcInfo): string | undefined {
  const raw = p.script || p.argv0 || p.name;
  if (!raw) return undefined;
  return raw.replace(/^-/, "").split("/").pop() || raw;
}

function stripBlankTail(lines: string[]): string[] {
  let end = lines.length;
  while (end > 0 && lines[end - 1]!.trim() === "") end--;
  return lines.slice(0, end);
}

export interface Resolved {
  conn: RexControl;
  sessionId: string;
  view: SessionView;
  window?: ViewWindow;
  windowIndex?: number;
  blockId?: string;
}

export interface CreateOptions {
  label?: string;
  cwd?: string;
  command?: string;
  focus?: boolean;
}

export interface InputOptions {
  text?: string;
  keys?: string[];
  submit?: boolean;
  mode?: "paste" | "type";
  delayMs?: number;
}

/** The most changes-since cursors that RexService remembers. The oldest are forgotten first. */
const MAX_CURSORS = 64;

interface Snapshot {
  scope: string;
  panes: Map<string, { fp: string; where: string }>;
}

/** The most launches that RexService remembers. The oldest are forgotten first. */
const MAX_LAUNCHES = 1000;
const SCROLLBACK_PAGE_BYTES = 200_000;
const SCROLLBACK_MAX_PAGE_BYTES = 1_000_000;
const SCROLLBACK_MAX_BYTES = 80 << 20;
/** A launched command counts as ended only this long after it was typed, so the shell has time to start it. */
export let LAUNCH_GRACE_MS = 5000;
export function setLaunchGraceMs(ms: number) {
  LAUNCH_GRACE_MS = ms;
}

export interface Launch {
  command: string;
  at: string;
  /** The foreground process before the command was typed: the shell at its prompt. */
  shellPid?: number;
}

export class RexService {
  readonly pool: ServerPool;
  /**
   * Commands that this process typed into new panes, by block id. Kept in memory only, so a
   * restart forgets them. They let the overview flag a pane whose launched command has ended.
   */
  private readonly launches = new Map<string, Launch>();
  /** What each pane looked like at each cursor that get_overview handed out. Memory only. */
  private readonly snapshots = new Map<string, Snapshot>();
  private readonly boot = randomBytes(3).toString("hex");
  private nextCursor = 0;

  constructor(pool: ServerPool) {
    this.pool = pool;
  }

  launchOf(blockId: string): Launch | undefined {
    return this.launches.get(blockId);
  }

  /** Milliseconds until a launch in this pane can count as ended, or 0 if it already can or there is none. */
  launchGraceLeft(blockId: string): number {
    const l = this.launches.get(blockId);
    return l ? Math.max(0, Date.parse(l.at) + LAUNCH_GRACE_MS - Date.now()) : 0;
  }

  listServers(): Promise<ServerState[]> {
    return this.pool.states();
  }

  get discoveryError(): string | undefined {
    return this.pool.lastDiscoveryError;
  }

  async overview(opts: { server?: string; activityOnly?: boolean; session?: string } = {}): Promise<ServerOverview[]> {
    const names = opts.server ? [opts.server] : await this.pool.names();
    return Promise.all(names.map((n) => this.serverOverview(n, opts.activityOnly ?? false, opts.session)));
  }

  /**
   * The compact overview as JSON text. With since, a cursor from an earlier call, it lists only the
   * panes that changed since then, and the ones that are gone. Every call returns a new cursor.
   */
  async compactOverview(opts: { server?: string; activityOnly?: boolean; session?: string; since?: string } = {}): Promise<string> {
    const ovs = await this.overview({ server: opts.server, session: opts.session });
    const now = Date.now();
    const scope = `${opts.server ?? "*"}|${opts.session ?? "*"}`;
    const panes = new Map<string, { fp: string; where: string }>();
    for (const ov of ovs) {
      for (const sess of ov.sessions ?? []) {
        for (const t of sess.tabs) {
          for (const p of tabPanes(t)) panes.set(p.block_id, { fp: fingerprint(p, now), where: `${sess.label ?? sess.id} tab ${t.id}${t.panes.length > 1 ? ` pane ${p.pane}` : ""}${t.label ? ` (${t.label})` : ""}` });
        }
      }
    }
    // Servers that are offline now keep their old entries, so they are not reported gone.
    const before = opts.since ? this.snapshots.get(opts.since) : undefined;
    const offline = new Set(ovs.filter((o) => !o.online).map((o) => o.server));
    const cursor = `${this.boot}.${++this.nextCursor}`;
    this.snapshots.set(cursor, { scope, panes });
    while (this.snapshots.size > MAX_CURSORS) this.snapshots.delete(this.snapshots.keys().next().value!);
    const extra: { cursor: string; since?: string; unknownCursor?: boolean; gone?: string[] } = { cursor };
    let changedFrom: Map<string, string> | undefined;
    if (opts.since) {
      extra.since = opts.since;
      if (!before) extra.unknownCursor = true;
      else {
        changedFrom = new Map([...before.panes].map(([k, v]) => [k, v.fp]));
        if (before.scope === scope && offline.size === 0) {
          const gone = [...before.panes].filter(([k]) => !panes.has(k)).map(([, v]) => v.where);
          if (gone.length) extra.gone = gone;
        }
      }
    }
    return formatCompact(ovs, extra, { activityOnly: opts.activityOnly, changedFrom, now });
  }

  /** The final response that a pane's program reported, as the status holds it. */
  async lastResponse(ref: PaneRef): Promise<Record<string, unknown>> {
    const r = await this.resolve(ref, "pane");
    const d = await this.describePane(r.conn, r.view, r.blockId!);
    const target = this.target(ref.server, r);
    if (!d) throw new Error("the pane is gone");
    const p = d.info;
    const out: Record<string, unknown> = { target, state: p.state };
    if (p.updated_at) out.updated_at = p.updated_at;
    if (p.response !== undefined) {
      out.response = p.response;
      if (p.response_cut) out.cut_bytes = p.response_cut;
    } else {
      out.response = null;
      out.note = p.hook
        ? `no final response: the pane is ${p.state}${p.message ? ` (${p.message})` : ""}`
        : "this pane's program does not report its response; read the screen instead";
    }
    return out;
  }

  private async serverOverview(server: string, activityOnly: boolean, sessionRef?: string): Promise<ServerOverview> {
    let conn: RexControl;
    try {
      conn = await this.pool.get(server);
    } catch (e) {
      return { server, online: false, error: errText(e) };
    }
    try {
      const list = await conn.call<{ sessions: { session_id: string; label: string }[] | null }>("session.list");
      let sessions = list.sessions ?? [];
      if (sessionRef) sessions = [pick("session", sessionRef, sessions, (s) => s.session_id, (s) => s.label)];
      const infos = await Promise.all(sessions.map((s) => this.sessionInfo(conn, s.session_id)));
      const counts = Object.fromEntries(STATE_RANK.map((s) => [s, 0])) as Record<ActivityState, number>;
      for (const s of infos) for (const t of s.tabs) for (const p of t.panes) counts[p.state]++;
      let out = infos;
      if (activityOnly) {
        out = infos
          .map((s) => ({
            ...s,
            tabs: s.tabs.map((t) => ({ ...t, panes: t.panes.filter((p) => p.state !== "idle" || p.attention) })).filter((t) => t.panes.length > 0),
          }))
          .filter((s) => s.tabs.length > 0);
      }
      return { server, online: true, counts, sessions: out };
    } catch (e) {
      return { server, online: false, error: errText(e) };
    }
  }

  private async sessionInfo(conn: RexControl, sessionId: string): Promise<SessionInfo> {
    const view = await conn.call<SessionView>("session.view", { session_id: sessionId });
    const tabs = await Promise.all(
      tabWindows(view).map(async (w, i): Promise<TabInfo> => {
        const blocks = windowBlocks(w);
        const panes = await Promise.all(blocks.map((b, j) => this.paneInfo(conn, sessionId, w, b.block, j + 1, b.floating)));
        const wid = w.window_id ?? "";
        return {
          tab: i + 1,
          id: shortId(wid),
          window_id: wid,
          label: w.label,
          active: wid === view.active_window_id,
          state: maxState(panes.map((p) => p.state)),
          panes,
        };
      }),
    );
    return { id: shortId(sessionId), session_id: sessionId, label: view.label, state: maxState(tabs.map((t) => t.state)), tabs };
  }

  private async paneInfo(conn: RexControl, sessionId: string, w: ViewWindow, b: ViewBlock, index: number, floating: boolean): Promise<PaneInfo> {
    const blockId = b.block_id!;
    const info: PaneInfo = { pane: index, id: shortId(blockId), block_id: blockId, state: "idle" };
    if (b.label) info.label = b.label;
    if (blockId === w.focused_block_id) info.focused = true;
    if (floating) info.floating = true;
    if (b.creator_name && b.creator_name !== TERMINAL_CREATOR) {
      info.process = b.flavor ?? b.creator_name;
      return info;
    }
    const [status, title, proc] = await Promise.allSettled([
      conn.blockMethod<{ records: StatusRecord[] }>(sessionId, blockId, "program_status", {}, 8000),
      conn.blockMethod<{ title?: string }>(sessionId, blockId, "title", {}, 8000),
      conn.blockMethod<ProcessResult>(sessionId, blockId, "process", {}, 8000),
    ]);
    if (title.status === "fulfilled" && title.value.title) info.title = title.value.title;
    if (proc.status === "fulfilled") {
      const fg = proc.value.foreground ?? proc.value.child;
      if (fg) {
        const label = procLabel(fg);
        if (label) info.process = label;
        if (fg.cwd) info.cwd = fg.cwd;
      }
      const ex = proc.value.last_exit;
      if (ex) info.exited = ex.error ?? `exit code ${ex.exit_code}`;
    }
    const launch = this.launches.get(blockId);
    if (launch) {
      info.launched = launch.command;
      // The launched command has ended when the shell it was typed into is in the foreground again,
      // or when the pane's own program exited. On macOS the pane's program is login, not the shell,
      // so compare with the shell's pid from before the launch, and fall back to the pane's program.
      const p = proc.status === "fulfilled" ? proc.value : undefined;
      const settled = Date.now() - Date.parse(launch.at) >= LAUNCH_GRACE_MS;
      const shellPid = launch.shellPid ?? p?.child?.pid;
      if (settled && p && (p.last_exit || (shellPid !== undefined && p.foreground?.pid === shellPid))) info.attention = "launch_ended";
    }
    if (status.status === "fulfilled") {
      const st = rollup(status.value.records ?? []);
      if (st) {
        info.state = st.state;
        if (st.kind) info.waiting_for = st.kind;
        if (st.app) info.app = st.app;
        if (st.message) info.message = st.message;
        if (typeof st.progress === "number") info.progress = st.progress;
        if (st.since) info.updated_at = st.since;
        if (st.response !== undefined) info.response = st.response;
        if (st.responseCut) info.response_cut = st.responseCut;
        if (st.activity) info.activity = st.activity;
        if (st.activitySince) info.activity_since = st.activitySince;
        if (st.ask) info.ask = st.ask;
        if (st.background) info.background = st.background;
        if (st.backgroundNote) info.background_note = st.backgroundNote;
        if (st.hook) info.hook = true;
        if (st.pending) info.pending = true;
      }
    }
    if (status.status === "rejected") info.error = errText(status.reason);
    if (info.attention === "launch_ended" && info.state === "idle" && !info.message) {
      info.message = `the launched command "${launch!.command}" is no longer running, and the shell is back at its prompt. It may have failed: read the pane.`;
    }
    return info;
  }

  /** Describe one pane, as get_overview does, given a fresh view of its session. */
  async describePane(conn: RexControl, view: SessionView, blockId: string): Promise<{ info: PaneInfo; tab?: number; tabLabel?: string } | undefined> {
    const windows = tabWindows(view);
    for (let i = 0; i < windows.length; i++) {
      const w = windows[i]!;
      const blocks = windowBlocks(w);
      const j = blocks.findIndex((b) => b.block.block_id === blockId);
      if (j < 0) continue;
      const info = await this.paneInfo(conn, view.session_id!, w, blocks[j]!.block, j + 1, blocks[j]!.floating);
      return { info, tab: i + 1, tabLabel: w.label };
    }
    return undefined;
  }

  async resolve(ref: { server: string; session: string; tab?: string | number; pane?: string | number }, level: "session" | "tab" | "pane"): Promise<Resolved> {
    const conn = await this.pool.get(ref.server);
    const list = await conn.call<{ sessions: { session_id: string; label: string }[] | null }>("session.list");
    const s = pick("session", ref.session, list.sessions ?? [], (x) => x.session_id, (x) => x.label);
    const view = await conn.call<SessionView>("session.view", { session_id: s.session_id });
    const out: Resolved = { conn, sessionId: s.session_id, view };
    if (level === "session") return out;

    const windows = tabWindows(view);
    let wi: number;
    const tIdx = asIndex(ref.tab);
    if (ref.tab === undefined || ref.tab === "") {
      wi = windows.findIndex((w) => w.window_id === view.active_window_id);
      if (wi < 0) wi = 0;
      if (windows.length === 0) throw new Error(`session "${view.label}" has no tabs`);
    } else if (tIdx !== undefined) {
      if (tIdx < 1 || tIdx > windows.length) throw new Error(`tab ${tIdx} does not exist: session "${view.label}" has ${windows.length} tabs`);
      wi = tIdx - 1;
    } else {
      const w = pick("tab", String(ref.tab), windows, (x) => x.window_id!, (x) => x.label);
      wi = windows.indexOf(w);
    }
    out.window = windows[wi]!;
    out.windowIndex = wi + 1;
    if (level === "tab") return out;

    const blocks = windowBlocks(out.window).map((b) => b.block);
    if (blocks.length === 0) throw new Error(`tab "${out.window.label}" has no panes`);
    const pIdx = asIndex(ref.pane);
    if (ref.pane === undefined || ref.pane === "") {
      out.blockId = out.window.zoomed_block_id ?? out.window.focused_block_id ?? blocks[0]!.block_id!;
    } else if (pIdx !== undefined) {
      if (pIdx < 1 || pIdx > blocks.length) throw new Error(`pane ${pIdx} does not exist: tab "${out.window.label}" has ${blocks.length} panes`);
      out.blockId = blocks[pIdx - 1]!.block_id!;
    } else {
      out.blockId = pick("pane", String(ref.pane), blocks, (x) => x.block_id!, (x) => x.label).block_id!;
    }
    return out;
  }

  async readPane(ref: PaneRef, lines = 80): Promise<{ text: string; lines: number; total_lines: number; target: Record<string, string> }> {
    const r = await this.resolve(ref, "pane");
    const content = await this.capture(r.conn, r.sessionId, r.blockId!);
    const all = stripBlankTail(content.replace(/\r/g, "").split("\n"));
    const n = Math.max(1, Math.min(lines, 5000));
    const tail = all.slice(-n);
    return { text: tail.join("\n"), lines: tail.length, total_lines: all.length, target: this.target(ref.server, r) };
  }

  /**
   * Read the whole screen and scrollback, as `rex capture` prints it, one page at a time.
   * A page starts at startLine (1-based, from the oldest line) and holds whole lines up to maxBytes.
   */
  async readScrollback(
    ref: PaneRef,
    opts: { startLine?: number; maxBytes?: number } = {},
  ): Promise<{ text: string; start_line: number; end_line: number; total_lines: number; next_start_line?: number; target: Record<string, string> }> {
    const r = await this.resolve(ref, "pane");
    const content = await this.captureAll(r.conn, r.sessionId, r.blockId!);
    const all = stripBlankTail(content.replace(/\r/g, "").split("\n"));
    const maxBytes = Math.max(1024, Math.min(opts.maxBytes ?? SCROLLBACK_PAGE_BYTES, SCROLLBACK_MAX_PAGE_BYTES));
    const start = Math.max(1, Math.min(opts.startLine ?? 1, all.length || 1));
    const out: string[] = [];
    let bytes = 0;
    for (let i = start - 1; i < all.length; i++) {
      const n = Buffer.byteLength(all[i]!) + 1;
      if (out.length > 0 && bytes + n > maxBytes) break;
      out.push(all[i]!);
      bytes += n;
    }
    const end = start + out.length - 1;
    const page = { text: out.join("\n"), start_line: start, end_line: end, total_lines: all.length, target: this.target(ref.server, r) };
    return end < all.length ? { ...page, next_start_line: end + 1 } : page;
  }

  private async captureAll(conn: RexControl, sessionId: string, blockId: string): Promise<string> {
    try {
      const f = await conn.blockMethod<{ content: string }>(sessionId, blockId, "format", { format: "text", trim: true });
      return f.content;
    } catch (e) {
      if (!(e instanceof RexApiError) || e.code !== "too_large") throw e;
    }
    const first = await conn.blockMethod<{ content: string; id?: number; total?: number }>(sessionId, blockId, "format", {
      format: "text",
      trim: true,
      max_bytes: 983040,
    });
    if (first.id === undefined) return first.content;
    const parts = [first.content];
    let offset = Buffer.byteLength(first.content);
    // A terminal keeps about 64 MiB of scrollback; stop there in case a blob never reports eof.
    while (offset < SCROLLBACK_MAX_BYTES) {
      const part = await conn.blockMethod<{ data: string; eof?: boolean }>(sessionId, blockId, "blob_read", { id: first.id, offset, max_bytes: 983040 });
      parts.push(part.data);
      offset += Buffer.byteLength(part.data);
      if (part.eof || part.data.length === 0) break;
    }
    return parts.join("");
  }

  /** The last n lines of a pane's screen and scrollback. */
  async tail(conn: RexControl, sessionId: string, blockId: string, n: number): Promise<string> {
    const content = await this.capture(conn, sessionId, blockId);
    return stripBlankTail(content.replace(/\r/g, "").split("\n")).slice(-n).join("\n");
  }

  private async capture(conn: RexControl, sessionId: string, blockId: string): Promise<string> {
    try {
      const f = await conn.blockMethod<{ content: string }>(sessionId, blockId, "format", { format: "text", trim: true });
      return f.content;
    } catch (e) {
      if (!(e instanceof RexApiError) || e.code !== "too_large") throw e;
    }
    const first = await conn.blockMethod<{ content: string; id?: number; total?: number }>(sessionId, blockId, "format", {
      format: "text",
      trim: true,
      max_bytes: 983040,
    });
    if (first.id === undefined || first.total === undefined) return first.content;
    const headBytes = Buffer.byteLength(first.content);
    const start = Math.max(headBytes, first.total - 512 * 1024);
    const contiguous = start === headBytes;
    let offset = contiguous ? start : start - 1;
    let out = "";
    for (let i = 0; i < 16; i++) {
      const part = await conn.blockMethod<{ data: string; eof?: boolean }>(sessionId, blockId, "blob_read", { id: first.id, offset, max_bytes: 983040 });
      out += part.data;
      offset += Buffer.byteLength(part.data);
      if (part.eof || part.data.length === 0) break;
    }
    if (contiguous) return first.content + out;
    const nl = out.indexOf("\n");
    return nl >= 0 ? out.slice(nl + 1) : out;
  }

  async sendInput(ref: PaneRef, opts: InputOptions): Promise<{ sent: string[]; target: Record<string, string> }> {
    const keys = [...(opts.keys ?? []), ...(opts.submit ? ["enter"] : [])];
    const parsed = keys.map(parseKey);
    if (!opts.text && parsed.length === 0) throw new Error("send_input needs text, keys, or submit");
    const r = await this.resolve(ref, "pane");
    const sent: string[] = [];
    const target = { session_id: r.sessionId, block_id: r.blockId! };
    if (opts.text) {
      if (opts.mode === "type") await r.conn.blockMethod(r.sessionId, r.blockId!, "write", { data: opts.text });
      else await r.conn.call("block.event", { ...target, event: { type: "paste", payload: { text: opts.text } } });
      sent.push(`${opts.mode === "type" ? "typed" : "pasted"} ${opts.text.length} characters`);
      if (parsed.length > 0) await sleep(opts.delayMs ?? 300);
    }
    for (let i = 0; i < parsed.length; i++) {
      const k = parsed[i]!;
      await r.conn.call("block.event", { ...target, event: { type: "key", payload: k } });
      await r.conn.call("block.event", { ...target, event: { type: "key", payload: { ...k, action: "release" } } });
      sent.push(keys[i]!);
    }
    return { sent, target: this.target(ref.server, r) };
  }

  private target(server: string, r: Resolved): Record<string, string> {
    const t: Record<string, string> = { server, session: r.view.label ?? "", session_id: r.sessionId };
    if (r.window) {
      t.tab = String(r.windowIndex);
      t.tab_label = r.window.label ?? "";
      t.window_id = r.window.window_id!;
    }
    if (r.blockId) {
      const blocks = r.window ? windowBlocks(r.window) : [];
      const i = blocks.findIndex((b) => b.block.block_id === r.blockId);
      if (i >= 0) t.pane = String(i + 1);
      t.block_id = r.blockId;
    }
    return t;
  }

  private static blockLayout(opts: CreateOptions) {
    const options: Record<string, unknown> = {};
    if (opts.cwd) options.cwd = opts.cwd;
    const block: Record<string, unknown> = { flavor: SHELL_FLAVOR, options };
    return { block };
  }

  private async paneCwd(conn: RexControl, sessionId: string, blockId: string | null | undefined): Promise<string | undefined> {
    if (!blockId) return undefined;
    try {
      const p = await conn.blockMethod<ProcessResult>(sessionId, blockId, "process", {}, 5000);
      return (p.foreground ?? p.child)?.cwd;
    } catch {
      return undefined;
    }
  }

  private async startCommand(conn: RexControl, sessionId: string, blockId: string | null | undefined, command?: string) {
    if (!command || !blockId) return;
    await sleep(400);
    let shellPid: number | undefined;
    try {
      shellPid = (await conn.blockMethod<ProcessResult>(sessionId, blockId, "process", {}, 5000)).foreground?.pid;
    } catch {
      // Without it, launch_ended compares with the pane's own program.
    }
    await conn.blockMethod(sessionId, blockId, "write", { data: `${command}\r` });
    this.launches.set(blockId, { command, at: new Date().toISOString(), shellPid });
    while (this.launches.size > MAX_LAUNCHES) this.launches.delete(this.launches.keys().next().value!);
  }

  async createSession(server: string, opts: CreateOptions & { tabLabel?: string }) {
    const conn = await this.pool.get(server);
    const win: Record<string, unknown> = { layout: RexService.blockLayout(opts) };
    if (opts.tabLabel) win.window_label = opts.tabLabel;
    const payload: Record<string, unknown> = { initial_windows: [win] };
    if (opts.label) payload.label = opts.label;
    const res = await conn.call<{ session_id: string; initial_windows?: { window_id: string; block_ids: string[] }[] }>("session.create", payload);
    const w = res.initial_windows?.[0];
    await this.startCommand(conn, res.session_id, w?.block_ids[0], opts.command);
    return { server, session_id: res.session_id, session: shortId(res.session_id), window_id: w?.window_id, block_id: w?.block_ids[0], started: opts.command ?? null };
  }

  async createTab(ref: { server: string; session: string }, opts: CreateOptions) {
    const r = await this.resolve(ref, "session");
    const payload: Record<string, unknown> = { session_id: r.sessionId, layout: RexService.blockLayout(opts), focus: opts.focus ?? false };
    if (opts.label) payload.window_label = opts.label;
    const res = await r.conn.call<{ window_id: string; block_ids: string[] }>("session.new_window", payload);
    await this.startCommand(r.conn, r.sessionId, res.block_ids[0], opts.command);
    const after = await r.conn.call<SessionView>("session.view", { session_id: r.sessionId });
    const idx = tabWindows(after).findIndex((w) => w.window_id === res.window_id);
    const tab = idx >= 0 ? idx + 1 : undefined;
    return { server: ref.server, session_id: r.sessionId, window_id: res.window_id, tab, block_id: res.block_ids[0], started: opts.command ?? null };
  }

  async createPane(ref: { server: string; session: string; tab?: string | number }, opts: CreateOptions) {
    const r = await this.resolve(ref, "tab");
    const split = chooseSplit(r.window!);
    if (!opts.cwd) opts = { ...opts, cwd: await this.paneCwd(r.conn, r.sessionId, r.window!.focused_block_id ?? split.anchor_id) };
    const layout = RexService.blockLayout(opts);
    if (opts.label) (layout.block as Record<string, unknown>).label = opts.label;
    const payload: Record<string, unknown> = { session_id: r.sessionId, direction: split.direction, side: "after", layout, focus: opts.focus ?? false };
    if (split.anchor_id) payload.anchor_id = split.anchor_id;
    else payload.window_id = r.window!.window_id;
    const res = await r.conn.call<{ block_ids: string[] }>("session.new_split", payload);
    await this.startCommand(r.conn, r.sessionId, res.block_ids[0], opts.command);
    return { server: ref.server, session_id: r.sessionId, window_id: r.window!.window_id, block_id: res.block_ids[0], split: split.direction, started: opts.command ?? null };
  }

  async closeSession(ref: { server: string; session: string }) {
    const r = await this.resolve(ref, "session");
    await r.conn.call("session.destroy", { session_id: r.sessionId });
    return { closed: "session", server: ref.server, session: r.view.label, session_id: r.sessionId };
  }

  async closeTab(ref: { server: string; session: string; tab: string | number }) {
    const r = await this.resolve(ref, "tab");
    await r.conn.call("session.close_window", { session_id: r.sessionId, window_id: r.window!.window_id });
    return { closed: "tab", ...this.target(ref.server, r) };
  }

  async closePane(ref: { server: string; session: string; tab?: string | number; pane: string | number }) {
    const r = await this.resolve(ref, "pane");
    const t = this.target(ref.server, r);
    await r.conn.call("block.close", { session_id: r.sessionId, block_id: r.blockId });
    return { closed: "pane", ...t };
  }

  async rename(ref: { server: string; session: string; tab?: string | number; pane?: string | number }, target: "session" | "tab" | "pane", label: string) {
    const r = await this.resolve(ref, target);
    if (target === "session") await r.conn.call("session.set_label", { session_id: r.sessionId, label });
    else if (target === "tab") await r.conn.call("session.set_window_label", { session_id: r.sessionId, window_id: r.window!.window_id, label });
    else await r.conn.call("session.set_block_label", { session_id: r.sessionId, block_id: r.blockId, label });
    return { renamed: target, label, ...this.target(ref.server, r) };
  }
}
