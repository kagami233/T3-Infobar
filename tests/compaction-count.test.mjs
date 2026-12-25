import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { GeminiTranscriptReader, parseGeminiTranscript } from "../src/gemini-reader.mjs";
import { RolloutReader } from "../src/reader.mjs";
import { geminiTelemetry } from "../src/remote-agent.mjs";
import { formatMetricsForTheme } from "../src/theme.mjs";

const id = "17ea6293-b962-4ca3-b7ef-e3d3a10d9061";
const at = "2026-12-02T00:00:00Z";
const jsonl = rows => rows.map(row => JSON.stringify(row)).join("\n") + "\n";

async function folder(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "t3-compaction-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  return root;
}

test("reads an oversized Codex completion and deduplicates it across rollout segments", async t => {
  const home = await folder(t);
  const dir = path.join(home, "sessions/2026/12/02");
  await fs.mkdir(dir, { recursive: true });
  const first = path.join(dir, `rollout-base-${id}.jsonl`);
  const second = path.join(dir, `rollout-resume-${id}_${id}.jsonl`);
  const meta = { type: "session_meta", timestamp: at, payload: { id } };
  const completion = (compactionId, payload = {}) => ({ timestamp: at, ordinal: 4,
    type: "compacted", payload: { compaction_id: compactionId, window_number: 1, ...payload } });
  await fs.writeFile(first, jsonl([
    meta,
    completion("old", { replacement_history: [{ text: "x".repeat(1024 * 1024) }] }),
    completion("replayed"),
  ]));
  await fs.writeFile(second, jsonl([
    meta,
    completion("replayed"),
    { timestamp: at, ordinal: 5, type: "response_item",
      payload: { type: "function_call_output", output: "x".repeat(1024 * 1024) } },
    { type: "token_usage_record", timestamp: at, payload: { usage: { total_tokens: 200 } } },
  ]));
  await fs.utimes(first, 1000, 1000);
  const snapshot = await new RolloutReader({ codexHome: home }).snapshot(id);
  assert.equal(snapshot.compactionCount, 2);
  assert.equal(snapshot.compactionHistoryComplete, true);
  assert.equal(snapshot.contextUsedTokens, 200);
  assert.equal(formatMetricsForTheme(snapshot).compact, "2次");
});

test("uses completed Gemini checkpoints and refreshes when only the full log changes", async t => {
  const root = await folder(t);
  const dir = path.join(root, `account/antigravity-acp/brain/${id}/.system_generated/logs`);
  await fs.mkdir(dir, { recursive: true });
  const brief = path.join(dir, "transcript.jsonl");
  const full = path.join(dir, "transcript_full.jsonl");
  await fs.writeFile(brief, jsonl([
    { type: "USER_INPUT", content: "/compact", created_at: at },
    { type: "SUMMARY", content: "Ordinary summary", created_at: at },
    { type: "PLANNER_RESPONSE", input_tokens: 50000, cache_read_tokens: 70000, output_tokens: 10 },
    { type: "PLANNER_RESPONSE", input_tokens: 10000, cache_read_tokens: 20000, output_tokens: 10 },
    { type: "CONTEXT_COMPACTION", status: "STARTED", step_index: 4, created_at: at },
  ]));
  const reader = new GeminiTranscriptReader({ providersRoot: root });
  const noCompletions = await reader.snapshot(id);
  assert.equal(noCompletions.compactionCount, 0);
  assert.equal(formatMetricsForTheme(noCompletions).compact, "0次");
  assert.equal(formatMetricsForTheme(parseGeminiTranscript("")).compact, "—");
  const step = { type: "CHECKPOINT", source: "SYSTEM", status: "DONE", step_index: 1,
    created_at: at, content: "# Resuming from a compaction\n\nPrivate summary" };
  await fs.writeFile(full, jsonl([
    step,
    { ...step },
    { ...step, type: "CONTEXT_COMPACTION" },
    { ...step, step_index: 2, source: "USER" },
    { ...step, step_index: 3, content: "# Unrelated checkpoint" },
    { ...step, step_index: 4, status: "FAILED" },
  ]));
  const snapshot = await reader.snapshot(id);
  assert.equal(snapshot.compactionCount, 1);
  assert.equal(snapshot.compactionHistoryComplete, true);
  assert.equal(snapshot.historyComplete, true);
  assert.equal(snapshot.contextUsedTokens, 30010);
  assert.equal(formatMetricsForTheme(snapshot).compact, "1次");
  const telemetry = await geminiTelemetry(full, { compactionsOnly: true });
  assert.equal(telemetry.complete, true);
  assert(!telemetry.text.includes("Private summary"));
  assert.equal(parseGeminiTranscript("", { compactionText: telemetry.text, compactionHistoryComplete: true }).compactionCount, 1);
  assert.equal(parseGeminiTranscript("", { compactionText: telemetry.text, compactionHistoryComplete: true }).compactionHistoryComplete, true);
  await fs.appendFile(full, jsonl([{ ...step, step_index: 5 }]));
  const updated = await reader.snapshot(id);
  assert.equal(updated.compactionCount, 2);
  assert.equal(formatMetricsForTheme(updated).compact, "2次");
  await fs.appendFile(full, jsonl([{ type: "TOOL_RESPONSE", step_index: 6, content: "x".repeat(4 * 1024 * 1024 + 64) }]));
  const withLargeTool = await geminiTelemetry(full, { compactionsOnly: true });
  assert.equal(withLargeTool.complete, true);
  await fs.writeFile(full, "{broken\n" + jsonl([step]));
  const broken = await reader.snapshot(id);
  assert.equal(broken.compactionCount, 1);
  assert.equal(broken.compactionHistoryComplete, false);
  assert.equal(formatMetricsForTheme(broken).compact, "≥1次");
});

