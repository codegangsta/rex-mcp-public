import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { setTimeout as sleep } from "node:timers/promises";
import { ServerPool } from "../src/rex/pool.js";
import { RexService, setLaunchGraceMs } from "../src/rex/service.js";
import { parseEvent, setWaitRecheckMs, waitForAny, waitForStatus } from "../src/rex/wait.js";
import { FakeRex } from "./fakeRex.js";

let fake: FakeRex;
let pool: ServerPool;
let svc: RexService;

beforeAll(async () => {
  fake = await FakeRex.start();
});

afterAll(async () => {
  await fake.stop();
});

beforeEach(() => {
  fake.reset();
  pool = new ServerPool({ servers: [{ name: "fake", endpoint: fake.endpoint }] });
  svc = new RexService(pool);
  setWaitRecheckMs(30_000);
  setLaunchGraceMs(5000);
});

afterEach(() => {
  pool.close();
});

const MAX = 300;

function seed() {
  const s = fake.addSession({
    label: "work",
    windows: [
      {
        label: "agents",
        blocks: [
          { label: "a", screen: "line1\nline2\nworking hard\n", records: [{ state: "working", app: "claude-code", msg: "thinking", updated_at: "2026-01-01T00:00:01Z" }] },
          { label: "b", records: [{ state: "done", app: "claude-code", msg: "finished earlier", updated_at: "2026-01-01T00:00:02Z" }] },
          { label: "sh" },
        ],
      },
    ],
  });
  const other = fake.addSession({ label: "other", windows: [{ label: "x", blocks: [{ label: "c", records: [{ state: "working", app: "pi", updated_at: "2026-01-01T00:00:03Z" }] }] }] });
  const [a, b, sh] = s.windows[0]!.blocks;
  return { s, other, a: a!, b: b!, sh: sh!, c: other.windows[0]!.blocks[0]! };
}

/** Wait until the wait under test has subscribed, so an event sent next reaches it. */
async function subscribed(sessionId: string, n = 1) {
  for (let i = 0; i < 200; i++) {
    if (fake.blockSubscribers(sessionId) >= n) return;
    await sleep(5);
  }
  throw new Error("the wait never subscribed");
}

/** Wait until no connection follows the session's block events, as after a wait closes its connection. */
async function unsubscribed(sessionId: string) {
  for (let i = 0; i < 200; i++) {
    if (fake.blockSubscribers(sessionId) === 0) return;
    await sleep(5);
  }
  throw new Error("the wait left its connection open");
}

describe("parseEvent", () => {
  it("reads a block event and ignores other messages", () => {
    const m = { type: "event", payload: { type: "session_event", payload: { session_id: "s1", event: { type: "block_event", payload: { block_id: "b1", name: "program_status_changed" } } } } };
    expect(parseEvent(m)).toEqual({ sessionId: "s1", type: "block_event", blockId: "b1", name: "program_status_changed" });
    expect(parseEvent({ type: "event", payload: { type: "client_joined", payload: {} } })).toBeUndefined();
    expect(parseEvent(null)).toBeUndefined();
  });
});

