// TabPulse - Background Service Worker (Manifest V3)
// Handles:
// - Auto Mode real-time tab grouping & duplicate tab cleaning
// - Auto-Sleep Idle Tabs (RAM Saver via chrome.tabs.discard + chrome.alarms)
// - Auto-Collapse inactive tab groups on tab switch
// - Focus Mode & Workspace Sessions
// - Live duplicate tab counter badge & RPC message router

importScripts(
  'engine/dedup.js',
  'engine/classifiers.js',
  'engine/organizer.js',
  'engine/sleeper.js',
  'engine/sessions.js'
);

const SETTINGS_KEY = 'tabpulse_settings';
const AUTO_SLEEP_ALARM = 'tabpulse_auto_sleep_alarm';
const WORKSPACE_RESTORE_SUPPRESS_MS = 12000;

const DEFAULT_SETTINGS = {
  autoMode: false,
  strategy: 'topic', // 'topic' | 'domain' | 'custom' | 'tree' | 'recency'
  scope: 'current',  // 'current' | 'all'
  minTabsPerGroup: 2,
  autoCollapseInactive: false,
  ignorePinned: true,
  sortWithinGroups: true,
  ungroupSingletons: true,
  alwaysApplyCustomRules: true,
  // RAM Saver (Tab Sleeper) & Focus Mode
  autoSleepMinutes: 0, // 0 = off, 15, 30, 60, 120
  focusModeActive: false,
  // Duplicate options
  smartNormalize: true,
  ignoreHash: true,
  ignoreQuery: false,
  includeTitleMatch: false,
  keepPolicy: 'newest', // 'newest' | 'oldest'
  autoPreventDuplicates: false,
  // Pre-loaded sample Custom Rules
  customRules: [
    {
      id: 'rule-localhost',
      name: '⚡ Localhost Dev',
      color: 'cyan',
      pattern: 'localhost, 127.0.0.1, 0.0.0.0',
      enabled: true
    },
    {
      id: 'rule-cws',
      name: '🚀 Web Store & Extensions',
      color: 'purple',
      pattern: 'chrome.google.com/webstore, chromewebstore.google.com',
      enabled: true
    }
  ]
};

let cachedSettings = { ...DEFAULT_SETTINGS };
let settingsLoaded = false;
let settingsLoadPromise = null;
const autoOrganizeTimers = new Map(); // windowId -> timeoutId
const organizingWindows = new Set();
const suppressedAutoWindows = new Map(); // windowId -> timestampMs (e.g. during Workspace Restore)
let isRestoringWorkspace = false;
let badgeUpdateTimer = null;

async function loadSettings(force = false) {
  if (settingsLoaded && !force) return cachedSettings;
  if (settingsLoadPromise && !force) return settingsLoadPromise;

  settingsLoadPromise = (async () => {
    try {
      const res = await chrome.storage.local.get(SETTINGS_KEY);
      if (res && res[SETTINGS_KEY]) {
        cachedSettings = { ...DEFAULT_SETTINGS, ...res[SETTINGS_KEY] };
      } else {
        await chrome.storage.local.set({ [SETTINGS_KEY]: DEFAULT_SETTINGS });
        cachedSettings = { ...DEFAULT_SETTINGS };
      }
      settingsLoaded = true;
    } catch (err) {
      console.warn('TabPulse: Failed to load settings', err);
    } finally {
      settingsLoadPromise = null;
    }
    return cachedSettings;
  })();

  return settingsLoadPromise;
}

async function ensureSettingsLoaded() {
  if (!settingsLoaded) {
    await loadSettings(false);
  }
  return cachedSettings;
}

async function saveSettings(partial) {
  await ensureSettingsLoaded();
  const prevAutoSleep = Number(cachedSettings.autoSleepMinutes) || 0;
  cachedSettings = { ...cachedSettings, ...partial };
  await chrome.storage.local.set({ [SETTINGS_KEY]: cachedSettings });
  const nextAutoSleep = Number(cachedSettings.autoSleepMinutes) || 0;
  if (nextAutoSleep !== prevAutoSleep) {
    await syncAutoSleepAlarm();
  }
  scheduleBadgeUpdate();
  return cachedSettings;
}

/**
 * Ensures the Auto-Sleep alarm exists when autoSleepMinutes > 0 without
 * resetting an already-running alarm countdown on unrelated setting changes.
 */
