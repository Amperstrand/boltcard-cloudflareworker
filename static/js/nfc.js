// nfc.js — classic script (no import/export)

function browserSupportsNfc() {
  return 'NDEFReader' in window;
}

async function getNfcPermissionState() {
  if (!browserSupportsNfc()) return 'unsupported';
  try {
    var result = await navigator.permissions.query({ name: 'nfc' });
    return result.state;
  } catch (e) {
    return 'prompt';
  }
}

async function canAutoStartNfc() {
  return (await getNfcPermissionState()) === 'granted';
}

function normalizeNfcSerial(serialNumber) {
  return serialNumber ? serialNumber.replace(/:/g, '').toLowerCase() : '';
}

async function extractNdefUrl(records, prefixes) {
  var acceptedPrefixes = prefixes || ['lnurlw://', 'lnurlp://', 'https://'];
  var decoder = new TextDecoder();

  function bytesFromRecordData(data) {
    if (!data) return new Uint8Array();
    if (data instanceof DataView) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
    if (data instanceof ArrayBuffer) return new Uint8Array(data);
    if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
    return new Uint8Array();
  }

  function decodeUriRecord(data) {
    var bytes = bytesFromRecordData(data);
    if (!bytes.length) return '';
    var uriPrefixes = ['', 'http://www.', 'https://www.', 'http://', 'https://', 'tel:', 'mailto:', 'ftp://anonymous:anonymous@', 'ftp://ftp.', 'ftps://', 'sftp://', 'smb://', 'nfs://', 'ftp://', 'dav://', 'news:', 'telnet://', 'imap:', 'rtsp://', 'urn:', 'pop:', 'sip:', 'sips:', 'tftp:', 'btspp://', 'btl2cap://', 'btgoep://', 'tcpobex://', 'irdaobex://', 'file://', 'urn:epc:id:', 'urn:epc:tag:', 'urn:epc:pat:', 'urn:epc:raw:', 'urn:epc:', 'urn:nfc:'];
    var prefix = uriPrefixes[bytes[0]];
    if (prefix !== undefined) {
      return prefix + decoder.decode(bytes.slice(1));
    }
    return decoder.decode(bytes);
  }

  function decodeTextRecord(data) {
    var bytes = bytesFromRecordData(data);
    if (!bytes.length) return '';
    var direct = decoder.decode(bytes);
    var langLength = bytes[0] & 0x3f;
    if (bytes.length > langLength + 1) {
      var payload = decoder.decode(bytes.slice(langLength + 1));
      if (payload.indexOf('://') !== -1) return payload;
    }
    return direct;
  }

  for (var i = 0; i < records.length; i++) {
    var record = records[i];
    if (record.recordType !== 'url' && record.recordType !== 'absolute-url' && record.recordType !== 'text') {
      continue;
    }
    var text = record.recordType === 'absolute-url'
      ? record.id || await new Response(record.data).text()
      : record.recordType === 'url'
        ? decodeUriRecord(record.data)
        : decodeTextRecord(record.data);
    var lower = text.toLowerCase();
    for (var j = 0; j < acceptedPrefixes.length; j++) {
      if (lower.startsWith(acceptedPrefixes[j])) {
        return text;
      }
    }
  }
  // A message without records is a card the pages read by its serial number: a supported input,
  // not a failure to report (issue #145). It would otherwise use up a share of the client-error
  // budget on every blank tap.
  if (records.length > 0 && typeof window.reportClientError === 'function') {
    var summary = records.map(function(r) { return r.recordType + ':' + (r.mediaType || ''); }).join(', ');
    window.reportClientError(new Error('NDEF URL extraction failed: ' + summary + ' (prefixes: ' + acceptedPrefixes.join(',') + ')'), 'nfc.js:extractNdefUrl');
  }
  return '';
}

