/**
 * Downex — Silicon Hardware Event & Directive Streaming Service
 * 
 * Establishes a zero-poll, real-time bidirectional attestation channel:
 * 1. Derives tamper-proof silicon HWID on startup.
 * 2. Attests hardware to ecosystem backend.
 * 3. Connects to real-time Server-Sent Events stream (/api/downex/stream/{hwid}).
 * 4. Receives instant BAN / UNBAN directives and dynamically executes them live with ZERO refresh or restart.
 */

import { useHardwareBanStore } from '../stores/hardwareBanStore';
import { useMarqueeNoticeStore, MarqueeNotice } from '../stores/marqueeNoticeStore';
import { useAppVersionStore } from '../stores/appVersionStore';
import { useDownloadStore } from '../stores/downloadStore';
import { isTauri, getResolvedVersion, getLifetimeDownloadedBytes } from './tauriService';
import { APP_BASE_VERSION, cleanVersion } from '../utils/version';

const RTDB_BASE_URL =
  'https://gaurav-portfolio-improved-default-rtdb.asia-southeast1.firebasedatabase.app';
const RTDB_APP_PATH = 'ecosystem/apps/downex';

const MAX_CONSECUTIVE_SSE_ERRORS = 8;
const MIN_STATS_PATCH_INTERVAL_MS = 5000;
const MIN_SYNC_RESPONSE_COOLDOWN_MS = 2000;
const MIN_ATTEST_COOLDOWN_MS = 10000;
const RTDB_FETCH_TIMEOUT_MS = 12000;

async function resolveLiveReportedVersion(): Promise<string> {
  let reportedVersion = useAppVersionStore.getState().currentVersion || APP_BASE_VERSION;
  try {
    const resolved = cleanVersion(await getResolvedVersion());
    if (resolved && resolved !== '0.0.0') {
      reportedVersion = resolved;
    }
  } catch {}
  return reportedVersion;
}

let resolvedEcosystemBaseUrl: string | null = null;
let activeNoticesEventSource: EventSource | null = null;
let noticesReconnectTimer: ReturnType<typeof setTimeout> | null = null;
let noticesRetryAttempts = 0;
let lastHandledSyncRequest = 0;
let lastSyncResponseAt = 0;
let isSyncResponseInFlight = false;
let lastStatsPatchAt = 0;
let lastSyncedTotalBytes = -1;
let lastAttestAt = 0;

export function isLocalDevRuntime(): boolean {
  if (typeof window === 'undefined') return false;
  const host = window.location.hostname.toLowerCase();
  const port = window.location.port;

  // Packaged Tauri Windows WebView2 runs on http://tauri.localhost — never treat it as local dev server
  if (host === 'tauri.localhost') {
    return Boolean((import.meta as any)?.env?.DEV) && (port === '1420' || port === '5173');
  }

  return (
    Boolean((import.meta as any)?.env?.DEV) ||
    port === '1420' ||
    port === '5173' ||
    host === 'localhost' ||
    host === '127.0.0.1' ||
    host.endsWith('.localhost')
  );
}

export function getEcosystemBaseUrl(): string {
  if (resolvedEcosystemBaseUrl) return resolvedEcosystemBaseUrl;

  if (typeof window !== 'undefined' && import.meta.env.DEV) {
    try {
      const custom = localStorage.getItem('downex_custom_api_url');
      if (custom && (custom.startsWith('https://') || custom.startsWith('http://127.0.0.1') || custom.startsWith('http://localhost'))) {
        return custom;
      }
    } catch {}

    try {
      if (localStorage.getItem('downex_use_local_backend') === 'true') {
        return 'http://127.0.0.1:3000';
      }
    } catch {}

    if (isLocalDevRuntime()) {
      return 'http://127.0.0.1:3000';
    }
  }
  return 'https://downex.apps.gauravpatil.site';
}

let activeEventSource: EventSource | null = null;
let reconnectTimer: any = null;
let sseRetryAttempts = 0;
let isInitialized = false;
let currentBootEpoch = 0;
let syncQueuePromise: Promise<void> = Promise.resolve();

interface DirectivePayload {
  action: 'BAN' | 'UNBAN' | 'hardware_ban' | 'hardware_unban' | 'HARDWARE_BAN' | 'HARDWARE_UNBAN' | string;
  target_hwid?: string;
  reason?: string;
  timestamp?: number;
}

