/**
 * ENTERPRISE ZERO-DATA-LOSS & OFFLINE-FIRST SYNCHRONISATION ENGINE
 * ============================================================================
 * Provides:
 * 1. Durable Local-First Storage using Browser IndexedDB (`pos_enterprise_offline_db_v1`)
 *    bypassing the 5MB `localStorage` limit that previously truncated/dropped `products`
 *    with base64 images.
 * 2. Persistent Synchronisation Queue (`sync_queue`) with deterministic idempotency keys,
 *    automatic retry with backoff, and per-record sync status (`PENDING_SYNC`, `SYNCED`, `FAILED_SYNC`).
 * 3. Multi-Device Version & Timestamp Conflict Detection (`mergeRemoteRecordsWithConflictProtection`)
 *    ensuring older or stale cloud pulls NEVER overwrite newer or `PENDING_SYNC` local records.
 * 4. Sales & Inventory Atomic Integrity tracking both receipt availability and inventory sync confirmation.
 * 5. Automatic Local Backups (`local_backups`) before any cloud restore, migration, or table replace.
 */

export type RecordSyncStatus = 'PENDING_SYNC' | 'SYNCING' | 'SYNCED' | 'FAILED_SYNC';

export interface DurableEntityRecord {
  key: string; // `${businessId}::${tableName}::${recordId}`
  businessId: string;
  storeId: string;
  tableName: string;
  recordId: string;
  operation: 'UPSERT' | 'DELETE';
  payload: Record<string, any>;
  version: number;
  updatedAt: string;
  updatedBy: string;
  syncStatus: RecordSyncStatus;
  retryCount: number;
  lastError?: string | null;
  lastSyncedAt?: string | null;
}

export interface SyncQueueEntry {
  queueId: string; // deterministic: `${businessId}::${tableName}::${recordId}`
  idempotencyKey: string;
  businessId: string;
  storeId: string;
  tableName: string;
  recordId: string;
  operation: 'UPSERT' | 'DELETE';
  payload: Record<string, any>;
  version: number;
  updatedAt: string;
  updatedBy: string;
  status: RecordSyncStatus;
  retryCount: number;
  lastError?: string | null;
  createdAt: string;
  lastAttemptAt?: string | null;
  syncedAt?: string | null;
}

export interface ConflictAuditEntry {
  id: string;
  businessId: string;
  tableName: string;
  recordId: string;
  localVersion: number;
  remoteVersion: number;
  localUpdatedAt: string;
  remoteUpdatedAt: string;
  resolution: 'KEPT_LOCAL_PENDING' | 'KEPT_LOCAL_NEWER' | 'ACCEPTED_REMOTE_NEWER';
  details: string;
  detectedAt: string;
}

export interface LocalDatabaseBackup {
  backupId: string;
  businessId: string;
  reason: string;
  createdAt: string;
  recordCount: number;
  tables: Record<string, any[]>;
}

export interface SyncDashboardState {
  isOnline: boolean;
  isSyncing: boolean;
  overallStatus: 'SYNCHRONISED' | 'PENDING_UPLOAD' | 'FAILED_SYNCHRONISATION' | 'OFFLINE';
  pendingCount: number;
  failedCount: number;
  syncedCount: number;
  lastSyncedAt: string | null;
  lastError: string | null;
  pendingItems: SyncQueueEntry[];
  recentConflicts: ConflictAuditEntry[];
  backupCount: number;
}

const IDB_NAME = 'pos_enterprise_offline_db_v1';
const IDB_VERSION = 1;

const STORE_TABLE_SNAPSHOTS = 'table_snapshots';
const STORE_ENTITY_RECORDS = 'entity_records';
const STORE_SYNC_QUEUE = 'sync_queue';
const STORE_RECEIPTS = 'receipts_store';
const STORE_BACKUPS = 'local_backups';
const STORE_CONFLICTS = 'conflict_logs';
const STORE_META = 'sync_meta';

// Primary key column lookup per table
const TABLE_PK_MAP: Record<string, string> = {
  products: 'id',
  store_products: 'id',
  orders: 'id',
  order_items: 'id',
  customers: 'id',
  suppliers: 'id',
  expenses: 'id',
  staff: 'id',
  payroll_entries: 'id',
  stores: 'id',
  businesses: 'id',
  transactions: 'id',
  ledger_entries: 'id',
  accounts: 'id',
  purchase_orders: 'id',
  purchase_order_items: 'id',
  stock_transfers: 'id',
  stock_takes: 'id',
  laybys: 'id',
  layby_installments: 'id',
  cash_ups: 'id',
  audit_logs: 'id',
  settings: 'key',
};

// Durable backing cache (synchronized with Browser IndexedDB; also serves as persistent hardware disk in Node test harness)
interface DurableHardwareDisk {
  tableSnapshots: Map<string, { tableName: string; rows: any[]; updatedAt: string }>;
  entityRecords: Map<string, DurableEntityRecord>;
  syncQueue: Map<string, SyncQueueEntry>;
  receipts: Map<string, any>;
  backups: Map<string, LocalDatabaseBackup>;
  conflicts: Map<string, ConflictAuditEntry>;
  meta: Map<string, any>;
  knownProductImages: Map<string, string>;
}

// Persistent hardware store that survives simulated page refreshes / cold restarts in tests and mirrors real IndexedDB in browsers
const persistentHardwareDisk: DurableHardwareDisk = {
  tableSnapshots: new Map(),
  entityRecords: new Map(),
  syncQueue: new Map(),
  receipts: new Map(),
  backups: new Map(),
  conflicts: new Map(),
  meta: new Map(),
  knownProductImages: new Map(),
};

// Active runtime memory state (hydrated from IndexedDB / persistentHardwareDisk)
let runtimeTableSnapshots = new Map<string, { tableName: string; rows: any[]; updatedAt: string }>();
let runtimeEntityRecords = new Map<string, DurableEntityRecord>();
let runtimeSyncQueue = new Map<string, SyncQueueEntry>();
let runtimeReceipts = new Map<string, any>();
let runtimeBackups = new Map<string, LocalDatabaseBackup>();
let runtimeConflicts = new Map<string, ConflictAuditEntry>();
let runtimeMeta = new Map<string, any>();
let runtimeKnownProductImages = new Map<string, string>();

let idbInstancePromise: Promise<IDBDatabase | null> | null = null;
let initEnginePromise: Promise<void> | null = null;
let isEngineInitialized = false;
let isCurrentlySyncing = false;
let simulatedOfflineMode = false;
let simulatedFirestoreFailureMode = false;
const processedSaleOrderIds = new Set<string>();
const KNOWN_PRODUCT_IMAGES_META_KEY = 'known_product_images_v1';
let persistKnownImagesTimer: any = null;
const runtimeExplicitZeroStockKeys = new Set<string>();

/**
 * Strictly parse a stock quantity. Returns a non-negative integer ONLY when an explicit
 * finite numeric value was supplied (including explicit 0 / "0"); returns null for
 * undefined, null, empty strings, whitespace, or NaN so callers NEVER silently coerce
 * empty/missing fields into 0.
 */
export function parseExplicitStockQuantity(val: unknown): number | null {
  if (val === undefined || val === null) return null;
  if (typeof val === 'string') {
    const trimmed = val.trim();
    if (trimmed === '') return null;
    const parsed = Number(trimmed);
    if (!Number.isFinite(parsed) || parsed < 0) return null;
    return Math.floor(parsed);
  }
  if (typeof val === 'number') {
    if (!Number.isFinite(val) || val < 0) return null;
    return Math.floor(val);
  }
  return null;
}

export function markExplicitZeroStockMutation(
  businessId: string | undefined | null,
  tableName: string,
  recordId: string | number | undefined | null
): void {
  if (recordId === undefined || recordId === null) return;
  const key = buildEntityKey(String(businessId || 'GLOBAL').trim() || 'GLOBAL', tableName, recordId);
  runtimeExplicitZeroStockKeys.add(key);
}

export function clearExplicitZeroStockMutation(
  businessId: string | undefined | null,
  tableName: string,
  recordId: string | number | undefined | null
): void {
  if (recordId === undefined || recordId === null) return;
  const key = buildEntityKey(String(businessId || 'GLOBAL').trim() || 'GLOBAL', tableName, recordId);
  runtimeExplicitZeroStockKeys.delete(key);
}

export function hasExplicitZeroStockMutation(
  businessId: string | undefined | null,
  tableName: string,
  recordId: string | number | undefined | null
): boolean {
  if (recordId === undefined || recordId === null) return false;
  const cleanBiz = String(businessId || 'GLOBAL').trim() || 'GLOBAL';
  const key = buildEntityKey(cleanBiz, tableName, recordId);
  if (runtimeExplicitZeroStockKeys.has(key)) return true;
  const ent = runtimeEntityRecords.get(key) || persistentHardwareDisk.entityRecords.get(key);
  if (ent && ent.payload?._explicit_zero_stock === true && parseExplicitStockQuantity(ent.payload?.stock) === 0) {
    return true;
  }
  const q = runtimeSyncQueue.get(key) || persistentHardwareDisk.syncQueue.get(key);
  if (q && q.payload?._explicit_zero_stock === true && parseExplicitStockQuantity(q.payload?.stock) === 0) {
    return true;
  }
  return false;
}

/**
 * Never silently replace an existing positive stock quantity with zero or an empty/missing value.
 * Only permits transitioning existingStock (> 0) -> 0 when an explicit zero-stock mutation was recorded.
 */
