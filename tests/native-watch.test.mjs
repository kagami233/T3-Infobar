import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { DatabaseSync } from "node:sqlite";
import { buildLiveTheme, writeLiveTheme, compactLabels, modelLabels } from '../native/native-watch.mjs';
import { formatMetricsForTheme } from '../native/theme.mjs';

const now = Date.now();
const threadId = '11111111-1111-4111-8111-111111111111';
const providers = ['codex', 'antigravity'].map((driver, i) => ({
  instanceId: driver, driver, auth: { status: 'authenticated' },
  models: [{ slug: i ? 'gemini-4-argon' : 'gpt-6.1-sol', name: i ? 'Gemini 4 Argon' : 'GPT-6.1-Sol' }],
  usageLimits: { checkedAt: new Date(now).toISOString(), resetCredits: i ? undefined : { availableCount: 3 },
    windows: [{ id: i ? 'gemini-5h' : 'codex', kind: 'session', usedPercent: i ? 97 : 39,
      resetsAt: new Date(now + 3600000).toISOString(), windowDurationMins: 300 }] },
}));
const snapshots = [{ threadId, provider: 'codex', providerInstanceId: 'codex', model: 'gpt-6.1-sol',
  averageOutputTps: 42.5, compactionCount: 7 }];

test('native live theme follows composer models, scopes chat telemetry and stays within T3 CSS limits', () => {
  const theme = buildLiveTheme({ providers, snapshots, now });
  assert.ok(theme.css.includes('[data-chat-provider-model-picker]'));
  assert.ok(theme.css.includes('[data-thread-item*="' + threadId + '"]'));
  assert.ok(theme.css.includes('[aria-current="page"]'));
  assert.ok(theme.css.includes('background-image: var(--t3-infobar-dark)'));
  assert.ok(theme.css.includes('background-image: var(--t3-infobar-light)'));
  assert.ok(theme.css.length < 100000);
  const decoded = [...theme.css.matchAll(/url\("([^"\n]+)"\)/g)].map(m => decodeURIComponent(m[1])).join('\n');
  assert.ok(decoded.includes('42.5 tok/s'));
  assert.ok(decoded.includes('3张'));
  assert.ok(!decoded.includes('Argon·High'));
  assert.ok(buildLiveTheme({ providers, snapshots: Array(64).fill(snapshots[0]), now }).css.length < 100000);
});

test('local quota stays independent of the chat connection and missing local quota never uses remote limits', () => {
  const snapshot = { provider: 'codex', providerInstanceId: 'remote', quotaProviderInstanceId: 'codex',
    localAccountOnly: true, usageResets: [{ usedPercent: 90, resetsAt: (now + 3600000) / 1000 }] };
  assert.equal(formatMetricsForTheme(snapshot, null, now).remainingPercent, null);
  assert.equal(formatMetricsForTheme(snapshot, { provider: 'codex', sourceInstanceId: 'codex',
    usageResets: [{ usedPercent: 39, resetsAt: (now + 3600000) / 1000 }] }, now).remainingPercent, 61);
});

const astra = { slug: 'gpt-6.3-astra', name: 'GPT-6.3-Astra' };
const models = [{ ...providers[0], models: [astra, ...providers[0].models] }];
test('case-only aliases retain a match for the displayed Astra model', () => {
  const labels = compactLabels(modelLabels(astra.slug, models));
  assert.equal(labels.filter(label => label === '6.3 astra').length, 1);
  assert.ok(labels.includes('6.3-astra'));
});

test('search uses recent user and assistant messages and excludes side panes', async t => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 't3-native-'));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  await fs.mkdir(path.join(home, 'userdata'));
  await fs.mkdir(path.join(home, 'caches'));
  await fs.writeFile(path.join(home, 'caches/codex.json'), JSON.stringify(models[0]));
  const db = new DatabaseSync(path.join(home, 'userdata/statev2.sqlite'));
  try {
    db.exec(`CREATE TABLE orchestration_v2_projection_threads
      (thread_id, deleted_at, archived_at, payload_json, updated_at);
      CREATE TABLE orchestration_v2_projection_messages (thread_id, role, created_at, message_id);
      INSERT INTO orchestration_v2_projection_threads VALUES ('${threadId}', NULL, NULL, '{}', 1);`);
    const add = db.prepare('INSERT INTO orchestration_v2_projection_messages VALUES (?, ?, ?, ?)');
    for (const role of ['user','assistant']) for (let i = 0; i < 3; i++) add.run(threadId, role, i, role + '-msg-' + i);
  } finally { db.close(); }
  const result = await writeLiveTheme({ home, now, resolveSnapshot: async id => ({ ...snapshots[0], threadId: id }) });
  const { css } = JSON.parse(await fs.readFile(result.destination, 'utf8'));
  for (const role of ['user','assistant']) {
    assert.ok(!css.includes(role + '-msg-0'));
    for (const i of [1,2]) assert.ok(css.includes(`[data-message-id="${role}-msg-${i}"]:not([data-side-chat-pane] *)`));
  }
  assert.ok(css.includes(`[data-side-chat-pane*="${threadId}"] [data-chat-composer-form]`));
  assert.ok(css.includes('[aria-label*="6.3 astra" i]'));
});

