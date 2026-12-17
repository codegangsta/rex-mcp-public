import type { RexControl } from "./control.js";
import { errText } from "./pool.js";
import { matchById, shortId, type ActivityState, type PaneInfo, type PaneRef, type RexService, type SessionView } from "./service.js";

export const WAIT_STATES = ["idle", "working", "done", "blocked", "error"] as const;
export const DEFAULT_WAIT_STATES: ActivityState[] = ["done", "blocked", "error"];

/** How often a wait checks again without an event, in case one was missed. */
export let WAIT_RECHECK_MS = 30_000;
/** The most waits that may run at once. Each holds its own connection to a Rex server. */
export const MAX_CONCURRENT_WAITS = 16;

export function setWaitRecheckMs(ms: number) {
  WAIT_RECHECK_MS = ms;
}

let running = 0;

export type WaitOutcome = "already" | "changed" | "timeout" | "closed" | "launch_ended";

export interface WaitResult {
  outcome: WaitOutcome;
  /** One line for a reader, such as "still working after 300 s". */
  summary: string;
  state?: ActivityState;
  message?: string;
  waiting_for?: string;
  app?: string;
  updated_at?: string;
  attention?: string;
  launched?: string;
  process?: string;
  /** The final response, when the pane's agent reported one (the Claude Code hook). */
  response?: string;
  response_cut?: number;
  ask?: PaneInfo["ask"];
  activity?: string;
  background?: PaneInfo["background"];
  waited_seconds: number;
  target: Record<string, string>;
  tail?: string;
}

/** wait_for_any: the first pane in the top-level fields, every pane that changed in panes. */
export interface WaitAnyResult extends WaitResult {
  panes?: WaitResult[];
}

interface BlockSignal {
  sessionId: string;
  type: string;
  blockId?: string;
  name?: string;
}

/** Pull the session, event type, block, and block event name out of a Rex event message. */
export function parseEvent(m: unknown): BlockSignal | undefined {
  const outer = (m as { payload?: { type?: string; payload?: any } })?.payload;
  if (!outer || outer.type !== "session_event") return undefined;
  const sessionId = outer.payload?.session_id;
  const ev = outer.payload?.event;
  if (typeof sessionId !== "string" || !ev || typeof ev.type !== "string") return undefined;
  const p = ev.payload ?? {};
  return { sessionId, type: ev.type, blockId: typeof p.block_id === "string" ? p.block_id : undefined, name: typeof p.name === "string" ? p.name : undefined };
}

/** A wake-up flag: poke() from an event handler, sleep() in the wait loop. */
class Waker {
  private dirty = false;
  private wake: (() => void) | undefined;

  poke() {
    this.dirty = true;
    this.wake?.();
  }

  async sleep(ms: number, signal?: AbortSignal): Promise<void> {
    if (this.dirty || signal?.aborted) return;
    await new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", done);
        this.wake = undefined;
        resolve();
      };
      const timer = setTimeout(done, Math.max(0, ms));
      signal?.addEventListener("abort", done, { once: true });
      this.wake = done;
    });
  }

  take(): boolean {
    const d = this.dirty;
    this.dirty = false;
    return d;
  }
}

async function withSubscription<T>(svc: RexService, server: string, fn: (sub: RexControl) => Promise<T>): Promise<T> {
  if (running >= MAX_CONCURRENT_WAITS) throw new Error(`too many waits at once (${MAX_CONCURRENT_WAITS}): let one finish first`);
  running++;
  let sub: RexControl | undefined;
  try {
    sub = await svc.pool.openExtra(server);
    return await fn(sub);
  } finally {
    running--;
    sub?.close();
  }
}

function clampSeconds(s: number | undefined, max: number): number {
  return Math.max(1, Math.min(s ?? max, max));
}

function elapsed(start: number): number {
  return Math.round((Date.now() - start) / 100) / 10;
}

function paneTarget(server: string, view: SessionView, d: { info: PaneInfo; tab?: number; tabLabel?: string }): Record<string, string> {
  const t: Record<string, string> = { server, session: view.label ?? "", session_id: view.session_id ?? "" };
  if (d.tab !== undefined) t.tab = String(d.tab);
  if (d.tabLabel) t.tab_label = d.tabLabel;
  t.pane = String(d.info.pane);
  if (d.info.label) t.pane_label = d.info.label;
  t.block_id = d.info.block_id;
  return t;
}