function buildNoticesSignature(list: unknown): string {
  if (!Array.isArray(list) || list.length === 0) return '';
  return list
    .filter((item): item is MarqueeNotice => Boolean(item && typeof item === 'object'))
    .map(
      (n) =>
        `${n.id || ''}:${n.updatedAt || n.createdAt || ''}:${(n.text || '').trim()}:${n.tone || ''}:${n.modeLabel || ''}:${n.modeColor || ''}:${n.direction || ''}:${n.speed ?? 1}:${Boolean(n.showCountdown)}:${n.expiresAt ?? ''}`
    )
    .join('|');
}

function runAppVersionPacketSync(
  applyToSystem: () => Promise<void> | void,
  shouldRun?: () => boolean
): Promise<void> {
  // Background SSE / attestation / marquee sync must apply quietly without hijacking
  // the APP VERSION UI with fake Checking / Verifying / Patching animations.
  const execute = async () => {
    if (shouldRun && !shouldRun()) {
      return;
    }
    await applyToSystem();
  };

  syncQueuePromise = syncQueuePromise.then(execute, execute);
  return syncQueuePromise;
}

function syncNoticesThroughAppVersion(list: unknown, pulseOnReveal: boolean): Promise<void> {
  const incomingList = Array.isArray(list) ? list : [];
  const nextSig = buildNoticesSignature(incomingList);

  return runAppVersionPacketSync(
    async () => {
      const { updateService } = await import('./updateService');
      const curState = updateService.getStatus().state;
      const canShowPacket = curState === 'idle';
      if (canShowPacket) {
        const totalMs = 3000;
        const startedAt = Date.now();
        updateService.notify({
          state: 'downloading',
          isSilentSync: false,
          progress: { percentage: 1, downloadedBytes: 0, totalBytes: 0 },
        });
        while (true) {
          const elapsed = Date.now() - startedAt;
          if (elapsed >= totalMs) break;
          const pct = Math.min(99, Math.max(1, Math.floor((elapsed / totalMs) * 100)));
          updateService.notify({
            progress: { percentage: pct, downloadedBytes: 0, totalBytes: 0 },
          });
          await new Promise((r) => setTimeout(r, 30));
        }
        updateService.notify({
          progress: { percentage: 100, downloadedBytes: 0, totalBytes: 0 },
        });
        await new Promise((r) => setTimeout(r, 120));

        updateService.notify({ state: 'ready', isSilentSync: false });
        await new Promise((r) => setTimeout(r, 1000));

        updateService.notify({
          state: incomingList.length === 0 ? 'marquee_remove' : 'marquee_update',
          isSilentSync: false,
        });
        await new Promise((r) => setTimeout(r, 2000));

        updateService.notify({ state: 'dispatching', isSilentSync: false });
        await new Promise((r) => setTimeout(r, 1500));
      }

      useMarqueeNoticeStore.getState().setNotices(incomingList, pulseOnReveal && incomingList.length > 0);
      if (canShowPacket && updateService.getStatus().state === 'dispatching') {
        updateService.notify({ state: 'idle', isSilentSync: false });
      }
    },
    () => nextSig !== buildNoticesSignature(useMarqueeNoticeStore.getState().notices)
  );
}

/**
 * Handles incoming directives from either SSE stream or attestation fallback.
 */
export async function handleDirectivePayload(payload: DirectivePayload, hwid: string): Promise<void> {
  if (!payload || !payload.action) return;

  const target = (payload.target_hwid || '').trim().toUpperCase();
  const current = hwid.trim().toUpperCase();

  if (target && (target === current || target === '*')) {
    const actionUpper = payload.action.toUpperCase();

    if (actionUpper === 'BAN' || actionUpper === 'HARDWARE_BAN') {
      console.warn('[Downex Silicon] Instant REALTIME BAN directive received:', payload);
      await runAppVersionPacketSync(async () => {
        if (useHardwareBanStore.getState().isBanned) return; // Already banned, skip animation
        await useHardwareBanStore.getState().enforceBanLive(payload.reason || 'You have been banned from ADMIN');
      });
    } else if (actionUpper === 'UNBAN' || actionUpper === 'HARDWARE_UNBAN') {
      console.log('[Downex Silicon] Instant REALTIME UNBAN directive received:', payload);
      let didReinstate = false;
      try {
        await runAppVersionPacketSync(async () => {
          if (!useHardwareBanStore.getState().isBanned) return; // Already unbanned, skip animation
          didReinstate = true;
          const startedAt = Date.now();
          useHardwareBanStore.getState().setReinstating(true);
          await useHardwareBanStore.getState().liftBanLive();
          const remainingMs = Math.max(0, 1200 - (Date.now() - startedAt));
          if (remainingMs > 0) {
            await new Promise((resolve) => setTimeout(resolve, remainingMs));
          }
          useHardwareBanStore.getState().setReinstating(false);
        });
      } finally {
        if (didReinstate) {
          useHardwareBanStore.getState().setReinstating(false);
        }
      }
    }
  }
}