function normalizeBrowserNfcUrl(rawUrl) {
  if (!rawUrl) return '';
  if (rawUrl.startsWith('lnurlw://') || rawUrl.startsWith('lnurlp://')) {
    return 'https://' + rawUrl.substring(rawUrl.indexOf('://') + 3);
  }
  return rawUrl.replace(/^http:\/\//i, 'https://');
}

var BoltcardNfc = (function initBoltcardNfc() {
  var holdEnabled = true;
  var state = browserSupportsNfc() ? 'released' : 'unavailable';
  var reason = browserSupportsNfc() ? '' : 'Web NFC not supported';
  var abortCtrl = null;
  var activeReader = null;
  var scanInFlight = false;
  var scanPromise = null;
  var retryTimer = null;
  var retryAttempt = 0;
  var gestureListening = false;
  var GESTURE_EVENTS = ['pointerdown', 'pointerup', 'touchend', 'mousedown', 'keydown'];
  var BASE_BACKOFF_MS = 200;
  var MAX_BACKOFF_MS = 5000;
  var MAX_RETRIES = 6;
  var stateListeners = [];
  var subscribers = [];

  function formatStatusText(st, rsn) {
    if (st === 'held') return rsn ? 'NFC: held, ' + rsn : 'NFC: held';
    if (st === 'idle') return 'NFC: tap the page to start';
    if (st === 'unavailable') return 'NFC: unavailable';
    if (st === 'refused') return 'NFC: refused' + (rsn ? ' (' + rsn + ')' : '');
    if (st === 'lost') {
      if (rsn && rsn.toLowerCase().indexOf('tap to resume') !== -1) {
        return 'NFC: lost \u2014 tap to resume';
      }
      return 'NFC: lost' + (rsn ? ' (' + rsn + ')' : '');
    }
    return 'NFC: released' + (rsn ? ' (' + rsn + ')' : '');
  }

  function isScanAlive() {
    return state === 'held' && !!activeReader && !!abortCtrl && !abortCtrl.signal.aborted;
  }

  function syncHoldBar() {
    if (typeof document === 'undefined') return;
    var bar = document.getElementById('nfc-hold-bar');
    if (!bar) return;
    var statusEl = document.getElementById('nfc-hold-status');
    var toggleEl = document.getElementById('nfc-hold-toggle');
    bar.setAttribute('data-nfc-hold-state', state);
    if (browserSupportsNfc() || state === 'unavailable' || state === 'refused') {
      bar.classList.remove('hidden');
      bar.classList.add('flex');
    }
    if (statusEl) {
      statusEl.textContent = formatStatusText(state, reason);
    }
    if (toggleEl) {
      toggleEl.textContent = holdEnabled ? 'Hold off' : 'Hold on';
      toggleEl.classList.toggle('hidden', state === 'unavailable');
    }
  }

  function getState() {
    return { state: state, reason: reason, holdEnabled: holdEnabled };
  }

  function setState(nextState, nextReason) {
    state = nextState;
    reason = nextReason || '';
    syncHoldBar();
    var snapshot = getState();
    for (var i = 0; i < stateListeners.length; i++) {
      try { stateListeners[i](snapshot); } catch (e) {}
    }
  }

  function clearRetry() {
    if (retryTimer !== null) {
      clearTimeout(retryTimer);
      retryTimer = null;
    }
  }

  function isActivationTriggeringInput(e) {
    if (!e) return false;
    if (e.type === 'pointerdown') return e.pointerType === 'mouse';
    if (e.type === 'pointerup') return !!e.pointerType && e.pointerType !== 'mouse';
    if (e.type === 'touchend' || e.type === 'mousedown') return true;
    if (e.type === 'keydown') return e.key !== 'Escape';
    return false;
  }

  function onFirstGesture(e) {
    if (!isActivationTriggeringInput(e)) return;
    if (e.target && e.target.closest && e.target.closest('#nfc-hold-toggle')) return;
    detachGestureListeners();
    if (state === 'idle' && holdEnabled) {
      retryAttempt = 0;
      acquire({ fromGesture: true });
    }
  }

  function attachGestureListeners() {
    if (gestureListening || typeof document === 'undefined' || typeof document.addEventListener !== 'function') return;
    gestureListening = true;
    for (var i = 0; i < GESTURE_EVENTS.length; i++) {
      document.addEventListener(GESTURE_EVENTS[i], onFirstGesture, { capture: true, passive: true });
    }
  }

  function detachGestureListeners() {
    if (!gestureListening || typeof document === 'undefined' || typeof document.removeEventListener !== 'function') return;
    gestureListening = false;
    for (var i = 0; i < GESTURE_EVENTS.length; i++) {
      document.removeEventListener(GESTURE_EVENTS[i], onFirstGesture, { capture: true });
    }
  }

  function releaseHardware(nextState, nextReason) {
    clearRetry();
    detachGestureListeners();
    if (abortCtrl) {
      try { abortCtrl.abort(); } catch (e) {}
      abortCtrl = null;
    }
    activeReader = null;
    scanInFlight = false;
    scanPromise = null;
    setState(nextState, nextReason);
  }

  function scheduleRetry(errMsg) {
    if (!holdEnabled) return;
    abortCtrl = null;
    activeReader = null;
    scanInFlight = false;
    scanPromise = null;
    if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
      setState('lost', errMsg || 'NFC scan error');
      return;
    }
    if (retryAttempt >= MAX_RETRIES) {
      setState('lost', 'Tap to resume');
      return;
    }
    var delay = Math.min(MAX_BACKOFF_MS, BASE_BACKOFF_MS * Math.pow(2, retryAttempt));
    retryAttempt++;
    setState('lost', errMsg ? 'Retrying\u2026' : 'Retrying\u2026');
    clearRetry();
    retryTimer = setTimeout(function() {
      retryTimer = null;
      acquire({ fromRetry: true });
    }, delay);
  }

  function hasUserActivation(options) {
    if (typeof navigator !== 'undefined' && navigator.userActivation) {
      return !!navigator.userActivation.isActive;
    }
    return !!(options && options.fromGesture);
  }

  function acquire(opts) {
    var options = opts || {};
    if (!browserSupportsNfc()) {
      detachGestureListeners();
      setState('unavailable', 'Web NFC not supported');
      return Promise.resolve(false);
    }
    if (!holdEnabled) {
      detachGestureListeners();
      setState('released', 'hold off');
      return Promise.resolve(false);
    }
    if (isScanAlive()) {
      return Promise.resolve(true);
    }
    if (scanInFlight && scanPromise) {
      return scanPromise;
    }
    clearRetry();
    detachGestureListeners();
    scanInFlight = true;
    var hadGesture = hasUserActivation(options);
    var ctrl = new AbortController();
    abortCtrl = ctrl;

    var ndef;
    var rawScanPromise;
    try {
      ndef = new NDEFReader();
      rawScanPromise = ndef.scan({ signal: ctrl.signal });
    } catch (syncError) {
      rawScanPromise = Promise.reject(syncError);
    }

    scanPromise = rawScanPromise.then(function() {
      if (abortCtrl !== ctrl) return false;
      scanInFlight = false;
      scanPromise = null;
      if (ctrl.signal.aborted || !holdEnabled) {
        return false;
      }
      activeReader = ndef;
      retryAttempt = 0;

      ndef.onreadingerror = function() {
        var subs = subscribers.slice();
        for (var i = 0; i < subs.length; i++) {
          if (subs[i].armed && subs[i].onReadingError) {
            try { subs[i].onReadingError(); } catch (e) {}
          }
        }
      };

      ndef.onreading = function(event) {
        var subs = subscribers.slice();
        for (var i = 0; i < subs.length; i++) {
          if (subs[i].armed && subs[i].onReading) {
            try { subs[i].onReading(event); } catch (e) {}
          }
        }
      };

      var hiddenNow = typeof document !== 'undefined' && document.visibilityState === 'hidden';
      setState('held', hiddenNow ? 'page hidden' : '');
      return true;
    }, async function(error) {
      if (abortCtrl !== ctrl) return false;
      scanInFlight = false;
      scanPromise = null;
      if (ctrl.signal.aborted || !holdEnabled) {
        return false;
      }
      if (error && error.name === 'AbortError') {
        return false;
      }
      if (error && error.name === 'NotSupportedError') {
        setState('unavailable', 'Web NFC not supported');
        return false;
      }
      if (error && error.name === 'NotAllowedError') {
        var perm = await getNfcPermissionState();
        if (abortCtrl !== ctrl) {
          return false;
        }
        if (ctrl.signal.aborted || !holdEnabled || isScanAlive()) {
          return isScanAlive();
        }
        if (perm !== 'denied' && (!hadGesture || perm === 'prompt')) {
          setState('idle', '');
          attachGestureListeners();
        } else {
          detachGestureListeners();
          setState('refused', 'permission denied');
        }
        return false;
      }
      scheduleRetry((error && error.message) || 'NFC scan error');
      return false;
    });

    return scanPromise;
  }

  function setHoldEnabled(enabled) {
    holdEnabled = !!enabled;
    if (!holdEnabled) {
      releaseHardware('released', 'hold off');
    } else {
      retryAttempt = 0;
      acquire({ fromGesture: true });
    }
  }

  function onStateChange(fn) {
    if (typeof fn !== 'function') return function() {};
    stateListeners.push(fn);
    try { fn(getState()); } catch (e) {}
    return function unsubscribe() {
      var idx = stateListeners.indexOf(fn);
      if (idx !== -1) stateListeners.splice(idx, 1);
    };
  }

  function subscribe(sub) {
    subscribers.push(sub);
    return function unsubscribe() {
      var idx = subscribers.indexOf(sub);
      if (idx !== -1) subscribers.splice(idx, 1);
    };
  }

  function isHeld() {
    return state === 'held';
  }

  function bindUi() {
    if (typeof document === 'undefined') return;
    var toggleEl = document.getElementById('nfc-hold-toggle');
    if (toggleEl && !toggleEl._nfcBound) {
      toggleEl._nfcBound = true;
      toggleEl.addEventListener('click', function() {
        setHoldEnabled(!holdEnabled);
      });
    }
    var statusEl = document.getElementById('nfc-hold-status');
    if (statusEl && !statusEl._nfcBound) {
      statusEl._nfcBound = true;
      statusEl.addEventListener('click', function() {
        if (state === 'lost' || state === 'idle' || (state === 'released' && holdEnabled)) {
          retryAttempt = 0;
          acquire({ fromGesture: true });
        }
      });
    }
    syncHoldBar();
  }

  if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
    document.addEventListener('visibilitychange', function() {
      if (document.visibilityState === 'hidden') {
        if (isScanAlive()) {
          setState('held', 'page hidden');
        }
      } else if (document.visibilityState === 'visible') {
        if (isScanAlive()) {
          if (reason === 'page hidden') {
            setState('held', '');
          }
          return;
        }
        if (holdEnabled && state === 'lost') {
          acquire({ fromResume: true });
        }
      }
    });
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', bindUi);
    } else {
      bindUi();
    }
  }

  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    window.addEventListener('focus', function() {
      if (isScanAlive()) return;
      if (holdEnabled && state === 'lost' &&
          (typeof document === 'undefined' || document.visibilityState === 'visible')) {
        acquire({ fromResume: true });
      }
    });
  }

  var api = {
    acquire: acquire,
    setHoldEnabled: setHoldEnabled,
    getState: getState,
    onStateChange: onStateChange,
    isHeld: isHeld,
    _subscribe: subscribe,
  };
  if (typeof window !== 'undefined') {
    window.BoltcardNfc = api;
  }
  return api;
})();