async function syncAutoSleepAlarm() {
  if (!chrome.alarms) return;
  if (Number(cachedSettings.autoSleepMinutes) > 0) {
    try {
      const existing = typeof chrome.alarms.get === 'function'
        ? await chrome.alarms.get(AUTO_SLEEP_ALARM)
        : null;
      if (!existing) {
        chrome.alarms.create(AUTO_SLEEP_ALARM, { periodInMinutes: 5 });
      }
    } catch (_) {
      chrome.alarms.create(AUTO_SLEEP_ALARM, { periodInMinutes: 5 });
    }
  } else {
    chrome.alarms.clear(AUTO_SLEEP_ALARM);
  }
}

async function getSafeTargetWindowId(preferredWindowId = null) {
  if (preferredWindowId != null) return preferredWindowId;
  try {
    const win = await chrome.windows.getLastFocused({ windowTypes: ['normal'] });
    if (win && win.id != null) return win.id;
  } catch (_) {}
  try {
    const all = await chrome.windows.getAll({ windowTypes: ['normal'] });
    if (all && all.length > 0) return all[0].id;
  } catch (_) {}
  return null;
}

function isWindowAutoSuppressed(windowId) {
  if (isRestoringWorkspace) return true;
  if (windowId == null) return false;
  const until = suppressedAutoWindows.get(windowId);
  if (!until) return false;
  if (Date.now() < until) return true;
  suppressedAutoWindows.delete(windowId);
  return false;
}

// Kick off eager load on Service Worker startup
ensureSettingsLoaded();

// Initialize on install / startup
chrome.runtime.onInstalled.addListener(async () => {
  await loadSettings(true);
  await syncAutoSleepAlarm();
  await updateDuplicateBadge();
});

chrome.runtime.onStartup.addListener(async () => {
  await loadSettings(true);
  await syncAutoSleepAlarm();
  await updateDuplicateBadge();
});

// Periodic Auto-Sleep Idle Tabs Alarm
if (chrome.alarms) {
  chrome.alarms.onAlarm.addListener(async (alarm) => {
    if (alarm.name !== AUTO_SLEEP_ALARM) return;
    await loadSettings(true);
    const idleMins = Number(cachedSettings.autoSleepMinutes) || 0;
    if (idleMins > 0) {
      const targetWinId = cachedSettings.scope === 'all' ? null : await getSafeTargetWindowId();
      await self.TabPulseSleeper.sleepInactiveTabs(targetWinId, cachedSettings, idleMins);
    }
  });
}

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && changes[SETTINGS_KEY]) {
    const prevAutoSleep = Number(cachedSettings.autoSleepMinutes) || 0;
    cachedSettings = { ...DEFAULT_SETTINGS, ...changes[SETTINGS_KEY].newValue };
    settingsLoaded = true;
    const nextAutoSleep = Number(cachedSettings.autoSleepMinutes) || 0;
    if (nextAutoSleep !== prevAutoSleep) {
      syncAutoSleepAlarm();
    }
    scheduleBadgeUpdate();
  }
});

/**
 * Updates the extension toolbar icon & badge to reflect Focus Mode, Duplicate Count, or Auto status.
 */
async function updateDuplicateBadge() {
  try {
    await ensureSettingsLoaded();

    // 1. Update toolbar icon & tooltip for Focus Mode vs Normal Mode
    if (cachedSettings.focusModeActive) {
      await chrome.action.setIcon({
        path: {
          16: 'icons/focus16.png',
          32: 'icons/focus32.png',
          48: 'icons/focus48.png',
          128: 'icons/focus128.png'
        }
      });
      await chrome.action.setTitle({ title: 'TabPulse — 🎯 Focus Mode ACTIVE (Click to manage)' });
    } else {
      await chrome.action.setIcon({
        path: {
          16: 'icons/icon16.png',
          32: 'icons/icon32.png',
          48: 'icons/icon48.png',
          128: 'icons/icon128.png'
        }
      });
      await chrome.action.setTitle({ title: 'TabPulse — Smart Tab Organizer & RAM Saver' });
    }

    // 2. Update toolbar badge text & color
    const query = cachedSettings.scope === 'all' ? {} : { lastFocusedWindow: true };
    const tabs = await chrome.tabs.query(query);
    const dedupResult = self.TabPulseDedup.findDuplicateClusters(tabs, cachedSettings);
    const dupCount = dedupResult.totalDuplicateTabsToClose;

    if (cachedSettings.focusModeActive) {
      await chrome.action.setBadgeText({ text: 'FOC' });
      await chrome.action.setBadgeBackgroundColor({ color: '#a855f7' });
    } else if (dupCount > 0) {
      await chrome.action.setBadgeText({ text: String(dupCount) });
      await chrome.action.setBadgeBackgroundColor({ color: '#f59e0b' });
    } else if (cachedSettings.autoMode) {
      await chrome.action.setBadgeText({ text: 'ON' });
      await chrome.action.setBadgeBackgroundColor({ color: '#10b981' });
    } else {
      await chrome.action.setBadgeText({ text: '' });
    }
  } catch (err) {
    console.warn('TabPulse: Badge update error', err);
  }
}

