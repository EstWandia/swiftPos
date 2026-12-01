/* ══════════════════════════════════════════════════════════════
   SwiftPOS — Barcode Scanner (scanner.js)

   Strategy (in order of preference):
   1. Hardware scanner (USB / Bluetooth HID) — works anywhere
   2. BarcodeDetector API  — Chrome 83+, Android WebView, Edge
   3. ZXing-js (via CDN)  — Safari, iOS, Firefox, older Chrome
   4. Manual text entry   — always available as fallback

   Hardware scanners act as keyboards: they type the barcode very
   fast and finish with Enter. We listen globally for that pattern,
   so scans work with or without the camera overlay open, and
   whether or not an input is focused.
══════════════════════════════════════════════════════════════ */

// ── State ─────────────────────────────────────────────────────
let scannerStream = null;   // active MediaStream
let scannerActive = false;  // overlay is open
let scannerTimer = null;    // polling interval
let useFrontCam = false;    // camera facing mode
let zxingReader = null;     // ZXing reader instance
let useZxing = false;       // which engine to use
let lastScannedCode = '';   // debounce duplicate scans
let scanCooldown = false;   // short cooldown after each scan

// ── Hardware scanner detection (USB / Bluetooth HID) ──────────
// Scanners send characters with tiny gaps between keystrokes and
// end with Enter. Human typing is far slower than this.
let hwBuffer = '';
let hwLastKey = 0;
const HW_THRESHOLD_MS = 100;  // max gap between scanner keystrokes
// (Bluetooth can be slower than USB)
const HW_MIN_LENGTH = 4;      // min barcode length

// Capture phase so we see every key, including the very first
// character, regardless of which element has focus.
document.addEventListener('keydown', e => {
  if (e.ctrlKey || e.altKey || e.metaKey) return;

  const now = Date.now();
  if (now - hwLastKey > HW_THRESHOLD_MS) hwBuffer = '';  // too slow → human
  hwLastKey = now;

  if (e.key === 'Enter') {
    if (hwBuffer.length >= HW_MIN_LENGTH) {
      e.preventDefault();

      // If the scanner's characters landed in a focused input
      // (e.g. the search box), remove them again.
      const el = document.activeElement;
      if (el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA') &&
        typeof el.value === 'string' && el.value.endsWith(hwBuffer)) {
        el.value = el.value.slice(0, -hwBuffer.length);
        el.dispatchEvent(new Event('input', { bubbles: true }));
      }

      handleScanResult(hwBuffer.trim());
    }
    hwBuffer = '';
    return;
  }

  if (e.key.length === 1) hwBuffer += e.key;
}, true);

// ── Open / Close ──────────────────────────────────────────────
async function openScanner() {
  scannerActive = true;
  document.getElementById('scannerOverlay').classList.add('open');
  document.getElementById('scannerManualIn').value = '';
  setStatus('Starting camera…');
  await startCamera();
}

function closeScanner() {
  scannerActive = false;
  stopCamera();
  document.getElementById('scannerOverlay').classList.remove('open');
  document.getElementById('scannerOverlay').classList.remove('found');
  document.getElementById('scannerResult').classList.remove('show');
  clearInterval(scannerTimer);
  scannerTimer = null;
  lastScannedCode = '';
  scanCooldown = false;
}

// ── Camera ────────────────────────────────────────────────────
async function startCamera() {
  stopCamera();

  const facing = useFrontCam ? 'user' : 'environment';
  const constraints = {
    video: {
      facingMode: { ideal: facing },
      width: { ideal: 1280 },
      height: { ideal: 720 },
    }
  };

  try {
    scannerStream = await navigator.mediaDevices.getUserMedia(constraints);
    const video = document.getElementById('scannerVideo');
    video.srcObject = scannerStream;
    await video.play();

    // Decide which scanning engine to use
    if (typeof BarcodeDetector !== 'undefined') {
      const supported = await BarcodeDetector.getSupportedFormats();
      if (supported.length > 0) {
        useZxing = false;
        startBarcodeDetector(video);
        setStatus('Point camera at barcode');
        return;
      }
    }

    // Fallback: ZXing
    if (typeof ZXing !== 'undefined') {
      useZxing = true;
      startZxing(video);
      setStatus('Point camera at barcode');
    } else {
      setStatus('Camera ready — or use manual entry below');
    }

  } catch (err) {
    if (err.name === 'NotAllowedError') {
      setStatus('Camera permission denied — use manual entry');
    } else if (err.name === 'NotFoundError') {
      setStatus('No camera found — use manual entry');
    } else {
      setStatus('Camera error: ' + err.message);
      console.warn('Scanner camera error:', err);
    }
  }
}

function stopCamera() {
  clearInterval(scannerTimer);
  scannerTimer = null;
  if (scannerStream) {
    scannerStream.getTracks().forEach(t => t.stop());
    scannerStream = null;
  }
  if (zxingReader) {
    try { zxingReader.reset(); } catch (_) { }
    zxingReader = null;
  }
}

function flipCamera() {
  useFrontCam = !useFrontCam;
  startCamera();
}

