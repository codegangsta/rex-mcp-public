#!/usr/bin/env node
// Claude Code hook: report each turn to Rex with OSC 7501, so Rex and rex-mcp can tell how a turn
// ended and what Claude Code said, without reading the screen.
//
// It writes two records of its own, which Claude Code never writes:
//   id=turn      working when a turn starts, then done (msg = the final response), error, or idle.
//                Its title lists the background jobs still running when the turn ended.
//   id=turn/act  working while the turn runs; msg = the tool that started last. Cleared at the end.
// Claude Code's own root record and its background-task records are left alone.
//
// Register it for UserPromptSubmit, PreToolUse, Stop, StopFailure and Interrupt (see README).
// It always exits 0 and prints nothing. Outside Rex (no REX_BLOCK) it does nothing.
import { execFileSync } from "node:child_process";
import { closeSync, constants, openSync, realpathSync, write as writeCb } from "node:fs";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";

export const MAX_MSG_BYTES = 2048;
export const MAX_TITLE_BYTES = 192;
/**
 * A macOS pty takes at most 1024 bytes per write, so a longer report goes out in pieces, and output
 * that Claude Code writes in between would spoil it. turn/act reports change often, so they are kept
 * under that size; the final response is longer, and is read back and sent again if it was lost.
 */
export const MAX_ACT_BYTES = 700;
const ONE_WRITE_BYTES = 1024;
const write = promisify(writeCb);
/** Stands for a line break in msg. rex-mcp turns it back into "\n". */
export const NEWLINE = "\u2424"; // ␤
const MAX_SEQUENCE_BYTES = 4096;
const APP = "claude-code";

const segmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });

/** Make text fit one OSC 7501 msg or title: one line, no control characters. */
export function oneLine(text) {
  return String(text ?? "")
    .replace(/\r\n|\r|\n|\u2028|\u2029/g, NEWLINE)
    .replace(/\t/g, " ")
    .replace(/[\u0000-\u001f\u007f-\u009f]/g, "");
}

/**
 * Cut text to at most maxBytes of UTF-8, at a character (grapheme) boundary, keeping the start.
 * When it cuts, it ends with a marker that says how many bytes were left out: "…[+123 B]".
 */
export function fitBytes(text, maxBytes) {
  const total = Buffer.byteLength(text);
  if (total <= maxBytes) return text;
  const parts = [];
  let used = 0;
  for (const { segment } of segmenter.segment(text)) {
    const n = Buffer.byteLength(segment);
    // The marker's own length depends on how much is cut, so leave room for the longest one.
    if (used + n + markerBytes(total) > maxBytes) break;
    parts.push(segment);
    used += n;
  }
  return `${parts.join("")}${marker(total - used)}`;
}

function marker(cut) {
  return `…[+${cut} B]`;
}

function markerBytes(total) {
  return Buffer.byteLength(marker(total));
}

const b64 = (s) => Buffer.from(s, "utf8").toString("base64");

/** One OSC 7501 report. Empty msg and title are left out. */
export function report({ state, id, msg, title, maxMsg = MAX_MSG_BYTES }) {
  let s = `\x1b]7501;state=${state}`;
  if (id) s += `:id=${id}`;
  if (state !== "clear") s += `:app=${APP}`;
  if (title) s += `:title=${b64(fitBytes(oneLine(title), MAX_TITLE_BYTES))}`;
  if (msg) s += `:msg=${b64(fitBytes(oneLine(msg), maxMsg))}`;
  s += "\x1b\\";
  // Rex discards an oversized report whole. With the limits above this cannot happen; check anyway.
  return Buffer.byteLength(s) <= MAX_SEQUENCE_BYTES ? s : "";
}

function short(s, n) {
  s = oneLine(s).split(NEWLINE)[0].trim();
  return s.length > n ? `${s.slice(0, n - 1)}…` : s;
}

/** What a tool call is doing, in a few words, such as "Bash: run the unit tests". */
export function activity(input) {
  const name = String(input.tool_name ?? "tool");
  const t = input.tool_input ?? {};
  let what;
  if (name === "AskUserQuestion") return question(t);
  if (name === "Bash") what = t.description || t.command;
  else if (/^(Read|Write|Edit|MultiEdit|NotebookEdit)$/.test(name)) what = t.file_path || t.notebook_path;
  else if (name === "Grep" || name === "Glob") what = t.pattern;
  else if (name === "Agent" || name === "Task") what = [t.subagent_type, t.description].filter(Boolean).join(": ");
  else if (name === "WebFetch") what = t.url;
  else if (name === "WebSearch") what = t.query;
  else if (name === "Skill") what = t.skill;
  else what = t.description;
  const tool = name.startsWith("mcp__") ? name.slice(5).replace("__", ".") : name;
  const who = input.agent_id ? `${input.agent_type || "subagent"} › ` : "";
  return short(`${who}${tool}${what ? `: ${what}` : ""}`, 300);
}

/** An AskUserQuestion call as "[question] text ␤• option ␤• option", for rex-mcp to show when the pane blocks. */
function question(t) {
  const lines = [];
  for (const q of t.questions ?? []) {
    lines.push(`[question] ${short(q.question ?? q.header ?? "", 300)}`);
    for (const o of q.options ?? []) lines.push(`• ${short(o.label ?? o, 120)}`);
  }
  return lines.join(NEWLINE) || "[question]";
}

