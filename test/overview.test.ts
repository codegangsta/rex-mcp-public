import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { setTimeout as sleep } from "node:timers/promises";
import { ServerPool } from "../src/rex/pool.js";
import { RexService } from "../src/rex/service.js";
import { setSettleMs, setWaitAnyGatherMs, waitForAny, waitForStatus } from "../src/rex/wait.js";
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
  setWaitAnyGatherMs(150);
  setSettleMs(100);
});
afterEach(() => {
  pool.close();
});

const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
const LONG = "CONCLUSION: all green. " + "detail ".repeat(100);

function seed() {
  return fake.addSession({
    id: "11111111-1111-4111-8111-aaaaaabbbbbb",
    label: "work",
    windows: [
      {
        id: "22222222-2222-4222-8222-00000000d0e1",
        label: "finished",
        blocks: [
          {
            argv0: "claude",
            cwd: "/very/long/path/that/should/not/show",
            records: [
              { state: "working", app: "claude-code", msg: "1 shell still running", updated_at: ago(60_000) },
              { id: "bgshell", state: "working", app: "claude-code", title: "npm run watch", updated_at: ago(120_000) },
              { id: "turn", state: "done", app: "claude-code", msg: LONG.replace(/\. /, ".␤"), title: "bg 1: npm run watch", updated_at: ago(60_000) },
            ],
          },
        ],
      },
      {
        id: "22222222-2222-4222-8222-0000000a5c00",
        label: "asking",
        blocks: [
          {
            records: [
              { state: "blocked", kind: "question", app: "claude-code", msg: "answer: DB? (Postgres · SQLite)", updated_at: ago(5000) },
              { id: "turn", state: "working", app: "claude-code", updated_at: ago(9000) },
              { id: "turn/act", state: "working", app: "claude-code", msg: "[question] Which DB?␤• Postgres␤• SQLite", updated_at: ago(5000) },
            ],
          },
        ],
      },
      {
        id: "22222222-2222-4222-8222-000000057a1e",
        label: "hung",
        blocks: [
          {
            records: [
              { state: "working", app: "claude-code", updated_at: ago(30 * 60_000) },
              { id: "turn", state: "working", app: "claude-code", updated_at: ago(30 * 60_000) },
              { id: "turn/act", state: "working", app: "claude-code", msg: "Bash: Run the full test suite", updated_at: ago(12 * 60_000) },
            ],
          },
          { label: "logs", argv0: "-zsh" },
        ],
      },
      { id: "22222222-2222-4222-8222-0000005e11a0", label: "shell", blocks: [{ argv0: "-zsh" }] },
    ],
  });
}