// `opts.accept`, when given, is asked of every reading before the debounce window: a reading it
// refuses leaves the window as it was, so the tap that follows counts from the last reading the
// page took (issue #145). It must answer synchronously: a returned promise is taken as a yes. A
// predicate that throws refuses the reading, and the page is not told.
function createNfcScanner(opts) {
  window._nfcPageHandler = true;
  if (window._nfcGateAbort) { window._nfcGateAbort.abort(); window._nfcGateAbort = null; }
  var _active = false;
  var lastReadTime = 0;
  var o = Object.assign({
    onTap: null,
    onError: null,
    onStatus: null,
    accept: null,
    prefixes: ['lnurlw://', 'lnurlp://', 'https://'],
    continuous: true,
    debounceMs: 1500
  }, opts || {});

  var sub = {
    armed: false,
    onReadingError: function() {
      if (o.onError) o.onError(new Error('NFC read failed'), 'scan');
    },
    onReading: async function(event) {
      if (!sub.armed) return;
      var taken = true;
      if (typeof o.accept === 'function') {
        try { taken = !!o.accept(); } catch (e) { taken = false; }
      }
      if (!taken) return;
      var now = Date.now();
      if (o.debounceMs > 0 && now - lastReadTime < o.debounceMs) return;
      lastReadTime = now;
      var serial = normalizeNfcSerial(event.serialNumber);
      var url = await extractNdefUrl(event.message.records, o.prefixes);
      url = normalizeBrowserNfcUrl(url);
      if (!o.continuous && _active) stop();
      if (o.onTap) {
        try { await o.onTap({ url: url, serial: serial, records: event.message.records, event: event }); }
        catch (e) { if (o.onError) o.onError(e, 'parse'); }
      }
    }
  };
  BoltcardNfc._subscribe(sub);
  BoltcardNfc.onStateChange(function(st) {
    if (st.state === 'held' && sub.armed && !_active) {
      _active = true;
      if (o.onStatus) o.onStatus('scanning');
    }
  });

  async function scan() {
    if (!browserSupportsNfc()) {
      if (o.onError) o.onError(new Error('Web NFC not supported'), 'permission');
      return;
    }
    sub.armed = true;
    if (o.onStatus) o.onStatus('starting');
    var ok = await BoltcardNfc.acquire();
    if (ok && sub.armed) {
      _active = true;
      if (o.onStatus) o.onStatus('scanning');
    } else {
      _active = false;
      var st = BoltcardNfc.getState();
      if (st.state === 'refused') {
        if (o.onError) o.onError(new DOMException('Permission denied', 'NotAllowedError'), 'permission');
      } else if (st.state === 'unavailable') {
        if (o.onError) o.onError(new Error('Web NFC not supported'), 'permission');
      }
      if (o.onStatus) o.onStatus('stopped');
    }
  }

  function stop() {
    sub.armed = false;
    _active = false;
    if (o.onStatus) o.onStatus('stopped');
  }

  function restart() {
    stop();
    setTimeout(function() { scan(); }, 200);
  }

  function isActive() { return _active; }

  return { scan: scan, stop: stop, restart: restart, isActive: isActive };
}