function fromInfo(info: PaneInfo): Partial<WaitResult> {
  const out: Partial<WaitResult> = { state: info.state };
  if (info.message) out.message = info.message;
  if (info.waiting_for) out.waiting_for = info.waiting_for;
  if (info.app) out.app = info.app;
  if (info.updated_at) out.updated_at = info.updated_at;
  if (info.attention) out.attention = info.attention;
  if (info.launched) out.launched = info.launched;
  if (info.process) out.process = info.process;
  if (info.response !== undefined) out.response = info.response;
  if (info.response_cut) out.response_cut = info.response_cut;
  if (info.ask) out.ask = info.ask;
  if (info.activity && info.state === "working") out.activity = info.activity;
  if (info.background?.length) out.background = info.background;
  return out;
}

/**
 * Add the pane's last lines. With lines left out, a pane that reported its final response gets
 * none, since the response says more than the screen.
 */
async function addTail(svc: RexService, conn: RexControl, sessionId: string, blockId: string, lines: number | undefined, res: WaitResult): Promise<WaitResult> {
  if (lines === undefined) lines = res.response !== undefined && res.state === "done" ? 0 : 20;
  if (lines <= 0) return res;
  try {
    res.tail = await svc.tail(conn, sessionId, blockId, lines);
  } catch (e) {
    res.tail = `(cannot read the pane: ${errText(e)})`;
  }
  return res;
}

export interface WaitOptions {
  states?: ActivityState[];
  timeoutSeconds?: number;
  maxSeconds: number;
  /** Ignore the state the pane is in now, and wait for a new status report. */
  requireChange?: boolean;
  lines?: number;
  signal?: AbortSignal;
}

/**
 * Wait until one pane reports one of the states. Returns at once if it is already in one,
 * unless requireChange is set. A timeout is a normal result, not an error.
 */
export async function waitForStatus(svc: RexService, ref: PaneRef, opts: WaitOptions): Promise<WaitResult> {
  const states = opts.states?.length ? opts.states : DEFAULT_WAIT_STATES;
  const timeoutMs = clampSeconds(opts.timeoutSeconds, opts.maxSeconds) * 1000;
  const lines = opts.lines === undefined ? undefined : Math.max(0, Math.min(opts.lines, 500));
  const r = await svc.resolve(ref, "pane");
  const blockId = r.blockId!;
  const sessionId = r.sessionId;
  const start = Date.now();

  return withSubscription(svc, ref.server, async (sub) => {
    const waker = new Waker();
    let lost: Error | undefined;
    sub.on("event", (m) => {
      const e = parseEvent(m);
      if (!e || e.sessionId !== sessionId) return;
      if (e.blockId === blockId || e.type === "window_closed" || e.type === "session_destroyed") waker.poke();
    });
    sub.on("close", (err: Error) => {
      lost = err;
      waker.poke();
    });
    await sub.call("session.attach", { session_id: sessionId });

    const look = async () => {
      let view: SessionView;
      try {
        view = await r.conn.call<SessionView>("session.view", { session_id: sessionId });
      } catch {
        return undefined;
      }
      const d = await settle(await svc.describePane(r.conn, view, blockId), () => svc.describePane(r.conn, view, blockId));
      return d && { view, d };
    };
    const finish = (outcome: WaitOutcome, summary: string, seen: { view: SessionView; d: { info: PaneInfo; tab?: number; tabLabel?: string } }) =>
      addTail(svc, r.conn, sessionId, blockId, lines, {
        outcome,
        summary,
        ...fromInfo(seen.d.info),
        waited_seconds: elapsed(start),
        target: paneTarget(ref.server, seen.view, seen.d),
      });
    const closed = (): WaitResult => ({
      outcome: "closed",
      summary: "the pane closed",
      waited_seconds: elapsed(start),
      target: { server: ref.server, session: r.view.label ?? "", session_id: sessionId, block_id: blockId },
    });

    let seen = await look();
    if (!seen) return closed();
    if (!opts.requireChange && states.includes(seen.d.info.state)) return finish("already", `already ${seen.d.info.state}`, seen);
    if (seen.d.info.attention === "launch_ended") return finish("launch_ended", "the launched command is no longer running", seen);

    // With requireChange, only a report newer than the one the pane showed at the start counts.
    const baseline = seen.d.info.updated_at;
    const deadline = start + timeoutMs;
    for (;;) {
      const left = deadline - Date.now();
      if (left <= 0) return finish("timeout", `still ${seen.d.info.state} after ${Math.round(timeoutMs / 1000)} s`, seen);
      // A launch whose grace period ends during the wait gets a look then, since no event may follow.
      const grace = svc.launchGraceLeft(blockId);
      await waker.sleep(Math.min(left, WAIT_RECHECK_MS, grace > 0 ? grace + 50 : Infinity), opts.signal);
      if (opts.signal?.aborted) throw new Error("the wait was cancelled");
      if (lost) throw new Error(`lost the event stream from server "${ref.server}": ${errText(lost)}`);
      waker.take();
      const now = await look();
      if (!now) return closed();
      seen = now;
      if (states.includes(seen.d.info.state) && (!opts.requireChange || seen.d.info.updated_at !== baseline)) {
        return finish("changed", `now ${seen.d.info.state}`, seen);
      }
      if (seen.d.info.attention === "launch_ended") return finish("launch_ended", "the launched command is no longer running", seen);
    }
  });
}