describe("waitForStatus", () => {
  it("returns at once when the pane is already in a wanted state", async () => {
    seed();
    const r = await waitForStatus(svc, { server: "fake", session: "work", pane: "b" }, { maxSeconds: MAX });
    expect(r).toMatchObject({ outcome: "already", state: "done", message: "finished earlier", summary: "already done" });
    expect(r.target).toMatchObject({ server: "fake", session: "work", tab: "1", pane: "2", pane_label: "b" });
    await unsubscribed(fake.session("work").session_id);
  });

  it("returns on the transition with the new state, message and tail", async () => {
    const { s, a } = seed();
    const p = waitForStatus(svc, { server: "fake", session: "work", pane: 1 }, { maxSeconds: MAX, lines: 2 });
    await subscribed(s.session_id);
    fake.setStatus(a.block_id, { state: "blocked", kind: "permission", app: "claude-code", msg: "answer: Run tests? (Yes · No)" });
    const r = await p;
    expect(r).toMatchObject({ outcome: "changed", state: "blocked", waiting_for: "permission", message: "answer: Run tests? (Yes · No)", tail: "line2\nworking hard" });
    expect(r.waited_seconds).toBeGreaterThanOrEqual(0);
  });

  it("closes its own connection and leaves the shared one alone", async () => {
    const { s, a } = seed();
    await svc.overview();
    const before = fake.connectionCount;
    const p = waitForStatus(svc, { server: "fake", session: "work", pane: 1 }, { maxSeconds: MAX });
    await subscribed(s.session_id);
    expect(fake.connectionCount).toBe(before + 1);
    fake.setStatus(a.block_id, { state: "done" });
    await p;
    await unsubscribed(s.session_id);
    // The shared connection still works.
    const [ov] = await svc.overview();
    expect(ov!.online).toBe(true);
  });

  it("keeps waiting through states it does not want", async () => {
    const { s, a } = seed();
    const p = waitForStatus(svc, { server: "fake", session: "work", pane: 1 }, { maxSeconds: MAX, states: ["error"] });
    await subscribed(s.session_id);
    fake.setStatus(a.block_id, { state: "done" });
    await sleep(30);
    fake.setStatus(a.block_id, { state: "error", msg: "crashed" });
    expect(await p).toMatchObject({ outcome: "changed", state: "error", message: "crashed" });
  });

  it("judges the pane by all its records, not by the record in the event", async () => {
    const { s, a } = seed();
    const p = waitForStatus(svc, { server: "fake", session: "work", pane: 1 }, { maxSeconds: MAX, states: ["done"], lines: 0 });
    await subscribed(s.session_id);
    // A child record reports done, but the root record still says working, which ranks higher.
    fake.setStatus(a.block_id, { id: "sub", state: "done" });
    const early = await Promise.race([p.then(() => "returned"), sleep(80).then(() => "waiting")]);
    expect(early).toBe("waiting");
    fake.setStatus(a.block_id, { state: "done", msg: "all done" });
    expect(await p).toMatchObject({ outcome: "changed", state: "done" });
  });

  it("with require_change, ignores the current state until a new report", async () => {
    const { s, b } = seed();
    setWaitRecheckMs(20);
    const p = waitForStatus(svc, { server: "fake", session: "work", pane: "b" }, { maxSeconds: MAX, requireChange: true, lines: 0 });
    await subscribed(s.session_id);
    // Rechecks without a new report must not count the old done.
    const early = await Promise.race([p.then(() => "returned"), sleep(120).then(() => "waiting")]);
    expect(early).toBe("waiting");
    fake.setStatus(b.block_id, { state: "working" });
    await sleep(30);
    fake.setStatus(b.block_id, { state: "done", msg: "second run" });
    expect(await p).toMatchObject({ outcome: "changed", state: "done", message: "second run" });
  });

  it("times out without an error and says it is still in its state", async () => {
    seed();
    const r = await waitForStatus(svc, { server: "fake", session: "work", pane: 1 }, { maxSeconds: MAX, timeoutSeconds: 1, lines: 1 });
    expect(r).toMatchObject({ outcome: "timeout", state: "working", summary: "still working after 1 s", tail: "working hard" });
  });

  it("caps the timeout at the maximum", async () => {
    seed();
    const t0 = Date.now();
    const r = await waitForStatus(svc, { server: "fake", session: "work", pane: 1 }, { maxSeconds: 1, timeoutSeconds: 999 });
    expect(r.outcome).toBe("timeout");
    expect(Date.now() - t0).toBeLessThan(2500);
  });

  it("ignores reports from other panes", async () => {
    const { s, sh } = seed();
    const p = waitForStatus(svc, { server: "fake", session: "work", pane: 1 }, { maxSeconds: 1 });
    await subscribed(s.session_id);
    fake.setStatus(sh.block_id, { state: "done" });
    expect((await p).outcome).toBe("timeout");
  });

  it("returns closed when the pane closes", async () => {
    const { s } = seed();
    const p = waitForStatus(svc, { server: "fake", session: "work", pane: 1 }, { maxSeconds: MAX });
    await subscribed(s.session_id);
    await svc.closePane({ server: "fake", session: "work", pane: 1 });
    expect(await p).toMatchObject({ outcome: "closed", summary: "the pane closed" });
  });

  it("stops when the signal aborts", async () => {
    const { s } = seed();
    const ac = new AbortController();
    const p = waitForStatus(svc, { server: "fake", session: "work", pane: 1 }, { maxSeconds: MAX, signal: ac.signal });
    await subscribed(s.session_id);
    ac.abort();
    await expect(p).rejects.toThrow(/cancelled/);
    await unsubscribed(s.session_id);
  });

  it("fails when the event stream drops", async () => {
    const { s } = seed();
    const p = waitForStatus(svc, { server: "fake", session: "work", pane: 1 }, { maxSeconds: MAX });
    await subscribed(s.session_id);
    fake.dropConnections();
    await expect(p).rejects.toThrow(/lost the event stream/);
  });

  it("returns launch_ended when a command that rex-mcp launched exits", async () => {
    const { s } = seed();
    setLaunchGraceMs(0);
    const tab = await svc.createTab({ server: "fake", session: "work" }, { command: "claude", label: "agent" });
    fake.setForeground(tab.block_id, { name: "claude", pid: 200 });
    const p = waitForStatus(svc, { server: "fake", session: "work", tab: tab.tab! }, { maxSeconds: MAX, lines: 0 });
    await subscribed(s.session_id);
    fake.setForeground(tab.block_id, { name: "zsh", pid: 100 });
    const r = await p;
    expect(r).toMatchObject({ outcome: "launch_ended", state: "idle", attention: "launch_ended", launched: "claude" });
    expect(r.message).toMatch(/no longer running/);
  });
});

