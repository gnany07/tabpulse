// High-fidelity Chrome MV3 Runtime Simulator for TabPulse Automated Tests
const fs = require('fs');
const path = require('path');
const vm = require('vm');

class ChromeEvent {
  constructor() {
    this.listeners = [];
  }
  addListener(fn) {
    this.listeners.push(fn);
  }
  removeListener(fn) {
    this.listeners = this.listeners.filter(l => l !== fn);
  }
  async emit(...args) {
    const results = [];
    for (const fn of [...this.listeners]) {
      results.push(await fn(...args));
    }
    return results;
  }
  emitSync(...args) {
    for (const fn of [...this.listeners]) {
      fn(...args);
    }
  }
}

class ChromeMockEnv {
  constructor(projectRoot) {
    this.projectRoot = projectRoot;
    this.reset();
  }

  reset() {
    this.storage = {};
    this.windows = [];
    this.tabs = [];
    this.tabGroups = [];
    this.alarms = new Map();
    this.alarmCreateCount = 0;
    this.actionState = {
      icon: null,
      title: null,
      badgeText: '',
      badgeColor: null
    };
    this.sidePanelOpened = [];
    this.nextWindowId = 1;
    this.nextTabId = 100;
    this.nextGroupId = 500;
    this.apiCallLog = [];

    this.swListeners = null;
    this.uiListeners = [];
  }

  seedWindow(opts = {}) {
    const win = {
      id: opts.id || this.nextWindowId++,
      type: opts.type || 'normal',
      focused: opts.focused !== undefined ? opts.focused : this.windows.length === 0
    };
    if (win.focused) {
      this.windows.forEach(w => (w.focused = false));
    }
    this.windows.push(win);
    return win;
  }

  seedTab(opts = {}) {
    if (this.windows.length === 0) this.seedWindow();
    const windowId = opts.windowId || this.windows[0].id;
    const winTabs = this.tabs.filter(t => t.windowId === windowId);
    const tab = {
      id: opts.id || this.nextTabId++,
      windowId,
      index: opts.index !== undefined ? opts.index : winTabs.length,
      url: opts.url || 'https://example.com',
      title: opts.title || 'Example',
      favIconUrl: opts.favIconUrl || '',
      active: Boolean(opts.active),
      pinned: Boolean(opts.pinned),
      audible: Boolean(opts.audible),
      discarded: Boolean(opts.discarded),
      autoDiscardable: opts.autoDiscardable !== undefined ? opts.autoDiscardable : true,
      status: opts.status || 'complete',
      groupId: opts.groupId !== undefined ? opts.groupId : -1,
      openerTabId: opts.openerTabId,
      lastAccessed: opts.lastAccessed !== undefined ? opts.lastAccessed : Date.now()
    };
    if (tab.active) {
      this.tabs.filter(t => t.windowId === windowId).forEach(t => (t.active = false));
    }
    this.tabs.push(tab);
    this._reindexWindow(windowId);
    return tab;
  }

  seedGroup(opts = {}) {
    if (this.windows.length === 0) this.seedWindow();
    const windowId = opts.windowId || this.windows[0].id;
    const group = {
      id: opts.id || this.nextGroupId++,
      windowId,
      title: opts.title || '',
      color: opts.color || 'grey',
      collapsed: Boolean(opts.collapsed)
    };
    this.tabGroups.push(group);
    if (Array.isArray(opts.tabIds)) {
      for (const tid of opts.tabIds) {
        const t = this.tabs.find(x => x.id === tid);
        if (t) t.groupId = group.id;
      }
    }
    return group;
  }

  _reindexWindow(windowId) {
    const winTabs = this.tabs.filter(t => t.windowId === windowId).sort((a, b) => a.index - b.index);
    winTabs.forEach((t, i) => (t.index = i));
  }

  _cleanupEmptyGroups() {
    const usedGroupIds = new Set(this.tabs.filter(t => t.groupId !== -1).map(t => t.groupId));
    const removed = this.tabGroups.filter(g => !usedGroupIds.has(g.id));
    this.tabGroups = this.tabGroups.filter(g => usedGroupIds.has(g.id));
    return removed;
  }

  _getAllListenerBuckets() {
    const buckets = [];
    if (this.swListeners) buckets.push(this.swListeners);
    for (const ui of this.uiListeners) buckets.push(ui);
    return buckets;
  }