export interface WaitAnyOptions extends Omit<WaitOptions, "requireChange"> {
  /** Return at once with a pane that is already in one of the states. */
  includeCurrent?: boolean;
  /** Panes to leave out, by short id or block id. */
  ignore?: string[];
}

/** After the first pane changes, how long wait_for_any keeps collecting others that change with it. */
export let WAIT_ANY_GATHER_MS = 400;
export function setWaitAnyGatherMs(ms: number) {
  WAIT_ANY_GATHER_MS = ms;
}
/** How long to wait for the hook's report after Claude Code's own, and how many times. */
export let SETTLE_MS = 400;
export function setSettleMs(ms: number) {
  SETTLE_MS = ms;
}
const SETTLE_TRIES = 3;

/** Look at a pane again while the hook's report for its change is still on its way. */
async function settle<T extends { info: PaneInfo } | undefined>(d: T, again: () => Promise<T>): Promise<T> {
  for (let i = 0; i < SETTLE_TRIES && d?.info.pending; i++) {
    await new Promise((r) => setTimeout(r, SETTLE_MS));
    const next = await again();
    if (!next) return d;
    d = next;
  }
  return d;
}

/** Clock skew allowed between the Rex server's updated_at and this process. */
const SKEW_MS = 2000;

/**
 * Wait until any pane in a session, or on the whole server, reports one of the states.
 * Only status reports that arrive during the wait count, unless includeCurrent is set.
 */
