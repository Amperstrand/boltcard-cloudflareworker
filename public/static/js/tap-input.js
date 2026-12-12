// tap-input.js — classic script (no import/export)
// Shared NDEF URL parser and keyboard-wedge capture helper for POS and Top-Up.

var MAX_TAP_INPUT_LENGTH = 2048;

function parseTapUrl(rawInput, opts) {
  var o = opts || {};
  var maxLength = typeof o.maxLength === 'number' && o.maxLength > 0 ? o.maxLength : MAX_TAP_INPUT_LENGTH;
  var prefix = typeof o.prefix === 'string' ? o.prefix : '';
  var suffix = typeof o.suffix === 'string' ? o.suffix : '';

  if (typeof rawInput !== 'string') {
    return { ok: false, code: 'empty', error: 'No card data received' };
  }
  if (rawInput.length > maxLength) {
    return { ok: false, code: 'too_long', error: 'Card input is too long' };
  }

  var cleaned = rawInput.replace(/^[\r\n]+|[\r\n]+$/g, '');
  if (prefix && cleaned.startsWith(prefix)) {
    cleaned = cleaned.slice(prefix.length);
  }
  if (suffix && cleaned.endsWith(suffix)) {
    cleaned = cleaned.slice(0, cleaned.length - suffix.length);
  }
  cleaned = cleaned.replace(/^[\r\n]+|[\r\n]+$/g, '').trim();

  if (!cleaned) {
    return { ok: false, code: 'empty', error: 'No card data received' };
  }

  if (/[\x00-\x1f\x7f]/.test(cleaned)) {
    return { ok: false, code: 'control_chars', error: 'Card input contains unsupported control characters' };
  }

  var parsed;
  try {
    parsed = new URL(cleaned);
  } catch (_) {
    return { ok: false, code: 'invalid_url', error: 'Invalid card URL: expected an http(s) URL with p and c parameters' };
  }

  if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || !parsed.hostname) {
    return { ok: false, code: 'invalid_scheme', error: 'Unsupported URL scheme: only http and https card URLs are accepted' };
  }

  var p = parsed.searchParams.get('p');
  var c = parsed.searchParams.get('c');
  if (!p || !p.trim() || !c || !c.trim()) {
    return { ok: false, code: 'missing_params', error: 'Card URL missing p or c parameters' };
  }

  return { ok: true, url: parsed.href, p: p, c: c };
}

function createWedgeCapture(opts) {
  var o = opts || {};
  var input = o.input || null;
  var maxLength = typeof o.maxLength === 'number' && o.maxLength > 0 ? o.maxLength : MAX_TAP_INPUT_LENGTH;
  var active = true;
  var inFlight = false;

  function readPrefix() {
    if (typeof o.getPrefix === 'function') return String(o.getPrefix() || '');
    return typeof o.prefix === 'string' ? o.prefix : '';
  }

  function readSuffix() {
    if (typeof o.getSuffix === 'function') return String(o.getSuffix() || '');
    return typeof o.suffix === 'string' ? o.suffix : '';
  }

  function submitRaw(raw) {
    if (!active) return false;
    if (inFlight || (typeof o.isBusy === 'function' && o.isBusy())) {
      if (typeof o.onBusy === 'function') o.onBusy();
      return false;
    }
    if (typeof raw !== 'string' || !raw.replace(/[\r\n\s]/g, '')) {
      return false;
    }

    var parsed = parseTapUrl(raw, {
      prefix: readPrefix(),
      suffix: readSuffix(),
      maxLength: maxLength,
    });

    if (!parsed.ok) {
      if (typeof o.onError === 'function') o.onError(parsed);
      return false;
    }

    if (typeof o.onTap !== 'function') return true;

    inFlight = true;
    var release = function() {
      inFlight = false;
    };
    var handleFailure = function(err) {
      release();
      if (typeof window !== 'undefined' && typeof window.reportClientError === 'function') {
        window.reportClientError(err, 'tap-input.js:onTap');
      }
      if (typeof o.onError === 'function') {
        o.onError({
          ok: false,
          code: 'submit_error',
          error: (err && err.message) || 'Card submit failed',
        });
      }
    };
    try {
      Promise.resolve(o.onTap(parsed)).then(release, handleFailure);
    } catch (err) {
      handleFailure(err);
    }
    return true;
  }

  function handleKeyDown(e) {
    if (!e || !active) return;
    if (e.key === 'Escape') {
      if (input && input.value) {
        input.value = '';
        if (typeof e.preventDefault === 'function') e.preventDefault();
        if (typeof o.onClear === 'function') o.onClear();
      } else if (typeof o.onEmptyEscape === 'function') {
        if (typeof e.preventDefault === 'function') e.preventDefault();
        o.onEmptyEscape();
      }
      return;
    }
    if (e.key !== 'Enter' && e.key !== 'NumpadEnter') return;
    if (typeof e.preventDefault === 'function') e.preventDefault();
    var raw = input ? input.value : '';
    if (input) input.value = '';
    submitRaw(raw);
  }

  function handleInput() {
    if (!input || !active) return;
    if (input.value.length > maxLength + 1024) {
      input.value = input.value.slice(0, maxLength + 1);
    }
    if (input.value.length > 0 && typeof o.onPartial === 'function') {
      o.onPartial(input.value.length);
    }
  }

  if (input && typeof input.addEventListener === 'function') {
    input.addEventListener('keydown', handleKeyDown);
    input.addEventListener('input', handleInput);
  }

  return {
    clear: function() {
      if (input) input.value = '';
    },
    focus: function() {
      if (input && typeof input.focus === 'function') input.focus();
    },
    setActive: function(flag) {
      active = Boolean(flag);
    },
    isInFlight: function() {
      return inFlight;
    },
    submit: submitRaw,
    destroy: function() {
      active = false;
      if (input && typeof input.removeEventListener === 'function') {
        input.removeEventListener('keydown', handleKeyDown);
        input.removeEventListener('input', handleInput);
      }
    },
  };
}

if (typeof window !== 'undefined') {
  window.BoltcardTapInput = {
    MAX_TAP_INPUT_LENGTH: MAX_TAP_INPUT_LENGTH,
    parseTapUrl: parseTapUrl,
    createWedgeCapture: createWedgeCapture,
  };
}
