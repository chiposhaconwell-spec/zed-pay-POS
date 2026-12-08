import { Capacitor, registerPlugin } from '@capacitor/core';

export interface PairedBluetoothPrinter {
  id: string;
  name: string;
  address: string;
  transport: 'ble' | 'classic' | 'dual' | 'rawbt' | 'unknown';
  source: 'android_bonded' | 'web_bluetooth_paired' | 'web_bluetooth_saved' | 'manual_registered';
  isLikelyPrinter: boolean;
  deviceClassLabel?: string;
  connected?: boolean;
  nativeDevice?: any;
}

export interface BluetoothDiscoveryResult {
  platform: 'android' | 'web';
  supported: boolean;
  enabled: boolean;
  permissionGranted: boolean;
  canEnumerateAllPaired: boolean;
  bluetoothBlockedByPolicy?: boolean;
  devices: PairedBluetoothPrinter[];
  notice?: string;
}

interface NativePairedDeviceRaw {
  id?: string;
  address?: string;
  name?: string;
  transport?: 'ble' | 'classic' | 'dual' | 'unknown';
  deviceClassLabel?: string;
  isLikelyPrinter?: boolean;
}

interface BluetoothPrinterPluginInterface {
  getPairedDevices(): Promise<{
    supported: boolean;
    enabled: boolean;
    permissionGranted: boolean;
    devices: NativePairedDeviceRaw[];
    error?: string;
  }>;
  openBluetoothSettings(): Promise<{ opened: boolean }>;
  printEscPos(options: { address: string; dataBase64: string }): Promise<{
    printed: boolean;
    bytesSent: number;
    address: string;
  }>;
}

const BluetoothPrinter = registerPlugin<BluetoothPrinterPluginInterface>('BluetoothPrinter');

const PAIRED_DEVICES_STORAGE_KEY = 'pos_gadget_paired_bluetooth_devices_v1';
const SELECTED_PRINTER_STORAGE_PREFIX = 'pos_selected_hardware_printer_';
const GADGET_PRINTER_CONFIG_KEY = 'pos_gadget_printer_config_v1';

export interface GadgetPrinterConfig {
  printerName: string;
  printerInterface: string;
  printerStatus: 'Linked' | 'Not Linked';
  autoPrintReceipt: boolean;
  paperWidth?: '58mm' | '80mm';
  deviceId?: string;
  deviceAddress?: string;
  transport?: 'ble' | 'classic' | 'dual' | 'rawbt' | 'unknown';
  updatedAt?: string;
}

export const BLE_PRINTER_OPTIONAL_SERVICES = [
  '000018f0-0000-1000-8000-00805f9b34fb', // Standard BLE thermal printer service
  '0000e7e1-0000-1000-8000-00805f9b34fb', // Custom ESC/POS BLE service
  '49535343-fe7d-4ae5-8fa9-9fafd205e455', // ISSC transparent UART service
  '0000ff00-0000-1000-8000-00805f9b34fb', // Common Chinese 58mm/80mm BLE printer service
  'e7810a71-73ae-499d-8c15-faa9aef0c3f2', // Star / POS BLE printer service
  '0000ae30-0000-1000-8000-00805f9b34fb', // Cat/mini thermal printer service
];

// In-memory cache of live Web BluetoothDevice handles & writable characteristics shared across views
const liveWebBluetoothDevices = new Map<string, any>();
const liveWebBluetoothChars = new Map<string, any>();

export function saveGadgetPrinterConfig(config: GadgetPrinterConfig | null): void {
  try {
    if (!config) {
      localStorage.removeItem(GADGET_PRINTER_CONFIG_KEY);
      return;
    }
    localStorage.setItem(
      GADGET_PRINTER_CONFIG_KEY,
      JSON.stringify({
        ...config,
        updatedAt: new Date().toISOString(),
      })
    );
  } catch {}
}

