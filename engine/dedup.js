// TabPulse - URL Normalizer & Duplicate Tab Cluster Engine
// Works in both Service Worker (importScripts) and UI (window.TabPulseDedup)

(function (globalScope) {
  const TRACKING_PARAMS = new Set([
    'utm_source', 'utm_medium', 'utm_campaign', 'utm_term', 'utm_content', 'utm_id',
    'fbclid', 'gclid', 'dclid', 'msclkid', 'twclid', 'igshid', 'mc_cid', 'mc_eid',
    'ref', 'ref_src', 'ref_url', '_hsenc', '_hsmi', 'mkt_tok', 'spm'
  ]);

  function isOrganizableUrl(url) {
    if (!url || typeof url !== 'string') return false;
    if (
      url.startsWith('chrome://') ||
      url.startsWith('edge://') ||
      url.startsWith('brave://') ||
      url.startsWith('devtools://') ||
      url.startsWith('view-source:') ||
      url.startsWith('about:') ||
      url.startsWith('chrome-extension://') ||
      url.startsWith('moz-extension://')
    ) {
      return false;
    }
    return url.startsWith('http://') || url.startsWith('https://') || url.startsWith('file://');
  }

  /**
   * Normalizes a URL for duplicate comparison based on user options:
   * - smartNormalize (default true): strips utm_*, fbclid, gclid, www., trailing slash
   * - ignoreHash (default true): strips #anchor fragments
   * - ignoreQuery (default false): strips entire query string
   * Preserves non-default port numbers (e.g., localhost:3000 != localhost:8080).
   */
  function normalizeUrl(rawUrl, options = {}) {
    if (!rawUrl) return '';
    const smartNormalize = options.smartNormalize !== false;
    const ignoreHash = options.ignoreHash !== false;
    const ignoreQuery = options.ignoreQuery === true;

    try {
      const parsed = new URL(rawUrl);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        return rawUrl.trim();
      }

      let hostname = parsed.hostname.toLowerCase();
      if (smartNormalize && hostname.startsWith('www.')) {
        hostname = hostname.slice(4);
      }
      const hostWithPort = parsed.port ? `${hostname}:${parsed.port}` : hostname;

      let pathname = parsed.pathname || '/';
      if (smartNormalize && pathname.length > 1 && pathname.endsWith('/')) {
        pathname = pathname.replace(/\/+$/, '');
      }

      let search = '';
      if (!ignoreQuery) {
        if (smartNormalize) {
          const cleanParams = new URLSearchParams();
          const uniqueSortedKeys = Array.from(new Set(parsed.searchParams.keys())).sort();
          for (const key of uniqueSortedKeys) {
            const lowerKey = key.toLowerCase();
            if (!TRACKING_PARAMS.has(lowerKey) && !lowerKey.startsWith('utm_')) {
              const values = parsed.searchParams.getAll(key).slice().sort();
              for (const val of values) {
                cleanParams.append(key, val);
              }
            }
          }
          const qs = cleanParams.toString();
          if (qs) search = '?' + qs;
        } else {
          search = parsed.search;
        }
      }

      const hash = ignoreHash ? '' : parsed.hash;
      return `${hostWithPort}${pathname}${search}${hash}`;
    } catch (e) {
      return rawUrl.trim();
    }
  }

  /**
   * Finds all duplicate tab clusters across a list of Chrome tabs.
   * When includeTitleMatch is enabled, tabs matching EITHER normalized URL OR same host:port + title
   * are merged into clusters via Union-Find so URL duplicates are never lost.
   */
  function findDuplicateClusters(tabs, options = {}) {
    const keepPolicy = options.keepPolicy || 'newest'; // 'newest' | 'oldest'
    const includeTitleMatch = options.includeTitleMatch === true;
    const eligible = [];

    for (const tab of tabs) {
      if (!tab || !tab.url) continue;
      // Skip empty new tabs & blank pages
      if (
        tab.url.startsWith('chrome://newtab') ||
        tab.url.startsWith('chrome://new-tab-page') ||
        tab.url.startsWith('edge://newtab') ||
        tab.url === 'about:blank'
      ) {
        continue;
      }
      if (options.ignorePinned && tab.pinned) continue;

      const normUrl = normalizeUrl(tab.url, options);
      if (!normUrl) continue;

      let titleKey = null;
      if (includeTitleMatch && tab.title && tab.title.trim()) {
        try {
          const parsed = new URL(tab.url);
          const hostname = parsed.hostname.replace(/^www\./, '').toLowerCase();
          const hostWithPort = parsed.port ? `${hostname}:${parsed.port}` : hostname;
          titleKey = `title:${hostWithPort}::${tab.title.trim().toLowerCase()}`;
        } catch (_) {}
      }

      eligible.push({ tab, urlKey: `url:${normUrl}`, titleKey });
    }

    // Union-Find to cluster by normalized URL (and additionally by host:port + title when enabled)
    const parent = eligible.map((_, idx) => idx);
    function find(i) {
      while (parent[i] !== i) {
        parent[i] = parent[parent[i]];
        i = parent[i];
      }
      return i;
    }
    function union(a, b) {
      const ra = find(a);
      const rb = find(b);
      if (ra !== rb) parent[rb] = ra;
    }

    const firstByKey = new Map();
    for (let i = 0; i < eligible.length; i++) {
      const { urlKey, titleKey } = eligible[i];
      if (firstByKey.has(urlKey)) {
        union(firstByKey.get(urlKey), i);
      } else {
        firstByKey.set(urlKey, i);
      }
      if (titleKey) {
        if (firstByKey.has(titleKey)) {
          union(firstByKey.get(titleKey), i);
        } else {
          firstByKey.set(titleKey, i);
        }
      }
    }

    const grouped = new Map();
    for (let i = 0; i < eligible.length; i++) {
      const root = find(i);
      if (!grouped.has(root)) {
        grouped.set(root, { key: eligible[root].urlKey, tabs: [] });
      }
      grouped.get(root).tabs.push(eligible[i].tab);
    }

    const clusters = [];
    const allCloseTabIds = [];

    for (const { key, tabs: groupTabs } of grouped.values()) {
      if (groupTabs.length < 2) continue;

      // Sort tabs to determine which tab to keep
      const sorted = [...groupTabs].sort((a, b) => {
        // Always prioritize the currently active tab first
        if (a.active && !b.active) return -1;
        if (!a.active && b.active) return 1;
        // Never close pinned tab if unpinned duplicate exists
        if (a.pinned && !b.pinned) return -1;
        if (!a.pinned && b.pinned) return 1;

        if (keepPolicy === 'oldest') {
          return (a.id || 0) - (b.id || 0);
        }

        // Default: keep newest. Only compare lastAccessed when BOTH tabs have it;
        // never compare a tab ID against an epoch millisecond timestamp.
        const hasTimeA = typeof a.lastAccessed === 'number' && a.lastAccessed > 0;
        const hasTimeB = typeof b.lastAccessed === 'number' && b.lastAccessed > 0;
        if (hasTimeA && hasTimeB && a.lastAccessed !== b.lastAccessed) {
          return b.lastAccessed - a.lastAccessed;
        }
        return (b.id || 0) - (a.id || 0);
      });

      const keepTab = sorted[0];
      const closeTabs = sorted.slice(1);
      const closeTabIds = closeTabs.map(t => t.id).filter(Boolean);

      allCloseTabIds.push(...closeTabIds);

      let displayUrl = keepTab.url;
      try {
        const u = new URL(keepTab.url);
        const hostWithPort = u.host.replace(/^www\./, '');
        displayUrl = hostWithPort + (u.pathname === '/' ? '' : u.pathname) + u.search;
      } catch (_) {}

      clusters.push({
        key,
        displayUrl,
        title: keepTab.title || displayUrl,
        favIconUrl: keepTab.favIconUrl || '',
        tabs: sorted,
        keepTabId: keepTab.id,
        closeTabIds
      });
    }

    // Sort clusters by most duplicates first
    clusters.sort((a, b) => b.tabs.length - a.tabs.length);

    return {
      clusters,
      totalDuplicateTabsToClose: allCloseTabIds.length,
      allCloseTabIds
    };
  }

  const api = {
    isOrganizableUrl,
    normalizeUrl,
    findDuplicateClusters
  };

  globalScope.TabPulseDedup = api;
})(typeof globalThis !== 'undefined' ? globalThis : (typeof self !== 'undefined' ? self : window));
