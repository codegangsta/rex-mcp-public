import { describe, expect, it } from "vitest";
import { ago, decodeText, preview, rollup, type StatusRecord } from "../src/rex/status.js";

// Records as Rex reported them live for Claude Code 2.1.351 and 2.1.348 with the hook, Pi, and others.
const at = (s: number) => new Date(Date.UTC(2026, 11, 17, 1, 0, s)).toISOString();
const cc = (r: Partial<StatusRecord> & { state: string }, s: number): StatusRecord => ({ app: "claude-code", effective_app: "claude-code", updated_at: at(s), ...r });

describe("rollup with the Claude Code hook", () => {
  it("a normal finish: done with the response", () => {
    const st = rollup([cc({ state: "done" }, 10), cc({ id: "turn", state: "done", msg: "alpha␤beta 🎉␤gamma" }, 11)])!;
    expect(st).toMatchObject({ state: "done", source: "turn", response: "alpha\nbeta 🎉\ngamma", hook: true, since: at(11) });
    expect(st.background).toBeUndefined();
  });

  it("done with a background shell: the root still says working, the shell is listed apart", () => {
    const st = rollup([
      cc({ state: "working", msg: "1 shell still running" }, 18),
      cc({ id: "b92hzliff", state: "working", title: "Sleep 45 seconds then echo slept" }, 17),
      cc({ id: "turn", state: "done", msg: "started", title: "bg 1: Sleep 45 seconds then echo slept" }, 18),
    ])!;
    expect(st.state).toBe("done");
    expect(st.response).toBe("started");
    expect(st.message).toBeUndefined();
    expect(st.background).toEqual([{ name: "Sleep 45 seconds then echo slept", since: at(17) }]);
    expect(st.backgroundNote).toBeUndefined();
  });

  it("2.1.348 style: root done, a background child working, no turn record yet", () => {
    const st = rollup([cc({ state: "done" }, 30), cc({ id: "bus2nv2st", state: "working", title: "Wait for CI" }, 20)])!;
    expect(st.state).toBe("done");
    expect(st.message).toBeUndefined();
    expect(st.background?.map((b) => b.name)).toEqual(["Wait for CI"]);
  });

  it("working: the activity from turn/act, the state duration from turn", () => {
    const st = rollup([cc({ state: "working" }, 1), cc({ id: "turn", state: "working" }, 1), cc({ id: "turn/act", state: "working", msg: "Bash: Run the unit tests" }, 40)])!;
    expect(st).toMatchObject({ state: "working", since: at(1), activity: "Bash: Run the unit tests", activitySince: at(40), message: "Bash: Run the unit tests" });
  });

  it("a question: blocked, with the text and options from the hook", () => {
    const st = rollup([
      cc({ state: "blocked", kind: "question", msg: "answer: Which color? (Red · Blue)" }, 30),
      cc({ id: "turn", state: "working" }, 29),
      cc({ id: "turn/act", state: "working", msg: "[question] Which color?␤• Red␤• Blue" }, 30),
    ])!;
    expect(st).toMatchObject({ state: "blocked", kind: "question", ask: { kind: "question", text: "Which color?", options: ["Red", "Blue"] } });
  });

  it("a permission prompt: blocked, with Claude Code's own text", () => {
    const st = rollup([
      cc({ state: "blocked", kind: "permission", msg: "approve Bash: touch /tmp/x" }, 52),
      cc({ id: "turn", state: "working" }, 51),
      cc({ id: "turn/act", state: "working", msg: "Bash: Create test file" }, 52),
    ])!;
    expect(st).toMatchObject({ state: "blocked", kind: "permission", ask: { kind: "permission", text: "approve Bash: touch /tmp/x" } });
    expect(st.ask?.options).toBeUndefined();
  });

  it("a permission prompt does not take options from an older question", () => {
    const st = rollup([cc({ state: "blocked", kind: "permission", msg: "approve Bash: ls" }, 5), cc({ id: "turn/act", state: "working", msg: "[question] Old?␤• A" }, 4)])!;
    expect(st.ask).toEqual({ kind: "permission", text: "approve Bash: ls" });
  });

  it("an interrupt: idle with the reason", () => {
    const st = rollup([cc({ state: "idle" }, 9), cc({ id: "turn", state: "idle", msg: "interrupted (permission_denied)" }, 9)])!;
    expect(st).toMatchObject({ state: "idle", message: "interrupted (permission_denied)" });
  });

  it("an interrupt the hook missed: a newer idle root wins over a working turn", () => {
    const st = rollup([cc({ state: "idle" }, 20), cc({ id: "turn", state: "working" }, 10), cc({ id: "turn/act", state: "working", msg: "Bash: x" }, 11)])!;
    expect(st).toMatchObject({ state: "idle", source: "root" });
  });

  it("an older working root does not hide a finished turn", () => {
    const st = rollup([cc({ state: "working" }, 5), cc({ id: "turn", state: "done", msg: "ok" }, 9)])!;
    expect(st.state).toBe("done");
  });

  it("an API error", () => {
    const st = rollup([
      cc({ state: "error", msg: "There's an issue with the selected model" }, 33),
      cc({ id: "turn", state: "error", msg: "model_not_found: There's an issue with the selected model" }, 34),
    ])!;
    expect(st).toMatchObject({ state: "error", source: "turn", message: "model_not_found: There's an issue with the selected model" });
  });

  it("a cut response says how much was cut", () => {
    const st = rollup([cc({ id: "turn", state: "done", msg: "CONCLUSION: ok␤```js…[+1212 B]" }, 1)])!;
    expect(st.response).toBe("CONCLUSION: ok\n```js…[+1212 B]");
    expect(st.responseCut).toBe(1212);
  });

  it("an empty response is an empty string", () => {
    expect(rollup([cc({ id: "turn", state: "done" }, 1)])!.response).toBe("");
  });

  it("a subagent in the background is a background job while the turn works", () => {
    const st = rollup([
      cc({ state: "working" }, 22),
      cc({ id: "a03ed35a811a1f1ec", state: "working", title: "Reply with pong" }, 23),
      cc({ id: "turn", state: "working" }, 22),
      cc({ id: "turn/act", state: "working", msg: "Agent: general-purpose: Reply with pong" }, 23),
    ])!;
    expect(st).toMatchObject({ state: "working", activity: "Agent: general-purpose: Reply with pong", background: [{ name: "Reply with pong" }] });
  });
});