async function readLiveTotalBytes(): Promise<number> {
  let totalBytes = useDownloadStore.getState().lifetimeDownloadedBytes || 0;
  try {
    const dbBytes = await getLifetimeDownloadedBytes();
    if (typeof dbBytes === 'number' && Number.isFinite(dbBytes) && dbBytes > totalBytes) {
      totalBytes = dbBytes;
    }
  } catch {}
  return totalBytes;
}

export async function syncLifetimeBytesToFirebase(bytes?: number): Promise<void> {
  const hwid = useHardwareBanStore.getState().hwid;
  if (!hwid || !isTauri) return;
  try {
    const totalBytes = typeof bytes === 'number' && Number.isFinite(bytes) ? bytes : await readLiveTotalBytes();
    const now = Date.now();
    if (totalBytes === lastSyncedTotalBytes) return;
    if (now - lastStatsPatchAt < MIN_STATS_PATCH_INTERVAL_MS) return;

    lastStatsPatchAt = now;
    lastSyncedTotalBytes = totalBytes;
    const controller = new AbortController();
    const tid = setTimeout(() => controller.abort(), RTDB_FETCH_TIMEOUT_MS);
    try {
      await fetch(`${RTDB_BASE_URL}/${RTDB_APP_PATH}/machines/${encodeURIComponent(hwid)}.json`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          hwid,
          total_bytes: totalBytes,
          last_seen: now,
        }),
        signal: controller.signal,
      });
    } finally {
      clearTimeout(tid);
    }
  } catch {}
}

/**
 * Attests device directly against Firebase RTDB (zero Vercel Fluid Compute).
 */