  async emitTabUpdated(tabId, changeInfo) {
    const tab = this.tabs.find(t => t.id === tabId);
    if (!tab) return;
    Object.assign(tab, changeInfo);
    for (const b of this._getAllListenerBuckets()) {
      await b.tabsOnUpdated.emit(tabId, changeInfo, { ...tab });
    }
  }

  async emitTabActivated(tabId, windowId) {
    const tab = this.tabs.find(t => t.id === tabId);
    if (!tab) return;
    const winId = windowId || tab.windowId;
    this.tabs.filter(t => t.windowId === winId).forEach(t => (t.active = t.id === tabId));
    tab.lastAccessed = Date.now();
    for (const b of this._getAllListenerBuckets()) {
      await b.tabsOnActivated.emit({ tabId, windowId: winId });
    }
  }

  async emitTabCreated(tab) {
    for (const b of this._getAllListenerBuckets()) {
      await b.tabsOnCreated.emit({ ...tab });
    }
  }

  async emitTabRemoved(tabId, windowId) {
    for (const b of this._getAllListenerBuckets()) {
      await b.tabsOnRemoved.emit(tabId, { windowId, isWindowClosing: false });
    }
  }

  async emitAlarm(name) {
    if (!this.swListeners) return;
    const alarm = this.alarms.get(name) || { name };
    await this.swListeners.alarmsOnAlarm.emit(alarm);
  }

  async emitCommand(command) {
    if (!this.swListeners) return;
    await this.swListeners.commandsOnCommand.emit(command);
  }