/** The background jobs left when a turn ends, as "bg 2: tail logs, npm test · 1 cron". */
export function backgroundTitle(input) {
  const tasks = (input.background_tasks ?? []).filter((t) => !t.status || t.status === "running" || t.status === "pending");
  const parts = [];
  if (tasks.length) parts.push(`bg ${tasks.length}: ${tasks.map((t) => short(t.description || t.command || t.name || t.type || "task", 40)).join(", ")}`);
  const crons = input.session_crons ?? [];
  if (crons.length) parts.push(`${crons.length} cron${crons.length > 1 ? "s" : ""}`);
  return parts.join(" · ");
}

/**
 * The reports for one hook event: what to write to the terminal, and for the long ones the record
 * to check afterwards (its id and the msg that Rex should then hold).
 */
export function reportsFor(input) {
  const ev = input.hook_event_name;
  const clearAct = report({ state: "clear", id: "turn/act" });
  const end = (state, msg, title) => {
    const text = fitBytes(oneLine(msg), MAX_MSG_BYTES);
    return { seq: clearAct + report({ state, id: "turn", msg: text, title }), check: { id: "turn", state, msg: text } };
  };
  switch (ev) {
    case "UserPromptSubmit":
      return { seq: report({ state: "working", id: "turn" }) + report({ state: "working", id: "turn/act", msg: "thinking" }) };
    case "PreToolUse":
      return { seq: report({ state: "working", id: "turn/act", msg: activity(input), maxMsg: MAX_ACT_BYTES }) };
    case "Stop":
      return end("done", input.last_assistant_message ?? "", backgroundTitle(input));
    case "StopFailure":
      return end("error", [input.error, input.last_assistant_message].filter(Boolean).join(": ") || "the turn failed");
    case "Interrupt":
      return { seq: clearAct + report({ state: "idle", id: "turn", msg: `interrupted${input.reason ? ` (${input.reason})` : ""}` }) };
    default:
      return { seq: "" };
  }
}

/** The terminal of the nearest ancestor that has one: hooks run without a controlling terminal. */
export function findTty(startPid = process.ppid) {
  const out = execFileSync("ps", ["-A", "-o", "pid=,ppid=,tty="], { encoding: "utf8", timeout: 2000 });
  const procs = new Map();
  for (const line of out.split("\n")) {
    const [pid, ppid, tty] = line.trim().split(/\s+/);
    if (pid) procs.set(Number(pid), { ppid: Number(ppid), tty });
  }
  for (let pid = startPid, hops = 0; pid > 1 && hops < 32; hops++) {
    const p = procs.get(pid);
    if (!p) return undefined;
    if (p.tty && p.tty !== "??" && p.tty !== "?") return p.tty.startsWith("/") ? p.tty : `/dev/${p.tty}`;
    pid = p.ppid;
  }
  return undefined;
}

function readStdin(ms) {
  return new Promise((resolve) => {
    let data = "";
    const done = () => resolve(data);
    setTimeout(done, ms).unref();
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (c) => (data += c));
    process.stdin.on("end", done);
    process.stdin.on("error", done);
  });
}

async function writeTty(tty, seq) {
  // A blocking descriptor, written from the thread pool: a terminal that stops reading (Ctrl-S)
  // holds only that write, and the timer in the entry point still ends the process.
  const fd = openSync(tty, constants.O_WRONLY | constants.O_NOCTTY);
  try {
    const buf = Buffer.from(seq);
    for (let off = 0; off < buf.length; ) off += await write(fd, buf, off, buf.length - off);
  } finally {
    closeSync(fd);
  }
}

/** Whether Rex holds the report as sent, or a newer one. Undefined when it cannot tell. */
function landed(check, since) {
  try {
    const out = execFileSync("rex", ["block", "call", "-b", process.env.REX_BLOCK, "program_status"], { encoding: "utf8", timeout: 2000, stdio: ["ignore", "pipe", "ignore"] });
    const r = JSON.parse(out).records?.find((x) => x.id === check.id);
    if (!r || Date.parse(r.updated_at) < since) return false;
    // Another state is a newer report, such as the next turn. The same state with another msg means
    // the report was cut short by other output and ended early by someone else's terminator.
    return r.state !== check.state || (r.msg ?? "") === check.msg;
  } catch {
    return undefined;
  }
}

async function main() {
  if (!process.env.REX_BLOCK) return;
  const raw = await readStdin(2000);
  const { seq, check } = reportsFor(JSON.parse(raw));
  if (!seq) return;
  const tty = process.env.REX_STATUS_TTY || findTty();
  if (!tty) return;
  for (let attempt = 0; attempt < 3; attempt++) {
    const since = Date.now() - 50;
    await writeTty(tty, seq);
    if (!check || Buffer.byteLength(seq) <= ONE_WRITE_BYTES) return;
    await new Promise((r) => setTimeout(r, 150));
    if (landed(check, since) !== false) return;
  }
}

function isMain() {
  try {
    return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1] ?? "");
  } catch {
    return false;
  }
}

if (isMain()) {
  setTimeout(() => process.exit(0), 5000).unref();
  main()
    .catch(() => {})
    .finally(() => process.exit(0));
}
