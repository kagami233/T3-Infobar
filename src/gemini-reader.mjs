import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const GEMINI_CONTEXT_WINDOW = 1_000_000;
const GEMINI_COMPACT_LIMIT = 800_000; // 80% of 1M context window

const numeric = v => typeof v === "number" && Number.isFinite(v) && v >= 0;
const COMPLETED = new Set(["DONE", "COMPLETED", "SUCCEEDED", "SUCCESS"]);

export function geminiCompactionEvent(step) {
  const status = typeof step?.status === "string" ? step.status.toUpperCase() : null;
  if (step?.type === "CHECKPOINT") {
    // Antigravity leaves this system checkpoint only in transcript_full.jsonl.
    if (step.source !== "SYSTEM" || !COMPLETED.has(status) ||
        typeof step.content !== "string" || !/^# Resuming from a compaction(?:\r?\n|$)/.test(step.content)) return null;
  } else if (!["COMPACTION", "CONTEXT_COMPACTION"].includes(step?.type) ||
      (status !== null && !COMPLETED.has(status))) return null;

  const event = { type: "CONTEXT_COMPACTION" };
  if (typeof step.compaction_id === "string" && /^[\w:.-]{1,128}$/.test(step.compaction_id)) {
    event.compaction_id = step.compaction_id;
  }
  if (Number.isSafeInteger(step.step_index) && step.step_index >= 0) event.step_index = step.step_index;
  if (typeof step.created_at === "string" && Number.isFinite(Date.parse(step.created_at))) event.created_at = step.created_at;
  return event;
}

export function fullGeminiTranscript(file) {
  return path.join(path.dirname(file), "transcript_full.jsonl");
}

export function formatGeminiModelBadge(rawModel) {
  if (typeof rawModel !== "string" || !rawModel.trim()) return null;
  const m = rawModel.trim().toLowerCase();
  const tierMap = {
    xhigh: "XHigh",
    ultrathink: "Ultra",
    ultra: "Ultra",
    max: "Max",
    high: "High",
    medium: "Med",
    low: "Low",
  };
  let tier = null;
  let base = m;
  for (const [suffix, label] of Object.entries(tierMap)) {
    if (base.endsWith(`-${suffix}`)) {
      tier = label;
      base = base.slice(0, -(suffix.length + 1));
      break;
    }
  }
  const familyMap = {
    "gemini-4-argon": "Argon",
    "gemini-4-neon": "Neon",
    "gemini-4-carbon": "Carbon",
    "gemini-4-hydrogen": "Hydrogen",
    "gemini-3.8-flash": "3.8Flash",
    "gemini-pro-orchestrator-argon": "Orch·Argon",
    "gemini-pro-orchestrator-neon": "Orch·Neon",
    "gemini-pro-orchestrator": "Orch·Carbon",
  };
  const family = familyMap[base] ?? base.replace(/^gemini-/, "").replace(/(^|-)([a-z])/g, (_, p1, c) => (p1 ? "·" : "") + c.toUpperCase());
  return tier ? `${family}·${tier}` : family;
}

export function parseGeminiTranscript(text, {
  threadId = null,
  conversationId = null,
  contextWindowTokens = GEMINI_CONTEXT_WINDOW,
  compactLimitTokens = GEMINI_COMPACT_LIMIT,
  compactionText = "",
  compactionHistoryComplete = false,
  strictUsage = false,
} = {}) {
  const lines = String(text).split("\n");
  let model = null;
  let updatedAt = null;
  let lastInput = null;
  let lastCacheRead = null;
  let lastOutput = null;
  const compactionKeys = new Set();
  let recordedCompactions = 0;
  let hasReadableSteps = false;
  let textMalformed = false;
  let compactionMalformed = false;
  function countCompaction(step) {
    const event = geminiCompactionEvent(step);
    if (!event) return false;
    const keys = [];
    if (event.compaction_id) keys.push(`id:${event.compaction_id}`);
    if (event.step_index !== undefined) keys.push(`step:${event.step_index}`);
    if (!keys.length && event.created_at) keys.push(`time:${Date.parse(event.created_at)}`);
    if (keys.length && !keys.some(key => compactionKeys.has(key))) recordedCompactions += 1;
    for (const key of keys) compactionKeys.add(key);
    return true;
  }

  let turnStartMs = null;
  let turnEndMs = null;
  let turnOutputTokens = 0;
  let lastCompletedTurnTps = null;
  let active = false;
  const turnOutputs = new Map();

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index].trim();
    if (!line) continue;
    let step;
    try {
      step = JSON.parse(line);
    } catch {
      if (index !== lines.length - 1) textMalformed = true;
      continue;
    }
    if (typeof step?.type !== "string") continue;
    hasReadableSteps = true;
    if (countCompaction(step)) continue;
    const ts = typeof step.created_at === "string" ? Date.parse(step.created_at) : null;
    if (Number.isFinite(ts)) {
      updatedAt = new Date(ts).toISOString();
    }

    if (step.type === "USER_INPUT") {
      if (turnStartMs !== null && turnEndMs !== null && turnEndMs > turnStartMs && turnOutputTokens > 0) {
        lastCompletedTurnTps = turnOutputTokens / ((turnEndMs - turnStartMs) / 1000);
      }
      turnStartMs = Number.isFinite(ts) ? ts : null;
      turnEndMs = null;
      turnOutputTokens = 0;
      turnOutputs.clear();
      active = true;
      continue;
    }

    if (step.type === "PLANNER_RESPONSE") {
      if (typeof step.model === "string" && step.model) {
        model = step.model;
      }
      const inTok = numeric(step.input_tokens) ? step.input_tokens : strictUsage ? null : 0;
      const cacheTok = numeric(step.cache_read_tokens) ? step.cache_read_tokens : strictUsage ? null : 0;
      const outTok = numeric(step.output_tokens) ? step.output_tokens : strictUsage ? null : 0;
      lastInput = inTok;
      lastCacheRead = cacheTok;
      lastOutput = outTok;

      if (outTok !== null) {
        if (strictUsage && Number.isSafeInteger(step.step_index)) {
          const previous = turnOutputs.get(step.step_index) ?? 0;
          turnOutputTokens += Math.max(0, outTok - previous);
          turnOutputs.set(step.step_index, Math.max(previous, outTok));
        } else turnOutputTokens += outTok;
      }
      if (Number.isFinite(ts)) {
        turnEndMs = ts;
      }
      active = Boolean(Array.isArray(step.tool_calls) && step.tool_calls.length > 0);
    } else if (Number.isFinite(ts) && turnStartMs !== null) {
      turnEndMs = ts;
    }
  }

  const compactionLines = String(compactionText).split("\n");
  for (let index = 0; index < compactionLines.length; index += 1) {
    const line = compactionLines[index].trim();
    if (!line) continue;
    let step;
    try {
      step = JSON.parse(line);
    } catch {
      if (index !== compactionLines.length - 1) compactionMalformed = true;
      continue;
    }
    countCompaction(step);
  }

  let averageOutputTps = null;
  if (turnStartMs !== null && turnEndMs !== null && turnEndMs > turnStartMs && turnOutputTokens > 0) {
    averageOutputTps = turnOutputTokens / ((turnEndMs - turnStartMs) / 1000);
  } else if (lastCompletedTurnTps !== null) {
    averageOutputTps = lastCompletedTurnTps;
  }

  const totalInput = lastInput !== null && lastCacheRead !== null ? lastInput + lastCacheRead : null;
  const lastCacheRatio = totalInput && totalInput > 0 ? lastCacheRead / totalInput : null;
  const contextUsedTokens = totalInput !== null && lastOutput !== null ? totalInput + lastOutput : null;
  const contextRemainingTokens = contextUsedTokens !== null
    ? Math.max(0, contextWindowTokens - contextUsedTokens)
    : null;

  const compactRemainingTokens = contextUsedTokens !== null
    ? Math.max(0, compactLimitTokens - contextUsedTokens)
    : null;
  const compactRemainingPercent = compactRemainingTokens !== null
    ? Math.min(100, (compactRemainingTokens / compactLimitTokens) * 100)
    : null;

  const modelBadge = formatGeminiModelBadge(model);

  const completeCompactions = Boolean(compactionHistoryComplete && !compactionMalformed);

  return {
    provider: "gemini",
    threadId: threadId ?? conversationId,
    conversationId,
    model,
    modelBadge,
    updatedAt,
    lastCacheRatio,
    contextUsedTokens,
    contextWindowTokens,
    contextRemainingTokens,
    compactLimitTokens,
    compactRemainingTokens,
    compactReference: compactRemainingPercent !== null
      ? {
          kind: "calibrated-compaction-estimate",
          limit: compactLimitTokens,
          remaining: compactRemainingTokens,
          remainingPercent: compactRemainingPercent,
          reserve: 0,
          source: "gemini-800k-threshold",
          sampleCount: recordedCompactions,
        }
      : null,
    compactionCount: hasReadableSteps || recordedCompactions > 0 ? recordedCompactions : null,
    historyComplete: Boolean(completeCompactions && !textMalformed),
    compactionHistoryComplete: completeCompactions,
    averageOutputTps,
    // A conversation transcript cannot measure an account-wide allowance.
    // Read quota windows from the selected T3 provider's usageLimits instead.
    usageResets: [],
    active,
    status: contextUsedTokens !== null ? "ok" : "unavailable",
    source: "antigravity-transcript",
  };
}

