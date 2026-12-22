// TabPulse — Comprehensive Automated Feature & Regression Test Suite
// Run with: npm test (or node --test tests/tabpulse.test.js)

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { ChromeMockEnv } = require('./chrome_mock.js');

const PROJECT_ROOT = path.resolve(__dirname, '..');

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function bootDashboardUI(env, { isSidePanel = false } = {}) {
  const html = fs.readFileSync(path.join(PROJECT_ROOT, 'ui/dashboard.html'), 'utf8');
  const { chrome } = env.createChromeAPI(false);

  class FakeClassList {
    constructor(initial = '') {
      this._set = new Set(initial.split(/\s+/).filter(Boolean));
    }
    add(...cls) { cls.forEach(c => this._set.add(c)); }
    remove(...cls) { cls.forEach(c => this._set.delete(c)); }
    toggle(c, force) {
      if (force !== undefined) {
        force ? this._set.add(c) : this._set.delete(c);
        return Boolean(force);
      }
      if (this._set.has(c)) { this._set.delete(c); return false; }
      this._set.add(c); return true;
    }
    contains(c) { return this._set.has(c); }
  }

  class FakeElement {
    constructor(tag = 'div', attrs = {}) {
      this.tagName = tag.toUpperCase();
      this.id = attrs.id || '';
      this.classList = new FakeClassList(attrs.class || '');
      this.dataset = {};
      for (const [k, v] of Object.entries(attrs)) {
        if (k.startsWith('data-')) {
          const dk = k.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase());
          this.dataset[dk] = v;
        }
      }
      this.textContent = '';
      this._innerHTML = '';
      this.value = attrs.value || '';
      this.checked = 'checked' in attrs;
      this.disabled = 'disabled' in attrs;
      this.title = attrs.title || '';
      this.style = { cssText: '' };
      this.children = [];
      this.listeners = {};
    }
    get className() { return Array.from(this.classList._set).join(' '); }
    set className(v) { this.classList = new FakeClassList(v || ''); }
    get innerHTML() { return this._innerHTML; }
    set innerHTML(v) {
      this._innerHTML = String(v || '');
      this.children = [];
      const classMatches = [...this._innerHTML.matchAll(/class="([^"]+)"/g)];
      for (const m of classMatches) {
        const el = new FakeElement('div', { class: m[1] });
        this.children.push(el);
      }
    }
    appendChild(child) {
      this.children.push(child);
      return child;
    }
    addEventListener(type, fn) {
      if (!this.listeners[type]) this.listeners[type] = [];
      this.listeners[type].push(fn);
    }
    async dispatchEvent(type, ev = {}) {
      ev.stopPropagation = ev.stopPropagation || (() => {});
      for (const fn of (this.listeners[type] || [])) {
        await fn(ev);
      }
    }
    async click() {
      await this.dispatchEvent('click');
    }
    focus() {}
    querySelector(sel) {
      if (sel.startsWith('.')) {
        const cls = sel.slice(1);
        for (const c of this.children) {
          if (c.classList.contains(cls)) return c;
          const nested = c.querySelector(sel);
          if (nested) return nested;
        }
      }
      return null;
    }
  }

  const byId = new Map();
  const byClass = new Map();

  const tagRegex = /<([a-zA-Z0-9]+)([^>]*)>/g;
  let m;
  while ((m = tagRegex.exec(html)) !== null) {
    const tag = m[1];
    const attrStr = m[2];
    const attrs = {};
    const attrRe = /([a-zA-Z0-9_-]+)(?:="([^"]*)")?/g;
    let am;
    while ((am = attrRe.exec(attrStr)) !== null) {
      attrs[am[1]] = am[2] !== undefined ? am[2] : '';
    }
    if (attrs.id || (attrs.class && (attrs.class.includes('strategy-btn') || attrs.class.includes('color-dot')))) {
      const el = new FakeElement(tag, attrs);
      if (attrs.id) byId.set(attrs.id, el);
      if (attrs.class) {
        for (const c of attrs.class.split(/\s+/)) {
          if (!byClass.has(c)) byClass.set(c, []);
          byClass.get(c).push(el);
        }
      }
    }
  }

  const document = {
    body: new FakeElement('body'),
    getElementById: (id) => byId.get(id) || new FakeElement('div', { id }),
    querySelectorAll: (sel) => {
      if (sel.startsWith('.')) return byClass.get(sel.slice(1)) || [];
      return [];
    },
    createElement: (tag) => new FakeElement(tag)
  };

  let windowClosedCount = 0;
  const timers = new Set();

  let getStateCalls = 0;
  const origSendMessage = chrome.runtime.sendMessage;
  chrome.runtime.sendMessage = (payload, cb) => {
    if (payload && payload.type === 'GET_STATE') getStateCalls++;
    return origSendMessage(payload, cb);
  };

  const uiSandbox = {
    chrome,
    document,
    console: { log: () => {}, warn: () => {}, error: () => {} },
    URL,
    URLSearchParams,
    Set,
    Map,
    Array,
    Object,
    Number,
    String,
    Boolean,
    Math,
    Date,
    RegExp,
    Promise,
    JSON,
    decodeURIComponent,
    encodeURIComponent,
    innerHeight: isSidePanel ? 900 : 600,
    innerWidth: 420,
    close: () => { windowClosedCount++; },
    setTimeout: (fn, ms) => { const id = setTimeout(fn, ms); timers.add(id); return id; },
    clearTimeout: (id) => { clearTimeout(id); timers.delete(id); }
  };
  uiSandbox.window = uiSandbox;
  uiSandbox.self = uiSandbox;
  uiSandbox.globalThis = uiSandbox;

  const ctx = vm.createContext(uiSandbox);
  for (const script of ['engine/dedup.js', 'engine/classifiers.js', 'ui/dashboard.js']) {
    const code = fs.readFileSync(path.join(PROJECT_ROOT, script), 'utf8');
    vm.runInContext(code, ctx, { filename: script });
  }

  return {
    uiSandbox,
    document,
    byId,
    byClass,
    getWindowClosedCount: () => windowClosedCount,
    getGetStateCalls: () => getStateCalls,
    resetGetStateCalls: () => { getStateCalls = 0; },
    cleanup: () => { for (const id of timers) clearTimeout(id); timers.clear(); }
  };
}

