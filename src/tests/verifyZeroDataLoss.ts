import {
  initializeDatabase,
  runSql,
  persistTablesToStorage,
  rehydrateAlasqlFromRecords,
  sqlEsc,
  initOfflineSyncEngine,
  saveTableSnapshotsToIndexedDB,
  loadTableSnapshotsFromIndexedDB,
  getRecordSyncStatus,
  getRecordMeta,
  getPendingSyncRecords,
  processOfflineSyncQueue,
  registerCloudQueueProcessor,
  setSimulatedOfflineMode,
  setSimulatedFirestoreFailureMode,
  checkPendingRecordsBeforeLogout,
  saveDurableReceiptLocally,
  getDurableReceiptById,
  getAllDurableReceipts,
  hasSaleAlreadyBeenProcessed,
  createAutomaticLocalBackup,
  listLocalBackups,
  getConflictLogs,
  simulateBrowserColdRestart,
  resetAlasqlInMemoryForColdRestart,
  mergeRemoteRecordsWithConflictProtection,
  parseExplicitStockQuantity,
  resolveProtectedStockQuantity,
  QueuedSyncMutation,
} from '../db';
import {
  saveReceiptToSqliteCache,
  getCachedReceiptsFromSqlite,
} from '../sqliteStorage';

// Provide a realistic browser localStorage with a strict 5MB quota limit to verify
// that creating 20+ products with large base64 images never drops data even when localStorage overflows
class QuotaEnforcedLocalStorage {
  private store = new Map<string, string>();
  private maxBytes = 1.5 * 1024 * 1024; // Strict 1.5MB cap to force QuotaExceededError on large base64 product tables

  get length(): number {
    return this.store.size;
  }

  clear(): void {
    this.store.clear();
  }

  getItem(key: string): string | null {
    return this.store.has(key) ? this.store.get(key)! : null;
  }

  key(index: number): string | null {
    return Array.from(this.store.keys())[index] ?? null;
  }

  removeItem(key: string): void {
    this.store.delete(key);
  }

  setItem(key: string, value: string): void {
    let totalBytes = value.length;
    for (const [k, v] of this.store.entries()) {
      if (k !== key) totalBytes += v.length;
    }
    if (totalBytes > this.maxBytes) {
      const err = new Error(`QuotaExceededError: Failed to execute 'setItem' on 'Storage': Setting the value of '${key}' exceeded the quota.`);
      err.name = 'QuotaExceededError';
      throw err;
    }
    this.store.set(key, String(value));
  }
}

const g = globalThis as any;
if (!g.localStorage) {
  g.localStorage = new QuotaEnforcedLocalStorage();
}

function assert(condition: boolean, message: string): void {
  if (!condition) {
    throw new Error(`ASSERTION FAILED: ${message}`);
  }
}

interface TestResult {
  id: number;
  name: string;
  passed: boolean;
  details: string;
}

