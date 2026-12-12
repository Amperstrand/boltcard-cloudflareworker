// topup.js — classic script (no import/export)
// Depends on: nfc.js (browserSupportsNfc, createNfcScanner), tap-input.js (BoltcardTapInput)

(function() {
  var tapInputApi = (typeof window !== 'undefined' && window.BoltcardTapInput) ? window.BoltcardTapInput : null;

  function parseTapParams(rawUrl) {
    if (tapInputApi && typeof tapInputApi.parseTapUrl === 'function') {
      return tapInputApi.parseTapUrl(rawUrl);
    }
    if (typeof rawUrl !== 'string' || !rawUrl.trim()) {
      return { ok: false, code: 'empty', error: 'Could not read card URL' };
    }
    try {
      var parsed = new URL(rawUrl.trim());
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        return { ok: false, code: 'invalid_scheme', error: 'Unsupported URL scheme: only http and https card URLs are accepted' };
      }
      var p = parsed.searchParams.get('p');
      var c = parsed.searchParams.get('c');
      if (!p || !c) {
        return { ok: false, code: 'missing_params', error: 'Card URL missing p or c parameters' };
      }
      return { ok: true, url: parsed.href, p: p, c: c };
    } catch (_) {
      return { ok: false, code: 'invalid_url', error: 'USB reader must output a URL with p and c parameters' };
    }
  }
  // Result box helpers (inlined)
  var resultBox = document.getElementById('result-box');
  var resultIcon = document.getElementById('result-icon');
  var resultTitle = document.getElementById('result-title');
  var resultMessage = document.getElementById('result-message');

  function showResult(kind, title, message) {
    resultBox.classList.remove('hidden');
    resultTitle.textContent = title;
    resultMessage.textContent = message;
    if (kind === 'success') {
      resultBox.className = 'w-full max-w-xs rounded-xl border p-4 mb-4 border-emerald-500/40 bg-emerald-900/20';
      resultIcon.textContent = '\u2713';
      resultIcon.className = 'text-2xl leading-none text-emerald-400';
      resultTitle.className = 'font-bold text-sm text-emerald-300';
      resultMessage.className = 'text-xs mt-0.5 text-emerald-100/90';
    } else {
      resultBox.className = 'w-full max-w-xs rounded-xl border p-4 mb-4 border-red-500/40 bg-red-900/20';
      resultIcon.textContent = '\u2717';
      resultIcon.className = 'text-2xl leading-none text-red-400';
      resultTitle.className = 'font-bold text-sm text-red-300';
      resultMessage.className = 'text-xs mt-0.5 text-red-100/90';
    }
  }

  function clearResult() {
    resultBox.className = 'hidden w-full max-w-xs rounded-xl border p-4 mb-4';
  }

  // Operator logout
  function operatorLogout() {
    fetch('/operator/logout', { method: 'POST' }).then(function() { window.location.href = '/operator/login'; });
  }

  // Amount helpers (integer-only)
  function normalizeAmount(val) {
    if (!val || val === '.') return '0';
    var s = String(val).replace(/[^0-9]/g, '');
    if (s === '') s = '0';
    s = s.replace(/^0+(\d)/, '$1');
    return s;
  }

  function formatDisplay(val) {
    var n = normalizeAmount(val);
    return n.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  }

  var amountInput = '0';
  var appState = 'idle';
  var nfcScanner = null;

  var amountDisplay = document.getElementById('amount-display');
  var keypad = document.getElementById('keypad');
  var nfcTapBtn = document.getElementById('nfc-tap-btn');
  var wedgeArea = document.getElementById('wedge-area');
  var wedgeInput = document.getElementById('wedge-input');
  var nfcBtnArea = document.getElementById('nfc-btn-area');
  var toggleWedge = document.getElementById('toggle-wedge');
  var logoutBtn = document.getElementById('logout-btn');

  nfcScanner = createNfcScanner({
    continuous: false,
    debounceMs: 0,
    onStatus: function(status) {
      if (status === 'scanning') { appState = 'scanning'; updateView(); }
    },
    onError: function(err, phase) {
      appState = 'idle';
      updateView();
      if (phase === 'scan') showResult('error', 'NFC error', 'Could not read card. Try again.');
      else if (phase !== 'permission') showResult('error', 'NFC error', err.message);
    },
    onTap: async function(data) {
      var parsed = parseTapParams(data && data.url);
      if (!parsed.ok) {
        appState = 'idle';
        updateView();
        showResult('error', parsed.code === 'empty' ? 'No card data' : 'Invalid card data', parsed.error);
        return;
      }
      try {
        await submitTopup(parsed.p, parsed.c);
       } catch(e) {
        if (typeof window.reportClientError === 'function') window.reportClientError(e, 'topup.js:card-read');
        appState = 'idle';
        updateView();
        showResult('error', 'Card read error', e.message);
      }
    }
  });

  keypad.addEventListener('click', function(e) {
    var btn = e.target.closest('[data-key]');
    if (!btn) return;
    handleKeypad(btn.dataset.key);
  });

  nfcTapBtn.addEventListener('click', function() {
    if (appState !== 'idle') return;
    clearResult();
    nfcScanner.scan();
  });
  toggleWedge.addEventListener('click', toggleWedgeMode);
  logoutBtn.addEventListener('click', operatorLogout);
  if (tapInputApi && typeof tapInputApi.createWedgeCapture === 'function') {
    tapInputApi.createWedgeCapture({
      input: wedgeInput,
      isBusy: function() { return appState !== 'idle'; },
      onTap: function(parsed) { return submitTopup(parsed.p, parsed.c); },
      onError: function(err) {
        showResult('error', 'Invalid card read', (err && err.error) || 'USB reader must output a URL with p and c parameters');
      },
    });
  } else {
    wedgeInput.addEventListener('keydown', handleWedgeInput);
  }

  if (!browserSupportsNfc()) {
    toggleWedgeMode();
    toggleWedge.classList.add('hidden');
  } else {
    canAutoStartNfc().then(function(granted) {
      if (granted) {
        window.addEventListener('load', function() { clearResult(); nfcScanner.scan(); });
      }
      // If not granted, the nfc-tap-btn click handler provides the user gesture
    });
  }

  function handleKeypad(key) {
    if (appState !== 'idle') return;
    if (key === 'backspace') {
      amountInput = amountInput.length > 1 ? amountInput.slice(0, -1) : '0';
    } else if (key === 'clear') {
      amountInput = '0';
    } else if (/^[0-9]$/.test(key)) {
      amountInput = amountInput === '0' ? key : amountInput + key;
    }
    amountInput = normalizeAmount(amountInput);
    updateView();
  }

  function toggleWedgeMode() {
    var isHidden = wedgeArea.classList.contains('hidden');
    wedgeArea.classList.toggle('hidden');
    nfcBtnArea.classList.toggle('hidden');
    if (isHidden) {
      wedgeInput.focus();
      toggleWedge.textContent = 'NFC TAP';
    } else {
      nfcScanner.stop();
      toggleWedge.textContent = 'USB READER';
    }
  }

  function handleWedgeInput(e) {
    if (e.key !== 'Enter') return;
    var val = wedgeInput.value.trim();
    if (!val) return;
    wedgeInput.value = '';

    var parsed = parseTapParams(val);
    if (parsed.ok) {
      submitTopup(parsed.p, parsed.c);
      return;
    }

    showResult('error', 'Invalid card read', parsed.error);
  }

  function updateView() {
    amountDisplay.textContent = formatDisplay(amountInput);
    nfcTapBtn.disabled = appState !== 'idle' || amountInput === '0';
    if (appState === 'idle') {
      nfcTapBtn.textContent = amountInput === '0' ? 'TAP CARD TO TOP UP' : 'SCANNING FOR CARD...';
    } else if (appState === 'scanning') {
      nfcTapBtn.textContent = 'SCANNING FOR CARD...';
    } else {
      nfcTapBtn.textContent = 'TAP CARD TO TOP UP';
    }
  }

  // Payment intents (FAULT-FINDING-2): one idempotency key per form submission,
  // kept across failed attempts of the same submission. A retry of a request
  // whose answer was lost is answered with the original result instead of
  // crediting the card twice. Replaced after a success or a key conflict.
  var idempotencyField = document.getElementById('idempotency-key');
  var pendingIdempotencyKey = '';

  function generateUuid() {
    var c = typeof crypto !== 'undefined' ? crypto : null;
    if (c && typeof c.getRandomValues === 'function') {
      var bytes = new Uint8Array(16);
      c.getRandomValues(bytes);
      bytes[6] = (bytes[6] & 0x0f) | 0x40;
      bytes[8] = (bytes[8] & 0x3f) | 0x80;
      var hex = '';
      for (var i = 0; i < 16; i++) {
        hex += (bytes[i] < 16 ? '0' : '') + bytes[i].toString(16);
      }
      return hex.slice(0, 8) + '-' + hex.slice(8, 12) + '-' + hex.slice(12, 16) + '-' + hex.slice(16, 20) + '-' + hex.slice(20);
    }
    if (c && typeof c.randomUUID === 'function') {
      return c.randomUUID();
    }
    return '';
  }

  function newIdempotencyKey() {
    pendingIdempotencyKey = '';
    if (idempotencyField) idempotencyField.value = '';
    var key = generateUuid();
    pendingIdempotencyKey = key;
    if (idempotencyField) idempotencyField.value = key;
    return key;
  }

  function currentIdempotencyKey() {
    var existing = idempotencyField ? idempotencyField.value : pendingIdempotencyKey;
    if (existing) return existing;
    return newIdempotencyKey();
  }

  async function submitTopup(p, c) {
    if (appState !== 'idle') return;
    var amount = parseInt(normalizeAmount(amountInput), 10);
    if (!amount || amount <= 0) {
      showResult('error', 'Invalid amount', 'Enter an amount first');
      return;
    }
    appState = 'processing';
    updateView();
    try {
      var idempotencyKey = currentIdempotencyKey();
      var payload = { p: p, c: c, amount: amount };
      if (idempotencyKey) payload.idempotencyKey = idempotencyKey;
      var resp = await fetch('/operator/topup/apply', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      var data = await resp.json();
      if (resp.ok && data.success) {
        newIdempotencyKey();
        showResult('success', 'Top-up successful', (data.idempotentReplay ? 'This request was already applied — showing its original result. ' : '') + 'New balance: ' + (data.balance !== undefined ? data.balance : 'unknown'));
        amountInput = '0';
        updateView();
      } else {
        if (resp.status === 409) newIdempotencyKey();
        showResult('error', 'Top-up failed', resp.status === 409 ? 'An earlier attempt of this top-up was already applied for a different amount. Check the balance before topping up again.' : (data.error || data.reason || 'Unknown error'));
      }
     } catch(e) {
       if (typeof window.reportClientError === 'function') window.reportClientError(e, 'topup.js:network');
       showResult('error', 'Network error', e.message || 'Could not reach server');
     }
    appState = 'idle';
    updateView();
  }

  updateView();
})();