export class GeminiTranscriptReader {
  constructor({
    providersRoot = path.join(os.homedir(), ".t3/userdata/providers/antigravity"),
  } = {}) {
    this.providersRoot = providersRoot;
    this.snapshots = new Map();
  }

  async findTranscriptFiles() {
    const files = [];
    let accounts;
    try { accounts = await fs.readdir(this.providersRoot, { withFileTypes: true }); } catch { return files; }
    for (const account of accounts) {
      if (!account.isDirectory() && !account.isSymbolicLink()) continue;
      const brainDir = path.join(this.providersRoot, account.name, "antigravity-acp", "brain");
      let conversations;
      try { conversations = await fs.readdir(brainDir, { withFileTypes: true }); } catch { continue; }
      for (const conv of conversations) {
        if (!conv.isDirectory() && !conv.isSymbolicLink()) continue;
        const fullPath = path.join(brainDir, conv.name, ".system_generated", "logs", "transcript.jsonl");
        try {
          const stat = await fs.stat(fullPath);
          if (stat.isFile()) {
            files.push({ file: fullPath, conversationId: conv.name.toLowerCase(), mtimeMs: stat.mtimeMs, size: stat.size });
          }
        } catch {}
      }
    }
    files.sort((a, b) => b.mtimeMs - a.mtimeMs);
    return files;
  }