export function resolveProtectedStockQuantity(params: {
  businessId?: string | null;
  tableName: 'products' | 'store_products';
  recordId: string | number;
  incomingStock: unknown;
  existingStock?: unknown;
  allowExplicitZero?: boolean;
}): number {
  const incoming = parseExplicitStockQuantity(params.incomingStock);
  const existing = parseExplicitStockQuantity(params.existingStock);

  if (incoming === null) {
    return existing !== null ? existing : 0;
  }

  if (incoming === 0 && existing !== null && existing > 0) {
    const explicitlyAuthorized =
      Boolean(params.allowExplicitZero) ||
      hasExplicitZeroStockMutation(params.businessId, params.tableName, params.recordId);
    if (!explicitlyAuthorized) {
      return existing;
    }
  }

  return incoming;
}

export function isValidProductImageUrl(val: unknown): val is string {
  if (typeof val !== 'string') return false;
  const trimmed = val.trim();
  return trimmed.length > 0 && trimmed !== '__IDB_IMAGE__';
}

function schedulePersistKnownImagesToIdb(): void {
  const snapshotObj = Object.fromEntries(runtimeKnownProductImages.entries());
  runtimeMeta.set(KNOWN_PRODUCT_IMAGES_META_KEY, snapshotObj);
  persistentHardwareDisk.meta.set(KNOWN_PRODUCT_IMAGES_META_KEY, deepClone(snapshotObj));
  if (persistKnownImagesTimer) clearTimeout(persistKnownImagesTimer);
  persistKnownImagesTimer = setTimeout(() => {
    void idbPut(STORE_META, { key: KNOWN_PRODUCT_IMAGES_META_KEY, value: snapshotObj });
  }, 50);
}

export function recordKnownProductImage(
  businessId: string | undefined | null,
  productId: string | number | undefined | null,
  imageUrl: unknown
): void {
  if (productId === undefined || productId === null || !isValidProductImageUrl(imageUrl)) return;
  const cleanId = String(productId).trim();
  if (!cleanId) return;
  const cleanBiz = String(businessId || 'GLOBAL').trim() || 'GLOBAL';
  const cleanImg = imageUrl.trim();
  const bizKey = `${cleanBiz}::${cleanId}`;
  const globalKey = `GLOBAL::${cleanId}`;
  const prev = runtimeKnownProductImages.get(bizKey);
  runtimeKnownProductImages.set(bizKey, cleanImg);
  runtimeKnownProductImages.set(globalKey, cleanImg);
  persistentHardwareDisk.knownProductImages.set(bizKey, cleanImg);
  persistentHardwareDisk.knownProductImages.set(globalKey, cleanImg);
  if (prev !== cleanImg) {
    schedulePersistKnownImagesToIdb();
  }
}

export function resolveKnownProductImage(
  businessId: string | undefined | null,
  productId: string | number | undefined | null,
  candidateUrl?: unknown
): string {
  if (isValidProductImageUrl(candidateUrl)) {
    recordKnownProductImage(businessId, productId, candidateUrl);
    return candidateUrl.trim();
  }
  if (productId === undefined || productId === null) return '';
  const cleanId = String(productId).trim();
  if (!cleanId) return '';
  const cleanBiz = String(businessId || 'GLOBAL').trim() || 'GLOBAL';
  const bizKey = `${cleanBiz}::${cleanId}`;
  const globalKey = `GLOBAL::${cleanId}`;

  const fromRuntime =
    runtimeKnownProductImages.get(bizKey) ||
    persistentHardwareDisk.knownProductImages.get(bizKey) ||
    runtimeKnownProductImages.get(globalKey) ||
    persistentHardwareDisk.knownProductImages.get(globalKey);
  if (isValidProductImageUrl(fromRuntime)) {
    return fromRuntime;
  }

  const entityKey = buildEntityKey(cleanBiz, 'products', cleanId);
  const entity = runtimeEntityRecords.get(entityKey) || persistentHardwareDisk.entityRecords.get(entityKey);
  if (entity && isValidProductImageUrl(entity.payload?.imageUrl)) {
    recordKnownProductImage(cleanBiz, cleanId, entity.payload.imageUrl);
    return entity.payload.imageUrl.trim();
  }

  const prodSnap = runtimeTableSnapshots.get('products') || persistentHardwareDisk.tableSnapshots.get('products');
  if (prodSnap && Array.isArray(prodSnap.rows)) {
    const matched = prodSnap.rows.find(
      (r: any) =>
        r &&
        String(r.id) === cleanId &&
        (!r.business_id || cleanBiz === 'GLOBAL' || String(r.business_id) === cleanBiz) &&
        isValidProductImageUrl(r.imageUrl)
    );
    if (matched && isValidProductImageUrl(matched.imageUrl)) {
      recordKnownProductImage(matched.business_id || cleanBiz, cleanId, matched.imageUrl);
      return matched.imageUrl.trim();
    }
  }

  return '';
}

type SyncListener = (state: SyncDashboardState) => void;
const dashboardListeners = new Set<SyncListener>();

// Custom cloud upload handler registered by firebase.ts
type CloudQueueProcessor = (entry: SyncQueueEntry) => Promise<{ success: boolean; error?: string }>;
let cloudQueueProcessor: CloudQueueProcessor | null = null;

export function registerCloudQueueProcessor(processor: CloudQueueProcessor): void {
  cloudQueueProcessor = processor;
}

export function setSimulatedOfflineMode(offline: boolean): void {
  simulatedOfflineMode = offline;
  notifyDashboardListeners();
}

export function isEffectiveOnline(): boolean {
  if (simulatedOfflineMode) return false;
  if (typeof navigator !== 'undefined' && typeof navigator.onLine === 'boolean') {
    return navigator.onLine;
  }
  return true;
}

export function setSimulatedFirestoreFailureMode(fail: boolean): void {
  simulatedFirestoreFailureMode = fail;
}

export function isSimulatedFirestoreFailureMode(): boolean {
  return simulatedFirestoreFailureMode;
}

/**
 * Open or return the browser IndexedDB database instance.
 */
function openBrowserIndexedDB(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === 'undefined') {
    return Promise.resolve(null);
  }
  if (idbInstancePromise) return idbInstancePromise;

  idbInstancePromise = new Promise((resolve) => {
    try {
      const request = indexedDB.open(IDB_NAME, IDB_VERSION);
      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains(STORE_TABLE_SNAPSHOTS)) {
          db.createObjectStore(STORE_TABLE_SNAPSHOTS, { keyPath: 'tableName' });
        }
        if (!db.objectStoreNames.contains(STORE_ENTITY_RECORDS)) {
          const store = db.createObjectStore(STORE_ENTITY_RECORDS, { keyPath: 'key' });
          store.createIndex('by_business', 'businessId', { unique: false });
          store.createIndex('by_table', 'tableName', { unique: false });
        }
        if (!db.objectStoreNames.contains(STORE_SYNC_QUEUE)) {
          const store = db.createObjectStore(STORE_SYNC_QUEUE, { keyPath: 'queueId' });
          store.createIndex('by_business', 'businessId', { unique: false });
          store.createIndex('by_status', 'status', { unique: false });
        }
        if (!db.objectStoreNames.contains(STORE_RECEIPTS)) {
          db.createObjectStore(STORE_RECEIPTS, { keyPath: 'id' });
        }
        if (!db.objectStoreNames.contains(STORE_BACKUPS)) {
          db.createObjectStore(STORE_BACKUPS, { keyPath: 'backupId' });
        }
        if (!db.objectStoreNames.contains(STORE_CONFLICTS)) {
          db.createObjectStore(STORE_CONFLICTS, { keyPath: 'id' });
        }
        if (!db.objectStoreNames.contains(STORE_META)) {
          db.createObjectStore(STORE_META, { keyPath: 'key' });
        }
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => {
        console.warn('[OfflineSyncEngine] IndexedDB open warning:', request.error);
        resolve(null);
      };
    } catch (err) {
      console.warn('[OfflineSyncEngine] IndexedDB unavailable:', err);
      resolve(null);
    }
  });

  return idbInstancePromise;
}

async function idbPut(storeName: string, value: any): Promise<void> {
  const db = await openBrowserIndexedDB();
  if (!db) return;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(storeName, 'readwrite');
      tx.objectStore(storeName).put(value);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    } catch {
      resolve();
    }
  });
}

async function idbGetAll<T = any>(storeName: string): Promise<T[]> {
  const db = await openBrowserIndexedDB();
  if (!db) return [];
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(storeName, 'readonly');
      const req = tx.objectStore(storeName).getAll();
      req.onsuccess = () => resolve(Array.isArray(req.result) ? req.result : []);
      req.onerror = () => resolve([]);
    } catch {
      resolve([]);
    }
  });
}

function deepClone<T>(val: T): T {
  if (val === null || val === undefined) return val;
  try {
    return JSON.parse(JSON.stringify(val));
  } catch {
    return val;
  }
}

export function getPrimaryKeyField(tableName: string): string {
  return TABLE_PK_MAP[tableName] || 'id';
}

export function buildEntityKey(businessId: string, tableName: string, recordId: string | number): string {
  const cleanBiz = String(businessId || 'GLOBAL').trim() || 'GLOBAL';
  return `${cleanBiz}::${tableName}::${String(recordId)}`;
}

/**
 * Initialize and hydrate the offline sync engine from durable IndexedDB storage.
 */
