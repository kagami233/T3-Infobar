import fs from "node:fs/promises";
import { writeSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import { createSnapshotResolver } from "./snapshot.mjs";
import { maintainLocalGeminiLogin, readLocalT3Providers } from "./t3-account.mjs";
import { selectT3Account } from "../src/t3-account.mjs";
import { buildT3Theme, buildInfoBarSvgDataUri, buildStaticIconsSvgDataUri, formatMetricsForTheme } from "./theme.mjs";

const composer = '[data-chat-composer-form]';
const picker = '[data-chat-provider-model-picker]';
const cssString = text => JSON.stringify(String(text)).replaceAll('<', '\\3c ');

export function modelLabels(model, providers) {
  const item = providers.flatMap(p => p.models ?? []).find(m => m.slug === model);
  const names = [model, item?.name].filter(Boolean);
  return [...new Set(names.flatMap(name => [name, name.replace(/^(?:gpt-|gemini\s*)/i, ''),
    name.replace(/^(?:gpt-|gemini\s*)/i, '').replaceAll('-', ' ')]))];
}

export function compactLabels(labels) {
  // CSS uses case-insensitive matches. Equal aliases must retain one representative.
  const unique = [...new Set(labels.filter(Boolean).map(label => label.toLowerCase()))];
  return unique.filter(label => !unique.some(shorter =>
    shorter.length >= 3 && shorter.length < label.length && label.includes(shorter)));
}

function modelSelector(labels, target = composer) {
  const minimal = compactLabels(labels);
  return `${target}:has(${picker}:is(${minimal.map(label => `[aria-label*=${cssString(label)} i]`).join(',')}))`;
}

function imageRule(selector, metrics) {
  const dual = Array.isArray(metrics.windows) && metrics.windows.length > 1;
  const iconsDark = dual ? 'var(--t3-icons-2-dark)' : 'var(--t3-icons-1-dark)';
  const iconsLight = dual ? 'var(--t3-icons-2-light)' : 'var(--t3-icons-1-light)';
  return `${selector} {\n  --t3-infobar-dark: url("${buildInfoBarSvgDataUri(metrics, 'dark', { omitStaticIcons: true })}"), ${iconsDark};\n  --t3-infobar-light: url("${buildInfoBarSvgDataUri(metrics, 'light', { omitStaticIcons: true })}"), ${iconsLight};\n}`;
}

function staticIconsRule() {
  return `${composer} {\n` +
    `  --t3-icons-1-dark: url("${buildStaticIconsSvgDataUri(false, 'dark')}");\n` +
    `  --t3-icons-1-light: url("${buildStaticIconsSvgDataUri(false, 'light')}");\n` +
    `  --t3-icons-2-dark: url("${buildStaticIconsSvgDataUri(true, 'dark')}");\n` +
    `  --t3-icons-2-light: url("${buildStaticIconsSvgDataUri(true, 'light')}");\n` +
    `}`;
}

// CSS reacts to the local composer's model immediately; the filesystem watcher
// supplies fresh numbers. No debug port, app patch or app restart is required.
export function buildLiveTheme({ providers = [], snapshots = [], now = Date.now(), sidebarCss = "" } = {}) {
  const theme = buildT3Theme(formatMetricsForTheme({}));
  theme.css = theme.css.replace(/background-image: url\("[^"\n]+"\);/g,
    (_, offset, source) => source.lastIndexOf(':root:not(.dark)', offset) > source.lastIndexOf('.dark [', offset)
      ? 'background-image: var(--t3-infobar-light);' : 'background-image: var(--t3-infobar-dark);');
  const rules = [staticIconsRule(), imageRule(composer, formatMetricsForTheme({}))];
  // Default to the local independent Codex connection, and to a local Gemini
  // account. Per-chat records below use the exact selected local instance.
  const providerLabelSets = new Map();
  for (const provider of ['codex', 'gemini']) {
    const native = providers.find(p => p.auth?.status === 'authenticated' &&
      (provider === 'codex' ? p.instanceId === 'codex' : ['antigravity', 'gemini'].includes(p.driver)));
    if (!native) continue;
    const models = (native.models ?? []).filter(m => provider === 'codex' || m.slug?.startsWith('gemini-'));
    const labels = compactLabels(models.flatMap(m => modelLabels(m.slug, [native])));
    if (!labels.length) continue;
    providerLabelSets.set(provider, labels);
    const model = provider === 'gemini' ? 'gemini-4-argon' : native.models?.[0]?.slug;
    const data = { provider, model, providerInstanceId: native.instanceId };
    const account = selectT3Account(providers, data, now);
    rules.push(imageRule(modelSelector(labels), formatMetricsForTheme(data, account, now)));
  }
  const active = ':is([aria-current="page"], [aria-current="true"], [data-active="true"], [data-state="active"], [aria-selected="true"])';
  for (const snapshot of snapshots) {
    if (!snapshot?.threadId || !snapshot.model) continue;
    // An imported ID contains the native UUID, which is also the sidebar key.
    const id = snapshot.threadId.split(':').at(-1);
    if (!/^[a-zA-Z0-9_-]+$/.test(id)) continue;
    const key = snapshot.environmentId ? snapshot.environmentId + ":" + snapshot.threadId : null;
    const row = key ? `[data-thread-item=${cssString(key)}]` : `[data-thread-item*=${cssString(id)}]`;
    // Search replaces sidebar rows with numbered options. Match visible messages
    // in the main timeline only, never a message in a side pane.
    const anchors = (snapshot.messageIds ?? []).map(messageId =>
      `[data-message-id=${cssString(messageId)}]:not([data-side-chat-pane] *)`);
    const scope = `:root:has(${[row + active, row + " " + active, ...anchors].join(",")})`;
    // Match any model within the same provider so intra-provider model switches
    // (e.g. Neon -> Carbon or 6.2-Sol -> 6.3-Astra) keep session telemetry visible,
    // while cross-provider handoffs (Codex <-> Gemini) immediately switch quotas.
    const labels = compactLabels([
      ...(providerLabelSets.get(snapshot.provider) ?? []),
      ...modelLabels(snapshot.model, providers),
    ]);
    const mainTarget = `${scope} ${composer}:not([data-side-chat-pane] *)`;
    const sideTarget = key ? `[data-side-chat-pane=${cssString(key)}] ${composer}` : `[data-side-chat-pane*=${cssString(id)}] ${composer}`;
    const scopedSide = key
      ? `, [data-side-chat-pane=${cssString(snapshot.threadId)}][data-infobar-env=${cssString(snapshot.environmentId)}] ${composer}`
      : "";
    const selector = modelSelector(labels, `:is(${mainTarget}, ${sideTarget}${scopedSide})`);
    const rule = imageRule(selector, formatMetricsForTheme(snapshot, snapshot.accountUsage, now));
    // T3 accepts at most 100,000 CSS characters. Most recently visited chats
    // are supplied first; others retain the provider's account-only fallback.
    if (theme.css.length + rules.join('\n').length + rule.length > 96000 - sidebarCss.length) break;
    rules.push(rule);
  }
  theme.css += '\n/* Live local model and per-chat overrides */\n' + rules.join('\n');
  if (sidebarCss) theme.css += "\n\n" + sidebarCss;
  return theme;
}

export function recentLocalThreads(home, limit = 24) {
  const db = new DatabaseSync(path.join(home, 'userdata/statev2.sqlite'), { readOnly: true });
  try {
    return db.prepare(`SELECT thread_id FROM orchestration_v2_projection_threads
      WHERE deleted_at IS NULL AND archived_at IS NULL AND thread_id NOT LIKE 'thread:subagent:%'
      ORDER BY (json_extract(payload_json, '$.lastVisitedAt') IS NOT NULL) DESC,
        COALESCE(json_extract(payload_json, '$.lastVisitedAt'), updated_at) DESC,
        updated_at DESC LIMIT ?`).all(limit).map(r => r.thread_id);
  } finally { db.close(); }
}

export async function writeLiveTheme({ home = process.env.T3CODE_HOME || path.join(os.homedir(), '.t3'),
  readRemote, resolveSnapshot = createSnapshotResolver({ home }), now = Date.now() } = {}) {
  const localId = (await fs.readFile(path.join(home, 'userdata/environment-id'), 'utf8').catch(() => '')).trim();
  const remote = readRemote?.(localId);
  const providers = await readLocalT3Providers({ home });
  const snapshots = [];
  const threads = recentLocalThreads(home);
  const db = new DatabaseSync(path.join(home, 'userdata/statev2.sqlite'), { readOnly: true });
  const anchors = new Map();
  try {
    const latest = db.prepare(`SELECT message_id FROM orchestration_v2_projection_messages
      WHERE thread_id = ? AND role = ? ORDER BY created_at DESC LIMIT 2`);
    for (const thread of threads) {
      const rows = [...latest.all(thread, 'user'), ...latest.all(thread, 'assistant')];
      anchors.set(thread, rows.map(row => row.message_id).filter(id => /^[a-zA-Z0-9_:.-]{8,180}$/.test(id)));
    }
  } catch (error) {
    console.error("Unable to read timeline anchors:", error.message);
  } finally { db.close(); }
  for (const thread of threads) {
    try {
      const snapshot = await resolveSnapshot(thread, null, null, null, { providers });
      if (snapshot) snapshots.push({ ...snapshot, environmentId: readRemote ? localId : undefined, messageIds: anchors.get(thread) });
    } catch {}
  }
  const sidebarCss = await fs.readFile(new URL("../sidebar-colors.css", import.meta.url), "utf8").catch(error => {
    if (error.code === "ENOENT") return "";
    throw error;
  });
  snapshots.unshift(...((await remote) ?? []));
  const theme = buildLiveTheme({ providers, snapshots, now, sidebarCss });
  const destination = path.join(home, 'userdata/themes/codex-infobar.json');
  const contents = JSON.stringify({ version: 1, ...theme }, null, 2) + '\n';
  let previous;
  try { previous = await fs.readFile(destination, 'utf8'); } catch {}
  if (previous !== contents) {
    await fs.mkdir(path.dirname(destination), { recursive: true });
    const temp = `${destination}.${randomUUID()}.tmp`;
    try {
      await fs.writeFile(temp, contents, { mode: 0o600, flag: 'wx' });
      await fs.rename(temp, destination);
    } finally { await fs.rm(temp, { force: true }); }
  }
  return { destination, updated: previous !== contents, providers: snapshots.map(s => ({ threadId: s.threadId, provider: s.provider, model: s.model, status: s.status })) };
}

export async function runNativeWatch({ once = false, cycleTimeoutMs = 30000 } = {}) {
  const resolveSnapshot = createSnapshotResolver();
  const readRemote = process.env.T3_INFOBAR_NATIVE_REMOTE === "1"
    ? (await import("./remote.mjs")).createRemoteReader() : undefined;
  let stopping = false;
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => { stopping = true; });
  do {
    let watchdog;
    if (!once) {
      watchdog = setTimeout(() => {
        try {
          writeSync(2, `[${new Date().toISOString()}] T3 InfoBar native refresh timed out after ${cycleTimeoutMs}ms; terminating for restart\n`);
        } catch {}
        // Bypass libuv threadpool teardown (uv_thread_join can deadlock in process.exit).
        try { process.kill(process.pid, 'SIGKILL'); } catch {}
        process.exit(1);
      }, cycleTimeoutMs);
      watchdog.unref?.();
    }
    try {
      const result = await writeLiveTheme({ resolveSnapshot, readRemote });
      if (!once) void maintainLocalGeminiLogin(process.env.T3CODE_HOME || path.join(os.homedir(), '.t3'));
      if (once) console.log(JSON.stringify(result, null, 2));
    } catch (error) {
      console.error(`T3 InfoBar native refresh failed: ${error.message}`);
      if (once) throw error;
    } finally {
      if (watchdog) clearTimeout(watchdog);
    }
    if (!once && !stopping) await new Promise(resolve => setTimeout(resolve, 2000));
  } while (!once && !stopping);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runNativeWatch({ once: process.argv.includes('--once') }).catch(() => { process.exitCode = 1; });
}
