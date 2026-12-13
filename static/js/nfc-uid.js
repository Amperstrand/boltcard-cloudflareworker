// nfc-uid.js — classic script (no import/export): NFC UID Reader page (GET /nfc-uid).
(function () {
  var statusEl = document.getElementById('status');
  var uidEl = document.getElementById('uid');
  var btn = document.getElementById('btn');
  if (!statusEl || !uidEl || !btn) return;

  function setStatus(message) {
    statusEl.textContent = message;
  }

  async function startScan() {
    if (!('NDEFReader' in window)) { setStatus('Web NFC not supported'); return; }
    try {
      var ndef = new NDEFReader();
      await ndef.scan();
      setStatus('Scanning... tap a card');
      ndef.onreading = function (e) {
        var uid = e.serialNumber.replace(/:/g, '').toUpperCase();
        uidEl.textContent = uid;
        setStatus('UID read! ' + new Date().toLocaleTimeString());
      };
      ndef.onreadingerror = function () { setStatus('Read error, try again'); };
    } catch (err) {
      setStatus('Error: ' + err.message);
    }
  }

  btn.addEventListener('click', startScan);

  if ('NDEFReader' in window && navigator.permissions) {
    navigator.permissions.query({ name: 'nfc' }).then(function (r) {
      if (r.state === 'granted') startScan();
    }).catch(function () {
      // A browser that does not know the "nfc" permission name refuses the query; the button still works.
    });
  }
})();
