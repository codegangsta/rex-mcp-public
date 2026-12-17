import { describe, expect, it } from "vitest";
// @ts-expect-error: a plain JavaScript hook, with no type declarations
import * as hook from "../hooks/claude-rex-status.mjs";

const { oneLine, fitBytes, report, reportsFor, activity, backgroundTitle, MAX_MSG_BYTES, MAX_ACT_BYTES, NEWLINE } = hook;

/** Decode the reports in a written sequence, as Rex would. */
function parse(seq: string) {
  const out: Record<string, string | undefined>[] = [];
  for (const m of seq.matchAll(/\x1b\]7501;([^\x1b]*)\x1b\\/g)) {
    const r: Record<string, string | undefined> = {};
    for (const pair of m[1]!.split(":")) {
      const [k, v] = pair.split("=", 2) as [string, string];
      r[k] = k === "msg" || k === "title" ? Buffer.from(pair.slice(k.length + 1), "base64").toString("utf8") : v;
    }
    out.push(r);
  }
  return out;
}

describe("oneLine", () => {
  it("turns line breaks into the visible mark and drops control characters", () => {
    expect(oneLine("a\r\nb\nc\rd\u2028e")).toBe(`a${NEWLINE}b${NEWLINE}c${NEWLINE}d${NEWLINE}e`);
    expect(oneLine("tab\there\u0007\u001b[31mred\u009b")).toBe("tab here[31mred");
    expect(oneLine(undefined)).toBe("");
  });
});

describe("fitBytes", () => {
  it("keeps short text as it is", () => {
    expect(fitBytes("hello", 10)).toBe("hello");
  });

  it("keeps the start, cuts at a character boundary, and says how much it cut", () => {
    const text = "CONCLUSION 🎉 " + "👩‍👩‍👧 é ".repeat(400);
    const out = fitBytes(text, MAX_MSG_BYTES);
    expect(Buffer.byteLength(out)).toBeLessThanOrEqual(MAX_MSG_BYTES);
    expect(out.startsWith("CONCLUSION 🎉 ")).toBe(true);
    const m = /…\[\+(\d+) B\]$/.exec(out)!;
    expect(m).not.toBeNull();
    const kept = out.slice(0, m.index);
    expect(Buffer.byteLength(kept) + Number(m[1])).toBe(Buffer.byteLength(text));
    // No broken character: the kept text is a prefix of the original, whole graphemes only.
    expect(text.startsWith(kept)).toBe(true);
    expect(kept.endsWith("\u200d")).toBe(false);
    expect(Buffer.from(kept, "utf8").toString("utf8")).toBe(kept);
  });

  it("fits exactly at the limit", () => {
    const text = "x".repeat(MAX_MSG_BYTES);
    expect(fitBytes(text, MAX_MSG_BYTES)).toBe(text);
    const over = fitBytes(text + "y", MAX_MSG_BYTES);
    expect(Buffer.byteLength(over)).toBeLessThanOrEqual(MAX_MSG_BYTES);
    expect(over).toMatch(/…\[\+\d+ B\]$/);
  });
});

describe("report", () => {
  it("never exceeds the protocol's limits", () => {
    const seq = report({ state: "done", id: "turn", msg: "🎉".repeat(5000), title: "t".repeat(500) });
    expect(Buffer.byteLength(seq)).toBeLessThanOrEqual(4096);
    const [r] = parse(seq);
    expect(Buffer.byteLength(r!.msg!)).toBeLessThanOrEqual(2048);
    expect(Buffer.byteLength(r!.title!)).toBeLessThanOrEqual(192);
    expect(r!.app).toBe("claude-code");
  });

  it("leaves out empty fields, and app on clear", () => {
    expect(report({ state: "working", id: "turn" })).toBe("\x1b]7501;state=working:id=turn:app=claude-code\x1b\\");
    expect(report({ state: "clear", id: "turn/act" })).toBe("\x1b]7501;state=clear:id=turn/act\x1b\\");
  });
});

