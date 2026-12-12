import { test, expect } from "@playwright/test";
import { buildNfcUrl } from "./support/mock-ndef-reader.js";

/**
 * Controllable mock NDEFReader script for testing continuous NFC reader hold:
 * - tracks total scan() calls, active reader count, and abort events
 * - supports injecting transient scan errors, NotAllowedError (refused),
 *   and NotAllowedError on visibility resume (gesture required)
 * - supports simulating taps and visibilitychange events
 */
const CONTROLLABLE_MOCK_NFC_SCRIPT = `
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

  window.__nfcHoldMock = {
    readers: [],
    scanCount: 0,
    abortCount: 0,
    nextScanError: null,
    failAllScansWith: null,
    simulateTap: function(url, serialNumber) {
      var active = window.__nfcHoldMock.readers.slice();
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
      var active = window.__nfcHoldMock.readers.slice();
      for (var i = 0; i < active.length; i++) {
        if (active[i]._active && typeof active[i].onreadingerror === 'function') {
          try { active[i].onreadingerror(new Event('readingerror')); } catch (e) {}
        }
      }
    },
    activeCount: function() {
      return window.__nfcHoldMock.readers.filter(function(r) { return r._active; }).length;
    },
  };

  function MockNDEFReader() {
    this.onreading = null;
    this.onreadingerror = null;
    this._active = false;
  }

  MockNDEFReader.prototype.scan = function(options) {
    var self = this;
    var signal = options && options.signal ? options.signal : null;
    window.__nfcHoldMock.scanCount++;

    return new Promise(function(resolve, reject) {
      if (signal && signal.aborted) {
        var abortErr = new DOMException('Aborted', 'AbortError');
        reject(abortErr);
        return;
      }

      var errSpec = window.__nfcHoldMock.failAllScansWith || window.__nfcHoldMock.nextScanError;
      if (window.__nfcHoldMock.nextScanError) {
        window.__nfcHoldMock.nextScanError = null;
      }
      if (errSpec) {
        var err = new DOMException(errSpec.message || errSpec.name, errSpec.name);
        reject(err);
        return;
      }

      self._active = true;
      window.__nfcHoldMock.readers.push(self);

      if (signal) {
        signal.addEventListener('abort', function() {
          if (self._active) {
            self._active = false;
            window.__nfcHoldMock.abortCount++;
            var idx = window.__nfcHoldMock.readers.indexOf(self);
            if (idx !== -1) window.__nfcHoldMock.readers.splice(idx, 1);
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
        return Promise.resolve({ state: 'granted', onchange: null });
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

test.describe("NFC continuous reader hold (#128)", () => {
  test.beforeEach(async ({ page }) => {
    await page.addInitScript({ content: CONTROLLABLE_MOCK_NFC_SCRIPT });
  });

  test("after a reading, scan stays active and a second reading is delivered a second later", async ({
    page,
  }) => {
    await page.goto("/debug", { waitUntil: "domcontentloaded" });

    // Wait for hold to be active
    await expect(page.locator("#nfc-hold-bar")).toHaveAttribute("data-nfc-hold-state", "held", {
      timeout: 5000,
    });
    await expect(page.locator("#nfc-hold-status")).toContainText("held");

    // Register a continuous listener via createNfcScanner to count readings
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

    // First reading
    const delivered1 = await page.evaluate((u) => {
      return (window as unknown as { __nfcHoldMock: { simulateTap: (x: string) => number } }).__nfcHoldMock.simulateTap(u);
    }, url1);
    expect(delivered1).toBeGreaterThan(0);

    // Reader must still be held immediately after reading
    const activeAfterFirst = await page.evaluate(() => {
      return (window as unknown as { __nfcHoldMock: { activeCount: () => number } }).__nfcHoldMock.activeCount();
    });
    expect(activeAfterFirst).toBeGreaterThan(0);

    // Wait 1 second, then deliver a second reading
    await page.waitForTimeout(1000);
    const delivered2 = await page.evaluate((u) => {
      return (window as unknown as { __nfcHoldMock: { simulateTap: (x: string) => number } }).__nfcHoldMock.simulateTap(u);
    }, url2);
    expect(delivered2).toBeGreaterThan(0);

    const received = await page.evaluate(() => (window as unknown as { __tapUrls: string[] }).__tapUrls);
    expect(received.length).toBe(2);
  });

  test("hidden stops the scan; visible restarts it without another user gesture; gesture-required shows tap to resume", async ({
    page,
  }) => {
    await page.goto("/debug", { waitUntil: "domcontentloaded" });
    await expect(page.locator("#nfc-hold-bar")).toHaveAttribute("data-nfc-hold-state", "held", {
      timeout: 5000,
    });

    // Hide page -> scan stops
    await setVisibility(page, "hidden");
    await expect(page.locator("#nfc-hold-bar")).toHaveAttribute("data-nfc-hold-state", "released", {
      timeout: 3000,
    });
    const activeWhenHidden = await page.evaluate(() => {
      return (window as unknown as { __nfcHoldMock: { activeCount: () => number } }).__nfcHoldMock.activeCount();
    });
    expect(activeWhenHidden).toBe(0);

    // Visible again -> restarts automatically without a user gesture
    await setVisibility(page, "visible");
    await expect(page.locator("#nfc-hold-bar")).toHaveAttribute("data-nfc-hold-state", "held", {
      timeout: 3000,
    });
    const activeWhenVisible = await page.evaluate(() => {
      return (window as unknown as { __nfcHoldMock: { activeCount: () => number } }).__nfcHoldMock.activeCount();
    });
    expect(activeWhenVisible).toBeGreaterThan(0);

    // Fallback: if browser requires a user gesture on resume (NotAllowedError), show "tap to resume"
    await setVisibility(page, "hidden");
    await expect(page.locator("#nfc-hold-bar")).toHaveAttribute("data-nfc-hold-state", "released");

    await page.evaluate(() => {
      (window as unknown as { __nfcHoldMock: { nextScanError: { name: string; message: string } } })
        .__nfcHoldMock.nextScanError = { name: "NotAllowedError", message: "User gesture required" };
    });
    await setVisibility(page, "visible");
    await expect(page.locator("#nfc-hold-status")).toContainText(/tap to resume/i, {
      timeout: 3000,
    });
  });

  test("transient error restarts with back-off; refused permission shows refused and does not retry in a loop", async ({
    page,
  }) => {
    await page.goto("/debug", { waitUntil: "domcontentloaded" });
    await expect(page.locator("#nfc-hold-bar")).toHaveAttribute("data-nfc-hold-state", "held", {
      timeout: 5000,
    });

    const scanCountBefore = await page.evaluate(() => {
      return (window as unknown as { __nfcHoldMock: { scanCount: number } }).__nfcHoldMock.scanCount;
    });

    // Trigger a transient reading error -> should re-arm with back-off
    await page.evaluate(() => {
      (window as unknown as { __nfcHoldMock: { simulateReadingError: () => void } })
        .__nfcHoldMock.simulateReadingError();
    });

    await expect.poll(async () => {
      return page.evaluate(() => {
        return (window as unknown as { __nfcHoldMock: { scanCount: number } }).__nfcHoldMock.scanCount;
      });
    }, { timeout: 3000 }).toBeGreaterThan(scanCountBefore);

    await expect(page.locator("#nfc-hold-bar")).toHaveAttribute("data-nfc-hold-state", "held", {
      timeout: 3000,
    });

    // Now test refused permission on a fresh load: must show "refused" and NOT loop
    await page.addInitScript({
      content: `window.__nfcHoldMock.failAllScansWith = { name: 'NotAllowedError', message: 'Permission denied' };`,
    });
    await page.goto("/debug", { waitUntil: "domcontentloaded" });
    await expect(page.locator("#nfc-hold-bar")).toHaveAttribute("data-nfc-hold-state", "refused", {
      timeout: 5000,
    });
    await expect(page.locator("#nfc-hold-status")).toContainText(/refused/i);

    const countAfterRefusal = await page.evaluate(() => {
      return (window as unknown as { __nfcHoldMock: { scanCount: number } }).__nfcHoldMock.scanCount;
    });
    await page.waitForTimeout(800);
    const countLater = await page.evaluate(() => {
      return (window as unknown as { __nfcHoldMock: { scanCount: number } }).__nfcHoldMock.scanCount;
    });
    expect(countLater).toBe(countAfterRefusal);
  });

  test("switching the hold off stops the scan", async ({ page }) => {
    await page.goto("/debug", { waitUntil: "domcontentloaded" });
    await expect(page.locator("#nfc-hold-bar")).toHaveAttribute("data-nfc-hold-state", "held", {
      timeout: 5000,
    });

    await page.locator("#nfc-hold-toggle").click();
    await expect(page.locator("#nfc-hold-bar")).toHaveAttribute("data-nfc-hold-state", "released", {
      timeout: 3000,
    });

    const activeAfterOff = await page.evaluate(() => {
      return (window as unknown as { __nfcHoldMock: { activeCount: () => number } }).__nfcHoldMock.activeCount();
    });
    expect(activeAfterOff).toBe(0);
  });
});