// ============================================================================
// SUITE 1: Grouping Strategies & Classifier (engine/classifiers.js)
// ============================================================================
describe('Suite 1: Grouping Strategies & Classifier (engine/classifiers.js)', () => {
  let env, C;

  beforeEach(async () => {
    env = new ChromeMockEnv(PROJECT_ROOT);
    await env.bootServiceWorker({ triggerOnInstalled: true });
    C = env.swCtx.TabPulseClassifier;
  });

  afterEach(() => env.clearSwTimers());

  it('1.1 Topic mode: classifies pure AI, Dev, Work tabs accurately', () => {
    const tabs = [
      { id: 1, url: 'https://chatgpt.com/c/123', title: 'ChatGPT' },
      { id: 2, url: 'https://claude.ai/chat/456', title: 'Claude' },
      { id: 3, url: 'https://stackoverflow.com/questions/1', title: 'Stack Overflow' },
      { id: 4, url: 'https://www.npmjs.com/package/react', title: 'react - npm' },
      { id: 5, url: 'https://docs.google.com/document/d/1', title: 'Roadmap - Google Docs' },
      { id: 6, url: 'https://mail.google.com/mail/u/0/', title: 'Inbox - Gmail' }
    ];
    const plan = C.buildGroupingPlan(tabs, 'topic', { minTabsPerGroup: 2, customRules: [] });
    const titles = plan.groups.map(g => g.title);
    assert.ok(titles.includes('🤖 AI & LLM'));
    assert.ok(titles.includes('💻 Dev & Cloud'));
    assert.ok(titles.includes('🗂️ Work & Productivity'));
    assert.equal(plan.groupedTabCount, 6);
  });

  it('1.2 Topic mode: soft-domain override (YouTube AI video -> AI & LLM, YouTube music -> Media)', () => {
    const aiVid = { id: 1, url: 'https://www.youtube.com/watch?v=abc', title: 'LLM Attention Is All You Need Explained - YouTube' };
    const musicVid = { id: 2, url: 'https://www.youtube.com/watch?v=def', title: 'Lofi Hip Hop Official Music Video Playlist - YouTube' };
    assert.equal(C.scoreTopicGroup(aiVid).key, 'topic:ai');
    assert.equal(C.scoreTopicGroup(musicVid).key, 'topic:media');
  });

  it('1.3 Topic mode regex: "C++" matches Dev & Cloud cleanly', () => {
    const cppTab = { id: 1, url: 'https://learncpp.com/lesson/1', title: 'Learn C++ Basics' };
    const scored = C.scoreTopicGroup(cppTab);
    assert.equal(scored && scored.key, 'topic:dev');
  });

  it('1.4 Topic mode false positive guard: "500 ml water recipe" is NOT classified as AI & LLM', () => {
    const cookingTab = { id: 1, url: 'https://allrecipes.com/recipe/bread', title: 'Sourdough Bread with 500 ml Water' };
    const scored = C.scoreTopicGroup(cookingTab);
    assert.notEqual(scored && scored.key, 'topic:ai');
  });

  it('1.5 Topic mode heuristic guard: "localnews.com" is NOT misclassified as Dev & Cloud', () => {
    const localNews = { id: 1, url: 'https://localnews.com/weather', title: 'City Weather Forecast' };
    const scored = C.scoreTopicGroup(localNews);
    assert.notEqual(scored && scored.key, 'topic:dev');
  });

  it('1.6 Topic mode soft-domain override: Wikipedia Backpropagation article overrides Docs into AI & LLM', () => {
    const wikiBackprop = { id: 1, url: 'https://en.wikipedia.org/wiki/Backpropagation', title: 'Backpropagation - Wikipedia' };
    const scored = C.scoreTopicGroup(wikiBackprop);
    assert.equal(scored && scored.key, 'topic:ai');
  });

  it('1.7 Topic mode dynamic clustering: shared keyword across different domains clusters into 🏷️ group', () => {
    const tabs = [
      { id: 1, url: 'https://site-a.example/sourdough-starter', title: 'Sourdough Starter Ratios' },
      { id: 2, url: 'https://site-b.example/baking/sourdough', title: 'Artisan Sourdough Crust' }
    ];
    const plan = C.buildGroupingPlan(tabs, 'topic', { minTabsPerGroup: 2, customRules: [] });
    assert.equal(plan.groups.length, 1);
    assert.equal(plan.groups[0].title, '🏷️ Sourdough');
  });

  it('1.8 Topic mode Pass 3: 1 NYTimes tab + 1 leftover blog article merge into 2-tab News & Reading group', () => {
    const tabs = [
      { id: 1, url: 'https://www.nytimes.com/2026/world/summit.html', title: 'Global Summit' },
      { id: 2, url: 'https://personal-site.example/blog/my-thoughts-on-cities', title: 'Reflections on Modern Urban Architecture Today' }
    ];
    const plan = C.buildGroupingPlan(tabs, 'topic', { minTabsPerGroup: 2, customRules: [] });
    const newsGroup = plan.groups.find(g => g.key === 'topic:news');
    assert.ok(newsGroup && newsGroup.tabs.length === 2);
  });

  it('1.9 System URLs: chrome://settings and about:blank are excluded from buildGroupingPlan', () => {
    const tabs = [
      { id: 1, url: 'chrome://settings/privacy', title: 'Settings' },
      { id: 2, url: 'chrome://settings/appearance', title: 'Settings - Appearance' },
      { id: 3, url: 'about:blank', title: 'about:blank' },
      { id: 4, url: 'about:blank', title: 'about:blank' }
    ];
    const plan = C.buildGroupingPlan(tabs, 'domain', { minTabsPerGroup: 2, customRules: [] });
    assert.equal(plan.totalEligibleTabs, 0);
  });

  it('1.10 Domain mode: IPv4 addresses preserve full IP as group title', () => {
    const grp = C.getDomainGroup('http://192.168.1.10:8080/admin');
    assert.equal(grp.title, '192.168.1.10');
  });

  it('1.11 Custom Rules strategy: "custom" groups ONLY matching custom rules (distinct from "topic")', () => {
    const tabs = [
      { id: 1, url: 'http://localhost:3000/app', title: 'My App' },
      { id: 2, url: 'https://chatgpt.com/c/1', title: 'ChatGPT' },
      { id: 3, url: 'https://claude.ai/chat/2', title: 'Claude' }
    ];
    const defaultSettings = {
      minTabsPerGroup: 2,
      alwaysApplyCustomRules: true,
      customRules: [{ id: 'r1', name: '⚡ Localhost Dev', color: 'cyan', pattern: 'localhost', enabled: true }]
    };
    const topicPlan = C.buildGroupingPlan(tabs, 'topic', defaultSettings);
    const customPlan = C.buildGroupingPlan(tabs, 'custom', defaultSettings);
    assert.deepEqual(Array.from(customPlan.groups.map(g => g.key)), ['custom:⚡ localhost dev']);
    assert.equal(customPlan.ungroupedTabs.length, 2);
    assert.notDeepEqual(
      Array.from(customPlan.groups.map(g => g.key)),
      Array.from(topicPlan.groups.map(g => g.key))
    );
  });

  it('1.12 Custom Rules: URL-like pattern "localhost" does NOT hijack StackOverflow titles mentioning localhost', () => {
    const tabs = [
      { id: 1, url: 'https://stackoverflow.com/questions/999', title: 'Why does localhost refuse to connect in Docker?' }
    ];
    const customRules = [{ id: 'rule-localhost', name: '⚡ Localhost Dev', color: 'cyan', pattern: 'localhost, 127.0.0.1, 0.0.0.0', enabled: true }];
    assert.equal(C.matchCustomRules(tabs[0], customRules), null);
  });

  it('1.13 Opener Tree strategy: siblings sharing openerTabId still group when parent is pinned or closed', () => {
    const pinnedParentTabs = [
      { id: 10, url: 'https://www.google.com/search?q=rust', title: 'rust - Google Search', pinned: true },
      { id: 11, url: 'https://doc.rust-lang.org/book/', title: 'Rust Book', openerTabId: 10 },
      { id: 12, url: 'https://crates.io/crates/tokio', title: 'Tokio', openerTabId: 10 },
      { id: 13, url: 'https://rust-by-example.com/', title: 'Rust by Example', openerTabId: 10 }
    ];
    const planPinned = C.buildGroupingPlan(pinnedParentTabs, 'tree', { minTabsPerGroup: 2, ignorePinned: true, customRules: [] });
    assert.equal(planPinned.groups.length, 1);
    assert.equal(planPinned.groups[0].tabs.length, 3);

    // Closed parent case (tab 10 is gone)
    const closedParentTabs = pinnedParentTabs.slice(1);
    const planClosed = C.buildGroupingPlan(closedParentTabs, 'tree', { minTabsPerGroup: 2, ignorePinned: true, customRules: [] });
    assert.equal(planClosed.groups.length, 1);
    assert.equal(planClosed.groups[0].tabs.length, 3);
  });

  it('1.14 Recency strategy: separates Active (<15m), Warm (15m-2h), and Stale (>2h)', () => {
    const now = Date.now();
    const tabs = [
      { id: 1, url: 'https://a.com', title: 'A', active: true, lastAccessed: now },
      { id: 2, url: 'https://b.com', title: 'B', active: false, lastAccessed: now - 45 * 60000 },
      { id: 3, url: 'https://c.com', title: 'C', active: false, lastAccessed: now - 180 * 60000 }
    ];
    const plan = C.buildGroupingPlan(tabs, 'recency', { minTabsPerGroup: 2, customRules: [] });
    const keys = Array.from(plan.groups.map(g => g.key)).sort();
    assert.deepEqual(keys, ['recency:active', 'recency:stale', 'recency:warm']);
  });
});