async function attestDevice(hwid: string, bootEpoch: number): Promise<string | null> {
  const nowCheck = Date.now();
  if (nowCheck - lastAttestAt < MIN_ATTEST_COOLDOWN_MS && resolvedEcosystemBaseUrl) {
    return resolvedEcosystemBaseUrl;
  }
  lastAttestAt = nowCheck;

  let timeoutId: ReturnType<typeof setTimeout> | undefined;
  try {
    const reportedVersion = await resolveLiveReportedVersion();

    const totalBytes = await readLiveTotalBytes();
    const machineUrl = `${RTDB_BASE_URL}/${RTDB_APP_PATH}/machines/${encodeURIComponent(hwid)}.json`;
    const noticesUrl = `${RTDB_BASE_URL}/${RTDB_APP_PATH}/notices.json`;

    const controller = new AbortController();
    timeoutId = setTimeout(() => controller.abort(), RTDB_FETCH_TIMEOUT_MS);

    const now = Date.now();
    let installedAt = now;
    try {
      const cached = localStorage.getItem('downex_installed_at');
      const parsed = cached ? Number(cached) : 0;
      if (Number.isFinite(parsed) && parsed > 0) {
        installedAt = parsed;
      } else {
        localStorage.setItem('downex_installed_at', String(now));
      }
    } catch {}

    const [machineGetRes, noticesRes] = await Promise.all([
      fetch(machineUrl, { signal: controller.signal }),
      fetch(noticesUrl, { signal: controller.signal }),
    ]);

    const existingMachine = machineGetRes.ok
      ? await machineGetRes.json().catch(() => null)
      : null;

    if (bootEpoch !== currentBootEpoch) return RTDB_BASE_URL;

    const patchRes = await fetch(machineUrl, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        hwid,
        version: reportedVersion,
        os: 'Windows 11 x64 (NTFS Silicon Enforced)',
        last_seen: now,
        ...(!existingMachine?.installed_at ? { installed_at: installedAt } : {}),
        ...(existingMachine?.is_uninstalled === true ? { reinstalled_at: now } : {}),
        is_connected: true,
        is_uninstalled: false,
        hidden_from_table: false,
        ...(existingMachine?.is_banned !== true ? { is_banned: false } : {}),
        total_bytes: totalBytes,
      }),
      signal: controller.signal,
    });

    if (patchRes.ok) {
      if (bootEpoch !== currentBootEpoch) return RTDB_BASE_URL;
      resolvedEcosystemBaseUrl = RTDB_BASE_URL;
      lastSyncedTotalBytes = totalBytes;
      lastStatsPatchAt = now;

      if (existingMachine?.installed_at && Number(existingMachine.installed_at) > 0) {
        try {
          localStorage.setItem('downex_installed_at', String(existingMachine.installed_at));
        } catch {}
      }

      if (noticesRes.ok) {
        const noticesRaw = await noticesRes.json().catch(() => null);
        if (noticesRaw && typeof noticesRaw === 'object') {
          const nowMs = Date.now();
          const list = Object.values(noticesRaw as Record<string, MarqueeNotice>).filter(
            (n) =>
              n &&
              typeof n === 'object' &&
              n.text &&
              n.active !== false &&
              (!n.expiresAt || Number(n.expiresAt) > nowMs)
          );
          await syncNoticesThroughAppVersion(list, true);
        }
      }

      if (bootEpoch !== currentBootEpoch) return RTDB_BASE_URL;

      if (existingMachine && existingMachine.is_banned === true) {
        if (!useHardwareBanStore.getState().isBanned) {
          console.warn('[Downex Silicon] RTDB attested BANNED state for HWID:', hwid);
          await handleDirectivePayload(
            {
              action: 'HARDWARE_BAN',
              target_hwid: hwid,
              reason: existingMachine.ban_reason || 'You have been banned from ADMIN',
            },
            hwid
          );
        }
      } else if (existingMachine && existingMachine.is_banned !== true) {
        if (useHardwareBanStore.getState().isBanned) {
          console.log('[Downex Silicon] RTDB attested UNBANNED state, lifting local ban:', hwid);
          await handleDirectivePayload(
            {
              action: 'HARDWARE_UNBAN',
              target_hwid: hwid,
            },
            hwid
          );
        }
      }
      return RTDB_BASE_URL;
    }
  } catch {
    // Fallback to local dev server only if running locally offline from RTDB
    if (isLocalDevRuntime()) {
      try {
        const res = await fetch('http://127.0.0.1:3000/api/downex/attest', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            hwid,
            version: useAppVersionStore.getState().currentVersion || APP_BASE_VERSION,
            os: 'Windows 11 x64 (NTFS Silicon Enforced)',
            is_uninstalled: false,
            total_bytes: await readLiveTotalBytes(),
          }),
        });
        if (res.ok) {
          resolvedEcosystemBaseUrl = 'http://127.0.0.1:3000';
          return 'http://127.0.0.1:3000';
        }
      } catch {}
    }
  } finally {
    if (timeoutId !== undefined) clearTimeout(timeoutId);
  }
  return null;
}

/**
 * Connects directly to Firebase RTDB SSE streams for this machine and global marquee notices (0 Vercel Fluid).
 */