export async function initOfflineSyncEngine(): Promise<void> {
  if (isEngineInitialized) return;
  if (initEnginePromise) return initEnginePromise;

  initEnginePromise = (async () => {
    try {
      const db = await openBrowserIndexedDB();
      if (db) {
        const [snapshots, entities, queue, receipts, backups, conflicts, metaList] = await Promise.all([
          idbGetAll<{ tableName: string; rows: any[]; updatedAt: string }>(STORE_TABLE_SNAPSHOTS),
          idbGetAll<DurableEntityRecord>(STORE_ENTITY_RECORDS),
          idbGetAll<SyncQueueEntry>(STORE_SYNC_QUEUE),
          idbGetAll<any>(STORE_RECEIPTS),
          idbGetAll<LocalDatabaseBackup>(STORE_BACKUPS),
          idbGetAll<ConflictAuditEntry>(STORE_CONFLICTS),
          idbGetAll<{ key: string; value: any }>(STORE_META),
        ]);

        metaList.forEach((m) => {
          if (m && m.key) {
            runtimeMeta.set(m.key, m.value);
            persistentHardwareDisk.meta.set(m.key, deepClone(m.value));
            if (m.key === KNOWN_PRODUCT_IMAGES_META_KEY && m.value && typeof m.value === 'object') {
              for (const [imgKey, imgVal] of Object.entries(m.value)) {
                if (isValidProductImageUrl(imgVal)) {
                  runtimeKnownProductImages.set(imgKey, imgVal);
                  persistentHardwareDisk.knownProductImages.set(imgKey, imgVal);
                }
              }
            }
          }
        });

        entities.forEach((e) => {
          if (e && e.key) {
            if (e.tableName === 'products' && e.payload) {
              if (isValidProductImageUrl(e.payload.imageUrl)) {
                recordKnownProductImage(e.businessId || e.payload.business_id, e.recordId, e.payload.imageUrl);
              } else {
                const rescued = resolveKnownProductImage(e.businessId || e.payload.business_id, e.recordId, e.payload.imageUrl);
                if (rescued) e.payload.imageUrl = rescued;
              }
            }
            runtimeEntityRecords.set(e.key, e);
            persistentHardwareDisk.entityRecords.set(e.key, deepClone(e));
          }
        });

        snapshots.forEach((s) => {
          if (s && s.tableName) {
            if (s.tableName === 'products' && Array.isArray(s.rows)) {
              s.rows = s.rows.map((r: any) => {
                if (!r || typeof r !== 'object') return r;
                if (isValidProductImageUrl(r.imageUrl)) {
                  recordKnownProductImage(r.business_id, r.id, r.imageUrl);
                  return r;
                }
                const rescued = resolveKnownProductImage(r.business_id, r.id, r.imageUrl);
                return { ...r, imageUrl: rescued };
              });
            }
            runtimeTableSnapshots.set(s.tableName, s);
            persistentHardwareDisk.tableSnapshots.set(s.tableName, deepClone(s));
          }
        });

        queue.forEach((q) => {
          if (q && q.queueId) {
            if (q.tableName === 'products' && q.payload && !isValidProductImageUrl(q.payload.imageUrl)) {
              const rescued = resolveKnownProductImage(q.businessId || q.payload.business_id, q.recordId, q.payload.imageUrl);
              if (rescued) q.payload.imageUrl = rescued;
            }
            // Recover any interrupted SYNCING items back to PENDING_SYNC on page load
            const recovered: SyncQueueEntry =
              q.status === 'SYNCING' ? { ...q, status: 'PENDING_SYNC' } : q;
            runtimeSyncQueue.set(recovered.queueId, recovered);
            persistentHardwareDisk.syncQueue.set(recovered.queueId, deepClone(recovered));
          }
        });
        receipts.forEach((r) => {
          if (r && r.id) {
            runtimeReceipts.set(String(r.id), r);
            persistentHardwareDisk.receipts.set(String(r.id), deepClone(r));
          }
        });
        backups.forEach((b) => {
          if (b && b.backupId) {
            runtimeBackups.set(b.backupId, b);
            persistentHardwareDisk.backups.set(b.backupId, deepClone(b));
          }
        });
        conflicts.forEach((c) => {
          if (c && c.id) {
            runtimeConflicts.set(c.id, c);
            persistentHardwareDisk.conflicts.set(c.id, deepClone(c));
          }
        });
      } else {
        // Hydrate from persistentHardwareDisk (for Node/Vitest/TSX environments)
        persistentHardwareDisk.knownProductImages.forEach((v, k) => runtimeKnownProductImages.set(k, v));
        persistentHardwareDisk.tableSnapshots.forEach((v, k) => {
          const cloned = deepClone(v);
          if (k === 'products' && Array.isArray(cloned?.rows)) {
            cloned.rows = cloned.rows.map((r: any) => {
              if (!r || typeof r !== 'object') return r;
              const img = resolveKnownProductImage(r.business_id, r.id, r.imageUrl);
              return { ...r, imageUrl: img };
            });
          }
          runtimeTableSnapshots.set(k, cloned);
        });
        persistentHardwareDisk.entityRecords.forEach((v, k) => runtimeEntityRecords.set(k, deepClone(v)));
        persistentHardwareDisk.syncQueue.forEach((v, k) => {
          const recovered = v.status === 'SYNCING' ? { ...v, status: 'PENDING_SYNC' as RecordSyncStatus } : v;
          runtimeSyncQueue.set(k, deepClone(recovered));
        });
        persistentHardwareDisk.receipts.forEach((v, k) => runtimeReceipts.set(k, deepClone(v)));
        persistentHardwareDisk.backups.forEach((v, k) => runtimeBackups.set(k, deepClone(v)));
        persistentHardwareDisk.conflicts.forEach((v, k) => runtimeConflicts.set(k, deepClone(v)));
        persistentHardwareDisk.meta.forEach((v, k) => runtimeMeta.set(k, deepClone(v)));
      }

      isEngineInitialized = true;
      notifyDashboardListeners();
    } finally {
      initEnginePromise = null;
    }
  })();

  return initEnginePromise;
}

/**
 * Save full table snapshots to IndexedDB immediately (no 5MB localStorage limit).
 * Guarantees that compact localStorage placeholders ('__IDB_IMAGE__') never overwrite
 * durable product images stored in IndexedDB.
 */
export async function saveTableSnapshotsToIndexedDB(
  tablesData: Record<string, any[]>,
  options?: { allowEmptyOverwrite?: boolean }
): Promise<void> {
  if (typeof indexedDB !== 'undefined' && !isEngineInitialized) {
    await initOfflineSyncEngine();
  }

  const now = new Date().toISOString();
  const entries = Object.entries(tablesData);
  const allowEmpty = Boolean(options?.allowEmptyOverwrite);

  for (const [tableName, rows] of entries) {
    if (!Array.isArray(rows)) continue;

    if (rows.length === 0 && !allowEmpty) {
      const existingSnap =
        runtimeTableSnapshots.get(tableName) ||
        persistentHardwareDisk.tableSnapshots.get(tableName);
      if (existingSnap && Array.isArray(existingSnap.rows) && existingSnap.rows.length > 0) {
        const pkField = getPrimaryKeyField(tableName);
        const allExplicitlyDeleted = existingSnap.rows.every((er: any) => {
          if (!er || er[pkField] === undefined || er[pkField] === null) return true;
          const biz = String(er.business_id || 'GLOBAL').trim() || 'GLOBAL';
          const key = buildEntityKey(biz, tableName, er[pkField]);
          const ent = runtimeEntityRecords.get(key) || persistentHardwareDisk.entityRecords.get(key);
          return ent?.operation === 'DELETE';
        });
        if (!allExplicitlyDeleted) {
          continue;
        }
      }
    }

    let clonedRows = deepClone(rows);

    if (tableName === 'products' || tableName === 'store_products') {
      const existingSnap =
        runtimeTableSnapshots.get(tableName) ||
        persistentHardwareDisk.tableSnapshots.get(tableName);
      const existingByKey = new Map<string, any>();
      if (existingSnap && Array.isArray(existingSnap.rows)) {
        for (const er of existingSnap.rows) {
          if (!er || er.id === undefined || er.id === null) continue;
          const eBiz = String(er.business_id || 'GLOBAL').trim() || 'GLOBAL';
          existingByKey.set(`${eBiz}::${String(er.id)}`, er);
        }
      }

      clonedRows = clonedRows.map((r: any) => {
        if (!r || typeof r !== 'object') return r;
        const rBiz = String(r.business_id || 'GLOBAL').trim() || 'GLOBAL';
        const existingRow = r.id !== undefined && r.id !== null ? existingByKey.get(`${rBiz}::${String(r.id)}`) : undefined;
        const protectedRow = { ...r };

        if (existingRow) {
          const existingStock = parseExplicitStockQuantity(existingRow.stock);
          const incomingStock = parseExplicitStockQuantity(protectedRow.stock);
          if (incomingStock === null && existingStock !== null) {
            protectedRow.stock = existingStock;
          } else if (
            incomingStock === 0 &&
            existingStock !== null &&
            existingStock > 0 &&
            protectedRow.is_service !== 1 &&
            !hasExplicitZeroStockMutation(rBiz, tableName, protectedRow.id)
          ) {
            protectedRow.stock = existingStock;
          }
        }

        if (tableName === 'products') {
          if (isValidProductImageUrl(protectedRow.imageUrl)) {
            recordKnownProductImage(protectedRow.business_id, protectedRow.id, protectedRow.imageUrl);
          } else {
            protectedRow.imageUrl = resolveKnownProductImage(
              protectedRow.business_id,
              protectedRow.id,
              protectedRow.imageUrl
            );
          }
        }
        return protectedRow;
      });
    }

    const record = { tableName, rows: clonedRows, updatedAt: now };
    runtimeTableSnapshots.set(tableName, record);
    persistentHardwareDisk.tableSnapshots.set(tableName, deepClone(record));
    void idbPut(STORE_TABLE_SNAPSHOTS, record);
  }
}

/**
 * Load all table snapshots from IndexedDB (merging any individual entity_records that are newer or PENDING_SYNC).
 */
