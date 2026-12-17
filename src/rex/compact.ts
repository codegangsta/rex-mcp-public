import { createHash } from "node:crypto";
import type { PaneInfo, ServerOverview, TabInfo } from "./service.js";
import { QUIET_AFTER_MS, ago, preview, rank } from "./status.js";

/**
 * The default get_overview output: one line per tab, only what an assistant needs to decide
 * what to look at next. Long ids, cwd, launch commands, window ids and empty fields are left out.
 */

export interface CompactPane {
  tab: number;
  /** The tab's short id: pass it as tab to address this tab. */
  id: string;
  label?: string;
  /** The pane number, only when the tab has more than one pane. */
  pane?: number;
  state: string;
  /** How long it has been in this state. */
  for?: string;
  app?: string;
  /** A preview of the final response (about 200 characters). read_pane with response=true gives all of it. */
  response?: string;
  /** For blocked: what it asks. */
  ask?: { kind?: string; text?: string; options?: string[] };
  /** For working: what it is doing now. */
  doing?: string;
  /** Working, but its last tool started this long ago: it may be stuck. */
  quiet?: string;
  /** Background jobs, as "name (running time)". */
  bg?: string[];
  msg?: string;
  attention?: string;
  /** A pane with no status: its foreground process. */
  proc?: string;
  error?: string;
}

const APP_ALIAS: Record<string, string> = { "claude-code": "claude" };

function clip(s: string | undefined, n: number): string | undefined {
  return preview(s, n);
}

export function isQuiet(p: PaneInfo, now = Date.now()): boolean {
  return p.state === "working" && !!p.activity_since && now - Date.parse(p.activity_since) >= QUIET_AFTER_MS;
}

export function compactPane(t: TabInfo, p: PaneInfo, now = Date.now()): CompactPane {
  const label = t.label ?? p.label;
  const c = { tab: t.tab, id: t.id, ...(label ? { label } : {}), ...(t.panes.length > 1 ? { pane: p.pane } : {}), state: p.state } as CompactPane;
  if (p.state !== "idle" || p.hook) {
    const f = ago(p.updated_at, now);
    if (f) c.for = f;
  }
  if (p.app) c.app = APP_ALIAS[p.app] ?? p.app;
  if (p.state === "done" && p.response !== undefined) c.response = clip(p.response, 200) ?? "";
  if (p.state === "blocked" && p.ask) {
    const ask: CompactPane["ask"] = {};
    if (p.ask.kind) ask.kind = p.ask.kind;
    if (p.ask.text) ask.text = clip(p.ask.text, 300);
    if (p.ask.options?.length) ask.options = p.ask.options.map((o) => clip(o, 80)!);
    c.ask = ask;
  }
  if (p.state === "working") {
    const doing = p.activity?.startsWith("[question]") ? "asked a question" : p.activity;
    if (doing) c.doing = clip(doing, 120);
    if (isQuiet(p, now)) c.quiet = ago(p.activity_since, now);
  }
  if (p.background?.length) c.bg = p.background.map((b) => `${clip(b.name, 50)} (${ago(b.since, now)})`);
  else if (p.background_note) c.bg = [clip(p.background_note, 120)!];
  if (p.message && !c.response && !c.ask && !c.doing && p.state !== "idle") c.msg = clip(p.message, 200);
  else if (p.message && p.state === "idle" && (p.hook || p.attention)) c.msg = clip(p.message, 200);
  if (p.attention) c.attention = p.attention;
  if (!p.app && p.process) c.proc = p.process;
  if (p.error) c.error = p.error;
  return c;
}

/** The panes to show for a tab: each one with a status, or the first pane when none has one. */
export function tabPanes(t: TabInfo): PaneInfo[] {
  const active = t.panes.filter((p) => p.state !== "idle" || p.attention || p.hook || p.error);
  if (active.length) return active.sort((a, b) => rank(b.state) - rank(a.state));
  const shown = t.panes.find((p) => p.focused) ?? t.panes[0];
  return shown ? [shown] : [];
}

/** What counts as a change for a changes-since check-in: state, response, question, and attention. */
export function fingerprint(p: PaneInfo, now = Date.now()): string {
  const h = createHash("sha1");
  h.update([p.state, p.updated_at ?? "", p.response ?? "", p.ask?.text ?? "", p.attention ?? "", String(p.background?.length ?? 0), isQuiet(p, now) ? "q" : "", p.error ? "e" : ""].join("\u0000"));
  return h.digest("base64url").slice(0, 12);
}

export interface CompactOptions {
  activityOnly?: boolean;
  /** Only panes whose fingerprint is not this one (by block id). */
  changedFrom?: Map<string, string>;
  now?: number;
}

/** The compact overview as JSON text, one tab per line. */
export function formatCompact(ovs: ServerOverview[], extra: { cursor?: string; since?: string; unknownCursor?: boolean; gone?: string[] }, opts: CompactOptions = {}): string {
  const now = opts.now ?? Date.now();
  const lines: string[] = [];
  const head: Record<string, unknown> = {};
  if (extra.cursor) head.cursor = extra.cursor;
  if (extra.since) head.since = extra.since;
  if (extra.unknownCursor) head.note = "the since cursor is unknown (the server restarted or it is too old): this lists every tab";
  lines.push(`{${Object.entries(head).map(([k, v]) => `${JSON.stringify(k)}:${JSON.stringify(v)}`).join(",")}${Object.keys(head).length ? "," : ""}"servers":[`);
  ovs.forEach((ov, si) => {
    const last = si === ovs.length - 1;
    if (!ov.online) {
      lines.push(`${JSON.stringify({ server: ov.server, online: false, error: ov.error })}${last ? "" : ","}`);
      return;
    }
    const counts = Object.fromEntries(Object.entries(ov.counts ?? {}).filter(([, n]) => n > 0));
    const sessions: string[] = [];
    for (const s of ov.sessions ?? []) {
      const rows: string[] = [];
      for (const t of s.tabs) {
        for (const p of tabPanes(t)) {
          if (opts.activityOnly && p.state === "idle" && !p.attention) continue;
          if (opts.changedFrom && opts.changedFrom.get(p.block_id) === fingerprint(p, now)) continue;
          rows.push(JSON.stringify(compactPane(t, p, now)));
        }
      }
      if (rows.length === 0) continue;
      sessions.push(`{"session":${JSON.stringify(s.label ?? "")},"id":${JSON.stringify(s.id)},"tabs":[\n ${rows.join(",\n ")}]}`);
    }
    const serverHead = `{"server":${JSON.stringify(ov.server)},"counts":${JSON.stringify(counts)}`;
    lines.push(sessions.length ? `${serverHead},"sessions":[\n${sessions.join(",\n")}]}${last ? "" : ","}` : `${serverHead},"sessions":[]}${last ? "" : ","}`);
  });
  let tail = "]";
  if (extra.gone?.length) tail += `,"gone":${JSON.stringify(extra.gone)}`;
  lines.push(`${tail}}`);
  return lines.join("\n");
}