  async snapshot(idOrNull = null, options = {}) {
    const normalized = typeof idOrNull === "string" ? idOrNull.toLowerCase() : null;
    const files = await this.findTranscriptFiles();
    if (!files.length) {
      throw new Error("未找到本地 Antigravity / Google Gemini 会话日志 (transcript.jsonl)。");
    }
    const exact = normalized ? files.find(f => f.conversationId === normalized) : null;
    if (normalized && !exact) throw new Error("当前聊天没有匹配的 Gemini 会话记录。");
    const chosen = exact ?? files[0];
    const full = fullGeminiTranscript(chosen.file);
    const fullStat = await fs.stat(full).catch(error => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
    const key = JSON.stringify([chosen.mtimeMs, chosen.size, fullStat?.mtimeMs, fullStat?.size, options]);
    const cached = this.snapshots.get(chosen.file);
    if (cached?.key === key) return { ...cached.value };
    const [text, compactionText] = await Promise.all([
      fs.readFile(chosen.file, "utf8"),
      fullStat ? fs.readFile(full, "utf8") : "",
    ]);
    const value = parseGeminiTranscript(text, {
      ...options,
      compactionText,
      compactionHistoryComplete: Boolean(fullStat),
      threadId: normalized ?? chosen.conversationId,
      conversationId: chosen.conversationId,
    });
    this.snapshots.delete(chosen.file);
    this.snapshots.set(chosen.file, { key, value });
    if (this.snapshots.size > 8) this.snapshots.delete(this.snapshots.keys().next().value);
    return { ...value };
  }
}
