// nfc-gate.js — passive NFC capture to prevent Android OS from intercepting taps
(function() {
  if (typeof browserSupportsNfc !== 'function' || !browserSupportsNfc()) return;
  if (typeof BoltcardNfc === 'undefined') return;
  window._nfcPageHandler = !!window._nfcPageHandler;

  var gateSub = {
    armed: true,
    onReading: function(event) {
      if (window._nfcPageHandler) return;
      if (typeof extractNdefUrl === 'function') {
        extractNdefUrl(event.message.records, ['lnurlw://', 'lnurlp://', 'https://']).then(function(url) {
          navigateToCardUrl(url);
        }).catch(function() {});
      }
    },
    onReadingError: null,
  };
  BoltcardNfc._subscribe(gateSub);

  function startGate() {
    if (window._nfcPageHandler) return;
    BoltcardNfc.acquire().catch(function() {});
  }

  function navigateToCardUrl(rawUrl) {
    if (!rawUrl) return;
    var url = typeof normalizeBrowserNfcUrl === 'function' ? normalizeBrowserNfcUrl(rawUrl) : rawUrl;
    try {
      var u = new URL(url, location.origin);
      if (u.origin === location.origin && u.pathname === '/' && u.searchParams.has('p') && u.searchParams.has('c')) {
        location.href = u.href;
      }
    } catch (e) {}
  }

  startGate();
})();