describe("a launch that ends during its grace period", () => {
  it("wait_for_status looks again when the grace period ends", async () => {
    seed();
    setLaunchGraceMs(400);
    // The command exits at once: the shell (pid 100) never leaves the foreground, and no event follows.
    const tab = await svc.createTab({ server: "fake", session: "work" }, { command: "claude" });
    const t0 = Date.now();
    const r = await waitForStatus(svc, { server: "fake", session: "work", tab: tab.tab! }, { maxSeconds: 5, lines: 0 });
    expect(r).toMatchObject({ outcome: "launch_ended", launched: "claude" });
    expect(Date.now() - t0).toBeLessThan(2000);
  });

  it("wait_for_any looks again when the grace period ends", async () => {
    const { s } = seed();
    setLaunchGraceMs(400);
    const tab = await svc.createTab({ server: "fake", session: "work" }, { command: "claude" });
    const p = waitForAny(svc, { server: "fake", session: "work" }, { maxSeconds: 5, lines: 0 });
    await subscribed(s.session_id);
    // The exit arrives while the launch is still in its grace period.
    fake.setForeground(tab.block_id, { name: "zsh", pid: 100 });
    expect(await p).toMatchObject({ outcome: "launch_ended", launched: "claude" });
  });

  it("compares with the shell pid from before the launch, not the pane's login program", async () => {
    seed();
    setLaunchGraceMs(0);
    const tab = await svc.createTab({ server: "fake", session: "work" }, { command: "claude", label: "agent" });
    const call = fake.blockCalls("process").find((c) => c.payload.block_id === tab.block_id);
    expect(call).toBeDefined();
    const [ov] = await svc.overview();
    const pane = ov!.sessions!.find((x) => x.label === "work")!.tabs.find((t) => t.label === "agent")!.panes[0]!;
    expect(pane.attention).toBe("launch_ended");
  });
});

