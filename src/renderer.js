(() => {
  "use strict";
  const KEY = "__T3_METRICS_HUD__";
  const LEGACY_KEY = "__CODEX_METRICS_HUD__";
  const HOST_ID = "t3-metrics-hud";
  const HOST_SELECTOR = `#${HOST_ID}, #codex-metrics-hud`;
  const EXPIRY_MS = 30000;
  const ACCOUNT_EXPIRY_MS = 90000;
  const UUID = "([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})";
  const IMPORT_CODEX = new RegExp(`^import:codex(?:_[0-9a-f-]+)?:${UUID}$`, "i");
  const ROUTE = new RegExp(`^/(?:local|threads?|projects/[^/]+/threads?|hotkey-window/thread)/([^/?#]+)/?$`, "i");
  const ENVIRONMENT_ROUTE = new RegExp(`^/${UUID}(?:/([^/?#]+))?/?$`, "i");
  window[KEY]?.remove?.();
  if (window[LEGACY_KEY] && window[LEGACY_KEY] !== window[KEY]) window[LEGACY_KEY]?.remove?.();

  let collectorAt = 0;
  let position = "inside";
  let removed = false;
  let nextPaneNumber = 1;
  const snapshots = new Map();
  const instanceId = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  const LAYOUT_CSS = `
    [data-chat-composer-form]:has(#${HOST_ID}[data-position="inside"]),
    [data-slot="composer-host"]:has(> #${HOST_ID}[data-position="inside"]),
    [data-composer-layout="single-line"]:has(> [data-composer-body] > #${HOST_ID}[data-position="inside"]) {
      display: flex !important;
      flex-direction: column !important;
      --composer-surface-border-radius: var(--composer-border-radius, 20px);
      border-radius: var(--composer-border-radius, 20px) !important;
    }
  `;
  const BAR_CSS = `
    :host { display:block; min-width:0; max-width:100%; margin:6px 0;
      flex:0 0 auto; box-sizing:border-box;
      color:var(--muted-foreground, var(--color-token-text-secondary, #a6a6a6));
      font:11px/1.5 var(--font-sans, -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif); }
    :host([hidden]) { display:none !important; }
    .bar { display:flex; flex-wrap:nowrap; align-items:center; gap:3px 14px; padding:5px 10px;
      border:1px solid color-mix(in srgb,currentColor 15%,transparent); border-radius:9px;
      background:color-mix(in srgb,currentColor 3%,transparent); min-width:0; overflow-x:auto; }
    .metric { display:inline-flex; align-items:center; flex:0 0 auto; min-height:26px; gap:6px; white-space:nowrap; line-height:normal; }
    .value { display:inline-flex; align-items:center; line-height:normal; min-height:16px; }
    .icon { display:block; width:14px; height:14px; flex:0 0 14px; opacity:.85; }
    .metric:hover .icon { opacity:1; }
    .icon.quota-ring { opacity:1; width:26px; height:26px; flex-basis:26px; }
    .quota-wrap { position:relative; display:inline-grid; place-items:center; width:26px; height:26px; flex:0 0 26px; }
    .quota-label { position:absolute; inset:0; display:flex; align-items:center; justify-content:center; font-size:10.4px; line-height:normal; pointer-events:none; }
    .quota-track { stroke:currentColor; opacity:.24; }
    .quota-fill { stroke:var(--codex-hud-quota-color, #9be8c2); }
    .quota-ring[data-quota-low="true"] .quota-fill,
    .quota-ring[data-quota-low="true"] .quota-track { stroke:var(--codex-hud-quota-low-color, #f87171); }
    .quota-unknown { opacity:.5; }
    .reset-card { color:var(--codex-hud-card-color, #e9c77b); opacity:1; }
    .tier-icon { color:var(--codex-hud-tier-color, #8ab4f8); opacity:1; }
    .value, .quota-label { color:var(--foreground, var(--color-token-text-primary, inherit)); font-variant-numeric:tabular-nums; font-weight:500; }
    @media(max-width:600px) { .bar { gap:3px 10px; padding:4px 8px; } }
  `;

  function createPane(paneId) {
    const el = document.createElement("div");
    el.id = HOST_ID;
    el.setAttribute("data-t3-metrics-hud", "true");
    el.setAttribute("data-codex-metrics-hud", "true");
    el.setAttribute("data-position", position);
    el.setAttribute("data-pane-id", paneId);
    const layout = document.createElement("style");
    layout.textContent = LAYOUT_CSS;
    el.appendChild(layout);
    const root = el.attachShadow({ mode: "open" });
    const css = document.createElement("style");
    css.textContent = BAR_CSS;
    const barEl = document.createElement("div");
    barEl.className = "bar";
    barEl.setAttribute("role", "status");
    barEl.setAttribute("aria-live", "off");
    barEl.setAttribute("aria-label", "T3 InfoBar 会话统计");
    root.append(css, barEl);
    return {
      paneId,
      host: el,
      bar: barEl,
      composer: null,
      snapshot: null,
      accountSnapshot: null,
      receivedAt: 0,
      lastRoute: null,
      lastView: "",
      cardsMetric: null,
      mounted: false,
    };
  }

  const primary = createPane("primary");
  const extras = new Map();
  const panesById = new Map([["primary", primary]]);
  const managedHosts = new Set([primary.host]);

  function normalizeThreadId(raw) {
    if (typeof raw !== "string" || !raw) return null;
    const decoded = (() => { try { return decodeURIComponent(raw); } catch { return raw; } })();
    const imported = IMPORT_CODEX.exec(decoded)?.[1];
    if (imported) return imported.toLowerCase();
    if (/^thread:subagent:[a-f0-9]+$/i.test(decoded)) return decoded;
    const direct = new RegExp(`^${UUID}$`, "i").exec(decoded)?.[1];
    if (direct) return direct.toLowerCase();
    const prefixed = new RegExp(`^local:${UUID}$`, "i").exec(decoded)?.[1];
    return prefixed ? prefixed.toLowerCase() : null;
  }

  function cardTooltipText(pane, ctx) {
    const count = resetCardCount(pane, ctx);
    return `重置卡:${count === null ? "—" : `${count}张`}${pane.accountSnapshot?.sourceDescription ? `\n${pane.accountSnapshot.sourceDescription}` : ""}`;
  }

  function committedComposer(composer) {
    if (!composer) return null;
    const key = Object.getOwnPropertyNames(composer).find(k => k.startsWith("__reactFiber$"));
    let fiber = key && composer[key];
    if (!fiber) return null;
    const ancestors = new Set();
    let root;
    for (let depth = 0; fiber && depth < 512; depth++, fiber = fiber.return) {
      ancestors.add(fiber);
      if (fiber.alternate) ancestors.add(fiber.alternate);
      root = fiber;
    }
    const current = root?.stateNode?.current;
    if (!current || !ancestors.has(current)) return null;
    const pending = [{ fiber: current, parent: null }];
    let budget = 4096;
    while (pending.length && budget-- > 0) {
      const item = pending.pop();
      if (item.fiber.stateNode === composer) return item;
      for (let child = item.fiber.child; child && budget-- > 0; child = child.sibling) {
        if (ancestors.has(child)) pending.push({ fiber: child, parent: item });
      }
    }
    return null;
  }

  function composerThread(composer) {
    let emptyConversation = false;
    for (let cursor = committedComposer(composer); cursor; cursor = cursor.parent) {
      const props = cursor.fiber.memoizedProps;
      if (!props) continue;
      const threadId = normalizeThreadId(props.threadId);
      if (threadId) return { id: threadId };
      if (typeof props.hostId === "string" && props.hostId !== "local") {
        if (props.conversationId === null) return { id: null, draft: false };
        continue;
      }
      if (typeof props.conversationId === "string") return { id: normalizeThreadId(props.conversationId) };
      if (props.conversationId === null) emptyConversation = true;
    }
    return emptyConversation ? { id: null, draft: true } : null;
  }

  function composerContext(composer) {
    if (!composer) return null;
    try {
      const key = Object.getOwnPropertyNames(composer).find(k => k.startsWith("__reactFiber$"));
      let fiber = key && composer[key];
      for (let depth = 0; fiber && depth < 160; depth++, fiber = fiber.return) {
        let hook = fiber.memoizedState;
        for (let i = 0; hook && i < 60; i++, hook = hook.next) {
          const state = hook.memoizedState;
          const id = state?.projection?.thread?.id;
          const env = normalizeThreadId(state?.environmentId);
          if (env && typeof id === "string" && id) {
            return { environmentId: env, appThreadId: id, threadId: normalizeThreadId(id) };
          }
        }
      }
    } catch {}
    return null;
  }

  function getComposerSelection(composer = findComposer(), paneCtx = null) {
    try {
      const activeEnvironmentId = (paneCtx ?? composerContext(composer) ?? getThreadContext()).environmentId;
      for (let cursor = committedComposer(composer); cursor; cursor = cursor.parent) {
        const props = cursor.fiber.memoizedProps;
        const handle = props?.composerRef?.current;
        if (typeof handle?.getSendContext !== "function") continue;
        const environmentId = normalizeThreadId(props.environmentId);
        if (!environmentId || (activeEnvironmentId && environmentId !== activeEnvironmentId)) return null;
        const context = handle.getSendContext();
        const driver = context?.selectedProvider;
        const { instanceId, model } = context?.selectedModelSelection ?? {};
        if (!["codex", "antigravity", "gemini"].includes(driver) || typeof instanceId !== "string" ||
            !/^[a-zA-Z0-9_-]+$/.test(instanceId) || typeof model !== "string" || !model) return null;
        const effort = context.selectedModelSelection.options?.find(option => option.id === "thought_level")?.value;
        return { environmentId, provider: driver === "codex" ? "codex" : "gemini",
          providerInstanceId: instanceId, model, effort: typeof effort === "string" ? effort : null };
      }
    } catch {}
    return null;
  }

  function getThreadId() {
    try {
      const url = new URL(window.location.href);
      const path = url.hash.startsWith("#/") ? url.hash.slice(1).split("?")[0] : url.pathname;
      const scoped = ENVIRONMENT_ROUTE.exec(path);
      if (scoped) return normalizeThreadId(scoped[2]);
      const qThread = normalizeThreadId(url.searchParams.get("threadId") || url.searchParams.get("thread"));
      if (qThread) return qThread;
      const routeMatch = ROUTE.exec(path)?.[1];
      const direct = normalizeThreadId(routeMatch);
      if (direct) return direct;

      const t3Rows = Array.from(document.querySelectorAll('[data-thread-item][data-active="true"], [data-thread-item][data-state="active"], [data-thread-item][aria-current="page"], [data-thread-item][aria-selected="true"]'));
      if (t3Rows.length === 1) {
        const rawId = t3Rows[0].getAttribute("data-thread-id") || t3Rows[0].getAttribute("data-thread-item");
        const normalized = normalizeThreadId(rawId);
        if (normalized) return normalized;
      }

      if (url.protocol !== "app:" || !["/index.html", "/detached-window.html"].includes(path)) {
        const thread = composerThread(findComposer());
        if (thread?.id) return thread.id;
        return null;
      }
      const thread = composerThread(findComposer());
      if (thread) return thread.id;
      const initial = url.searchParams.get("initialRoute");
      if (initial && !ROUTE.test(initial.split("?")[0])) return null;
      const rows = Array.from(document.querySelectorAll('[data-app-action-sidebar-thread-active="true"]'));
      if (!rows.length) return null;
      const ids = new Set();
      for (const row of rows) {
        if (row.getAttribute("data-app-action-sidebar-thread-host-id") !== "local") return null;
        const key = row.getAttribute("data-app-action-sidebar-thread-id");
        const id = normalizeThreadId(key);
        if (!id) return null;
        ids.add(id);
      }
      return ids.size === 1 ? Array.from(ids)[0] : null;
    } catch { return null; }
  }

  function getThreadContext() {
    try {
      const url = new URL(window.location.href);
      const path = url.hash.startsWith("#/") ? url.hash.slice(1).split("?")[0] : url.pathname;
      const route = ENVIRONMENT_ROUTE.exec(path);
      if (route) return { environmentId: route[1].toLowerCase(),
        appThreadId: route[2] ? decodeURIComponent(route[2]) : null, threadId: normalizeThreadId(route[2]) };
    } catch {}
    const id = getThreadId();
    return { environmentId: null, appThreadId: id, threadId: id };
  }
  function sessionKey(value = getThreadContext()) {
    return JSON.stringify([value.environmentId ?? null, value.threadId ?? null]);
  }

  function isNewConversation(composer) {
    try {
      const url = new URL(window.location.href);
      if (composer && (composer.getAttribute?.("data-slot") === "composer-host" || composer.hasAttribute?.("data-chat-composer-form"))) {
        return true;
      }
      if (url.protocol !== "app:" || !["/index.html", "/detached-window.html"].includes(url.pathname)) return false;
      const initial = url.searchParams.get("initialRoute")?.split("?")[0];
      if (["/avatar-overlay", "/spotlight", "/global-dictation"].includes(initial)) return false;
      return composerThread(composer)?.draft === true;
    } catch { return false; }
  }

  function visible(node) {
    if (!node || managedHosts.has(node) || node.closest?.(`#${HOST_ID}`)) return false;
    if (node.closest?.('[hidden], [aria-hidden="true"]')) return false;
    const bounds = node.getBoundingClientRect();
    const computed = getComputedStyle(node);
    return bounds.width >= 180 && bounds.height > 0 && computed.display !== "none" &&
      computed.visibility !== "hidden" && bounds.bottom > 0 && bounds.top < innerHeight;
  }

  function findComposers() {
    const found = [];
    for (const node of document.querySelectorAll("[data-chat-composer-form]")) {
      if (visible(node)) found.push(node);
    }
    if (found.length) return found;
    const single = findComposer();
    return single ? [single] : [];
  }

  function findComposer() {
    for (const node of document.querySelectorAll("[data-chat-composer-form]")) {
      if (visible(node)) return node;
    }
    for (const node of document.querySelectorAll('[data-slot="composer-host"]')) {
      if (visible(node)) return node;
    }
    for (const node of document.querySelectorAll("[data-composer-body]")) {
      if (visible(node)) return node;
    }
    for (const node of document.querySelectorAll(".composer-surface-chrome")) {
      if (visible(node)) return node;
    }
    for (const editor of document.querySelectorAll('.composer-tiptap, .ProseMirror[contenteditable="true"], [role="textbox"][contenteditable="true"], textarea')) {
      if (!visible(editor)) continue;
      const composer = editor.closest?.('[data-chat-composer-form], [data-slot="composer-host"], [data-testid*="composer"], [data-composer], form');
      if (visible(composer)) return composer;
    }
    return null;
  }

  function numeric(value) {
    return typeof value === "number" && Number.isFinite(value) && value >= 0;
  }
  function tokens(value) {
    if (!numeric(value)) return "—";
    if (value >= 1000000) return `${(value / 1000000).toFixed(2)}M`;
    if (value >= 1000) return `${(value / 1000).toFixed(1)}k`;
    return String(Math.round(value));
  }
  function resetWindows(pane, ctx) {
    const source = freshAccount(pane, ctx) && Array.isArray(pane.accountSnapshot.usageResets)
      ? pane.accountSnapshot.usageResets : [];
    return source.filter(w =>
      numeric(w.resetsAt) && w.resetsAt > 0 && w.resetsAt * 1000 <= 8640000000000000);
  }
  function freshAccount(pane, ctx) {
    const account = pane.accountSnapshot;
    const snap = pane.snapshot;
    if ((account?.environmentId ?? null) !== (snap?.environmentId ?? null)) return false;
    if (account?.threadId && account.threadId !== (ctx?.threadId ?? getThreadId())) return false;
    if (account?.provider && account.provider !== snap?.provider) return false;
    if (snap?.provider === "gemini" && account?.provider !== "gemini") return false;
    if (snap?.providerInstanceId && account?.sourceInstanceId !== snap.providerInstanceId) return false;
    if (account?.model && account.model !== snap?.model) return false;
    const age = Date.now() - account?.observedAt;
    return Number.isFinite(age) && age >= 0 && age <= (account?.cached ? 7 * 86400000 : ACCOUNT_EXPIRY_MS);
  }
  function deadline(pane, ctx, w) {
    const eligible = w.limitId === "codex" ||
      (w.limitId == null && (w.limitName == null || w.limitName === "codex"));
    const cards = freshAccount(pane, ctx) && eligible && Array.isArray(pane.accountSnapshot.resetCards)
      ? pane.accountSnapshot.resetCards : [];
    const expiresAt = cards.map(card => card.expiresAt).filter(value =>
      Number.isSafeInteger(value) && value * 1000 > Date.now() && value < w.resetsAt).sort((a, b) => a - b)[0];
    return { at: expiresAt ?? w.resetsAt, card: expiresAt !== undefined };
  }
  function resetCardCount(pane, ctx) {
    const account = pane.accountSnapshot;
    if (!freshAccount(pane, ctx) || !Number.isSafeInteger(account.resetCardCount) || account.resetCardCount < 0) return null;
    const expired = (Array.isArray(account.resetCardExpiries) ? account.resetCardExpiries : [])
      .filter(at => Number.isSafeInteger(at) && at > 0 && at * 1000 <= Date.now()).length;
    return Math.max(0, account.resetCardCount - expired);
  }
  function resetCountdown(resetsAt) {
    const milliseconds = resetsAt * 1000 - Date.now();
    if (milliseconds <= 0) return "等待更新";
    const minutes = Math.ceil(milliseconds / 60000);
    const days = Math.floor(minutes / 1440);
    const hours = Math.floor(minutes % 1440 / 60);
    if (days === 0) return `${String(hours).padStart(2, "0")}时 ${String(minutes % 60).padStart(2, "0")}分`;
    return `${days}天 ${String(hours).padStart(2, "0")}时 ${String(minutes % 60).padStart(2, "0")}分`;
  }
  function windowLabel(w) {
    const minutes = w.windowMinutes;
    if (!numeric(minutes) || !minutes) return w.window === "secondary" ? "窗口 2" : "窗口 1";
    if (minutes % 1440 === 0) return `${minutes / 1440}天窗口`;
    if (minutes % 60 === 0) return `${minutes / 60}小时窗口`;
    return `${minutes}分钟窗口`;
  }
  function resetDisplay(pane, ctx) {
    const windows = resetWindows(pane, ctx);
    const multipleBuckets = new Set(windows.map(w => w.limitId)).size > 1;
    return windows.length ? windows.map(w => {
      const selected = deadline(pane, ctx, w);
      return `${multipleBuckets ? `${w.limitName || w.limitId || "用量"} ` : ""}${windows.length > 1 ? `${windowLabel(w)} ` : ""}${resetCountdown(selected.at)}:${selected.card}`;
    }).join(" / ") : "—";
  }
  function resetMetric(pane, ctx, stale = false) {
    const account = pane.accountSnapshot;
    const snap = pane.snapshot;
    if (freshAccount(pane, ctx) && account.usageState === "unsupported") {
      metric(pane, ctx, "reset", "账户用量", "查看用量", account.sourceDescription);
      return;
    }
    const windows = stale ? [] : resetWindows(pane, ctx);
    if (!windows.length) {
      metric(pane, ctx, "reset", "用量重置", "—", "");
      return;
    }
    const multipleBuckets = new Set(windows.map(w => w.limitId)).size > 1;
    const clock = new Intl.DateTimeFormat("zh-CN", {
      timeZone: "Asia/Shanghai", year: "numeric", month: "2-digit", day: "2-digit",
      hour: "2-digit", minute: "2-digit", hour12: false,
    });
    for (const w of windows) {
      const bucket = w.limitName || w.limitId;
      const current = w.resetsAt * 1000 > Date.now();
      const quotaFresh = snap?.provider !== "gemini" || Date.now() - account?.observedAt <= ACCOUNT_EXPIRY_MS ||
        (numeric(w.restrictionUntil) && w.restrictionUntil * 1000 > Date.now());
      const remaining = current && quotaFresh && numeric(w.usedPercent)
        ? Math.max(0, Math.min(100, 100 - w.usedPercent)) : null;
      const selected = deadline(pane, ctx, w);
      const sourceBadge = account?.sourceBadge ? `${account.sourceBadge} ` : "";
      const value = snap?.provider === "gemini" ? resetCountdown(selected.at)
        : `${sourceBadge}${multipleBuckets ? `${bucket || "用量"} ` : ""}${windows.length > 1 ? `${windowLabel(w)} ` : ""}${resetCountdown(selected.at)}`;
      metric(pane, ctx, "reset", selected.card ? "重置卡到期" : "用量重置", value,
        selected.card ? `${clock.format(selected.at * 1000)}（北京时间）` : resetCountdown(selected.at),
        remaining, selected.card);
    }
  }
  const icons = {
    speed: ["M3 13a9 9 0 0 1 18 0", "M12 13l4-4M6 18h12"],
    cache: ["M20 6c0 2.2-3.6 4-8 4S4 8.2 4 6s3.6-4 8-4 8 1.8 8 4Z", "M4 6v12c0 2.2 3.6 4 8 4s8-1.8 8-4V6", "M4 12c0 2.2 3.6 4 8 4s8-1.8 8-4"],
    compact: ["M12 2v6m-3-3 3 3 3-3", "M12 22v-6m-3 3 3-3 3 3", "M5 12h14"],
    context: ["m12 3-9 5 9 5 9-5-9-5Z", "m3 12 9 5 9-5", "m3 16 9 5 9-5"],
    budget: ["M4 3v6l4-3-4-3Z", "M20 3v6l-4-3 4-3Z", "M4 15v6l4-3-4-3Z", "M20 15v6l-4-3 4-3Z", "M9 12h6"],
    cards: ["M7 3h12a2 2 0 0 1 2 2v12", "M5 7h10a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V9a2 2 0 0 1 2-2Z", "M7 12h6M7 16h3"],
    tier: ["M12 3l1.9 5.8a2 2 0 0 0 1.3 1.3L21 12l-5.8 1.9a2 2 0 0 0-1.3 1.3L12 21l-1.9-5.8a2 2 0 0 0-1.3-1.3L3 12l5.8-1.9a2 2 0 0 0 1.3-1.3L12 3Z"],
  };
  function metric(pane, ctx, iconName, label, value, tooltip, remainingPercent = null, card = false) {
    const account = pane.accountSnapshot;
    if (iconName === "cards" && pane.cardsMetric) {
      const text = cardTooltipText(pane, ctx);
      if (pane.cardsMetric.title !== text) {
        pane.cardsMetric.title = text;
        pane.cardsMetric.setAttribute("aria-label", text);
      }
      if (pane.cardsMetric.children[1].textContent !== value) pane.cardsMetric.children[1].textContent = value;
      return;
    }
    const item = document.createElement("span");
    item.className = "metric";
    const hoverNames = {
      speed: "平均token输出速度",
      cache: "命中缓存",
      compact: "压缩次数",
      context: "上下文余量",
      budget: "剩余压缩余量",
      tier: "模型与思考档位",
    };
    item.title = iconName === "reset" && freshAccount(pane, ctx) && account.usageState === "unsupported"
      ? `查看账户用量\n${tooltip || ""}`
      : iconName === "reset"
      ? card ? tooltip
        : `套餐剩余：${remainingPercent === null ? "—" : Math.round(remainingPercent) + "%"}；重置剩余时间：${tooltip || value}`
      : iconName === "tier" && tooltip
        ? tooltip
        : `${hoverNames[iconName] ?? label}：${value}`;
    if (iconName === "cards") item.title = cardTooltipText(pane, ctx);
    item.setAttribute("role", "group");
    const quotaLabel = iconName === "reset" ? `；${remainingPercent !== null ? `剩余 ${Math.round(remainingPercent * 10) / 10}%` : "剩余额度未知"}` : "";
    item.setAttribute("aria-label", `${label}：${value}${quotaLabel}`);
    item.setAttribute("data-metric", iconName);
    const icon = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    const iconClass = iconName === "tier" ? "icon tier-icon" : "icon";
    for (const [name, val] of Object.entries({ class: iconClass, viewBox: "0 0 24 24", fill: "none", stroke: "currentColor", "stroke-width": "1.7", "stroke-linecap": "round", "stroke-linejoin": "round", "aria-hidden": "true", focusable: "false" })) {
      icon.setAttribute(name, val);
    }
    if (iconName === "reset") {
      icon.setAttribute("class", "icon quota-ring");
      icon.setAttribute("stroke-width", "1.8");
      icon.setAttribute("stroke-linecap", "butt");
      icon.setAttribute("data-quota-low", String(remainingPercent !== null && remainingPercent < 20));
      const circle = (attributes) => {
        const node = document.createElementNS("http://www.w3.org/2000/svg", "circle");
        for (const [name, val] of Object.entries({ cx: "12", cy: "12", r: "9", pathLength: "100", ...attributes })) node.setAttribute(name, val);
        icon.appendChild(node);
      };
      circle(remainingPercent === null
        ? { class: "quota-track quota-unknown", "stroke-dasharray": "3 4" }
        : { class: "quota-track" });
      if (remainingPercent > 0) circle({
        class: "quota-fill", "stroke-dasharray": `${remainingPercent} ${100 - remainingPercent}`,
        "stroke-dashoffset": "0",
        transform: "rotate(-90 12 12)",
      });
    } else {
      for (const shape of icons[iconName]) {
        const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
        path.setAttribute("d", shape);
        icon.appendChild(path);
      }
    }
    const usageLink = iconName === "reset" && freshAccount(pane, ctx) &&
      account.usageState === "unsupported" &&
      account.usageUrl === "https://chatgpt.com/#settings/Usage";
    const number = document.createElement(usageLink ? "a" : "span");
    number.className = "value";
    number.textContent = value;
    if (usageLink) {
      number.setAttribute("href", account.usageUrl);
      number.setAttribute("target", "_blank");
      number.setAttribute("rel", "noopener noreferrer");
      number.style.textDecoration = "underline";
      number.addEventListener?.("click", event => {
        if (typeof window.desktopBridge?.openExternal === "function") {
          event.preventDefault();
          void window.desktopBridge.openExternal("https://chatgpt.com/#settings/Usage");
        }
      });
    }
    if (iconName === "reset") {
      const wrap = document.createElement("span");
      wrap.className = "quota-wrap";
      wrap.setAttribute("aria-hidden", "true");
      const lbl = document.createElement("span");
      lbl.setAttribute("class", "quota-label");
      lbl.textContent = remainingPercent === null ? "—" : String(Math.round(remainingPercent));
      wrap.append(icon, lbl);
      item.append(wrap, number);
    } else item.append(icon, number);
    if (card) {
      const badge = document.createElementNS("http://www.w3.org/2000/svg", "svg");
      for (const [name, val] of Object.entries({ class: "icon reset-card", viewBox: "0 0 24 24", fill: "none", stroke: "currentColor", "stroke-width": "1.7", "stroke-linecap": "round", "stroke-linejoin": "round", "aria-hidden": "true", focusable: "false" })) badge.setAttribute(name, val);
      for (const shape of ["M20 9V5a2 2 0 0 0-2-2H4a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h5M2 7h18", "M22 16a6 6 0 1 1-12 0 6 6 0 0 1 12 0Z", "M16 13v3l2 1"]) {
        const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
        path.setAttribute("d", shape);
        badge.appendChild(path);
      }
      item.appendChild(badge);
    }
    if (iconName === "cards") {
      pane.cardsMetric = item;
      item.setAttribute("aria-label", cardTooltipText(pane, ctx));
    }
    if (pane.cardsMetric?.parentElement === pane.bar) pane.cardsMetric.before(item);
    else pane.bar.appendChild(item);
  }

  function renderPane(pane, ctx, stale, cached = false) {
    const snap = pane.snapshot;
    const account = pane.accountSnapshot;
    const expiredGeminiQuota = snap?.provider === "gemini" && Date.now() - account?.observedAt > ACCOUNT_EXPIRY_MS;
    const view = JSON.stringify([snap, stale, cached, freshAccount(pane, ctx) ? account : null, expiredGeminiQuota, resetDisplay(pane, ctx), resetCardCount(pane, ctx)]);
    if (view === pane.lastView) return;
    pane.lastView = view;
    const isGemini = snap?.provider === "gemini" || Boolean(snap?.modelBadge);
    if (isGemini && pane.cardsMetric) {
      pane.cardsMetric.remove();
      pane.cardsMetric = null;
    }
    for (const item of Array.from(pane.bar.children)) if (item !== pane.cardsMetric) item.remove();
    pane.bar.title = "";
    const values = stale || snap?.status !== "ok" ? {} : snap;
    metric(pane, ctx, "speed", "平均输出", numeric(values.averageOutputTps) ? `${values.averageOutputTps.toFixed(1)} tok/s` : "—",
      "输出 token ÷ 回合耗时，包含等待与工具执行；不代表模型实时生成速度。");
    const ratio = values.lastCacheRatio;
    metric(pane, ctx, "cache", "缓存", numeric(ratio) && ratio <= 1 ? `${(ratio * 100).toFixed(1)}%` : "—",
      "最近一次用量记录的缓存输入 token ÷ 总输入 token。");
    const compaction = stale ? {} : snap ?? {};
    const partialHistory = (compaction.compactionHistoryComplete ?? compaction.historyComplete) === false;
    const count = compaction.compactionCount;
    const compactCount = numeric(count) ? `${partialHistory && count > 0 ? "≥" : ""}${Math.round(count)}次` : "—";
    metric(pane, ctx, "compact", "压缩次数", compactCount,
      "按手动和自动压缩的完成记录去重。0 次表示可读日志里没有完成记录。≥ 表示已确认的最少次数。— 表示无可用数据。");
    metric(pane, ctx, "context", "上下文余量", numeric(values.contextRemainingTokens) ? `${tokens(values.contextRemainingTokens)} tok` : "—",
      `最近记录的上下文占用 ${tokens(values.contextUsedTokens)} / ${tokens(values.contextWindowTokens)} tok；上下文上限不等于压缩阈值。`);
    const reference = values.compactReference;
    const estimated = reference?.kind === "calibrated-compaction-estimate" && numeric(reference.remainingPercent);
    const budgetTooltip = reference?.source === "gemini-800k-threshold"
      ? "按 Gemini 1M 窗口的 800k (80%) 自动压缩阈值估算的剩余空间。"
      : "按配置、近期压缩记录及请求增长余量校准的估计。";
    metric(pane, ctx, "budget", "剩余压缩余量", estimated ? `≈${Math.floor(reference.remainingPercent)}%` : "—", budgetTooltip);
    resetMetric(pane, ctx, stale);
    if (isGemini) {
      const badgeValue = values.modelBadge || snap?.modelBadge || "Gemini";
      const rawModel = values.model || snap?.model;
      metric(pane, ctx, "tier", "模型与思考档位", badgeValue, `模型与思考档位：${badgeValue}${rawModel ? `（${rawModel}）` : ""}`);
    } else {
      const cards = resetCardCount(pane, ctx);
      metric(pane, ctx, "cards", "可用重置卡", cards === null ? "—" : `${cards}张`, `${account?.sourceDescription || ""}\n当前账户尚未过期的可用 Codex 重置卡数量。`);
    }
  }

  function paneContext(pane, composer) {
    if (pane === primary) return composerContext(composer) ?? getThreadContext();
    return composerContext(composer) ?? { environmentId: null, appThreadId: null, threadId: null };
  }

  function syncPane(pane, composer) {
    pane.composer = composer;
    const ctx = paneContext(pane, composer);
    const threadId = ctx.threadId;
    const key = sessionKey(ctx);
    const draft = !threadId && isNewConversation(composer);
    if (key !== pane.lastRoute) {
      const cached = snapshots.get(key);
      pane.snapshot = cached?.snapshot ?? (threadId ? { threadId, status: "unavailable" } : null);
      pane.receivedAt = cached?.receivedAt ?? Date.now();
      pane.lastRoute = key;
    }
    if (draft && !pane.snapshot) {
      pane.snapshot = { threadId: null, status: "unavailable", draft: true };
      pane.receivedAt = Date.now();
    }
    if (!threadId && !draft) {
      pane.host.remove();
      pane.mounted = false;
      return;
    }
    if (!composer?.parentElement) {
      if (document.hidden && pane.host.isConnected) return;
      pane.host.remove();
      pane.mounted = false;
      return;
    }
    pane.host.style.position = "relative";
    pane.host.style.order = position === "inside" ? "999" : "";
    pane.host.style.margin = position === "inside" ? "2px 12px 10px" : "6px 0";
    pane.host.style.maxWidth = position === "inside" ? "calc(100% - 24px)" : "100%";
    pane.host.style.alignSelf = "stretch";
    if (position === "inside") {
      if (pane.host.parentElement !== composer) composer.appendChild(pane.host);
    } else if (position === "below") {
      if (pane.host.previousElementSibling !== composer) composer.after(pane.host);
    } else if (pane.host.nextElementSibling !== composer) {
      composer.before(pane.host);
    }
    pane.mounted = true;
    const old = Date.now() - pane.receivedAt > EXPIRY_MS;
    renderPane(pane, ctx, old && Date.now() - collectorAt > EXPIRY_MS, old && Date.now() - collectorAt <= EXPIRY_MS);
  }

  function refresh() {
    if (removed) return;
    if (window[KEY] !== api) {
      api.remove();
      return;
    }
    const composers = findComposers();
    const extraComposers = new Set(composers.slice(1));
    for (const [comp, pane] of extras) {
      if (!extraComposers.has(comp)) {
        pane.host.remove();
        managedHosts.delete(pane.host);
        panesById.delete(pane.paneId);
        extras.delete(comp);
      }
    }
    for (const comp of extraComposers) {
      if (!extras.has(comp)) {
        const pane = createPane(`pane-${nextPaneNumber++}`);
        extras.set(comp, pane);
        panesById.set(pane.paneId, pane);
        managedHosts.add(pane.host);
      }
    }
    // An earlier injection can leave a host behind after its API is lost.
    for (const existing of document.querySelectorAll(HOST_SELECTOR)) {
      if (!managedHosts.has(existing)) existing.remove();
    }
    syncPane(primary, composers[0] ?? null);
    for (const [comp, pane] of extras) syncPane(pane, comp);
  }

  const timer = setInterval(refresh, 500);
  const observer = typeof MutationObserver === "function" ? new MutationObserver(refresh) : null;
  observer?.observe(document.documentElement, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: [
      "data-active",
      "data-state",
      "aria-current",
      "aria-selected",
      "data-thread-id",
      "data-app-action-sidebar-thread-active",
      "data-app-action-sidebar-thread-id",
      "data-app-action-sidebar-thread-host-id",
    ],
  });
  window.addEventListener("popstate", refresh);
  window.addEventListener("hashchange", refresh);
  window.addEventListener("focus", refresh);

  const api = {
    version: "0.3.3",
    getThreadId,
    getThreadContext,
    getComposerSelection,
    normalizeThreadId,
    getPanes() {
      refresh();
      const composers = findComposers();
      const primaryCtx = paneContext(primary, composers[0] ?? null);
      const list = [{ paneId: "primary", context: primaryCtx, selection: getComposerSelection(composers[0] ?? null, primaryCtx) }];
      for (const comp of composers.slice(1)) {
        const pane = extras.get(comp);
        if (!pane) continue;
        const ctx = paneContext(pane, comp);
        list.push({ paneId: pane.paneId, context: ctx, selection: getComposerSelection(comp, ctx) });
      }
      return list;
    },
    primeSnapshots(entries) {
      if (removed || !Array.isArray(entries)) return false;
      collectorAt = Date.now();
      for (const entry of entries.slice(-64)) {
        const id = normalizeThreadId(entry?.snapshot?.threadId);
        if (!id || !numeric(entry.receivedAt) || entry.receivedAt > Date.now()) continue;
        const key = sessionKey({ ...entry.snapshot, threadId: id });
        if ((snapshots.get(key)?.receivedAt ?? -1) > entry.receivedAt) continue;
        snapshots.delete(key);
        snapshots.set(key, { snapshot: { ...entry.snapshot, threadId: id }, receivedAt: entry.receivedAt });
        for (const pane of panesById.values()) {
          if (key === sessionKey(paneContext(pane, pane.composer))) {
            pane.snapshot = { ...entry.snapshot, threadId: id };
            pane.receivedAt = entry.receivedAt;
          }
        }
      }
      while (snapshots.size > 64) snapshots.delete(snapshots.keys().next().value);
      refresh();
      return true;
    },
    updatePaneAccount(paneId, value) {
      if (removed) return false;
      const pane = panesById.get(paneId);
      if (!pane) return false;
      pane.accountSnapshot = value && numeric(value.observedAt) ? value : null;
      refresh();
      return true;
    },
    updateAccount(value) {
      return api.updatePaneAccount("primary", value);
    },
    updatePane(paneId, value) {
      if (removed) return false;
      const pane = panesById.get(paneId);
      if (!pane || !value || typeof value !== "object") return false;
      const incomingId = normalizeThreadId(value.threadId);
      const ctx = paneContext(pane, pane.composer ?? (pane === primary ? findComposer() : null));
      const currentId = ctx.threadId;
      if ((value.environmentId ?? null) !== (ctx.environmentId ?? null)) return false;
      if ((incomingId && incomingId !== currentId) || (value.draft && currentId)) {
        refresh();
        return false;
      }
      const effectiveId = incomingId || currentId;
      pane.snapshot = { ...value, threadId: effectiveId };
      pane.receivedAt = Date.now();
      collectorAt = pane.receivedAt;
      if (effectiveId) {
        const key = sessionKey(pane.snapshot);
        snapshots.delete(key);
        snapshots.set(key, { snapshot: pane.snapshot, receivedAt: pane.receivedAt });
        if (snapshots.size > 64) snapshots.delete(snapshots.keys().next().value);
      }
      refresh();
      return pane.mounted;
    },
    update(value) {
      return api.updatePane("primary", value);
    },
    setPosition(value) {
      if (!["above", "inside", "below"].includes(value)) return false;
      position = value;
      for (const pane of panesById.values()) pane.host.setAttribute("data-position", position);
      refresh();
      return true;
    },
    getStatus() {
      const ctx = paneContext(primary, primary.composer ?? findComposer());
      return {
        mounted: primary.mounted,
        paneCount: panesById.size,
        threadId: ctx.threadId,
        environmentId: ctx.environmentId,
        provider: primary.snapshot?.provider ?? (primary.snapshot?.modelBadge ? "gemini" : "codex"),
        position,
        stale: Boolean(primary.snapshot && Date.now() - primary.receivedAt > EXPIRY_MS),
        removed,
        instanceId,
        newConversation: Boolean(primary.snapshot?.draft),
      };
    },
    remove() {
      if (removed) return true;
      removed = true;
      clearInterval(timer);
      observer?.disconnect();
      snapshots.clear();
      window.removeEventListener("popstate", refresh);
      window.removeEventListener("hashchange", refresh);
      window.removeEventListener("focus", refresh);
      for (const pane of panesById.values()) {
        pane.host.remove();
        pane.snapshot = null;
        pane.accountSnapshot = null;
        pane.mounted = false;
      }
      extras.clear();
      panesById.clear();
      managedHosts.clear();
      if (window[LEGACY_KEY] === api) delete window[LEGACY_KEY];
      if (window[KEY] === api) {
        delete window[KEY];
        window.__CODEX_METRICS_ACCOUNT__?.remove?.();
      }
      return true;
    },
  };
  window[KEY] = api;
  window[LEGACY_KEY] = api;
  refresh();
  return api.getStatus();
})();
