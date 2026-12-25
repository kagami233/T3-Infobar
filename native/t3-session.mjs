import { DatabaseSync } from "node:sqlite";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
export function resolveT3Session(threadId, {
  home = process.env.T3CODE_HOME || path.join(os.homedir(), ".t3"),
  selection = null,
} = {}) {
  if (!threadId) return null;
  let db;
  try {
    db = new DatabaseSync(path.join(home, "userdata/statev2.sqlite"), { readOnly: true });
    let row;
    try {
      row = db.prepare(`
        SELECT p.driver, p.provider_instance_id, p.provider_thread_id, p.payload_json, t.payload_json AS app_payload_json
        FROM orchestration_v2_projection_threads t
        JOIN orchestration_v2_projection_provider_threads p
          ON p.provider_thread_id = t.active_provider_thread_id
        WHERE t.thread_id = ? AND t.deleted_at IS NULL
      `).get(threadId);
    } catch {
      row = db.prepare(`
        SELECT p.driver, p.provider_instance_id, p.provider_thread_id, p.payload_json
        FROM orchestration_v2_projection_threads t
        JOIN orchestration_v2_projection_provider_threads p
          ON p.provider_thread_id = t.active_provider_thread_id
        WHERE t.thread_id = ? AND t.deleted_at IS NULL
      `).get(threadId);
    }
    // The composer selection changes before active_provider_thread_id does.
    // Resolve only a binding belonging to the selected instance in this chat.
    const thread = db.prepare("SELECT * FROM orchestration_v2_projection_threads WHERE thread_id = ? AND deleted_at IS NULL").get(threadId);
    if (!thread) return null;
    const app = JSON.parse(thread.payload_json || row?.app_payload_json || "{}");
    const selected = selection ?? app.modelSelection;
    if (selected?.instanceId && !/^[a-zA-Z0-9_-]+$/.test(selected.instanceId)) return null;
    if (selected?.instanceId && selected.instanceId !== row?.provider_instance_id) {
      row = db.prepare(`SELECT * FROM orchestration_v2_projection_provider_threads
        WHERE thread_id = ? AND provider_instance_id = ?
        ORDER BY last_run_ordinal DESC, updated_at DESC LIMIT 1`).get(threadId, selected.instanceId);
      if (!row) {
        let driver = selected.driver;
        try {
          const cache = JSON.parse(fs.readFileSync(path.join(home, "caches", `${selected.instanceId}.json`), "utf8"));
          driver ??= cache.driver;
        } catch {}
        if (!driver) {
          try {
            const settings = JSON.parse(fs.readFileSync(path.join(home, "userdata/settings.json"), "utf8"));
            driver = settings.providerInstances?.find(p => p.id === selected.instanceId)?.driver;
          } catch {}
        }
        if (!driver) driver = /^(codex|antigravity|gemini)(?:_|$)/.exec(selected.instanceId)?.[1];
        row = { driver, provider_instance_id: selected.instanceId, payload_json: "{}" };
      }
    }
    if (!row?.driver) return null;
    const binding = JSON.parse(row.payload_json);
    const nativeId = binding.nativeThreadRef?.nativeId;
    const instance = row.provider_instance_id;
    if (!instance || !/^[a-zA-Z0-9_-]+$/.test(instance)) return null;
    return {
      provider: row.driver,
      providerInstanceId: instance,
      providerThreadId: row.provider_thread_id,
      nativeId,
      model: selected?.instanceId === instance ? selected.model : null,
      modelOptions: selected?.instanceId === instance ? selected.options ?? [] : [],
      contextWindowTokens: Number.isFinite(binding.contextUsage?.maxTokens) ? binding.contextUsage.maxTokens : null,
      codexHome: instance === "codex"
        ? path.join(os.homedir(), ".codex")
        : path.join(home, "userdata/providers/codex", instance, "shadow"),
    };
  } catch (error) {
    if (error.code === "ENOENT" || error.code === "ERR_SQLITE_ERROR") return null;
    throw error;
  } finally {
    db?.close();
  }
}