test('Chromium resolves Astra metrics in search without leaking side-pane messages', {
  skip: !process.env.CHROME_HEADLESS_SHELL,
}, async t => {
  const folder = await fs.mkdtemp(path.join(os.tmpdir(), 't3-css-'));
  t.after(() => fs.rm(folder, { recursive: true, force: true }));
  const { css } = buildLiveTheme({ providers: models, now, snapshots: [
    { ...snapshots[0], messageIds: ['user-msg-2'] },
    { ...snapshots[0], threadId: 'side-thread', messageIds: ['side-msg-2'], averageOutputTps: 77.5 },
  ] });
  const form = '<form data-chat-composer-form><button data-chat-provider-model-picker aria-label="6.3 Astra Medium"></button></form>';
  const file = path.join(folder, 'test.html');
  await fs.writeFile(file, `<style>${css}</style><div data-message-id="user-msg-2"></div>${form}
    <div data-side-chat-pane="side-thread"><div data-message-id="side-msg-2"></div>${form}</div>
    <pre></pre><script>
    const values = () => [...document.forms].map(f => {
      const img = decodeURIComponent(getComputedStyle(f).getPropertyValue('--t3-infobar-light'));
      return img.includes('42.5 tok/s') ? 'main' : img.includes('77.5 tok/s') ? 'side' : 'none';
    });
    const before = values();
    document.querySelector('[data-message-id]').remove();
    document.querySelector('pre').textContent = [...before,...values()].join(',');
    </script>`);
  const { stdout } = await promisify(execFile)(process.env.CHROME_HEADLESS_SHELL,
    ['--headless','--user-data-dir=' + folder, '--dump-dom', file], { timeout: 15000 });
  assert.ok(stdout.includes('<pre>main,side,none,side</pre>'), stdout.match(/<pre>.*?<\/pre>/)?.[0]);
});

test('native remote reader isolates identical thread IDs and rejects a different host', async () => {
  const { remotePane } = await import('../native/remote.mjs');
  const local = '11111111-1111-4111-8111-111111111111';
  const remote = '22222222-2222-4222-8222-222222222222';
  const key = remote + ':' + threadId;
  const deps = {
    runtime: async () => ({ localEnvironmentId: local, projection: { environmentId: remote, threadId },
      snapshot: { ...snapshots[0], averageOutputTps: null } }),
    reader: { read: async (_, data) => ({ ...data, averageOutputTps: 72.4 }) },
    readAccount: async () => null,
  };
  assert.equal(await remotePane({},key,remote,deps), null);
  assert.equal(await remotePane({},key,'33333333-3333-4333-8333-333333333333',deps), null);
  const pane = await remotePane({},key,local,deps);
  assert.equal(pane.averageOutputTps,72.4);
  const { css } = buildLiveTheme({ providers, snapshots: [pane, { ...snapshots[0], environmentId: local }] });
  for (const id of [local,remote]) {
    assert.ok(css.includes(`[data-thread-item="${id}:${threadId}"]`));
    assert.ok(css.includes(`[data-side-chat-pane="${id}:${threadId}"]`));
    assert.ok(css.includes(`[data-side-chat-pane="${threadId}"][data-infobar-env="${id}"]`));
  }
  assert.ok(!css.includes(`[data-thread-item*="${threadId}"]`));
});

test('opt-in discovery checks the remote Mac identity and reads an existing collector only', async t => {
  const { RemoteMetricsReader } = await import('../src/remote-metrics.mjs');
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 't3-discover-'));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  const base = { ...snapshots[0], environmentId:'mac', appThreadId:threadId, nativeThreadId:threadId };
  const calls = [];
  const reader = new RemoteMetricsReader({ discover:true, file:path.join(home,'missing'), now:() => now,
    rpc: async (_,environmentId,method,args) => {
      calls.push(method);
      if (method === 'infobar.describe') return {environmentId, platform:{os:'darwin'},cwd:'/Users/test/work'};
      if (method === 'projects.readFile') return { contents:JSON.stringify({ version:1, environmentId,
        collectedAt:now, collectorRevision:5, entries:[{...base,status:'ok', averageOutputTps:67}] }) };
    } });
  const result = await reader.read({},base);
  assert.equal(result.averageOutputTps,67);
  assert.deepEqual(calls,['infobar.describe','projects.readFile','projects.writeFile']);
});

test('short remote pane cache preserves device identity, replaces changed bindings and expires', async () => {
  const { recentPanes } = await import('../native/remote.mjs');
  const a = { environmentId: 'a', threadId, nativeThreadId: 'old' };
  const b = { ...a, environmentId: 'b' };
  const first = recentPanes([a,b], [], 0);
  const next = recentPanes([{ ...a, nativeThreadId: 'new' }], first, 5000);
  assert.deepEqual(next.map(x => x.data.nativeThreadId), ['new','old']);
  assert.deepEqual(recentPanes([], next, 12000).map(x => x.data.environmentId), ['a']);
  assert.deepEqual(recentPanes([], next, 17000), []);
});
