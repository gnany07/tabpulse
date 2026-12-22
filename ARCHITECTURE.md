# TabPulse — System Architecture & Technical Specifications

This document details the Manifest V3 architecture, deterministic multi-signal heuristic classification pipeline, RAM-saving tab sleeper, Focus Mode snapshot restore, port-aware duplicate cleaner, and workspace session manager powering **TabPulse v1.1.3**.

> **No ML / No LLM / Zero External Calls:** TabPulse runs **100% locally in pure JavaScript** using a deterministic weighted heuristic scorer + lightweight keyword clustering — delivering `<1 ms` classification with zero network requests, zero API keys, and zero model memory overhead.

---

## 🏗️ 1. High-Level System Architecture

```mermaid
flowchart TD
    subgraph ChromeRuntime ["🌐 Google Chrome Runtime (Manifest V3)"]
        TabsAPI["chrome.tabs API (query, group, move, remove, discard)"]
        GroupsAPI["chrome.tabGroups API (update, collapse, color)"]
        WindowsAPI["chrome.windows API"]
        SidePanelAPI["chrome.sidePanel API"]
        AlarmsAPI["chrome.alarms API (Non-Resetting Idle Timer)"]
        StorageAPI["chrome.storage.local (Settings, Undo, Focus Snapshot, Sessions)"]
    end

    subgraph PresentationLayer ["🖥️ Dual UI Shell (Popup 420x600 + Side Panel / Full View)"]
        TopPinned["Pinned Top: Header + Cross-Window Search Bar"]
        ScrollBody["Unified .dashboard-scroll: Dup Radar, RAM Saver, Strategy, Options, Live Preview"]
        FooterPinned["Pinned Bottom: Organize, Collapse, Expand, Ungroup, Undo"]
        SyncController["dashboard.js (150ms Debounced Refresh + Seq Guard + Side Panel Detection)"]
    end

    subgraph ServiceWorker ["⚙️ Background Service Worker (background.js)"]
        ColdStart["MV3 Cold-Start Hydrator: ensureSettingsLoaded()"]
        EventRouter["Tab Lifecycle Listeners (onUpdated + SPA title, onActivated, onCreated, onRemoved)"]
        PerWinTimers["Per-Window autoOrganizeTimers + Workspace Restore Suppression"]
        AlarmHandler["Scope-Aware Periodic Auto-Sleep Alarm Runner"]
        BadgeSync["Toolbar Icon & Badge Sync (FOC / Dup Count / ON)"]
    end

    subgraph CoreEngines ["🧠 Pure Local-First Engines (engine/)"]
        Classifier["classifiers.js (5 Strategies + Weighted Heuristic Scorer + Keyword Clustering)"]
        Dedup["dedup.js (Port-Aware URL Normalizer + Union-Find URL & Title Clusters)"]
        Organizer["organizer.js (Live Group Reuse, tabs.move Sort, Focus Protection & 1-Click Undo)"]
        Sleeper["sleeper.js (chrome.tabs.discard RAM Saver + Focus Mode Snapshot/Restore)"]
        Sessions["sessions.js (Workspace Snapshot Save & Collapsed-Aware Restore)"]
    end

    PresentationLayer <-->|"chrome.runtime.sendMessage (try/catch)"| ServiceWorker
    ServiceWorker --> ColdStart
    ColdStart --> EventRouter
    EventRouter --> PerWinTimers
    EventRouter --> Dedup
    PerWinTimers --> Organizer
    AlarmHandler --> Sleeper
    ServiceWorker --> CoreEngines
    CoreEngines --> TabsAPI
    CoreEngines --> GroupsAPI
    CoreEngines --> WindowsAPI
    CoreEngines <--> StorageAPI
    AlarmsAPI --> AlarmHandler
    SidePanelAPI --> PresentationLayer
```

---

## 🧠 2. Deterministic Multi-Signal Topic Classifier Pipeline (`engine/classifiers.js`)

TabPulse does **not** run an LLM or neural network. Instead, it combines **5 deterministic grouping strategies** (`Topic / Area`, `By Domain`, `Custom Rules`, `Opener Tree`, `By Activity`) with a fast, transparent multi-signal scoring pipeline:

```mermaid
flowchart TD
    Tab["Open Tab (URL + Title + OpenerTabId + LastAccessed)"] --> Filter{"isOrganizableUrl() & Not Pinned?"}
    Filter -- No --> Skip["Skip (chrome://, about:, devtools://, pinned)"]
    Filter -- Yes --> CustomCheck{"Matches Custom Rule? (URL-only for host/path patterns)"}
    CustomCheck -- Yes --> CustomGroup["⚡ Custom User Group"]
    CustomCheck -- No --> ModeCheck{"Active Strategy?"}

    ModeCheck -- "custom" --> LeaveUngrouped["Leave Ungrouped (Custom-Only Mode)"]
    ModeCheck -- "domain" --> DomainGrp["🌐 Brand / Domain / IPv4 Group"]
    ModeCheck -- "tree" --> TreeGrp["🌿 Opener Lineage (Survives Closed & Pinned Parents)"]
    ModeCheck -- "recency" --> RecencyGrp["⏱️ Active (<15m) / Warm (15m-2h) / Stale (>2h)"]
    ModeCheck -- "topic" --> Scorer

    subgraph Scorer ["Weighted Multi-Signal Heuristic Scoring"]
        PureDom["Pure-Play Domain (+12)"]
        SoftDom["Multi-Topic Soft Platform (+3: YouTube, GitHub, Reddit, Wikipedia, arXiv)"]
        TldHeur["Subdomain / TLD Heuristics (+6 .ai / +4 docs. / +10 localhost)"]
        RegexHits["Word-Boundary Title & URL Slug Regex (+7/+5 Strong, +4/+2.5 Support)"]
    end

    Scorer --> ScoreCheck{"Best Score >= 3?"}
    ScoreCheck -- Yes --> BuiltIn["Built-in Semantic Group (🤖 AI & LLM, 💻 Dev & Cloud, 📚 Docs, etc.)"]
    ScoreCheck -- No --> Unmatched["Unmatched Pool"]

    subgraph DynamicCluster ["Unsupervised Heuristic Clustering for Unmatched Tabs"]
        SameDom["Pass 1: Same-Domain Grouping (>= minTabs)"]
        SharedKw["Pass 2: Shared Title/Slug Keyword Frequency Clustering (🏷️ Topic)"]
        Articles["Pass 3: Merge Blog/Article Tabs into 📰 News & Reading"]
    end

    Unmatched --> SameDom --> SharedKw --> Articles
```

---

## 💤 3. Auto-Clean, RAM Saver, Focus Mode & MV3 Lifecycle

```mermaid
sequenceDiagram
    participant User
    participant Chrome as Chrome Runtime
    participant SW as background.js
    participant Dedup as engine/dedup.js
    participant Sleeper as engine/sleeper.js

    Note over User,Sleeper: Flow 1: MV3 Cold-Start Safe Auto-Clean Duplicates
    User->>Chrome: Opens URL already open in another tab
    Chrome->>SW: tabs.onUpdated (wakes idle SW if needed)
    SW->>SW: await ensureSettingsLoaded()
    SW->>Dedup: normalizeUrl(url) [keeps :port, strips UTM/www/#hash]
    Dedup-->>SW: Duplicate match (respecting ignorePinned & Title Match)
    SW->>Chrome: Focus existing tab & safeRemoveTabs(duplicate)

    Note over User,Sleeper: Flow 2: Smart RAM Saver (Tab Sleeper)
    SW->>Sleeper: chrome.alarms fires (scope-aware) OR User clicks "💤 Sleep Idle"
    Sleeper->>Chrome: Query tabs -> skip active, pinned, audible, loading, autoDiscardable=false
    Sleeper->>Chrome: chrome.tabs.discard(idleTabIds)
    Note right of Chrome: Tab stays in its Tab Group; frees ~95 MB RAM each
    User->>Chrome: Clicks sleeping tab later
    Chrome-->>User: Tab wakes & reloads natively

    Note over User,Sleeper: Flow 3: Focus Mode Activate & Snapshot Restore
    User->>SW: Clicks "🎯 Focus" (ON)
    SW->>Sleeper: Save pre-Focus groups -> tabpulse_focus_snapshot
    Sleeper->>Chrome: Group & sleep Media/Social/Shopping/News (protects playing Spotify/music)
    SW->>Chrome: Set purple Focus icon + "FOC" badge (protected from Auto Mode)
    User->>SW: Clicks "🎯 Focus: ON" (OFF)
    SW->>Sleeper: Restore tabs to original pre-Focus groups & remove Paused group
```

---

## 🧪 4. Automated Verification & Chrome Web Store Compliance Audit

Run the full automated regression suite locally (zero external dependencies, built on `node:test` + a Chrome MV3 runtime & DOM simulator):

```bash
npm test
```

| Checklist Item | Status | Evidence |
| :--- | :---: | :--- |
| **External Network Requests** | 🟢 **PASS (0 Calls)** | Zero `fetch`, `XHR`, `WebSocket`, or analytics beacons anywhere in codebase. |
| **Dynamic Code Execution** | 🟢 **PASS (0 Found)** | Zero `eval()`, `new Function()`, or inline script tags. Strict MV3 CSP compliant. |
| **Data Privacy** | 🟢 **PASS** | 100% local-first (`chrome.storage.local` only). No remote servers or LLMs. |
| **RAM Safety** | 🟢 **PASS** | Tab Sleeper strictly protects active, pinned, `audible`, `loading`, and `autoDiscardable: false` tabs. |
| **Automated Test Coverage** | 🟢 **64 / 64 PASS** | 10 test suites in `tests/tabpulse.test.js` covering all engines, MV3 cold starts, Focus Mode, Workspaces & UI. |
