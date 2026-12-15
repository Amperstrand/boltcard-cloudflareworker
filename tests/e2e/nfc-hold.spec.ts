import { test, expect } from "@playwright/test";
import { buildNfcUrl } from "./support/mock-ndef-reader.js";

/**
 * Single source of truth for every hold state's status text in the browser spec.
 * Must match the state table in docs/nfc-reader-hold.md.
 */
const EXPECTED_STATUS_TABLE = [
  { state: "held", reason: "", text: "NFC: held" },
  { state: "held", reason: "page hidden", text: "NFC: held, page hidden" },
  { state: "idle", reason: "", text: "NFC: tap the page to start" },
  { state: "released", reason: "", text: "NFC: released" },
  { state: "released", reason: "hold off", text: "NFC: released (hold off)" },
  { state: "refused", reason: "permission denied", text: "NFC: refused (permission denied)" },
  { state: "unavailable", reason: "Web NFC not supported", text: "NFC: unavailable" },
  { state: "lost", reason: "Retrying\u2026", text: "NFC: lost (Retrying\u2026)" },
  { state: "lost", reason: "Tap to resume", text: "NFC: lost \u2014 tap to resume" },
] as const;

function statusFor(state: string, reason = ""): string {
  const row = EXPECTED_STATUS_TABLE.find((r) => r.state === state && r.reason === reason);
  if (!row) throw new Error(`Missing EXPECTED_STATUS_TABLE entry for (${state}, ${reason})`);
  return row.text;
}

/**
 * Chrome-faithful fake NDEFReader for testing continuous NFC reader hold (#128):
 * - Permission rules (nfc_permission_context.cc / ndef_reader.cc):
 *   - 'denied': scan() rejects with NotAllowedError ("NFC permission request denied.").
 *   - 'prompt': scan() without user activation rejects with the same NotAllowedError;
 *     with user activation, grants ('granted') or denies ('denied') per grantOnPrompt.
 *   - 'granted': scan() succeeds without requiring a user gesture.
 * - Visibility rules (nfc_host.cc / NfcImpl.java):
 *   - hidden suspends NFC operations while keeping active watches registered;
 *   - visible resumes NFC operations automatically with no new scan() call.
 * - Reading error rules (nfc_proxy.cc / NfcImpl.java):
 *   - readingerror notifies active readers without removing or stopping the scan.
 */