// ============================================================================
// SUITE 2: Tab Organizer, Multi-Window Scope & Undo (engine/organizer.js)
// ============================================================================
describe('Suite 2: Tab Organizer, Multi-Window Scope & Undo (engine/organizer.js)', () => {
  let env;

  beforeEach(async () => {
    env = new ChromeMockEnv(PROJECT_ROOT);
    await env.bootServiceWorker({ triggerOnInstalled: true });
  });

  afterEach(() => env.clearSwTimers());

  it('2.1 sortWithinGroups: actually reorders tabs alphabetically by URL inside the Chrome tab group', async () => {
    const w = env.seedWindow();
    env.seedTab({ windowId: w.id, url: 'https://openai.com/z-page', title: 'Z', index: 0, active: true });
    env.seedTab({ windowId: w.id, url: 'https://anthropic.com/a-page', title: 'A', index: 1 });
    env.seedTab({ windowId: w.id, url: 'https://chatgpt.com/m-page', title: 'M', index: 2 });

    await env.sendMessage({ type: 'ORGANIZE_NOW', windowId: w.id, strategy: 'topic' });

    const winTabs = (await env.swCtx.chrome.tabs.query({ windowId: w.id })).sort((a, b) => a.index - b.index);
    assert.deepEqual(winTabs.map(t => t.url), [
      'https://anthropic.com/a-page',
      'https://chatgpt.com/m-page',
      'https://openai.com/z-page'
    ]);
  });

  it('2.2 Existing group deletion race: emptying an existing group during organize safely creates fresh target group', async () => {
    const w = env.seedWindow();
    const t1 = env.seedTab({ windowId: w.id, url: 'https://chatgpt.com/c/1', title: 'ChatGPT', active: true });
    env.seedTab({ windowId: w.id, url: 'https://claude.ai/chat/2', title: 'Claude' });
    env.seedTab({ windowId: w.id, url: 'https://openai.com/research', title: 'OpenAI' });
    env.seedTab({ windowId: w.id, url: 'https://stackoverflow.com/q/1', title: 'SO 1' });
    env.seedTab({ windowId: w.id, url: 'https://www.npmjs.com/package/vite', title: 'Vite' });

    env.seedGroup({ windowId: w.id, title: '💻 Dev & Cloud', color: 'purple', tabIds: [t1.id] });

    await env.sendMessage({ type: 'ORGANIZE_NOW', windowId: w.id, strategy: 'topic' });

    const groups = await env.swCtx.chrome.tabGroups.query({ windowId: w.id });
    assert.ok(groups.find(g => g.title === '💻 Dev & Cloud'));
    assert.ok(groups.find(g => g.title === '🤖 AI & LLM'));
  });

  it('2.3 Manually collapsed groups stay collapsed during Organize when autoCollapseInactive=false', async () => {
    const w = env.seedWindow();
    const t1 = env.seedTab({ windowId: w.id, url: 'https://chatgpt.com/1', title: 'ChatGPT', active: false });
    const t2 = env.seedTab({ windowId: w.id, url: 'https://claude.ai/2', title: 'Claude', active: false });
    env.seedTab({ windowId: w.id, url: 'https://stackoverflow.com/1', title: 'SO', active: true });
    env.seedTab({ windowId: w.id, url: 'https://npmjs.com/pkg/a', title: 'npm', active: false });

    env.seedGroup({ windowId: w.id, title: '🤖 AI & LLM', color: 'cyan', collapsed: true, tabIds: [t1.id, t2.id] });

    await env.sendMessage({ type: 'ORGANIZE_NOW', windowId: w.id, strategy: 'topic' });

    const updatedAI = (await env.swCtx.chrome.tabGroups.query({ windowId: w.id })).find(g => g.title === '🤖 AI & LLM');
    assert.equal(updatedAI.collapsed, true);
  });

  it('2.4 Multi-window scope="all": Live Preview matches Organize Now counts exactly', async () => {
    const w1 = env.seedWindow({ focused: true });
    const w2 = env.seedWindow({ focused: false });
    env.seedTab({ windowId: w1.id, url: 'https://chatgpt.com/1', title: 'ChatGPT', active: true });
    env.seedTab({ windowId: w2.id, url: 'https://claude.ai/2', title: 'Claude', active: true });

    await env.sendMessage({ type: 'UPDATE_SETTINGS', settings: { scope: 'all', minTabsPerGroup: 2 } });
    const state = await env.sendMessage({ type: 'GET_STATE', windowId: w1.id });
    const orgRes = await env.sendMessage({ type: 'ORGANIZE_NOW', windowId: w1.id, strategy: 'topic' });

    assert.equal(state.plan.groups.length, orgRes.result.groupsCount);
    assert.equal(state.plan.groupedTabCount, orgRes.result.groupedTabCount);
  });

  it('2.5 ORGANIZE_SINGLE_GROUP in scope="all": groups Window 2 tabs inside Window 2 without yanking across windows', async () => {
    const w1 = env.seedWindow({ focused: true });
    const w2 = env.seedWindow({ focused: false });
    const t1 = env.seedTab({ windowId: w1.id, url: 'https://chatgpt.com/1', title: 'ChatGPT', active: true });
    const t2 = env.seedTab({ windowId: w2.id, url: 'https://claude.ai/2', title: 'Claude', active: true });
    const t3 = env.seedTab({ windowId: w2.id, url: 'https://openai.com/3', title: 'OpenAI' });

    await env.sendMessage({ type: 'UPDATE_SETTINGS', settings: { scope: 'all' } });
    const state = await env.sendMessage({ type: 'GET_STATE', windowId: w1.id });
    const w2AiGrp = state.plan.groups.find(g => g.key === 'topic:ai' && g.windowId === w2.id);
    assert.ok(w2AiGrp, 'Expected Window 2 AI group in multi-window preview');

    // Trigger ORGANIZE_SINGLE_GROUP from Window 1's popup with Window 2's tabs AND test cross-window tabIds safety
    await env.sendMessage({
      type: 'ORGANIZE_SINGLE_GROUP',
      windowId: w1.id,
      tabIds: [t1.id, t2.id, t3.id],
      title: w2AiGrp.title,
      color: w2AiGrp.color
    });

    assert.equal((await env.swCtx.chrome.tabs.get(t1.id)).windowId, w1.id);
    assert.equal((await env.swCtx.chrome.tabs.get(t2.id)).windowId, w2.id);
    assert.equal((await env.swCtx.chrome.tabs.get(t3.id)).windowId, w2.id);
  });

  it('2.6 UNDO_LAST: restores both original tab indices and original group membership cleanly', async () => {
    const w = env.seedWindow();
    const tA = env.seedTab({ windowId: w.id, url: 'https://chatgpt.com/1', title: 'ChatGPT', index: 0, active: true });
    const tB = env.seedTab({ windowId: w.id, url: 'https://stackoverflow.com/1', title: 'SO', index: 1 });
    const tC = env.seedTab({ windowId: w.id, url: 'https://claude.ai/1', title: 'Claude', index: 2 });
    const tD = env.seedTab({ windowId: w.id, url: 'https://npmjs.com/pkg/a', title: 'npm', index: 3 });

    env.seedGroup({ windowId: w.id, title: 'My Original Group', color: 'green', tabIds: [tB.id, tC.id] });

    await env.sendMessage({ type: 'ORGANIZE_NOW', windowId: w.id, strategy: 'topic' });
    await env.swCtx.chrome.tabs.move(tA.id, { index: 0 });
    await env.swCtx.chrome.tabs.move(tB.id, { index: 1 });
    await env.swCtx.chrome.tabs.move(tD.id, { index: 2 });
    await env.swCtx.chrome.tabs.move(tC.id, { index: 3 });

    const undoRes = await env.sendMessage({ type: 'UNDO_LAST' });
    assert.equal(undoRes.result.restored, true);

    const afterA = await env.swCtx.chrome.tabs.get(tA.id);
    const afterB = await env.swCtx.chrome.tabs.get(tB.id);
    const afterC = await env.swCtx.chrome.tabs.get(tC.id);
    const afterD = await env.swCtx.chrome.tabs.get(tD.id);

    assert.equal(afterA.groupId, -1);
    assert.equal(afterD.groupId, -1);
    assert.notEqual(afterB.groupId, -1);
    assert.equal(afterB.groupId, afterC.groupId);
    assert.deepEqual([afterA.index, afterB.index, afterC.index, afterD.index], [0, 1, 2, 3]);
  });

  it('2.7 Collapse All, Expand All, and Ungroup All work properly while respecting active group', async () => {
    const w = env.seedWindow();
    env.seedTab({ windowId: w.id, url: 'https://chatgpt.com/1', active: true });
    env.seedTab({ windowId: w.id, url: 'https://claude.ai/1' });
    env.seedTab({ windowId: w.id, url: 'https://stackoverflow.com/1' });
    env.seedTab({ windowId: w.id, url: 'https://npmjs.com/1' });

    await env.sendMessage({ type: 'ORGANIZE_NOW', windowId: w.id, strategy: 'topic' });
    await env.sendMessage({ type: 'COLLAPSE_ALL', collapsed: true, windowId: w.id });

    let groups = await env.swCtx.chrome.tabGroups.query({ windowId: w.id });
    assert.equal(groups.find(g => g.title === '🤖 AI & LLM').collapsed, false);
    assert.equal(groups.find(g => g.title === '💻 Dev & Cloud').collapsed, true);

    await env.sendMessage({ type: 'COLLAPSE_ALL', collapsed: false, windowId: w.id });
    groups = await env.swCtx.chrome.tabGroups.query({ windowId: w.id });
    assert.ok(groups.every(g => !g.collapsed));

    await env.sendMessage({ type: 'UNGROUP_ALL', windowId: w.id });
    groups = await env.swCtx.chrome.tabGroups.query({ windowId: w.id });
    assert.equal(groups.length, 0);
  });
});