  createChromeAPI(isSW = true) {
    const env = this;
    const bucket = {
      tabsOnUpdated: new ChromeEvent(),
      tabsOnRemoved: new ChromeEvent(),
      tabsOnCreated: new ChromeEvent(),
      tabsOnActivated: new ChromeEvent(),
      tabGroupsOnCreated: new ChromeEvent(),
      tabGroupsOnUpdated: new ChromeEvent(),
      tabGroupsOnRemoved: new ChromeEvent(),
      storageOnChanged: new ChromeEvent(),
      alarmsOnAlarm: new ChromeEvent(),
      commandsOnCommand: new ChromeEvent(),
      runtimeOnInstalled: new ChromeEvent(),
      runtimeOnStartup: new ChromeEvent(),
      runtimeOnMessage: new ChromeEvent()
    };

    if (isSW) {
      env.swListeners = bucket;
    } else {
      env.uiListeners.push(bucket);
    }

    const chrome = {
      storage: {
        local: {
          async get(keys) {
            if (keys == null) return JSON.parse(JSON.stringify(env.storage));
            const list = Array.isArray(keys) ? keys : [keys];
            const out = {};
            for (const k of list) {
              if (k in env.storage) out[k] = JSON.parse(JSON.stringify(env.storage[k]));
            }
            return out;
          },
          async set(obj) {
            const changes = {};
            for (const [k, v] of Object.entries(obj)) {
              const oldVal = k in env.storage ? JSON.parse(JSON.stringify(env.storage[k])) : undefined;
              const newVal = JSON.parse(JSON.stringify(v));
              env.storage[k] = newVal;
              changes[k] = { oldValue: oldVal, newValue: newVal };
            }
            for (const b of env._getAllListenerBuckets()) {
              b.storageOnChanged.emitSync(changes, 'local');
            }
          },
          async remove(keys) {
            const list = Array.isArray(keys) ? keys : [keys];
            const changes = {};
            for (const k of list) {
              if (k in env.storage) {
                changes[k] = { oldValue: env.storage[k], newValue: undefined };
                delete env.storage[k];
              }
            }
            for (const b of env._getAllListenerBuckets()) {
              b.storageOnChanged.emitSync(changes, 'local');
            }
          }
        },
        onChanged: bucket.storageOnChanged
      },
      windows: {
        async getAll(query = {}) {
          let wins = [...env.windows];
          if (query.windowTypes) {
            wins = wins.filter(w => query.windowTypes.includes(w.type));
          }
          return wins.map(w => ({ ...w }));
        },
        async getCurrent() {
          const focused = env.windows.find(w => w.focused) || env.windows[0];
          if (!focused) throw new Error('No current window');
          return { ...focused };
        },
        async getLastFocused(query = {}) {
          let wins = [...env.windows];
          if (query.windowTypes) {
            wins = wins.filter(w => query.windowTypes.includes(w.type));
          }
          const focused = wins.find(w => w.focused) || wins[wins.length - 1];
          if (!focused) throw new Error('No last-focused window');
          return { ...focused };
        },
        async create(opts = {}) {
          const win = env.seedWindow({ focused: opts.focused !== false });
          const urls = Array.isArray(opts.url) ? opts.url : (opts.url ? [opts.url] : ['chrome://newtab/']);
          const createdTabs = [];
          for (let i = 0; i < urls.length; i++) {
            const t = env.seedTab({
              windowId: win.id,
              url: urls[i],
              title: urls[i],
              active: i === 0,
              status: 'loading'
            });
            createdTabs.push({ ...t });
            await env.emitTabCreated(t);
          }
          return { ...win, tabs: createdTabs };
        },
        async update(windowId, updateInfo) {
          const w = env.windows.find(x => x.id === windowId);
          if (!w) throw new Error(`No window with id: ${windowId}`);
          if (updateInfo.focused) {
            env.windows.forEach(x => (x.focused = x.id === windowId));
          }
          return { ...w };
        }
      },
      tabs: {
        async query(query = {}) {
          let res = [...env.tabs];
          if (query.windowId !== undefined) {
            res = res.filter(t => t.windowId === query.windowId);
          }
          if (query.lastFocusedWindow) {
            const focused = env.windows.find(w => w.focused) || env.windows[0];
            res = focused ? res.filter(t => t.windowId === focused.id) : [];
          }
          if (query.active !== undefined) {
            res = res.filter(t => t.active === query.active);
          }
          if (query.pinned !== undefined) {
            res = res.filter(t => t.pinned === query.pinned);
          }
          if (query.groupId !== undefined) {
            res = res.filter(t => t.groupId === query.groupId);
          }
          return res.sort((a, b) => a.windowId - b.windowId || a.index - b.index).map(t => ({ ...t }));
        },
        async get(tabId) {
          const t = env.tabs.find(x => x.id === tabId);
          if (!t) throw new Error(`No tab with id: ${tabId}`);
          return { ...t };
        },
        async create(opts = {}) {
          const win = opts.windowId
            ? env.windows.find(w => w.id === opts.windowId)
            : (env.windows.find(w => w.focused) || env.windows[0]);
          if (!win) throw new Error('No target window');
          const t = env.seedTab({
            windowId: win.id,
            url: opts.url || 'chrome://newtab/',
            title: opts.url || 'New Tab',
            pinned: Boolean(opts.pinned),
            active: opts.active !== false,
            status: 'loading'
          });
          await env.emitTabCreated(t);
          return { ...t };
        },
        async update(tabId, updateInfo = {}) {
          const t = env.tabs.find(x => x.id === tabId);
          if (!t) throw new Error(`No tab with id: ${tabId}`);
          if (updateInfo.active) {
            env.tabs.filter(x => x.windowId === t.windowId).forEach(x => (x.active = x.id === tabId));
            t.lastAccessed = Date.now();
          }
          if (updateInfo.pinned !== undefined) {
            t.pinned = Boolean(updateInfo.pinned);
            if (t.pinned && t.groupId !== -1) {
              t.groupId = -1;
              env._cleanupEmptyGroups();
            }
          }
          if (updateInfo.url !== undefined) {
            t.url = updateInfo.url;
          }
          return { ...t };
        },
        async remove(tabIds) {
          const ids = Array.isArray(tabIds) ? tabIds : [tabIds];
          for (const id of ids) {
            if (!env.tabs.some(t => t.id === id)) {
              throw new Error(`No tab with id: ${id}`);
            }
          }
          const affectedWins = new Set();
          for (const id of ids) {
            const idx = env.tabs.findIndex(t => t.id === id);
            if (idx !== -1) {
              const [removed] = env.tabs.splice(idx, 1);
              affectedWins.add(removed.windowId);
              await env.emitTabRemoved(removed.id, removed.windowId);
            }
          }
          for (const wid of affectedWins) {
            env._reindexWindow(wid);
            const wt = env.tabs.filter(t => t.windowId === wid);
            if (wt.length > 0 && !wt.some(t => t.active)) {
              wt[0].active = true;
            }
          }
          env._cleanupEmptyGroups();
        },
        async group(opts = {}) {
          env.apiCallLog.push({ api: 'tabs.group', opts: JSON.parse(JSON.stringify(opts)) });
          const ids = Array.isArray(opts.tabIds) ? opts.tabIds : [opts.tabIds];
          if (!ids.length) throw new Error('tabIds must be non-empty');

          const targetTabs = ids.map(id => {
            const t = env.tabs.find(x => x.id === id);
            if (!t) throw new Error(`No tab with id: ${id}`);
            if (t.pinned) throw new Error(`Cannot group pinned tab: ${id}`);
            return t;
          });

          let group;
          if (opts.groupId !== undefined) {
            group = env.tabGroups.find(g => g.id === opts.groupId);
            if (!group) throw new Error(`No group with id: ${opts.groupId}`);
          } else {
            const windowId = (opts.createProperties && opts.createProperties.windowId) || targetTabs[0].windowId;
            if (!env.windows.some(w => w.id === windowId)) {
              throw new Error(`No window with id: ${windowId}`);
            }
            group = env.seedGroup({ windowId, title: '', color: 'grey', collapsed: false });
          }

          const affectedWins = new Set([group.windowId]);
          const orderedByCurrentIndex = [...targetTabs].sort((a, b) => a.index - b.index);
          for (const t of orderedByCurrentIndex) {
            affectedWins.add(t.windowId);
            t.windowId = group.windowId;
            t.groupId = group.id;
          }
          for (const wid of affectedWins) env._reindexWindow(wid);
          env._cleanupEmptyGroups();
          return group.id;
        },
        async ungroup(tabIds) {
          const ids = Array.isArray(tabIds) ? tabIds : [tabIds];
          for (const id of ids) {
            const t = env.tabs.find(x => x.id === id);
            if (!t) throw new Error(`No tab with id: ${id}`);
            t.groupId = -1;
          }
          env._cleanupEmptyGroups();
        },
        async move(tabIds, moveProps = {}) {
          env.apiCallLog.push({ api: 'tabs.move', tabIds, moveProps });
          const ids = Array.isArray(tabIds) ? tabIds : [tabIds];
          for (const id of ids) {
            const t = env.tabs.find(x => x.id === id);
            if (!t) throw new Error(`No tab with id: ${id}`);
            const targetWinId = moveProps.windowId || t.windowId;
            const winTabs = env.tabs
              .filter(x => x.windowId === targetWinId && x.id !== id)
              .sort((a, b) => a.index - b.index);
            const targetIdx = moveProps.index === -1
              ? winTabs.length
              : Math.max(0, Math.min(moveProps.index, winTabs.length));

            const leftTab = winTabs[targetIdx - 1];
            const rightTab = winTabs[targetIdx];
            if (t.groupId !== -1) {
              const stillTouchesOwnGroup =
                (leftTab && leftTab.groupId === t.groupId) ||
                (rightTab && rightTab.groupId === t.groupId);
              const othersInSameGroup = winTabs.some(x => x.groupId === t.groupId);
              if (othersInSameGroup && !stillTouchesOwnGroup) {
                t.groupId = -1;
              }
            } else if (leftTab && rightTab && leftTab.groupId !== -1 && leftTab.groupId === rightTab.groupId) {
              t.groupId = leftTab.groupId;
            }

            t.windowId = targetWinId;
            winTabs.splice(targetIdx, 0, t);
            winTabs.forEach((x, i) => (x.index = i));
            env._cleanupEmptyGroups();
          }
        },
        async discard(tabId) {
          const t = env.tabs.find(x => x.id === tabId);
          if (!t) throw new Error(`No tab with id: ${tabId}`);
          if (t.active) throw new Error('Cannot discard active tab');
          t.discarded = true;
          return { ...t };
        },
        onUpdated: bucket.tabsOnUpdated,
        onRemoved: bucket.tabsOnRemoved,
        onCreated: bucket.tabsOnCreated,
        onActivated: bucket.tabsOnActivated
      },
      tabGroups: {
        async query(query = {}) {
          let res = [...env.tabGroups];
          if (query.windowId !== undefined) {
            res = res.filter(g => g.windowId === query.windowId);
          }
          if (query.title !== undefined) {
            res = res.filter(g => g.title === query.title);
          }
          if (query.collapsed !== undefined) {
            res = res.filter(g => g.collapsed === query.collapsed);
          }
          return res.map(g => ({ ...g }));
        },
        async get(groupId) {
          const g = env.tabGroups.find(x => x.id === groupId);
          if (!g) throw new Error(`No group with id: ${groupId}`);
          return { ...g };
        },
        async update(groupId, updateProps = {}) {
          env.apiCallLog.push({ api: 'tabGroups.update', groupId, updateProps: { ...updateProps } });
          const g = env.tabGroups.find(x => x.id === groupId);
          if (!g) throw new Error(`No group with id: ${groupId}`);
          if (updateProps.title !== undefined) g.title = updateProps.title;
          if (updateProps.color !== undefined) g.color = updateProps.color;
          if (updateProps.collapsed !== undefined) g.collapsed = Boolean(updateProps.collapsed);
          return { ...g };
        },
        onCreated: bucket.tabGroupsOnCreated,
        onUpdated: bucket.tabGroupsOnUpdated,
        onRemoved: bucket.tabGroupsOnRemoved
      },
      alarms: {
        create(name, info) {
          env.alarmCreateCount++;
          env.alarms.set(name, { name, ...info, createdAt: Date.now(), createSeq: env.alarmCreateCount });
        },
        clear(name) {
          env.alarms.delete(name);
        },
        async get(name) {
          return env.alarms.get(name) || null;
        },
        onAlarm: bucket.alarmsOnAlarm
      },
      action: {
        async setIcon(details) {
          env.actionState.icon = details.path;
        },
        async setTitle(details) {
          env.actionState.title = details.title;
        },
        async setBadgeText(details) {
          env.actionState.badgeText = details.text;
        },
        async setBadgeBackgroundColor(details) {
          env.actionState.badgeColor = details.color;
        }
      },
      commands: {
        onCommand: bucket.commandsOnCommand
      },
      sidePanel: {
        async open(opts) {
          env.sidePanelOpened.push(opts);
        }
      },
      runtime: {
        onInstalled: bucket.runtimeOnInstalled,
        onStartup: bucket.runtimeOnStartup,
        onMessage: bucket.runtimeOnMessage,
        sendMessage(payload, callback) {
          if (!env.swListeners || env.swListeners.runtimeOnMessage.listeners.length === 0) {
            if (callback) callback(undefined);
            return;
          }
          let responded = false;
          const sendResponse = (resp) => {
            if (responded) return;
            responded = true;
            if (callback) callback(resp);
          };
          for (const fn of env.swListeners.runtimeOnMessage.listeners) {
            fn(payload, {}, sendResponse);
          }
        }
      }
    };

    return { chrome, bucket };
  }