function stateLabel(state) {
  var labels = {
    'new': 'New',
    'pending': 'Pending',
    'discovered': 'Discovered',
    'keys_delivered': 'Keys Delivered',
    'active': 'Active',
    'wipe_requested': 'Wipe Requested',
    'terminated': 'Terminated',
    'legacy': 'Legacy',
  };
  return labels[state] || state;
}

function stateColor(state) {
  var colors = {
    'active': 'text-emerald-400',
    'discovered': 'text-blue-400',
    'pending': 'text-yellow-400',
    'keys_delivered': 'text-cyan-400',
    'terminated': 'text-red-400',
    'wipe_requested': 'text-orange-400',
    'new': 'text-gray-400',
    'legacy': 'text-gray-500',
  };
  return colors[state] || 'text-gray-300';
}

function provenanceLabel(p, short) {
  var full = {
    'public_issuer': 'Public Key',
    'env_issuer': 'Private (Server)',
    'percard': 'Per-Card Import',
    'user_provisioned': 'User Provisioned',
    'unknown': 'Unknown',
  };
  var abbr = {
    'public_issuer': 'Public',
    'env_issuer': 'Private',
    'percard': 'Per-Card',
    'user_provisioned': 'User',
    'unknown': 'Unknown',
  };
  return short ? (abbr[p] || p || '-') : (full[p] || p || 'Unknown');
}

function provenanceColor(p) {
  if (p === 'public_issuer') return 'text-yellow-400';
  if (p === 'env_issuer') return 'text-emerald-400';
  return 'text-gray-300';
}