export async function loadTableSnapshotsFromIndexedDB(
  tableNames: string[]
): Promise<Record<string, any[]>> {
  await initOfflineSyncEngine();
  const result: Record<string, any[]> = {};

  for (const tableName of tableNames) {
    const snap = runtimeTableSnapshots.get(tableName) || persistentHardwareDisk.tableSnapshots.get(tableName);
    const baseRows: any[] = snap && Array.isArray(snap.rows) ? deepClone(snap.rows) : [];
    const pkField = getPrimaryKeyField(tableName);

    // Overlay any individual entity_records for this table that were written or updated
    const rowMap = new Map<string, any>();
    for (const row of baseRows) {
      if (row && row[pkField] !== undefined && row[pkField] !== null) {
        const biz = String(row.business_id || 'GLOBAL');
        if (tableName === 'products') {
          row.imageUrl = resolveKnownProductImage(biz, row[pkField], row.imageUrl);
        }
        rowMap.set(`${biz}::${String(row[pkField])}`, row);
      }
    }

    runtimeEntityRecords.forEach((entity) => {
      if (entity.tableName !== tableName) return;
      const mapKey = `${entity.businessId || 'GLOBAL'}::${entity.recordId}`;
      if (entity.operation === 'DELETE') {
        rowMap.delete(mapKey);
        return;
      }
      const existing = rowMap.get(mapKey);
      const entityPayload = deepClone(entity.payload);
      if (tableName === 'products' && entityPayload) {
        entityPayload.imageUrl = resolveKnownProductImage(
          entity.businessId || entityPayload.business_id,
          entity.recordId,
          isValidProductImageUrl(entityPayload.imageUrl) ? entityPayload.imageUrl : existing?.imageUrl
        );
      }

      if (!existing) {
        rowMap.set(mapKey, {
          ...entityPayload,
          sync_status: entity.syncStatus,
          version: entity.version,
          updated_at: entity.updatedAt,
          updated_by: entity.updatedBy,
        });
      } else {
        const existingVersion = Number(existing.version || 0);
        const existingTime = existing.updated_at ? new Date(existing.updated_at).getTime() : 0;
        const entityTime = entity.updatedAt ? new Date(entity.updatedAt).getTime() : 0;
        if (
          entity.syncStatus === 'PENDING_SYNC' ||
          entity.version >= existingVersion ||
          entityTime >= existingTime
        ) {
          rowMap.set(mapKey, {
            ...existing,
            ...entityPayload,
            sync_status: entity.syncStatus,
            version: entity.version,
            updated_at: entity.updatedAt,
            updated_by: entity.updatedBy,
          });
        } else if (
          tableName === 'products' &&
          !isValidProductImageUrl(existing.imageUrl) &&
          isValidProductImageUrl(entityPayload?.imageUrl)
        ) {
          rowMap.set(mapKey, {
            ...existing,
            imageUrl: entityPayload.imageUrl,
          });
        }
      }
    });

    if (rowMap.size > 0) {
      result[tableName] = Array.from(rowMap.values());
    } else if (baseRows.length > 0) {
      result[tableName] = baseRows;
    }
  }

  return result;
}

/**
 * Synchronous getter for table snapshots already hydrated in memory / IndexedDB mirror.
 */
export function getHydratedTableSnapshotsSync(tableNames: string[]): Record<string, any[]> {
  const result: Record<string, any[]> = {};
  for (const tableName of tableNames) {
    const snap = runtimeTableSnapshots.get(tableName) || persistentHardwareDisk.tableSnapshots.get(tableName);
    const baseRows: any[] = snap && Array.isArray(snap.rows) ? deepClone(snap.rows) : [];
    const pkField = getPrimaryKeyField(tableName);

    const rowMap = new Map<string, any>();
    for (const row of baseRows) {
      if (row && row[pkField] !== undefined && row[pkField] !== null) {
        const biz = String(row.business_id || 'GLOBAL');
        if (tableName === 'products') {
          row.imageUrl = resolveKnownProductImage(biz, row[pkField], row.imageUrl);
        }
        rowMap.set(`${biz}::${String(row[pkField])}`, row);
      }
    }

    runtimeEntityRecords.forEach((entity) => {
      if (entity.tableName !== tableName) return;
      const mapKey = `${entity.businessId || 'GLOBAL'}::${entity.recordId}`;
      if (entity.operation === 'DELETE') {
        rowMap.delete(mapKey);
        return;
      }
      const existing = rowMap.get(mapKey);
      const entityPayload = deepClone(entity.payload);
      if (tableName === 'products' && entityPayload) {
        entityPayload.imageUrl = resolveKnownProductImage(
          entity.businessId || entityPayload.business_id,
          entity.recordId,
          isValidProductImageUrl(entityPayload.imageUrl) ? entityPayload.imageUrl : existing?.imageUrl
        );
      }

      if (!existing) {
        rowMap.set(mapKey, {
          ...entityPayload,
          sync_status: entity.syncStatus,
          version: entity.version,
          updated_at: entity.updatedAt,
          updated_by: entity.updatedBy,
        });
      } else {
        const existingVersion = Number(existing.version || 0);
        if (entity.syncStatus === 'PENDING_SYNC' || entity.version >= existingVersion) {
          rowMap.set(mapKey, {
            ...existing,
            ...entityPayload,
            sync_status: entity.syncStatus,
            version: entity.version,
            updated_at: entity.updatedAt,
            updated_by: entity.updatedBy,
          });
        } else if (
          tableName === 'products' &&
          !isValidProductImageUrl(existing.imageUrl) &&
          isValidProductImageUrl(entityPayload?.imageUrl)
        ) {
          rowMap.set(mapKey, {
            ...existing,
            imageUrl: entityPayload.imageUrl,
          });
        }
      }
    });

    if (rowMap.size > 0) {
      result[tableName] = Array.from(rowMap.values());
    } else if (baseRows.length > 0) {
      result[tableName] = baseRows;
    }
  }
  return result;
}

/**
 * Enqueue a local record creation, modification, or deletion immediately into IndexedDB.
 * Marks the record as PENDING_SYNC, increments its version, stamps updated_at,
 * and adds/updates its deterministic entry in the persistent synchronisation queue.
 */
export function enqueueRecordMutation(params: {
  businessId: string;
  storeId?: string;
  tableName: string;
  recordId: string | number;
  operation: 'UPSERT' | 'DELETE';
  payload: Record<string, any>;
  updatedBy?: string;
  explicitZeroStock?: boolean;
}): DurableEntityRecord {
  const cleanBiz = String(params.businessId || params.payload?.business_id || 'GLOBAL').trim() || 'GLOBAL';
  const cleanStore = String(params.storeId || params.payload?.store_id || 'MAIN').trim() || 'MAIN';
  const cleanRecordId = String(params.recordId);
  const key = buildEntityKey(cleanBiz, params.tableName, cleanRecordId);
  const now = new Date().toISOString();
  const existing = runtimeEntityRecords.get(key) || persistentHardwareDisk.entityRecords.get(key);

  const nextVersion = Math.max(
    (existing?.version || 0) + 1,
    Number(params.payload?.version || 0) || 1
  );
  const actor =
    params.updatedBy ||
    params.payload?.updated_by ||
    (typeof localStorage !== 'undefined' ? localStorage.getItem('logged_in_user_email') : null) ||
    'pos_operator';

  const enrichedPayload: Record<string, any> = {
    ...deepClone(params.payload),
    business_id: params.payload?.business_id || cleanBiz,
    sync_status: 'PENDING_SYNC',
    version: nextVersion,
    updated_at: now,
    updated_by: actor,
  };

  if ((params.tableName === 'products' || params.tableName === 'store_products') && params.operation !== 'DELETE') {
    const snapForTable = runtimeTableSnapshots.get(params.tableName) || persistentHardwareDisk.tableSnapshots.get(params.tableName);
    const snapMatch = snapForTable && Array.isArray(snapForTable.rows)
      ? snapForTable.rows.find(
          (r: any) =>
            r &&
            String(r.id) === cleanRecordId &&
            (!r.business_id || String(r.business_id) === cleanBiz)
        )
      : undefined;
    const existingStock =
      parseExplicitStockQuantity(existing?.payload?.stock) ??
      parseExplicitStockQuantity(snapMatch?.stock);
    const incomingStock = parseExplicitStockQuantity(enrichedPayload.stock);

    if (incomingStock === null) {
      if (existingStock !== null) {
        enrichedPayload.stock = existingStock;
      }
    } else if (incomingStock > 0) {
      clearExplicitZeroStockMutation(cleanBiz, params.tableName, cleanRecordId);
      delete enrichedPayload._explicit_zero_stock;
    } else if (incomingStock === 0) {
      if (params.explicitZeroStock) {
        markExplicitZeroStockMutation(cleanBiz, params.tableName, cleanRecordId);
        enrichedPayload._explicit_zero_stock = true;
      } else if (
        existingStock !== null &&
        existingStock > 0 &&
        enrichedPayload.is_service !== 1 &&
        !hasExplicitZeroStockMutation(cleanBiz, params.tableName, cleanRecordId)
      ) {
        enrichedPayload.stock = existingStock;
      }
    }
  }

  if (params.tableName === 'products') {
    if (isValidProductImageUrl(enrichedPayload.imageUrl)) {
      recordKnownProductImage(cleanBiz, cleanRecordId, enrichedPayload.imageUrl);
    } else {
      enrichedPayload.imageUrl = resolveKnownProductImage(
        cleanBiz,
        cleanRecordId,
        existing?.payload?.imageUrl
      );
    }
  }

  const entityRecord: DurableEntityRecord = {
    key,
    businessId: cleanBiz,
    storeId: cleanStore,
    tableName: params.tableName,
    recordId: cleanRecordId,
    operation: params.operation,
    payload: enrichedPayload,
    version: nextVersion,
    updatedAt: now,
    updatedBy: actor,
    syncStatus: 'PENDING_SYNC',
    retryCount: 0,
    lastError: null,
    lastSyncedAt: existing?.lastSyncedAt || null,
  };

  runtimeEntityRecords.set(key, entityRecord);
  persistentHardwareDisk.entityRecords.set(key, deepClone(entityRecord));
  void idbPut(STORE_ENTITY_RECORDS, entityRecord);

  // Also update the table_snapshots row immediately so IndexedDB table snapshot stays 100% current
  const pkField = getPrimaryKeyField(params.tableName);
  const currentSnap = runtimeTableSnapshots.get(params.tableName) || persistentHardwareDisk.tableSnapshots.get(params.tableName);
  const currentRows: any[] = currentSnap && Array.isArray(currentSnap.rows) ? [...currentSnap.rows] : [];
  const matchIdx = currentRows.findIndex(
    (r) =>
      r &&
      String(r[pkField]) === cleanRecordId &&
      (!r.business_id || String(r.business_id) === cleanBiz)
  );
  if (params.operation === 'DELETE') {
    if (matchIdx >= 0) currentRows.splice(matchIdx, 1);
  } else if (matchIdx >= 0) {
    currentRows[matchIdx] = { ...currentRows[matchIdx], ...enrichedPayload };
  } else {
    currentRows.push(enrichedPayload);
  }
  const updatedSnap = { tableName: params.tableName, rows: currentRows, updatedAt: now };
  runtimeTableSnapshots.set(params.tableName, updatedSnap);
  persistentHardwareDisk.tableSnapshots.set(params.tableName, deepClone(updatedSnap));
  void idbPut(STORE_TABLE_SNAPSHOTS, updatedSnap);

  // Add/update deterministic entry in persistent sync_queue
  const existingQueue = runtimeSyncQueue.get(key);
  const queueEntry: SyncQueueEntry = {
    queueId: key,
    idempotencyKey: `${key}::v${nextVersion}`,
    businessId: cleanBiz,
    storeId: cleanStore,
    tableName: params.tableName,
    recordId: cleanRecordId,
    operation: params.operation,
    payload: enrichedPayload,
    version: nextVersion,
    updatedAt: now,
    updatedBy: actor,
    status: 'PENDING_SYNC',
    retryCount: existingQueue?.retryCount || 0,
    lastError: null,
    createdAt: existingQueue?.createdAt || now,
    lastAttemptAt: existingQueue?.lastAttemptAt || null,
    syncedAt: null,
  };

  runtimeSyncQueue.set(key, queueEntry);
  persistentHardwareDisk.syncQueue.set(key, deepClone(queueEntry));
  void idbPut(STORE_SYNC_QUEUE, queueEntry);

  notifyDashboardListeners();
  return entityRecord;
}