function connectDirectiveStream(hwid: string): void {
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  if (activeEventSource) {
    try {
      activeEventSource.close();
    } catch {}
    activeEventSource = null;
  }
  if (noticesReconnectTimer) {
    clearTimeout(noticesReconnectTimer);
    noticesReconnectTimer = null;
  }
  if (activeNoticesEventSource) {
    try {
      activeNoticesEventSource.close();
    } catch {}
    activeNoticesEventSource = null;
  }

  const machineStreamUrl = `${RTDB_BASE_URL}/${RTDB_APP_PATH}/machines/${encodeURIComponent(hwid)}.json`;
  const noticesStreamUrl = `${RTDB_BASE_URL}/${RTDB_APP_PATH}/notices.json`;
  const streamBootEpoch = currentBootEpoch;

  try {
    // 1. Machine node stream (Ban/Unban + On-Demand sync_request)
    let machineSnapshot: Record<string, any> = {};
    const es = new EventSource(machineStreamUrl);
    activeEventSource = es;

    const processMachineSnapshot = async () => {
      if (bootEpochMismatch(streamBootEpoch)) return;
      if (machineSnapshot.is_banned === true && !useHardwareBanStore.getState().isBanned) {
        await handleDirectivePayload(
          {
            action: 'HARDWARE_BAN',
            target_hwid: hwid,
            reason: machineSnapshot.ban_reason || 'You have been banned from ADMIN',
          },
          hwid
        );
      } else if (
        Object.keys(machineSnapshot).length > 0 &&
        machineSnapshot.is_banned !== true &&
        useHardwareBanStore.getState().isBanned
      ) {
        await handleDirectivePayload({ action: 'HARDWARE_UNBAN', target_hwid: hwid }, hwid);
      }

      const reqTs = Number(machineSnapshot.sync_request || 0);
      const ackTs = Number(machineSnapshot.sync_ack || 0);
      const now = Date.now();
      if (
        reqTs > 0 &&
        reqTs > lastHandledSyncRequest &&
        reqTs > ackTs &&
        !isSyncResponseInFlight &&
        now - lastSyncResponseAt >= MIN_SYNC_RESPONSE_COOLDOWN_MS
      ) {
        isSyncResponseInFlight = true;
        lastHandledSyncRequest = reqTs;
        lastSyncResponseAt = now;
        const ctrl = new AbortController();
        const tid = setTimeout(() => ctrl.abort(), RTDB_FETCH_TIMEOUT_MS);
        try {
          const [liveBytes, liveVersion] = await Promise.all([
            readLiveTotalBytes(),
            resolveLiveReportedVersion(),
          ]);
          lastSyncedTotalBytes = liveBytes;
          lastStatsPatchAt = Date.now();
          await fetch(machineStreamUrl, {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              version: liveVersion,
              total_bytes: liveBytes,
              sync_ack: reqTs,
              is_connected: true,
              last_seen: Date.now(),
            }),
            signal: ctrl.signal,
          });
        } catch {
        } finally {
          clearTimeout(tid);
          isSyncResponseInFlight = false;
        }
      } else if (Object.keys(machineSnapshot).length > 0) {
        const liveVersion = await resolveLiveReportedVersion();
        const snapshotVersion = String(machineSnapshot.version || '').replace(/^v+/i, '');
        if (snapshotVersion !== liveVersion || machineSnapshot.is_connected !== true) {
          fetch(machineStreamUrl, {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              version: liveVersion,
              is_connected: true,
              last_seen: Date.now(),
            }),
          }).catch(() => {});
        }
      }
    };

    const handleMachineRtdbEvent = (raw: string, isPatch: boolean) => {
      try {
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== 'object') return;
        const p = String(parsed.path || '/');
        const d = parsed.data;
        if (p === '/') {
          if (isPatch && d && typeof d === 'object') {
            machineSnapshot = { ...machineSnapshot, ...d };
          } else {
            machineSnapshot = d && typeof d === 'object' ? { ...d } : {};
          }
        } else {
          const parts = p.replace(/^\/+/, '').split('/').filter(Boolean);
          const key = parts[0];
          const subKey = parts[1];
          if (key && subKey) {
            machineSnapshot[key] = {
              ...(typeof machineSnapshot[key] === 'object' && machineSnapshot[key] ? machineSnapshot[key] : {}),
              [subKey]: d,
            };
          } else if (key) {
            if (isPatch && d && typeof d === 'object' && typeof machineSnapshot[key] === 'object') {
              machineSnapshot[key] = { ...machineSnapshot[key], ...d };
            } else {
              machineSnapshot[key] = d;
            }
          }
        }
        void processMachineSnapshot();
      } catch {}
    };

    es.onopen = () => {
      sseRetryAttempts = 0;
    };
    es.addEventListener('put', (e: MessageEvent) => {
      if (e.data) handleMachineRtdbEvent(e.data, false);
    });
    es.addEventListener('patch', (e: MessageEvent) => {
      if (e.data) handleMachineRtdbEvent(e.data, true);
    });

    es.onerror = () => {
      try {
        es.close();
      } catch {}
      if (activeEventSource === es) activeEventSource = null;
      if (reconnectTimer) clearTimeout(reconnectTimer);
      if (sseRetryAttempts >= MAX_CONSECUTIVE_SSE_ERRORS) {
        console.warn('[Downex Silicon] Machine RTDB SSE circuit breaker tripped; waiting for online/focus.');
        return;
      }
      const delayMs = Math.min(60000, 3000 * Math.pow(2, Math.min(sseRetryAttempts, 5)));
      sseRetryAttempts += 1;
      reconnectTimer = setTimeout(() => {
        reconnectTimer = null;
        if (isInitialized && streamBootEpoch === currentBootEpoch) {
          connectDirectiveStream(hwid);
        }
      }, delayMs);
    };

    // 2. Global marquee notices stream
    let noticesMap: Record<string, MarqueeNotice> = {};
    const nes = new EventSource(noticesStreamUrl);
    activeNoticesEventSource = nes;

    const flushNotices = async () => {
      if (bootEpochMismatch(streamBootEpoch)) return;
      const nowMs = Date.now();
      const activeList = Object.values(noticesMap).filter(
        (n) =>
          n &&
          typeof n === 'object' &&
          n.text &&
          n.active !== false &&
          (!n.expiresAt || Number(n.expiresAt) > nowMs)
      );
      await syncNoticesThroughAppVersion(activeList, true);
    };

    const handleNoticesRtdbEvent = (raw: string, isPatch: boolean) => {
      try {
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== 'object') return;
        const p = String(parsed.path || '/');
        const d = parsed.data;
        if (p === '/') {
          if (isPatch && d && typeof d === 'object') {
            noticesMap = { ...noticesMap, ...d };
          } else {
            noticesMap = d && typeof d === 'object' ? { ...d } : {};
          }
        } else {
          const parts = p.replace(/^\/+/, '').split('/').filter(Boolean);
          const id = parts[0];
          const subKey = parts[1];
          if (id && subKey) {
            const cur = noticesMap[id];
            if (cur && typeof cur === 'object') {
              noticesMap[id] = { ...cur, [subKey]: d };
            }
          } else if (id) {
            if (d === null || d === undefined) {
              delete noticesMap[id];
            } else if (isPatch && typeof d === 'object') {
              noticesMap[id] = { ...(noticesMap[id] || {}), ...d };
            } else {
              noticesMap[id] = d;
            }
          }
        }
        void flushNotices();
      } catch {}
    };

    nes.onopen = () => {
      noticesRetryAttempts = 0;
    };
    nes.addEventListener('put', (e: MessageEvent) => {
      if (e.data) handleNoticesRtdbEvent(e.data, false);
    });
    nes.addEventListener('patch', (e: MessageEvent) => {
      if (e.data) handleNoticesRtdbEvent(e.data, true);
    });
    nes.onerror = () => {
      try {
        nes.close();
      } catch {}
      if (activeNoticesEventSource === nes) activeNoticesEventSource = null;
      if (noticesReconnectTimer) clearTimeout(noticesReconnectTimer);
      if (noticesRetryAttempts >= MAX_CONSECUTIVE_SSE_ERRORS) {
        console.warn('[Downex Silicon] Notices RTDB SSE circuit breaker tripped; waiting for online/focus.');
        return;
      }
      const delayMs = Math.min(60000, 5000 * Math.pow(2, Math.min(noticesRetryAttempts, 4)));
      noticesRetryAttempts += 1;
      noticesReconnectTimer = setTimeout(() => {
        noticesReconnectTimer = null;
        if (isInitialized && streamBootEpoch === currentBootEpoch) {
          connectDirectiveStream(hwid);
        }
      }, delayMs);
    };
  } catch (err) {
    console.warn('[Downex Silicon] Could not establish RTDB EventSource:', err);
  }
}