// ============================================================================
// SUITE 3: Duplicate Radar, Normalizer & Auto-Clean (engine/dedup.js)
// ============================================================================
describe('Suite 3: Duplicate Radar, Normalizer & Auto-Clean (engine/dedup.js)', () => {
  let env, D;

  beforeEach(async () => {
    env = new ChromeMockEnv(PROJECT_ROOT);
    await env.bootServiceWorker({ triggerOnInstalled: true });
    D = env.swCtx.TabPulseDedup;
  });

  afterEach(() => env.clearSwTimers());

  it('3.1 Smart URL normalization: strips utm_*, fbclid, www, trailing slash, and #hash', () => {
    const u1 = D.normalizeUrl('https://www.example.com/blog/post/?utm_source=twitter&fbclid=123#top');
    const u2 = D.normalizeUrl('https://example.com/blog/post#comments');
    assert.equal(u1, u2);
  });

  it('3.2 Port preservation: localhost:3000 and localhost:8080 are distinct URLs', () => {
    const u1 = D.normalizeUrl('http://localhost:3000/');
    const u2 = D.normalizeUrl('http://localhost:8080/');
    assert.notEqual(u1, u2);
    assert.equal(u1, 'localhost:3000/');
    assert.equal(u2, 'localhost:8080/');
  });

  it('3.3 Repeated query params: normalizeUrl deduplicates keys cleanly (?tag=a&tag=b)', () => {
    const u1 = D.normalizeUrl('https://example.com/search?tag=a&tag=b');
    const u2 = D.normalizeUrl('https://example.com/search?tag=b&tag=a');
    assert.equal(u1, 'example.com/search?tag=a&tag=b');
    assert.equal(u1, u2);
  });

  it('3.4 includeTitleMatch: detects BOTH exact-URL duplicates (differing titles) AND same-host title matches', () => {
    const tabs = [
      { id: 1, url: 'https://mail.google.com/mail/u/0/#inbox', title: '(3) Inbox - Gmail', lastAccessed: 1000 },
      { id: 2, url: 'https://mail.google.com/mail/u/0/#inbox', title: 'Inbox - Gmail', lastAccessed: 2000 },
      { id: 3, url: 'https://docs.example.com/v1/guide', title: 'Quickstart Guide', lastAccessed: 1000 },
      { id: 4, url: 'https://docs.example.com/v2/guide', title: 'Quickstart Guide', lastAccessed: 2000 }
    ];
    const res = D.findDuplicateClusters(tabs, { includeTitleMatch: true, ignoreHash: true });
    assert.equal(res.clusters.length, 2);
    assert.equal(res.totalDuplicateTabsToClose, 2);
  });

  it('3.5 keepPolicy="newest": newly created background tab (missing lastAccessed) is kept over older tab', () => {
    const tabs = [
      { id: 10, url: 'https://example.com/doc', title: 'Doc', lastAccessed: 1700000000000 },
      { id: 50, url: 'https://example.com/doc', title: 'Doc', lastAccessed: undefined }
    ];
    const res = D.findDuplicateClusters(tabs, { keepPolicy: 'newest' });
    assert.equal(res.clusters[0].keepTabId, 50);
  });

  it('3.6 CLEAN_DUPLICATES resilience: stale/already-closed tabId does not crash or block remaining removals', async () => {
    const w = env.seedWindow();
    env.seedTab({ windowId: w.id, url: 'https://example.com/a', active: true });
    const t2 = env.seedTab({ windowId: w.id, url: 'https://example.com/a' });

    const resp = await env.sendMessage({ type: 'CLEAN_DUPLICATES', tabIds: [t2.id, 999999] }, 500);
    assert.equal(resp.ok, true);
    assert.equal(resp.closedCount, 1);
    assert.equal(env.tabs.length, 1);
  });

  it('3.7 Auto-Clean Duplicates onUpdated is consistent with findDuplicateClusters on ignorePinned=true', async () => {
    const w = env.seedWindow();
    env.seedTab({ windowId: w.id, url: 'https://example.com/app', pinned: true, active: false });
    const newTab = env.seedTab({ windowId: w.id, url: 'https://example.com/app', pinned: false, active: true });

    await env.sendMessage({
      type: 'UPDATE_SETTINGS',
      settings: { autoMode: true, autoPreventDuplicates: true, ignorePinned: true }
    });

    const clusters = D.findDuplicateClusters(env.tabs, { ignorePinned: true });
    await env.emitTabUpdated(newTab.id, { url: 'https://example.com/app', status: 'complete' });
    const newTabStillExists = env.tabs.some(t => t.id === newTab.id);

    assert.equal(clusters.totalDuplicateTabsToClose === 0, newTabStillExists);
  });
});

// ============================================================================
// SUITE 4: Smart RAM Saver (Tab Sleeper) & Auto-Sleep (engine/sleeper.js)
// ============================================================================
describe('Suite 4: Smart RAM Saver (Tab Sleeper) & Auto-Sleep (engine/sleeper.js)', () => {
  let env, S;

  beforeEach(async () => {
    env = new ChromeMockEnv(PROJECT_ROOT);
    await env.bootServiceWorker({ triggerOnInstalled: true });
    S = env.swCtx.TabPulseSleeper;
  });

  afterEach(() => env.clearSwTimers());

  it('4.1 isSleepEligible protects active, pinned, audible, discarded, and chrome:// tabs', () => {
    assert.equal(S.isSleepEligible({ id: 1, url: 'https://a.com', active: true }), false);
    assert.equal(S.isSleepEligible({ id: 2, url: 'https://a.com', pinned: true }, { ignorePinned: true }), false);
    assert.equal(S.isSleepEligible({ id: 3, url: 'https://a.com', audible: true }), false);
    assert.equal(S.isSleepEligible({ id: 4, url: 'https://a.com', discarded: true }), false);
    assert.equal(S.isSleepEligible({ id: 5, url: 'chrome://settings' }), false);
    assert.equal(S.isSleepEligible({ id: 6, url: 'https://a.com' }), true);
  });

  it('4.2 getRamStats respects settings.ignorePinned=false (matches Sleep Idle count)', async () => {
    const w = env.seedWindow();
    env.seedTab({ windowId: w.id, url: 'https://active.com', active: true });
    env.seedTab({ windowId: w.id, url: 'https://pinned.com', pinned: true, active: false });

    await env.sendMessage({ type: 'UPDATE_SETTINGS', settings: { ignorePinned: false } });
    const state = await env.sendMessage({ type: 'GET_STATE', windowId: w.id });
    const sleepRes = await env.sendMessage({ type: 'SLEEP_INACTIVE', windowId: w.id, minIdleMinutes: 0 });

    assert.equal(state.ramStats.eligibleToSleepCount, 1);
    assert.equal(state.ramStats.eligibleToSleepCount, sleepRes.result.sleptCount);
  });

  it('4.3 isSleepEligible protects autoDiscardable=false and status="loading" tabs', () => {
    assert.equal(S.isSleepEligible({ id: 1, url: 'https://form.com', autoDiscardable: false, status: 'complete' }), false);
    assert.equal(S.isSleepEligible({ id: 2, url: 'https://slow.com', autoDiscardable: true, status: 'loading' }), false);
  });

  it('4.4 Auto-Sleep chrome.alarms does NOT reset countdown on unrelated setting changes', async () => {
    await env.sendMessage({ type: 'UPDATE_SETTINGS', settings: { autoSleepMinutes: 30 } });
    const countAfterEnable = env.alarmCreateCount;

    await env.sendMessage({ type: 'UPDATE_SETTINGS', settings: { strategy: 'domain' } });
    await env.sendMessage({ type: 'UPDATE_SETTINGS', settings: { sortWithinGroups: false } });
    await env.sendMessage({ type: 'UPDATE_SETTINGS', settings: { minTabsPerGroup: 3 } });

    assert.equal(env.alarmCreateCount, countAfterEnable);
  });

  it('4.5 Auto-Sleep alarm respects scope="current" and leaves other windows awake', async () => {
    const w1 = env.seedWindow({ focused: true });
    const w2 = env.seedWindow({ focused: false });
    const oldTime = Date.now() - 60 * 60000;
    env.seedTab({ windowId: w1.id, url: 'https://w1-active.com', active: true });
    const w1Idle = env.seedTab({ windowId: w1.id, url: 'https://w1-idle.com', active: false, lastAccessed: oldTime });
    env.seedTab({ windowId: w2.id, url: 'https://w2-active.com', active: true });
    const w2Idle = env.seedTab({ windowId: w2.id, url: 'https://w2-idle.com', active: false, lastAccessed: oldTime });

    await env.sendMessage({ type: 'UPDATE_SETTINGS', settings: { scope: 'current', autoSleepMinutes: 15 } });
    await env.emitAlarm('tabpulse_auto_sleep_alarm');

    assert.equal((await env.swCtx.chrome.tabs.get(w1Idle.id)).discarded, true);
    assert.equal((await env.swCtx.chrome.tabs.get(w2Idle.id)).discarded, false);
  });
});