function scheduleBadgeUpdate() {
  if (badgeUpdateTimer) clearTimeout(badgeUpdateTimer);
  badgeUpdateTimer = setTimeout(() => {
    updateDuplicateBadge();
  }, 250);
}

/**
 * Safely removes tab IDs one-by-one if batch removal encounters a stale/already-closed tab.
 */
async function safeRemoveTabs(tabIds) {
  if (!Array.isArray(tabIds) || tabIds.length === 0) return 0;
  const uniqueIds = Array.from(new Set(tabIds)).filter(id => typeof id === 'number');
  if (uniqueIds.length === 0) return 0;

  try {
    const existing = await chrome.tabs.query({});
    const existingSet = new Set(existing.map(t => t.id));
    const validIds = uniqueIds.filter(id => existingSet.has(id));
    if (validIds.length === 0) return 0;

    try {
      await chrome.tabs.remove(validIds);
      return validIds.length;
    } catch (_) {
      // Fallback: remove individually so one closed tab doesn't abort the rest
      let removed = 0;
      for (const id of validIds) {
        try {
          await chrome.tabs.remove(id);
          removed++;
        } catch (_) {}
      }
      return removed;
    }
  } catch (err) {
    console.warn('TabPulse: Safe tab remove failed', err);
    return 0;
  }
}

/**
 * Cleans all duplicate tabs in the configured scope.
 */
async function cleanDuplicatesInScope(windowId = null) {
  try {
    await ensureSettingsLoaded();
    const query = cachedSettings.scope === 'all'
      ? {}
      : (windowId ? { windowId } : { lastFocusedWindow: true });
    const tabs = await chrome.tabs.query(query);
    const dedup = self.TabPulseDedup.findDuplicateClusters(tabs, cachedSettings);
    if (dedup.allCloseTabIds.length > 0) {
      return await safeRemoveTabs(dedup.allCloseTabIds);
    }
    return 0;
  } catch (err) {
    console.warn('TabPulse: Auto duplicate cleanup error', err);
    return 0;
  }
}

/**
 * Per-window debounced Auto-Mode organizer (and optional duplicate cleaner).
 * Using a per-window timer map prevents tab updates in Window 2 from cancelling Window 1.
 */
function scheduleAutoOrganize(windowId) {
  if (windowId == null) return;
  if (!cachedSettings.autoMode || organizingWindows.has(windowId) || isWindowAutoSuppressed(windowId)) {
    return;
  }
  if (autoOrganizeTimers.has(windowId)) {
    clearTimeout(autoOrganizeTimers.get(windowId));
  }

  const timerId = setTimeout(async () => {
    autoOrganizeTimers.delete(windowId);
    await ensureSettingsLoaded();
    if (!cachedSettings.autoMode || organizingWindows.has(windowId) || isWindowAutoSuppressed(windowId)) {
      return;
    }
    organizingWindows.add(windowId);
    try {
      if (cachedSettings.autoPreventDuplicates) {
        await cleanDuplicatesInScope(windowId);
      }
      await self.TabPulseOrganizer.applyGroupingPlanToWindow(
        windowId,
        cachedSettings.strategy,
        cachedSettings,
        false
      );
    } catch (err) {
      console.warn('TabPulse: Auto organize failed', err);
    } finally {
      organizingWindows.delete(windowId);
      scheduleBadgeUpdate();
    }
  }, 550);

  autoOrganizeTimers.set(windowId, timerId);
}

