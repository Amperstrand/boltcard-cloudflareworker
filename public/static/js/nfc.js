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
  if (typeof window.reportClientError === 'function') {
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
  var hasAcquiredOnce = false;
  var state = browserSupportsNfc() ? 'released' : 'unavailable';
  var reason = browserSupportsNfc() ? '' : 'Web NFC not supported';
  var abortCtrl = null;
  var activeReader = null;
  var scanInFlight = false;
  var retryTimer = null;
  var retryAttempt = 0;
  var BASE_BACKOFF_MS = 200;
  var MAX_BACKOFF_MS = 5000;
  var MAX_RETRIES = 6;
  var stateListeners = [];
  var subscribers = [];

  function formatStatusText(st, rsn) {
    if (st === 'held') return 'NFC: held';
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

  function releaseHardware(nextState, nextReason) {
    clearRetry();
    if (abortCtrl) {
      try { abortCtrl.abort(); } catch (e) {}
      abortCtrl = null;
    }
    activeReader = null;
    scanInFlight = false;
    setState(nextState, nextReason);
  }

  function scheduleRetry(errMsg) {
    if (!holdEnabled) return;
    if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
    if (abortCtrl) {
      try { abortCtrl.abort(); } catch (e) {}
      abortCtrl = null;
    }
    activeReader = null;
    scanInFlight = false;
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

  async function acquire(opts) {
    var options = opts || {};
    if (!browserSupportsNfc()) {
      setState('unavailable', 'Web NFC not supported');
      return false;
    }
    if (!holdEnabled) {
      setState('released', 'hold off');
      return false;
    }
    if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
      setState('released', 'page hidden');
      return false;
    }
    if (state === 'held' && activeReader && abortCtrl && !abortCtrl.signal.aborted) {
      return true;
    }
    if (scanInFlight) return false;
    clearRetry();
    scanInFlight = true;
    if (abortCtrl) {
      try { abortCtrl.abort(); } catch (e) {}
    }
    var ctrl = new AbortController();
    abortCtrl = ctrl;
    try {
      var ndef = new NDEFReader();
      await ndef.scan({ signal: ctrl.signal });
      if (ctrl.signal.aborted) {
        scanInFlight = false;
        return false;
      }
      activeReader = ndef;
      hasAcquiredOnce = true;
      retryAttempt = 0;
      scanInFlight = false;
      setState('held', '');

      ndef.onreadingerror = function() {
        var subs = subscribers.slice();
        for (var i = 0; i < subs.length; i++) {
          if (subs[i].armed && subs[i].onReadingError) {
            try { subs[i].onReadingError(); } catch (e) {}
          }
        }
        scheduleRetry('NFC read error');
      };

      ndef.onreading = function(event) {
        var subs = subscribers.slice();
        for (var i = 0; i < subs.length; i++) {
          if (subs[i].armed && subs[i].onReading) {
            try { subs[i].onReading(event); } catch (e) {}
          }
        }
      };

      return true;
    } catch (error) {
      scanInFlight = false;
      if (error && error.name === 'AbortError') {
        return false;
      }
      if (error && error.name === 'NotSupportedError') {
        setState('unavailable', 'Web NFC not supported');
        return false;
      }
      if (error && error.name === 'NotAllowedError') {
        if (options.fromResume && hasAcquiredOnce) {
          setState('lost', 'Tap to resume');
        } else {
          setState('refused', 'permission denied');
        }
        return false;
      }
      scheduleRetry((error && error.message) || 'NFC scan error');
      return false;
    }
  }

  function setHoldEnabled(enabled) {
    holdEnabled = !!enabled;
    if (!holdEnabled) {
      releaseHardware('released', 'hold off');
    } else {
      retryAttempt = 0;
      acquire();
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
        if (state === 'lost' || (state === 'released' && holdEnabled)) {
          retryAttempt = 0;
          acquire();
        }
      });
    }
    syncHoldBar();
  }

  if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
    document.addEventListener('visibilitychange', function() {
      if (document.visibilityState === 'hidden') {
        if (state === 'held' || scanInFlight || retryTimer !== null) {
          releaseHardware('released', 'page hidden');
        }
      } else if (document.visibilityState === 'visible') {
        if (holdEnabled && hasAcquiredOnce && state !== 'held' && state !== 'refused' && state !== 'unavailable') {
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
      if (holdEnabled && hasAcquiredOnce && state !== 'held' && state !== 'refused' && state !== 'unavailable') {
        acquire({ fromResume: true });
      }
    });
    window.addEventListener('pagehide', function() {
      releaseHardware('released', 'page closed');
    });
    window.addEventListener('beforeunload', function() {
      releaseHardware('released', 'page closed');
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

function createNfcScanner(opts) {
  window._nfcPageHandler = true;
  if (window._nfcGateAbort) { window._nfcGateAbort.abort(); window._nfcGateAbort = null; }
  var _active = false;
  var lastReadTime = 0;
  var o = Object.assign({
    onTap: null,
    onError: null,
    onStatus: null,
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