// ============================================================================
// SUITE 5: Focus Mode (engine/sleeper.js + background.js)
// ============================================================================
describe('Suite 5: Focus Mode (engine/sleeper.js + background.js)', () => {
  let env;

  beforeEach(async () => {
    env = new ChromeMockEnv(PROJECT_ROOT);
    await env.bootServiceWorker({ triggerOnInstalled: true });
  });

  afterEach(() => env.clearSwTimers());

  it('5.1 Focus Mode: groups & sleeps distractions, switches active tab, sets FOC badge & icon', async () => {
    const w = env.seedWindow();
    const work = env.seedTab({ windowId: w.id, url: 'https://github.com/org/repo', title: 'Repo', active: false });
    env.seedTab({ windowId: w.id, url: 'https://x.com/home', title: 'X', active: true });
    env.seedTab({ windowId: w.id, url: 'https://reddit.com/r/all', title: 'Reddit', active: false });

    const res = await env.sendMessage({ type: 'ACTIVATE_FOCUS_MODE', windowId: w.id });
    assert.equal(res.focusModeActive, true);
    assert.equal(res.result.groupedDistractions, 2);
    assert.equal(res.result.sleptTabs, 2);
    assert.equal((await env.swCtx.chrome.tabs.get(work.id)).active, true);
    assert.equal(env.actionState.badgeText, 'FOC');
    assert.equal(env.actionState.icon[16], 'icons/focus16.png');
  });

  it('5.2 Focus Mode: pauses News, X/Twitter, and YouTube tabs even when titles mention AI/tech, and sleeps playing YouTube videos while sparing Spotify music', async () => {
    const w = env.seedWindow();
    env.seedTab({ windowId: w.id, url: 'https://github.com/org/repo', active: true });
    const nyt = env.seedTab({ windowId: w.id, url: 'https://www.nytimes.com/2026/headline', title: 'Breaking News - NYTimes' });
    const xAi = env.seedTab({ windowId: w.id, url: 'https://x.com/karpathy/status/1', title: 'LLM Agents & Coding Tips / X', status: 'loading' });
    const ytPlaying = env.seedTab({ windowId: w.id, url: 'https://www.youtube.com/watch?v=ai', title: 'LLM Transformer Architecture Explained - YouTube', audible: true });
    const spotify = env.seedTab({ windowId: w.id, url: 'https://open.spotify.com/playlist/123', title: 'Lo-fi Focus Beats - Spotify', audible: true });

    const res = await env.sendMessage({ type: 'ACTIVATE_FOCUS_MODE', windowId: w.id });
    assert.equal(res.result.groupedDistractions, 3);
    assert.equal((await env.swCtx.chrome.tabs.get(nyt.id)).discarded, true);
    assert.equal((await env.swCtx.chrome.tabs.get(xAi.id)).discarded, true, 'Loading X.com AI tweet should be paused & slept');
    assert.equal((await env.swCtx.chrome.tabs.get(ytPlaying.id)).discarded, true, 'Playing YouTube video should be silenced & slept in Focus Mode');
    assert.equal((await env.swCtx.chrome.tabs.get(spotify.id)).discarded, false, 'Playing Spotify music should stay audible');
    assert.equal((await env.swCtx.chrome.tabs.get(spotify.id)).groupId, -1, 'Playing Spotify music should not be tucked into Paused (Focus)');
  });

  it('5.2b Focus Mode in distraction-only window: opens clean New Tab so Paused group collapses & sleeps all distractions', async () => {
    const w = env.seedWindow();
    const xTab = env.seedTab({ windowId: w.id, url: 'https://x.com/home', title: 'Home / X', active: true });
    const ytTab = env.seedTab({ windowId: w.id, url: 'https://www.youtube.com/watch?v=123', title: 'Video - YouTube' });

    const res = await env.sendMessage({ type: 'ACTIVATE_FOCUS_MODE', windowId: w.id });
    assert.equal(res.result.groupedDistractions, 2);
    assert.equal(res.result.collapsedGroups, 1);
    assert.equal(res.result.sleptTabs, 2);
    const groups = await env.swCtx.chrome.tabGroups.query({ windowId: w.id });
    assert.equal(groups.find(g => g.title === '🎯 Paused (Focus)').collapsed, true);
    assert.equal((await env.swCtx.chrome.tabs.get(xTab.id)).discarded, true);
    assert.equal((await env.swCtx.chrome.tabs.get(ytTab.id)).discarded, true);
  });

  it('5.3 Focus Mode: word-boundary WORK_GROUP_REGEX does NOT falsely expand "Retail Wishlist"', async () => {
    const w = env.seedWindow();
    env.seedTab({ windowId: w.id, url: 'https://github.com/org/repo', active: true });
    const retail1 = env.seedTab({ windowId: w.id, url: 'https://nordstrom.com/shoes', title: 'Shoes' });
    const retailGrp = env.seedGroup({ windowId: w.id, title: 'Retail Wishlist', color: 'yellow', collapsed: true, tabIds: [retail1.id] });

    await env.sendMessage({ type: 'ACTIVATE_FOCUS_MODE', windowId: w.id });
    assert.equal((await env.swCtx.chrome.tabGroups.get(retailGrp.id)).collapsed, true);
  });

  it('5.4 Focus Mode + Auto Mode: tab updates in Auto Mode preserve "🎯 Paused (Focus)" group', async () => {
    const w = env.seedWindow();
    const work1 = env.seedTab({ windowId: w.id, url: 'https://chatgpt.com/1', title: 'ChatGPT', active: true });
    env.seedTab({ windowId: w.id, url: 'https://claude.ai/2', title: 'Claude' });
    env.seedTab({ windowId: w.id, url: 'https://x.com/home', title: 'X' });
    env.seedTab({ windowId: w.id, url: 'https://reddit.com/r/all', title: 'Reddit' });

    await env.sendMessage({ type: 'UPDATE_SETTINGS', settings: { autoMode: true } });
    await env.sendMessage({ type: 'ACTIVATE_FOCUS_MODE', windowId: w.id });

    await env.emitTabUpdated(work1.id, { status: 'complete' });
    await sleep(650);

    const groups = await env.swCtx.chrome.tabGroups.query({ windowId: w.id });
    const focusGrp = groups.find(g => g.title === '🎯 Paused (Focus)');
    assert.ok(focusGrp && focusGrp.collapsed);
  });

  it('5.5 Focus Mode deactivation: restores distractions back to pre-Focus groups & removes "🎯 Paused (Focus)"', async () => {
    const w = env.seedWindow();
    env.seedTab({ windowId: w.id, url: 'https://github.com/org/repo', active: true });
    const d1 = env.seedTab({ windowId: w.id, url: 'https://x.com/1', title: 'X' });
    const d2 = env.seedTab({ windowId: w.id, url: 'https://reddit.com/1', title: 'Reddit' });
    const d3 = env.seedTab({ windowId: w.id, url: 'https://amazon.com/cart', title: 'Amazon Cart' });
    env.seedGroup({ windowId: w.id, title: '💬 Social & Comms', color: 'orange', tabIds: [d1.id, d2.id] });

    await env.sendMessage({ type: 'ACTIVATE_FOCUS_MODE', windowId: w.id });
    await env.sendMessage({ type: 'ACTIVATE_FOCUS_MODE', windowId: w.id });

    const groups = await env.swCtx.chrome.tabGroups.query({ windowId: w.id });
    assert.equal(groups.some(g => g.title === '🎯 Paused (Focus)'), false);
    const restoredSocial = groups.find(g => g.title === '💬 Social & Comms');
    assert.ok(restoredSocial, 'Pre-Focus Social group should be restored');
    assert.equal((await env.swCtx.chrome.tabs.get(d1.id)).groupId, restoredSocial.id);
    assert.equal((await env.swCtx.chrome.tabs.get(d3.id)).groupId, -1, 'Originally ungrouped tab should return ungrouped');
  });
});