function bootEpochMismatch(streamBootEpoch: number): boolean {
  return !isInitialized || streamBootEpoch !== currentBootEpoch;
}

let isRecoveryAttestInFlight = false;

/**
 * Proactively verifies stream health upon UI reveal, window focus, or network change.
 * Zero-poll: strictly a single no-op if stream is OPEN; auto-heals if dropped or initially offline.
 */
export function ensureDirectiveStreamConnected(): void {
  const hwid = useHardwareBanStore.getState().hwid;
  if (!hwid || !isInitialized) return;

  if (!resolvedEcosystemBaseUrl) {
    if (isRecoveryAttestInFlight) return;
    isRecoveryAttestInFlight = true;
    const capturedEpoch = currentBootEpoch;
    attestDevice(hwid, capturedEpoch)
      .then((attestedBase) => {
        if (attestedBase && isInitialized && capturedEpoch === currentBootEpoch) {
          connectDirectiveStream(hwid);
        }
      })
      .catch(() => {})
      .finally(() => {
        isRecoveryAttestInFlight = false;
      });
    return;
  }

  if (
    !activeEventSource ||
    activeEventSource.readyState === EventSource.CLOSED ||
    !activeNoticesEventSource ||
    activeNoticesEventSource.readyState === EventSource.CLOSED
  ) {
    console.log('[Downex Silicon] Healing closed directive stream for:', hwid);
    connectDirectiveStream(hwid);
  }
}

