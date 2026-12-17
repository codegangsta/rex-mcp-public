/**
 * One status per pane, worked out from all of its OSC 7501 records.
 *
 * A terminal holds a root record and child records by id. The protocol leaves the rollup to the
 * reader. This one gives, in order:
 *   1. blocked or error anywhere: a person is needed;
 *   2. the "turn" record that the Claude Code hook writes (hooks/claude-rex-status.mjs), if present;
 *   3. the program's root record;
 *   4. with no root, the highest-ranked record, as before.
 * Background jobs (child records in state working) never decide the state. They are listed apart.
 */

export const STATE_RANK = ["idle", "done", "working", "error", "blocked"] as const;
export type ActivityState = (typeof STATE_RANK)[number];

export interface StatusRecord {
  id?: string;
  app?: string;
  effective_app?: string;
  state: string;
  kind?: string;
  msg?: string;
  title?: string;
  progress?: number | null;
  updated_at: string;
  owner?: { pid: number; name: string } | null;
}

/** The hook's stand-in for a line break in msg. */
export const NEWLINE_MARK = "\u2424";
/** The hook ends a cut msg with this: "…[+123 B]". */
const CUT_MARK = /…\[\+(\d+) B\]$/;
export const TURN_ID = "turn";
export const ACT_ID = "turn/act";
/** A working turn whose last tool started this long ago gets a stale hint. */
export const QUIET_AFTER_MS = 5 * 60_000;

export interface Ask {
  kind?: string;
  text?: string;
  options?: string[];
}

export interface BackgroundJob {
  name: string;
  since: string;
  state?: string;
}

export interface PaneStatus {
  state: ActivityState;
  /** When the record that decided the state was last reported. */
  since?: string;
  /** Which record decided: "turn", "root", or a child id. */
  source?: string;
  app?: string;
  /** For blocked, what it waits for: permission, question, or auth. */
  kind?: string;
  /** One line for a reader: the root's msg, an error, or the current activity. Never a background job's title. */
  message?: string;
  /** The final response of a finished turn, with line breaks, as the hook reported it. */
  response?: string;
  /** Bytes the hook cut from the end of the response to fit the status. */
  responseCut?: number;
  /** For working: what it is doing now, if the program says. */
  activity?: string;
  /** When the current activity started (the hook's turn/act record). */
  activitySince?: string;
  ask?: Ask;
  progress?: number;
  background?: BackgroundJob[];
  /** Background jobs that the hook listed when the turn ended, when Rex holds no records for them. */
  backgroundNote?: string;
  /** True when the Claude Code hook reports this pane. */
  hook?: boolean;
  /**
   * The hook's report for this change is probably still on its way: Claude Code reports a turn's
   * end or a question about 100 ms before the hook does. A wait should look again shortly.
   */
  pending?: boolean;
}

export function rank(s: string): number {
  const i = STATE_RANK.indexOf(s as ActivityState);
  return i < 0 ? 0 : i;
}

export function asState(s: string): ActivityState {
  return STATE_RANK[rank(s)]!;
}

export function maxState(states: ActivityState[]): ActivityState {
  let best: ActivityState = "idle";
  for (const s of states) if (rank(s) > rank(best)) best = s;
  return best;
}

/** Turn the hook's one-line msg back into text with line breaks. */
export function decodeText(msg: string | undefined): { text: string; cut?: number } | undefined {
  if (msg === undefined) return undefined;
  const text = msg.split(NEWLINE_MARK).join("\n");
  const m = CUT_MARK.exec(text);
  return m ? { text, cut: Number(m[1]) } : { text };
}

const isOurs = (r: StatusRecord) => r.id === TURN_ID || (r.id ?? "").startsWith(`${TURN_ID}/`);
const newer = (a: StatusRecord, b: StatusRecord) => Date.parse(a.updated_at) > Date.parse(b.updated_at);
const latest = (rs: StatusRecord[]) => rs.reduce<StatusRecord | undefined>((best, r) => (!best || newer(r, best) ? r : best), undefined);

/** Parse the activity that the hook writes for an AskUserQuestion call. */
function parseQuestion(activity: string | undefined): Ask | undefined {
  if (!activity?.startsWith("[question]")) return undefined;
  const lines = activity.split(NEWLINE_MARK);
  const text = lines
    .filter((l) => l.startsWith("[question]"))
    .map((l) => l.slice("[question]".length).trim())
    .join(" / ");
  const options = lines.filter((l) => l.startsWith("• ")).map((l) => l.slice(2));
  return { kind: "question", text: text || undefined, options: options.length ? options : undefined };
}

