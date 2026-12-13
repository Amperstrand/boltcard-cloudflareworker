// nfc-uid.js — classic script (no import/export): NFC UID Reader page (GET /nfc-uid).
// Reads through the shared reader in nfc.js (createNfcScanner): that file owns the
// NFC hardware, and no other file under static/js constructs NDEFReader.
(function () {
  var statusEl = document.getElementById('status');
  var uidEl = document.getElementById('uid');
  var btn = document.getElementById('btn');
  if (!statusEl || !uidEl || !btn) return;
  if (typeof createNfcScanner !== 'function') {
    statusEl.textContent = 'Error: nfc.js is not loaded';
    return;
  }

  function setStatus(message) {
    statusEl.textContent = message;
  }

  var scanner = createNfcScanner({
    debounceMs: 0,
    onTap: function (tap) {
      uidEl.textContent = tap.serial.toUpperCase();
      setStatus('UID read! ' + new Date().toLocaleTimeString());
    },
    onError: function (err, stage) {
      if (stage === 'scan') { setStatus('Read error, try again'); return; }
      var message = err && err.message ? err.message : String(err);
      if (/not supported/i.test(message)) { setStatus('Web NFC not supported'); return; }
      setStatus('Error: ' + message);
    },
    onStatus: function (status) {
      if (status === 'scanning') setStatus('Scanning... tap a card');
    }
  });

  btn.addEventListener('click', function () {
    scanner.scan();
  });

  // Start by itself when the browser was already given permission; otherwise the button starts it.
  if (navigator.permissions && navigator.permissions.query) {
    navigator.permissions.query({ name: 'nfc' }).then(function (result) {
      if (result.state === 'granted') scanner.scan();
    }).catch(function () {
      // A browser that does not know the "nfc" permission name refuses the query; the button still works.
    });
  }
})();