export function loadGadgetPrinterConfig(): GadgetPrinterConfig | null {
  try {
    const raw = localStorage.getItem(GADGET_PRINTER_CONFIG_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return null;
    return {
      printerName: String(parsed.printerName || ''),
      printerInterface: String(parsed.printerInterface || 'Bluetooth Low Energy (BLE)'),
      printerStatus: parsed.printerStatus === 'Linked' ? 'Linked' : 'Not Linked',
      autoPrintReceipt: parsed.autoPrintReceipt !== false,
      paperWidth: parsed.paperWidth === '80mm' ? '80mm' : parsed.paperWidth === '58mm' ? '58mm' : undefined,
      deviceId: parsed.deviceId ? String(parsed.deviceId) : undefined,
      deviceAddress: parsed.deviceAddress ? String(parsed.deviceAddress) : undefined,
      transport: parsed.transport,
      updatedAt: parsed.updatedAt,
    };
  } catch {
    return null;
  }
}

export function getCachedWebBluetoothChar(deviceId?: string): any | null {
  if (deviceId && liveWebBluetoothChars.has(deviceId)) {
    return liveWebBluetoothChars.get(deviceId);
  }
  if (liveWebBluetoothChars.size === 1) {
    return Array.from(liveWebBluetoothChars.values())[0];
  }
  return null;
}

export function clearCachedWebBluetoothDevice(deviceId?: string): void {
  if (deviceId) {
    liveWebBluetoothChars.delete(deviceId);
  } else {
    liveWebBluetoothChars.clear();
  }
}

export function isNativeAndroidPlatform(): boolean {
  return Capacitor.isNativePlatform() && Capacitor.getPlatform() === 'android';
}

export function isAndroidMobileBrowser(): boolean {
  if (typeof navigator === 'undefined') return false;
  return /android/i.test(navigator.userAgent || '');
}

export function isEmbeddedIframeContext(): boolean {
  try {
    return typeof window !== 'undefined' && window.self !== window.top;
  } catch {
    return true;
  }
}

export function isPermissionsPolicyError(msg: string): boolean {
  const lower = String(msg || '').toLowerCase();
  return (
    lower.includes('permissions policy') ||
    lower.includes('feature policy') ||
    lower.includes('disallowed by permissions') ||
    lower.includes('bluetooth" is disallowed')
  );
}

export function isBluetoothBlockedByPermissionsPolicy(): boolean {
  if (isNativeAndroidPlatform()) return false;
  if (typeof document === 'undefined') return false;
  try {
    const docAny = document as any;
    const policy = docAny.permissionsPolicy || docAny.featurePolicy;
    if (policy && typeof policy.allowsFeature === 'function') {
      if (policy.allowsFeature('bluetooth') === false) {
        return true;
      }
    }
  } catch {
    // ignore policy inspection errors
  }
  return false;
}

export function getStandaloneAppUrl(): string {
  if (typeof window === 'undefined') return '';
  return window.location.href;
}

export function looksLikeThermalPrinterName(name: string): boolean {
  const n = String(name || '').toLowerCase();
  return (
    n.includes('print') ||
    n.includes('pos') ||
    n.includes('epson') ||
    n.includes('bixolon') ||
    n.includes('star') ||
    n.includes('xprinter') ||
    n.includes('rongta') ||
    n.includes('zpos') ||
    n.includes('mpt') ||
    n.includes('mtp') ||
    n.includes('thermal') ||
    n.includes('58') ||
    n.includes('80') ||
    n.includes('spp') ||
    n.includes('esc') ||
    n.includes('sunmi') ||
    n.includes('gprinter') ||
    n.includes('goojprt') ||
    n.includes('pt-') ||
    n.includes('xp-') ||
    n.includes('rp-')
  );
}

export function formatHardwarePrinterValue(printer: Pick<PairedBluetoothPrinter, 'name' | 'address' | 'id'>): string {
  const cleanName = String(printer.name || 'Bluetooth Device').trim();
  const ident = String(printer.address || printer.id || '').trim();
  if (!ident || cleanName.includes(ident)) {
    return cleanName.slice(0, 200);
  }
  const shortIdent = ident.length > 24 ? `${ident.slice(0, 12)}...` : ident;
  return `${cleanName} (${shortIdent})`.slice(0, 200);
}

function loadSavedWebPairedDevices(): PairedBluetoothPrinter[] {
  try {
    const raw = localStorage.getItem(PAIRED_DEVICES_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((d: any) => d && (d.id || d.address))
      .map((d: any) => ({
        id: String(d.id || d.address),
        name: String(d.name || 'Paired Bluetooth Device'),
        address: String(d.address || d.id),
        transport: (
          d.transport === 'classic' || d.transport === 'ble' || d.transport === 'dual' || d.transport === 'rawbt'
            ? d.transport
            : 'ble'
        ) as PairedBluetoothPrinter['transport'],
        source: (d.source === 'manual_registered' ? 'manual_registered' : 'web_bluetooth_saved') as PairedBluetoothPrinter['source'],
        isLikelyPrinter: Boolean(d.isLikelyPrinter || looksLikeThermalPrinterName(d.name || '')),
        deviceClassLabel:
          d.deviceClassLabel ||
          (d.transport === 'rawbt'
            ? 'Android RawBT Bridge'
            : d.transport === 'classic'
              ? 'Bluetooth Classic (SPP)'
              : 'Bluetooth BLE'),
        connected: false,
        nativeDevice: liveWebBluetoothDevices.get(String(d.id || d.address)),
      }));
  } catch {
    return [];
  }
}

function persistWebPairedDevices(devices: PairedBluetoothPrinter[]): void {
  try {
    const serializable = devices.map((d) => ({
      id: d.id,
      name: d.name,
      address: d.address,
      transport: d.transport,
      source: d.source,
      isLikelyPrinter: d.isLikelyPrinter,
      deviceClassLabel: d.deviceClassLabel,
    }));
    localStorage.setItem(PAIRED_DEVICES_STORAGE_KEY, JSON.stringify(serializable));
  } catch {
    // ignore storage quota failures
  }
}

/**
 * Registers a paired Bluetooth thermal printer manually on this gadget so cashiers can link
 * Classic SPP / RawBT / BLE printers even when running inside an embedded preview frame.
 */
export async function addManualBluetoothPrinterOnGadget(params: {
  name: string;
  address?: string;
  transport?: 'ble' | 'classic' | 'dual' | 'rawbt';
}): Promise<{ printer: PairedBluetoothPrinter; discovery: BluetoothDiscoveryResult }> {
  const cleanName = String(params.name || '').trim() || 'Bluetooth Thermal Printer';
  const cleanAddr =
    String(params.address || '').trim() ||
    `BT-${cleanName.replace(/[^A-Za-z0-9]/g, '').toUpperCase().slice(0, 10) || Date.now()}`;
  const transport = params.transport || (isAndroidMobileBrowser() ? 'rawbt' : 'ble');
  const id = cleanAddr;

  const entry: PairedBluetoothPrinter = {
    id,
    address: cleanAddr,
    name: cleanName,
    transport,
    source: 'manual_registered',
    isLikelyPrinter: true,
    deviceClassLabel:
      transport === 'rawbt'
        ? 'Android RawBT Thermal Bridge'
        : transport === 'classic'
          ? 'Bluetooth Classic (SPP / RFCOMM)'
          : 'Bluetooth LE (Manual)',
    connected: false,
  };

  const existing = loadSavedWebPairedDevices().filter(
    (d) => d.id !== entry.id && d.name.toLowerCase() !== entry.name.toLowerCase()
  );
  persistWebPairedDevices([entry, ...existing]);

  const discovery = await listPairedBluetoothDevicesOnGadget();
  return { printer: entry, discovery };
}

export function saveSelectedPrinterMetadata(businessId: string | undefined, printer: PairedBluetoothPrinter | null): void {
  const key = `${SELECTED_PRINTER_STORAGE_PREFIX}${businessId || 'default'}`;
  try {
    if (!printer) {
      localStorage.removeItem(key);
      return;
    }
    localStorage.setItem(
      key,
      JSON.stringify({
        id: printer.id,
        name: printer.name,
        address: printer.address,
        transport: printer.transport,
        optionValue: formatHardwarePrinterValue(printer),
      })
    );
  } catch {}
}

export function getSelectedPrinterMetadata(businessId: string | undefined): {
  id: string;
  name: string;
  address: string;
  transport: string;
  optionValue: string;
} | null {
  const key = `${SELECTED_PRINTER_STORAGE_PREFIX}${businessId || 'default'}`;
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return null;
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function sortPairedDevices(list: PairedBluetoothPrinter[]): PairedBluetoothPrinter[] {
  return [...list].sort((a, b) => {
    if (a.isLikelyPrinter !== b.isLikelyPrinter) return a.isLikelyPrinter ? -1 : 1;
    if (Boolean(a.connected) !== Boolean(b.connected)) return a.connected ? -1 : 1;
    return a.name.localeCompare(b.name);
  });
}

/**
 * Discovers ALL paired Bluetooth devices available on this gadget.
 * - On native Android: returns every bonded Classic/BLE/Dual Bluetooth device on the gadget via BluetoothAdapter.getBondedDevices().
 * - On Web / PWA: queries navigator.bluetooth.getDevices() for paired devices authorized on this origin and merges saved gadget devices.
 */
export async function listPairedBluetoothDevicesOnGadget(): Promise<BluetoothDiscoveryResult> {
  if (isNativeAndroidPlatform()) {
    try {
      const res = await BluetoothPrinter.getPairedDevices();
      const mapped: PairedBluetoothPrinter[] = (res.devices || []).map((d) => {
        const addr = String(d.address || d.id || '');
        const name = String(d.name || addr || 'Bluetooth Device');
        return {
          id: addr || name,
          address: addr,
          name,
          transport: d.transport || 'classic',
          source: 'android_bonded',
          isLikelyPrinter: Boolean(d.isLikelyPrinter || looksLikeThermalPrinterName(name)),
          deviceClassLabel: d.deviceClassLabel || 'Paired Bluetooth',
          connected: false,
        };
      });

      let notice: string | undefined;
      if (!res.supported) {
        notice = 'Bluetooth adapter was not detected on this Android gadget.';
      } else if (!res.permissionGranted) {
        notice = res.error || 'Grant "Nearby devices" (Bluetooth) permission to list paired Bluetooth devices on this gadget.';
      } else if (!res.enabled) {
        notice = 'Bluetooth is turned off on this gadget. Turn on Bluetooth to list paired devices.';
      } else if (mapped.length === 0) {
        notice = 'No paired Bluetooth devices found on this gadget yet. Pair your printer in Android Bluetooth settings and tap Refresh.';
      }

      return {
        platform: 'android',
        supported: Boolean(res.supported),
        enabled: Boolean(res.enabled),
        permissionGranted: Boolean(res.permissionGranted),
        canEnumerateAllPaired: true,
        devices: sortPairedDevices(mapped),
        notice,
      };
    } catch (err: any) {
      return {
        platform: 'android',
        supported: true,
        enabled: false,
        permissionGranted: false,
        canEnumerateAllPaired: true,
        devices: [],
        notice: err?.message || 'Unable to query Android paired Bluetooth devices.',
      };
    }
  }

  // Web / PWA path
  const nav = typeof navigator !== 'undefined' ? (navigator as any) : null;
  const bt = nav?.bluetooth;
  const savedDevices = loadSavedWebPairedDevices();
  const mergedMap = new Map<string, PairedBluetoothPrinter>();

  for (const d of savedDevices) {
    mergedMap.set(d.id, d);
  }

  let canGetDevices = false;
  let bluetoothSupported = Boolean(bt);
  let bluetoothBlockedByPolicy = isBluetoothBlockedByPermissionsPolicy();
  let notice: string | undefined;

  if (bt && typeof bt.getDevices === 'function' && !bluetoothBlockedByPolicy) {
    canGetDevices = true;
    try {
      const permittedDevices: any[] = await bt.getDevices();
      for (const dev of permittedDevices) {
        if (!dev?.id) continue;
        liveWebBluetoothDevices.set(dev.id, dev);
        const name = String(dev.name || `BLE Device (${String(dev.id).slice(0, 8)})`);
        mergedMap.set(dev.id, {
          id: String(dev.id),
          address: String(dev.id),
          name,
          transport: 'ble',
          source: 'web_bluetooth_paired',
          isLikelyPrinter: looksLikeThermalPrinterName(name),
          deviceClassLabel: 'Bluetooth LE (Paired)',
          connected: Boolean(dev.gatt?.connected),
          nativeDevice: dev,
        });
      }
      persistWebPairedDevices(Array.from(mergedMap.values()));
    } catch (err: any) {
      const msg = String(err?.message || err || '');
      if (isPermissionsPolicyError(msg)) {
        bluetoothBlockedByPolicy = true;
      } else {
        notice = msg || 'Browser blocked reading paired Bluetooth devices in this frame.';
      }
    }
  }

  const devices = sortPairedDevices(Array.from(mergedMap.values()));

  if (bluetoothBlockedByPolicy) {
    notice =
      'Direct Bluetooth scanning is blocked inside this embedded preview frame. Open the app directly in Chrome (full screen) to pair via Web Bluetooth, or add your paired Bluetooth printer manually below.';
  } else if (!bluetoothSupported) {
    notice =
      'Web Bluetooth is unavailable in this browser. Open the app in Chrome/Edge (HTTPS), install the Android APK, or add your Bluetooth printer manually using Android RawBT Bridge below.';
  } else if (devices.length === 0) {
    notice = canGetDevices
      ? 'Browsers hide OS-paired Bluetooth devices until authorized once. Tap "Pair / Link Bluetooth Printer" to view and select Bluetooth devices on your gadget, or add one manually below.'
      : 'Tap "Pair / Link Bluetooth Printer" to select a Bluetooth printer from your gadget, or add one manually below.';
  }

  return {
    platform: 'web',
    supported: bluetoothSupported,
    enabled: bluetoothSupported && !bluetoothBlockedByPolicy,
    permissionGranted: !bluetoothBlockedByPolicy,
    canEnumerateAllPaired: canGetDevices && !bluetoothBlockedByPolicy,
    bluetoothBlockedByPolicy,
    devices,
    notice,
  };
}

/**
 * Opens the gadget's Bluetooth device selector / OS Bluetooth pairing flow.
 * - On Web: opens navigator.bluetooth.requestDevice({ acceptAllDevices: true }) so all Bluetooth devices on the gadget appear.
 * - On Android: refreshes bonded devices (prompting runtime permission if needed) or opens Android Bluetooth Settings.
 */
export async function pairOrPickBluetoothDeviceOnGadget(options?: {
  openNativeSettings?: boolean;
}): Promise<{
  printer: PairedBluetoothPrinter | null;
  discovery?: BluetoothDiscoveryResult;
  error?: string;
  blockedByPolicy?: boolean;
}> {
  if (isNativeAndroidPlatform()) {
    if (options?.openNativeSettings) {
      try {
        await BluetoothPrinter.openBluetoothSettings();
      } catch (err: any) {
        return { printer: null, error: err?.message || 'Unable to open Android Bluetooth settings.' };
      }
    }
    const discovery = await listPairedBluetoothDevicesOnGadget();
    return {
      printer: discovery.devices[0] || null,
      discovery,
      error: discovery.permissionGranted ? undefined : discovery.notice,
    };
  }

  if (isBluetoothBlockedByPermissionsPolicy()) {
    const discovery = await listPairedBluetoothDevicesOnGadget();
    return {
      printer: null,
      discovery: { ...discovery, bluetoothBlockedByPolicy: true },
      blockedByPolicy: true,
      error:
        'Bluetooth pairing is blocked inside the embedded preview window. Tap "Open Full App in Browser" below to pair directly in Chrome, or add your Bluetooth printer manually.',
    };
  }

  const nav = typeof navigator !== 'undefined' ? (navigator as any) : null;
  if (!nav?.bluetooth || typeof nav.bluetooth.requestDevice !== 'function') {
    return {
      printer: null,
      blockedByPolicy: isEmbeddedIframeContext(),
      error:
        'Web Bluetooth is unavailable in this browser or embedded frame. Open the app directly in Chrome/Edge (HTTPS), use the Android APK, or add your Bluetooth printer manually below.',
    };
  }

  try {
    const device = await nav.bluetooth.requestDevice({
      acceptAllDevices: true,
      optionalServices: BLE_PRINTER_OPTIONAL_SERVICES,
    });

    if (!device) {
      return { printer: null, error: 'No Bluetooth device selected.' };
    }

    liveWebBluetoothDevices.set(device.id, device);
    const name = String(device.name || `Bluetooth Device (${String(device.id).slice(0, 8)})`);
    const entry: PairedBluetoothPrinter = {
      id: String(device.id),
      address: String(device.id),
      name,
      transport: 'ble',
      source: 'web_bluetooth_paired',
      isLikelyPrinter: looksLikeThermalPrinterName(name),
      deviceClassLabel: 'Bluetooth LE (Paired)',
      connected: Boolean(device.gatt?.connected),
      nativeDevice: device,
    };

    const existing = loadSavedWebPairedDevices().filter((d) => d.id !== entry.id);
    persistWebPairedDevices([entry, ...existing]);

    const discovery = await listPairedBluetoothDevicesOnGadget();
    return { printer: entry, discovery };
  } catch (err: any) {
    const msg = String(err?.message || err || '');
    if (msg.toLowerCase().includes('cancelled') || msg.toLowerCase().includes('canceled')) {
      return { printer: null };
    }
    if (isPermissionsPolicyError(msg)) {
      const discovery = await listPairedBluetoothDevicesOnGadget();
      return {
        printer: null,
        discovery: { ...discovery, bluetoothBlockedByPolicy: true },
        blockedByPolicy: true,
        error:
          'Bluetooth pairing is blocked inside the embedded preview window. Tap "Open Full App in Browser" below to pair directly in Chrome, or add your Bluetooth printer manually.',
      };
    }
    return { printer: null, error: msg || 'Bluetooth device pairing failed.' };
  }
}

export async function openGadgetBluetoothSettings(): Promise<void> {
  if (isNativeAndroidPlatform()) {
    await BluetoothPrinter.openBluetoothSettings();
  }
}

export function removeSavedWebBluetoothDevice(id: string): void {
  const existing = loadSavedWebPairedDevices().filter((d) => d.id !== id);
  persistWebPairedDevices(existing);
  liveWebBluetoothDevices.delete(id);
}

/**
 * Connects to a Web Bluetooth BLE printer GATT server and locates a writable ESC/POS characteristic.
 */
export async function connectWebBluetoothGattPrinter(
  printerOrDevice: PairedBluetoothPrinter | any
): Promise<{ device: any; writeChar: any }> {
  let device = printerOrDevice?.gatt ? printerOrDevice : printerOrDevice?.nativeDevice;

  if (!device && printerOrDevice?.id) {
    device = liveWebBluetoothDevices.get(printerOrDevice.id);
  }

  if (!device && typeof navigator !== 'undefined' && (navigator as any).bluetooth?.getDevices) {
    const list: any[] = await (navigator as any).bluetooth.getDevices();
    device = list.find(
      (d) =>
        d.id === printerOrDevice?.id ||
        d.id === printerOrDevice?.address ||
        (printerOrDevice?.name && d.name === printerOrDevice.name)
    );
  }

  if (!device) {
    throw new Error(
      'No active Bluetooth handle for this printer in the current browser tab. Click "Show / Pair Gadget Bluetooth" to reconnect it.'
    );
  }

  liveWebBluetoothDevices.set(device.id, device);
  const server = device.gatt?.connected ? device.gatt : await device.gatt?.connect();
  if (!server) {
    throw new Error('GATT server connection handshake failed.');
  }

  const services = await server.getPrimaryServices();
  let foundCharacteristics: any[] = [];
  for (const service of services) {
    try {
      const chars = await service.getCharacteristics();
      foundCharacteristics = [...foundCharacteristics, ...chars];
    } catch {
      // ignore inaccessible services
    }
  }

  const writeChar = foundCharacteristics.find(
    (c) => c.properties?.write || c.properties?.writeWithoutResponse
  );
  if (!writeChar) {
    throw new Error('Connected to Bluetooth device, but no writable ESC/POS print characteristic was exposed.');
  }

  liveWebBluetoothChars.set(device.id, writeChar);
  device.addEventListener?.('gattserverdisconnected', () => {
    liveWebBluetoothChars.delete(device.id);
  });

  return { device, writeChar };
}

function uint8ArrayToBase64(bytes: Uint8Array): string {
  let binary = '';
  const len = bytes.byteLength;
  for (let i = 0; i < len; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

function dispatchViaAndroidRawBt(bytes: Uint8Array): boolean {
  try {
    if (typeof document === 'undefined') return false;
    const b64 = uint8ArrayToBase64(bytes);
    const link = document.createElement('a');
    link.href = `rawbt:base64,${b64}`;
    link.style.display = 'none';
    document.body.appendChild(link);
    link.click();
    setTimeout(() => {
      try {
        if (link.parentNode) link.parentNode.removeChild(link);
      } catch {}
    }, 500);
    return true;
  } catch {
    return false;
  }
}

/**
 * Sends raw ESC/POS bytes to a paired hardware Bluetooth printer on Android native,
 * Android RawBT thermal bridge, or Web Bluetooth GATT.
 */
export async function sendEscPosToHardwarePrinter(params: {
  printer?: PairedBluetoothPrinter | null;
  addressOrId?: string;
  printerInterface?: string;
  writeChar?: any;
  bytes: Uint8Array;
}): Promise<{ dispatched: boolean; method: 'android_rfcomm' | 'android_rawbt' | 'web_ble' | 'none'; error?: string }> {
  const { printer, addressOrId, printerInterface, writeChar, bytes } = params;
  const targetAddr = printer?.address || addressOrId || '';
  const ifaceLower = String(printerInterface || '').toLowerCase();

  if (isNativeAndroidPlatform()) {
    if (!targetAddr) {
      return { dispatched: false, method: 'none', error: 'No paired Android Bluetooth device address selected.' };
    }
    try {
      await BluetoothPrinter.printEscPos({
        address: targetAddr,
        dataBase64: uint8ArrayToBase64(bytes),
      });
      return { dispatched: true, method: 'android_rfcomm' };
    } catch (err: any) {
      return {
        dispatched: false,
        method: 'android_rfcomm',
        error: err?.message || 'Failed sending ESC/POS stream over Android Bluetooth.',
      };
    }
  }

  // Android RawBT Bluetooth Thermal Bridge (works in Android mobile Chrome & Classic SPP printers)
  if (printer?.transport === 'rawbt' || ifaceLower.includes('rawbt')) {
    const sent = dispatchViaAndroidRawBt(bytes);
    if (sent) {
      return { dispatched: true, method: 'android_rawbt' };
    }
    return {
      dispatched: false,
      method: 'android_rawbt',
      error: 'Unable to invoke Android RawBT Bluetooth print bridge on this device.',
    };
  }

  try {
    let charToUse = writeChar || getCachedWebBluetoothChar(printer?.id || targetAddr);
    if (!charToUse && (printer || addressOrId)) {
      const target: any = printer || { id: addressOrId, address: addressOrId };
      const conn = await connectWebBluetoothGattPrinter(target);
      charToUse = conn.writeChar;
    }
    if (!charToUse) {
      return { dispatched: false, method: 'none', error: 'No active Web Bluetooth write characteristic.' };
    }
    const writeChunks = async (characteristic: any) => {
      const chunkSize = 20;
      for (let i = 0; i < bytes.length; i += chunkSize) {
        const chunk = bytes.slice(i, i + chunkSize);
        if (typeof characteristic.writeValueWithoutResponse === 'function' && characteristic.properties?.writeWithoutResponse) {
          await characteristic.writeValueWithoutResponse(chunk);
        } else {
          await characteristic.writeValue(chunk);
        }
      }
    };
    try {
      await writeChunks(charToUse);
    } catch (writeErr) {
      // Retry once by re-establishing GATT characteristic in case peripheral slept between receipts
      if (printer || addressOrId) {
        clearCachedWebBluetoothDevice(printer?.id || targetAddr);
        const target: any = printer || { id: addressOrId, address: addressOrId };
        const conn = await connectWebBluetoothGattPrinter(target);
        await writeChunks(conn.writeChar);
      } else {
        throw writeErr;
      }
    }
    return { dispatched: true, method: 'web_ble' };
  } catch (err: any) {
    const msg = String(err?.message || err || '');
    if (isPermissionsPolicyError(msg)) {
      if (isAndroidMobileBrowser()) {
        const sent = dispatchViaAndroidRawBt(bytes);
        if (sent) {
          return { dispatched: true, method: 'android_rawbt' };
        }
      }
      return {
        dispatched: false,
        method: 'web_ble',
        error: 'Web Bluetooth is blocked inside the embedded preview. Open the full app directly in Chrome or switch interface to Android RawBT Bridge.',
      };
    }
    return {
      dispatched: false,
      method: 'web_ble',
      error: msg || 'Web Bluetooth print transfer failed.',
    };
  }
}
