import { RolloutReader, validateThreadId, IMPORT_CODEX } from "../src/reader.mjs";
import { GeminiTranscriptReader, formatGeminiModelBadge } from "../src/gemini-reader.mjs";
import { addCompactionEstimate } from "../src/compaction-estimate.mjs";
import { resolveT3Session } from "./t3-session.mjs";
import { resolveT3QuotaRestriction } from "../src/t3-session.mjs";
import { resolveLocalT3Account } from "./t3-account.mjs";

export function createSnapshotResolver({ engine = "auto", home } = {}) {
  const codexReader = new RolloutReader();
  const geminiReader = new GeminiTranscriptReader();
  const mappedReaders = new Map();
  async function attachLocalAccount(snapshot, providers = null) {
    if (!snapshot) return snapshot;
    const accountUsage = await resolveLocalT3Account({
      provider: snapshot.provider,
      providerInstanceId: snapshot.provider === "codex" ? "codex" : snapshot.providerInstanceId ?? null,
      model: snapshot.model,
      threadId: snapshot.threadId,
    }, { providers, snapshot });
    return { ...snapshot, localAccountOnly: true,
      quotaProviderInstanceId: accountUsage?.sourceInstanceId ?? (snapshot.provider === "codex" ? "codex" : snapshot.providerInstanceId),
      accountUsage };
  }

  async function resolveSnapshot(rawThreadId, client = null, previous = null, selection = null, { providers = null } = {}) {
    const binding = engine === "auto" ? resolveT3Session(rawThreadId, { selection, home }) : null;
    if (binding) {
      try {
        if (!binding.nativeId) throw new Error("当前聊天尚未创建原生会话记录。");
        if (binding.provider === "codex") {
          let reader = mappedReaders.get(binding.codexHome);
          if (!reader) {
            reader = new RolloutReader({ codexHome: binding.codexHome });
            mappedReaders.set(binding.codexHome, reader);
          }
          const data = await reader.snapshot(validateThreadId(binding.nativeId));
          return await attachLocalAccount({
            ...await addCompactionEstimate(data, client, previous),
            threadId: rawThreadId,
            nativeThreadId: binding.nativeId,
            providerInstanceId: binding.providerInstanceId,
            provider: "codex",
            model: binding.model ?? data.model,
          }, providers);
        }
        if (binding.provider === "antigravity" || binding.provider === "gemini") {
          const data = await geminiReader.snapshot(binding.nativeId, {
            contextWindowTokens: binding.contextWindowTokens || 1_000_000,
          });
          const mergedModel = binding.model ?? data.model;
          const tier = binding.modelOptions?.find(o => ['thought_level', 'reasoningEffort'].includes(o.id))?.value;
          const badgeModel = tier && !/-(?:low|medium|high|xhigh|ultra|max)$/i.test(mergedModel)
            ? `${mergedModel}-${tier}`
            : data.model?.toLowerCase().startsWith(`${mergedModel?.toLowerCase()}-`) ? data.model : mergedModel;
          return await attachLocalAccount({
            ...data,
            threadId: rawThreadId,
            nativeThreadId: binding.nativeId,
            providerInstanceId: binding.providerInstanceId,
            provider: "gemini",
            model: mergedModel,
            modelBadge: formatGeminiModelBadge(badgeModel) || data.modelBadge,
            quotaRestriction: resolveT3QuotaRestriction(rawThreadId, binding.providerThreadId, { home }),
          }, providers);
        }
        throw new Error(`暂不支持此引擎：${binding.provider}`);
      } catch (error) {
        const tier = binding.modelOptions?.find(o => ['thought_level', 'reasoningEffort'].includes(o.id))?.value;
        const badgeModel = binding.model && tier && !/-(?:low|medium|high|xhigh|ultra|max)$/i.test(binding.model)
          ? `${binding.model}-${tier}` : binding.model;
        return await attachLocalAccount({ threadId: rawThreadId, providerInstanceId: binding.providerInstanceId,
          provider: binding.provider === "antigravity" ? "gemini" : binding.provider, model: binding.model,
          modelBadge: ["antigravity", "gemini"].includes(binding.provider) ? formatGeminiModelBadge(badgeModel) : null,
          status: "unavailable", warning: error.message }, providers);
      }
    }
    const isImportedCodex = typeof rawThreadId === "string" && IMPORT_CODEX.test(rawThreadId);
    if (engine === "codex" || (engine === "auto" && isImportedCodex)) {
      try {
        const id = validateThreadId(rawThreadId);
        const data = await addCompactionEstimate(await codexReader.snapshot(id), client, previous);
        return await attachLocalAccount({ ...data, provider: "codex" }, providers);
      } catch (error) {
        if (engine === "codex") {
          return { threadId: rawThreadId, provider: "codex", status: "unavailable", warning: error.message };
        }
      }
    }

    if (engine === "auto" && rawThreadId && !isImportedCodex) {
      try {
        const id = validateThreadId(rawThreadId);
        const data = await addCompactionEstimate(await codexReader.snapshot(id), client, previous);
        if (data?.status === "ok") return await attachLocalAccount({ ...data, provider: "codex" }, providers);
      } catch (error) {
        return { threadId: rawThreadId, provider: "codex", status: "unavailable", warning: error.message };
      }
    }

    try {
      const id = rawThreadId ? (() => { try { return validateThreadId(rawThreadId); } catch { return rawThreadId; } })() : null;
      const data = await geminiReader.snapshot(id);
      return await attachLocalAccount(data, providers);
    } catch (error) {
      return {
        threadId: rawThreadId ?? null,
        provider: "gemini",
        status: "unavailable",
        source: "antigravity-transcript",
        warning: error.message,
      };
    }
  }

  return resolveSnapshot;
}