// Tab Event Listeners — all await ensureSettingsLoaded() to survive MV3 Service Worker cold starts!
chrome.tabs.onUpdated.addListener(async (tabId, changeInfo, tab) => {
  if (!changeInfo.url && !changeInfo.title && changeInfo.status !== 'complete') return;
  await ensureSettingsLoaded();
  scheduleBadgeUpdate();

  if (!cachedSettings.autoMode) return;
  if (!tab || !tab.url || !self.TabPulseDedup.isOrganizableUrl(tab.url)) return;
  if (isWindowAutoSuppressed(tab.windowId)) return;

  // Auto-Clean / Prevent Duplicate Tabs in Auto Mode
  if (cachedSettings.autoPreventDuplicates && (changeInfo.url || changeInfo.status === 'complete')) {
    if (!(cachedSettings.ignorePinned && tab.pinned)) {
      try {
        const query = cachedSettings.scope === 'all' ? {} : { windowId: tab.windowId };
        const scopeTabs = await chrome.tabs.query(query);
        const normTarget = self.TabPulseDedup.normalizeUrl(tab.url, cachedSettings);
        const existing = scopeTabs.find(t => {
          if (t.id === tab.id || !t.url) return false;
          // Stay consistent with findDuplicateClusters: ignore pinned tabs if ignorePinned is ON
          if (cachedSettings.ignorePinned && t.pinned) return false;
          if (self.TabPulseDedup.normalizeUrl(t.url, cachedSettings) === normTarget) return true;
          if (cachedSettings.includeTitleMatch && tab.title && t.title) {
            try {
              const u1 = new URL(tab.url);
              const u2 = new URL(t.url);
              const h1 = u1.host.replace(/^www\./, '').toLowerCase();
              const h2 = u2.host.replace(/^www\./, '').toLowerCase();
              return h1 === h2 && tab.title.trim().toLowerCase() === t.title.trim().toLowerCase();
            } catch (_) {}
          }
          return false;
        });

        if (existing) {
          if (tab.active) {
            await chrome.tabs.update(existing.id, { active: true });
            if (existing.windowId !== tab.windowId) {
              await chrome.windows.update(existing.windowId, { focused: true });
            }
          }
          await safeRemoveTabs([tab.id]);
          scheduleBadgeUpdate();
          return;
        }
      } catch (_) {}
    }
  }

  scheduleAutoOrganize(tab.windowId);
});

chrome.tabs.onRemoved.addListener(async () => {
  await ensureSettingsLoaded();
  scheduleBadgeUpdate();
});

chrome.tabs.onCreated.addListener(async () => {
  await ensureSettingsLoaded();
  scheduleBadgeUpdate();
});

chrome.tabs.onActivated.addListener(async (activeInfo) => {
  await ensureSettingsLoaded();
  scheduleBadgeUpdate();
  if (!cachedSettings.autoMode || !cachedSettings.autoCollapseInactive) return;

  try {
    const activeTab = await chrome.tabs.get(activeInfo.tabId);
    const groups = await chrome.tabGroups.query({ windowId: activeInfo.windowId });

    for (const g of groups) {
      const shouldCollapse = g.id !== activeTab.groupId;
      if (g.collapsed !== shouldCollapse) {
        await chrome.tabGroups.update(g.id, { collapsed: shouldCollapse });
      }
    }
  } catch (_) {}
});

// Keyboard Shortcuts
chrome.commands.onCommand.addListener(async (command) => {
  await loadSettings(true);
  const targetWinId = cachedSettings.scope === 'all' ? null : await getSafeTargetWindowId();
  if (command === 'organize-tabs') {
    await self.TabPulseOrganizer.organizeTabs({
      scope: cachedSettings.scope,
      strategy: cachedSettings.strategy,
      settings: cachedSettings,
      windowId: targetWinId
    });
    scheduleBadgeUpdate();
  } else if (command === 'clean-duplicates') {
    await cleanDuplicatesInScope(targetWinId);
    scheduleBadgeUpdate();
  } else if (command === 'sleep-inactive') {
    await self.TabPulseSleeper.sleepInactiveTabs(targetWinId, cachedSettings, 0);
  }
});

