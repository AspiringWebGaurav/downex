import { create } from 'zustand';
import { DownloadItem, DownloadProgressEvent } from '../types/download';
import { 
  addDownload, 
  cancelDownload, 
  changeDownloadDestination, 
  getDownloads, 
  onDownloadProgress, 
  pauseDownload, 
  resumeDownload,
  startQueue,
  pauseQueue,
  isQueueRunning,
  queueDownload,
  unqueueDownload,
  SEQUENTIAL_QUEUE_ID,
  isQueueItem,
  onRefreshDownloads,
  DownloadInfoModalPayload,
  DownloadCompletePayload,
  getLifetimeDownloadedBytes,
  setLifetimeDownloadedBytes,
  notifyDownloadsCompletedNative,
  setDownloadSpeedLimit,
  getRuntimeSessionState,
  setRuntimeSessionTab,
  getSavedCustomSpeedLimit,
  saveCustomSpeedLimit,
  SystemProfileSnapshot,
  DEFAULT_SYSTEM_PROFILE,
  getSystemProfile,
  onSystemProfileChanged,
} from '../services/tauriService';

export const SESSION_VIEW_STORAGE_KEY = 'downex_session_selected_view';
export const SESSION_BOOT_STORAGE_KEY = 'downex_session_boot_id';
export const LEGACY_DEV_VIEW_STORAGE_KEY = 'downex_dev_selected_view';

export const VALID_VIEWS = new Set([
  'all',
  'queues',
  'telemetry',
  'settings',
  'speedtest',
  'trash',
  'active',
  'completed',
]);

// Track explicit tab switches in the current mount so async runtime boot check never overrides user clicks.
let hasExplicitTabChangeInMount = false;
const taskDownloadedCache = new Map<string, number>();
const pendingOptimisticMutatedIds = new Set<string>();
let isLoadItemsInFlight = false;
let loadItemsPromise: Promise<void> | null = null;
let dirtyReloadRequested = false;
let lastPersistedTab: string | null = null;
let savedCustomLimitLoaded = false;
let savedCustomLimitInFlight: Promise<number | null> | null = null;

export function purgeLegacyHardTabPersistence(): void {
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      window.localStorage.removeItem(LEGACY_DEV_VIEW_STORAGE_KEY);
      window.localStorage.removeItem('downex_selected_view');
    }
  } catch {}
}

export function getInitialSelectedView(): string {
  purgeLegacyHardTabPersistence();
  try {
    if (typeof window !== 'undefined' && window.sessionStorage) {
      const saved = window.sessionStorage.getItem(SESSION_VIEW_STORAGE_KEY);
      if (saved && VALID_VIEWS.has(saved)) {
        return saved;
      }
    }
  } catch (err) {
    console.warn('Failed to read session tab view:', err);
  }
  return 'all';
}

export function persistSessionSelectedView(view: string): void {
  if (!VALID_VIEWS.has(view)) return;
  if (lastPersistedTab === view) return;
  lastPersistedTab = view;
  try {
    if (typeof window !== 'undefined' && window.sessionStorage) {
      window.sessionStorage.setItem(SESSION_VIEW_STORAGE_KEY, view);
    }
  } catch (err) {
    console.warn('Failed to persist session tab view:', err);
  }
  setRuntimeSessionTab(view).catch(() => {});
}

interface DownloadStore {
  items: DownloadItem[];
  selectedView: string;
  searchQuery: string;
  isNewModalOpen: boolean;
  isStandaloneModal: boolean;
  setIsStandaloneModal: (val: boolean) => void;
  initialModalData?: DownloadInfoModalPayload;
  openNewModalWithData: (data: DownloadInfoModalPayload) => void;
  totalSpeed: number;
  speedHistory: number[];
  peakSpeed: number;
  lifetimeDownloadedBytes: number;
  sessionDownloadedBytes: number;
  telemetryEpoch: number;
  triggerTelemetryRefresh: () => void;
  showTelemetryOnHome: boolean;
  setShowTelemetryOnHome: (val: boolean) => void;

