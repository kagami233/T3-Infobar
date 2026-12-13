import fs from "node:fs/promises";
import { createReadStream } from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseRollout } from "./metrics.mjs";

export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const IMPORT_CODEX = /^(?:import(?::|%3A)codex(?:_[0-9a-f-]+)?(?::|%3A))([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;

const MAX_BYTES = 64 * 1024 * 1024;
const MAX_HEADER_BYTES = 1024 * 1024;
const MAX_COMPACTED_CHARS = 64 * MAX_HEADER_BYTES;
// Rollout envelopes place the type before the potentially large payload.
const RECORD_HEADER = /^\s*\{[^{}]*?"type"\s*:\s*"([\w./-]+)"\s*[,}]/;
const EVENT_PAYLOAD = /^\s*"payload"\s*:\s*\{\s*"type"\s*:\s*"([\w./-]+)"\s*[,}]/;
const TELEMETRY = new Set([
  "session_meta",
  "turn_context",
  "compacted",
  "context_compacted",
  "token_usage_record",
  "token_count",
  "task_started",
  "task_complete",
  "task_completed",
  "task_aborted",
  "turn_aborted",
  "account/rateLimits/updated",
]);
const FIELDS = [
  "cwd",
  "compaction_tokens_before",
  "id",
  "type",
  "thread_id",
  "turn_id",
  "response_id",
  "model",
  "started_at",
  "completed_at",
  "duration_ms",
  "model_context_window",
  "usage",
  "thread_token_usage",
  "turn_token_usage",
  "info",
  "rate_limits",
  "rateLimits",
  "rate_limits_by_limit_id",
  "rateLimitsByLimitId",
  "window_number",
  "window_id",
  "compaction_response_id",
  "compaction_id",
  "automatic",
  "trigger",
  "reason",
  "mode",
];

export function validateThreadId(value) {
  const raw = typeof value === "string" ? (() => { try { return decodeURIComponent(value); } catch { return value; } })() : "";
  const imported = IMPORT_CODEX.exec(raw)?.[1];
  if (imported) return imported.toLowerCase();
  if (UUID.test(raw)) return raw.toLowerCase();
  throw new Error("需要明确的聊天 UUID 或 T3 import:codex 线程 ID；不会自动选择未验证聊天。");
}

async function telemetryText(file, size, threadId) {
  const lines = [];
  let pending = "", dropping = false, limit = MAX_HEADER_BYTES, retained = 0;
  let firstRecord = true, childStart = null;
  function accept(line) {
    if (!line.trim()) return;
    let e;
    try { e = JSON.parse(line); } catch { lines.push("{invalid"); return; }
    if (firstRecord) {
      firstRecord = false;
      const start = e.payload?.subagent_history_start_ordinal;
      if (e.type === "session_meta" && e.payload?.id === threadId &&
          Number.isSafeInteger(start) && start >= 0) childStart = start;
    } else if (childStart !== null && (!Number.isSafeInteger(e.ordinal) || e.ordinal < childStart)) {
      // A fork can embed its parent's header, turns and usage before this boundary.
      return;
    }
    const type = e.type === "event_msg" ? e.payload?.type : e.type;
    if (!TELEMETRY.has(type) || !e.payload) return;
    const payload = Object.fromEntries(FIELDS.filter(k => Object.hasOwn(e.payload, k)).map(k => [k, e.payload[k]]));
    if (e.type === "compacted") {
      const tokens = e.payload.latest_token_usage_record?.usage?.total_tokens;
      if (Number.isFinite(tokens) && tokens > 0) payload.compaction_tokens_before = tokens;
    }
    const text = JSON.stringify({ type: e.type, timestamp: e.timestamp, payload });
    retained += Buffer.byteLength(text);
    if (retained > MAX_BYTES) throw new Error("统计事件本身超过 64 MiB，暂无法完整处理。");
    lines.push(text);
  }
  function append(part) {
    if (dropping) return;
    pending += part;
    if (pending.length <= limit) return;

    const prefix = pending.slice(0, 1024);
    const header = RECORD_HEADER.exec(prefix);
    const type = header?.[1] === "event_msg" ? EVENT_PAYLOAD.exec(prefix.slice(header[0].length))?.[1] : header?.[1];
    if (type === "compacted" && limit === MAX_HEADER_BYTES) {
      limit = MAX_COMPACTED_CHARS;
      return;
    }
    // A large tool response cannot contain a top-level completion event.
    if (!type || TELEMETRY.has(type)) {
      lines.push(JSON.stringify({ type: "hud_oversized_record", payload: {} }));
    }
    pending = "";
    dropping = true;
  }
  if (!size) return "";
  for await (const chunk of createReadStream(file, { encoding: "utf8", highWaterMark: 65536, end: size - 1 })) {
    let start = 0, end;
    while ((end = chunk.indexOf("\n", start)) !== -1) {
      append(chunk.slice(start, end));
      if (!dropping) accept(pending);
      pending = ""; dropping = false; limit = MAX_HEADER_BYTES; start = end + 1;
    }
    append(chunk.slice(start));
  }
  if (pending) accept(pending);
  return lines.join("\n");
}

async function findRolloutFiles(root, name) {
  const files = [];
  let years;
  try { years = await fs.readdir(root, { withFileTypes: true }); } catch { return files; }
  for (const year of years) {
    if (!year.isDirectory() && !year.isSymbolicLink()) continue;
    const yearDir = path.join(root, year.name);
    let months;
    try { months = await fs.readdir(yearDir, { withFileTypes: true }); } catch { continue; }
    for (const month of months) {
      if (!month.isDirectory() && !month.isSymbolicLink()) continue;
      const monthDir = path.join(yearDir, month.name);
      let days;
      try { days = await fs.readdir(monthDir, { withFileTypes: true }); } catch { continue; }
      for (const day of days) {
        if (!day.isDirectory() && !day.isSymbolicLink()) continue;
        const dayDir = path.join(monthDir, day.name);
        let entries;
        try { entries = await fs.readdir(dayDir, { withFileTypes: true }); } catch { continue; }
        for (const entry of entries) {
          if (entry.name.startsWith("rollout-") && name.test(entry.name)) {
            files.push(path.join(dayDir, entry.name));
          }
        }
      }
    }
  }
  return files;
}

export class RolloutReader {
  constructor({ codexHome = process.env.CODEX_HOME || path.join(os.homedir(), ".codex"), scanIntervalMs = 3000 } = {}) {
    this.root = path.join(codexHome, "sessions");
    this.scanIntervalMs = scanIntervalMs;
    this.paths = new Map();
    this.headers = new Map();
    this.cache = new Map();
  }

  async metadata(file, stat) {
    const key = `${stat.mtimeMs}:${stat.size}`;
    const cached = this.headers.get(file);
    if (cached?.key === key) return cached.id;
    const handle = await fs.open(file, "r");
    let id = null;
    try {
      const buffer = Buffer.alloc(Math.min(stat.size, MAX_HEADER_BYTES));
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
      const text = buffer.subarray(0, bytesRead).toString("utf8");
      const newline = text.indexOf("\n");
      if (newline < 0 && stat.size > bytesRead) return null;
      const first = JSON.parse(newline >= 0 ? text.slice(0, newline) : text);
      if (first.type === "session_meta" && typeof first.payload?.id === "string") id = first.payload.id.toLowerCase();
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
    } finally {
      await handle.close();
    }
    this.headers.set(file, { key, id });
    return id;
  }

  async locate(threadId) {
    return (await this.locateSegments(threadId))[0].file;
  }

  async locateSegments(threadId) {
    threadId = validateThreadId(threadId);
    const now = Date.now();
    let indexed = this.paths.get(threadId);
    if (!indexed || now - indexed.scannedAt >= this.scanIntervalMs) {
      const name = new RegExp(`-${threadId}(?:_[0-9a-f-]{36})?\\.jsonl$`, "i");
      const files = await findRolloutFiles(this.root, name);
      indexed = { files, scannedAt: now };
      this.paths.set(threadId, indexed);
    }
    const matches = [];
    for (const file of indexed.files) {
      let stat;
      try { stat = await fs.stat(file); } catch (error) {
        if (error.code === "ENOENT") { this.paths.delete(threadId); continue; }
        throw error;
      }
      if (!stat.isFile() || await this.metadata(file, stat) !== threadId) continue;
      matches.push({ file, stat });
    }
    if (!matches.length) throw new Error("此聊天没有可读取的本机会话记录（远端聊天或非本地会话暂不支持）。");
    matches.sort((a, b) => b.stat.mtimeMs - a.stat.mtimeMs);
    if (matches.length > 1 && matches[0].stat.mtimeMs === matches[1].stat.mtimeMs) {
      throw new Error("同一聊天的多个记录片段更新时间相同，暂时无法确定当前片段。");
    }
    return matches;
  }

  async snapshot(threadId, options = {}) {
    threadId = validateThreadId(threadId);
    const segments = await this.locateSegments(threadId);
    const [{ file, stat }, ...previous] = segments;
    const key = JSON.stringify(segments.map(segment => [segment.file, segment.stat.mtimeMs, segment.stat.size]));
    let cache = this.cache.get(threadId);
    if (!cache || cache.key !== key) {
      const text = await telemetryText(file, stat.size, threadId);
      const previousCompactions = [];
      let previousComplete = true;
      for (const segment of previous.reverse()) {
        const history = await telemetryText(segment.file, segment.stat.size, threadId);
        const snapshot = parseRollout(history, { threadId, historyComplete: true,
          onCompactions: events => { for (const event of events) previousCompactions.push(event); } });
        previousComplete &&= snapshot.compactionHistoryComplete;
      }
      cache = { key, text, previousCompactions, previousComplete };
      this.cache.delete(threadId);
      this.cache.set(threadId, cache);
      let bytes = [...this.cache.values()].reduce((sum, item) => sum + Buffer.byteLength(item.text), 0);
      while (this.cache.size > 1 && (this.cache.size > 8 || bytes > MAX_BYTES)) {
        const oldest = this.cache.keys().next().value;
        bytes -= Buffer.byteLength(this.cache.get(oldest).text);
        this.cache.delete(oldest);
      }
    }
    return parseRollout(cache.text, { ...options, threadId,
      historyComplete: cache.previousComplete, previousCompactions: cache.previousCompactions });
  }
}