const CHROME_MOCK_NFC_SCRIPT = `
(function() {
  var URI_PREFIX_TABLE = [
    '', 'http://www.', 'https://www.', 'http://', 'https://',
    'tel:', 'mailto:', 'ftp://anonymous:anonymous@', 'ftp://ftp.',
    'ftps://', 'sftp://', 'smb://', 'nfs://', 'ftp://', 'dav://',
    'news:', 'telnet://', 'imap:', 'rtsp://', 'urn:', 'pop:',
    'sip:', 'sips:', 'tftp:', 'btspp://', 'btl2cap://', 'btgoep://',
    'tcpobex://', 'irdaobex://', 'file://', 'urn:epc:id:',
    'urn:epc:tag:', 'urn:epc:pat:', 'urn:epc:raw:', 'urn:epc:', 'urn:nfc:'
  ];

  function encodeNdefUrlRecord(url) {
    var prefixCode = -1;
    for (var i = 0; i < URI_PREFIX_TABLE.length; i++) {
      if (url.indexOf(URI_PREFIX_TABLE[i]) === 0) {
        prefixCode = i;
        break;
      }
    }
    var encoder = new TextEncoder();
    var payload;
    if (prefixCode >= 0) {
      var remainder = url.substring(URI_PREFIX_TABLE[prefixCode].length);
      var body = encoder.encode(remainder);
      payload = new Uint8Array(1 + body.length);
      payload[0] = prefixCode;
      payload.set(body, 1);
    } else {
      payload = encoder.encode(url);
    }
    return payload.buffer;
  }

  var initialPerm = window.__nfcInitialPermission || 'granted';
  var grantOnPrompt = window.__nfcGrantOnPrompt !== false;

  var origSetTimeout = window.setTimeout.bind(window);
  var currentInputEvent = null;
  var mock = {
    readers: [],
    scanCount: 0,
    abortCount: 0,
    timerCount: 0,
    suspended: document.visibilityState === 'hidden',
    permissionState: initialPerm,
    grantOnPrompt: grantOnPrompt,
    nextScanError: null,
    failAllScansWith: null,
    deferNextScans: false,
    pendingScans: [],
    lastScanTrigger: null,
    simulateTap: function(url, serialNumber) {
      if (mock.suspended) return 0;
      var active = mock.readers.slice();
      var event = {
        serialNumber: serialNumber || '04:b1:00:00:00:00:01',
        message: {
          records: [{
            recordType: 'url',
            mediaType: '',
            id: '',
            data: encodeNdefUrlRecord(url),
            encoding: 'utf-8',
            lang: '',
          }],
        },
      };
      var delivered = 0;
      for (var i = 0; i < active.length; i++) {
        if (active[i]._active && typeof active[i].onreading === 'function') {
          delivered++;
          try { active[i].onreading(event); } catch (e) {}
        }
      }
      return delivered;
    },
    simulateReadingError: function() {
      if (mock.suspended) return 0;
      var active = mock.readers.slice();
      var delivered = 0;
      for (var i = 0; i < active.length; i++) {
        if (active[i]._active && typeof active[i].onreadingerror === 'function') {
          delivered++;
          try { active[i].onreadingerror(new Event('readingerror')); } catch (e) {}
        }
      }
      return delivered;
    },
    activeCount: function() {
      return mock.readers.filter(function(r) { return r._active; }).length;
    },
  };
  window.__nfcHoldMock = mock;

  ['pointerdown', 'pointerup', 'touchend', 'mousedown', 'keydown'].forEach(function(evtType) {
    window.addEventListener(evtType, function(e) {
      var info = {
        type: e.type,
        pointerType: e.pointerType || '',
        userActivation: !!(navigator.userActivation && navigator.userActivation.isActive),
      };
      currentInputEvent = info;
      origSetTimeout(function() {
        if (currentInputEvent === info) currentInputEvent = null;
      }, 0);
    }, { capture: true, passive: true });
    window.addEventListener(evtType, function() {
      currentInputEvent = null;
    }, { capture: false, passive: true });
  });

  window.setTimeout = function(fn, delay) {
    mock.timerCount++;
    return origSetTimeout.apply(window, arguments);
  };

  document.addEventListener('visibilitychange', function() {
    mock.suspended = document.visibilityState === 'hidden';
  }, true);

  function hasTransientActivation() {
    if (navigator.userActivation) {
      return !!navigator.userActivation.isActive;
    }
    return false;
  }

  function MockNDEFReader() {
    this.onreading = null;
    this.onreadingerror = null;
    this._active = false;
  }

  MockNDEFReader.prototype.scan = function(options) {
    var self = this;
    var signal = options && options.signal ? options.signal : null;
    mock.scanCount++;
    mock.lastScanTrigger = currentInputEvent;

    if (mock.deferNextScans) {
      return new Promise(function(resolve, reject) {
        var settled = false;
        var entry = {
          reader: self,
          signal: signal,
          aborted: !!(signal && signal.aborted),
          resolve: function() {
            if (settled) return;
            settled = true;
            if (!entry.aborted) {
              self._active = true;
              mock.readers.push(self);
            }
            resolve();
          },
          reject: function(err) {
            if (settled) return;
            settled = true;
            reject(err || new DOMException('Aborted', 'AbortError'));
          },
        };
        if (signal) {
          signal.addEventListener('abort', function() {
            entry.aborted = true;
            if (self._active) {
              self._active = false;
              mock.abortCount++;
              var idx = mock.readers.indexOf(self);
              if (idx !== -1) mock.readers.splice(idx, 1);
            }
          });
        }
        mock.pendingScans.push(entry);
      });
    }

    return new Promise(function(resolve, reject) {
      if (signal && signal.aborted) {
        reject(new DOMException('Aborted', 'AbortError'));
        return;
      }

      var errSpec = mock.failAllScansWith || mock.nextScanError;
      if (mock.nextScanError) {
        mock.nextScanError = null;
      }
      if (errSpec) {
        reject(new DOMException(errSpec.message || errSpec.name, errSpec.name));
        return;
      }

      if (mock.permissionState === 'denied') {
        reject(new DOMException('NFC permission request denied.', 'NotAllowedError'));
        return;
      }
      if (mock.permissionState === 'prompt') {
        if (!hasTransientActivation()) {
          reject(new DOMException('NFC permission request denied.', 'NotAllowedError'));
          return;
        }
        if (mock.grantOnPrompt) {
          mock.permissionState = 'granted';
        } else {
          mock.permissionState = 'denied';
          reject(new DOMException('NFC permission request denied.', 'NotAllowedError'));
          return;
        }
      }

      self._active = true;
      mock.readers.push(self);

      if (signal) {
        signal.addEventListener('abort', function() {
          if (self._active) {
            self._active = false;
            mock.abortCount++;
            var idx = mock.readers.indexOf(self);
            if (idx !== -1) mock.readers.splice(idx, 1);
          }
        });
      }
      resolve();
    });
  };

  window.NDEFReader = MockNDEFReader;

  if (navigator.permissions && navigator.permissions.query) {
    var orig = navigator.permissions.query.bind(navigator.permissions);
    navigator.permissions.query = function(desc) {
      if (desc && desc.name === 'nfc') {
        return Promise.resolve({ state: mock.permissionState, onchange: null });
      }
      return orig(desc);
    };
  }
})();
`;

async function setVisibility(page: import("@playwright/test").Page, state: "hidden" | "visible") {
  await page.evaluate((nextState) => {
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      get: () => nextState,
    });
    document.dispatchEvent(new Event("visibilitychange"));
  }, state);
}

type PendingScanEntry = {
  aborted: boolean;
  resolve: () => void;
  reject: (err?: unknown) => void;
};

type ScanTriggerInfo = {
  type: string;
  pointerType: string;
  userActivation: boolean;
};

type HoldMockApi = {
  scanCount: number;
  abortCount: number;
  timerCount: number;
  suspended: boolean;
  permissionState: "granted" | "prompt" | "denied";
  grantOnPrompt: boolean;
  nextScanError: { name: string; message?: string } | null;
  failAllScansWith: { name: string; message?: string } | null;
  deferNextScans: boolean;
  pendingScans: PendingScanEntry[];
  lastScanTrigger: ScanTriggerInfo | null;
  simulateTap: (url: string, serial?: string) => number;
  simulateReadingError: () => number;
  activeCount: () => number;
};