// ── Engine 1: BarcodeDetector (Chrome / Android) ──────────────
function startBarcodeDetector(video) {
  const formats = [
    'code_128', 'code_39', 'code_93', 'ean_13', 'ean_8',
    'qr_code', 'upc_a', 'upc_e', 'pdf417', 'data_matrix', 'aztec', 'itf'
  ];
  const detector = new BarcodeDetector({ formats });

  scannerTimer = setInterval(async () => {
    if (!scannerActive || scanCooldown) return;
    if (video.readyState < 2) return;

    try {
      const barcodes = await detector.detect(video);
      if (barcodes.length > 0) {
        const code = barcodes[0].rawValue;
        if (code && code !== lastScannedCode) {
          handleScanResult(code);
        }
      }
    } catch (_) { }
  }, 200); // 5fps detection
}

// ── Engine 2: ZXing-js (Safari / iOS / Firefox) ───────────────
function startZxing(video) {
  try {
    zxingReader = new ZXing.BrowserMultiFormatReader();
    const canvas = document.getElementById('scannerCanvas');
    const ctx = canvas.getContext('2d');

    scannerTimer = setInterval(() => {
      if (!scannerActive || scanCooldown) return;
      if (video.readyState < 2) return;

      canvas.width = video.videoWidth || 640;
      canvas.height = video.videoHeight || 480;
      ctx.drawImage(video, 0, 0, canvas.width, canvas.height);

      try {
        const result = zxingReader.decodeFromCanvas(canvas);
        if (result) {
          const code = result.getText();
          if (code && code !== lastScannedCode) {
            handleScanResult(code);
          }
        }
      } catch (_) {
        // ZXing throws NotFoundException when nothing found — expected, ignore
      }
    }, 300);
  } catch (e) {
    console.warn('ZXing init failed:', e);
    setStatus('Camera ready — use manual entry below');
  }
}

// ── Handle a successfully decoded barcode ─────────────────────
// Works for camera scans, hardware scans, and manual entry.
// The cooldown is ALWAYS released after a delay, even when the
// camera overlay is closed (needed for hardware scanners).
async function handleScanResult(code) {
  if (scanCooldown) return;
  scanCooldown = true;
  lastScannedCode = code;

  // Brief haptic feedback on mobile
  if (navigator.vibrate) navigator.vibrate(80);

  setStatus('Looking up: ' + code);

  // Release the cooldown after `ms`; only touch the overlay UI if it is open
  const release = (ms) => {
    setTimeout(() => {
      if (scannerActive) {
        const overlay = document.getElementById('scannerOverlay');
        overlay.classList.remove('found');
        document.getElementById('scannerResult').classList.remove('show');
        setStatus('Point camera at barcode');
      }
      scanCooldown = false;
      lastScannedCode = '';
    }, ms);
  };

  try {
    const { item } = await API.get(`/api/items/sku/${encodeURIComponent(code)}`);

    // Check out of stock
    if (item.track_stock && parseFloat(item.stock_qty) <= 0) {
      showToast(`❌ ${item.name} is out of stock`, 'error');
      setStatus('Out of stock: ' + item.name);
      release(2000);
      return;
    }

    // Show success flash in scanner (visible only when overlay is open)
    const overlay = document.getElementById('scannerOverlay');
    overlay.classList.add('found');
    document.getElementById('srName').textContent = item.emoji + ' ' + item.name;
    document.getElementById('srPrice').textContent = fmt(item.on_sale && item.sale_price ? item.sale_price : item.price);
    document.getElementById('scannerResult').classList.add('show');

    // Add to cart
    const effPrice = item.on_sale && item.sale_price ? parseFloat(item.sale_price) : parseFloat(item.price);
    addToCart({
      id: item.id, name: item.name, sku: item.sku,
      emoji: item.emoji, price: effPrice,
      tax_rate: item.tax_rate || 0,
      track_stock: item.track_stock, stock_qty: item.stock_qty,
      sold_by_half: item.sold_by_half || 0
    });

    setStatus('✓ Added: ' + item.name);

    // Hardware scan with no overlay open → give feedback via toast
    if (!scannerActive) showToast(`✓ Added: ${item.name}`);

    release(1500);

  } catch (err) {
    // Item not found
    if (navigator.vibrate) navigator.vibrate([80, 60, 80]); // double buzz = not found
    setStatus('Not found: ' + code);
    showToast(`Barcode not found: ${code}`, 'error');
    release(2200);
  }
}

// ── Manual entry fallback ─────────────────────────────────────
async function manualScan() {
  const val = document.getElementById('scannerManualIn').value.trim();
  if (!val) return;
  document.getElementById('scannerManualIn').value = '';
  await handleScanResult(val);
}

// ── Also handle scanMode() called from elsewhere (backwards compat) ──
function scanMode() { openScanner(); }

// ── Helper ────────────────────────────────────────────────────
function setStatus(msg) {
  const el = document.getElementById('scannerStatus');
  if (el) el.textContent = msg;
}

// ── Keyboard shortcut: press F2 or Ctrl+B to open scanner ─────
document.addEventListener('keydown', e => {
  if (e.key === 'F2' || (e.ctrlKey && e.key === 'b')) {
    e.preventDefault();
    if (scannerActive) closeScanner(); else openScanner();
  }
  if (e.key === 'Escape' && scannerActive) closeScanner();
});