  bootServiceWorker({ triggerOnInstalled = false } = {}) {
    const { chrome, bucket } = this.createChromeAPI(true);
    const projectRoot = this.projectRoot;
    const timers = new Set();

    const sandbox = {
      chrome,
      console: {
        log: () => {},
        warn: (...args) => this.apiCallLog.push({ api: 'console.warn', args }),
        error: (...args) => this.apiCallLog.push({ api: 'console.error', args })
      },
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
      setTimeout: (fn, ms) => {
        const id = setTimeout(fn, ms);
        timers.add(id);
        return id;
      },
      clearTimeout: (id) => {
        clearTimeout(id);
        timers.delete(id);
      },
      importScripts: (...scripts) => {
        for (const rel of scripts) {
          const abs = path.join(projectRoot, rel);
          const code = fs.readFileSync(abs, 'utf8');
          vm.runInContext(code, ctx, { filename: rel });
        }
      }
    };
    sandbox.self = sandbox;
    sandbox.globalThis = sandbox;

    const ctx = vm.createContext(sandbox);
    const bgCode = fs.readFileSync(path.join(projectRoot, 'background.js'), 'utf8');
    vm.runInContext(bgCode, ctx, { filename: 'background.js' });

    this.swCtx = sandbox;
    this.swTimers = timers;

    if (triggerOnInstalled) {
      return bucket.runtimeOnInstalled.emit({ reason: 'install' });
    }
    return Promise.resolve();
  }

  clearSwTimers() {
    if (this.swTimers) {
      for (const id of this.swTimers) clearTimeout(id);
      this.swTimers.clear();
    }
  }

  sendMessage(payload, timeoutMs = 1500) {
    return new Promise((resolve, reject) => {
      let done = false;
      const timer = setTimeout(() => {
        if (!done) {
          done = true;
          reject(new Error(`sendMessage(${payload.type}) TIMED OUT — sendResponse was never called!`));
        }
      }, timeoutMs);

      this.swCtx.chrome.runtime.sendMessage(payload, (resp) => {
        if (!done) {
          done = true;
          clearTimeout(timer);
          resolve(resp);
        }
      });
    });
  }
}

module.exports = { ChromeMockEnv };