describe("reportsFor", () => {
  it("starts a turn", () => {
    const { seq } = reportsFor({ hook_event_name: "UserPromptSubmit", prompt: "hi" });
    expect(parse(seq)).toEqual([
      { state: "working", id: "turn", app: "claude-code" },
      { state: "working", id: "turn/act", app: "claude-code", msg: "thinking" },
    ]);
  });

  it("reports the final response and the background jobs at Stop, clearing the activity first", () => {
    const { seq, check } = reportsFor({
      hook_event_name: "Stop",
      last_assistant_message: "Done.\n\n```js\nx()\n```",
      background_tasks: [
        { id: "a", type: "shell", status: "running", description: "sleep 120" },
        { id: "b", type: "subagent", status: "completed", description: "old" },
      ],
      session_crons: [{ id: "c", schedule: "* * * * *" }],
    });
    const rs = parse(seq);
    expect(rs[0]).toEqual({ state: "clear", id: "turn/act" });
    expect(rs[1]).toMatchObject({ state: "done", id: "turn", title: "bg 1: sleep 120 · 1 cron", msg: `Done.${NEWLINE}${NEWLINE}\`\`\`js${NEWLINE}x()${NEWLINE}\`\`\`` });
    expect(check).toEqual({ id: "turn", state: "done", msg: rs[1]!.msg });
  });

  it("reports an empty response as done with no msg", () => {
    const rs = parse(reportsFor({ hook_event_name: "Stop", last_assistant_message: "" }).seq);
    expect(rs[1]).toEqual({ state: "done", id: "turn", app: "claude-code" });
  });

  it("reports an API error and an interrupt", () => {
    const err = parse(reportsFor({ hook_event_name: "StopFailure", error: "rate_limit", last_assistant_message: "API Error: Rate limit reached" }).seq);
    expect(err[1]).toMatchObject({ state: "error", id: "turn", msg: "rate_limit: API Error: Rate limit reached" });
    const int = parse(reportsFor({ hook_event_name: "Interrupt", source: "user", reason: "stop" }).seq);
    expect(int[1]).toMatchObject({ state: "idle", id: "turn", msg: "interrupted (stop)" });
  });

  it("ignores other events", () => {
    expect(reportsFor({ hook_event_name: "SessionStart" }).seq).toBe("");
  });

  it("keeps every activity report under one pty write (1024 bytes)", () => {
    const long = "word ".repeat(2000);
    const questions = Array.from({ length: 4 }, (_, i) => ({ question: `${long}${i}`, options: Array.from({ length: 6 }, () => ({ label: long })) }));
    for (const input of [
      { tool_name: "Bash", tool_input: { command: long } },
      { tool_name: "AskUserQuestion", tool_input: { questions } },
      { tool_name: "mcp__claude_ai_Rex_MCP__get_overview", tool_input: { description: long } },
    ]) {
      const { seq } = reportsFor({ hook_event_name: "PreToolUse", ...input });
      expect(Buffer.byteLength(seq)).toBeLessThanOrEqual(1024);
      expect(Buffer.byteLength(parse(seq)[0]!.msg!)).toBeLessThanOrEqual(MAX_ACT_BYTES);
    }
  });
});

describe("activity", () => {
  it("names the tool and what it does", () => {
    expect(activity({ tool_name: "Bash", tool_input: { command: "npm test\nmore", description: "Run the tests" } })).toBe("Bash: Run the tests");
    expect(activity({ tool_name: "Bash", tool_input: { command: "npm test\nmore" } })).toBe("Bash: npm test");
    expect(activity({ tool_name: "Edit", tool_input: { file_path: "/a/b.ts" } })).toBe("Edit: /a/b.ts");
    expect(activity({ tool_name: "Agent", tool_input: { subagent_type: "Explore", description: "find it" } })).toBe("Agent: Explore: find it");
    expect(activity({ tool_name: "mcp__srv__tool", tool_input: {} })).toBe("srv.tool");
    expect(activity({ tool_name: "Read", tool_input: { file_path: "/x" }, agent_id: "a1", agent_type: "Explore" })).toBe("Explore › Read: /x");
  });

  it("writes a question with its options", () => {
    const a = activity({ tool_name: "AskUserQuestion", tool_input: { questions: [{ question: "Which color?", options: [{ label: "Red" }, { label: "Blue" }] }] } });
    expect(a).toBe(`[question] Which color?${NEWLINE}• Red${NEWLINE}• Blue`);
  });
});

describe("backgroundTitle", () => {
  it("lists running jobs and crons, or nothing", () => {
    expect(backgroundTitle({ background_tasks: [], session_crons: [] })).toBe("");
    expect(backgroundTitle({})).toBe("");
    expect(backgroundTitle({ background_tasks: [{ type: "monitor", status: "running", command: "tail -f log" }, { type: "shell", status: "running", description: "x".repeat(80) }] })).toBe(
      `bg 2: tail -f log, ${"x".repeat(39)}…`,
    );
  });
});