describe("rollup while the hook's report is on its way", () => {
  it("Claude Code's done before the hook's: done, pending", () => {
    const st = rollup([cc({ state: "done" }, 10), cc({ id: "turn", state: "working" }, 5), cc({ id: "turn/act", state: "working", msg: "Bash: x" }, 6)])!;
    expect(st).toMatchObject({ state: "done", source: "root", pending: true });
  });

  it("Claude Code's question before the hook's: blocked, pending", () => {
    const st = rollup([cc({ state: "blocked", kind: "question", msg: "answer: DB?" }, 10), cc({ id: "turn", state: "working" }, 5), cc({ id: "turn/act", state: "working", msg: "thinking" }, 6)])!;
    expect(st).toMatchObject({ state: "blocked", pending: true, ask: { kind: "question", text: "answer: DB?" } });
  });

  it("not pending once the hook has reported, nor without the hook", () => {
    expect(rollup([cc({ state: "done" }, 10), cc({ id: "turn", state: "done", msg: "ok" }, 11)])!.pending).toBeUndefined();
    expect(rollup([cc({ state: "blocked", kind: "permission", msg: "approve" }, 10), cc({ id: "turn", state: "working" }, 5)])!.pending).toBeUndefined();
    expect(rollup([cc({ state: "done" }, 10)])!.pending).toBeUndefined();
  });
});

describe("rollup without the hook", () => {
  it("Claude Code alone keeps its root's word, and a background title is never the message", () => {
    const st = rollup([cc({ state: "working", msg: "1 shell still running" }, 45), cc({ id: "x", state: "working", title: "Poll workflow" }, 44)])!;
    expect(st).toMatchObject({ state: "working", source: "root", message: "1 shell still running", background: [{ name: "Poll workflow" }] });
    expect(st.hook).toBeUndefined();
  });

  it("Pi: root done, the prompt on a child record is not shown as its answer", () => {
    const st = rollup([
      { state: "done", app: "pi", updated_at: at(19) },
      { id: "pi-prompt", state: "done", app: "pi", msg: "One thing I've been wanting", updated_at: at(18) },
    ])!;
    expect(st).toMatchObject({ state: "done", app: "pi" });
    expect(st.message).toBeUndefined();
    expect(st.response).toBeUndefined();
    expect(st.background).toBeUndefined();
  });

  it("a deploy with a blocked child: blocked anywhere wins", () => {
    const st = rollup([
      { state: "working", app: "deploy", msg: "rolling out", updated_at: at(1) },
      { id: "eu-west", state: "blocked", kind: "permission", effective_app: "deploy", msg: "approve drain", updated_at: at(2) },
    ])!;
    expect(st).toMatchObject({ state: "blocked", source: "eu-west", kind: "permission", app: "deploy", message: "approve drain" });
  });

  it("an error anywhere wins over a working root", () => {
    const st = rollup([{ state: "working", updated_at: at(1) }, { id: "test", state: "error", msg: "3 failed", updated_at: at(2) }])!;
    expect(st).toMatchObject({ state: "error", message: "3 failed" });
  });

  it("child records only: the highest-ranked", () => {
    const st = rollup([{ id: "a", state: "done", updated_at: at(1) }, { id: "b", state: "working", msg: "b", updated_at: at(1) }])!;
    expect(st).toMatchObject({ state: "working", message: "b" });
  });

  it("no records", () => {
    expect(rollup([])).toBeUndefined();
  });
});

describe("helpers", () => {
  it("ago", () => {
    const now = Date.parse(at(0));
    expect(ago(new Date(now - 45_000).toISOString(), now)).toBe("45s");
    expect(ago(new Date(now - 4 * 60_000).toISOString(), now)).toBe("4m");
    expect(ago(new Date(now - 130 * 60_000).toISOString(), now)).toBe("2h10m");
    expect(ago(new Date(now - 72 * 3600_000).toISOString(), now)).toBe("3d");
    expect(ago(undefined)).toBeUndefined();
  });

  it("preview", () => {
    expect(preview("a\n\nb  c")).toBe("a ⏎ b c");
    expect(preview("word ".repeat(100), 20)).toBe("word word word word…");
  });

  it("decodeText", () => {
    expect(decodeText("a␤b")).toEqual({ text: "a\nb" });
    expect(decodeText(undefined)).toBeUndefined();
  });
});