export function rollup(records: StatusRecord[]): PaneStatus | undefined {
  if (records.length === 0) return undefined;
  // A terminal keeps one record per id; take the newest root in case a reader gets more.
  const root = latest(records.filter((r) => !r.id));
  const turn = records.find((r) => r.id === TURN_ID);
  const act = records.find((r) => r.id === ACT_ID);
  const children = records.filter((r) => r.id && !isOurs(r));
  const background = children.filter((r) => r.state === "working");
  const others = records.filter((r) => !isOurs(r));

  const out: PaneStatus = { state: "idle" };
  if (turn) out.hook = true;
  if (background.length) out.background = background.map((r) => ({ name: r.title || r.msg || r.id!, since: r.updated_at }));
  else if (turn?.title && turn.state !== "working") out.backgroundNote = turn.title;

  const take = (r: StatusRecord, source: string) => {
    out.state = asState(r.state);
    out.since = r.updated_at;
    out.source = source;
    const app = r.effective_app ?? r.app;
    if (app) out.app = app;
    if (typeof r.progress === "number") out.progress = r.progress;
  };

  // 1. A person is needed. The hook's own records never block; Claude Code reports that itself.
  const blocked = latest(others.filter((r) => r.state === "blocked"));
  const errored = latest(records.filter((r) => r.state === "error" && r.id !== ACT_ID));
  if (blocked) {
    take(blocked, blocked.id ?? "root");
    if (blocked.kind) out.kind = blocked.kind;
    const ask: Ask = { kind: blocked.kind, text: blocked.msg || blocked.title };
    // The hook's last activity is the question being asked, with its options.
    const q = parseQuestion(act?.msg);
    if (q && (!blocked.kind || blocked.kind === "question")) {
      ask.kind = "question";
      ask.text = q.text ?? ask.text;
      ask.options = q.options;
    } else if (!ask.text && act?.msg) ask.text = act.msg;
    out.ask = ask;
    if (ask.text) out.message = ask.text;
    // A question from Claude Code, but the hook has not written it yet.
    if (turn && blocked.kind === "question" && !q && (!act || !newer(act, blocked))) out.pending = true;
    return out;
  }
  if (errored) {
    take(errored, errored.id ?? "root");
    const d = decodeText(errored.msg || errored.title);
    if (d) out.message = d.text;
    return out;
  }

  // 2. The hook's turn record. If the root has a newer idle or done (an interrupt that the hook
  // missed, or a turn that ended without a Stop hook), the root wins.
  if (turn && !(turn.state === "working" && root && newer(root, turn) && (root.state === "idle" || root.state === "done"))) {
    take(turn, "turn");
    const d = decodeText(turn.msg);
    if (out.state === "done") {
      out.response = d?.text ?? "";
      if (d?.cut) out.responseCut = d.cut;
    } else if (out.state === "working") {
      if (act) {
        out.activity = decodeText(act.msg)?.text;
        out.activitySince = act.updated_at;
      }
      if (out.activity) out.message = out.activity;
    } else if (d) out.message = d.text;
    return out;
  }

  // 3. The program's root record.
  if (root) {
    take(root, "root");
    // A turn that Claude Code says ended, before the hook's own report arrived.
    if (turn?.state === "working") out.pending = true;
    if (root.msg) out.message = root.msg;
    else {
      // Programs such as Pi put their text on a child record.
      const child = latest(children.filter((r) => r.state === root.state && r.msg));
      if (child?.msg) out.message = child.msg;
    }
    return out;
  }

  // 4. Only child records: the highest-ranked, then the newest.
  let best: StatusRecord | undefined;
  for (const r of others) if (!best || rank(r.state) > rank(best.state) || (rank(r.state) === rank(best.state) && newer(r, best))) best = r;
  if (!best) return out;
  take(best, best.id ?? "root");
  if (best.kind) out.kind = best.kind;
  const msg = best.msg || best.title;
  if (msg) out.message = msg;
  return out;
}

/** "45s", "4m", "2h10m", "3d". */
export function ago(fromIso: string | undefined, now = Date.now()): string | undefined {
  if (!fromIso) return undefined;
  const t = Date.parse(fromIso);
  if (Number.isNaN(t)) return undefined;
  const s = Math.max(0, Math.round((now - t) / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 48) return m % 60 ? `${h}h${m % 60}m` : `${h}h`;
  return `${Math.floor(h / 24)}d`;
}

/** Cut text to about n characters, at a word boundary when one is near. */
export function preview(text: string | undefined, n = 200): string | undefined {
  if (text === undefined) return undefined;
  const flat = text.replace(/\s*\n\s*/g, " ⏎ ").replace(/\s+/g, " ").trim();
  if (flat.length <= n) return flat;
  const cut = flat.slice(0, n);
  const sp = cut.lastIndexOf(" ");
  return `${sp > n * 0.7 ? cut.slice(0, sp) : cut}…`;
}