// ============================================================================
// SUITE 6: Workspace Sessions (engine/sessions.js + background.js)
// ============================================================================
describe('Suite 6: Workspace Sessions (engine/sessions.js + background.js)', () => {
  let env;

  beforeEach(async () => {
    env = new ChromeMockEnv(PROJECT_ROOT);
    await env.bootServiceWorker({ triggerOnInstalled: true });
  });

  afterEach(() => env.clearSwTimers());

  it('6.1 Save, closeAfterSave (with safe new tab), Restore, and Delete workspace', async () => {
    const w = env.seedWindow();
    const t1 = env.seedTab({ windowId: w.id, url: 'https://chatgpt.com/1', title: 'ChatGPT', active: true });
    const t2 = env.seedTab({ windowId: w.id, url: 'https://claude.ai/2', title: 'Claude' });
    env.seedGroup({ windowId: w.id, title: 'My Research', color: 'cyan', collapsed: true, tabIds: [t1.id, t2.id] });

    const saveRes = await env.sendMessage({
      type: 'SAVE_WORKSPACE',
      name: 'Research Sprint',
      windowId: w.id,
      closeAfterSave: true
    });
    assert.equal(saveRes.ok, true);
    assert.equal(saveRes.session.tabCount, 2);

    const win1Tabs = await env.swCtx.chrome.tabs.query({ windowId: w.id });
    assert.equal(win1Tabs.length, 1);
    assert.equal(win1Tabs[0].url, 'chrome://newtab/');

    const restoreRes = await env.sendMessage({
      type: 'RESTORE_WORKSPACE',
      sessionId: saveRes.session.id,
      inNewWindow: true
    });
    assert.equal(restoreRes.ok, true);
    assert.equal(restoreRes.restoredTabs, 2);

    const delRes = await env.sendMessage({ type: 'DELETE_WORKSPACE', sessionId: saveRes.session.id });
    assert.equal(delRes.sessions.length, 0);
  });

  it('6.2 Workspace Restore preserves saved group collapsed=true state for inactive groups', async () => {
    const w = env.seedWindow();
    env.seedTab({ windowId: w.id, url: 'https://github.com/main', title: 'Main', active: true });
    const t2 = env.seedTab({ windowId: w.id, url: 'https://chatgpt.com/1', title: 'ChatGPT' });
    const t3 = env.seedTab({ windowId: w.id, url: 'https://claude.ai/2', title: 'Claude' });
    env.seedGroup({ windowId: w.id, title: 'Collapsed Notes', color: 'purple', collapsed: true, tabIds: [t2.id, t3.id] });

    const saveRes = await env.sendMessage({ type: 'SAVE_WORKSPACE', name: 'Test', windowId: w.id, closeAfterSave: false });
    await env.sendMessage({ type: 'RESTORE_WORKSPACE', sessionId: saveRes.session.id, inNewWindow: true });

    const newWin = env.windows[env.windows.length - 1];
    const groups = await env.swCtx.chrome.tabGroups.query({ windowId: newWin.id });
    assert.equal(groups.find(g => g.title === 'Collapsed Notes').collapsed, true);
  });

  it('6.3 Workspace Restore + Auto Mode: Auto Mode does NOT overwrite restored custom workspace groups', async () => {
    const w = env.seedWindow();
    const t1 = env.seedTab({ windowId: w.id, url: 'https://chatgpt.com/1', title: 'ChatGPT', active: true });
    const t2 = env.seedTab({ windowId: w.id, url: 'https://stackoverflow.com/1', title: 'SO' });
    env.seedGroup({ windowId: w.id, title: '🚀 Custom Sprint 42', color: 'pink', tabIds: [t1.id, t2.id] });

    const saveRes = await env.sendMessage({ type: 'SAVE_WORKSPACE', name: 'Sprint 42', windowId: w.id, closeAfterSave: true });
    await env.sendMessage({ type: 'UPDATE_SETTINGS', settings: { autoMode: true, strategy: 'topic' } });

    await env.sendMessage({ type: 'RESTORE_WORKSPACE', sessionId: saveRes.session.id, inNewWindow: true });
    const newWin = env.windows[env.windows.length - 1];
    const restoredTabs = await env.swCtx.chrome.tabs.query({ windowId: newWin.id });

    for (const t of restoredTabs) {
      await env.emitTabUpdated(t.id, { status: 'complete' });
    }
    await sleep(650);

    const groups = await env.swCtx.chrome.tabGroups.query({ windowId: newWin.id });
    assert.ok(groups.some(g => g.title === '🚀 Custom Sprint 42'));
  });
});

// ============================================================================
// SUITE 7: MV3 Service Worker Cold-Start & Lifecycle (background.js)
// ============================================================================
describe('Suite 7: MV3 Service Worker Cold-Start & Lifecycle (background.js)', () => {
  let env;

  beforeEach(async () => {
    env = new ChromeMockEnv(PROJECT_ROOT);
    await env.bootServiceWorker({ triggerOnInstalled: true });
  });

  afterEach(() => env.clearSwTimers());

  it('7.1 MV3 Cold-Start: Auto Mode continues organizing tabs after Service Worker restart', async () => {
    const w = env.seedWindow();
    env.seedTab({ windowId: w.id, url: 'https://chatgpt.com/1', title: 'ChatGPT', active: true });
    await env.sendMessage({ type: 'UPDATE_SETTINGS', settings: { autoMode: true, strategy: 'topic' } });

    env.clearSwTimers();
    await env.bootServiceWorker({ triggerOnInstalled: false });

    const t2 = env.seedTab({ windowId: w.id, url: 'https://claude.ai/2', title: 'Claude' });
    await env.emitTabUpdated(t2.id, { url: 'https://claude.ai/2', status: 'complete' });
    await sleep(650);

    const groups = await env.swCtx.chrome.tabGroups.query({ windowId: w.id });
    assert.equal(groups.length, 1);
  });

  it('7.2 MV3 Cold-Start: Auto-Clean Duplicates continues working after Service Worker restart', async () => {
    const w = env.seedWindow();
    env.seedTab({ windowId: w.id, url: 'https://example.com/page', title: 'Page', active: true });
    await env.sendMessage({ type: 'UPDATE_SETTINGS', settings: { autoMode: true, autoPreventDuplicates: true } });

    env.clearSwTimers();
    await env.bootServiceWorker({ triggerOnInstalled: false });

    const dup = env.seedTab({ windowId: w.id, url: 'https://example.com/page', title: 'Page', active: true });
    await env.emitTabUpdated(dup.id, { url: 'https://example.com/page', status: 'complete' });

    const tabs = await env.swCtx.chrome.tabs.query({ windowId: w.id });
    assert.equal(tabs.length, 1);
  });

  it('7.3 MV3 Cold-Start: Auto-Collapse Inactive Groups continues working after Service Worker restart', async () => {
    const w = env.seedWindow();
    const t1 = env.seedTab({ windowId: w.id, url: 'https://chatgpt.com/1', active: true });
    const t2 = env.seedTab({ windowId: w.id, url: 'https://claude.ai/2' });
    const t3 = env.seedTab({ windowId: w.id, url: 'https://stackoverflow.com/1' });
    const t4 = env.seedTab({ windowId: w.id, url: 'https://npmjs.com/1' });

    const g1 = env.seedGroup({ windowId: w.id, title: '🤖 AI & LLM', collapsed: false, tabIds: [t1.id, t2.id] });
    env.seedGroup({ windowId: w.id, title: '💻 Dev & Cloud', collapsed: false, tabIds: [t3.id, t4.id] });

    await env.sendMessage({ type: 'UPDATE_SETTINGS', settings: { autoMode: true, autoCollapseInactive: true } });

    env.clearSwTimers();
    await env.bootServiceWorker({ triggerOnInstalled: false });

    await env.emitTabActivated(t3.id, w.id);
    assert.equal((await env.swCtx.chrome.tabGroups.get(g1.id)).collapsed, true);
  });

  it('7.4 MV3 Cold-Start: Focus Mode icon & FOC badge survive tab events after Service Worker restart', async () => {
    const w = env.seedWindow();
    env.seedTab({ windowId: w.id, url: 'https://github.com/org/repo', active: true });
    env.seedTab({ windowId: w.id, url: 'https://x.com/home' });
    await env.sendMessage({ type: 'ACTIVATE_FOCUS_MODE', windowId: w.id });
    assert.equal(env.actionState.badgeText, 'FOC');

    env.clearSwTimers();
    await env.bootServiceWorker({ triggerOnInstalled: false });

    const tNew = env.seedTab({ windowId: w.id, url: 'https://docs.python.org/3/' });
    await env.emitTabCreated(tNew);
    await sleep(350);

    assert.equal(env.actionState.badgeText, 'FOC');
    assert.equal(env.actionState.icon[16], 'icons/focus16.png');
  });

  it('7.5 SPA Title Update: Auto Mode reclassifies YouTube AI video when changeInfo.title arrives', async () => {
    const w = env.seedWindow();
    env.seedTab({ windowId: w.id, url: 'https://chatgpt.com/1', title: 'ChatGPT', active: true });
    const yt = env.seedTab({ windowId: w.id, url: 'https://www.youtube.com/', title: 'YouTube' });

    await env.sendMessage({ type: 'UPDATE_SETTINGS', settings: { autoMode: true, strategy: 'topic' } });

    await env.emitTabUpdated(yt.id, { url: 'https://www.youtube.com/watch?v=llm123' });
    await sleep(650);

    await env.emitTabUpdated(yt.id, { title: 'LLM Transformer Architecture Explained - YouTube' });
    await sleep(650);

    const groups = await env.swCtx.chrome.tabGroups.query({ windowId: w.id });
    const aiGroup = groups.find(g => g.title === '🤖 AI & LLM');
    assert.ok(aiGroup && (await env.swCtx.chrome.tabs.get(yt.id)).groupId === aiGroup.id);
  });
});

