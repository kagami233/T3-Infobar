import { Cdp, listTargets, port } from "../src/cdp.mjs";
import { readT3Runtime } from "../src/t3-runtime.mjs";
import { RemoteMetricsReader, nativeQuotaAccount } from "../src/remote-metrics.mjs";
import { createT3AccountReader } from "../src/t3-account.mjs";
import { applyQuotaRestriction } from "../src/quota-policy.mjs";

const metrics = new RemoteMetricsReader({ discover: true });
const account = createT3AccountReader();
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;

// Read only the visible thread identifiers, never message contents.
function visibleKeys() {
  const keys = new Set();
  const route = location.hash.startsWith("#/") ? location.hash.slice(1).split("?")[0] : location.pathname;
  const match = /^\/([^/]+)\/([^/]+)\/?$/.exec(route);
  if (match) keys.add(match[1] + ":" + decodeURIComponent(match[2]));
  for (const el of document.querySelectorAll('[data-sidebar-row][aria-current="page"],[data-side-chat-pane]')) {
    keys.add(el.dataset.sidebarRow || el.dataset.sideChatPane);
  }
  // T3's split pane carries a bare app ID. Its nearest matching projection
  // provides the owning device, even when the main pane uses the same ID.
  for (const pane of document.querySelectorAll('[data-side-chat-pane]')) {
    const id = pane.dataset.sideChatPane;
    const host = pane.querySelector('[data-chat-composer-form]');
    const field = Object.keys(host ?? {}).find(k => k.startsWith("__reactFiber$"));
    let fiber = host?.[field], owner;
    for (let depth = 0; fiber && !owner && depth < 150; depth++, fiber = fiber.return) {
      let hook = fiber.memoizedState;
      for (let j = 0; hook && j < 60; j++, hook = hook.next) {
        const state = hook.memoizedState;
        if (state?.projection?.thread?.id === id && state.environmentId) {
          owner = state.environmentId;
          break;
        }
      }
    }
    if (owner) {
      keys.add(owner + ":" + id);
      if (pane.dataset.infobarEnv !== owner) pane.dataset.infobarEnv = owner;
    } else delete pane.dataset.infobarEnv;
  }
  return [...keys].filter(k => k?.includes(":")).slice(0, 6);
}

export async function remotePane(client, key, localId, {
  runtime = readT3Runtime, reader = metrics, readAccount = account,
} = {}) {
  const [environmentId, ...parts] = key.split(":");
  const threadId = parts.join(":");
  if (!uuid.test(localId) || !uuid.test(environmentId) || environmentId === localId ||
      !/^[a-z0-9_:-]{1,400}$/i.test(threadId)) return null;
  const context = { environmentId, threadId, appThreadId: threadId };
  const result = await runtime(client, context);
  if (result.localEnvironmentId !== localId || !result.projection ||
      result.projection.environmentId !== environmentId || result.projection.threadId !== threadId) return null;
  const data = await reader.read(client, result.snapshot);
  if (!data.model || !['codex','gemini'].includes(data.provider)) return null;
  const scope = { ...context, provider: data.provider, providerInstanceId: data.providerInstanceId, model: data.model };
  const quota = nativeQuotaAccount(data, scope) ?? await readAccount(client, scope).catch(() => null);
  return { ...data, ...context, localAccountOnly: true, accountUsage: applyQuotaRestriction(quota, data) };
}

// Refresh off the local watcher's critical path. A stalled remote must never
// prevent local theme updates or keep a stale snapshot visible indefinitely.
export function recentPanes(current, previous, now) {
  const byKey = new Map();
  for (const item of [...current.map(data => ({ data, at: now })), ...previous]) {
    const key = item.data.environmentId + ":" + item.data.threadId;
    if (now - item.at < 12000 && !byKey.has(key)) byKey.set(key, item);
  }
  return [...byKey.values()].slice(0, Math.max(current.length, 4));
}

export function createRemoteReader() {
  let pending, recent = [];
  let lastStatus;
  function report(status) {
    if (status !== lastStatus) console.error(new Date().toISOString(), "T3 remote:", status);
    lastStatus = status;
  }
  async function refresh(localId) {
    const started = Date.now();
    const targets = (await listTargets(port)).filter(t => /^t3code(?:-dev)?:\/\//.test(t.url));
    let remoteKeys = 0;
    const results = await Promise.allSettled(targets.map(async target => {
      const client = await new Cdp(target, port).open();
      try {
        const keys = await client.evaluate('(' + visibleKeys.toString() + ')()');
        remoteKeys += keys.filter(k => !k.startsWith(localId + ":") && uuid.test(k.split(":")[0])).length;
        return await Promise.all(keys.map(key => remotePane(client, key, localId).catch(() => null)));
      } finally { client.close(); }
    }));
    const snapshots = results.flatMap(r => r.value ?? []).filter(Boolean);
    recent = recentPanes(snapshots, recent, started);
    report(!targets.length ? "no T3 window" : results.every(r => r.status === "rejected") ? "window read failed"
      : !remoteKeys ? "no remote pane" : !snapshots.length ? "missing remote projection"
      : snapshots.map(s => [s.extraMetricsSource ?? s.source, ["averageOutputTps","lastCacheRatio","compactionCount",
          "contextRemainingTokens","compactReference"].filter(k => s[k] != null).length + "/5"].join(" ")).join(", "));
  }
  return async localId => {
    if (!pending && uuid.test(localId)) {
      pending = refresh(localId).catch(error => report(error.cause?.code === "ECONNREFUSED" ? "desktop port unavailable" : "desktop read failed")).finally(() => { pending = false; });
    }
    await Promise.race([pending, new Promise(resolve => setTimeout(resolve, 450))]);
    return recent.filter(item => Date.now() - item.at < 12000).map(item => item.data);
  };
}