/**
 * Save a receipt durably to IndexedDB along with its associated inventory sync dependencies.
 * Guarantees receipts remain accessible offline, while tracking whether the associated
 * inventory movements have actually been synchronised to the cloud.
 */
export function saveDurableReceiptLocally(params: {
  businessId: string;
  storeId: string;
  orderId: string;
  receiptPayload: Record<string, any>;
  inventoryRecordKeys: string[];
}): { alreadyProcessed: boolean; receipt: any } {
  const cleanOrderId = String(params.orderId).trim();
  const saleKey = buildEntityKey(params.businessId, 'orders', cleanOrderId);

  if (processedSaleOrderIds.has(saleKey) || runtimeReceipts.has(cleanOrderId)) {
    const existing = runtimeReceipts.get(cleanOrderId) || persistentHardwareDisk.receipts.get(cleanOrderId);
    if (existing && Array.isArray(params.inventoryRecordKeys) && params.inventoryRecordKeys.length > 0) {
      const updated = {
        ...existing,
        ...deepClone(params.receiptPayload),
        id: cleanOrderId,
        orderId: cleanOrderId,
        business_id: params.businessId,
        store_id: params.storeId,
        inventoryRecordKeys: params.inventoryRecordKeys,
      };
      runtimeReceipts.set(cleanOrderId, updated);
      persistentHardwareDisk.receipts.set(cleanOrderId, deepClone(updated));
      void idbPut(STORE_RECEIPTS, updated);
      return { alreadyProcessed: true, receipt: updated };
    }
    return {
      alreadyProcessed: true,
      receipt: existing,
    };
  }

  processedSaleOrderIds.add(saleKey);
  const now = new Date().toISOString();
  const durableReceipt = {
    ...deepClone(params.receiptPayload),
    id: cleanOrderId,
    orderId: cleanOrderId,
    business_id: params.businessId,
    store_id: params.storeId,
    savedAt: now,
    saleSyncStatus: 'PENDING_SYNC' as RecordSyncStatus,
    inventorySyncStatus: 'PENDING_SYNC' as RecordSyncStatus,
    inventoryRecordKeys: params.inventoryRecordKeys,
  };

  runtimeReceipts.set(cleanOrderId, durableReceipt);
  persistentHardwareDisk.receipts.set(cleanOrderId, deepClone(durableReceipt));
  void idbPut(STORE_RECEIPTS, durableReceipt);

  return { alreadyProcessed: false, receipt: durableReceipt };
}

/**
 * Retrieve durable receipt by order ID, including live evaluation of whether both the sale
 * and all of its associated inventory movements are confirmed SYNCED.
 */
export function getDurableReceiptById(orderId: string, businessId?: string): any | null {
  const cleanId = String(orderId || '').trim();
  const r = runtimeReceipts.get(cleanId) || persistentHardwareDisk.receipts.get(cleanId);
  if (!r) return null;
  if (businessId && r.business_id && r.business_id !== businessId) return null;

  const saleKey = buildEntityKey(r.business_id || businessId || 'GLOBAL', 'orders', cleanId);
  const saleEntity = runtimeEntityRecords.get(saleKey);
  const saleStatus: RecordSyncStatus = saleEntity ? saleEntity.syncStatus : r.saleSyncStatus || 'PENDING_SYNC';

  const invKeys: string[] = Array.isArray(r.inventoryRecordKeys) ? r.inventoryRecordKeys : [];
  let invStatus: RecordSyncStatus = 'SYNCED';
  for (const k of invKeys) {
    const ent = runtimeEntityRecords.get(k);
    if (!ent || ent.syncStatus === 'PENDING_SYNC' || ent.syncStatus === 'SYNCING') {
      invStatus = 'PENDING_SYNC';
      break;
    }
    if (ent.syncStatus === 'FAILED_SYNC') {
      invStatus = 'FAILED_SYNC';
    }
  }

  return {
    ...r,
    saleSyncStatus: saleStatus,
    inventorySyncStatus: invStatus,
    isFullySynchronised: saleStatus === 'SYNCED' && invStatus === 'SYNCED',
  };
}

/**
 * Check if an order ID has already been processed to prevent duplicate sale processing.
 */
export function hasSaleAlreadyBeenProcessed(businessId: string, orderId: string): boolean {
  const cleanOrderId = String(orderId || '').trim();
  if (!cleanOrderId) return false;
  const saleKey = buildEntityKey(businessId, 'orders', cleanOrderId);
  if (processedSaleOrderIds.has(saleKey)) return true;
  if (runtimeReceipts.has(cleanOrderId) || persistentHardwareDisk.receipts.has(cleanOrderId)) return true;
  if (runtimeEntityRecords.has(saleKey) || persistentHardwareDisk.entityRecords.has(saleKey)) return true;
  return false;
}

/**
 * Mark a queued record as SYNCED only after server/Firestore confirmation,
 * and only if its version hasn't been superseded by a newer local edit during flight.
 */
export function markRecordSynced(
  businessId: string,
  tableName: string,
  recordId: string | number,
  syncedVersion?: number
): void {
  const key = buildEntityKey(businessId, tableName, recordId);
  const now = new Date().toISOString();

  const entity = runtimeEntityRecords.get(key);
  if (entity) {
    if (syncedVersion !== undefined && entity.version > syncedVersion) {
      // A newer local edit happened while this upload was in flight; keep it PENDING_SYNC
      return;
    }
    const updatedEntity: DurableEntityRecord = {
      ...entity,
      syncStatus: 'SYNCED',
      lastSyncedAt: now,
      lastError: null,
      payload: {
        ...entity.payload,
        sync_status: 'SYNCED',
      },
    };
    runtimeEntityRecords.set(key, updatedEntity);
    persistentHardwareDisk.entityRecords.set(key, deepClone(updatedEntity));
    void idbPut(STORE_ENTITY_RECORDS, updatedEntity);
  }

  const qEntry = runtimeSyncQueue.get(key);
  if (qEntry) {
    if (syncedVersion !== undefined && qEntry.version > syncedVersion) {
      return;
    }
    const updatedQ: SyncQueueEntry = {
      ...qEntry,
      status: 'SYNCED',
      syncedAt: now,
      lastError: null,
    };
    runtimeSyncQueue.set(key, updatedQ);
    persistentHardwareDisk.syncQueue.set(key, deepClone(updatedQ));
    void idbPut(STORE_SYNC_QUEUE, updatedQ);
  }

  // Update snapshot row sync_status
  const pkField = getPrimaryKeyField(tableName);
  const snap = runtimeTableSnapshots.get(tableName);
  if (snap && Array.isArray(snap.rows)) {
    const idx = snap.rows.findIndex(
      (r) =>
        r &&
        String(r[pkField]) === String(recordId) &&
        (!r.business_id || String(r.business_id) === String(businessId))
    );
    if (idx >= 0) {
      snap.rows[idx] = { ...snap.rows[idx], sync_status: 'SYNCED' };
      persistentHardwareDisk.tableSnapshots.set(tableName, deepClone(snap));
      void idbPut(STORE_TABLE_SNAPSHOTS, snap);
    }
  }

  const lastSyncMetaKey = `lastSyncedAt::${businessId || 'GLOBAL'}`;
  runtimeMeta.set(lastSyncMetaKey, now);
  persistentHardwareDisk.meta.set(lastSyncMetaKey, now);
  void idbPut(STORE_META, { key: lastSyncMetaKey, value: now });

  notifyDashboardListeners();
}