// ============================================================================
// SUITE 8: Dashboard UI Controller & Side Panel (ui/dashboard.js)
// ============================================================================
describe('Suite 8: Dashboard UI Controller & Side Panel (ui/dashboard.js)', () => {
  let env, ui;

  beforeEach(async () => {
    env = new ChromeMockEnv(PROJECT_ROOT);
    await env.bootServiceWorker({ triggerOnInstalled: true });
  });

  afterEach(() => {
    if (ui) ui.cleanup();
    env.clearSwTimers();
  });

  it('8.1 Debounced refresh: 10 simultaneous tab updates collapse into <= 2 GET_STATE calls', async () => {
    const w = env.seedWindow();
    const tabs = [];
    for (let i = 0; i < 10; i++) {
      tabs.push(env.seedTab({ windowId: w.id, url: `https://site${i}.com`, active: i === 0 }));
    }

    ui = bootDashboardUI(env);
    await sleep(50);
    ui.resetGetStateCalls();

    for (const t of tabs) {
      await env.emitTabUpdated(t.id, { status: 'complete' });
    }
    await sleep(220);

    assert.ok(ui.getGetStateCalls() <= 2, `Expected <=2 debounced GET_STATE calls, got ${ui.getGetStateCalls()}`);
  });

  it('8.2 Side Panel mode: hides Side Panel button and clicking a search result does NOT close panel', async () => {
    const w = env.seedWindow();
    env.seedTab({ windowId: w.id, url: 'https://github.com/org/tabpulse', title: 'TabPulse Repo', active: true });

    ui = bootDashboardUI(env, { isSidePanel: true });
    await sleep(50);

    assert.equal(ui.document.body.classList.contains('is-full-view'), true);
    assert.equal(ui.byId.get('openSidePanelBtn').classList.contains('hidden'), true);

    const searchInput = ui.byId.get('tabSearchInput');
    searchInput.value = 'tabpulse';
    await searchInput.dispatchEvent('input');

    const dropdown = ui.byId.get('searchResultsDropdown');
    assert.equal(dropdown.children.length, 1);
    await dropdown.children[0].querySelector('.search-result-main').click();

    assert.equal(ui.getWindowClosedCount(), 0);
  });

  it('8.3 Duplicate drawer toggle button stays synced ("Filters ▾" when 0 dups, "Inspect ▾" when >0)', async () => {
    const w = env.seedWindow();
    env.seedTab({ windowId: w.id, url: 'https://example.com/a', active: true });

    ui = bootDashboardUI(env);
    await sleep(50);

    const btn = ui.byId.get('toggleDupDrawerBtn');
    assert.equal(btn.textContent, 'Filters ▾');
    await btn.click();
    assert.equal(btn.textContent, 'Hide ▴');
    await btn.click();
    assert.equal(btn.textContent, 'Filters ▾');
  });

  it('8.4 Custom Rule Modal: adding a rule while Auto Mode is ON triggers auto-organize & keeps active strategy', async () => {
    const w = env.seedWindow();
    env.seedTab({ windowId: w.id, url: 'https://jira.mycompany.com/PROJ-1', title: 'PROJ-1', active: true });
    await env.sendMessage({ type: 'UPDATE_SETTINGS', settings: { autoMode: true, strategy: 'topic' } });

    ui = bootDashboardUI(env);
    await sleep(50);

    ui.byId.get('ruleNameInput').value = '🚀 Sprint Jira';
    ui.byId.get('rulePatternInput').value = 'jira.mycompany.com';
    await ui.byId.get('saveRuleBtn').click();
    await sleep(50);

    const groups = await env.swCtx.chrome.tabGroups.query({ windowId: w.id });
    assert.ok(groups.some(g => g.title === '🚀 Sprint Jira'));
    const state = await env.sendMessage({ type: 'GET_STATE', windowId: w.id });
    assert.equal(state.settings.strategy, 'topic');
  });
});

// ============================================================================
// SUITE 9: Keyboard Shortcuts, Multi-Window Races, Search & Manifest Assets
// ============================================================================
describe('Suite 9: Keyboard Shortcuts, Multi-Window Races, Search & Manifest Assets', () => {
  let env, ui;

  beforeEach(async () => {
    env = new ChromeMockEnv(PROJECT_ROOT);
    await env.bootServiceWorker({ triggerOnInstalled: true });
  });

  afterEach(() => {
    if (ui) ui.cleanup();
    env.clearSwTimers();
  });

  it('9.1 Manifest & Icon assets: all referenced files & icons exist with valid PNG headers', () => {
    const manifest = JSON.parse(fs.readFileSync(path.join(PROJECT_ROOT, 'manifest.json'), 'utf8'));
    const expectedFiles = [
      ...Object.values(manifest.icons),
      ...Object.values(manifest.action.default_icon),
      'icons/focus16.png', 'icons/focus32.png', 'icons/focus48.png', 'icons/focus128.png',
      manifest.background.service_worker,
      manifest.action.default_popup,
      manifest.side_panel.default_path
    ];
    for (const rel of expectedFiles) {
      const full = path.join(PROJECT_ROOT, rel);
      assert.ok(fs.existsSync(full), `Missing file: ${rel}`);
      if (rel.endsWith('.png')) {
        const buf = fs.readFileSync(full);
        assert.deepEqual(Array.from(buf.slice(0, 4)), [0x89, 0x50, 0x4e, 0x47]);
      }
    }
  });

  it('9.2 Keyboard shortcuts: organize-tabs, clean-duplicates, and sleep-inactive work', async () => {
    const w = env.seedWindow();
    env.seedTab({ windowId: w.id, url: 'https://chatgpt.com/1', title: 'ChatGPT', active: true });
    env.seedTab({ windowId: w.id, url: 'https://claude.ai/2', title: 'Claude' });
    env.seedTab({ windowId: w.id, url: 'https://claude.ai/2', title: 'Claude Dup' });

    await env.emitCommand('clean-duplicates');
    assert.equal((await env.swCtx.chrome.tabs.query({ windowId: w.id })).length, 2);

    await env.emitCommand('organize-tabs');
    assert.equal((await env.swCtx.chrome.tabGroups.query({ windowId: w.id })).length, 1);

    await env.emitCommand('sleep-inactive');
    const tabs = await env.swCtx.chrome.tabs.query({ windowId: w.id });
    assert.equal(tabs.filter(t => t.discarded).length, 1);
  });

  it('9.3 Keyboard shortcut sleep-inactive respects scope="current"', async () => {
    const w1 = env.seedWindow({ focused: true });
    const w2 = env.seedWindow({ focused: false });
    env.seedTab({ windowId: w1.id, url: 'https://a.com', active: true });
    const w1Idle = env.seedTab({ windowId: w1.id, url: 'https://b.com', active: false });
    env.seedTab({ windowId: w2.id, url: 'https://c.com', active: true });
    const w2Idle = env.seedTab({ windowId: w2.id, url: 'https://d.com', active: false });

    await env.sendMessage({ type: 'UPDATE_SETTINGS', settings: { scope: 'current' } });
    await env.emitCommand('sleep-inactive');

    assert.equal((await env.swCtx.chrome.tabs.get(w1Idle.id)).discarded, true);
    assert.equal((await env.swCtx.chrome.tabs.get(w2Idle.id)).discarded, false);
  });

  it('9.4 Multi-window Auto-Organize debounce: updates in Window 2 do NOT cancel Window 1', async () => {
    const w1 = env.seedWindow({ focused: true });
    const w2 = env.seedWindow({ focused: false });
    env.seedTab({ windowId: w1.id, url: 'https://chatgpt.com/1', active: true });
    const t2 = env.seedTab({ windowId: w1.id, url: 'https://claude.ai/2' });
    env.seedTab({ windowId: w2.id, url: 'https://stackoverflow.com/1', active: true });
    const t4 = env.seedTab({ windowId: w2.id, url: 'https://npmjs.com/pkg/a' });

    await env.sendMessage({ type: 'UPDATE_SETTINGS', settings: { autoMode: true, strategy: 'topic' } });

    await env.emitTabUpdated(t2.id, { status: 'complete' });
    await sleep(100);
    await env.emitTabUpdated(t4.id, { status: 'complete' });
    await sleep(650);

    assert.equal((await env.swCtx.chrome.tabGroups.query({ windowId: w1.id })).length, 1);
    assert.equal((await env.swCtx.chrome.tabGroups.query({ windowId: w2.id })).length, 1);
  });

  it('9.5 Workspace Save edge case: saving a window with only chrome://newtab returns friendly error', async () => {
    const w = env.seedWindow();
    env.seedTab({ windowId: w.id, url: 'chrome://newtab/', title: 'New Tab', active: true });
    const res = await env.sendMessage({ type: 'SAVE_WORKSPACE', name: 'Empty', windowId: w.id });
    assert.equal(res.ok, false);
    assert.match(res.error, /No saveable tabs/i);
  });

  it('9.6 Cross-Window Search: matches by title, URL, and group title, and supports closing a tab', async () => {
    const w1 = env.seedWindow({ focused: true });
    const w2 = env.seedWindow({ focused: false });
    env.seedTab({ windowId: w1.id, url: 'https://github.com/org/alpha', title: 'Alpha Repo', active: true });
    const t2 = env.seedTab({ windowId: w2.id, url: 'https://docs.python.org/3/', title: 'Python Docs', active: true });
    env.seedGroup({ windowId: w2.id, title: '🐍 Python Study', tabIds: [t2.id] });

    ui = bootDashboardUI(env);
    await sleep(50);

    const searchInput = ui.byId.get('tabSearchInput');
    const dropdown = ui.byId.get('searchResultsDropdown');

    searchInput.value = 'python study';
    await searchInput.dispatchEvent('input');
    assert.equal(dropdown.children.length, 1);

    await dropdown.children[0].querySelector('.search-close-tab').click();
    await sleep(50);
    assert.equal(env.tabs.some(t => t.id === t2.id), false);
  });

  it('9.7 Duplicate filters: optSmartNormalize=false and optIgnoreHash=false distinguish tracking/hash URLs', () => {
    const D = env.swCtx.TabPulseDedup;
    const tabs = [
      { id: 1, url: 'https://example.com/a?utm_source=x#sec1', title: 'A' },
      { id: 2, url: 'https://example.com/a#sec2', title: 'A' }
    ];
    assert.equal(D.findDuplicateClusters(tabs, { smartNormalize: false, ignoreHash: false }).totalDuplicateTabsToClose, 0);
    assert.equal(D.findDuplicateClusters(tabs, { smartNormalize: true, ignoreHash: true }).totalDuplicateTabsToClose, 1);
  });
});