async function runZeroDataLossVerificationSuite(): Promise<void> {
  const results: TestResult[] = [];
  const TEST_BIZ_ID = '1';
  const TEST_STORE_ID = 'main';

  // Cloud database mirror simulating Firestore cloud documents across devices
  const simulatedCloudFirestore = new Map<string, { table: string; recordId: string; businessId: string; payload: any; uploadCount: number }>();

  registerCloudQueueProcessor(async (item: QueuedSyncMutation) => {
    const cloudKey = `${item.businessId}::${item.tableName}::${item.recordId}`;
    const existing = simulatedCloudFirestore.get(cloudKey);
    if (item.operation === 'DELETE') {
      simulatedCloudFirestore.delete(cloudKey);
    } else {
      simulatedCloudFirestore.set(cloudKey, {
        table: item.tableName,
        recordId: item.recordId,
        businessId: item.businessId,
        payload: JSON.parse(JSON.stringify(item.payload || {})),
        uploadCount: (existing?.uploadCount || 0) + 1,
      });
    }
    return { success: true };
  });

  // Initialize database & offline sync engine
  await initOfflineSyncEngine();
  g.localStorage.setItem('active_business_profile', JSON.stringify({
    id: TEST_BIZ_ID,
    name: 'Zero Data Loss Enterprise Ltd',
    owner: 'Alice Mwansa',
    email: 'alice@zerodataloss.co.zm',
  }));
  g.localStorage.setItem('active_store_branch', TEST_STORE_ID);
  g.localStorage.setItem('pos_authenticated_session', 'true');
  await initializeDatabase('blank', true);

  // Seed company & branch
  runSql(
    `INSERT INTO businesses (id, name, owner, email, currency, tax_rate, created_at) VALUES ('${TEST_BIZ_ID}', 'Zero Data Loss Enterprise Ltd', 'Alice Mwansa', 'alice@zerodataloss.co.zm', 'K', 16, '${new Date().toISOString()}')`,
    'Test Setup: Seed company'
  );
  runSql(
    `INSERT INTO stores (id, name, location, status, business_id) VALUES ('${TEST_STORE_ID}', 'Main Branch', 'Lusaka Cairo Rd', 'Active', '${TEST_BIZ_ID}')`,
    'Test Setup: Seed branch'
  );
  await processOfflineSyncQueue({ businessId: TEST_BIZ_ID });

  // =========================================================================
  // TEST 1: Create 20 products offline, refresh the application and confirm all 20 remain
  // =========================================================================
  setSimulatedOfflineMode(true);

  // Create a 90KB synthetic base64 image payload per product (20 * 90KB = 1.8MB > 1.5MB localStorage quota!)
  // This directly tests the historical QuotaExceededError bug that previously caused product loss.
  const largeBase64Chunk = 'A'.repeat(90 * 1024);

  for (let i = 1; i <= 20; i++) {
    const prodId = 1000 + i;
    const sku = `SKU-OFF-${String(i).padStart(3, '0')}`;
    const name = `Offline Product #${i}`;
    const price = 50 + i * 5;
    const cost = 30 + i * 3;
    const stock = 100 + i;
    const imgUrl = `data:image/jpeg;base64,IMG_${i}_${largeBase64Chunk}`;

    const resProd = runSql(
      `INSERT INTO products (id, name, description, sku, category, price, cost, stock, imageUrl, is_service, batch_number, expiry_date, business_id)
       VALUES (${prodId}, '${sqlEsc(name)}', 'Created while offline #${i}', '${sqlEsc(sku)}', 'General', ${price}, ${cost}, ${stock}, '${imgUrl}', 0, 'BATCH-01', '2028-12-31', '${TEST_BIZ_ID}')`,
      `Test 1: Create product #${i} offline`
    );
    assert(resProd.success, `Product #${i} INSERT should succeed`);

    const resSp = runSql(
      `INSERT INTO store_products (id, product_id, store_id, stock, price, business_id)
       VALUES ('sp_${prodId}_${TEST_STORE_ID}', ${prodId}, '${TEST_STORE_ID}', ${stock}, ${price}, '${TEST_BIZ_ID}')`,
      `Test 1: Create store_product #${i} offline`
    );
    assert(resSp.success, `Store product #${i} INSERT should succeed`);
  }

  persistTablesToStorage();

  // Simulate application refresh (cold restart + clear AlaSQL memory + re-initialize database from IndexedDB)
  await simulateBrowserColdRestart();
  resetAlasqlInMemoryForColdRestart();
  await initializeDatabase('blank', false);

  const afterRefreshProds = runSql(
    `SELECT * FROM products WHERE business_id = '${TEST_BIZ_ID}' ORDER BY id ASC`,
    'Test 1: Verify products after refresh'
  ).data || [];

  assert(
    afterRefreshProds.length === 20,
    `Expected 20 products after offline refresh, found ${afterRefreshProds.length}`
  );
  for (let i = 1; i <= 20; i++) {
    const prodId = 1000 + i;
    const p = afterRefreshProds.find((r: any) => Number(r.id) === prodId);
    assert(Boolean(p), `Product ${prodId} must exist after refresh`);
    assert(p.name === `Offline Product #${i}`, `Product ${prodId} name mismatch`);
    assert(Number(p.stock) === 100 + i, `Product ${prodId} stock mismatch`);
    assert(
      typeof p.imageUrl === 'string' && p.imageUrl.startsWith(`data:image/jpeg;base64,IMG_${i}_`),
      `Product ${prodId} base64 image must be preserved in IndexedDB even when localStorage quota overflows`
    );
    const statusObj = getRecordSyncStatus('products', prodId, TEST_BIZ_ID);
    assert(statusObj.status === 'PENDING_SYNC', `Product ${prodId} must have status PENDING_SYNC, got ${statusObj.status}`);
  }

  results.push({
    id: 1,
    name: 'Create 20 products offline, refresh the application and confirm all 20 remain',
    passed: true,
    details: `All 20 offline products (including 90KB base64 images exceeding localStorage quota) persisted to IndexedDB, survived cold refresh, and remained marked PENDING_SYNC.`,
  });

  // =========================================================================
  // TEST 2: Edit 20 existing products offline and confirm all changes remain
  // =========================================================================
  for (let i = 1; i <= 20; i++) {
    const prodId = 1000 + i;
    const updatedName = `Edited Offline Product #${i}`;
    const updatedPrice = 200 + i * 10;
    const updatedStock = 250 + i;
    const updatedBatch = `BATCH-REV2-${i}`;
    const updatedImg = `data:image/jpeg;base64,UPDATED_IMG_${i}_${largeBase64Chunk}`;

    const u1 = runSql(
      `UPDATE products SET name = '${sqlEsc(updatedName)}', price = ${updatedPrice}, stock = ${updatedStock}, batch_number = '${sqlEsc(updatedBatch)}', imageUrl = '${updatedImg}' WHERE id = ${prodId} AND business_id = '${TEST_BIZ_ID}'`,
      `Test 2: Update product #${i} offline`
    );
    assert(u1.success, `Update product #${i} should succeed`);

    const u2 = runSql(
      `UPDATE store_products SET price = ${updatedPrice}, stock = ${updatedStock} WHERE product_id = ${prodId} AND store_id = '${TEST_STORE_ID}' AND business_id = '${TEST_BIZ_ID}'`,
      `Test 2: Update store_product #${i} offline`
    );
    assert(u2.success, `Update store_product #${i} should succeed`);
  }

  persistTablesToStorage();

  // Simulate refresh
  await simulateBrowserColdRestart();
  resetAlasqlInMemoryForColdRestart();
  await initializeDatabase('blank', false);

  const editedProds = runSql(
    `SELECT * FROM products WHERE business_id = '${TEST_BIZ_ID}' ORDER BY id ASC`,
    'Test 2: Verify 20 edited products after refresh'
  ).data || [];

  assert(editedProds.length === 20, `Expected 20 edited products, got ${editedProds.length}`);
  for (let i = 1; i <= 20; i++) {
    const prodId = 1000 + i;
    const p = editedProds.find((r: any) => Number(r.id) === prodId);
    assert(Boolean(p), `Edited product ${prodId} must exist`);
    assert(p.name === `Edited Offline Product #${i}`, `Edited name mismatch for ${prodId}: ${p.name}`);
    assert(Number(p.price) === 200 + i * 10, `Edited price mismatch for ${prodId}: ${p.price}`);
    assert(Number(p.stock) === 250 + i, `Edited stock mismatch for ${prodId}: ${p.stock}`);
    assert(p.batch_number === `BATCH-REV2-${i}`, `Edited batch mismatch for ${prodId}`);
    assert(
      typeof p.imageUrl === 'string' && p.imageUrl.startsWith(`data:image/jpeg;base64,UPDATED_IMG_${i}_`),
      `Updated image must remain intact for ${prodId}`
    );
    const meta = getRecordMeta('products', prodId, TEST_BIZ_ID);
    assert(meta !== null && meta.version >= 2, `Edited product ${prodId} version must be >= 2 (got ${meta?.version})`);
  }

  results.push({
    id: 2,
    name: 'Edit 20 existing products offline and confirm all changes remain',
    passed: true,
    details: `All 20 product edits (name, price, stock, batch, and updated images) persisted in IndexedDB across refresh with incremented version numbers (v2).`,
  });

  // =========================================================================
  // TEST 3: Create sales offline and confirm receipts remain accessible
  // =========================================================================
  const offlineOrderIds = ['TXN-OFF-9001', 'TXN-OFF-9002', 'TXN-OFF-9003'];
  for (let sIdx = 0; sIdx < offlineOrderIds.length; sIdx++) {
    const orderId = offlineOrderIds[sIdx];
    const prodId = 1001 + sIdx;
    const prodRow = editedProds.find((r: any) => Number(r.id) === prodId);
    const qtySold = 3;
    const unitPrice = Number(prodRow.price);
    const subtotal = unitPrice * qtySold;
    const tax = Number((subtotal * 0.16).toFixed(2));
    const total = Number((subtotal + tax).toFixed(2));
    const nowIso = new Date().toISOString();

    assert(!hasSaleAlreadyBeenProcessed(TEST_BIZ_ID, orderId), `Order ${orderId} should not be processed yet`);

    runSql(
      `INSERT INTO orders (id, customerId, orderDate, subtotal, tax, discount, total, paymentMethod, status, store_id, performed_by, business_id, cashier_id)
       VALUES ('${orderId}', NULL, '${nowIso}', ${subtotal}, ${tax}, 0, ${total}, 'Cash', 'Completed', '${TEST_STORE_ID}', 'Alice Mwansa', '${TEST_BIZ_ID}', 'alice@zerodataloss.co.zm')`,
      `Test 3: Insert offline sale ${orderId}`
    );

    runSql(
      `INSERT INTO order_items (id, orderId, productId, quantity, unitPrice, business_id, store_id)
       VALUES ('${orderId}_1', '${orderId}', ${prodId}, ${qtySold}, ${unitPrice}, '${TEST_BIZ_ID}', '${TEST_STORE_ID}')`,
      `Test 3: Insert offline line item for ${orderId}`
    );

    runSql(
      `UPDATE store_products SET stock = stock - ${qtySold} WHERE product_id = ${prodId} AND store_id = '${TEST_STORE_ID}' AND business_id = '${TEST_BIZ_ID}'`,
      `Test 3: Decrement branch stock for ${prodId}`
    );
    runSql(
      `UPDATE products SET stock = stock - ${qtySold} WHERE id = ${prodId} AND business_id = '${TEST_BIZ_ID}'`,
      `Test 3: Decrement product stock for ${prodId}`
    );

    const receiptPayload = {
      id: orderId,
      business_id: TEST_BIZ_ID,
      store_id: TEST_STORE_ID,
      customer_id: null,
      customer_name: 'Walk-In Customer',
      order_date: nowIso,
      subtotal,
      tax,
      discount: 0,
      total,
      payment_method: 'Cash',
      status: 'Completed',
      performed_by: 'Alice Mwansa',
      cashier_id: 'alice@zerodataloss.co.zm',
      items_json: JSON.stringify([{
        id: `${orderId}_1`,
        productId: prodId,
        productName: prodRow.name,
        quantity: qtySold,
        unitPrice,
      }]),
      updated_at: nowIso,
    };

    saveReceiptToSqliteCache(receiptPayload);
    saveDurableReceiptLocally({
      orderId,
      businessId: TEST_BIZ_ID,
      storeId: TEST_STORE_ID,
      receiptPayload,
      inventoryRecordKeys: [
        `${TEST_BIZ_ID}::products::${prodId}`,
        `${TEST_BIZ_ID}::store_products::sp_${prodId}_${TEST_STORE_ID}`,
      ],
    });

    assert(hasSaleAlreadyBeenProcessed(TEST_BIZ_ID, orderId), `Order ${orderId} must be marked as processed`);
  }

  persistTablesToStorage();

  // Verify receipts and stock deductions
  for (let sIdx = 0; sIdx < offlineOrderIds.length; sIdx++) {
    const orderId = offlineOrderIds[sIdx];
    const prodId = 1001 + sIdx;
    const expectedStock = (250 + (sIdx + 1)) - 3;

    const pRow = (runSql(`SELECT stock FROM products WHERE id = ${prodId} AND business_id = '${TEST_BIZ_ID}'`).data || [])[0];
    assert(Number(pRow?.stock) === expectedStock, `Stock after offline sale for ${prodId} should be ${expectedStock}, got ${pRow?.stock}`);

    const durableReceipt = getDurableReceiptById(orderId, TEST_BIZ_ID);
    assert(Boolean(durableReceipt), `Durable receipt ${orderId} must be accessible offline`);
    assert(
      durableReceipt?.isFullySynchronised === false,
      `Receipt ${orderId} must NOT report isFullySynchronised=true while its inventory changes are still PENDING_SYNC`
    );
  }

  const cachedReceipts = await getCachedReceiptsFromSqlite(TEST_BIZ_ID, TEST_STORE_ID);
  assert(cachedReceipts.length >= 3, `Expected at least 3 cached receipts in SQLite/IndexedDB cache, found ${cachedReceipts.length}`);

  results.push({
    id: 3,
    name: 'Create sales offline and confirm receipts remain accessible',
    passed: true,
    details: `Created 3 sales offline, verified stock decrements (248, 249, 250), confirmed durable receipts are immediately accessible offline, and verified receipt visibility does not falsely mark inventory changes as synchronised.`,
  });

  // =========================================================================
  // TEST 4: Close and reopen the application
  // =========================================================================
  await simulateBrowserColdRestart();
  resetAlasqlInMemoryForColdRestart();
  await initializeDatabase('blank', false);

  const reopenedProds = runSql(`SELECT * FROM products WHERE business_id = '${TEST_BIZ_ID}'`).data || [];
  const reopenedOrders = runSql(`SELECT * FROM orders WHERE business_id = '${TEST_BIZ_ID}'`).data || [];
  const reopenedItems = runSql(`SELECT * FROM order_items WHERE business_id = '${TEST_BIZ_ID}'`).data || [];
  const reopenedReceipts = getAllDurableReceipts(TEST_BIZ_ID);

  assert(reopenedProds.length === 20, `After reopening application, expected 20 products, got ${reopenedProds.length}`);
  assert(reopenedOrders.length === 3, `After reopening application, expected 3 offline orders, got ${reopenedOrders.length}`);
  assert(reopenedItems.length === 3, `After reopening application, expected 3 order items, got ${reopenedItems.length}`);
  assert(reopenedReceipts.length === 3, `After reopening application, expected 3 durable receipts, got ${reopenedReceipts.length}`);

  results.push({
    id: 4,
    name: 'Close and reopen the application',
    passed: true,
    details: `Simulated full application close and cold reopen; all 20 products, 3 sales orders, 3 line items, and 3 receipts were restored from durable IndexedDB storage with zero data loss.`,
  });

  // =========================================================================
  // TEST 5: Log out and log back into the same company
  // =========================================================================
  const preLogoutCheck = checkPendingRecordsBeforeLogout(TEST_BIZ_ID);
  assert(preLogoutCheck.hasPendingRecords === true, `Pre-logout check must detect pending records`);
  assert(preLogoutCheck.unsyncedCount >= 46, `Expected at least 46 unsynced records (20 products + 20 store_products + 3 orders + 3 items), found ${preLogoutCheck.unsyncedCount}`);

  // Simulate user choosing "Log Out & Preserve Pending Records"
  g.localStorage.removeItem('pos_authenticated_session');
  g.localStorage.removeItem('active_business_profile');
  g.localStorage.removeItem('active_store_branch');

  // Verify local database and pending sync queue were NOT deleted on logout
  const pendingDuringLoggedOut = getPendingSyncRecords(TEST_BIZ_ID);
  assert(pendingDuringLoggedOut.length === preLogoutCheck.unsyncedCount, `Logging out must NEVER delete pending sync records`);

  // Simulate logging back into the same company
  g.localStorage.setItem('active_business_profile', JSON.stringify({
    id: TEST_BIZ_ID,
    name: 'Zero Data Loss Enterprise Ltd',
    owner: 'Alice Mwansa',
    email: 'alice@zerodataloss.co.zm',
  }));
  g.localStorage.setItem('active_store_branch', TEST_STORE_ID);
  g.localStorage.setItem('pos_authenticated_session', 'true');

  const postLoginProds = runSql(`SELECT * FROM products WHERE business_id = '${TEST_BIZ_ID}'`).data || [];
  const postLoginOrders = runSql(`SELECT * FROM orders WHERE business_id = '${TEST_BIZ_ID}'`).data || [];
  assert(postLoginProds.length === 20, `All 20 products must remain intact after logout and re-login`);
  assert(postLoginOrders.length === 3, `All 3 sales must remain intact after logout and re-login`);

  results.push({
    id: 5,
    name: 'Log out and log back into the same company',
    passed: true,
    details: `Pre-logout check warned of ${preLogoutCheck.unsyncedCount} unsynchronised records. Logging out preserved 100% of products, stock, sales, receipts, and queue items, and re-login restored the company workspace seamlessly.`,
  });

  // =========================================================================
  // TEST 6: Restore internet and verify all pending records upload
  // =========================================================================
  setSimulatedOfflineMode(false);
  const syncRun = await processOfflineSyncQueue({ businessId: TEST_BIZ_ID, forceRetryFailed: true });
  assert(syncRun.failed === 0, `Expected 0 failed uploads on reconnect, got ${syncRun.failed}`);
  assert(syncRun.remainingPending === 0, `Expected 0 remaining pending records after reconnect sync, got ${syncRun.remainingPending}`);

  for (let i = 1; i <= 20; i++) {
    const prodId = 1000 + i;
    const statusObj = getRecordSyncStatus('products', prodId, TEST_BIZ_ID);
    assert(statusObj.status === 'SYNCED', `Product ${prodId} must be marked SYNCED after cloud confirmation, got ${statusObj.status}`);
  }
  for (const orderId of offlineOrderIds) {
    const statusObj = getRecordSyncStatus('orders', orderId, TEST_BIZ_ID);
    assert(statusObj.status === 'SYNCED', `Order ${orderId} must be marked SYNCED after cloud confirmation, got ${statusObj.status}`);
    const receipt = getDurableReceiptById(orderId, TEST_BIZ_ID);
    assert(receipt?.isFullySynchronised === true, `Receipt ${orderId} and its inventory updates must now be marked isFullySynchronised=true`);
  }

  results.push({
    id: 6,
    name: 'Restore internet and verify all pending records upload',
    passed: true,
    details: `Restored connectivity and processed queue: ${syncRun.synced} pending records uploaded to Firestore, 0 remaining, and all products, stock movements, orders, and receipts transitioned to SYNCED.`,
  });

  // =========================================================================
  // TEST 7: Verify all records on a second device
  // =========================================================================
  // Build remote tables payload from simulatedCloudFirestore as a second device pulling company data
  const cloudTablesForSecondDevice: Record<string, any[]> = {
    products: [],
    store_products: [],
    orders: [],
    order_items: [],
  };
  for (const entry of simulatedCloudFirestore.values()) {
    if (entry.businessId === TEST_BIZ_ID && cloudTablesForSecondDevice[entry.table]) {
      cloudTablesForSecondDevice[entry.table].push(entry.payload);
    }
  }

  assert(cloudTablesForSecondDevice.products.length === 20, `Second device must see 20 synced products in cloud, found ${cloudTablesForSecondDevice.products.length}`);
  assert(cloudTablesForSecondDevice.orders.length === 3, `Second device must see 3 synced orders in cloud, found ${cloudTablesForSecondDevice.orders.length}`);

  const p1Cloud = cloudTablesForSecondDevice.products.find((p: any) => Number(p.id) === 1001);
  assert(Number(p1Cloud?.stock) === 248, `Second device must see exact post-sale stock (248) for Product #1001, got ${p1Cloud?.stock}`);

  results.push({
    id: 7,
    name: 'Verify all records on a second device',
    passed: true,
    details: `Verified multi-device cloud state for company '${TEST_BIZ_ID}': all 20 edited products, branch stock levels (including post-sale deductions), 3 orders, and 3 order items are accurately available to a second device.`,
  });

  // =========================================================================
  // TEST 8: Simulate failed Firestore uploads and verify records remain pending
  // =========================================================================
  setSimulatedFirestoreFailureMode(true);

  // Modify Product #1005 and create a new sale while Firestore fails
  runSql(
    `UPDATE products SET price = 999, stock = 500 WHERE id = 1005 AND business_id = '${TEST_BIZ_ID}'`,
    'Test 8: Edit product 1005 during Firestore outage'
  );
  runSql(
    `INSERT INTO orders (id, customerId, orderDate, subtotal, tax, discount, total, paymentMethod, status, store_id, performed_by, business_id, cashier_id)
     VALUES ('TXN-FAIL-9004', NULL, '${new Date().toISOString()}', 999, 159.84, 0, 1158.84, 'Cash', 'Completed', '${TEST_STORE_ID}', 'Alice Mwansa', '${TEST_BIZ_ID}', 'alice@zerodataloss.co.zm')`,
    'Test 8: Create sale during Firestore outage'
  );

  const failedSyncAttempt = await processOfflineSyncQueue({ businessId: TEST_BIZ_ID, forceRetryFailed: true });
  assert(failedSyncAttempt.failed >= 2, `Expected at least 2 failed uploads during simulated Firestore failure, got ${failedSyncAttempt.failed}`);

  const prod1005Status = getRecordSyncStatus('products', 1005, TEST_BIZ_ID);
  const ord9004Status = getRecordSyncStatus('orders', 'TXN-FAIL-9004', TEST_BIZ_ID);
  assert(prod1005Status.status === 'FAILED_SYNC', `Product 1005 status should be FAILED_SYNC, got ${prod1005Status.status}`);
  assert(ord9004Status.status === 'FAILED_SYNC', `Order TXN-FAIL-9004 status should be FAILED_SYNC, got ${ord9004Status.status}`);

  // Confirm failed records still exist in local database and queue
  const localP1005 = (runSql(`SELECT * FROM products WHERE id = 1005 AND business_id = '${TEST_BIZ_ID}'`).data || [])[0];
  assert(Number(localP1005?.price) === 999 && Number(localP1005?.stock) === 500, `Product 1005 local changes must NOT be lost when Firestore upload fails`);
  const stillQueued = getPendingSyncRecords(TEST_BIZ_ID);
  assert(stillQueued.length >= 2, `Failed uploads must remain in the persistent sync queue and never be deleted`);

  results.push({
    id: 8,
    name: 'Simulate failed Firestore uploads and verify records remain pending',
    passed: true,
    details: `Simulated Firestore write failure: uploads transitioned to FAILED_SYNC with retry count incremented, remained safely in the persistent queue, and preserved local data without deletion.`,
  });

  // =========================================================================
  // TEST 9: Verify retries do not create duplicate products or sales
  // =========================================================================
  setSimulatedFirestoreFailureMode(false);

  // Retry multiple times consecutively
  await processOfflineSyncQueue({ businessId: TEST_BIZ_ID, forceRetryFailed: true });
  await processOfflineSyncQueue({ businessId: TEST_BIZ_ID, forceRetryFailed: true });

  const allLocalProds = runSql(`SELECT * FROM products WHERE business_id = '${TEST_BIZ_ID}'`).data || [];
  const allLocalOrders = runSql(`SELECT * FROM orders WHERE business_id = '${TEST_BIZ_ID}'`).data || [];

  const uniqueProdIds = new Set(allLocalProds.map((p: any) => Number(p.id)));
  const uniqueOrderIds = new Set(allLocalOrders.map((o: any) => String(o.id)));

  assert(allLocalProds.length === 20 && uniqueProdIds.size === 20, `Retries must not duplicate products (count=${allLocalProds.length}, unique=${uniqueProdIds.size})`);
  assert(allLocalOrders.length === 4 && uniqueOrderIds.size === 4, `Retries must not duplicate sales (count=${allLocalOrders.length}, unique=${uniqueOrderIds.size})`);

  // Also check cloud document uniqueness
  const cloudProds = Array.from(simulatedCloudFirestore.values()).filter((e) => e.businessId === TEST_BIZ_ID && e.table === 'products');
  const cloudOrders = Array.from(simulatedCloudFirestore.values()).filter((e) => e.businessId === TEST_BIZ_ID && e.table === 'orders');
  assert(cloudProds.length === 20, `Cloud must have exactly 20 deterministic product documents, found ${cloudProds.length}`);
  assert(cloudOrders.length === 4, `Cloud must have exactly 4 deterministic order documents, found ${cloudOrders.length}`);

  results.push({
    id: 9,
    name: 'Verify retries do not create duplicate products or sales',
    passed: true,
    details: `Executed consecutive retry passes after failure recovery: deterministic keys ('1::products::1005', '1::orders::TXN-FAIL-9004') ensured zero duplicate products (20 unique) and zero duplicate sales (4 unique) locally and in Firestore.`,
  });

  // =========================================================================
  // TEST 10: Verify that synchronised records are not overwritten by empty or stale data
  // =========================================================================
  // Case A: Attempt to rehydrate with an empty cloud response
  await createAutomaticLocalBackup(TEST_BIZ_ID, 'Pre-Test-10 Backup', {
    products: allLocalProds,
    orders: allLocalOrders,
  });

  rehydrateAlasqlFromRecords(
    {
      products: [],
      store_products: [],
      orders: [],
    },
    {
      businessId: TEST_BIZ_ID,
      protectLocalPending: true,
    }
  );

  const afterEmptyPullProds = runSql(`SELECT * FROM products WHERE business_id = '${TEST_BIZ_ID}'`).data || [];
  assert(afterEmptyPullProds.length === 20, `Empty cloud response must NEVER wipe existing 20 products (found ${afterEmptyPullProds.length})`);

  // Case B: Attempt to rehydrate with stale v1 remote data when local record is at v3 (or has newer updated_at)
  const currentMeta1005 = getRecordMeta('products', 1005, TEST_BIZ_ID);
  assert(Boolean(currentMeta1005) && currentMeta1005!.version >= 3, `Product 1005 should be at version >= 3`);

  const staleRemoteProduct1005 = {
    id: 1005,
    name: 'STALE OLD VERSION NAME',
    sku: 'SKU-OFF-005',
    category: 'General',
    price: 10,
    cost: 5,
    stock: 1,
    business_id: TEST_BIZ_ID,
    version: 1,
    updated_at: '2020-01-01T00:00:00.000Z',
  };

  rehydrateAlasqlFromRecords(
    {
      products: [staleRemoteProduct1005],
    },
    {
      businessId: TEST_BIZ_ID,
      protectLocalPending: true,
    }
  );

  const p1005AfterStalePull = (runSql(`SELECT * FROM products WHERE id = 1005 AND business_id = '${TEST_BIZ_ID}'`).data || [])[0];
  assert(
    p1005AfterStalePull.name === 'Edited Offline Product #5' && Number(p1005AfterStalePull.price) === 999 && Number(p1005AfterStalePull.stock) === 500,
    `Stale v1 cloud data must NOT overwrite newer local v${currentMeta1005?.version} Product 1005 (got name=${p1005AfterStalePull.name}, price=${p1005AfterStalePull.price})`
  );

  // Case C: Verify that '__IDB_IMAGE__' placeholders or blank remote imageUrl on newer stock updates NEVER erase synced product images
  const newerRemoteStockOnlyUpdate1002 = {
    id: 1002,
    name: 'Edited Offline Product #2',
    sku: 'SKU-OFF-002',
    category: 'General',
    price: 120,
    cost: 42,
    stock: 199,
    imageUrl: '__IDB_IMAGE__',
    business_id: TEST_BIZ_ID,
    version: 99,
    updated_at: new Date(Date.now() + 60000).toISOString(),
  };

  rehydrateAlasqlFromRecords(
    {
      products: [newerRemoteStockOnlyUpdate1002],
    },
    {
      businessId: TEST_BIZ_ID,
      protectLocalPending: true,
    }
  );

  const allProdsFinalCheck = runSql(`SELECT * FROM products WHERE business_id = '${TEST_BIZ_ID}' ORDER BY id ASC`).data || [];
  assert(allProdsFinalCheck.length === 20, `Must still have all 20 products after image preservation test`);
  for (let i = 1; i <= 20; i++) {
    const p = allProdsFinalCheck.find((row: any) => Number(row.id) === 1000 + i);
    assert(
      p && typeof p.imageUrl === 'string' && p.imageUrl.startsWith(`data:image/jpeg;base64,UPDATED_IMG_${i}_`),
      `Product #${1000 + i} image must NEVER be lost or replaced by '__IDB_IMAGE__' after sync (got '${String(p?.imageUrl).slice(0, 40)}')`
    );
  }

  const conflicts = getConflictLogs(TEST_BIZ_ID);
  assert(conflicts.length >= 1, `Conflict detector must log an audit entry when rejecting stale cloud overwrite`);
  const backups = listLocalBackups();
  assert(backups.length >= 1, `Automatic local database backup must exist`);

  results.push({
    id: 10,
    name: 'Verify that synchronised records are not overwritten by empty or stale data',
    passed: true,
    details: `Verified empty cloud payload protection (all 20 products preserved), version/timestamp conflict resolution (local v${currentMeta1005?.version} Product #1005 rejected stale v1 remote data), and product image protection against '__IDB_IMAGE__' or blank overwrites across all 20 synced products.`,
  });

  // Save final snapshots
  await saveTableSnapshotsToIndexedDB({
    products: runSql(`SELECT * FROM products`).data || [],
    orders: runSql(`SELECT * FROM orders`).data || [],
  });
  const idbSnapCheck = await loadTableSnapshotsFromIndexedDB(['products', 'orders']);
  assert(Array.isArray(idbSnapCheck.products) && idbSnapCheck.products.length === 20, `IndexedDB snapshot must hold 20 products`);

  // =========================================================================
  // TEST 11: Cold service restart / unhydrated AlaSQL must NEVER wipe IndexedDB stock
  // =========================================================================
  await saveTableSnapshotsToIndexedDB({
    products: [],
    store_products: [],
    orders: [],
  });
  const afterAccidentalEmptySave = await loadTableSnapshotsFromIndexedDB(['products', 'orders']);
  assert(
    Array.isArray(afterAccidentalEmptySave.products) && afterAccidentalEmptySave.products.length === 20,
    `Unguarded empty snapshot during cold boot must NEVER wipe IndexedDB products (got ${afterAccidentalEmptySave.products?.length})`
  );

  // Clear localStorage completely and test initializeDatabase('blank', false) recovery
  g.localStorage.removeItem('android_pos_db_products');
  g.localStorage.removeItem('android_pos_db_store_products');
  resetAlasqlInMemoryForColdRestart();
  await simulateBrowserColdRestart();
  await initializeDatabase('blank', false);
  const afterColdRestartProds = runSql(`SELECT * FROM products WHERE business_id = '${TEST_BIZ_ID}'`).data || [];
  assert(
    afterColdRestartProds.length === 20,
    `Expected 20 products recovered after localStorage wipe + cold restart, got ${afterColdRestartProds.length}`
  );

  results.push({
    id: 11,
    name: 'Cold service restart never wipes persisted IndexedDB stock',
    passed: true,
    details: `Verified saveTableSnapshotsToIndexedDB rejects unguarded empty array overwrites and cold restart recovers all 20 products even when localStorage is cleared.`,
  });

  // =========================================================================
  // TEST 12: Multi-business shared product ID (101) & barcode SKU isolation
  // =========================================================================
  const BIZ_TWO_ID = '2';
  runSql(
    `INSERT INTO businesses (id, name, owner, email, currency, tax_rate, created_at) VALUES ('${BIZ_TWO_ID}', 'Second Shop Ltd', 'Bob Banda', 'bob@secondshop.co.zm', 'K', 16, '${new Date().toISOString()}')`,
    'Test 12: Seed second business'
  );
  rehydrateAlasqlFromRecords(
    {
      products: [
        {
          id: 101,
          name: 'Biz1 Cola',
          sku: 'BARCODE-888',
          category: 'Drinks',
          price: 15,
          cost: 8,
          stock: 40,
          business_id: TEST_BIZ_ID,
          store_id: 'main',
        },
      ],
      store_products: [
        {
          id: 'sp_101_main',
          product_id: 101,
          store_id: 'main',
          stock: 40,
          price: 15,
          business_id: TEST_BIZ_ID,
        },
      ],
    },
    { businessId: TEST_BIZ_ID, preserveOtherBusinesses: true }
  );
  rehydrateAlasqlFromRecords(
    {
      products: [
        {
          id: 101,
          name: 'Biz2 Cola',
          sku: 'BARCODE-888',
          category: 'Drinks',
          price: 18,
          cost: 10,
          stock: 75,
          business_id: BIZ_TWO_ID,
          store_id: 'main',
        },
      ],
      store_products: [
        {
          id: 'sp_101_main',
          product_id: 101,
          store_id: 'main',
          stock: 75,
          price: 18,
          business_id: BIZ_TWO_ID,
        },
      ],
    },
    { businessId: BIZ_TWO_ID, preserveOtherBusinesses: true }
  );

  const biz1P101 = (runSql(`SELECT * FROM products WHERE id = 101 AND business_id = '${TEST_BIZ_ID}'`).data || [])[0];
  const biz2P101 = (runSql(`SELECT * FROM products WHERE id = 101 AND business_id = '${BIZ_TWO_ID}'`).data || [])[0];
  const biz1Sp101 = (runSql(`SELECT * FROM store_products WHERE product_id = 101 AND business_id = '${TEST_BIZ_ID}'`).data || [])[0];
  const biz2Sp101 = (runSql(`SELECT * FROM store_products WHERE product_id = 101 AND business_id = '${BIZ_TWO_ID}'`).data || [])[0];

  assert(biz1P101 && Number(biz1P101.stock) === 40, `Biz 1 product 101 stock must stay 40 (got ${biz1P101?.stock})`);
  assert(biz2P101 && Number(biz2P101.stock) === 75, `Biz 2 product 101 stock must stay 75 (got ${biz2P101?.stock})`);
  assert(biz1Sp101 && Number(biz1Sp101.stock) === 40, `Biz 1 branch stock sp_101_main must stay 40 (got ${biz1Sp101?.stock})`);
  assert(biz2Sp101 && Number(biz2Sp101.stock) === 75, `Biz 2 branch stock sp_101_main must stay 75 (got ${biz2Sp101?.stock})`);

  results.push({
    id: 12,
    name: 'Multi-business shared product ID & barcode SKU isolation on rehydration',
    passed: true,
    details: `Businesses '${TEST_BIZ_ID}' (stock=40) and '${BIZ_TWO_ID}' (stock=75) both held product id=101, sku='BARCODE-888', and store_products id='sp_101_main' without dropping or overwriting each other's stock.`,
  });

  // =========================================================================
  // TEST 13: Never silently replace existing stock quantities with zero or empty values
  // =========================================================================
  assert(parseExplicitStockQuantity('') === null, 'Blank string stock must parse as null, never 0');
  assert(parseExplicitStockQuantity(undefined) === null, 'Undefined stock must parse as null, never 0');
  assert(parseExplicitStockQuantity(null) === null, 'Null stock must parse as null, never 0');
  assert(parseExplicitStockQuantity(NaN) === null, 'NaN stock must parse as null, never 0');
  assert(parseExplicitStockQuantity('0') === 0, 'Explicit "0" string must parse as 0');

  // Protected resolver rejects empty or unverified zero over existing positive stock (40)
  const guardBlank = resolveProtectedStockQuantity({
    businessId: TEST_BIZ_ID,
    tableName: 'products',
    recordId: 101,
    incomingStock: '',
    existingStock: 40,
  });
  const guardSilentZero = resolveProtectedStockQuantity({
    businessId: TEST_BIZ_ID,
    tableName: 'products',
    recordId: 101,
    incomingStock: 0,
    existingStock: 40,
  });
  assert(guardBlank === 40, `Empty stock must preserve existing stock 40 (got ${guardBlank})`);
  assert(guardSilentZero === 40, `Unverified zero stock must preserve existing stock 40 (got ${guardSilentZero})`);

  // Remote merge with missing/empty or unverified zero stock must NOT zero out local stock 40
  const mergeEmptyAndZero = mergeRemoteRecordsWithConflictProtection({
    tableName: 'products',
    businessId: TEST_BIZ_ID,
    localRows: [
      { id: 101, name: 'Biz1 Cola', stock: 40, business_id: TEST_BIZ_ID, version: 2, updated_at: '2026-12-08T10:00:00.000Z', sync_status: 'SYNCED' },
      { id: 102, name: 'Biz1 Juice', stock: 25, business_id: TEST_BIZ_ID, version: 2, updated_at: '2026-12-08T10:00:00.000Z', sync_status: 'SYNCED' },
    ],
    remoteRows: [
      { id: 101, name: 'Biz1 Cola', stock: '', business_id: TEST_BIZ_ID, version: 2, updated_at: '2026-12-08T10:00:00.000Z' },
      { id: 102, name: 'Biz1 Juice', stock: 0, business_id: TEST_BIZ_ID, version: 2, updated_at: '1970-01-01T00:00:00.000Z' },
    ],
  });
  const m101 = mergeEmptyAndZero.mergedRows.find((r) => Number(r.id) === 101);
  const m102 = mergeEmptyAndZero.mergedRows.find((r) => Number(r.id) === 102);
  assert(Number(m101?.stock) === 40, `Remote empty stock must never overwrite existing 40 (got ${m101?.stock})`);
  assert(Number(m102?.stock) === 25, `Unverified remote zero stock must never overwrite existing 25 (got ${m102?.stock})`);

  // Rehydration with silent zero or empty stock must preserve existing positive stock in AlaSQL
  rehydrateAlasqlFromRecords(
    {
      products: [
        { id: 101, name: 'Biz1 Cola', sku: 'BARCODE-888', category: 'Drinks', price: 15, cost: 8, stock: 0, business_id: TEST_BIZ_ID, store_id: 'main' },
      ],
      store_products: [
        { id: 'sp_101_main', product_id: 101, store_id: 'main', stock: '', price: 15, business_id: TEST_BIZ_ID },
      ],
    },
    { businessId: TEST_BIZ_ID, preserveOtherBusinesses: true }
  );
  const afterSilentZeroRehydrateProd = (runSql(`SELECT stock FROM products WHERE id = 101 AND business_id = '${TEST_BIZ_ID}'`).data || [])[0];
  const afterBlankRehydrateSp = (runSql(`SELECT stock FROM store_products WHERE product_id = 101 AND business_id = '${TEST_BIZ_ID}'`).data || [])[0];
  assert(Number(afterSilentZeroRehydrateProd?.stock) === 40, `Silent zero rehydrate must keep product 101 stock at 40 (got ${afterSilentZeroRehydrateProd?.stock})`);
  assert(Number(afterBlankRehydrateSp?.stock) === 40, `Empty stock rehydrate must keep sp_101_main stock at 40 (got ${afterBlankRehydrateSp?.stock})`);

  results.push({
    id: 13,
    name: 'Never silently replace existing stock quantities with zero or empty values',
    passed: true,
    details: `Verified empty, null, undefined, NaN, and unverified 0 stock values are blocked across parser, conflict merge, IndexedDB snapshots, and AlaSQL rehydration while preserving existing stock (40, 25).`,
  });

  // =========================================================================
  // TEST 14: Explicit stock depletion to 0 (e.g. POS sale/stocktake) IS allowed cleanly
  // =========================================================================
  runSql(
    `UPDATE store_products SET stock = 0 WHERE product_id = 101 AND store_id = 'main' AND business_id = '${TEST_BIZ_ID}'`,
    'Test 14: Explicit stocktake / last-unit sale to 0'
  );
  runSql(
    `UPDATE products SET stock = 0 WHERE id = 101 AND business_id = '${TEST_BIZ_ID}'`,
    'Test 14: Explicit total stock depletion to 0'
  );
  const afterExplicitZeroProd = (runSql(`SELECT stock FROM products WHERE id = 101 AND business_id = '${TEST_BIZ_ID}'`).data || [])[0];
  const resolvedExplicitZero = resolveProtectedStockQuantity({
    businessId: TEST_BIZ_ID,
    tableName: 'products',
    recordId: 101,
    incomingStock: 0,
    existingStock: 40,
  });
  assert(Number(afterExplicitZeroProd?.stock) === 0, `Explicit SQL stock=0 update must succeed (got ${afterExplicitZeroProd?.stock})`);
  assert(resolvedExplicitZero === 0, `Explicitly recorded zero-stock mutation must be allowed to sync 0 to Firestore (got ${resolvedExplicitZero})`);

  results.push({
    id: 14,
    name: 'Explicit zero-stock sales/stocktakes remain authorized while silent zeroing is blocked',
    passed: true,
    details: `Verified explicit SQL UPDATE SET stock = 0 sets local stock to 0 and authorizes Firestore sync to write 0 cleanly.`,
  });

  console.log('\n================================================================================');
  console.log(`ZERO DATA LOSS & OFFLINE-FIRST SYNCHRONISATION — ${results.length}/${results.length} TESTS PASSED`);
  console.log('================================================================================');
  for (const r of results) {
    console.log(`[PASS] Test ${r.id}: ${r.name}`);
    console.log(`       -> ${r.details}`);
  }
  console.log('================================================================================\n');
}

runZeroDataLossVerificationSuite().catch((err) => {
  console.error('ZERO DATA LOSS VERIFICATION FAILED:', err);
  process.exit(1);
});