/**
 * Mark a queued record as FAILED_SYNC on upload error — NEVER delete the pending record!
 */
export function markRecordSyncFailed(
  businessId: string,
  tableName: string,
  recordId: string | number,
  errorMessage: string
): void {
  const key = buildEntityKey(businessId, tableName, recordId);
  const now = new Date().toISOString();

  const entity = runtimeEntityRecords.get(key);
  if (entity) {
    const updatedEntity: DurableEntityRecord = {
      ...entity,
      syncStatus: 'FAILED_SYNC',
      retryCount: (entity.retryCount || 0) + 1,
      lastError: errorMessage,
      payload: {
        ...entity.payload,
        sync_status: 'FAILED_SYNC',
      },
    };
    runtimeEntityRecords.set(key, updatedEntity);
    persistentHardwareDisk.entityRecords.set(key, deepClone(updatedEntity));
    void idbPut(STORE_ENTITY_RECORDS, updatedEntity);
  }

  const qEntry = runtimeSyncQueue.get(key);
  if (qEntry) {
    const updatedQ: SyncQueueEntry = {
      ...qEntry,
      status: 'FAILED_SYNC',
      retryCount: (qEntry.retryCount || 0) + 1,
      lastError: errorMessage,
      lastAttemptAt: now,
    };
    runtimeSyncQueue.set(key, updatedQ);
    persistentHardwareDisk.syncQueue.set(key, deepClone(updatedQ));
    void idbPut(STORE_SYNC_QUEUE, updatedQ);
  }

  notifyDashboardListeners();
}

/**
 * Get the current sync status for any individual record.
 */
export function getRecordSyncStatus(
  tableName: string,
  recordId: string | number,
  businessId?: string
): { status: RecordSyncStatus; version: number; updatedAt: string | null; lastError: string | null } {
  const cleanBiz = String(businessId || (typeof localStorage !== 'undefined' ? localStorage.getItem('active_business_id') : '') || 'GLOBAL').trim() || 'GLOBAL';
  const key = buildEntityKey(cleanBiz, tableName, recordId);
  const entity = runtimeEntityRecords.get(key) || persistentHardwareDisk.entityRecords.get(key);
  if (entity) {
    return {
      status: entity.syncStatus,
      version: entity.version,
      updatedAt: entity.updatedAt,
      lastError: entity.lastError || null,
    };
  }
  return {
    status: 'SYNCED',
    version: 1,
    updatedAt: null,
    lastError: null,
  };
}

/**
 * Conflict-protected merge between local rows and incoming remote (cloud) rows.
 * Rules enforced:
 * 1. If remoteRows is empty while localRows has data, NEVER wipe localRows!
 * 2. If a local record has `PENDING_SYNC` or `FAILED_SYNC`, NEVER overwrite or delete it with remote data!
 * 3. If a local record has a higher `version` or newer `updated_at` timestamp than the remote record,
 *    keep the newer local copy, enqueue it for upload, and log a conflict audit entry.
 * 4. If a local record was deleted in cloud? We never delete local PENDING_SYNC or newer local records.
 * 5. Incoming remote records with valid non-empty fields are merged with existing local records without
 *    wiping out local-only columns (e.g. preserving base64 `imageUrl`, `cost`, `version`, etc. if remote omitted them).
 */
export function mergeRemoteRecordsWithConflictProtection(params: {
  tableName: string;
  localRows: any[];
  remoteRows: any[];
  businessId?: string;
}): {
  mergedRows: any[];
  conflictsDetected: ConflictAuditEntry[];
  preservedLocalCount: number;
} {
  const { tableName, localRows = [], remoteRows = [], businessId } = params;
  const pkField = getPrimaryKeyField(tableName);
  const cleanBiz = String(businessId || 'GLOBAL').trim() || 'GLOBAL';

  // Rule 1: Never allow an empty cloud array to wipe existing local business records
  if ((!Array.isArray(remoteRows) || remoteRows.length === 0) && localRows.length > 0) {
    return {
      mergedRows: deepClone(localRows),
      conflictsDetected: [],
      preservedLocalCount: localRows.length,
    };
  }

  const localMap = new Map<string, any>();
  for (const row of localRows) {
    if (!row || row[pkField] === undefined || row[pkField] === null) continue;
    const rowBiz = String(row.business_id || cleanBiz);
    const cloned = deepClone(row);
    if (tableName === 'products') {
      cloned.imageUrl = resolveKnownProductImage(rowBiz, cloned[pkField], cloned.imageUrl);
    }
    localMap.set(`${rowBiz}::${String(row[pkField])}`, cloned);
  }

  // Also fold in any durable entity records from IndexedDB for this table so even if AlaSQL
  // was empty, IndexedDB's pending/newer records are protected!
  runtimeEntityRecords.forEach((entity) => {
    if (entity.tableName !== tableName) return;
    if (businessId && entity.businessId !== cleanBiz && entity.businessId !== 'GLOBAL') return;
    const mapKey = `${entity.businessId}::${entity.recordId}`;
    if (entity.operation === 'DELETE') return;
    const current = localMap.get(mapKey);
    if (!current || entity.syncStatus !== 'SYNCED' || entity.version >= Number(current.version || 0)) {
      const mergedEntityRow: Record<string, any> = {
        ...(current || {}),
        ...deepClone(entity.payload),
        sync_status: entity.syncStatus,
        version: entity.version,
        updated_at: entity.updatedAt,
        updated_by: entity.updatedBy,
      };
      if (tableName === 'products') {
        mergedEntityRow.imageUrl = resolveKnownProductImage(
          entity.businessId,
          entity.recordId,
          isValidProductImageUrl(entity.payload?.imageUrl) ? entity.payload.imageUrl : current?.imageUrl
        );
      }
      localMap.set(mapKey, mergedEntityRow);
    } else if (
      tableName === 'products' &&
      !isValidProductImageUrl(current.imageUrl) &&
      isValidProductImageUrl(entity.payload?.imageUrl)
    ) {
      current.imageUrl = resolveKnownProductImage(entity.businessId, entity.recordId, entity.payload.imageUrl);
      localMap.set(mapKey, current);
    }
  });

  const mergedMap = new Map<string, any>(localMap);
  const conflictsDetected: ConflictAuditEntry[] = [];
  let preservedLocalCount = 0;

  for (const remoteRow of remoteRows) {
    if (!remoteRow || remoteRow[pkField] === undefined || remoteRow[pkField] === null) continue;

    // Ignore corrupted/empty shell remote product records that lack a name
    if (tableName === 'products' && (!remoteRow.name || String(remoteRow.name).trim() === '')) {
      continue;
    }

    const rowBiz = String(remoteRow.business_id || cleanBiz);
    const recId = String(remoteRow[pkField]);
    const mapKey = `${rowBiz}::${recId}`;
    const entityKey = buildEntityKey(rowBiz, tableName, recId);

    if (tableName === 'products' && isValidProductImageUrl(remoteRow.imageUrl)) {
      // Only seed known image if we don't already have a newer local pending image
      if (!runtimeKnownProductImages.has(`${rowBiz}::${recId}`)) {
        recordKnownProductImage(rowBiz, recId, remoteRow.imageUrl);
      }
    }

    const entityMeta = runtimeEntityRecords.get(entityKey) || persistentHardwareDisk.entityRecords.get(entityKey);
    const queueEntry = runtimeSyncQueue.get(entityKey) || persistentHardwareDisk.syncQueue.get(entityKey);

    // If locally deleted and pending sync, do not resurrect from stale cloud pull
    if (entityMeta?.operation === 'DELETE' && entityMeta.syncStatus !== 'SYNCED') {
      mergedMap.delete(mapKey);
      preservedLocalCount++;
      continue;
    }

    const localRow = mergedMap.get(mapKey);
    if (!localRow) {
      // New record from remote device
      const acceptedRemote: Record<string, any> = {
        ...deepClone(remoteRow),
        sync_status: 'SYNCED',
        version: Number(remoteRow.version || 1),
        updated_at: remoteRow.updated_at || remoteRow.updatedAt || new Date().toISOString(),
      };
      if (tableName === 'products') {
        acceptedRemote.imageUrl = resolveKnownProductImage(rowBiz, recId, remoteRow.imageUrl);
      }
      mergedMap.set(mapKey, acceptedRemote);
      continue;
    }

    const localSyncStatus: RecordSyncStatus =
      entityMeta?.syncStatus ||
      (queueEntry && queueEntry.status !== 'SYNCED' ? queueEntry.status : null) ||
      localRow.sync_status ||
      'SYNCED';

    const localVersion = Math.max(Number(entityMeta?.version || 0), Number(localRow.version || 1));
    const remoteVersion = Number(remoteRow.version || 1);

    const localUpdatedAt = String(entityMeta?.updatedAt || localRow.updated_at || localRow.updatedAt || '');
    const remoteUpdatedAt = String(remoteRow.updated_at || remoteRow.updatedAt || '');
    const localTime = localUpdatedAt ? new Date(localUpdatedAt).getTime() : 0;
    const remoteTime = remoteUpdatedAt ? new Date(remoteUpdatedAt).getTime() : 0;

    // Rule 2: Local record has unsynchronised changes -> ALWAYS protect local record
    if (localSyncStatus === 'PENDING_SYNC' || localSyncStatus === 'FAILED_SYNC' || localSyncStatus === 'SYNCING') {
      if (tableName === 'products' && !isValidProductImageUrl(localRow.imageUrl)) {
        const rescuedImg = resolveKnownProductImage(rowBiz, recId, remoteRow.imageUrl);
        if (rescuedImg) {
          localRow.imageUrl = rescuedImg;
          mergedMap.set(mapKey, localRow);
        }
      }
      preservedLocalCount++;
      const conflict: ConflictAuditEntry = {
        id: `conf_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
        businessId: rowBiz,
        tableName,
        recordId: recId,
        localVersion,
        remoteVersion,
        localUpdatedAt,
        remoteUpdatedAt,
        resolution: 'KEPT_LOCAL_PENDING',
        details: `Protected unsynchronised local ${tableName}#${recId} (v${localVersion}, status=${localSyncStatus}) from remote overwrite.`,
        detectedAt: new Date().toISOString(),
      };
      conflictsDetected.push(conflict);
      runtimeConflicts.set(conflict.id, conflict);
      persistentHardwareDisk.conflicts.set(conflict.id, deepClone(conflict));
      void idbPut(STORE_CONFLICTS, conflict);
      continue;
    }

    // Rule 3: Local record has higher version or newer timestamp than remote cloud copy
    const isLocalNewerByVersion = remoteRow.version !== undefined && localVersion > remoteVersion;
    const isLocalNewerByTimestamp = localTime > 0 && (remoteTime === 0 || localTime > remoteTime);

    if (isLocalNewerByVersion || isLocalNewerByTimestamp) {
      if (tableName === 'products' && !isValidProductImageUrl(localRow.imageUrl)) {
        const rescuedImg = resolveKnownProductImage(rowBiz, recId, remoteRow.imageUrl);
        if (rescuedImg) {
          localRow.imageUrl = rescuedImg;
          mergedMap.set(mapKey, localRow);
        }
      }
      preservedLocalCount++;
      const conflict: ConflictAuditEntry = {
        id: `conf_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
        businessId: rowBiz,
        tableName,
        recordId: recId,
        localVersion,
        remoteVersion,
        localUpdatedAt,
        remoteUpdatedAt,
        resolution: 'KEPT_LOCAL_NEWER',
        details: `Protected newer local ${tableName}#${recId} (local v${localVersion} @ ${localUpdatedAt} vs remote v${remoteVersion} @ ${remoteUpdatedAt}).`,
        detectedAt: new Date().toISOString(),
      };
      conflictsDetected.push(conflict);
      runtimeConflicts.set(conflict.id, conflict);
      persistentHardwareDisk.conflicts.set(conflict.id, deepClone(conflict));
      void idbPut(STORE_CONFLICTS, conflict);
      continue;
    }

    // Rule 4: Remote is same or newer -> merge non-empty remote fields while protecting non-empty local images/stock if remote has empty or unverified zero values
    const mergedRow: Record<string, any> = { ...localRow };
    const isStockTable = tableName === 'products' || tableName === 'store_products';
    const existingLocalStock = isStockTable ? parseExplicitStockQuantity(localRow.stock) : null;
    const isRemoteStrictlyNewer =
      (remoteTime > 0 && remoteTime > localTime) ||
      (remoteRow.version !== undefined && remoteVersion > localVersion);

    for (const [k, v] of Object.entries(remoteRow)) {
      if (v === undefined || v === null) continue;
      if (k === 'imageUrl') {
        if (!isValidProductImageUrl(v)) {
          // Remote sent '' or '__IDB_IMAGE__': keep valid local/known product image
          mergedRow.imageUrl = resolveKnownProductImage(rowBiz, recId, localRow.imageUrl);
          continue;
        }
        recordKnownProductImage(rowBiz, recId, v);
      }
      if (isStockTable && k === 'stock') {
        const parsedRemoteStock = parseExplicitStockQuantity(v);
        if (parsedRemoteStock === null) {
          // Never overwrite existing stock with empty/null/NaN value
          continue;
        }
        if (
          parsedRemoteStock === 0 &&
          existingLocalStock !== null &&
          existingLocalStock > 0 &&
          localRow.is_service !== 1 &&
          !isRemoteStrictlyNewer &&
          remoteRow._explicit_zero_stock !== true
        ) {
          // Never silently replace existing positive stock with an unverified zero
          preservedLocalCount++;
          const stockConflict: ConflictAuditEntry = {
            id: `conf_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
            businessId: rowBiz,
            tableName,
            recordId: recId,
            localVersion,
            remoteVersion,
            localUpdatedAt,
            remoteUpdatedAt,
            resolution: 'KEPT_LOCAL_NEWER',
            details: `Protected existing stock (${existingLocalStock}) on ${tableName}#${recId} from unverified remote zero overwrite.`,
            detectedAt: new Date().toISOString(),
          };
          conflictsDetected.push(stockConflict);
          runtimeConflicts.set(stockConflict.id, stockConflict);
          persistentHardwareDisk.conflicts.set(stockConflict.id, deepClone(stockConflict));
          void idbPut(STORE_CONFLICTS, stockConflict);
          continue;
        }
        mergedRow.stock = parsedRemoteStock;
        continue;
      }
      mergedRow[k] = v;
    }
    if (tableName === 'products' && !isValidProductImageUrl(mergedRow.imageUrl)) {
      mergedRow.imageUrl = resolveKnownProductImage(rowBiz, recId, localRow.imageUrl);
    }
    mergedRow.sync_status = 'SYNCED';
    mergedRow.version = Math.max(localVersion, remoteVersion);
    mergedRow.updated_at = remoteUpdatedAt || localUpdatedAt || new Date().toISOString();
    mergedMap.set(mapKey, mergedRow);
  }

  return {
    mergedRows: Array.from(mergedMap.values()),
    conflictsDetected,
    preservedLocalCount,
  };
}

