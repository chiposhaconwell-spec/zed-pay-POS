import React, { useEffect, useId, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Html5Qrcode } from 'html5-qrcode';
import { Camera, X, Flashlight, ImagePlus, CheckCircle2, RefreshCw } from 'lucide-react';

interface BarcodeScannerModalProps {
  isOpen: boolean;
  onClose: () => void;
  onDetected: (barcode: string) => void;
  title?: string;
  subtitle?: string;
}

function playScanBeep() {
  try {
    const AudioCtx = window.AudioContext || (window as any).webkitAudioContext;
    if (!AudioCtx) return;
    const ctx = new AudioCtx();
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(1046.5, ctx.currentTime);
    gain.gain.setValueAtTime(0.08, ctx.currentTime);
    gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.14);
    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start();
    osc.stop(ctx.currentTime + 0.15);
    setTimeout(() => ctx.close().catch(() => {}), 250);
  } catch {
    // Ignore audio context restriction errors
  }
}

export default function BarcodeScannerModal({
  isOpen,
  onClose,
  onDetected,
  title = 'Camera Barcode Scanner',
  subtitle = 'Point camera at product barcode (EAN/UPC/Code128/QR) to capture SKU automatically',
}: BarcodeScannerModalProps) {
  const rawId = useId().replace(/[^a-zA-Z0-9_-]/g, '');
  const readerElementId = `stock-barcode-reader-${rawId}`;

  const [cameras, setCameras] = useState<Array<{ id: string; label: string }>>([]);
  const [selectedCameraId, setSelectedCameraId] = useState<string>('');
  const [cameraError, setCameraError] = useState<string | null>(null);
  const [isInitializing, setIsInitializing] = useState<boolean>(false);
  const [torchSupported, setTorchSupported] = useState<boolean>(false);
  const [torchOn, setTorchOn] = useState<boolean>(false);
  const [capturedCode, setCapturedCode] = useState<string | null>(null);
  const [manualBarcode, setManualBarcode] = useState<string>('');
  const [retryToken, setRetryToken] = useState<number>(0);

  const scannerRef = useRef<Html5Qrcode | null>(null);
  const handledRef = useRef<boolean>(false);
  const onDetectedRef = useRef(onDetected);
  const onCloseRef = useRef(onClose);

  useEffect(() => {
    onDetectedRef.current = onDetected;
  }, [onDetected]);

  useEffect(() => {
    onCloseRef.current = onClose;
  }, [onClose]);

  const stopScannerSafely = async (instance: Html5Qrcode | null) => {
    if (!instance) return;
    try {
      if (instance.isScanning) {
        await instance.stop();
      }
    } catch {
      // Ignore stop errors during teardown
    }
    try {
      instance.clear();
    } catch {
      // Ignore clear errors
    }
  };

  useEffect(() => {
    if (!isOpen) {
      handledRef.current = false;
      setCapturedCode(null);
      setCameraError(null);
      setTorchSupported(false);
      setTorchOn(false);
      setManualBarcode('');
      return;
    }

    let cancelled = false;
    handledRef.current = false;
    setCapturedCode(null);
    setCameraError(null);
    setIsInitializing(true);
    setTorchSupported(false);
    setTorchOn(false);

    const startScanner = async () => {
      try {
        const camList = await Html5Qrcode.getCameras();
        if (cancelled) return;

        if (!camList || camList.length === 0) {
          setCameraError('No camera detected on this device. You can capture a photo of the barcode or enter it below.');
          setIsInitializing(false);
          return;
        }

        setCameras(camList);

        let targetCamId = selectedCameraId;
        if (!targetCamId || !camList.some((c) => c.id === targetCamId)) {
          const preferred =
            camList.find((c) => /back|rear|environment/i.test(c.label || '')) ||
            camList[camList.length - 1] ||
            camList[0];
          targetCamId = preferred.id;
          setSelectedCameraId(targetCamId);
        }

        // Wait one tick so the DOM node is definitely mounted
        await new Promise((r) => setTimeout(r, 60));
        if (cancelled) return;

        const el = document.getElementById(readerElementId);
        if (!el) {
          setIsInitializing(false);
          return;
        }

        const scanner = new Html5Qrcode(readerElementId, {
          verbose: false,
          useBarCodeDetectorIfSupported: true,
          experimentalFeatures: {
            useBarCodeDetectorIfSupported: true,
          },
        });
        scannerRef.current = scanner;

        await scanner.start(
          targetCamId,
          {
            fps: 12,
            qrbox: (viewfinderWidth, viewfinderHeight) => {
              const boxWidth = Math.max(180, Math.min(Math.round(viewfinderWidth * 0.84), 320));
              const boxHeight = Math.max(96, Math.min(Math.round(viewfinderHeight * 0.48), 160));
              return { width: boxWidth, height: boxHeight };
            },
            videoConstraints: {
              facingMode: 'environment',
              focusMode: 'continuous',
            } as MediaTrackConstraints,
          },
          (decodedText) => {
            if (cancelled || handledRef.current) return;
            const cleaned = String(decodedText || '').trim();
            if (!cleaned) return;
            handledRef.current = true;
            setCapturedCode(cleaned);
            playScanBeep();
            stopScannerSafely(scanner).finally(() => {
              if (scannerRef.current === scanner) {
                scannerRef.current = null;
              }
              onDetectedRef.current(cleaned);
              onCloseRef.current();
            });
          },
          () => {
            // Silent per-frame miss
          }
        );

        if (cancelled) {
          await stopScannerSafely(scanner);
          return;
        }

        setIsInitializing(false);

        try {
          const capabilities: any = scanner.getRunningTrackCapabilities();
          if (capabilities && capabilities.torch) {
            setTorchSupported(true);
          }
        } catch {
          setTorchSupported(false);
        }
      } catch (err: any) {
        if (cancelled) return;
        setIsInitializing(false);
        const msg = err?.message || String(err || 'Camera unavailable');
        setCameraError(
          `Could not start live camera (${msg}). Grant camera permission or use "Scan Photo" / manual entry below.`
        );
      }
    };

    startScanner();

    return () => {
      cancelled = true;
      const active = scannerRef.current;
      scannerRef.current = null;
      stopScannerSafely(active);
    };
  }, [isOpen, selectedCameraId, retryToken, readerElementId]);

  const handleToggleTorch = async () => {
    const scanner = scannerRef.current;
    if (!scanner || !scanner.isScanning) return;
    const nextState = !torchOn;
    try {
      await scanner.applyVideoConstraints({
        advanced: [{ torch: nextState } as any],
      });
      setTorchOn(nextState);
    } catch {
      // Torch unsupported in active stream
    }
  };

  const handleScanImageFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;

    setCameraError(null);
    let tempScanner: Html5Qrcode | null = null;
    try {
      // Stop live stream briefly before scanning static image file on the container
      if (scannerRef.current) {
        await stopScannerSafely(scannerRef.current);
        scannerRef.current = null;
      }
      tempScanner = new Html5Qrcode(readerElementId, {
        verbose: false,
        useBarCodeDetectorIfSupported: true,
        experimentalFeatures: { useBarCodeDetectorIfSupported: true },
      });
      const result = await tempScanner.scanFile(file, false);
      const cleaned = String(result || '').trim();
      if (!cleaned) {
        setCameraError('No barcode found in that photo. Try getting closer with good lighting.');
        return;
      }
      handledRef.current = true;
      setCapturedCode(cleaned);
      playScanBeep();
      onDetected(cleaned);
      onClose();
    } catch {
      setCameraError('Could not read a barcode from that photo. Ensure the barcode is sharp and centered.');
    } finally {
      if (tempScanner) {
        try {
          tempScanner.clear();
        } catch {}
      }
    }
  };

  const handleManualSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const cleaned = manualBarcode.trim();
    if (!cleaned) return;
    onDetected(cleaned);
    onClose();
  };

  if (!isOpen) return null;

  const modalContent = (
    <div className="fixed inset-0 bg-slate-950/80 backdrop-blur-xs flex items-center justify-center p-3 z-[140] select-none">
      <div className="bg-slate-900 border border-slate-700 text-white rounded-2xl shadow-2xl w-full max-w-md overflow-hidden flex flex-col max-h-[92dvh]">
        {/* Header */}
        <div className="px-4 py-3 bg-slate-950 border-b border-slate-800 flex items-center justify-between gap-2 shrink-0">
          <div className="flex items-center gap-2 min-w-0">
            <div className="p-1.5 rounded-lg bg-emerald-500/15 text-emerald-400 shrink-0">
              <Camera size={16} className="animate-pulse" />
            </div>
            <div className="min-w-0 text-left">
              <h3 className="text-xs font-black uppercase tracking-wider text-emerald-400 truncate">
                {title}
              </h3>
              <p className="text-[10px] text-slate-400 truncate">{subtitle}</p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="p-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-300 hover:text-white cursor-pointer shrink-0"
            aria-label="Close barcode scanner"
          >
            <X size={16} />
          </button>
        </div>

        <div className="p-4 flex flex-col gap-3 overflow-y-auto">
          {capturedCode && (
            <div className="p-2.5 bg-emerald-950/70 border border-emerald-600 rounded-xl flex items-center gap-2 text-xs font-bold text-emerald-300">
              <CheckCircle2 size={16} className="shrink-0" />
              <span>Captured Barcode: <strong className="font-mono text-white">{capturedCode}</strong></span>
            </div>
          )}

          {cameraError && (
            <div className="p-2.5 bg-rose-950/60 border border-rose-800 rounded-xl text-[11px] text-rose-200 flex items-start justify-between gap-2">
              <span className="leading-snug">{cameraError}</span>
              <button
                type="button"
                onClick={() => setRetryToken((t) => t + 1)}
                className="px-2 py-1 bg-rose-800 hover:bg-rose-700 text-white rounded-lg text-[10px] font-bold uppercase shrink-0 flex items-center gap-1 cursor-pointer"
              >
                <RefreshCw size={11} /> Retry
              </button>
            </div>
          )}

          {/* Camera Preview Box */}
          <div className="relative bg-black rounded-xl overflow-hidden border border-slate-700 min-h-[220px] flex items-center justify-center">
            <div id={readerElementId} className="w-full bg-black min-h-[220px]" />

            {isInitializing && !cameraError && (
              <div className="absolute inset-0 bg-slate-950/80 flex flex-col items-center justify-center gap-2 text-xs text-slate-300 pointer-events-none">
                <Camera size={24} className="text-emerald-400 animate-pulse" />
                <span className="font-bold">Starting camera lens...</span>
              </div>
            )}

            {/* Wide 1D + 2D Reticle */}
            {!cameraError && (
              <div className="absolute inset-0 pointer-events-none flex items-center justify-center">
                <div className="w-[78%] max-w-[300px] h-[120px] border-2 border-emerald-400/40 rounded-xl relative">
                  <div className="absolute top-0 left-0 w-4 h-4 border-t-2 border-l-2 border-emerald-400 rounded-tl" />
                  <div className="absolute top-0 right-0 w-4 h-4 border-t-2 border-r-2 border-emerald-400 rounded-tr" />
                  <div className="absolute bottom-0 left-0 w-4 h-4 border-b-2 border-l-2 border-emerald-400 rounded-bl" />
                  <div className="absolute bottom-0 right-0 w-4 h-4 border-b-2 border-r-2 border-emerald-400 rounded-br" />
                  <div className="absolute left-2 right-2 h-0.5 bg-emerald-400/90 top-1/2 -translate-y-1/2 animate-pulse shadow-sm shadow-emerald-400" />
                </div>
              </div>
            )}
          </div>

          {/* Camera Lens Controls & Photo Fallback */}
          <div className="flex flex-wrap items-center justify-between gap-2 bg-slate-950/70 border border-slate-800 rounded-xl p-2.5">
            {cameras.length > 1 ? (
              <select
                value={selectedCameraId}
                onChange={(e) => setSelectedCameraId(e.target.value)}
                className="flex-1 min-w-[140px] bg-slate-900 border border-slate-700 rounded-lg px-2 py-1.5 text-[11px] font-semibold text-slate-200 focus:outline-hidden"
              >
                {cameras.map((cam, idx) => (
                  <option key={cam.id} value={cam.id}>
                    {cam.label || `Camera ${idx + 1}`}
                  </option>
                ))}
              </select>
            ) : (
              <span className="text-[10px] font-mono text-slate-400 uppercase font-bold">
                {cameras.length === 1 ? cameras[0].label || 'Default Camera' : 'Camera Ready'}
              </span>
            )}

            <div className="flex items-center gap-1.5">
              {torchSupported && (
                <button
                  type="button"
                  onClick={handleToggleTorch}
                  className={`px-2.5 py-1.5 rounded-lg text-[10px] font-black uppercase flex items-center gap-1 cursor-pointer border transition-colors ${
                    torchOn
                      ? 'bg-amber-400 text-slate-950 border-amber-300'
                      : 'bg-slate-800 text-slate-200 border-slate-700 hover:bg-slate-700'
                  }`}
                >
                  <Flashlight size={12} />
                  {torchOn ? 'Light On' : 'Flash'}
                </button>
              )}

              <label className="px-2.5 py-1.5 rounded-lg text-[10px] font-black uppercase bg-indigo-600 hover:bg-indigo-500 text-white flex items-center gap-1 cursor-pointer">
                <ImagePlus size={12} />
                <span>Scan Photo</span>
                <input
                  type="file"
                  accept="image/*"
                  capture="environment"
                  onChange={handleScanImageFile}
                  className="hidden"
                />
              </label>
            </div>
          </div>

          {/* USB / Manual Barcode Fallback */}
          <form onSubmit={handleManualSubmit} className="flex items-center gap-2">
            <input
              type="text"
              value={manualBarcode}
              onChange={(e) => setManualBarcode(e.target.value)}
              placeholder="Or scan with USB scanner / type barcode..."
              className="flex-1 px-3 py-2 bg-slate-800 border border-slate-700 rounded-lg text-xs font-mono text-white placeholder-slate-400 focus:outline-hidden focus:border-emerald-500"
            />
            <button
              type="submit"
              disabled={!manualBarcode.trim()}
              className="px-3 py-2 bg-emerald-600 hover:bg-emerald-500 disabled:opacity-40 text-white rounded-lg text-[11px] font-black uppercase cursor-pointer"
            >
              Use Code
            </button>
          </form>
        </div>
      </div>
    </div>
  );

  return typeof document !== 'undefined' ? createPortal(modalContent, document.body) : modalContent;
}