// Message Router for Popup / Side Panel UI (wrapped in try/catch so sendResponse is ALWAYS called)
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  (async () => {
    try {
      await loadSettings(true);

      switch (msg.type) {
        case 'GET_STATE': {
          const winId = await getSafeTargetWindowId(msg.windowId);
          const tabs = await chrome.tabs.query(
            cachedSettings.scope === 'all' || winId == null ? {} : { windowId: winId }
          );
          const allTabs = await chrome.tabs.query({});
          const allWindows = await chrome.windows.getAll({ windowTypes: ['normal'] });
          const groups = await chrome.tabGroups.query(
            cachedSettings.scope === 'all' || winId == null ? {} : { windowId: winId }
          );
          const allGroups = await chrome.tabGroups.query({});
          const groupTitleMap = {};
          for (const g of allGroups) {
            groupTitleMap[g.id] = { title: g.title || 'Group', color: g.color || 'grey' };
          }

          const undoData = await chrome.storage.local.get(self.TabPulseOrganizer.UNDO_STORAGE_KEY);
          const sessions = await self.TabPulseSessions.getSessions();
          // Exclude Paused (Focus) tabs from grouping preview while Focus Mode is active
          const focusGroupIds = new Set();
          if (cachedSettings.focusModeActive) {
            for (const g of allGroups) {
              if ((g.title || '').toLowerCase().includes('paused (focus)')) {
                focusGroupIds.add(g.id);
              }
            }
          }
          const tabsForPlan = focusGroupIds.size > 0
            ? tabs.filter(t => !focusGroupIds.has(t.groupId))
            : tabs;

          const plan = self.TabPulseClassifier.buildPlanForScope(tabsForPlan, cachedSettings.strategy, cachedSettings);
          const dedup = self.TabPulseDedup.findDuplicateClusters(tabs, cachedSettings);
          const ramStats = self.TabPulseSleeper.getRamStats(tabs, cachedSettings);

          const searchableTabs = allTabs.map(t => ({
            id: t.id,
            windowId: t.windowId,
            title: t.title || t.url || 'Untitled',
            url: t.url || '',
            favIconUrl: t.favIconUrl || '',
            discarded: Boolean(t.discarded),
            audible: Boolean(t.audible),
            active: Boolean(t.active),
            groupTitle: t.groupId && t.groupId !== -1 && groupTitleMap[t.groupId] ? groupTitleMap[t.groupId].title : ''
          }));

          sendResponse({
            ok: true,
            settings: cachedSettings,
            windowId: winId,
            windowCount: allWindows.length,
            totalTabsCount: tabs.length,
            existingGroupsCount: groups.length,
            hasUndoSnapshot: Boolean(undoData && undoData[self.TabPulseOrganizer.UNDO_STORAGE_KEY]),
            plan,
            dedup,
            ramStats,
            sessions,
            searchableTabs
          });
          break;
        }

        case 'UPDATE_SETTINGS': {
          const updated = await saveSettings(msg.settings || {});
          let autoCleanedCount = 0;
          let autoSleptCount = 0;
          const targetWinId = updated.scope === 'all' ? null : await getSafeTargetWindowId(msg.windowId);

          if (updated.autoMode && (msg.triggerAutoOrganize || msg.triggerAutoCleanDups)) {
            if (updated.autoPreventDuplicates) {
              autoCleanedCount = await cleanDuplicatesInScope(targetWinId);
            }
            if (msg.triggerAutoOrganize) {
              await self.TabPulseOrganizer.organizeTabs({
                scope: updated.scope,
                strategy: updated.strategy,
                settings: updated,
                windowId: targetWinId
              });
            }
            await updateDuplicateBadge();
          }
          if (msg.triggerAutoSleep && Number(updated.autoSleepMinutes) > 0) {
            const res = await self.TabPulseSleeper.sleepInactiveTabs(
              targetWinId,
              updated,
              Number(updated.autoSleepMinutes)
            );
            autoSleptCount = res.sleptCount;
          }
          sendResponse({ ok: true, settings: updated, autoCleanedCount, autoSleptCount });
          break;
        }

        case 'ORGANIZE_NOW': {
          const targetWinId = cachedSettings.scope === 'all' ? null : await getSafeTargetWindowId(msg.windowId);
          if (targetWinId != null) organizingWindows.add(targetWinId);
          try {
            const strategy = msg.strategy || cachedSettings.strategy;
            const result = await self.TabPulseOrganizer.organizeTabs({
              scope: cachedSettings.scope,
              strategy,
              settings: cachedSettings,
              windowId: targetWinId
            });
            await updateDuplicateBadge();
            sendResponse({ ok: true, result });
          } finally {
            if (targetWinId != null) organizingWindows.delete(targetWinId);
          }
          break;
        }

        case 'ORGANIZE_SINGLE_GROUP': {
          const res = await self.TabPulseOrganizer.organizeSingleGroup(
            msg.tabIds || [],
            msg.title || 'Group',
            msg.color || 'blue',
            cachedSettings
          );
          await updateDuplicateBadge();
          sendResponse({ ok: true, result: res });
          break;
        }

        case 'CLEAN_DUPLICATES': {
          const closedCount = await safeRemoveTabs(msg.tabIds || []);
          await updateDuplicateBadge();
          sendResponse({ ok: true, closedCount });
          break;
        }

        case 'SLEEP_INACTIVE': {
          const targetWinId = cachedSettings.scope === 'all' ? null : await getSafeTargetWindowId(msg.windowId);
          const res = await self.TabPulseSleeper.sleepInactiveTabs(
            targetWinId,
            cachedSettings,
            Number(msg.minIdleMinutes) || 0
          );
          sendResponse({ ok: true, result: res });
          break;
        }

        case 'ACTIVATE_FOCUS_MODE': {
          const nextActive = msg.forceState !== undefined
            ? Boolean(msg.forceState)
            : !cachedSettings.focusModeActive;

          await saveSettings({ focusModeActive: nextActive });
          const targetWinId = cachedSettings.scope === 'all' ? null : await getSafeTargetWindowId(msg.windowId);
          let res;
          if (nextActive) {
            res = await self.TabPulseSleeper.activateFocusMode(targetWinId, cachedSettings);
          } else {
            res = await self.TabPulseSleeper.deactivateFocusMode(targetWinId);
          }
          await updateDuplicateBadge();
          sendResponse({ ok: true, focusModeActive: nextActive, result: res });
          break;
        }

        case 'SAVE_WORKSPACE': {
          const targetWinId = await getSafeTargetWindowId(msg.windowId);
          const res = await self.TabPulseSessions.saveSession(
            msg.name,
            targetWinId,
            Boolean(msg.closeAfterSave)
          );
          sendResponse(res);
          break;
        }

        case 'RESTORE_WORKSPACE': {
          isRestoringWorkspace = true;
          try {
            const res = await self.TabPulseSessions.restoreSession(
              msg.sessionId,
              msg.inNewWindow !== false
            );
            // Suppress Auto Mode for the restored window while its tabs finish loading
            if (res && res.ok && res.windowId != null) {
              suppressedAutoWindows.set(res.windowId, Date.now() + WORKSPACE_RESTORE_SUPPRESS_MS);
            }
            sendResponse(res);
          } finally {
            isRestoringWorkspace = false;
          }
          break;
        }

        case 'DELETE_WORKSPACE': {
          const res = await self.TabPulseSessions.deleteSession(msg.sessionId);
          sendResponse(res);
          break;
        }

        case 'JUMP_TO_TAB': {
          if (msg.tabId) {
            try {
              await chrome.tabs.update(msg.tabId, { active: true });
              if (msg.windowId) {
                await chrome.windows.update(msg.windowId, { focused: true });
              }
            } catch (_) {}
          }
          sendResponse({ ok: true });
          break;
        }

        case 'CLOSE_TAB': {
          if (msg.tabId) {
            await safeRemoveTabs([msg.tabId]);
          }
          await updateDuplicateBadge();
          sendResponse({ ok: true });
          break;
        }

        case 'COLLAPSE_ALL': {
          const targetWinId = cachedSettings.scope === 'all' ? null : await getSafeTargetWindowId(msg.windowId);
          const res = await self.TabPulseOrganizer.setAllGroupsCollapsed(
            Boolean(msg.collapsed),
            targetWinId
          );
          sendResponse({ ok: true, result: res });
          break;
        }

        case 'UNGROUP_ALL': {
          const targetWinId = cachedSettings.scope === 'all' ? null : await getSafeTargetWindowId(msg.windowId);
          const res = await self.TabPulseOrganizer.ungroupAllTabs(targetWinId);
          sendResponse({ ok: true, result: res });
          break;
        }

        case 'UNDO_LAST': {
          const res = await self.TabPulseOrganizer.restoreUndoSnapshot();
          await updateDuplicateBadge();
          sendResponse({ ok: true, result: res });
          break;
        }

        default:
          sendResponse({ ok: false, error: 'Unknown message type' });
      }
    } catch (err) {
      console.warn('TabPulse: Message handler error for', msg && msg.type, err);
      sendResponse({ ok: false, error: err && err.message ? err.message : 'Internal error' });
    }
  })();
  return true;
});