describe("waitForAny", () => {
  it("returns the first pane in the session that reaches a wanted state", async () => {
    const { s, a } = seed();
    const p = waitForAny(svc, { server: "fake", session: "work" }, { maxSeconds: MAX, lines: 1 });
    await subscribed(s.session_id);
    fake.setStatus(a.block_id, { state: "done", msg: "ok" });
    const r = await p;
    expect(r).toMatchObject({ outcome: "changed", state: "done", message: "ok", tail: "working hard" });
    expect(r.target).toMatchObject({ session: "work", tab: "1", pane: "1", pane_label: "a", block_id: a.block_id });
    expect(r.summary).toBe("work tab 1 pane 1 is now done");
  });

  it("does not return for a pane that already sits at done, unless include_current", async () => {
    seed();
    const r = await waitForAny(svc, { server: "fake", session: "work" }, { maxSeconds: 1 });
    expect(r).toMatchObject({ outcome: "timeout" });
    const now = await waitForAny(svc, { server: "fake", session: "work" }, { maxSeconds: MAX, includeCurrent: true });
    expect(now).toMatchObject({ outcome: "already", state: "done" });
    expect(now.target.pane_label).toBe("b");
  });

  it("follows the whole server without a session", async () => {
    const { other, c } = seed();
    const p = waitForAny(svc, { server: "fake" }, { maxSeconds: MAX, states: ["blocked"] });
    await subscribed(other.session_id);
    fake.setStatus(c.block_id, { state: "blocked", kind: "question", msg: "pick one" });
    const r = await p;
    expect(r).toMatchObject({ outcome: "changed", state: "blocked", waiting_for: "question" });
    expect(r.target).toMatchObject({ session: "other", pane_label: "c" });
  });

  it("ignores other sessions when given one", async () => {
    const { s, c } = seed();
    const p = waitForAny(svc, { server: "fake", session: "work" }, { maxSeconds: 1 });
    await subscribed(s.session_id);
    fake.setStatus(c.block_id, { state: "done" });
    expect((await p).outcome).toBe("timeout");
  });

  it("skips ignored panes and unwanted states", async () => {
    const { s, a, b } = seed();
    const p = waitForAny(svc, { server: "fake", session: "work" }, { maxSeconds: MAX, ignore: [a.block_id], states: ["error"] });
    await subscribed(s.session_id);
    fake.setStatus(a.block_id, { state: "error" });
    fake.setStatus(b.block_id, { state: "working" });
    await sleep(30);
    fake.setStatus(b.block_id, { state: "error", msg: "boom" });
    expect(await p).toMatchObject({ outcome: "changed", state: "error", message: "boom", target: { pane_label: "b" } });
  });

  it("reports a launched command that ended", async () => {
    const { s } = seed();
    setLaunchGraceMs(0);
    const tab = await svc.createTab({ server: "fake", session: "work" }, { command: "claude" });
    fake.setForeground(tab.block_id, { name: "claude", pid: 200 });
    const p = waitForAny(svc, { server: "fake", session: "work" }, { maxSeconds: MAX, lines: 0 });
    await subscribed(s.session_id);
    fake.setForeground(tab.block_id, { name: "zsh", pid: 100 });
    expect(await p).toMatchObject({ outcome: "launch_ended", launched: "claude" });
  });
});