describe("compact overview", () => {
  it("gives one short line per tab with what an assistant needs", async () => {
    seed();
    const text = await svc.compactOverview({ server: "fake" });
    const ov = JSON.parse(text);
    const tabs = ov.servers[0].sessions[0].tabs;
    expect(ov.servers[0].counts).toEqual({ idle: 2, done: 1, working: 1, blocked: 1 });
    expect(tabs[0]).toMatchObject({ tab: 1, id: "00d0e1", label: "finished", state: "done", for: "1m", app: "claude" });
    expect(tabs[0].response.startsWith("CONCLUSION: all green. ⏎ detail")).toBe(true);
    expect(tabs[0].response.length).toBeLessThanOrEqual(201);
    expect(tabs[0].bg).toEqual(["npm run watch (2m)"]);
    expect(tabs[1]).toMatchObject({ state: "blocked", ask: { kind: "question", text: "Which DB?", options: ["Postgres", "SQLite"] } });
    expect(tabs[2]).toMatchObject({ label: "hung", pane: 1, state: "working", for: "30m", doing: "Bash: Run the full test suite", quiet: "12m" });
    expect(tabs[3]).toEqual({ tab: 4, id: "5e11a0", label: "shell", state: "idle", proc: "zsh" });
    // Nothing long: no UUIDs, cwd, window ids.
    expect(text).not.toMatch(/11111111-|22222222-|\/very\/long|window:|block:/);
    // One tab per line.
    expect(text.split("\n").filter((l) => l.startsWith(' {"tab"'))).toHaveLength(4);
  });

  it("activity_only leaves out idle tabs", async () => {
    seed();
    const ov = JSON.parse(await svc.compactOverview({ server: "fake", activityOnly: true }));
    expect(ov.servers[0].sessions[0].tabs.map((t: { label: string }) => t.label)).toEqual(["finished", "asking", "hung"]);
  });

  it("since returns only the tabs that changed, and the ones that are gone", async () => {
    const s = seed();
    const first = JSON.parse(await svc.compactOverview({ server: "fake" }));
    const none = JSON.parse(await svc.compactOverview({ server: "fake", since: first.cursor }));
    expect(none.servers[0].sessions).toEqual([]);
    expect(none.cursor).not.toBe(first.cursor);

    // A background job's report and a new activity are not changes; a finished turn is.
    const [fin, ask] = [s.windows[0]!.blocks[0]!, s.windows[1]!.blocks[0]!];
    fake.setStatus(fin.block_id, { id: "bgshell", state: "working", app: "claude-code", title: "npm run watch" });
    fake.setStatus(ask.block_id, { id: "turn", state: "done", app: "claude-code", msg: "Postgres it is." });
    fake.setStatus(ask.block_id, { state: "done", app: "claude-code" });
    s.windows.pop();
    const changed = JSON.parse(await svc.compactOverview({ server: "fake", since: none.cursor }));
    const tabs = changed.servers[0].sessions[0].tabs;
    expect(tabs).toHaveLength(1);
    expect(tabs[0]).toMatchObject({ label: "asking", state: "done", response: "Postgres it is." });
    expect(changed.gone).toEqual(["work tab 5e11a0 (shell)"]);
  });

  it("an unknown cursor lists everything, with a note", async () => {
    seed();
    const ov = JSON.parse(await svc.compactOverview({ server: "fake", since: "nope.1" }));
    expect(ov.note).toMatch(/unknown/);
    expect(ov.servers[0].sessions[0].tabs).toHaveLength(4);
  });

  it("the compact form is several times smaller than the verbose tree", async () => {
    seed();
    const compact = await svc.compactOverview({ server: "fake" });
    const verbose = JSON.stringify(await svc.overview({ server: "fake" }), null, 1);
    expect(compact.length * 2).toBeLessThan(verbose.length);
  });
});

describe("lastResponse", () => {
  it("returns the whole response, decoded", async () => {
    seed();
    const r = await svc.lastResponse({ server: "fake", session: "work", tab: "finished" });
    expect(r.state).toBe("done");
    expect(r.response).toBe(LONG.replace(/\. /, ".\n"));
  });

  it("explains when there is none", async () => {
    seed();
    expect(await svc.lastResponse({ server: "fake", session: "work", tab: "asking" })).toMatchObject({ response: null, note: expect.stringMatching(/blocked/) });
    expect(await svc.lastResponse({ server: "fake", session: "work", tab: "shell" })).toMatchObject({ response: null, note: expect.stringMatching(/does not report/) });
  });
});

/** Wait until the wait under test has subscribed, so an event sent next reaches it. */
async function subscribed(sessionId: string) {
  for (let i = 0; i < 200; i++) {
    if (fake.blockSubscribers(sessionId) >= 1) return;
    await sleep(5);
  }
  throw new Error("the wait never subscribed");
}