export async function waitForAny(svc: RexService, scope: { server: string; session?: string }, opts: WaitAnyOptions): Promise<WaitAnyResult> {
  const states = opts.states?.length ? opts.states : DEFAULT_WAIT_STATES;
  const timeoutMs = clampSeconds(opts.timeoutSeconds, opts.maxSeconds) * 1000;
  const lines = opts.lines === undefined ? undefined : Math.max(0, Math.min(opts.lines, 500));
  const ignore = opts.ignore ?? [];
  const ignored = (blockId: string) => ignore.some((ref) => matchById(blockId, ref));
  const conn = await svc.pool.get(scope.server);
  const onlySession = scope.session ? (await svc.resolve({ server: scope.server, session: scope.session }, "session")).sessionId : undefined;
  const start = Date.now();

  return withSubscription(svc, scope.server, async (sub) => {
    const waker = new Waker();
    const queue = new Map<string, { sessionId: string; blockId: string }>();
    let lost: Error | undefined;
    sub.on("event", (m) => {
      const e = parseEvent(m);
      if (!e || e.type !== "block_event" || !e.blockId) return;
      if (onlySession && e.sessionId !== onlySession) return;
      if (ignored(e.blockId)) return;
      // Status reports wake every wait. A process change matters only for a pane that rex-mcp launched a command in.
      if (e.name === "program_status_changed" || e.name === "program_status_removed" || (e.name === "process_changed" && svc.launchOf(e.blockId))) {
        queue.set(e.blockId, { sessionId: e.sessionId, blockId: e.blockId });
        waker.poke();
      }
    });
    sub.on("close", (err: Error) => {
      lost = err;
      waker.poke();
    });
    if (onlySession) await sub.call("session.attach", { session_id: onlySession });
    else await sub.call("session.attach_all", { event_scope: "all" });

    const result = async (outcome: WaitOutcome, view: SessionView, d: { info: PaneInfo; tab?: number; tabLabel?: string }): Promise<WaitResult> => {
      const where = `${view.label ?? shortId(view.session_id ?? "")} tab ${d.tab ?? "?"} pane ${d.info.pane}`;
      const summary = outcome === "launch_ended" ? `${where}: the launched command is no longer running` : `${where} is ${outcome === "already" ? "already" : "now"} ${d.info.state}`;
      return addTail(svc, conn, view.session_id!, d.info.block_id, lines, {
        outcome,
        summary,
        ...fromInfo(d.info),
        waited_seconds: elapsed(start),
        target: paneTarget(scope.server, view, d),
      });
    };
    const combine = (found: WaitResult[]): WaitAnyResult => {
      const first = found[0]!;
      if (found.length === 1) return first;
      for (const f of found) f.waited_seconds = elapsed(start);
      return { ...first, summary: `${found.length} panes: ${found.map((f) => f.summary).join("; ")}`, panes: found };
    };

    if (opts.includeCurrent) {
      const [ov] = await svc.overview({ server: scope.server, session: scope.session, activityOnly: true });
      if (ov && !ov.online) throw new Error(`server "${scope.server}" is offline: ${ov.error ?? "unknown error"}`);
      const found: WaitResult[] = [];
      for (const s of ov?.sessions ?? []) {
        let view: SessionView | undefined;
        for (const t of s.tabs) {
          for (const p of t.panes) {
            if (ignored(p.block_id) || !states.includes(p.state)) continue;
            view ??= await conn.call<SessionView>("session.view", { session_id: s.session_id });
            found.push(await result("already", view, { info: p, tab: t.tab, tabLabel: t.label }));
          }
        }
      }
      if (found.length) return combine(found);
    }

    const timers = new Set<NodeJS.Timeout>();
    const found = new Map<string, WaitResult>();
    // A pane already in a wanted state counts only for a report newer than the wait, so that a
    // background job's report on a pane that was done before does not end the wait.
    const fresh = (info: PaneInfo) => !info.updated_at || Date.parse(info.updated_at) >= start - SKEW_MS;
    try {
      const deadline = start + timeoutMs;
      let gatherUntil: number | undefined;
      for (;;) {
        const end = gatherUntil ?? deadline;
        const left = end - Date.now();
        if (left <= 0) {
          if (found.size) return combine([...found.values()]);
          return {
            outcome: "timeout",
            summary: `no pane reported ${states.join(", ")} in ${Math.round(timeoutMs / 1000)} s`,
            waited_seconds: elapsed(start),
            target: onlySession ? { server: scope.server, session_id: onlySession } : { server: scope.server },
          } satisfies WaitResult;
        }
        await waker.sleep(left, opts.signal);
        if (opts.signal?.aborted) throw new Error("the wait was cancelled");
        if (lost) {
          if (found.size) return combine([...found.values()]);
          throw new Error(`lost the event stream from server "${scope.server}": ${errText(lost)}`);
        }
        waker.take();
        const batch = [...queue.values()];
        queue.clear();
        for (const { sessionId, blockId } of batch) {
          let view: SessionView;
          try {
            view = await conn.call<SessionView>("session.view", { session_id: sessionId });
          } catch {
            continue;
          }
          const d = await settle(await svc.describePane(conn, view, blockId), () => svc.describePane(conn, view, blockId));
          if (!d) continue;
          if (states.includes(d.info.state) && fresh(d.info)) found.set(blockId, await result("changed", view, d));
          else if (d.info.attention === "launch_ended") found.set(blockId, await result("launch_ended", view, d));
          else {
            found.delete(blockId);
            // A launched command that ends during its grace period sends no later event: look again after it.
            const grace = svc.launchGraceLeft(blockId);
            if (grace > 0) {
              const t = setTimeout(() => {
                timers.delete(t);
                queue.set(blockId, { sessionId, blockId });
                waker.poke();
              }, grace + 50);
              timers.add(t);
            }
          }
        }
        if (found.size && gatherUntil === undefined) gatherUntil = Math.min(deadline, Date.now() + WAIT_ANY_GATHER_MS);
      }
    } finally {
      for (const t of timers) clearTimeout(t);
    }
  });
}
