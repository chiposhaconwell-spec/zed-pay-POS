import React, { useState, useEffect } from 'react';
import {
  Wifi,
  WifiOff,
  RefreshCw,
  CheckCircle2,
  AlertTriangle,
  Clock,
  ShieldCheck,
  Database,
  ChevronDown,
  X,
} from 'lucide-react';
import {
  getSyncDashboardState,
  subscribeToSyncDashboard,
  processOfflineSyncQueue,
  createAutomaticLocalBackup,
  listLocalBackups,
  type SyncDashboardState,
} from '../services/offlineSyncEngine';
import {
  triggerAutoFirebaseBackup,
  ensureFirestoreOnlineIfReachable,
  ensureAuthenticatedForBusinessSync,
  backupToCloud,
} from '../firebase';
import { pushDatabaseToServer, getActiveBusinessId } from '../db';

export const OfflineIndicator: React.FC = () => {
  const [syncState, setSyncState] = useState<SyncDashboardState>(() => getSyncDashboardState());
  const [showDashboardModal, setShowDashboardModal] = useState(false);
  const [isRetrying, setIsRetrying] = useState(false);
  const [statusNotice, setStatusNotice] = useState<string | null>(null);

  useEffect(() => {
    const unsubscribe = subscribeToSyncDashboard((nextState) => {
      setSyncState(nextState);
    });

    const handleOnline = () => {
      setSyncState(getSyncDashboardState());
      void handleRetrySynchronisation(true);
    };
    const handleOffline = () => {
      setSyncState(getSyncDashboardState());
    };
    const handleDataUpdated = () => {
      setSyncState(getSyncDashboardState());
    };

    window.addEventListener('online', handleOnline);
    window.addEventListener('offline', handleOffline);
    window.addEventListener('pos_data_updated', handleDataUpdated);
    window.addEventListener('pos_sync_status_changed', handleDataUpdated);

    return () => {
      unsubscribe();
      window.removeEventListener('online', handleOnline);
      window.removeEventListener('offline', handleOffline);
      window.removeEventListener('pos_data_updated', handleDataUpdated);
      window.removeEventListener('pos_sync_status_changed', handleDataUpdated);
    };
  }, []);

  const handleRetrySynchronisation = async (silent: boolean = false) => {
    if (isRetrying) return;
    setIsRetrying(true);
    if (!silent) setStatusNotice('Synchronising pending records with Cloud Firestore & Cloud SQL...');
    try {
      const bizId = getActiveBusinessId();
      await ensureFirestoreOnlineIfReachable({ forceResetCooldown: true });
      await ensureAuthenticatedForBusinessSync(bizId || undefined);

      const [queueSettled] = await Promise.allSettled([
        processOfflineSyncQueue({
          businessId: bizId || undefined,
          forceRetryFailed: true,
        }),
        bizId ? pushDatabaseToServer(bizId) : Promise.resolve({ success: true }),
      ]);

      const queueRes =
        queueSettled.status === 'fulfilled'
          ? queueSettled.value
          : { processed: 0, synced: 0, failed: 0, remainingPending: syncState.pendingCount };

      // If no pending queue items remain or if a manual retry was clicked, ensure parent business & core docs are backed up
      if (!silent && bizId && queueRes.remainingPending === 0) {
        void backupToCloud(bizId, { silentIfNotOwner: true, allowCreateCompanyDoc: true }).catch(() => {});
      } else {
        triggerAutoFirebaseBackup(bizId || undefined);
      }

      setSyncState(getSyncDashboardState(bizId || undefined));
      if (!silent) {
        if (queueRes.remainingPending === 0) {
          setStatusNotice(`All records synchronised (${queueRes.synced} uploaded).`);
        } else {
          setStatusNotice(
            `Processed ${queueRes.processed} record(s): ${queueRes.synced} synced, ${queueRes.remainingPending} still pending.`
          );
        }
      }
    } catch (err: any) {
      if (!silent) {
        setStatusNotice(err?.message || 'Synchronisation retry encountered a network error; records remain safely queued.');
      }
    } finally {
      setIsRetrying(false);
    }
  };

  const handleCreateManualBackup = async () => {
    const bizId = getActiveBusinessId() || 'GLOBAL';
    const bkp = await createAutomaticLocalBackup(bizId, 'Manual user-triggered local IndexedDB backup');
    setSyncState(getSyncDashboardState(bizId));
    setStatusNotice(`Created local backup ${bkp.backupId} (${bkp.recordCount} records preserved).`);
  };

  const totalUnsynced = syncState.pendingCount + syncState.failedCount;
  const formattedLastSync = syncState.lastSyncedAt
    ? new Date(syncState.lastSyncedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })
    : 'Not yet synced';

  const getBadgeConfig = () => {
    if (!syncState.isOnline || syncState.overallStatus === 'OFFLINE') {
      return {
        bg: 'bg-amber-600/90 hover:bg-amber-500 text-white border-amber-500',
        dot: 'bg-amber-200',
        connLabel: 'OFFLINE',
        shortLabel: totalUnsynced > 0 ? `Offline (${totalUnsynced})` : 'Offline',
        syncLabel: totalUnsynced > 0 ? `PENDING UPLOAD (${totalUnsynced})` : 'LOCAL READY',
      };
    }
    if (syncState.overallStatus === 'FAILED_SYNCHRONISATION') {
      return {
        bg: 'bg-red-600/90 hover:bg-red-500 text-white border-red-500',
        dot: 'bg-red-200',
        connLabel: 'ONLINE',
        shortLabel: `Sync Failed (${syncState.failedCount})`,
        syncLabel: `FAILED SYNCHRONISATION (${syncState.failedCount})`,
      };
    }
    if (syncState.overallStatus === 'PENDING_UPLOAD' || totalUnsynced > 0) {
      return {
        bg: 'bg-blue-600/90 hover:bg-blue-500 text-white border-blue-500',
        dot: 'bg-blue-200 animate-ping',
        connLabel: 'ONLINE',
        shortLabel: `Pending (${totalUnsynced})`,
        syncLabel: `PENDING UPLOAD (${totalUnsynced})`,
      };
    }
    return {
      bg: 'bg-emerald-700/90 hover:bg-emerald-600 text-white border-emerald-500/80',
      dot: 'bg-emerald-300',
      connLabel: 'ONLINE',
      shortLabel: 'Synced',
      syncLabel: 'SYNCHRONISED',
    };
  };

  const badge = getBadgeConfig();
  const backups = listLocalBackups(getActiveBusinessId() || undefined);

  return (
    <>
      {/* Small Top Header Tab next to Log Out */}
      <div className="inline-flex items-center">
        <button
          type="button"
          onClick={() => setShowDashboardModal(true)}
          className={`flex items-center gap-1 px-2 py-1 rounded-md border text-[10px] sm:text-[11px] font-extrabold uppercase tracking-wider cursor-pointer transition-all shadow-xs ${badge.bg}`}
          title={`Synchronisation Status: ${badge.connLabel} • ${badge.syncLabel} • Last Sync: ${formattedLastSync} (Click to open Sync Dashboard)`}
        >
          {isRetrying ? (
            <RefreshCw size={11} className="animate-spin shrink-0" />
          ) : syncState.isOnline ? (
            <Wifi size={11} className="shrink-0" />
          ) : (
            <WifiOff size={11} className="shrink-0" />
          )}
          <span>{badge.shortLabel}</span>
        </button>
      </div>

      {/* Expandable Synchronisation & Recovery Dashboard Modal */}
      {showDashboardModal && (
        <div className="fixed inset-0 bg-black/60 backdrop-blur-xs flex items-center justify-center z-50 p-4">
          <div className="bg-white text-slate-900 rounded-xl shadow-2xl border border-slate-200 max-w-3xl w-full max-h-[88vh] flex flex-col overflow-hidden">
            <div className="px-5 py-4 bg-slate-900 text-white flex items-center justify-between">
              <div className="flex items-center gap-2.5">
                <ShieldCheck className="w-5 h-5 text-emerald-400" />
                <div>
                  <h3 className="font-bold text-sm sm:text-base">
                    Zero-Data-Loss Offline-First Synchronisation Dashboard
                  </h3>
                  <p className="text-xs text-slate-400">
                    Local IndexedDB Storage • Automatic Cloud Firestore &amp; Cloud SQL Synchronisation
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setShowDashboardModal(false)}
                className="p-1 rounded-lg text-slate-400 hover:text-white hover:bg-slate-800"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <div className="p-5 overflow-y-auto space-y-5 text-xs sm:text-sm">
              {statusNotice && (
                <div className="p-3 rounded-lg bg-blue-50 border border-blue-200 text-blue-900 text-xs flex items-center justify-between">
                  <span>{statusNotice}</span>
                  <button
                    type="button"
                    onClick={() => setStatusNotice(null)}
                    className="text-blue-600 hover:underline ml-2 font-semibold"
                  >
                    Dismiss
                  </button>
                </div>
              )}

              {/* Summary KPI Cards */}
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
                <div className="p-3 rounded-lg border border-slate-200 bg-slate-50">
                  <div className="text-[11px] font-semibold text-slate-500 uppercase">Connectivity</div>
                  <div className="mt-1 font-bold text-sm flex items-center gap-1.5">
                    {syncState.isOnline ? (
                      <>
                        <Wifi className="w-4 h-4 text-emerald-600" />
                        <span className="text-emerald-700">ONLINE</span>
                      </>
                    ) : (
                      <>
                        <WifiOff className="w-4 h-4 text-amber-600" />
                        <span className="text-amber-700">OFFLINE</span>
                      </>
                    )}
                  </div>
                </div>

                <div className="p-3 rounded-lg border border-slate-200 bg-slate-50">
                  <div className="text-[11px] font-semibold text-slate-500 uppercase">Sync State</div>
                  <div className="mt-1 font-bold text-sm">
                    {syncState.overallStatus === 'SYNCHRONISED' && (
                      <span className="text-emerald-700 flex items-center gap-1">
                        <CheckCircle2 className="w-4 h-4" /> SYNCHRONISED
                      </span>
                    )}
                    {syncState.overallStatus === 'PENDING_UPLOAD' && (
                      <span className="text-blue-700 flex items-center gap-1">
                        <RefreshCw className="w-4 h-4" /> PENDING UPLOAD
                      </span>
                    )}
                    {syncState.overallStatus === 'FAILED_SYNCHRONISATION' && (
                      <span className="text-red-700 flex items-center gap-1">
                        <AlertTriangle className="w-4 h-4" /> FAILED SYNC
                      </span>
                    )}
                    {syncState.overallStatus === 'OFFLINE' && (
                      <span className="text-amber-700 flex items-center gap-1">
                        <WifiOff className="w-4 h-4" /> OFFLINE QUEUED
                      </span>
                    )}
                  </div>
                </div>

                <div className="p-3 rounded-lg border border-slate-200 bg-slate-50">
                  <div className="text-[11px] font-semibold text-slate-500 uppercase">Pending Records</div>
                  <div className="mt-1 font-bold text-base text-slate-900">
                    {totalUnsynced}{' '}
                    <span className="text-xs font-normal text-slate-500">
                      ({syncState.pendingCount} pending, {syncState.failedCount} failed)
                    </span>
                  </div>
                </div>

                <div className="p-3 rounded-lg border border-slate-200 bg-slate-50">
                  <div className="text-[11px] font-semibold text-slate-500 uppercase">Last Successful Sync</div>
                  <div className="mt-1 font-bold text-xs text-slate-800">{formattedLastSync}</div>
                </div>
              </div>

              {/* Action Controls */}
              <div className="flex flex-wrap items-center justify-between gap-2 bg-slate-100 p-3 rounded-lg border border-slate-200">
                <div className="text-xs text-slate-600">
                  Every product, stock update, sale, receipt, customer, and staff change is saved immediately to durable IndexedDB before cloud upload.
                </div>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() => void handleCreateManualBackup()}
                    className="px-3 py-1.5 rounded-lg bg-white hover:bg-slate-50 text-slate-800 border border-slate-300 text-xs font-semibold transition"
                  >
                    Create Local Backup ({backups.length})
                  </button>
                  <button
                    type="button"
                    onClick={() => void handleRetrySynchronisation(false)}
                    disabled={isRetrying}
                    className="px-3 py-1.5 rounded-lg bg-blue-600 hover:bg-blue-700 text-white text-xs font-semibold flex items-center gap-1.5 transition disabled:opacity-50"
                  >
                    <RefreshCw className={`w-3.5 h-3.5 ${isRetrying ? 'animate-spin' : ''}`} />
                    <span>{isRetrying ? 'Synchronising...' : 'Retry Synchronisation Now'}</span>
                  </button>
                </div>
              </div>

              {/* Pending & Failed Synchronisation Queue */}
              <div>
                <h4 className="font-bold text-xs uppercase tracking-wider text-slate-500 mb-2">
                  Persistent Synchronisation Queue ({syncState.pendingItems.length} Unsynchronised)
                </h4>
                {syncState.pendingItems.length === 0 ? (
                  <div className="p-4 rounded-lg border border-emerald-200 bg-emerald-50 text-emerald-800 text-xs flex items-center gap-2">
                    <CheckCircle2 className="w-4 h-4 shrink-0" />
                    <span>All local IndexedDB records are synchronised with the cloud. Zero pending uploads.</span>
                  </div>
                ) : (
                  <div className="border border-slate-200 rounded-lg overflow-hidden max-h-52 overflow-y-auto">
                    <table className="w-full text-left border-collapse text-xs">
                      <thead className="bg-slate-100 text-slate-600 border-b border-slate-200">
                        <tr>
                          <th className="py-2 px-3">Table</th>
                          <th className="py-2 px-3">Record ID</th>
                          <th className="py-2 px-3">Operation</th>
                          <th className="py-2 px-3">Version</th>
                          <th className="py-2 px-3">Status</th>
                          <th className="py-2 px-3">Updated</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-100">
                        {syncState.pendingItems.slice(0, 50).map((item) => (
                          <tr key={item.queueId} className="hover:bg-slate-50">
                            <td className="py-1.5 px-3 font-medium text-slate-800">{item.tableName}</td>
                            <td className="py-1.5 px-3 font-mono text-slate-600">{item.recordId}</td>
                            <td className="py-1.5 px-3">{item.operation}</td>
                            <td className="py-1.5 px-3">v{item.version}</td>
                            <td className="py-1.5 px-3">
                              <span
                                className={`inline-block px-2 py-0.5 rounded text-[10px] font-bold ${
                                  item.status === 'FAILED_SYNC'
                                    ? 'bg-red-100 text-red-700'
                                    : 'bg-amber-100 text-amber-800'
                                }`}
                              >
                                {item.status}
                              </span>
                              {item.lastError && (
                                <div className="text-[10px] text-red-600 mt-0.5">{item.lastError}</div>
                              )}
                            </td>
                            <td className="py-1.5 px-3 text-slate-500">
                              {new Date(item.updatedAt).toLocaleTimeString()}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>

              {/* Conflict Audit Log */}
              {syncState.recentConflicts.length > 0 && (
                <div>
                  <h4 className="font-bold text-xs uppercase tracking-wider text-slate-500 mb-2">
                    Multi-Device Conflict Protection Audit Log ({syncState.recentConflicts.length})
                  </h4>
                  <div className="border border-slate-200 rounded-lg p-3 bg-slate-50 space-y-1.5 max-h-36 overflow-y-auto text-xs">
                    {syncState.recentConflicts.map((c) => (
                      <div key={c.id} className="text-slate-700 flex items-start justify-between gap-2">
                        <span>{c.details}</span>
                        <span className="text-[10px] font-mono text-slate-500 shrink-0">{c.resolution}</span>
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </div>
          </div>
        </div>
      )}
    </>
  );
};