/**
 * Initializes the Silicon Hardware Event Service on application boot.
 */
export function initHardwareEventService(): () => void {
  // Keep single SSE stream inside main window; secondary quick-capture dialogs read ban status from IPC/store
  if (typeof window !== 'undefined') {
    const winLabel = (window as any).__DOWNEX_WINDOW_LABEL__;
    if (winLabel === 'download_dialog' || winLabel === 'download_complete') {
      return () => {};
    }
  }
  if (isInitialized) {
    return () => {};
  }
  isInitialized = true;
  sseRetryAttempts = 0;
  const bootEpoch = ++currentBootEpoch;

  let currentHwid = '';
  const handleOnline = () => {
    if (bootEpoch === currentBootEpoch && currentHwid) {
      sseRetryAttempts = 0;
      noticesRetryAttempts = 0;
      ensureDirectiveStreamConnected();
    }
  };
  window.addEventListener('online', handleOnline);

  const handleBeforeUnload = () => {
    if (!currentHwid || !isTauri) return;
    const totalBytes = useDownloadStore.getState().lifetimeDownloadedBytes || 0;
    fetch(`${RTDB_BASE_URL}/${RTDB_APP_PATH}/machines/${encodeURIComponent(currentHwid)}.json`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        is_connected: false,
        last_seen: Date.now(),
        ...(totalBytes > 0 ? { total_bytes: totalBytes } : {}),
      }),
      keepalive: true,
    }).catch(() => {});
  };
  window.addEventListener('beforeunload', handleBeforeUnload);

  (async () => {
    if (!isTauri) {
      return;
    }
    try {
      // 1. Initialize store ban status first
      await useHardwareBanStore.getState().initBanStatus();
      if (bootEpoch !== currentBootEpoch) return;
      currentHwid = useHardwareBanStore.getState().hwid;
      if (!currentHwid) return;

      // 2. Initial Attestation with background retry if cold boot/DNS/TLS timed out
      let attestedBase = await attestDevice(currentHwid, bootEpoch);
      if (bootEpoch !== currentBootEpoch) return;

      // 3. Open Zero-Poll Real-Time SSE Stream (fall back to canonical ecosystem URL if attest failed transiently)
      if (attestedBase || isTauri) {
        connectDirectiveStream(currentHwid);
      }

      if (!attestedBase) {
        for (const delayMs of [4000, 10000, 25000, 45000]) {
          await new Promise((r) => setTimeout(r, delayMs));
          if (bootEpoch !== currentBootEpoch || resolvedEcosystemBaseUrl) break;
          attestedBase = await attestDevice(currentHwid, bootEpoch);
          if (attestedBase) break;
        }
      }
    } catch (err) {
      console.warn('[Downex Silicon] Init failed:', err);
    }
  })();

  return () => {
    currentBootEpoch++;
    isInitialized = false;
    window.removeEventListener('online', handleOnline);
    window.removeEventListener('beforeunload', handleBeforeUnload);
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    if (noticesReconnectTimer) {
      clearTimeout(noticesReconnectTimer);
      noticesReconnectTimer = null;
    }
    if (activeEventSource) {
      try {
        activeEventSource.close();
      } catch {}
      activeEventSource = null;
    }
    if (activeNoticesEventSource) {
      try {
        activeNoticesEventSource.close();
      } catch {}
      activeNoticesEventSource = null;
    }
  };
}