describe("launch tracking in the overview", () => {
  it("flags a pane whose launched command ended, and keeps it with activity_only", async () => {
    seed();
    setLaunchGraceMs(0);
    const tab = await svc.createTab({ server: "fake", session: "work" }, { command: "claude", label: "agent" });
    let [ov] = await svc.overview({ activityOnly: true });
    let pane = ov!.sessions!.find((x) => x.label === "work")!.tabs.find((t) => t.label === "agent")?.panes[0];
    expect(pane).toMatchObject({ launched: "claude", attention: "launch_ended", state: "idle" });
    expect(pane!.message).toMatch(/"claude" is no longer running/);

    fake.setForeground(tab.block_id, { name: "claude", pid: 200 });
    [ov] = await svc.overview({ activityOnly: true });
    pane = ov!.sessions!.find((x) => x.label === "work")!.tabs.find((t) => t.label === "agent")?.panes[0];
    expect(pane).toBeUndefined();
  });

  it("does not flag a launch during the grace period", async () => {
    seed();
    const tab = await svc.createTab({ server: "fake", session: "work" }, { command: "claude", label: "agent" });
    const [ov] = await svc.overview();
    const pane = ov!.sessions!.find((x) => x.label === "work")!.tabs.find((t) => t.label === "agent")!.panes[0]!;
    expect(pane.block_id).toBe(tab.block_id);
    expect(pane.launched).toBe("claude");
    expect(pane.attention).toBeUndefined();
  });

  it("does not replace a status message the program reported", async () => {
    seed();
    setLaunchGraceMs(0);
    const tab = await svc.createTab({ server: "fake", session: "work" }, { command: "claude", label: "agent" });
    fake.setStatus(tab.block_id, { state: "done", msg: "bye" });
    const [ov] = await svc.overview();
    const pane = ov!.sessions!.find((x) => x.label === "work")!.tabs.find((t) => t.label === "agent")!.panes[0]!;
    expect(pane).toMatchObject({ state: "done", message: "bye", attention: "launch_ended" });
  });
});

describe("readScrollback", () => {
  it("returns the whole buffer from the first line", async () => {
    fake.addSession({ label: "log", windows: [{ blocks: [{ screen: "one\ntwo\nthree\n\n\n" }] }] });
    const r = await svc.readScrollback({ server: "fake", session: "log" });
    expect(r).toMatchObject({ text: "one\ntwo\nthree", start_line: 1, end_line: 3, total_lines: 3 });
    expect(r.next_start_line).toBeUndefined();
  });

  it("pages by bytes and continues at next_start_line", async () => {
    const lines = Array.from({ length: 1000 }, (_, i) => `line-${String(i + 1).padStart(4, "0")}`);
    fake.addSession({ label: "log", windows: [{ blocks: [{ screen: lines.join("\n") }] }] });
    const p1 = await svc.readScrollback({ server: "fake", session: "log" }, { maxBytes: 1024 });
    expect(p1.start_line).toBe(1);
    expect(Buffer.byteLength(p1.text)).toBeLessThanOrEqual(1024);
    expect(p1.next_start_line).toBe(p1.end_line + 1);
    const p2 = await svc.readScrollback({ server: "fake", session: "log" }, { maxBytes: 1024, startLine: p1.next_start_line });
    expect(p2.text.split("\n")[0]).toBe(lines[p1.end_line]);
    let start = 1;
    const seen: string[] = [];
    for (let i = 0; i < 100 && start; i++) {
      const p = await svc.readScrollback({ server: "fake", session: "log" }, { maxBytes: 1024, startLine: start });
      seen.push(...p.text.split("\n"));
      start = p.next_start_line ?? 0;
    }
    expect(seen).toEqual(lines);
  });

  it("reads all of a buffer that is too large for one reply, not only its tail", async () => {
    const count = 70000;
    const lines = Array.from({ length: count }, (_, i) => `r${String(i).padStart(7, "0")}`);
    fake.addSession({ label: "huge", windows: [{ blocks: [{ screen: lines.join("\n") + "\n", tooLargeAbove: 5, headBytes: 10 }] }] });
    const r = await svc.readScrollback({ server: "fake", session: "huge" }, { maxBytes: 1_000_000 });
    expect(r.total_lines).toBe(count);
    expect(r.text.split("\n")[0]).toBe("r0000000");
    expect(fake.blockCalls("blob_read")[0]!.payload.args.offset).toBe(10);
  });
});
