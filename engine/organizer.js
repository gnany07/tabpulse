// TabPulse - Chrome TabGroups Applicator & Undo Snapshot Manager

(function (globalScope) {
  const UNDO_STORAGE_KEY = 'tabpulse_undo_snapshot';

  /**
   * Captures current tab layout (index, groupId, group title/color/collapsed) before organizing
   * so the user can 1-click Undo.
   */
  async function saveUndoSnapshot(windowId) {
    try {
      const query = windowId ? { windowId } : {};
      const tabs = await chrome.tabs.query(query);
      const groups = await chrome.tabGroups.query(windowId ? { windowId } : {});
      const groupMeta = {};
      for (const g of groups) {
        groupMeta[g.id] = { title: g.title || '', color: g.color || 'grey', collapsed: Boolean(g.collapsed) };
      }

      const snapshot = {
        timestamp: Date.now(),
        windowId: windowId || null,
        tabs: tabs.map(t => ({
          id: t.id,
          windowId: t.windowId,
          index: t.index,
          pinned: Boolean(t.pinned),
          groupId: t.groupId,
          groupInfo: t.groupId && t.groupId !== -1 ? groupMeta[t.groupId] : null
        }))
      };

      await chrome.storage.local.set({ [UNDO_STORAGE_KEY]: snapshot });
      return snapshot;
    } catch (err) {
      console.warn('TabPulse: Failed to save undo snapshot', err);
      return null;
    }
  }

  /**
   * Restores the most recent pre-organization tab layout.
   * Restores per-window in exact Chrome-safe order:
   * 1. Ungroup existing snapshot tabs in the window
   * 2. Move tabs back to original index positions
   * 3. Re-create original tab groups & metadata (so tabs.move never breaks group membership!)
   */
  async function restoreUndoSnapshot() {
    const data = await chrome.storage.local.get(UNDO_STORAGE_KEY);
    const snapshot = data[UNDO_STORAGE_KEY];
    if (!snapshot || !Array.isArray(snapshot.tabs) || snapshot.tabs.length === 0) {
      return { restored: false, reason: 'No undo snapshot available' };
    }

    const existingTabs = await chrome.tabs.query({});
    const existingById = new Map(existingTabs.map(t => [t.id, t]));

    // Partition surviving snapshot tabs by windowId
    const byWindow = new Map();
    for (const t of snapshot.tabs) {
      const liveTab = existingById.get(t.id);
      if (!liveTab) continue;
      if (!byWindow.has(t.windowId)) byWindow.set(t.windowId, []);
      byWindow.get(t.windowId).push({ snap: t, live: liveTab });
    }

    let restoredCount = 0;

    for (const [winId, items] of byWindow.entries()) {
      // 1. Ungroup all currently-grouped tabs from the snapshot in this window first
      const currentlyGrouped = items
        .filter(({ live }) => live.groupId && live.groupId !== -1 && !live.pinned)
        .map(({ snap }) => snap.id);

      if (currentlyGrouped.length > 0) {
        try {
          await chrome.tabs.ungroup(currentlyGrouped);
        } catch (_) {}
      }

      // 2. Restore original tab index order within this window BEFORE re-creating groups
      const sortedByIndex = [...items].sort((a, b) => a.snap.index - b.snap.index);
      for (const { snap, live } of sortedByIndex) {
        try {
          await chrome.tabs.move(snap.id, {
            windowId: live.windowId === winId ? undefined : winId,
            index: snap.index
          });
        } catch (_) {}
      }

      // 3. Re-create original tab groups now that tabs are back in their contiguous slots
      const byOldGroup = new Map();
      for (const { snap, live } of sortedByIndex) {
        if (live.pinned) continue;
        if (snap.groupId && snap.groupId !== -1 && snap.groupInfo) {
          if (!byOldGroup.has(snap.groupId)) {
            byOldGroup.set(snap.groupId, { info: snap.groupInfo, tabIds: [] });
          }
          byOldGroup.get(snap.groupId).tabIds.push(snap.id);
        }
      }

      const activeWinTabs = await chrome.tabs.query({ windowId: winId, active: true });
      const activeIds = new Set(activeWinTabs.map(t => t.id));

      for (const grp of byOldGroup.values()) {
        if (grp.tabIds.length === 0) continue;
        try {
          const newGroupId = await chrome.tabs.group({
            createProperties: { windowId: winId },
            tabIds: grp.tabIds
          });
          const containsActive = grp.tabIds.some(id => activeIds.has(id));
          await chrome.tabGroups.update(newGroupId, {
            title: grp.info.title,
            color: grp.info.color,
            collapsed: Boolean(grp.info.collapsed) && !containsActive
          });
        } catch (_) {}
      }

      restoredCount += sortedByIndex.length;
    }

    await chrome.storage.local.remove(UNDO_STORAGE_KEY);
    return { restored: true, count: restoredCount };
  }

  /**
   * Reorders tabs inside a Chrome tab group to match orderedTabIds.
   * Needed because chrome.tabs.group({ tabIds }) preserves existing tab-strip index order.
   */
  async function reorderGroupTabs(windowId, groupId, orderedTabIds) {
    if (!Array.isArray(orderedTabIds) || orderedTabIds.length < 2) return;
    try {
      const groupTabs = await chrome.tabs.query({ windowId, groupId });
      if (groupTabs.length < 2) return;
      const startIndex = Math.min(...groupTabs.map(t => t.index));
      const groupTabSet = new Set(groupTabs.map(t => t.id));
      const validOrdered = orderedTabIds.filter(id => groupTabSet.has(id));

      for (let i = 0; i < validOrdered.length; i++) {
        await chrome.tabs.move(validOrdered[i], { index: startIndex + i });
      }
    } catch (_) {}
  }

  /**
   * Finds a live existing group in windowId matching title (case-insensitive).
   */
  async function findLiveGroupByTitle(windowId, title) {
    const target = (title || '').trim().toLowerCase();
    if (!target) return null;
    const liveGroups = await chrome.tabGroups.query({ windowId });
    return liveGroups.find(g => (g.title || '').trim().toLowerCase() === target) || null;
  }

  /**
   * Executes a grouping plan inside a target Chrome window.
   */
  async function applyGroupingPlanToWindow(windowId, strategy, settings = {}, saveSnapshot = true) {
    if (saveSnapshot) {
      await saveUndoSnapshot(windowId);
    }

    const allTabs = await chrome.tabs.query({ windowId });
    const existingGroups = await chrome.tabGroups.query({ windowId });

    // Protect "🎯 Paused (Focus)" tabs when Focus Mode is active so organizing never undoes Focus Mode
    const focusGroupIds = new Set();
    if (settings.focusModeActive) {
      for (const g of existingGroups) {
        if ((g.title || '').toLowerCase().includes('paused (focus)')) {
          focusGroupIds.add(g.id);
        }
      }
    }

    const tabsForPlan = focusGroupIds.size > 0
      ? allTabs.filter(t => !focusGroupIds.has(t.groupId))
      : allTabs;

    const plan = globalScope.TabPulseClassifier.buildGroupingPlan(tabsForPlan, strategy, settings);

    let groupsCreatedOrUpdated = 0;

    for (const grp of plan.groups) {
      // Chrome natively rejects pinning + grouping simultaneously
      const groupableTabs = (grp.tabs || []).filter(t => !t.pinned);
      const groupableIds = groupableTabs.map(t => t.id);
      if (groupableIds.length === 0) continue;

      try {
        // Always query live groups so we never reuse a group ID auto-deleted by Chrome in an earlier iteration
        const existing = await findLiveGroupByTitle(windowId, grp.title);
        let groupId;

        if (existing) {
          try {
            groupId = await chrome.tabs.group({
              groupId: existing.id,
              tabIds: groupableIds
            });
          } catch (_) {
            // Fallback: if existing group vanished mid-call, create a new group
            groupId = await chrome.tabs.group({
              createProperties: { windowId },
              tabIds: groupableIds
            });
          }
        } else {
          groupId = await chrome.tabs.group({
            createProperties: { windowId },
            tabIds: groupableIds
          });
        }

        // Actually reorder tabs alphabetically inside the group when sortWithinGroups is enabled
        if (settings.sortWithinGroups !== false && groupableIds.length > 1) {
          await reorderGroupTabs(windowId, groupId, groupableIds);
        }

        const hasActiveTab = groupableTabs.some(t => t.active);
        const updateProps = {
          title: grp.title,
          color: grp.color
        };

        // Respect autoCollapseInactive when ON, and preserve manually collapsed groups when OFF
        if (settings.autoCollapseInactive === true) {
          updateProps.collapsed = !hasActiveTab;
        } else if (existing && existing.collapsed && !hasActiveTab) {
          updateProps.collapsed = true;
        } else if (hasActiveTab) {
          updateProps.collapsed = false;
        }

        await chrome.tabGroups.update(groupId, updateProps);
        groupsCreatedOrUpdated++;
      } catch (err) {
        console.warn('TabPulse: Error applying group', grp.title, err);
      }
    }

    // Ungroup singletons that don't belong to any planned group (if enabled)
    if (settings.ungroupSingletons !== false && plan.ungroupedTabs.length > 0) {
      const groupedSingletonIds = plan.ungroupedTabs
        .filter(t => !t.pinned && t.groupId && t.groupId !== -1 && !focusGroupIds.has(t.groupId))
        .map(t => t.id);

      if (groupedSingletonIds.length > 0) {
        try {
          await chrome.tabs.ungroup(groupedSingletonIds);
        } catch (_) {}
      }
    }

    return {
      windowId,
      groupsCount: groupsCreatedOrUpdated,
      groupedTabCount: plan.groupedTabCount,
      totalTabs: allTabs.length
    };
  }

  /**
   * Groups a specific set of tabs safely within their own respective Chrome windows
   * (never yanking tabs across windows!).
   */
  async function organizeSingleGroup(tabIds, title, color, settings = {}) {
    if (!Array.isArray(tabIds) || tabIds.length === 0) return { groupedCount: 0 };

    const allTabs = await chrome.tabs.query({});
    const tabById = new Map(allTabs.map(t => [t.id, t]));
    const byWindow = new Map();

    for (const id of tabIds) {
      const t = tabById.get(id);
      if (!t || t.pinned) continue;
      if (!byWindow.has(t.windowId)) byWindow.set(t.windowId, []);
      byWindow.get(t.windowId).push(t);
    }

    if (byWindow.size === 0) return { groupedCount: 0 };

    await saveUndoSnapshot(byWindow.size === 1 ? Array.from(byWindow.keys())[0] : null);

    let groupedCount = 0;
    for (const [winId, winTabs] of byWindow.entries()) {
      const ordered = settings.sortWithinGroups !== false
        ? [...winTabs].sort((a, b) => (a.url || '').localeCompare(b.url || ''))
        : winTabs;
      const ids = ordered.map(t => t.id);

      try {
        const existing = await findLiveGroupByTitle(winId, title);
        let groupId;
        if (existing) {
          try {
            groupId = await chrome.tabs.group({ groupId: existing.id, tabIds: ids });
          } catch (_) {
            groupId = await chrome.tabs.group({ createProperties: { windowId: winId }, tabIds: ids });
          }
        } else {
          groupId = await chrome.tabs.group({ createProperties: { windowId: winId }, tabIds: ids });
        }

        if (settings.sortWithinGroups !== false && ids.length > 1) {
          await reorderGroupTabs(winId, groupId, ids);
        }

        const hasActiveTab = ordered.some(t => t.active);
        const updateProps = {
          title: title || 'Group',
          color: color || 'blue'
        };
        if (settings.autoCollapseInactive === true) {
          updateProps.collapsed = !hasActiveTab;
        } else if (existing && existing.collapsed && !hasActiveTab) {
          updateProps.collapsed = true;
        }

        await chrome.tabGroups.update(groupId, updateProps);
        groupedCount += ids.length;
      } catch (err) {
        console.warn('TabPulse: Error organizing single group', title, err);
      }
    }

    return { groupedCount };
  }

  /**
   * Organizes either the current window or all normal browser windows.
   */
  async function organizeTabs(options = {}) {
    const scope = options.scope || 'current'; // 'current' | 'all'
    const strategy = options.strategy || 'topic';
    const settings = options.settings || {};

    if (scope === 'all') {
      await saveUndoSnapshot(null);
      const windows = await chrome.windows.getAll({ windowTypes: ['normal'] });
      let totalGroups = 0;
      let totalGroupedTabs = 0;
      for (const win of windows) {
        const res = await applyGroupingPlanToWindow(win.id, strategy, settings, false);
        totalGroups += res.groupsCount;
        totalGroupedTabs += res.groupedTabCount;
      }
      return { groupsCount: totalGroups, groupedTabCount: totalGroupedTabs };
    } else {
      const currentWin = options.windowId
        ? { id: options.windowId }
        : await chrome.windows.getLastFocused({ windowTypes: ['normal'] });
      return await applyGroupingPlanToWindow(currentWin.id, strategy, settings, true);
    }
  }

  /**
   * Collapses or expands all tab groups in the target scope.
   */
  async function setAllGroupsCollapsed(collapsed, windowId = null) {
    const query = windowId ? { windowId } : {};
    const groups = await chrome.tabGroups.query(query);
    const activeTabs = await chrome.tabs.query(windowId ? { windowId, active: true } : { active: true });
    const activeGroupIds = new Set(activeTabs.map(t => t.groupId));

    let updated = 0;
    for (const g of groups) {
      // Chrome doesn't allow collapsing a group that contains the active tab unless we keep it open
      if (collapsed && activeGroupIds.has(g.id)) continue;
      try {
        await chrome.tabGroups.update(g.id, { collapsed });
        updated++;
      } catch (_) {}
    }
    return { updated, total: groups.length };
  }

  /**
   * Ungroups all tabs in the target window or all windows.
   */
  async function ungroupAllTabs(windowId = null) {
    await saveUndoSnapshot(windowId);
    const tabs = await chrome.tabs.query(windowId ? { windowId } : {});
    const groupedTabIds = tabs
      .filter(t => t.groupId && t.groupId !== -1 && !t.pinned)
      .map(t => t.id);

    if (groupedTabIds.length > 0) {
      await chrome.tabs.ungroup(groupedTabIds);
    }
    return { ungroupedCount: groupedTabIds.length };
  }

  const api = {
    UNDO_STORAGE_KEY,
    saveUndoSnapshot,
    restoreUndoSnapshot,
    applyGroupingPlanToWindow,
    organizeSingleGroup,
    organizeTabs,
    setAllGroupsCollapsed,
    ungroupAllTabs
  };

  globalScope.TabPulseOrganizer = api;
})(typeof globalThis !== 'undefined' ? globalThis : (typeof self !== 'undefined' ? self : window));