async function getMockStats(page: import("@playwright/test").Page) {
  return page.evaluate(() => {
    const m = (window as unknown as { __nfcHoldMock: HoldMockApi }).__nfcHoldMock;
    return {
      scanCount: m.scanCount,
      abortCount: m.abortCount,
      timerCount: m.timerCount,
      suspended: m.suspended,
      permissionState: m.permissionState,
      activeCount: m.activeCount(),
      pendingCount: m.pendingScans.length,
      lastScanTrigger: m.lastScanTrigger,
    };
  });
}

test.describe("NFC continuous reader hold (#128)", () => {
  test.beforeEach(async ({ page }) => {
    await page.addInitScript({ content: CHROME_MOCK_NFC_SCRIPT });
  });

  test("after a reading, scan stays active and a second reading is delivered a second later", async ({
    page,
  }) => {
    await page.goto("/debug", { waitUntil: "domcontentloaded" });

    await expect(page.locator("#nfc-hold-bar")).toHaveAttribute("data-nfc-hold-state", "held", {
      timeout: 5000,
    });
    await expect(page.locator("#nfc-hold-status")).toHaveText(statusFor("held"));

    await page.evaluate(() => {
      (window as unknown as { __tapUrls: string[] }).__tapUrls = [];
      const scanner = (window as unknown as {
        createNfcScanner: (o: unknown) => { scan: () => Promise<void> };
      }).createNfcScanner({
        continuous: true,
        debounceMs: 0,
        onTap: (t: { url: string }) => {
          (window as unknown as { __tapUrls: string[] }).__tapUrls.push(t.url);
        },
      });
      scanner.scan();
    });

    const url1 = buildNfcUrl(page.url(), "00000000000000000000000000000001", "1111111111111111");
    const url2 = buildNfcUrl(page.url(), "00000000000000000000000000000002", "2222222222222222");

    const delivered1 = await page.evaluate((u) => {
      return (window as unknown as { __nfcHoldMock: HoldMockApi }).__nfcHoldMock.simulateTap(u);
    }, url1);
    expect(delivered1).toBe(1);

    const afterFirst = await getMockStats(page);
    expect(afterFirst.activeCount).toBe(1);

    await page.waitForTimeout(1000);
    const delivered2 = await page.evaluate((u) => {
      return (window as unknown as { __nfcHoldMock: HoldMockApi }).__nfcHoldMock.simulateTap(u);
    }, url2);
    expect(delivered2).toBe(1);

    const received = await page.evaluate(() => (window as unknown as { __tapUrls: string[] }).__tapUrls);
    expect(received.length).toBe(2);
  });

  test("reading error keeps scan active with no abort, no second scan, and no delay; next reading arrives", async ({
    page,
  }) => {
    await page.goto("/debug", { waitUntil: "domcontentloaded" });
    await expect(page.locator("#nfc-hold-bar")).toHaveAttribute("data-nfc-hold-state", "held", {
      timeout: 5000,
    });

    await page.evaluate(() => {
      const w = window as unknown as {
        __tapUrls: string[];
        __readErrors: number;
        createNfcScanner: (o: unknown) => { scan: () => Promise<void> };
      };
      w.__tapUrls = [];
      w.__readErrors = 0;
      const scanner = w.createNfcScanner({
        continuous: true,
        debounceMs: 0,
        onError: (_err: Error, phase: string) => {
          if (phase === "scan") w.__readErrors++;
        },
        onTap: (t: { url: string }) => {
          w.__tapUrls.push(t.url);
        },
      });
      return scanner.scan();
    });

    const before = await getMockStats(page);
    expect(before.activeCount).toBe(1);

    const errDelivered = await page.evaluate(() => {
      return (window as unknown as { __nfcHoldMock: HoldMockApi }).__nfcHoldMock.simulateReadingError();
    });
    expect(errDelivered).toBe(1);

    const afterErrImmediate = await getMockStats(page);
    expect(afterErrImmediate.activeCount).toBe(1);
    expect(afterErrImmediate.abortCount).toBe(before.abortCount);
    expect(afterErrImmediate.scanCount).toBe(before.scanCount);
    expect(afterErrImmediate.timerCount).toBe(before.timerCount);

    // Wait longer than the old 200 ms retry delay to confirm nothing was scheduled
    await page.waitForTimeout(400);

    const afterWait = await getMockStats(page);
    expect(afterWait.activeCount).toBe(1);
    expect(afterWait.abortCount).toBe(before.abortCount);
    expect(afterWait.scanCount).toBe(before.scanCount);
    expect(afterWait.timerCount).toBe(before.timerCount);

    await expect(page.locator("#nfc-hold-bar")).toHaveAttribute("data-nfc-hold-state", "held");
    await expect(page.locator("#nfc-hold-status")).toHaveText(statusFor("held"));

    const readErrors = await page.evaluate(
      () => (window as unknown as { __readErrors: number }).__readErrors
    );
    expect(readErrors).toBe(1);

    const urlAfterErr = buildNfcUrl(page.url(), "00000000000000000000000000000003", "3333333333333333");
    const delivered = await page.evaluate((u) => {
      return (window as unknown as { __nfcHoldMock: HoldMockApi }).__nfcHoldMock.simulateTap(u);
    }, urlAfterErr);
    expect(delivered).toBe(1);

    const received = await page.evaluate(() => (window as unknown as { __tapUrls: string[] }).__tapUrls);
    expect(received.length).toBe(1);
  });

  test("hidden keeps the scan and reports held, page hidden; visible resumes with no new scan call", async ({
    page,
  }) => {
    await page.goto("/debug", { waitUntil: "domcontentloaded" });
    await expect(page.locator("#nfc-hold-bar")).toHaveAttribute("data-nfc-hold-state", "held", {
      timeout: 5000,
    });
    await expect(page.locator("#nfc-hold-status")).toHaveText(statusFor("held"));

    await page.evaluate(() => {
      const w = window as unknown as {
        __tapUrls: string[];
        createNfcScanner: (o: unknown) => { scan: () => Promise<void> };
      };
      w.__tapUrls = [];
      const scanner = w.createNfcScanner({
        continuous: true,
        debounceMs: 0,
        onTap: (t: { url: string }) => {
          w.__tapUrls.push(t.url);
        },
      });
      return scanner.scan();
    });

    const beforeHide = await getMockStats(page);
    expect(beforeHide.activeCount).toBe(1);

    await setVisibility(page, "hidden");
    await expect(page.locator("#nfc-hold-bar")).toHaveAttribute("data-nfc-hold-state", "held");
    await expect(page.locator("#nfc-hold-status")).toHaveText(statusFor("held", "page hidden"));

    const whileHidden = await getMockStats(page);
    expect(whileHidden.suspended).toBe(true);
    expect(whileHidden.activeCount).toBe(1);
    expect(whileHidden.abortCount).toBe(beforeHide.abortCount);
    expect(whileHidden.scanCount).toBe(beforeHide.scanCount);

    await setVisibility(page, "visible");
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await expect(page.locator("#nfc-hold-bar")).toHaveAttribute("data-nfc-hold-state", "held");
    await expect(page.locator("#nfc-hold-status")).toHaveText(statusFor("held"));

    const afterVisible = await getMockStats(page);
    expect(afterVisible.suspended).toBe(false);
    expect(afterVisible.activeCount).toBe(1);
    expect(afterVisible.abortCount).toBe(beforeHide.abortCount);
    expect(afterVisible.scanCount).toBe(beforeHide.scanCount);

    const url = buildNfcUrl(page.url(), "00000000000000000000000000000004", "4444444444444444");
    const delivered = await page.evaluate((u) => {
      return (window as unknown as { __nfcHoldMock: HoldMockApi }).__nfcHoldMock.simulateTap(u);
    }, url);
    expect(delivered).toBe(1);

    const received = await page.evaluate(() => (window as unknown as { __tapUrls: string[] }).__tapUrls);
    expect(received.length).toBe(1);
  });

  test("scan refused without a gesture enters idle and starts on first gesture anywhere; denied stays refused", async ({
    page,
  }) => {
    await page.addInitScript({
      content: `window.__nfcHoldMock.permissionState = 'prompt';`,
    });
    // /credential starts scanning on load; before D16b this showed "refused (permission denied)"
    await page.goto("/credential", { waitUntil: "domcontentloaded" });

    await expect(page.locator("#nfc-hold-bar")).toHaveAttribute("data-nfc-hold-state", "idle", {
      timeout: 5000,
    });
    await expect(page.locator("#nfc-hold-status")).toHaveText(statusFor("idle"));

    const statsWhileIdle = await getMockStats(page);
    expect(statsWhileIdle.activeCount).toBe(0);

    // A finger's pointerdown is not an activation-triggering input event and must not start scan()
    await page.evaluate(() => {
      const PointerEventCtor = (
        window as unknown as {
          PointerEvent: new (type: string, init?: { pointerType?: string; bubbles?: boolean }) => Event;
        }
      ).PointerEvent;
      document.body.dispatchEvent(
        new PointerEventCtor("pointerdown", { pointerType: "touch", bubbles: true })
      );
    });
    await page.waitForTimeout(100);
    const afterTouchDown = await getMockStats(page);
    expect(afterTouchDown.scanCount).toBe(statsWhileIdle.scanCount);
    await expect(page.locator("#nfc-hold-bar")).toHaveAttribute("data-nfc-hold-state", "idle");

    // Clicking anywhere on the page body (not on #nfc-hold-status) starts the hold
    await page.locator("h1").first().click();

    await expect(page.locator("#nfc-hold-bar")).toHaveAttribute("data-nfc-hold-state", "held", {
      timeout: 5000,
    });
    await expect(page.locator("#nfc-hold-status")).toHaveText(statusFor("held"));

    const afterGesture = await getMockStats(page);
    expect(afterGesture.activeCount).toBe(1);
    expect(afterGesture.permissionState).toBe("granted");

    // Also verify /operator/topup (the operator top-up page) enters idle when prompt and starts on body tap
    await page.goto("/operator/topup", { waitUntil: "domcontentloaded" });
    await expect(page.locator("#nfc-hold-bar")).toHaveAttribute("data-nfc-hold-state", "idle", {
      timeout: 5000,
    });
    await expect(page.locator("#nfc-hold-status")).toHaveText(statusFor("idle"));
    await page.locator("#amount-display").click();
    await expect(page.locator("#nfc-hold-bar")).toHaveAttribute("data-nfc-hold-state", "held", {
      timeout: 5000,
    });

    // Denied permission must show refused and tapping must not retry
    await page.addInitScript({
      content: `window.__nfcHoldMock.permissionState = 'denied';`,
    });
    await page.goto("/credential", { waitUntil: "domcontentloaded" });
    await expect(page.locator("#nfc-hold-bar")).toHaveAttribute("data-nfc-hold-state", "refused", {
      timeout: 5000,
    });
    await expect(page.locator("#nfc-hold-status")).toHaveText(
      statusFor("refused", "permission denied")
    );

    const countAfterRefusal = (await getMockStats(page)).scanCount;
    await page.locator("h1").first().click();
    await page.locator("#nfc-hold-status").click();
    await page.waitForTimeout(400);
    const countLater = (await getMockStats(page)).scanCount;
    expect(countLater).toBe(countAfterRefusal);
    await expect(page.locator("#nfc-hold-bar")).toHaveAttribute("data-nfc-hold-state", "refused");
  });

  test("switching the hold off stops the scan; switching it on again inside that gesture starts a new one", async ({
    page,
  }) => {
    await page.goto("/debug", { waitUntil: "domcontentloaded" });
    await expect(page.locator("#nfc-hold-bar")).toHaveAttribute("data-nfc-hold-state", "held", {
      timeout: 5000,
    });

    const beforeOff = await getMockStats(page);
    expect(beforeOff.activeCount).toBe(1);

    await page.locator("#nfc-hold-toggle").click();
    await expect(page.locator("#nfc-hold-bar")).toHaveAttribute("data-nfc-hold-state", "released", {
      timeout: 3000,
    });
    await expect(page.locator("#nfc-hold-status")).toHaveText(statusFor("released", "hold off"));
    await expect(page.locator("#nfc-hold-toggle")).toHaveText("Hold on");

    const afterOff = await getMockStats(page);
    expect(afterOff.activeCount).toBe(0);
    expect(afterOff.abortCount).toBe(beforeOff.abortCount + 1);

    // Even if permission were 'prompt', clicking "Hold on" provides a user gesture for a fresh scan
    await page.evaluate(() => {
      (window as unknown as { __nfcHoldMock: HoldMockApi }).__nfcHoldMock.permissionState = "prompt";
    });

    await page.locator("#nfc-hold-toggle").click();
    await expect(page.locator("#nfc-hold-bar")).toHaveAttribute("data-nfc-hold-state", "held", {
      timeout: 3000,
    });
    await expect(page.locator("#nfc-hold-status")).toHaveText(statusFor("held"));
    await expect(page.locator("#nfc-hold-toggle")).toHaveText("Hold off");

    const afterOn = await getMockStats(page);
    expect(afterOn.activeCount).toBe(1);
    expect(afterOn.scanCount).toBe(afterOff.scanCount + 1);
  });

  test("status text of every state matches EXPECTED_STATUS_TABLE", async ({ page }) => {
    const observed = new Map<string, string>();
    const record = async (state: string, reason: string) => {
      await expect(page.locator("#nfc-hold-bar")).toHaveAttribute("data-nfc-hold-state", state, {
        timeout: 5000,
      });
      const text = (await page.locator("#nfc-hold-status").textContent()) || "";
      observed.set(`${state}|${reason}`, text);
    };

    // 1. held + "" and held + "page hidden" and released + "hold off"
    await page.goto("/debug", { waitUntil: "domcontentloaded" });
    await record("held", "");

    await setVisibility(page, "hidden");
    await record("held", "page hidden");

    await setVisibility(page, "visible");
    await page.locator("#nfc-hold-toggle").click();
    await record("released", "hold off");

    // 2. idle + ""
    await page.addInitScript({ content: `window.__nfcHoldMock.permissionState = 'prompt';` });
    await page.goto("/debug", { waitUntil: "domcontentloaded" });
    await record("idle", "");

    // 3. refused + "permission denied"
    await page.addInitScript({ content: `window.__nfcHoldMock.permissionState = 'denied';` });
    await page.goto("/debug", { waitUntil: "domcontentloaded" });
    await record("refused", "permission denied");

    // 4. unavailable + "Web NFC not supported" (via NotSupportedError)
    await page.addInitScript({
      content: `window.__nfcHoldMock.permissionState = 'granted';`,
    });
    await page.goto("/debug", { waitUntil: "domcontentloaded" });
    await expect(page.locator("#nfc-hold-bar")).toHaveAttribute("data-nfc-hold-state", "held");
    await page.locator("#nfc-hold-toggle").click();
    await page.evaluate(() => {
      (window as unknown as { __nfcHoldMock: HoldMockApi }).__nfcHoldMock.nextScanError = {
        name: "NotSupportedError",
        message: "Web NFC not supported",
      };
    });
    await page.locator("#nfc-hold-toggle").click();
    await record("unavailable", "Web NFC not supported");

    // 5. lost + "Retrying…" and lost + "Tap to resume" (via scan-start NetworkError with fake clock)
    await page.clock.install();
    await page.addInitScript({
      content: `
        window.__nfcHoldMock.permissionState = 'granted';
        window.__nfcHoldMock.failAllScansWith = { name: 'NetworkError', message: 'NFC adapter busy' };
      `,
    });
    await page.goto("/debug", { waitUntil: "domcontentloaded" });
    await record("lost", "Retrying\u2026");

    // Advance past all 6 exponential backoff retries (200+400+800+1600+3200+5000 = 11200ms)
    for (let i = 0; i < 8; i++) {
      await page.clock.fastForward(6000);
    }
    await record("lost", "Tap to resume");

    // 6. released + "" (initial pre-acquire markup in page shell)
    const initialText = await page.evaluate(() => {
      // Check raw SSR HTML of #nfc-hold-status on a fresh fetch
      return fetch("/debug")
        .then((r) => r.text())
        .then((html) => {
          const m = html.match(/id="nfc-hold-status"[^>]*>([^<]+)</);
          return m && m[1] ? m[1] : "";
        });
    });
    observed.set("released|", initialText);

    for (const row of EXPECTED_STATUS_TABLE) {
      expect(observed.get(`${row.state}|${row.reason}`), `state=${row.state} reason=${row.reason}`).toBe(
        row.text
      );
    }
  });

  test("one-shot scanner disarms after tap 1, ignores tap 2 while reader stays held, and accepts tap 3 after scan()", async ({
    page,
  }) => {
    await page.goto("/debug", { waitUntil: "domcontentloaded" });
    await expect(page.locator("#nfc-hold-bar")).toHaveAttribute("data-nfc-hold-state", "held", {
      timeout: 5000,
    });
    await expect(page.locator("#nfc-hold-status")).toHaveText(statusFor("held"));

    const before = await getMockStats(page);
    expect(before.activeCount).toBe(1);

    await page.evaluate(async () => {
      const w = window as unknown as {
        __tapUrls: string[];
        __oneShotScanner: { scan: () => Promise<void>; isActive: () => boolean };
        createNfcScanner: (o: unknown) => { scan: () => Promise<void>; isActive: () => boolean };
      };
      w.__tapUrls = [];
      w.__oneShotScanner = w.createNfcScanner({
        continuous: false,
        debounceMs: 0,
        onTap: (t: { url: string }) => {
          w.__tapUrls.push(t.url);
        },
      });
      await w.__oneShotScanner.scan();
    });

    const activeBeforeTap1 = await page.evaluate(
      () => (window as unknown as { __oneShotScanner: { isActive: () => boolean } }).__oneShotScanner.isActive()
    );
    expect(activeBeforeTap1).toBe(true);

    const url1 = buildNfcUrl(page.url(), "00000000000000000000000000000011", "1111111111111111");
    const url2 = buildNfcUrl(page.url(), "00000000000000000000000000000012", "2222222222222222");
    const url3 = buildNfcUrl(page.url(), "00000000000000000000000000000013", "3333333333333333");

    const delivered1 = await page.evaluate((u) => {
      return (window as unknown as { __nfcHoldMock: HoldMockApi }).__nfcHoldMock.simulateTap(u);
    }, url1);
    expect(delivered1).toBe(1);

    await expect
      .poll(() => page.evaluate(() => (window as unknown as { __tapUrls: string[] }).__tapUrls.length))
      .toBe(1);

    const afterTap1 = await page.evaluate(() => ({
      active: (window as unknown as { __oneShotScanner: { isActive: () => boolean } }).__oneShotScanner.isActive(),
      tapUrls: (window as unknown as { __tapUrls: string[] }).__tapUrls.slice(),
    }));
    expect(afterTap1.active).toBe(false);
    expect(afterTap1.tapUrls).toHaveLength(1);

    const statsAfterTap1 = await getMockStats(page);
    expect(statsAfterTap1.activeCount).toBe(1);
    expect(statsAfterTap1.abortCount).toBe(before.abortCount);
    await expect(page.locator("#nfc-hold-bar")).toHaveAttribute("data-nfc-hold-state", "held");

    const delivered2 = await page.evaluate((u) => {
      return (window as unknown as { __nfcHoldMock: HoldMockApi }).__nfcHoldMock.simulateTap(u);
    }, url2);
    expect(delivered2).toBe(1);

    await page.evaluate(() => new Promise((r) => setTimeout(r, 20)));
    const afterTap2 = await page.evaluate(() => ({
      active: (window as unknown as { __oneShotScanner: { isActive: () => boolean } }).__oneShotScanner.isActive(),
      tapUrls: (window as unknown as { __tapUrls: string[] }).__tapUrls.slice(),
    }));
    expect(afterTap2.active).toBe(false);
    expect(afterTap2.tapUrls).toHaveLength(1);

    const statsAfterTap2 = await getMockStats(page);
    expect(statsAfterTap2.activeCount).toBe(1);
    expect(statsAfterTap2.abortCount).toBe(before.abortCount);

    await page.evaluate(async () => {
      await (window as unknown as { __oneShotScanner: { scan: () => Promise<void> } }).__oneShotScanner.scan();
    });
    const statsAfterRearm = await getMockStats(page);
    expect(statsAfterRearm.scanCount).toBe(before.scanCount);
    expect(statsAfterRearm.activeCount).toBe(1);

    const delivered3 = await page.evaluate((u) => {
      return (window as unknown as { __nfcHoldMock: HoldMockApi }).__nfcHoldMock.simulateTap(u);
    }, url3);
    expect(delivered3).toBe(1);

    await expect
      .poll(() => page.evaluate(() => (window as unknown as { __tapUrls: string[] }).__tapUrls.length))
      .toBe(2);

    const afterTap3 = await page.evaluate(() => ({
      active: (window as unknown as { __oneShotScanner: { isActive: () => boolean } }).__oneShotScanner.isActive(),
      tapUrls: (window as unknown as { __tapUrls: string[] }).__tapUrls.slice(),
    }));
    expect(afterTap3.active).toBe(false);
    expect(afterTap3.tapUrls).toHaveLength(2);

    const statsAfterTap3 = await getMockStats(page);
    expect(statsAfterTap3.activeCount).toBe(1);
    expect(statsAfterTap3.abortCount).toBe(before.abortCount);
  });

  test("a reading the page refuses up front does not use up the debounce window (#145)", async ({ page }) => {
    await page.goto("/debug", { waitUntil: "domcontentloaded" });
    await expect(page.locator("#nfc-hold-bar")).toHaveAttribute("data-nfc-hold-state", "held", {
      timeout: 5000,
    });

    // A scanner whose page refuses readings through `accept`, under a debounce the test moves by hand
    // (the scanner reads the wall clock for it).
    await page.evaluate(async () => {
      const w = window as unknown as {
        __accepting: boolean;
        __taken: string[];
        __clock: { offset: number; restore: () => void };
        __acceptingScanner: { scan: () => Promise<void> };
        createNfcScanner: (o: unknown) => { scan: () => Promise<void> };
      };
      const realNow = Date.now.bind(Date);
      w.__clock = { offset: 0, restore: () => { Date.now = realNow; } };
      Date.now = () => realNow() + w.__clock.offset;
      w.__accepting = true;
      w.__taken = [];
      w.__acceptingScanner = w.createNfcScanner({
        continuous: true,
        debounceMs: 3000,
        accept: () => w.__accepting,
        onTap: (t: { url: string }) => {
          w.__taken.push(t.url);
        },
      });
      await w.__acceptingScanner.scan();
    });

    /** Delivers one reading to every active reader; a frame later the page's handler has run. */
    const tap = async (p: string, c: string): Promise<void> => {
      const delivered = await page.evaluate(
        (u) => (window as unknown as { __nfcHoldMock: HoldMockApi }).__nfcHoldMock.simulateTap(u),
        buildNfcUrl(page.url(), p, c)
      );
      expect(delivered).toBe(1);
      await page.evaluate(
        () => new Promise<void>((r) => (window as unknown as { requestAnimationFrame: (cb: () => void) => number }).requestAnimationFrame(() => r()))
      );
    };
    const taken = (): Promise<number> =>
      page.evaluate(() => (window as unknown as { __taken: string[] }).__taken.length);

    await tap("a".repeat(32), "1".repeat(16));
    await expect.poll(() => taken()).toBe(1);

    // 3.5 s later the page refuses a reading: it counts for nothing, not even for the debounce.
    await page.evaluate(() => {
      const w = window as unknown as { __accepting: boolean; __clock: { offset: number } };
      w.__clock.offset += 3500;
      w.__accepting = false;
    });
    await tap("b".repeat(32), "2".repeat(16));
    expect(await taken(), "a refused reading must not reach the page").toBe(1);

    // 1 s after that, 4.5 s after the taken one: the next reading is taken. Had the refused one
    // restarted the 3 s window, this one would have been dropped.
    await page.evaluate(() => {
      const w = window as unknown as { __accepting: boolean; __clock: { offset: number } };
      w.__clock.offset += 1000;
      w.__accepting = true;
    });
    await tap("c".repeat(32), "3".repeat(16));
    await expect.poll(() => taken()).toBe(2);

    await page.evaluate(() => (window as unknown as { __clock: { restore: () => void } }).__clock.restore());
  });

  test("stale aborted scan settling while a newer acquire is in flight keeps one reader and Hold off leaves none", async ({
    page,
  }) => {
    await page.addInitScript({
      content: `window.__nfcHoldMock.deferNextScans = true;`,
    });
    await page.goto("/debug", { waitUntil: "domcontentloaded" });

    await expect.poll(async () => (await getMockStats(page)).pendingCount).toBe(1);

    const runStaleSettlementPhase = async (mode: "reject" | "resolve", expectedBaseCount: number) => {
      await page.locator("#nfc-hold-toggle").click();
      await expect(page.locator("#nfc-hold-bar")).toHaveAttribute("data-nfc-hold-state", "released", {
        timeout: 3000,
      });

      await page.locator("#nfc-hold-toggle").click();
      await expect.poll(async () => (await getMockStats(page)).pendingCount).toBe(expectedBaseCount + 1);

      const staleIndex = expectedBaseCount - 1;
      const newerIndex = expectedBaseCount;

      await page.evaluate(
        async ({ idx, settleMode }) => {
          const m = (window as unknown as { __nfcHoldMock: HoldMockApi }).__nfcHoldMock;
          const stale = m.pendingScans[idx];
          if (!stale) throw new Error(`Missing stale scan at index ${idx}`);
          if (settleMode === "reject") {
            stale.reject(new DOMException("Aborted", "AbortError"));
          } else {
            stale.resolve();
          }
          await Promise.resolve();
          await Promise.resolve();
          (window as unknown as { BoltcardNfc: { acquire: () => Promise<boolean> } }).BoltcardNfc.acquire();
        },
        { idx: staleIndex, settleMode: mode }
      );

      await page.evaluate((startIdx) => {
        const m = (window as unknown as { __nfcHoldMock: HoldMockApi }).__nfcHoldMock;
        for (let i = startIdx; i < m.pendingScans.length; i++) {
          m.pendingScans[i]?.resolve();
        }
      }, newerIndex);

      await expect(page.locator("#nfc-hold-bar")).toHaveAttribute("data-nfc-hold-state", "held", {
        timeout: 3000,
      });

      const statsWhileHeld = await getMockStats(page);
      expect(statsWhileHeld.pendingCount, `mode=${mode}: third acquire must share in-flight scan`).toBe(
        expectedBaseCount + 1
      );
      expect(statsWhileHeld.activeCount, `mode=${mode}: exactly one reader registered`).toBe(1);

      await page.locator("#nfc-hold-toggle").click();
      await expect(page.locator("#nfc-hold-bar")).toHaveAttribute("data-nfc-hold-state", "released", {
        timeout: 3000,
      });

      const statsAfterOff = await getMockStats(page);
      expect(statsAfterOff.activeCount, `mode=${mode}: Hold off must leave zero readers`).toBe(0);
    };

    await runStaleSettlementPhase("reject", 1);

    await page.locator("#nfc-hold-toggle").click();
    await expect.poll(async () => (await getMockStats(page)).pendingCount).toBe(3);
    await runStaleSettlementPhase("resolve", 3);
  });

  test("scan start failure while hidden transitions to lost and resumes automatically when visible without a tap", async ({
    page,
  }) => {
    await page.addInitScript({
      content: `
        Object.defineProperty(document, 'visibilityState', {
          configurable: true,
          get: () => 'hidden',
        });
        window.__nfcHoldMock.suspended = true;
        window.__nfcHoldMock.failAllScansWith = { name: 'NetworkError', message: 'NFC adapter busy' };
      `,
    });
    await page.goto("/debug", { waitUntil: "domcontentloaded" });

    await expect(page.locator("#nfc-hold-bar")).toHaveAttribute("data-nfc-hold-state", "lost", {
      timeout: 5000,
    });
    await expect(page.locator("#nfc-hold-status")).toHaveText("NFC: lost (NFC adapter busy)");

    const whileHidden = await getMockStats(page);
    expect(whileHidden.activeCount).toBe(0);

    await page.waitForTimeout(250);
    const stillHidden = await getMockStats(page);
    expect(stillHidden.scanCount).toBe(whileHidden.scanCount);
    expect(stillHidden.activeCount).toBe(0);

    await page.evaluate(() => {
      (window as unknown as { __nfcHoldMock: HoldMockApi }).__nfcHoldMock.failAllScansWith = null;
    });
    await setVisibility(page, "visible");

    await expect(page.locator("#nfc-hold-bar")).toHaveAttribute("data-nfc-hold-state", "held", {
      timeout: 5000,
    });
    await expect(page.locator("#nfc-hold-status")).toHaveText(statusFor("held"));

    const afterVisible = await getMockStats(page);
    expect(afterVisible.activeCount).toBe(1);
    expect(afterVisible.scanCount).toBe(whileHidden.scanCount + 1);

    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    const afterFocus = await getMockStats(page);
    expect(afterFocus.activeCount).toBe(1);
    expect(afterFocus.scanCount).toBe(afterVisible.scanCount);

    await page.evaluate(async () => {
      const w = window as unknown as {
        __tapUrls: string[];
        createNfcScanner: (o: unknown) => { scan: () => Promise<void> };
      };
      w.__tapUrls = [];
      const scanner = w.createNfcScanner({
        continuous: true,
        debounceMs: 0,
        onTap: (t: { url: string }) => {
          w.__tapUrls.push(t.url);
        },
      });
      await scanner.scan();
    });

    const url = buildNfcUrl(page.url(), "00000000000000000000000000000014", "4444444444444444");
    const delivered = await page.evaluate((u) => {
      return (window as unknown as { __nfcHoldMock: HoldMockApi }).__nfcHoldMock.simulateTap(u);
    }, url);
    expect(delivered).toBe(1);

    await expect
      .poll(() => page.evaluate(() => (window as unknown as { __tapUrls: string[] }).__tapUrls.length))
      .toBe(1);
  });

  test.describe("touch input", () => {
    test.use({ hasTouch: true });

    test("real touch tap starts the hold from idle via pointerup or touchend", async ({ page }) => {
      await page.addInitScript({
        content: `window.__nfcHoldMock.permissionState = 'prompt';`,
      });
      await page.goto("/credential", { waitUntil: "domcontentloaded" });

      await expect(page.locator("#nfc-hold-bar")).toHaveAttribute("data-nfc-hold-state", "idle", {
        timeout: 5000,
      });
      await expect(page.locator("#nfc-hold-status")).toHaveText(statusFor("idle"));

      const heading = page.locator("h1").first();
      const box = await heading.boundingBox();
      expect(box).not.toBeNull();
      if (!box) throw new Error("Missing h1 bounding box");

      await page.touchscreen.tap(box.x + box.width / 2, box.y + box.height / 2);

      await expect(page.locator("#nfc-hold-bar")).toHaveAttribute("data-nfc-hold-state", "held", {
        timeout: 5000,
      });
      await expect(page.locator("#nfc-hold-status")).toHaveText(statusFor("held"));

      const afterTouch = await getMockStats(page);
      expect(afterTouch.activeCount).toBe(1);
      expect(afterTouch.permissionState).toBe("granted");
      expect(afterTouch.lastScanTrigger).not.toBeNull();
      expect(["pointerup", "touchend"]).toContain(afterTouch.lastScanTrigger?.type);
      expect(afterTouch.lastScanTrigger?.userActivation).toBe(true);
    });
  });
});