test("incrementally tails growing Codex rollouts across partial trailing writes, UTF-8 boundaries, and rewrites", async t => {
  const home = await folder(t);
  const dir = path.join(home, "sessions/2026/12/03");
  await fs.mkdir(dir, { recursive: true });
  const file = path.join(dir, `rollout-tail-${id}.jsonl`);
  const reader = new RolloutReader({ codexHome: home });
  const meta = { type: "session_meta", timestamp: at, payload: { id } };
  const usage = total => ({ type: "token_usage_record", timestamp: at, payload: { usage: { total_tokens: total } } });
  const compact = cid => ({ type: "compacted", timestamp: at, payload: { compaction_id: cid, window_number: 1, note: "压缩记录🚀" } });

  // Initial write with a trailing partial record (no newline yet); trailing partial writes
  // stay uncommitted so once finished on the next append, history remains complete.
  const partialLine = JSON.stringify(usage(1500));
  const half = Math.floor(partialLine.length / 2);
  await fs.writeFile(file, jsonl([meta, usage(1000)]) + partialLine.slice(0, half));
  const first = await reader.snapshot(id);
  assert.equal(first.contextUsedTokens, 1000);
  assert.equal(first.historyComplete, true);

  // Complete the partial line and append a multi-byte UTF-8 compaction + oversized non-telemetry record.
  await fs.appendFile(file, partialLine.slice(half) + "\n" + jsonl([
    compact("c-1"),
    { type: "response_item", timestamp: at, payload: { type: "function_call_output", output: "中".repeat(600_000) } },
    usage(2400),
  ]));
  const second = await reader.snapshot(id);
  assert.equal(second.contextUsedTokens, 2400);
  assert.equal(second.compactionCount, 1);
  assert.equal(second.historyComplete, true);
  assert.equal(second.compactionHistoryComplete, true);

  await fs.appendFile(file, jsonl([compact("c-2"), usage(2700)]));
  const stat = await fs.stat(file);
  const parallel = await Promise.all([reader.segmentText(file, stat, id), reader.segmentText(file, stat, id)]);
  assert.equal(parallel[0], parallel[1]);
  assert.equal(parallel[0].split("c-2").length, 2);

  // Truncate/rewrite the rollout from scratch and confirm incremental state resets cleanly.
  await fs.writeFile(file, jsonl([meta, compact("c-a"), compact("c-b"), usage(500)]));
  const rewritten = await reader.snapshot(id);
  assert.equal(rewritten.contextUsedTokens, 500);
  assert.equal(rewritten.compactionCount, 2);
  assert.equal(rewritten.historyComplete, true);
});