describe("waits", () => {
  it("wait_for_status returns the final response and no screen lines", async () => {
    const s = seed();
    const ask = s.windows[1]!.blocks[0]!;
    ask.screen = "lots\nof\nscreen\n";
    const p = waitForStatus(svc, { server: "fake", session: "work", tab: 2 }, { maxSeconds: 5, states: ["done"] });
    await subscribed(s.session_id);
    fake.setStatus(ask.block_id, { id: "turn", state: "done", app: "claude-code", msg: "Picked␤Postgres" });
    fake.setStatus(ask.block_id, { state: "done", app: "claude-code" });
    const r = await p;
    // "already" when the report lands between the wait's subscribe and its first look.
    expect(["changed", "already"]).toContain(r.outcome);
    expect(r).toMatchObject({ state: "done", response: "Picked\nPostgres" });
    expect(r.tail).toBeUndefined();
  });

  it("wait_for_status waits for the hook's report that comes just after Claude Code's own", async () => {
    const s = seed();
    const ask = s.windows[1]!.blocks[0]!;
    const p = waitForStatus(svc, { server: "fake", session: "work", tab: 2 }, { maxSeconds: 5, states: ["done"] });
    await subscribed(s.session_id);
    fake.setStatus(ask.block_id, { state: "done", app: "claude-code" });
    await sleep(60);
    fake.setStatus(ask.block_id, { id: "turn", state: "done", app: "claude-code", msg: "late but here" });
    const r = await p;
    expect(r).toMatchObject({ state: "done", response: "late but here" });
  });

  it("wait_for_any picks up a question's options that the hook writes just after", async () => {
    const s = seed();
    const hung = s.windows[2]!.blocks[0]!;
    const p = waitForAny(svc, { server: "fake" }, { maxSeconds: 5, states: ["blocked"] });
    for (let i = 0; i < 200 && fake.blockSubscribers(s.session_id) < 1; i++) await sleep(5);
    fake.setStatus(hung.block_id, { state: "blocked", kind: "question", app: "claude-code", msg: "answer: Go? (Yes · No)" });
    await sleep(60);
    fake.setStatus(hung.block_id, { id: "turn/act", state: "working", app: "claude-code", msg: "[question] Go?␤• Yes␤• No" });
    const r = await p;
    expect(r.ask).toEqual({ kind: "question", text: "Go?", options: ["Yes", "No"] });
  });

  it("wait_for_status still gives lines when asked", async () => {
    const s = seed();
    s.windows[0]!.blocks[0]!.screen = "a\nb\n";
    const r = await waitForStatus(svc, { server: "fake", session: "work", tab: 1 }, { maxSeconds: 5, lines: 5 });
    expect(r).toMatchObject({ outcome: "already", state: "done", tail: "a\nb" });
    expect(r.response).toBeDefined();
  });

  it("wait_for_any returns every pane that changed together", async () => {
    const s = seed();
    const [ask, hung] = [s.windows[1]!.blocks[0]!, s.windows[2]!.blocks[0]!];
    const p = waitForAny(svc, { server: "fake" }, { maxSeconds: 5 });
    for (let i = 0; i < 200 && fake.blockSubscribers(s.session_id) < 1; i++) await sleep(5);
    fake.setStatus(ask.block_id, { id: "turn", state: "done", app: "claude-code", msg: "one" });
    fake.setStatus(ask.block_id, { state: "done", app: "claude-code" });
    await sleep(20);
    fake.setStatus(hung.block_id, { id: "turn", state: "error", app: "claude-code", msg: "server_error: overloaded" });
    const r = await p;
    expect(r.panes?.map((x) => [x.target.tab_label, x.state, x.response ?? x.message])).toEqual([
      ["asking", "done", "one"],
      ["hung", "error", "server_error: overloaded"],
    ]);
    expect(r.summary).toMatch(/^2 panes/);
    expect(r.target.tab_label).toBe("asking");
  });

  it("wait_for_any is not woken by a background job on a pane that was already done", async () => {
    const s = seed();
    const fin = s.windows[0]!.blocks[0]!;
    const r0 = Date.now();
    const p = waitForAny(svc, { server: "fake" }, { maxSeconds: 1 });
    for (let i = 0; i < 200 && fake.blockSubscribers(s.session_id) < 1; i++) await sleep(5);
    fake.setStatus(fin.block_id, { id: "bgshell", state: "working", app: "claude-code", title: "npm run watch" });
    fake.setStatus(fin.block_id, { state: "working", app: "claude-code", msg: "1 shell still running" });
    const r = await p;
    expect(r.outcome).toBe("timeout");
    expect(Date.now() - r0).toBeGreaterThanOrEqual(900);
  });

  it("wait_for_any with include_current returns every pane already there", async () => {
    seed();
    const r = await waitForAny(svc, { server: "fake" }, { maxSeconds: 5, includeCurrent: true });
    expect(r.outcome).toBe("already");
    expect(r.panes?.map((x) => x.state)).toEqual(["done", "blocked"]);
  });
});