  isQueueRunning: boolean;
  activeQueueTaskId: string | null;
  setActiveQueueTaskId: (id: string | null) => void;
  startQueue: () => Promise<void>;
  pauseQueue: () => Promise<void>;
  queueDownload: (id: string) => Promise<void>;
  unqueueDownload: (id: string) => Promise<void>;
  loadItems: () => Promise<void>;
  initLifetimeStats: () => Promise<void>;
  syncLifetimeStatsToDb: () => Promise<void>;
  addNewDownload: (url: string, folder?: string, queue?: string, headers?: Record<string, string>, startImmediately?: boolean, customFilename?: string) => Promise<void>;
  changeFolderAndRetry: (id: string, newFolder: string) => Promise<void>;
  togglePause: (id: string) => Promise<void>;
  resumeWithLifecycle: (id: string) => Promise<void>;
  restartFromBeginning: (id: string) => Promise<void>;
  setSpeedLimit: (id: string, limitMbps: number | null) => Promise<void>;
  removeDownload: (id: string, deleteFile?: boolean) => Promise<void>;
  removeAllDownloads: (ids: string[], deleteFile?: boolean) => Promise<void>;
  pauseAllDownloads: (targetIds?: string[]) => Promise<void>;
  resumeAllDownloads: (targetIds?: string[]) => Promise<void>;
  queueAllDownloads: (targetIds?: string[]) => Promise<void>;
  unqueueAllDownloads: () => Promise<void>;
  savedCustomSpeedLimit: number | null;
  loadSavedCustomSpeedLimit: () => Promise<number | null>;
  commitSavedCustomSpeedLimit: (limitMbps: number | null) => Promise<void>;
  setSelectedView: (view: string) => void;
  reconcileRuntimeSessionView: () => Promise<void>;
  settingsSubView: 'settings';
  openSettingsSubView: (subView?: 'settings') => void;
  setSearchQuery: (query: string) => void;
  setNewModalOpen: (open: boolean) => void;
  completeModalPayload: DownloadCompletePayload | null;
  openCompleteModal: (payload: DownloadCompletePayload) => void;
  closeCompleteModal: () => void;
  isQueueGuideOpen: boolean;
  setQueueGuideOpen: (open: boolean) => void;
  systemProfile: SystemProfileSnapshot;
  setSystemProfile: (profile: SystemProfileSnapshot) => void;
  initListener: () => () => void;
}

