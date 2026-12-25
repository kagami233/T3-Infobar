import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { GeminiQuotaReader } from "../src/gemini-quota.mjs";
import { applyQuotaRestriction } from "../src/quota-policy.mjs";
import { selectT3Account } from "../src/t3-account.mjs";
const defaultGeminiQuotaReader = new GeminiQuotaReader();

export function maintainLocalGeminiLogin(home = process.env.T3CODE_HOME || path.join(os.homedir(), ".t3")) {
  return defaultGeminiQuotaReader.maintainLogin(home);
}

export async function readLocalT3Providers({
  home = process.env.T3CODE_HOME || path.join(os.homedir(), ".t3"),
  geminiQuotaReader = defaultGeminiQuotaReader,
} = {}) {
  const cachesDir = path.join(home, "caches");
  const settingsPath = path.join(home, "userdata/settings.json");
  let configured = [];
  try {
    const settings = JSON.parse(await fs.readFile(settingsPath, "utf8"));
    if (Array.isArray(settings?.providerInstances)) configured = settings.providerInstances;
  } catch {}
  const driverMap = new Map();
  for (const item of configured) {
    if (typeof item?.id === "string" && typeof item?.driver === "string") {
      driverMap.set(item.id, item.driver);
    }
  }
  const providers = [];
  let entries = [];
  try {
    entries = await fs.readdir(cachesDir);
  } catch {
    return providers;
  }
  for (const name of entries) {
    if (!name.endsWith(".json")) continue;
    const instanceId = name.slice(0, -5);
    try {
      const raw = JSON.parse(await fs.readFile(path.join(cachesDir, name), "utf8"));
      const driver = raw.driver || driverMap.get(instanceId) ||
        (instanceId.startsWith("antigravity") ? "antigravity" : instanceId.startsWith("codex") ? "codex" : null);
      if (!driver) continue;
      let usageLimits = raw.usageLimits ?? null;
      const usable = usageLimits && !usageLimits.unavailable &&
        (usageLimits.windows?.length || usageLimits.resetCredits);
      if (!usable && ["antigravity", "gemini"].includes(driver) && raw.auth?.status === "authenticated" && geminiQuotaReader) {
        const nativeLimits = await geminiQuotaReader.read({
          providerInstanceId: instanceId,
          credentialStore: "macos-keychain",
          expectedFingerprint: process.env.T3_GEMINI_INSTANCE === instanceId ? process.env.T3_GEMINI_FINGERPRINT : null,
        }, { t3Home: home });
        if (nativeLimits?.windows?.length) usageLimits = nativeLimits;
      }
      providers.push({
        ...raw,
        instanceId,
        driver,
        usageLimits,
      });
    } catch {}
  }
  return providers;
}

export async function resolveLocalT3Account(context, {
  home = process.env.T3CODE_HOME || path.join(os.homedir(), ".t3"),
  geminiQuotaReader = defaultGeminiQuotaReader,
  providers = null,
  snapshot = null,
  now = null,
} = {}) {
  if (!context?.provider) return null;
  const list = Array.isArray(providers) ? providers : await readLocalT3Providers({ home, geminiQuotaReader });
  const effectiveNow = now ?? Date.now();
  let effectiveContext = context;
  if (!effectiveContext.providerInstanceId) {
    const fallback = list.find(p =>
      p.auth?.status === "authenticated" &&
      (context.provider === "gemini" ? ["antigravity", "gemini"].includes(p.driver) : p.driver === "codex") &&
      p.usageLimits && !p.usageLimits.unavailable
    );
    if (fallback) effectiveContext = { ...context, providerInstanceId: fallback.instanceId };
  }
  const account = selectT3Account(list, effectiveContext, effectiveNow);
  return snapshot ? applyQuotaRestriction(account, snapshot, effectiveNow) : account;
}
