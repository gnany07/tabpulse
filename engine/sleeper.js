// TabPulse - Smart RAM Saver (Tab Sleeper) & Focus Mode Engine
// Uses native chrome.tabs.discard() to free ~50-150 MB RAM per inactive tab
// Tabs stay in their Chrome Tab Groups and wake up automatically on click!

(function (globalScope) {
  const FOCUS_SNAPSHOT_KEY = 'tabpulse_focus_snapshot';

  const DISTRACTION_DOMAINS = [
    'x.com', 'twitter.com', 'reddit.com', 'instagram.com', 'facebook.com',
    'tiktok.com', 'threads.net', 'bsky.app', 'pinterest.com', 'tumblr.com',
    'snapchat.com', 'quora.com', '9gag.com',
    'youtube.com', 'netflix.com', 'hulu.com', 'disneyplus.com', 'max.com',
    'primevideo.com', 'twitch.tv', 'crunchyroll.com', 'vimeo.com',
    'hotstar.com', 'jiocinema.com',
    'amazon.com', 'amazon.in', 'ebay.com', 'walmart.com', 'target.com', 'bestbuy.com',
    'etsy.com', 'aliexpress.com', 'flipkart.com', 'swiggy.com', 'zomato.com',
    'espn.com', 'news.ycombinator.com'
  ];

  const DISTRACTION_GROUP_KEYWORDS = [
    'media', 'music', 'social', 'comms', 'shopping', 'deals', 'news',
    'youtube', 'netflix', 'reddit', 'twitter', 'x / twitter', 'instagram',
    'twitch', 'amazon', 'paused (focus)'
  ];

  // Word-boundary regex prevents substring false positives like "ai" matching "Retail" or "Gmail"
  const WORK_GROUP_REGEX = /\b(ai|llm|dev|cloud|docs|research|work|productivity|github|localhost)\b/i;

  const AVG_MB_PER_TAB = 95;

  function isDistractionTab(tab) {
    if (!tab || !tab.url) return false;
    // Never treat actively playing focus music (Spotify, YT Music, SoundCloud) or live calls as distractions
    if (tab.audible && isAudioProtectedTab(tab)) return false;

    let host = '';
    try {
      host = new URL(tab.url).hostname.toLowerCase().replace(/^www\./, '');
    } catch (_) {}

    // 1. Always treat explicit distraction domains as distractions in Focus Mode
    //    (even if a tweet or YouTube video happens to mention AI/coding keywords)
    if (host) {
      for (const dom of DISTRACTION_DOMAINS) {
        if (host === dom || host.endsWith('.' + dom)) return true;
      }
    }

    // 2. Also treat any tab classified into Media, Social, Shopping, or News as a distraction
    if (globalScope.TabPulseClassifier) {
      const topic = globalScope.TabPulseClassifier.scoreTopicGroup(tab);
      if (topic && ['topic:media', 'topic:social', 'topic:shopping', 'topic:news'].includes(topic.key)) {
        return true;
      }
    }

    return false;
  }

  // Music & call domains stay protected from discard when playing audio even in Focus Mode
  const AUDIO_PROTECTED_DOMAINS = [
    'open.spotify.com', 'music.youtube.com', 'soundcloud.com',
    'meet.google.com', 'zoom.us', 'teams.microsoft.com'
  ];

  function isAudioProtectedTab(tab) {
    if (!tab || !tab.url) return false;
    try {
      const host = new URL(tab.url).hostname.toLowerCase().replace(/^www\./, '');
      return AUDIO_PROTECTED_DOMAINS.some(dom => host === dom || host.endsWith('.' + dom));
    } catch (_) {
      return false;
    }
  }

  function isSleepEligible(tab, settings = {}, { allowLoading = false, allowAudible = false } = {}) {
    if (!tab || !tab.id) return false;
    if (tab.active) return false;
    if (tab.discarded) return false;
    if (tab.audible && (!allowAudible || isAudioProtectedTab(tab))) return false;
    if (tab.autoDiscardable === false) return false; // Respect browser/user discard protection
    if (!allowLoading && tab.status === 'loading') return false; // Never abort tabs that are still loading during idle sleep
    if (settings.ignorePinned !== false && tab.pinned) return false;
    if (!tab.url || tab.url.startsWith('chrome://') || tab.url.startsWith('chrome-extension://') || tab.url.startsWith('about:')) {
      return false;
    }
    return true;
  }

  function formatRamMB(mb) {
    if (mb >= 1024) {
      return `${(mb / 1024).toFixed(1)} GB`;
    }
    return `${Math.round(mb)} MB`;
  }

  function getRamStats(tabs = [], settings = {}) {
    const sleepingCount = tabs.filter(t => t && t.discarded).length;
    const eligibleToSleepCount = tabs.filter(t => isSleepEligible(t, settings)).length;
    const estimatedSavedMB = sleepingCount * AVG_MB_PER_TAB;
    return {
      sleepingCount,
      eligibleToSleepCount,
      estimatedSavedMB,
      estimatedSavedLabel: formatRamMB(estimatedSavedMB)
    };
  }

  /**
   * Discards (sleeps) inactive tabs to save RAM.
   */
  async function sleepInactiveTabs(windowId = null, settings = {}, minIdleMinutes = 0) {
    const query = windowId ? { windowId } : {};
    const tabs = await chrome.tabs.query(query);
    const now = Date.now();
    let sleptCount = 0;

    for (const tab of tabs) {
      if (!isSleepEligible(tab, settings)) continue;

      if (minIdleMinutes > 0) {
        const lastAccessed = tab.lastAccessed || now;
        const idleMins = (now - lastAccessed) / 60000;
        if (idleMins < minIdleMinutes) continue;
      }

      try {
        await chrome.tabs.discard(tab.id);
        sleptCount++;
      } catch (_) {}
    }

    return {
      sleptCount,
      estimatedSavedMB: sleptCount * AVG_MB_PER_TAB,
      estimatedSavedLabel: formatRamMB(sleptCount * AVG_MB_PER_TAB)
    };
  }

  /**
   * Focus Mode:
   * 1. Finds all distracting tabs (X/Twitter, YouTube, Reddit, Social, Shopping, Media, News).
   * 2. Saves their original group metadata so exiting Focus Mode restores them cleanly.
   * 3. If the currently active tab is a distraction, switches focus to a work/non-distraction tab first.
   * 4. Groups all distraction tabs into a collapsed "🎯 Paused (Focus)" group & sleeps them to free RAM.
   * 5. Expands work/dev/AI/docs groups so you can focus immediately.
   */
  async function activateFocusMode(windowId = null, settings = {}) {
    const targetWindows = windowId
      ? [{ id: windowId }]
      : await chrome.windows.getAll({ windowTypes: ['normal'] });

    let totalGroupedDistractions = 0;
    let totalCollapsedGroups = 0;
    let totalSleptTabs = 0;
    const savedTabRecords = [];

    for (const win of targetWindows) {
      const tabs = await chrome.tabs.query({ windowId: win.id });
      const groups = await chrome.tabGroups.query({ windowId: win.id });
      const groupById = new Map(groups.map(g => [g.id, g]));

      const distractionGroupIds = new Set();
      for (const g of groups) {
        const titleLower = (g.title || '').toLowerCase();
        if (DISTRACTION_GROUP_KEYWORDS.some(k => titleLower.includes(k))) {
          distractionGroupIds.add(g.id);
        }
      }

      const distractionTabs = tabs.filter(t => {
        if (t.pinned) return false; // Chrome cannot group pinned tabs
        if (!t.url || t.url.startsWith('chrome://') || t.url.startsWith('chrome-extension://')) return false;
        return distractionGroupIds.has(t.groupId) || isDistractionTab(t);
      });

      if (distractionTabs.length > 0) {
        // Record pre-Focus group state for clean restoration on deactivateFocusMode()
        for (const t of distractionTabs) {
          const origGroup = t.groupId && t.groupId !== -1 ? groupById.get(t.groupId) : null;
          const isAlreadyFocusGroup = origGroup && (origGroup.title || '').toLowerCase().includes('paused (focus)');
          savedTabRecords.push({
            id: t.id,
            windowId: win.id,
            groupId: origGroup && !isAlreadyFocusGroup ? origGroup.id : -1,
            groupInfo: origGroup && !isAlreadyFocusGroup
              ? { title: origGroup.title || '', color: origGroup.color || 'grey', collapsed: Boolean(origGroup.collapsed) }
              : null
          });
        }

        const distractionTabIdSet = new Set(distractionTabs.map(t => t.id));

        // If user is currently viewing a distraction tab (e.g. x.com), switch to a non-distraction tab first
        // (or open a clean New Tab if ALL open tabs in this window are distractions so Chrome can collapse & sleep them!)
        const activeTab = tabs.find(t => t.active);
        if (activeTab && distractionTabIdSet.has(activeTab.id)) {
          const safeWorkTab = tabs.find(t => !distractionTabIdSet.has(t.id));
          if (safeWorkTab) {
            try {
              await chrome.tabs.update(safeWorkTab.id, { active: true });
            } catch (_) {}
          } else {
            try {
              await chrome.tabs.create({ windowId: win.id, active: true });
            } catch (_) {}
          }
        }

        // Group all distraction tabs into a single collapsed "🎯 Paused (Focus)" tab group
        const existingFocusGroup = groups.find(g => (g.title || '').toLowerCase().includes('paused (focus)'));
        const tabIds = distractionTabs.map(t => t.id);

        try {
          let focusGroupId;
          if (existingFocusGroup) {
            try {
              focusGroupId = await chrome.tabs.group({ groupId: existingFocusGroup.id, tabIds });
            } catch (_) {
              focusGroupId = await chrome.tabs.group({ createProperties: { windowId: win.id }, tabIds });
            }
          } else {
            focusGroupId = await chrome.tabs.group({
              createProperties: { windowId: win.id },
              tabIds
            });
          }

          // Re-check active tab before collapsing (Chrome won't collapse if active tab is still inside)
          const updatedTabs = await chrome.tabs.query({ windowId: win.id, active: true });
          const activeIsStillInside = updatedTabs.some(t => t.groupId === focusGroupId);

          await chrome.tabGroups.update(focusGroupId, {
            title: '🎯 Paused (Focus)',
            color: 'grey',
            collapsed: !activeIsStillInside
          });

          totalGroupedDistractions += tabIds.length;
          if (!activeIsStillInside) totalCollapsedGroups++;
        } catch (err) {
          console.warn('TabPulse Focus Mode group error:', err);
        }

        // Sleep (discard) all distraction tabs (including playing YouTube/Twitch/X videos, while protecting Spotify/music/calls)
        const refreshedTabs = await chrome.tabs.query({ windowId: win.id });
        for (const t of refreshedTabs) {
          if (!distractionTabIdSet.has(t.id)) continue;
          if (!isSleepEligible(t, settings, { allowLoading: true, allowAudible: true })) continue;
          try {
            const discarded = await chrome.tabs.discard(t.id);
            if (discarded && discarded.id && discarded.id !== t.id) {
              for (const rec of savedTabRecords) {
                if (rec.id === t.id) rec.id = discarded.id;
              }
            }
            totalSleptTabs++;
          } catch (_) {}
        }
      }

      // Expand work/dev/AI/docs groups so they are ready for deep work (word-boundary matched!)
      const latestGroups = await chrome.tabGroups.query({ windowId: win.id });
      for (const g of latestGroups) {
        const title = g.title || '';
        if (title.toLowerCase().includes('paused (focus)')) continue;
        if (WORK_GROUP_REGEX.test(title) && g.collapsed) {
          try {
            await chrome.tabGroups.update(g.id, { collapsed: false });
          } catch (_) {}
        }
      }
    }

    if (savedTabRecords.length > 0) {
      try {
        await chrome.storage.local.set({ [FOCUS_SNAPSHOT_KEY]: { timestamp: Date.now(), tabs: savedTabRecords } });
      } catch (_) {}
    }

    return {
      groupedDistractions: totalGroupedDistractions,
      collapsedGroups: totalCollapsedGroups,
      sleptTabs: totalSleptTabs,
      estimatedSavedLabel: formatRamMB(totalSleptTabs * AVG_MB_PER_TAB)
    };
  }

  /**
   * Exits Focus Mode: restores distraction tabs back to their pre-Focus groups (or ungroups them)
   * so no tabs stay trapped in the grey "🎯 Paused (Focus)" group.
   */
  async function deactivateFocusMode(windowId = null) {
    const query = windowId ? { windowId } : {};
    const groups = await chrome.tabGroups.query(query);
    const focusGroupIds = new Set(
      groups
        .filter(g => (g.title || '').toLowerCase().includes('paused (focus)'))
        .map(g => g.id)
    );

    const data = await chrome.storage.local.get(FOCUS_SNAPSHOT_KEY);
    const snapshot = data && data[FOCUS_SNAPSHOT_KEY];
    const allLiveTabs = await chrome.tabs.query(query);
    const liveById = new Map(allLiveTabs.map(t => [t.id, t]));
    const handledTabIds = new Set();
    let restoredGroups = 0;

    if (snapshot && Array.isArray(snapshot.tabs) && snapshot.tabs.length > 0) {
      const toUngroup = [];
      const byOrigGroup = new Map();

      for (const rec of snapshot.tabs) {
        const live = liveById.get(rec.id);
        if (!live || live.pinned) continue;
        // Only touch tabs that are still inside a Focus group
        if (!focusGroupIds.has(live.groupId)) continue;
        handledTabIds.add(live.id);

        if (rec.groupInfo) {
          const key = `${live.windowId}:${rec.groupInfo.title.toLowerCase()}`;
          if (!byOrigGroup.has(key)) {
            byOrigGroup.set(key, { windowId: live.windowId, info: rec.groupInfo, tabIds: [] });
          }
          byOrigGroup.get(key).tabIds.push(live.id);
        } else {
          toUngroup.push(live.id);
        }
      }

      if (toUngroup.length > 0) {
        try {
          await chrome.tabs.ungroup(toUngroup);
        } catch (_) {}
      }

      for (const grp of byOrigGroup.values()) {
        if (grp.tabIds.length === 0) continue;
        try {
          const liveWinGroups = await chrome.tabGroups.query({ windowId: grp.windowId });
          const existing = liveWinGroups.find(
            g => (g.title || '').trim().toLowerCase() === grp.info.title.trim().toLowerCase()
          );
          let gid;
          if (existing) {
            gid = await chrome.tabs.group({ groupId: existing.id, tabIds: grp.tabIds });
          } else {
            gid = await chrome.tabs.group({
              createProperties: { windowId: grp.windowId },
              tabIds: grp.tabIds
            });
          }
          await chrome.tabGroups.update(gid, {
            title: grp.info.title,
            color: grp.info.color,
            collapsed: false
          });
          restoredGroups++;
        } catch (_) {}
      }
    }

    // Ungroup any remaining tabs left in a "🎯 Paused (Focus)" group (e.g. if snapshot was missing)
    const remainingFocusTabs = allLiveTabs
      .filter(t => !t.pinned && focusGroupIds.has(t.groupId) && !handledTabIds.has(t.id))
      .map(t => t.id);

    if (remainingFocusTabs.length > 0) {
      try {
        await chrome.tabs.ungroup(remainingFocusTabs);
        restoredGroups++;
      } catch (_) {}
    }

    try {
      await chrome.storage.local.remove(FOCUS_SNAPSHOT_KEY);
    } catch (_) {}

    return { restoredGroups };
  }

  const api = {
    AVG_MB_PER_TAB,
    FOCUS_SNAPSHOT_KEY,
    DISTRACTION_DOMAINS,
    isDistractionTab,
    isSleepEligible,
    formatRamMB,
    getRamStats,
    sleepInactiveTabs,
    activateFocusMode,
    deactivateFocusMode
  };

  globalScope.TabPulseSleeper = api;
})(typeof globalThis !== 'undefined' ? globalThis : (typeof self !== 'undefined' ? self : window));