/**
 * Create an automatic local backup snapshot in IndexedDB before any migration, cloud restore, or reset.
 */
export async function createAutomaticLocalBackup(
  businessId: string,
  reason: string,
  currentTables?: Record<string, any[]>
): Promise<LocalDatabaseBackup> {
  const cleanBiz = String(businessId || 'GLOBAL').trim() || 'GLOBAL';
  const now = new Date().toISOString();
  const backupId = `bkp_${cleanBiz}_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;

  const tablesToSave: Record<string, any[]> = {};
  let totalRecords = 0;

  if (currentTables) {
    for (const [tName, rows] of Object.entries(currentTables)) {
      if (Array.isArray(rows)) {
        tablesToSave[tName] = deepClone(rows);
        totalRecords += rows.length;
      }
    }
  } else {
    runtimeTableSnapshots.forEach((snap, tName) => {
      if (snap && Array.isArray(snap.rows)) {
        tablesToSave[tName] = deepClone(snap.rows);
        totalRecords += snap.rows.length;
      }
    });
  }

  const backup: LocalDatabaseBackup = {
    backupId,
    businessId: cleanBiz,
    reason,
    createdAt: now,
    recordCount: totalRecords,
    tables: tablesToSave,
  };

  runtimeBackups.set(backupId, backup);
  persistentHardwareDisk.backups.set(backupId, deepClone(backup));
  await idbPut(STORE_BACKUPS, backup);

  notifyDashboardListeners();
  return backup;
}

/**
 * List available local backups for a business.
 */
export function listLocalBackups(businessId?: string): LocalDatabaseBackup[] {
  const cleanBiz = businessId ? String(businessId).trim() : '';
  const all = Array.from(runtimeBackups.values());
  return all
    .filter((b) => !cleanBiz || b.businessId === cleanBiz || b.businessId === 'GLOBAL')
    .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
}

/**
 * Get a specific local backup by ID (or the latest backup for a business).
 */
export function getLatestLocalBackup(businessId?: string): LocalDatabaseBackup | null {
  const list = listLocalBackups(businessId);
  return list.length > 0 ? list[0] : null;
}

/**
 * Process all PENDING_SYNC and FAILED_SYNC entries in the persistent sync queue.
 * - Detects internet connectivity
 * - Uploads pending records via the registered cloud processor
 * - Prevents duplicate concurrent uploads
 * - Retries failed uploads without ever deleting a pending record
 */
export async function processOfflineSyncQueue(options?: {
  businessId?: string;
  forceRetryFailed?: boolean;
  customProcessor?: CloudQueueProcessor;
}): Promise<{
  processed: number;
  synced: number;
  failed: number;
  remainingPending: number;
}> {
  await initOfflineSyncEngine();

  const targetBiz = options?.businessId ? String(options.businessId).trim() : '';
  const processor = options?.customProcessor || cloudQueueProcessor;

  const getRemainingForBiz = () => {
    let count = 0;
    runtimeSyncQueue.forEach((entry) => {
      if (targetBiz && entry.businessId !== targetBiz && entry.businessId !== 'GLOBAL') return;
      if (entry.status !== 'SYNCED') count++;
    });
    return count;
  };

  if (!isEffectiveOnline()) {
    notifyDashboardListeners();
    return {
      processed: 0,
      synced: 0,
      failed: 0,
      remainingPending: getRemainingForBiz(),
    };
  }

  if (isCurrentlySyncing) {
    return {
      processed: 0,
      synced: 0,
      failed: 0,
      remainingPending: getRemainingForBiz(),
    };
  }

  isCurrentlySyncing = true;
  notifyDashboardListeners();

  let processed = 0;
  let synced = 0;
  let failed = 0;

  try {
    const candidates: SyncQueueEntry[] = [];
    runtimeSyncQueue.forEach((entry) => {
      if (targetBiz && entry.businessId !== targetBiz && entry.businessId !== 'GLOBAL') return;
      if (entry.status === 'PENDING_SYNC' || (entry.status === 'FAILED_SYNC' && (options?.forceRetryFailed ?? true))) {
        candidates.push(entry);
      }
    });

    // Sort chronologically so earlier mutations sync in order
    candidates.sort((a, b) => new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime());

    // Coalesce multiple mutations targeting the same record or same ledger table
    // so we don't upload the same ledger document 20 times in one sync pass
    const DEDICATED_SUBCOL_TABLES = new Set([
      'businesses',
      'stores',
      'products',
      'store_products',
      'customers',
      'orders',
      'order_items',
    ]);
    const ledgerTableRepresentatives = new Map<string, { primary: SyncQueueEntry; siblings: SyncQueueEntry[] }>();
    const directCandidates: SyncQueueEntry[] = [];

    for (const entry of candidates) {
      if (!DEDICATED_SUBCOL_TABLES.has(entry.tableName)) {
        const ledgerGroupKey = `${entry.businessId}::${entry.tableName}`;
        const existingGroup = ledgerTableRepresentatives.get(ledgerGroupKey);
        if (existingGroup) {
          existingGroup.siblings.push(entry);
          // Use the latest entry as the primary trigger
          existingGroup.primary = entry;
        } else {
          ledgerTableRepresentatives.set(ledgerGroupKey, {
            primary: entry,
            siblings: [entry],
          });
        }
      } else {
        directCandidates.push(entry);
      }
    }

    const workUnits: Array<{ primary: SyncQueueEntry; siblings: SyncQueueEntry[] }> = [
      ...directCandidates.map((entry) => ({ primary: entry, siblings: [entry] })),
      ...Array.from(ledgerTableRepresentatives.values()),
    ];

    const CONCURRENCY_LIMIT = 8;
    for (let i = 0; i < workUnits.length; i += CONCURRENCY_LIMIT) {
      if (!isEffectiveOnline()) break;
      const chunk = workUnits.slice(i, i + CONCURRENCY_LIMIT);

      await Promise.all(
        chunk.map(async (unit) => {
          if (!isEffectiveOnline()) return;
          const { primary, siblings } = unit;
          processed += siblings.length;

          if (simulatedFirestoreFailureMode) {
            for (const item of siblings) {
              markRecordSyncFailed(
                item.businessId,
                item.tableName,
                item.recordId,
                'Simulated Firestore network/unavailable error'
              );
              failed++;
            }
            return;
          }

          if (!processor) {
            return;
          }

          try {
            const res = await processor(primary);
            if (res.success) {
              for (const item of siblings) {
                markRecordSynced(item.businessId, item.tableName, item.recordId, item.version);
                synced++;
              }
            } else {
              for (const item of siblings) {
                markRecordSyncFailed(
                  item.businessId,
                  item.tableName,
                  item.recordId,
                  res.error || 'Cloud write unconfirmed'
                );
                failed++;
              }
            }
          } catch (err: any) {
            for (const item of siblings) {
              markRecordSyncFailed(
                item.businessId,
                item.tableName,
                item.recordId,
                err?.message || 'Exception during cloud sync'
              );
              failed++;
            }
          }
        })
      );
    }
  } finally {
    isCurrentlySyncing = false;
    notifyDashboardListeners();
  }

  return {
    processed,
    synced,
    failed,
    remainingPending: getRemainingForBiz(),
  };
}

/**
 * Get the current synchronisation dashboard summary state for a company.
 */
export function getSyncDashboardState(businessId?: string): SyncDashboardState {
  const cleanBiz =
    String(
      businessId ||
        (typeof localStorage !== 'undefined' ? localStorage.getItem('active_business_id') : '') ||
        ''
    ).trim();

  let pendingCount = 0;
  let failedCount = 0;
  let syncedCount = 0;
  let lastError: string | null = null;
  const pendingItems: SyncQueueEntry[] = [];

  runtimeSyncQueue.forEach((entry) => {
    if (cleanBiz && entry.businessId !== cleanBiz && entry.businessId !== 'GLOBAL') return;
    if (entry.status === 'PENDING_SYNC' || entry.status === 'SYNCING') {
      pendingCount++;
      pendingItems.push(entry);
    } else if (entry.status === 'FAILED_SYNC') {
      failedCount++;
      pendingItems.push(entry);
      if (entry.lastError) lastError = entry.lastError;
    } else if (entry.status === 'SYNCED') {
      syncedCount++;
    }
  });

  const online = isEffectiveOnline();
  let overallStatus: SyncDashboardState['overallStatus'] = 'SYNCHRONISED';
  if (!online) {
    overallStatus = 'OFFLINE';
  } else if (failedCount > 0) {
    overallStatus = 'FAILED_SYNCHRONISATION';
  } else if (pendingCount > 0 || isCurrentlySyncing) {
    overallStatus = 'PENDING_UPLOAD';
  }

  const lastSyncedAt =
    (cleanBiz && runtimeMeta.get(`lastSyncedAt::${cleanBiz}`)) ||
    runtimeMeta.get('lastSyncedAt::GLOBAL') ||
    null;

  const recentConflicts = Array.from(runtimeConflicts.values())
    .filter((c) => !cleanBiz || c.businessId === cleanBiz || c.businessId === 'GLOBAL')
    .sort((a, b) => new Date(b.detectedAt).getTime() - new Date(a.detectedAt).getTime())
    .slice(0, 20);

  const backupCount = listLocalBackups(cleanBiz).length;

  return {
    isOnline: online,
    isSyncing: isCurrentlySyncing,
    overallStatus,
    pendingCount,
    failedCount,
    syncedCount,
    lastSyncedAt,
    lastError,
    pendingItems: pendingItems.sort(
      (a, b) => new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime()
    ),
    recentConflicts,
    backupCount,
  };
}

/**
 * Subscribe to real-time updates of the synchronisation dashboard state.
 */
export function subscribeToSyncDashboard(listener: SyncListener): () => void {
  dashboardListeners.add(listener);
  try {
    listener(getSyncDashboardState());
  } catch {}
  return () => {
    dashboardListeners.delete(listener);
  };
}

function notifyDashboardListeners(): void {
  const state = getSyncDashboardState();
  dashboardListeners.forEach((listener) => {
    try {
      listener(state);
    } catch {}
  });
}

/**
 * Check for pending or failed records before logout.
 * Never deletes any local records during logout.
 */
export function checkPendingRecordsBeforeLogout(businessId?: string): {
  hasPendingRecords: boolean;
  unsyncedCount: number;
  pendingCount: number;
  failedCount: number;
  warningMessage: string;
} {
  const state = getSyncDashboardState(businessId);
  const unsyncedCount = state.pendingCount + state.failedCount;
  const hasPendingRecords = unsyncedCount > 0;
  const warningMessage = hasPendingRecords
    ? `You have ${unsyncedCount} unsynchronised record(s) (${state.pendingCount} pending upload, ${state.failedCount} failed). Logging out will NOT delete these records—they are safely stored in local IndexedDB and will automatically upload when you log back into this company.`
    : '';
  return {
    hasPendingRecords,
    unsyncedCount,
    pendingCount: state.pendingCount,
    failedCount: state.failedCount,
    warningMessage,
  };
}

/**
 * Retrieve all durable receipts for a company.
 */
export function getAllDurableReceipts(businessId?: string): any[] {
  const cleanBiz = businessId ? String(businessId).trim() : '';
  const all = Array.from(runtimeReceipts.values());
  return all
    .filter((r) => !cleanBiz || !r.business_id || String(r.business_id) === cleanBiz)
    .map((r) => getDurableReceiptById(r.orderId || r.id, cleanBiz) || r);
}

/**
 * Get the full durable metadata entry for a record.
 */
export function getRecordMeta(
  tableName: string,
  recordId: string | number,
  businessId?: string
): DurableEntityRecord | null {
  const cleanBiz =
    String(
      businessId ||
        (typeof localStorage !== 'undefined' ? localStorage.getItem('active_business_id') : '') ||
        'GLOBAL'
    ).trim() || 'GLOBAL';
  const key = buildEntityKey(cleanBiz, tableName, recordId);
  return runtimeEntityRecords.get(key) || persistentHardwareDisk.entityRecords.get(key) || null;
}

/**
 * Get all currently pending or failed sync queue records for a company.
 */
export function getPendingSyncRecords(businessId?: string): SyncQueueEntry[] {
  const cleanBiz = businessId ? String(businessId).trim() : '';
  const items: SyncQueueEntry[] = [];
  runtimeSyncQueue.forEach((entry) => {
    if (cleanBiz && entry.businessId !== cleanBiz && entry.businessId !== 'GLOBAL') return;
    if (entry.status !== 'SYNCED') {
      items.push(entry);
    }
  });
  return items;
}

/**
 * Retrieve conflict audit logs for a company.
 */
export function getConflictLogs(businessId?: string): ConflictAuditEntry[] {
  const cleanBiz = businessId ? String(businessId).trim() : '';
  return Array.from(runtimeConflicts.values())
    .filter((c) => !cleanBiz || c.businessId === cleanBiz || c.businessId === 'GLOBAL')
    .sort((a, b) => new Date(b.detectedAt).getTime() - new Date(a.detectedAt).getTime());
}

export type QueuedSyncMutation = SyncQueueEntry;
export type SyncStatus = RecordSyncStatus;

/**
 * Simulate a browser cold restart / tab close & reopen by clearing in-memory runtime caches
 * while preserving the durable IndexedDB / persistentHardwareDisk storage, then re-initializing.
 */
export async function simulateBrowserColdRestart(): Promise<void> {
  runtimeTableSnapshots = new Map();
  runtimeEntityRecords = new Map();
  runtimeSyncQueue = new Map();
  runtimeReceipts = new Map();
  runtimeBackups = new Map();
  runtimeConflicts = new Map();
  runtimeMeta = new Map();
  runtimeKnownProductImages = new Map();
  processedSaleOrderIds.clear();
  isEngineInitialized = false;
  await initOfflineSyncEngine();
}