// ============================================================================
// SUITE 10: Pre-Release Edge Cases & Full Roundtrips
// ============================================================================
describe('Suite 10: Pre-Release Edge Cases & Full Roundtrips', () => {
  let env, ui;

  beforeEach(async () => {
    env = new ChromeMockEnv(PROJECT_ROOT);
    await env.bootServiceWorker({ triggerOnInstalled: true });
  });

  afterEach(() => {
    if (ui) ui.cleanup();
    env.clearSwTimers();
  });

  it('10.1 Focus Mode: chrome.tabs.discard() changing tab ID still restores original group on deactivate', async () => {
    const w = env.seedWindow();
    env.seedTab({ windowId: w.id, url: 'https://github.com/org/repo', active: true });
    const d1 = env.seedTab({ windowId: w.id, url: 'https://x.com/home', title: 'X' });
    const d2 = env.seedTab({ windowId: w.id, url: 'https://reddit.com/r/all', title: 'Reddit' });
    env.seedGroup({ windowId: w.id, title: '💬 Social & Comms', color: 'orange', tabIds: [d1.id, d2.id] });

    // Simulate Chrome assigning a brand new tab ID on discard()
    const origDiscard = env.swCtx.chrome.tabs.discard;
    env.swCtx.chrome.tabs.discard = async (tabId) => {
      const res = await origDiscard(tabId);
      const live = env.tabs.find(t => t.id === tabId);
      if (live) {
        live.id = env.nextTabId++;
        return { ...live };
      }
      return res;
    };

    await env.sendMessage({ type: 'ACTIVATE_FOCUS_MODE', windowId: w.id });
    await env.sendMessage({ type: 'ACTIVATE_FOCUS_MODE', windowId: w.id }); // deactivate

    const groups = await env.swCtx.chrome.tabGroups.query({ windowId: w.id });
    assert.equal(groups.some(g => g.title === '🎯 Paused (Focus)'), false);
    const restored = groups.find(g => g.title === '💬 Social & Comms');
    assert.ok(restored, 'Original group should be restored even when chrome.tabs.discard() changed tab IDs');
  });

  it('10.2 Organizer: minTabsPerGroup (1 vs 3) and ungroupSingletons work as expected', async () => {
    const w = env.seedWindow();
    const t1 = env.seedTab({ windowId: w.id, url: 'https://chatgpt.com/1', active: true });
    const t2 = env.seedTab({ windowId: w.id, url: 'https://claude.ai/2' });
    const t3 = env.seedTab({ windowId: w.id, url: 'https://stackoverflow.com/1' });

    // With minTabsPerGroup=1, even singleton SO tab gets grouped
    await env.sendMessage({ type: 'UPDATE_SETTINGS', settings: { minTabsPerGroup: 1 } });
    await env.sendMessage({ type: 'ORGANIZE_NOW', windowId: w.id, strategy: 'topic' });
    let groups = await env.swCtx.chrome.tabGroups.query({ windowId: w.id });
    assert.equal(groups.length, 2);

    // Raising minTabsPerGroup=3 should ungroup all 3 tabs (AI has 2 < 3, Dev has 1 < 3)
    await env.sendMessage({ type: 'UPDATE_SETTINGS', settings: { minTabsPerGroup: 3, ungroupSingletons: true } });
    await env.sendMessage({ type: 'ORGANIZE_NOW', windowId: w.id, strategy: 'topic' });
    groups = await env.swCtx.chrome.tabGroups.query({ windowId: w.id });
    assert.equal(groups.length, 0);
  });

  it('10.3 Dedup: ignoreQuery=true collapses URLs differing only in query params', () => {
    const D = env.swCtx.TabPulseDedup;
    const tabs = [
      { id: 1, url: 'https://example.com/item?page=1&sort=asc', title: 'Item' },
      { id: 2, url: 'https://example.com/item?page=2&sort=desc', title: 'Item' }
    ];
    assert.equal(D.findDuplicateClusters(tabs, { ignoreQuery: false }).totalDuplicateTabsToClose, 0);
    assert.equal(D.findDuplicateClusters(tabs, { ignoreQuery: true }).totalDuplicateTabsToClose, 1);
  });

  it('10.4 Workspaces: restore in current window (inNewWindow=false) and enforce 25-workspace cap', async () => {
    const w = env.seedWindow();
    env.seedTab({ windowId: w.id, url: 'https://chatgpt.com/1', title: 'ChatGPT', active: true });

    let lastRes;
    for (let i = 0; i < 27; i++) {
      lastRes = await env.sendMessage({ type: 'SAVE_WORKSPACE', name: `WS ${i}`, windowId: w.id, closeAfterSave: false });
    }
    assert.equal(lastRes.sessions.length, 25, 'Should cap saved workspaces at 25');

    const beforeWinCount = env.windows.length;
    const restoreRes = await env.sendMessage({
      type: 'RESTORE_WORKSPACE',
      sessionId: lastRes.session.id,
      inNewWindow: false
    });
    assert.equal(restoreRes.ok, true);
    assert.equal(env.windows.length, beforeWinCount, 'inNewWindow=false should restore into existing window');
  });

  it('10.5 Popup mode: clicking a search result closes the popup (unlike persistent Side Panel)', async () => {
    const w = env.seedWindow();
    env.seedTab({ windowId: w.id, url: 'https://github.com/org/tabpulse', title: 'TabPulse Repo', active: true });

    ui = bootDashboardUI(env, { isSidePanel: false });
    await sleep(50);

    const searchInput = ui.byId.get('tabSearchInput');
    searchInput.value = 'tabpulse';
    await searchInput.dispatchEvent('input');

    const dropdown = ui.byId.get('searchResultsDropdown');
    await dropdown.children[0].querySelector('.search-result-main').click();
    assert.equal(ui.getWindowClosedCount(), 1);
  });

  it('10.6 Message Router: unknown message type returns { ok: false, error } cleanly', async () => {
    const res = await env.sendMessage({ type: 'NON_EXISTENT_ACTION' });
    assert.equal(res.ok, false);
    assert.match(res.error, /Unknown message type/i);
  });
});