export const useDownloadStore = create<DownloadStore>((set, get) => ({
  items: [],
  selectedView: getInitialSelectedView(),
  searchQuery: '',
  isNewModalOpen: false,
  completeModalPayload: null,
  isQueueGuideOpen: false,
  setQueueGuideOpen: (open: boolean) => set({ isQueueGuideOpen: open }),
  isStandaloneModal: false,
  setIsStandaloneModal: (val: boolean) => set({ isStandaloneModal: val }),
  totalSpeed: 0,
  speedHistory: Array(20).fill(0),
  peakSpeed: (() => {
    try {
      const v = localStorage.getItem('downex_peak_speed');
      const parsed = v ? Number(v) : 0;
      return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
    } catch {
      return 0;
    }
  })(),
  lifetimeDownloadedBytes: 0,
  sessionDownloadedBytes: 0,
  telemetryEpoch: 0,
  triggerTelemetryRefresh: () => set((state) => ({ telemetryEpoch: state.telemetryEpoch + 1 })),
  systemProfile: DEFAULT_SYSTEM_PROFILE,
  setSystemProfile: (profile: SystemProfileSnapshot) => set({ systemProfile: profile }),
  isQueueRunning: false,
  activeQueueTaskId: null,
  setActiveQueueTaskId: (id: string | null) => set({ activeQueueTaskId: id }),
  savedCustomSpeedLimit: null,
  loadSavedCustomSpeedLimit: async () => {
    if (savedCustomLimitLoaded) return get().savedCustomSpeedLimit;
    if (savedCustomLimitInFlight) return savedCustomLimitInFlight;
    savedCustomLimitInFlight = getSavedCustomSpeedLimit()
      .then((val) => {
        const normalized = val && val > 0 ? val : null;
        savedCustomLimitLoaded = true;
        set({ savedCustomSpeedLimit: normalized });
        return normalized;
      })
      .catch(() => null)
      .finally(() => {
        savedCustomLimitInFlight = null;
      });
    return savedCustomLimitInFlight;
  },
  commitSavedCustomSpeedLimit: async (limitMbps: number | null) => {
    const normalized = limitMbps && limitMbps > 0 ? limitMbps : null;
    await saveCustomSpeedLimit(normalized);
    savedCustomLimitLoaded = true;
    set({ savedCustomSpeedLimit: normalized });
  },
  showTelemetryOnHome: (() => {
    try {
      return localStorage.getItem('downex_show_telemetry_on_home') === 'true';
    } catch {
      return false;
    }
  })(),
  setShowTelemetryOnHome: (val: boolean) => {
    try {
      localStorage.setItem('downex_show_telemetry_on_home', String(val));
    } catch (e) {
      console.warn('Failed to save telemetry setting to localStorage:', e);
    }
    set({ showTelemetryOnHome: val });
  },

  loadItems: async () => {
    if (isLoadItemsInFlight && loadItemsPromise) {
      dirtyReloadRequested = true;
      return loadItemsPromise;
    }
    isLoadItemsInFlight = true;
    loadItemsPromise = (async () => {
      try {
        do {
          dirtyReloadRequested = false;
          const [dbItems, queueRunning] = await Promise.all([
            getDownloads(),
            isQueueRunning(),
          ]);
          for (const dbItem of dbItems) {
            // Seed baseline downloaded bytes for resumed/existing items so live progress doesn't double-count
            if (
              (dbItem.status === 'downloading' ||
                dbItem.status === 'probing' ||
                dbItem.status === 'paused' ||
                dbItem.status === 'queued') &&
              !taskDownloadedCache.has(dbItem.id)
            ) {
              taskDownloadedCache.set(dbItem.id, dbItem.downloaded_bytes || 0);
            }
          }
          set((state) => {
            const merged = dbItems.map((dbItem) => {
              const existing = state.items.find((i) => i.id === dbItem.id);
              // Preserve in-flight optimistic UI mutations briefly until backend command settles
              const isOptimisticPending = pendingOptimisticMutatedIds.has(dbItem.id);
              const effectiveStatus = isOptimisticPending && existing ? existing.status : dbItem.status;
              const isTerminalState =
                effectiveStatus === 'completed' ||
                effectiveStatus === 'paused' ||
                effectiveStatus === 'failed' ||
                effectiveStatus === 'error' ||
                effectiveStatus === 'cancelled';
              const isDownloading =
                !isTerminalState &&
                (effectiveStatus === 'downloading' ||
                  effectiveStatus === 'probing' ||
                  (!isOptimisticPending && dbItem.status === 'downloading'));
              const speed = isDownloading
                ? Math.max(existing?.speed_bytes_sec || 0, dbItem.speed_bytes_sec || 0)
                : 0;
              const liveDownloaded = isDownloading
                ? Math.max(existing?.downloaded_bytes || 0, dbItem.downloaded_bytes || 0)
                : dbItem.downloaded_bytes;

              let eta = isDownloading ? existing?.eta_seconds : null;
              if (!eta && isDownloading && speed > 0 && dbItem.total_bytes && dbItem.total_bytes > liveDownloaded) {
                eta = Math.max(1, Math.round((dbItem.total_bytes - liveDownloaded) / speed));
              }

              return {
                ...dbItem,
                status: effectiveStatus,
                downloaded_bytes: liveDownloaded,
                // Preserve live in-memory segments and active download metrics only while downloading
                segments: isDownloading && existing?.segments && existing.segments.length > 0 ? existing.segments : dbItem.segments,
                speed_bytes_sec: speed,
                eta_seconds: eta,
              };
            });
            let currentActiveQueueId = get().activeQueueTaskId;
            if (queueRunning) {
              const dlItem = merged
                .filter((i) => isQueueItem(i) && (i.status === 'downloading' || i.status === 'probing'))
                .sort((a, b) => a.created_at - b.created_at)[0];
              currentActiveQueueId = dlItem ? dlItem.id : null;
            } else {
              currentActiveQueueId = null;
            }
            return { items: merged, isQueueRunning: queueRunning, activeQueueTaskId: currentActiveQueueId };
          });
          // Ensure lifetime stats baseline is synchronized with loaded items
          const itemsSum = get().items.reduce((acc, i) => acc + (i.downloaded_bytes || 0), 0);
          if (itemsSum > get().lifetimeDownloadedBytes) {
            set({ lifetimeDownloadedBytes: itemsSum });
          }
        } while (dirtyReloadRequested);
      } catch (e) {
        console.warn('Failed to load downloads:', e);
      } finally {
        dirtyReloadRequested = false;
        isLoadItemsInFlight = false;
        loadItemsPromise = null;
      }
    })();
    return loadItemsPromise;
  },

  initLifetimeStats: async () => {
    try {
      const dbBytes = await getLifetimeDownloadedBytes();
      const itemsSum = get().items.reduce((acc, i) => acc + (i.downloaded_bytes || 0), 0);
      const initial = Math.max(dbBytes, itemsSum);
      set({ lifetimeDownloadedBytes: initial });
    } catch (e) {
      console.warn('Failed to initialize lifetime downloaded bytes:', e);
    }
  },

  syncLifetimeStatsToDb: async () => {
    try {
      const current = get().lifetimeDownloadedBytes;
      if (current > 0) {
        await setLifetimeDownloadedBytes(current);
      }
    } catch (e) {
      console.warn('Failed to sync lifetime stats to db:', e);
    }
  },

  startQueue: async () => {
    try {
      const queued = get()
        .items.filter((i) => i.status === 'queued')
        .sort((a, b) => a.created_at - b.created_at);
      const firstQueuedId = queued.length > 0 ? queued[0].id : null;
      await startQueue();
      set((state) => ({
        isQueueRunning: queued.length > 0,
        activeQueueTaskId: firstQueuedId,
        items: state.items.map((i) =>
          i.id === firstQueuedId
            ? { ...i, status: 'downloading', queue_id: SEQUENTIAL_QUEUE_ID }
            : i.status === 'queued'
            ? { ...i, queue_id: SEQUENTIAL_QUEUE_ID }
            : i
        ),
      }));
      await get().loadItems();
    } catch (e) {
      console.warn('Failed to start queue:', e);
    }
  },

  pauseQueue: async () => {
    try {
      await pauseQueue();
      set((state) => ({
        isQueueRunning: false,
        activeQueueTaskId: null,
        items: state.items.map((i) =>
          isQueueItem(i) && (i.status === 'downloading' || i.status === 'probing')
            ? { ...i, status: 'queued', queue_id: SEQUENTIAL_QUEUE_ID, speed_bytes_sec: 0 }
            : i
        ),
      }));
      await get().loadItems();
    } catch (e) {
      console.warn('Failed to pause queue:', e);
    }
  },

  queueDownload: async (id: string) => {
    try {
      set((state) => ({
        items: state.items.map((i) =>
          i.id === id
            ? { ...i, status: 'queued', queue_id: SEQUENTIAL_QUEUE_ID, speed_bytes_sec: 0 }
            : i
        ),
      }));
      await queueDownload(id);
      await get().loadItems();
    } catch (e) {
      console.warn('Failed to queue download:', e);
    }
  },

  unqueueDownload: async (id: string) => {
    try {
      set((state) => ({
        items: state.items.map((i) => {
          if (i.id !== id) return i;
          const nextStatus =
            i.status === 'queued' || i.status === 'downloading' || i.status === 'probing'
              ? 'paused'
              : i.status;
          return { ...i, queue_id: 'default', status: nextStatus, speed_bytes_sec: 0 };
        }),
      }));
      await unqueueDownload(id);
      await get().loadItems();
    } catch (e) {
      console.warn('Failed to unqueue download:', e);
    }
  },

  addNewDownload: async (url: string, folder?: string, queue?: string, headers?: Record<string, string>, startImmediately = true, customFilename?: string) => {
    const item = await addDownload(url, folder, queue, headers, startImmediately, customFilename);
    set((state) => ({ items: [item, ...state.items] }));
  },

  changeFolderAndRetry: async (id: string, newFolder: string) => {
    try {
      await changeDownloadDestination(id, newFolder);
      await get().loadItems();
    } catch (err) {
      console.error('Failed to change download destination:', err);
    }
  },

  togglePause: async (id: string) => {
    const item = get().items.find((i) => i.id === id);
    if (!item) return;

    const prevStatus = item.status;
    pendingOptimisticMutatedIds.add(id);

    if (item.status === 'downloading' || item.status === 'probing') {
      // 0ms instant optimistic UI update so button immediately flips to RESUME and enables DELETE
      set((state) => ({
        items: state.items.map((i) => (i.id === id ? { ...i, status: 'paused', speed_bytes_sec: 0 } : i)),
      }));
      try {
        await pauseDownload(id);
      } catch (e) {
        console.warn('Failed to pause download backend:', e);
        set((state) => ({
          items: state.items.map((i) => (i.id === id ? { ...i, status: prevStatus } : i)),
        }));
      } finally {
        pendingOptimisticMutatedIds.delete(id);
      }
    } else {
      // 0ms instant optimistic UI update for resuming
      set((state) => ({
        items: state.items.map((i) => (i.id === id ? { ...i, status: 'downloading', error_message: null } : i)),
      }));
      try {
        await resumeDownload(id);
      } catch (e) {
        console.warn('Failed to resume download:', e);
        set((state) => ({
          items: state.items.map((i) => (i.id === id ? { ...i, status: prevStatus } : i)),
        }));
      } finally {
        pendingOptimisticMutatedIds.delete(id);
      }
    }
  },

  resumeWithLifecycle: async (id: string) => {
    await get().togglePause(id);
  },

  restartFromBeginning: async (id: string) => {
    const item = get().items.find((i) => i.id === id);
    if (!item) return;

    taskDownloadedCache.delete(id);
    set((state) => ({
      items: state.items.map((i) =>
        i.id === id
          ? {
              ...i,
              status: 'probing',
              downloaded_bytes: 0,
              error_message: null,
              speed_bytes_sec: 0,
            }
          : i
      ),
    }));

    try {
      await resumeDownload(id);
      set((state) => ({
        items: state.items.map((i) =>
          i.id === id
            ? {
                ...i,
                status: 'downloading',
                downloaded_bytes: 0,
                error_message: null,
              }
            : i
        ),
      }));
    } catch (e: any) {
      set((state) => ({
        items: state.items.map((i) =>
          i.id === id
            ? {
                ...i,
                status: 'error',
                error_message: String(e?.message || e || 'Failed to restart download'),
                speed_bytes_sec: 0,
              }
            : i
        ),
      }));
    }
  },

  setSpeedLimit: async (id: string, limitMbps: number | null) => {
    const previousLimit = get().items.find((i) => i.id === id)?.speed_limit_mbps ?? null;
    const previousSpeed = get().items.find((i) => i.id === id)?.speed_bytes_sec ?? 0;

    set((state) => ({
      items: state.items.map((i) => {
        if (i.id === id) {
          const updated = { ...i, speed_limit_mbps: limitMbps };
          if (i.id.startsWith('mock-') && i.status === 'downloading') {
            if (limitMbps && limitMbps > 0) {
              updated.speed_bytes_sec = Math.round((limitMbps * 1_000_000) / 8);
            } else {
              updated.speed_bytes_sec = 12500000;
            }
          }
          return updated;
        }
        return i;
      }),
    }));

    // Layer 2: Native IPC backend limiter & SQLite database persistence
    try {
      await setDownloadSpeedLimit(id, limitMbps);
    } catch (e) {
      console.error('Failed to set speed limit in backend:', e);
      set((state) => ({
        items: state.items.map((i) =>
          i.id === id ? { ...i, speed_limit_mbps: previousLimit, speed_bytes_sec: previousSpeed } : i
        ),
      }));
    }
  },

  removeDownload: async (id: string, deleteFile = false) => {
    // Instant optimistic removal from UI state - 0ms UI lag
    taskDownloadedCache.delete(id);
    pendingOptimisticMutatedIds.add(id);
    set((state) => ({ items: state.items.filter((i) => i.id !== id) }));
    try {
      await cancelDownload(id, deleteFile);
    } catch (e) {
      console.error('Failed to cancel download in backend:', e);
    } finally {
      pendingOptimisticMutatedIds.delete(id);
    }
  },

  removeAllDownloads: async (ids: string[], deleteFile = false) => {
    if (ids.length === 0) return;
    const targetSet = new Set(ids);
    for (const id of ids) {
      taskDownloadedCache.delete(id);
      pendingOptimisticMutatedIds.add(id);
    }
    set((state) => ({ items: state.items.filter((i) => !targetSet.has(i.id)) }));
    try {
      await Promise.allSettled(ids.map((id) => cancelDownload(id, deleteFile)));
    } catch (e) {
      console.error('Failed to cancel downloads in backend:', e);
    } finally {
      for (const id of ids) {
        pendingOptimisticMutatedIds.delete(id);
      }
    }
  },

  pauseAllDownloads: async (targetIds?: string[]) => {
    const idFilter = targetIds ? new Set(targetIds) : null;
    const downloading = get().items.filter(
      (i) =>
        (!idFilter || idFilter.has(i.id)) &&
        (i.status === 'downloading' || i.status === 'probing')
    );
    if (downloading.length === 0) return;
    const targetSet = new Set(downloading.map((i) => i.id));
    set((state) => ({
      items: state.items.map((i) =>
        targetSet.has(i.id)
          ? { ...i, status: 'paused', speed_bytes_sec: 0 }
          : i
      ),
    }));
    await Promise.allSettled(downloading.map((i) => pauseDownload(i.id)));
  },

  resumeAllDownloads: async (targetIds?: string[]) => {
    const idFilter = targetIds ? new Set(targetIds) : null;
    const paused = get().items.filter(
      (i) =>
        (!idFilter || idFilter.has(i.id)) &&
        (i.status === 'paused' || i.status === 'failed' || i.status === 'error')
    );
    if (paused.length === 0) return;
    const targetSet = new Set(paused.map((i) => i.id));
    set((state) => ({
      items: state.items.map((i) =>
        targetSet.has(i.id)
          ? { ...i, status: 'downloading', error_message: null }
          : i
      ),
    }));
    await Promise.allSettled(paused.map((i) => resumeDownload(i.id)));
  },

  queueAllDownloads: async (targetIds?: string[]) => {
    const idFilter = targetIds ? new Set(targetIds) : null;
    const unqueued = get().items.filter(
      (i) =>
        (!idFilter || idFilter.has(i.id)) &&
        !isQueueItem(i) &&
        i.status !== 'completed'
    );
    if (unqueued.length === 0) return;
    const targetSet = new Set(unqueued.map((i) => i.id));
    set((state) => ({
      items: state.items.map((i) =>
        targetSet.has(i.id)
          ? { ...i, status: 'queued', queue_id: SEQUENTIAL_QUEUE_ID, speed_bytes_sec: 0 }
          : i
      ),
    }));
    await Promise.allSettled(unqueued.map((i) => get().queueDownload(i.id)));
  },

  unqueueAllDownloads: async () => {
    const queueTargets = get().items.filter((i) => isQueueItem(i));
    if (queueTargets.length === 0) return;
    set((state) => ({
      isQueueRunning: false,
      activeQueueTaskId: null,
      items: state.items.map((i) => {
        if (!isQueueItem(i)) return i;
        const nextStatus =
          i.status === 'queued' || i.status === 'downloading' || i.status === 'probing'
            ? 'paused'
            : i.status;
        return { ...i, queue_id: 'default', status: nextStatus, speed_bytes_sec: 0 };
      }),
    }));
    await Promise.allSettled(queueTargets.map((i) => get().unqueueDownload(i.id)));
  },

  setSelectedView: (view: string) => {
    hasExplicitTabChangeInMount = true;
    persistSessionSelectedView(view);
    if (view === 'telemetry') {
      set((state) => ({ selectedView: view, telemetryEpoch: state.telemetryEpoch + 1 }));
    } else {
      set({ selectedView: view });
    }
  },
  reconcileRuntimeSessionView: async () => {
    purgeLegacyHardTabPersistence();
    const runtime = await getRuntimeSessionState();
    if (!runtime || !runtime.boot_id) return;

    let savedBootId: string | null = null;
    try {
      savedBootId = typeof window !== 'undefined' && window.sessionStorage
        ? window.sessionStorage.getItem(SESSION_BOOT_STORAGE_KEY)
        : null;
    } catch {}

    const isFreshAppOrSystemBoot = savedBootId !== runtime.boot_id;
    try {
      if (typeof window !== 'undefined' && window.sessionStorage) {
        window.sessionStorage.setItem(SESSION_BOOT_STORAGE_KEY, runtime.boot_id);
      }
    } catch {}

    if (isFreshAppOrSystemBoot) {
      if (!hasExplicitTabChangeInMount) {
        try {
          if (typeof window !== 'undefined' && window.sessionStorage) {
            window.sessionStorage.removeItem(SESSION_VIEW_STORAGE_KEY);
          }
        } catch {}
        set({ selectedView: 'all' });
        setRuntimeSessionTab('all').catch(() => {});
      }
      return;
    }

    // Same running app process: restore active tab if WebView recreated while tray stayed alive
    if (!hasExplicitTabChangeInMount && runtime.active_tab && VALID_VIEWS.has(runtime.active_tab)) {
      try {
        if (typeof window !== 'undefined' && window.sessionStorage) {
          window.sessionStorage.setItem(SESSION_VIEW_STORAGE_KEY, runtime.active_tab);
        }
      } catch {}
      if (get().selectedView !== runtime.active_tab) {
        set({ selectedView: runtime.active_tab });
      }
    }
  },
  settingsSubView: 'settings',
  openSettingsSubView: (_subView?: 'settings') => {
    hasExplicitTabChangeInMount = true;
    persistSessionSelectedView('settings');
    set({ selectedView: 'settings', settingsSubView: 'settings' });
  },
  setSearchQuery: (query: string) => set({ searchQuery: query }),
  setNewModalOpen: (open: boolean) =>
    set({
      isNewModalOpen: open,
      initialModalData: undefined,
      isStandaloneModal: false,
    }),
  openNewModalWithData: (data: DownloadInfoModalPayload) =>
    set({
      isNewModalOpen: true,
      initialModalData: data,
      isStandaloneModal: !!data.standalone_modal,
    }),
  openCompleteModal: (payload: DownloadCompletePayload) =>
    set({ completeModalPayload: payload }),
  closeCompleteModal: () =>
    set({ completeModalPayload: null }),

  initListener: () => {
    // 0. Initialize persistent lifetime counter from SQLite DB
    get().initLifetimeStats().catch(() => {});

    let isLifetimeDirty = false;
    let completionSyncTimer: ReturnType<typeof setTimeout> | null = null;

    // 1. High-frequency push event listener from Tauri Rust backend
    const unlistenProgress = onDownloadProgress((event: DownloadProgressEvent) => {
      let needsLoadItems = false;
      let finishedTaskId: string | null = null;

      set((state) => {
        let currentTotalSpeed = 0;
        let taskFinished = false;
        let itemFound = false;

        // Byte-accurate accumulation without disk I/O thrashing
        const prevBytes = taskDownloadedCache.get(event.task_id) ?? 0;
        const currentBytes = event.downloaded_bytes || 0;
        let lifetimeIncrement = 0;
        if (currentBytes > prevBytes) {
          lifetimeIncrement = currentBytes - prevBytes;
          taskDownloadedCache.set(event.task_id, currentBytes);
          isLifetimeDirty = true;
        }

        const newLifetime = state.lifetimeDownloadedBytes + lifetimeIncrement;
        const newSession = state.sessionDownloadedBytes + lifetimeIncrement;

        const updated = state.items.map((item) => {
          if (item.id === event.task_id) {
            itemFound = true;
            const isCompleted = event.status === 'completed';
            const isTerminal =
              isCompleted ||
              event.status === 'failed' ||
              event.status === 'error' ||
              event.status === 'paused' ||
              event.status === 'cancelled';
            if (item.status !== event.status && isTerminal) {
              taskFinished = true;
            }
            const isDownloading = !isTerminal && (event.status === 'downloading' || item.status === 'downloading');
            const effectiveSpeed = isDownloading
              ? (event.speed_bytes_sec > 0 ? event.speed_bytes_sec : (item.speed_bytes_sec || 0))
              : 0;

            const total = event.total_bytes ?? item.total_bytes;
            let effectiveEta = isDownloading ? (event.eta_seconds ?? item.eta_seconds) : null;
            if (effectiveEta === null && isDownloading && total && total > event.downloaded_bytes && effectiveSpeed > 0) {
              effectiveEta = Math.max(1, Math.round((total - event.downloaded_bytes) / effectiveSpeed));
            }

            if (isDownloading) {
              currentTotalSpeed += effectiveSpeed;
            }

            const incomingBytes = event.downloaded_bytes || 0;
            const existingBytes = item.downloaded_bytes || 0;
            const isRestart = item.status !== 'downloading' && event.status === 'downloading' && incomingBytes === 0;

            const monotonicDownloaded = isRestart
              ? 0
              : (isDownloading || isCompleted || event.status === 'paused')
              ? Math.max(existingBytes, incomingBytes)
              : (incomingBytes > 0 ? incomingBytes : existingBytes);

            return {
              ...item,
              supports_ranges: event.supports_ranges !== undefined ? event.supports_ranges : item.supports_ranges,
              downloaded_bytes: isCompleted && total ? total : monotonicDownloaded,
              total_bytes: total,
              speed_bytes_sec: isCompleted ? 0 : effectiveSpeed,
              eta_seconds: isCompleted ? 0 : effectiveEta,
              status: event.status as any,
              updated_at: isCompleted ? Date.now() : item.updated_at,
              segments: isDownloading && event.segments && event.segments.length > 0 ? event.segments : item.segments,
            };
          }
          if (item.status === 'downloading') {
            currentTotalSpeed += (item.speed_bytes_sec || 0);
          }
          return item;
        });

        if (!itemFound) {
          needsLoadItems = true;
        }

        if (taskFinished) {
          finishedTaskId = event?.task_id || null;
          if (
            event.status === 'completed' ||
            event.status === 'failed' ||
            event.status === 'error' ||
            event.status === 'cancelled'
          ) {
            taskDownloadedCache.delete(event.task_id);
          }
        }

        let nextActiveQueueTaskId = state.activeQueueTaskId;
        let nextIsQueueRunning = state.isQueueRunning;
        if (taskFinished && state.isQueueRunning && finishedTaskId) {
          const nextQueued = updated
            .filter((i) => isQueueItem(i) && i.status === 'queued' && i.id !== finishedTaskId)
            .sort((a, b) => a.created_at - b.created_at)[0];
          const anyOtherQueueActive = updated.some(
            (i) => isQueueItem(i) && i.id !== finishedTaskId && (i.status === 'downloading' || i.status === 'probing')
          );
          if (nextQueued) {
            nextActiveQueueTaskId = nextQueued.id;
          } else if (!anyOtherQueueActive) {
            nextActiveQueueTaskId = null;
            nextIsQueueRunning = false;
          }
        }

        const newHistory = [...state.speedHistory.slice(1), currentTotalSpeed];
        const currentPeak = Number.isFinite(state.peakSpeed) ? state.peakSpeed : 0;
        const newPeak = Math.max(currentPeak, currentTotalSpeed);
        if (newPeak > currentPeak) {
          try {
            localStorage.setItem('downex_peak_speed', String(newPeak));
          } catch {}
        }
        return {
          items: updated,
          isQueueRunning: nextIsQueueRunning,
          activeQueueTaskId: nextActiveQueueTaskId,
          totalSpeed: currentTotalSpeed,
          speedHistory: newHistory,
          peakSpeed: newPeak,
          lifetimeDownloadedBytes: newLifetime,
          sessionDownloadedBytes: newSession,
        };
      });

      if (needsLoadItems) {
        get().loadItems();
      }
      if (finishedTaskId) {
        if (completionSyncTimer) clearTimeout(completionSyncTimer);
        completionSyncTimer = setTimeout(async () => {
          completionSyncTimer = null;
          await get().loadItems();
          import('../services/hardwareEventService')
            .then(({ syncLifetimeBytesToFirebase }) =>
              syncLifetimeBytesToFirebase(get().lifetimeDownloadedBytes)
            )
            .catch(() => {});
          const stillActive = get().items.some(
            (i) => i.status === 'downloading' || i.status === 'probing'
          );
          const hasQueuedInRunningQueue = get().isQueueRunning && get().items.some((i) => i.status === 'queued');
          if (!stillActive && !hasQueuedInRunningQueue) {
            notifyDownloadsCompletedNative().catch(() => {});
            import('./appVersionStore').then(({ useAppVersionStore }) => {
              useAppVersionStore.getState().onDownloadsCompleted();
            });
          }
        }, 300);
      }
    });

    // 2. Refresh listener triggered when downloads are started from dialog/tray
    const unlistenRefresh = onRefreshDownloads(() => {
      get().loadItems();
    });

    // 3. Periodic debounced synchronization: Flush accumulated bytes to SQLite every 10s ONLY if dirty
    const syncIntervalId = setInterval(() => {
      if (isLifetimeDirty) {
        isLifetimeDirty = false;
        get().syncLifetimeStatsToDb().catch(() => {});
      }
    }, 10000);

    // 4. Dynamic adaptive heartbeat polling: Sync with SQLite at profile-appropriate interval while active
    let isDisposed = false;
    let pollTimerId: ReturnType<typeof setTimeout> | null = null;
    const scheduleNextPoll = () => {
      if (isDisposed) return;
      if (pollTimerId) {
        clearTimeout(pollTimerId);
      }
      const intervalMs = Math.max(500, get().systemProfile.ui_poll_interval_ms || 1000);
      pollTimerId = setTimeout(() => {
        if (isDisposed) return;
        const hasActive = get().items.some((i) => i.status === 'downloading' || i.status === 'probing');
        if (hasActive) {
          get().loadItems();
        }
        scheduleNextPoll();
      }, intervalMs);
    };
    scheduleNextPoll();

    getSystemProfile()
      .then((profile) => {
        if (!isDisposed) {
          set({ systemProfile: profile });
          scheduleNextPoll();
        }
      })
      .catch(() => {});

    const unlistenProfile = onSystemProfileChanged((profile) => {
      set({ systemProfile: profile });
      scheduleNextPoll();
    });

    // 5. Lifecycle termination guard: Flush immediately before window unloads
    const handleBeforeUnload = () => {
      if (isLifetimeDirty) {
        isLifetimeDirty = false;
        get().syncLifetimeStatsToDb().catch(() => {});
      }
    };
    if (typeof window !== 'undefined') {
      window.addEventListener('beforeunload', handleBeforeUnload);
    }

    return () => {
      isDisposed = true;
      if (isLifetimeDirty) {
        isLifetimeDirty = false;
        get().syncLifetimeStatsToDb().catch(() => {});
      }
      if (typeof window !== 'undefined') {
        window.removeEventListener('beforeunload', handleBeforeUnload);
      }
      if (completionSyncTimer) {
        clearTimeout(completionSyncTimer);
        completionSyncTimer = null;
      }
      if (pollTimerId) {
        clearTimeout(pollTimerId);
        pollTimerId = null;
      }
      unlistenProgress();
      unlistenRefresh();
      unlistenProfile();
      clearInterval(syncIntervalId);
      taskDownloadedCache.clear();
    };
  },
}));

// Automatically synchronize any state changes to selectedView with session persistence
useDownloadStore.subscribe((state, prevState) => {
  if (state.selectedView !== prevState.selectedView) {
    persistSessionSelectedView(state.selectedView);
  }
});

if (typeof window !== 'undefined' && import.meta.env.DEV) {
  (window as any).__DOWNEX_DOWNLOAD_STORE__ = useDownloadStore;
  (window as any).useDownloadStore = useDownloadStore;
}
