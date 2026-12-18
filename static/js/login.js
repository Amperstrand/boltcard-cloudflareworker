// login.js — classic script (no import/export)
// Depends on: nfc.js, helpers.js, card-info.js, card-actions.js, programming.js

(function() {
  // Read server config from data attributes
  var loginView = document.getElementById('login-view');
  var API_HOST = loginView ? loginView.getAttribute('data-api-host') : '';
  var DEFAULT_PROGRAMMING_ENDPOINT = loginView ? loginView.getAttribute('data-default-endpoint') : '';

  // State
  var loginTime = null;
  var timerInterval = null;

  // One card flow at a time (issue #140). A flow is a server validation and any
  // request it triggers (the wipe confirmation's terminate). A tap that arrives
  // while a flow is running is ignored, so two answers can never race over the
  // shared card state. A flow that has run for FLOW_MAX_MS or longer is treated as
  // hung: the next tap supersedes it and its late answer is dropped.
  var FLOW_MAX_MS = 30000;
  var flowSeq = 0;
  var flowBusy = false;
  var flowStartedAt = 0;

  function flowBusyNow() {
    // performance.now() is monotonic: a wall-clock step cannot stretch the bound.
    return flowBusy && performance.now() - flowStartedAt < FLOW_MAX_MS;
  }

  // Decides for every tap whether the page takes it. A tap that is taken always
  // supersedes a hung flow, even when the tap itself starts no request, so a
  // hung flow's late answer can never render over what the tap shows.
  function acceptTap() {
    if (flowBusyNow()) return false;
    // A flow past its bound stays past it (monotonic clock): bumping the
    // sequence is enough to retire it.
    if (flowBusy) flowSeq++;
    return true;
  }

  function beginFlow() {
    flowSeq++;
    flowBusy = true;
    flowStartedAt = performance.now();
    return flowSeq;
  }

  function flowIsStale(flow) {
    return flow !== flowSeq;
  }

  // The status line for a tap the page cannot take yet.
  function sayStillProcessing() {
    document.getElementById('scan-status').textContent = 'Still processing the previous card. Wait for it to finish, then tap again.';
  }

  function settleFlow(flow, promise) {
    function done() {
      if (flow === flowSeq) flowBusy = false;
    }
    promise.then(done, done);
  }

  var scanner = createNfcScanner({
    continuous: true,
    debounceMs: 3000,
    prefixes: ['lnurlw://', 'lnurlp://', 'https://'],
    // Asked before the scanner's debounce window (issue #145). A tap refused here is seen and said,
    // but leaves the window as it was: the retry that follows counts from the last tap the page
    // took, not from this one.
    accept: function() {
      if (!flowBusyNow()) return true;
      sayStillProcessing();
      return false;
    },
    onTap: function(tap) {
      if (!acceptTap()) {
        // A flow that is past its bound was retired above; this is the same refusal, kept for a page
        // that reaches it: the tap was seen, and is said so instead of dropped in silence.
        sayStillProcessing();
        return;
      }
      beginCardView();
      clearErrors();
      var statusEl = document.getElementById('scan-status');
      if (tap.url) {
        showNdef(tap.url);
        statusEl.textContent = 'Card detected! Verifying...';
        try {
          var urlObj = new URL(tap.url);
          var p = urlObj.searchParams.get('p');
          var c = urlObj.searchParams.get('c');
          if (p && c) {
            var flow = beginFlow();
            settleFlow(flow, validateWithServer(p, c).then(function(result) {
              if (flowIsStale(flow)) return;
              if (result.success) {
                if (!result.deployed && !result.public) {
                  showUndeployedCard(result);
                } else if (result.public) {
                  showPublicCard(result);
                } else {
                  showPrivateCard(result);
                }
                scanner.stop();
              } else {
                showPersistentError(result.error || result.reason || 'Authentication failed');
                statusEl.textContent = 'Failed. Tap card to retry.';
              }
            }).catch(function(e) {
              if (flowIsStale(flow)) return;
              if (typeof window.reportClientError === 'function') window.reportClientError(e, 'login.js:validate-server');
              showPersistentError('Validation error: ' + e.message);
              statusEl.textContent = 'Error. Tap to retry.';
            }));
          } else {
            showPersistentError('Card URL missing p/c parameters. Raw: ' + tap.url);
            statusEl.textContent = 'Invalid card. Tap to retry.';
          }
        } catch(e) {
          if (typeof window.reportClientError === 'function') window.reportClientError(e, 'login.js:parse-url');
          showPersistentError('Could not parse card URL: ' + e.message + '. Raw: ' + tap.url);
          statusEl.textContent = 'Parse error. Tap to retry.';
        }
      }
      if (!tap.url && tap.serial) {
        var uid = tap.serial;
        if (/^[0-9a-f]{14}$/.test(uid)) {
          showNdef('No NDEF record found. UID: ' + uid.toUpperCase());
          statusEl.textContent = 'Card detected! Reading UID...';
          var uidFlow = beginFlow();
          settleFlow(uidFlow, validateUid(uid).then(function(result) {
            if (flowIsStale(uidFlow)) return;
            var followUp = null;
            if (result.success) {
              if (result.deployed) {
                if (result.cardState === 'terminated') {
                  showTerminatedCard(result);
                } else if (result.cardState === 'wipe_requested') {
                  followUp = autoConfirmWipe(result, uidFlow);
                } else if (result.cardState === 'active' || result.cardState === 'discovered') {
                  // A card that a tap discovered is served like an active one (issue #208).
                  showWipedCard(result);
                } else {
                  showPrivateCard(result);
                }
              } else {
                showUndeployedCard(result);
              }
              scanner.stop();
            } else {
              showPersistentError(result.error || result.reason || 'UID lookup failed');
              statusEl.textContent = 'Failed. Tap card to retry.';
            }
            return followUp;
          }).catch(function(e) {
            if (flowIsStale(uidFlow)) return;
            if (typeof window.reportClientError === 'function') window.reportClientError(e, 'login.js:uid-lookup');
            showPersistentError('UID lookup error: ' + e.message);
            statusEl.textContent = 'Error. Tap to retry.';
          }));
        }
      }
    },
    onError: function(error, phase) {
      if (typeof window.reportClientError === 'function') window.reportClientError(error, 'login.js:nfc-' + phase);
      var statusEl = document.getElementById('scan-status');
      if (phase === 'permission') {
        if (error.name === 'NotAllowedError') {
          statusEl.textContent = 'NFC permission denied';
          showPersistentError('NFC permission was denied. Refresh the page and allow NFC access.');
        } else if (error.name === 'NotSupportedError') {
          statusEl.textContent = 'NFC not available';
          showPersistentError('NFC is not available on this device. Use Chrome 89+ on Android.');
        } else {
          statusEl.textContent = 'NFC error';
          showPersistentError('NFC error: ' + error.message);
        }
      } else if (phase === 'scan') {
        if (scanner.isActive()) {
          statusEl.textContent = 'Read error. Tap card again.';
        } else {
          statusEl.textContent = 'NFC error';
          showPersistentError('NFC error: ' + error.message);
        }
      }
    },
    onStatus: function(status) {
      var statusEl = document.getElementById('scan-status');
      var indicatorEl = document.getElementById('nfc-indicator');
      if (status === 'scanning') {
        statusEl.textContent = 'Scanning... tap your card';
        indicatorEl.classList.remove('hidden');
      } else if (status === 'stopped') {
        indicatorEl.classList.add('hidden');
      }
    }
  });
  var currentUid = null;
  var currentProgrammingEndpoint = DEFAULT_PROGRAMMING_ENDPOINT;
  var currentUndeployedUid = null;
  var currentTerminatedUid = null;
  var topUpInFlight = false;
  var topUpSeq = 0;
  var topUpIntent = { uid: null, amount: 0, key: '' };
  // The card view on screen (issue #146). A rescan, or another card's tap, begins a new one; an
  // answer that a previous view asked for (a terminate, a top-up) then changes nothing. The
  // terminated view that follows a confirmed wipe a second and a half later belongs to the view
  // that confirmed it.
  var viewSeq = 0;
  var terminatedViewTimer = null;

  function beginCardView() {
    viewSeq++;
    cancelPendingTerminatedView();
  }

  function cancelPendingTerminatedView() {
    if (terminatedViewTimer !== null) {
      clearTimeout(terminatedViewTimer);
      terminatedViewTimer = null;
    }
  }

  // Event delegation for data-action buttons
  document.addEventListener('click', function(e) {
    var btn = e.target.closest('[data-action]');
    if (!btn) return;
    var action = btn.getAttribute('data-action');
    switch (action) {
      case 'rescan': rescanCard(); break;
      case 'copy': copyElementText(btn.getAttribute('data-copy-target')); break;
      case 'copy-href': copyElementHref(btn.getAttribute('data-copy-target')); break;
      case 'copy-wipe': copyWipeJson(btn.getAttribute('data-target')); break;
      case 'copy-all-keys': copyAllKeys(btn.getAttribute('data-target')); break;
      case 'provision': provisionCard(); break;
      case 'reprovision': reprovisionCard(); break;
      case 'reprovision-private': reprovisionPrivateCard(); break;
      case 'fetch-wipe': fetchWipeKeys(); break;
      case 'topup': topUpBalance(); break;
      case 'confirm-wiped': confirmWipedCard(); break;
      case 'show-view': hideAllViews(); document.getElementById(btn.getAttribute('data-view')).classList.remove('hidden'); break;
    }
  });

  function copyElementText(id) {
    var el = document.getElementById(id);
    if (el) navigator.clipboard.writeText(el.textContent);
  }

  function copyElementHref(id) {
    var el = document.getElementById(id);
    if (el) navigator.clipboard.writeText(el.href);
  }

  if (!browserSupportsNfc()) {
    document.getElementById('nfc-not-supported').classList.remove('hidden');
    document.getElementById('nfc-ready').classList.add('hidden');
  } else {
    getNfcPermissionState().then(function(state) {
      if (state === 'granted') {
        scanner.scan();
      } else {
        var btn = document.getElementById('nfc-start-btn');
        if (btn) {
          btn.classList.remove('hidden');
          btn.addEventListener('click', function() {
            btn.classList.add('hidden');
            scanner.scan();
          });
        }
      }
    });
  }

  function startTimer() {
    if (timerInterval) clearInterval(timerInterval);
    timerInterval = setInterval(function() {
      if (loginTime) {
        document.getElementById('priv-timer').textContent = formatDuration(Date.now() - loginTime);
      }
    }, 1000);
  }

  function hideAllViews() {
    document.getElementById('login-view').classList.add('hidden');
    document.getElementById('undeployed-view').classList.add('hidden');
    document.getElementById('public-view').classList.add('hidden');
    document.getElementById('private-view').classList.add('hidden');
    document.getElementById('terminated-view').classList.add('hidden');
    document.getElementById('wiped-detection-view').classList.add('hidden');
  }

  function showPersistentError(msg) {
    var privView = document.getElementById('private-view');
    var pubView = document.getElementById('public-view');
    if (!privView.classList.contains('hidden')) {
      document.getElementById('private-error-msg').textContent = msg;
      document.getElementById('private-error-box').classList.remove('hidden');
    } else if (!pubView.classList.contains('hidden')) {
      document.getElementById('public-error-msg').textContent = msg;
      document.getElementById('public-error-box').classList.remove('hidden');
    } else {
      document.getElementById('error-msg').textContent = msg;
      document.getElementById('error-box').classList.remove('hidden');
    }
  }

  function clearErrors() {
    document.getElementById('error-box').classList.add('hidden');
    document.getElementById('public-error-box').classList.add('hidden');
    document.getElementById('private-error-box').classList.add('hidden');
  }

  function showNdef(url) {
    document.getElementById('ndef-raw').textContent = url;
    document.getElementById('last-ndef').classList.remove('hidden');
  }

  function typeBadgeClass(cardType) {
    return 'px-3 py-1 rounded text-xs font-bold border ' +
      (cardType === 'lnurlpay' ? 'bg-purple-500/10 text-purple-400 border-purple-500/30' :
       cardType === 'twofactor' ? 'bg-emerald-500/10 text-emerald-400 border-emerald-500/30' :
       'bg-amber-500/10 text-amber-400 border-amber-500/30');
  }

  function copyWipeJson(prefix) {
    navigator.clipboard.writeText(buildWipeJson(prefix + '-keys'));
  }

  function copyAllKeys(target) {
    var tbody = document.getElementById(target);
    if (!tbody) return;
    var cells = tbody.querySelectorAll('td:last-child');
    var vals = Array.from(cells).map(function(t) { return t.textContent.trim(); });
    var obj = {k0: vals[0] || '', k1: vals[1] || '', k2: vals[2] || '', k3: vals[3] || '', k4: vals[4] || ''};
    navigator.clipboard.writeText(JSON.stringify(obj, null, 2));
  }

  function setCurrentProgrammingEndpoint(endpointUrl) {
    currentProgrammingEndpoint = endpointUrl || DEFAULT_PROGRAMMING_ENDPOINT;
  }

  function buildProgrammingEndpointUrl() {
    return currentProgrammingEndpoint || DEFAULT_PROGRAMMING_ENDPOINT;
  }

  function showUndeployedProgrammingInstructions(endpointUrl, deliveredAt) {
    var deeplink = buildProgrammingDeeplink(endpointUrl || buildProgrammingEndpointUrl());
    renderQrCode('qr-undep-program', deeplink);
    document.getElementById('undep-program-deeplink').href = deeplink;
    if (deliveredAt) {
      document.getElementById('undep-keys-delivered-time').textContent = 'Keys generated ' + relativeTime(Math.floor(deliveredAt / 1000)) + '.';
    } else {
      document.getElementById('undep-keys-delivered-time').textContent = '';
    }
    document.getElementById('undep-program-section').classList.remove('hidden');
    document.getElementById('undep-provision-btn').parentElement.classList.add('hidden');
  }

  function hideUndeployedProgrammingInstructions() {
    document.getElementById('undep-program-section').classList.add('hidden');
    document.getElementById('undep-provision-btn').parentElement.classList.remove('hidden');
  }

  function provisionCard() {
    if (!currentUndeployedUid) return;
    var btn = document.getElementById('undep-provision-btn');
    var status = document.getElementById('undep-provision-status');
    btn.disabled = true;
    btn.textContent = 'PROVISIONING...';
    btn.classList.add('opacity-50');
    status.classList.remove('hidden');
    status.className = 'mt-3 text-center text-sm text-gray-400';
    status.textContent = 'Writing keys to card...';

    var endpoint = buildProgrammingEndpointUrl();
    fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ UID: currentUndeployedUid }),
    }).then(function(resp) { return resp.json().then(function(data) { return { ok: resp.ok, data: data }; }); })
    .then(function(result) {
      if (result.ok) {
        status.className = 'mt-3 text-center text-sm text-emerald-400';
        status.textContent = 'Card provisioned! Version ' + (result.data.Version || 1) + '. Tap again to activate.';
        btn.textContent = 'PROVISIONED';
        btn.classList.remove('bg-emerald-600', 'hover:bg-emerald-500');
        btn.classList.add('bg-gray-600');
        showUndeployedProgrammingInstructions(endpoint, Date.now());
      } else {
        throw new Error(result.data.error || 'Provisioning failed');
      }
    }).catch(function(e) {
      if (typeof window.reportClientError === 'function') window.reportClientError(e, 'login.js:provision');
      status.className = 'mt-3 text-center text-sm text-red-400';
      if (e.message.includes('active') || e.message.includes('Terminate')) {
        status.textContent = 'This card is already active and working. Wipe it first if you want to re-provision.';
      } else {
        status.textContent = 'Error: ' + e.message;
      }
      btn.disabled = false;
      btn.textContent = 'PROVISION AS WITHDRAW CARD';
      btn.classList.remove('opacity-50');
    });
  }

  function showUndeployedCard(result) {
    clearErrors();
    hideAllViews();
    currentUndeployedUid = result.uidHex;
    setCurrentProgrammingEndpoint(result.programmingEndpoint);
    document.getElementById('undep-uid-display').textContent = 'UID: ' + result.uidHex.toUpperCase();
    document.getElementById('undep-version').textContent = result.keyVersion || 1;
    document.getElementById('undep-state').textContent = result.cardState || 'new';
    document.getElementById('undep-keys').replaceChildren(buildKeysRows(result.k0, result.k1, result.k2, result.k3, result.k4));
    var btn = document.getElementById('undep-provision-btn');
    btn.disabled = false;
    btn.textContent = 'PROVISION AS WITHDRAW CARD';
    btn.classList.remove('opacity-50', 'bg-gray-600');
    btn.classList.add('bg-emerald-600', 'hover:bg-emerald-500');
    document.getElementById('undep-provision-status').classList.add('hidden');
    if (result.awaitingProgramming) {
      showUndeployedProgrammingInstructions(result.programmingEndpoint, result.keysDeliveredAt);
    } else {
      hideUndeployedProgrammingInstructions();
    }
    document.getElementById('undeployed-view').classList.remove('hidden');
  }

  function showPublicCard(result) {
    clearErrors();
    hideAllViews();
    var cardType = result.cardType || 'unknown';
    var typeLabels = { fakewallet: 'WITHDRAW', lnurlpay: 'POS', twofactor: '2FA' };

    document.getElementById('pub-uid-display').textContent = 'UID: ' + result.uidHex.toUpperCase();
    document.getElementById('pub-card-type-badge').textContent = typeLabels[cardType] || cardType.toUpperCase();
    document.getElementById('pub-card-type-badge').className = typeBadgeClass(cardType);
    document.getElementById('pub-version').textContent = result.keyVersion || '-';
    document.getElementById('pub-state').textContent = result.cardState || '-';
    document.getElementById('pub-counter').textContent = result.counterValue;
    document.getElementById('pub-issuer').textContent = result.issuerKey || 'recovered';
    var cmacEl = document.getElementById('pub-cmac');
    cmacEl.textContent = result.cmacValid ? 'VERIFIED' : 'FAILED';
    cmacEl.className = result.cmacValid ? 'font-mono text-emerald-400' : 'font-mono text-red-400';
    document.getElementById('pub-keys').replaceChildren(buildKeysRows(result.k0, result.k1, result.k2, result.k3, result.k4));
    document.getElementById('pub-ndef').textContent = result.ndef || '';
    document.getElementById('public-view').classList.remove('hidden');
    renderTapHistory(result.tapHistory || [], 'pub');
    var pubUid = result.uidHex;
    var pubKeys = [result.k0, result.k1, result.k2, result.k3, result.k4];
    if (pubKeys[0] && pubKeys[1] && pubKeys[2] && pubKeys[3] && pubKeys[4]) {
      var endpointUrl = API_HOST + '/api/keys?uid=' + pubUid + '&format=boltcard';
      document.getElementById('pub-wipe-deeplink').href = 'boltcard://reset?url=' + encodeURIComponent(endpointUrl);
      var qrEl = document.getElementById('qr-pub-wipe');
      qrEl.replaceChildren();
      renderQrCode('qr-pub-wipe', buildWipeJson('pub-keys'));
    }
  }

  function showPrivateCard(result) {
    clearErrors();
    hideAllViews();
    currentUid = result.uidHex;
    setCurrentProgrammingEndpoint(result.programmingEndpoint);
    var cardType = result.cardType || 'unknown';
    var typeLabels = { fakewallet: 'WITHDRAW', lnurlpay: 'POS', twofactor: '2FA' };

    document.getElementById('priv-uid-display').textContent = 'UID: ' + result.uidHex.toUpperCase();
    document.getElementById('priv-card-type-badge').textContent = typeLabels[cardType] || cardType.toUpperCase();
    document.getElementById('priv-card-type-badge').className = typeBadgeClass(cardType);
    document.getElementById('priv-version').textContent = result.keyVersion || '-';
    document.getElementById('priv-state').textContent = result.cardState || '-';
    document.getElementById('priv-counter').textContent = result.counterValue;
    if (result.balance !== undefined) {
      document.getElementById('priv-balance').textContent = result.balance;
    }
    document.getElementById('priv-issuer').textContent = result.issuerKey || 'current';
    topUpSeq++;
    topUpInFlight = false;
    setTopUpButtonBusy(false);
    document.getElementById('topup-amount').value = '';
    document.getElementById('topup-status').classList.add('hidden');
    var cmacEl = document.getElementById('priv-cmac');
    cmacEl.textContent = result.cmacValid ? 'VERIFIED' : 'FAILED';
    cmacEl.className = result.cmacValid ? 'font-mono text-emerald-400' : 'font-mono text-red-400';
    document.getElementById('priv-debug-issuer').textContent = '-';
    document.getElementById('priv-debug-version').textContent = '-';
    document.getElementById('priv-debug-versions').textContent = '-';
    if (result.debug) {
      document.getElementById('priv-debug-issuer').textContent = result.debug.issuerKey || '-';
      document.getElementById('priv-debug-version').textContent = result.debug.matchedVersion || '-';
      if (result.debug.versionsTried && result.debug.versionsTried.length > 0) {
        document.getElementById('priv-debug-versions').textContent = result.debug.versionsTried.map(function(v) {
          return 'v' + v.version + ':' + (v.cmac ? 'OK' : 'FAIL');
        }).join(', ');
      }
    }
    document.getElementById('priv-keys').replaceChildren(buildKeysRows(result.k0, result.k1, result.k2, result.k3, result.k4));
    document.getElementById('priv-ndef').textContent = result.ndef || '';
    var privProgrammingSection = document.getElementById('priv-awaiting-programming');
    var terminatedBanner = document.getElementById('priv-terminated-banner');
    var wipeSection = document.getElementById('priv-wipe-section');
    var reprovisionBtn = document.getElementById('priv-reprovision-btn');
    reprovisionBtn.disabled = false;
    reprovisionBtn.textContent = 'RE-PROVISION CARD';
    reprovisionBtn.classList.remove('opacity-50', 'bg-gray-600');
    reprovisionBtn.classList.add('bg-emerald-600', 'hover:bg-emerald-500');
    document.getElementById('priv-reprovision-status').classList.add('hidden');
    document.getElementById('priv-reprovision-program').classList.add('hidden');
    if (result.cardState === 'keys_delivered' && result.programmingEndpoint) {
      var privProgramEndpoint = result.programmingEndpoint;
      var privDeeplink = 'boltcard://program?url=' + encodeURIComponent(privProgramEndpoint);
      renderQrCode('qr-priv-program', privDeeplink);
      document.getElementById('priv-program-deeplink').href = privDeeplink;
      if (result.keysDeliveredAt) {
        document.getElementById('priv-keys-delivered-time').textContent = 'Keys generated ' + relativeTime(Math.floor(result.keysDeliveredAt / 1000)) + '.';
      } else {
        document.getElementById('priv-keys-delivered-time').textContent = '';
      }
      privProgrammingSection.classList.remove('hidden');
      wipeSection.classList.add('hidden');
    } else {
      privProgrammingSection.classList.add('hidden');
    }

    if (result.cardState === 'terminated') {
      document.getElementById('priv-term-version').textContent = result.keyVersion || 1;
      terminatedBanner.classList.remove('hidden');
      wipeSection.classList.add('hidden');
    } else {
      terminatedBanner.classList.add('hidden');
    }

    document.getElementById('priv-wipe-version').textContent = 'v' + (result.keyVersion || 1);
    document.getElementById('priv-fetch-wipe-btn').disabled = false;
    document.getElementById('priv-fetch-wipe-btn').textContent = 'GET WIPE KEYS';
    document.getElementById('priv-fetch-wipe-btn').classList.remove('opacity-50', 'bg-gray-600');
    document.getElementById('priv-fetch-wipe-btn').classList.add('bg-red-600', 'hover:bg-red-500');
    document.getElementById('priv-wipe-status').classList.add('hidden');
    document.getElementById('priv-wipe-result').classList.add('hidden');
    // A card that a tap discovered is served like an active one: its wipe keys are asked for the same way (issue #208).
    if (result.cardState === 'active' || result.cardState === 'discovered') {
      wipeSection.classList.remove('hidden');
    } else if (result.cardState === 'wipe_requested') {
      wipeSection.classList.remove('hidden');
      document.getElementById('priv-fetch-wipe-btn').textContent = 'WIPE KEYS ALREADY RETRIEVED';
      document.getElementById('priv-fetch-wipe-btn').disabled = true;
      document.getElementById('priv-fetch-wipe-btn').classList.remove('bg-red-600', 'hover:bg-red-500');
      document.getElementById('priv-fetch-wipe-btn').classList.add('bg-gray-600');
      var statusEl = document.getElementById('priv-wipe-status');
      statusEl.classList.remove('hidden');
      statusEl.className = 'mt-3 text-center text-sm text-amber-400';
      statusEl.textContent = 'Card is pending physical wipe. Tap card with blank NDEF to confirm.';
    } else {
      wipeSection.classList.add('hidden');
    }

    loginTime = Date.now();
    document.getElementById('priv-timer').textContent = '00:00:00';
    document.getElementById('private-view').classList.remove('hidden');
    renderTapHistory(result.tapHistory || [], 'priv');
    startTimer();
  }

  function showTerminatedCard(result) {
    clearErrors();
    hideAllViews();
    currentTerminatedUid = result.uidHex;
    setCurrentProgrammingEndpoint(result.programmingEndpoint);
    var prevVersion = result.keyVersion || 1;
    var nextVersion = prevVersion + 1;
    document.getElementById('term-uid-display').textContent = 'UID: ' + result.uidHex.toUpperCase();
    document.getElementById('term-prev-version').textContent = prevVersion;
    document.getElementById('term-next-version').textContent = nextVersion;
    document.getElementById('term-version').textContent = prevVersion;
    var btn = document.getElementById('term-provision-btn');
    btn.disabled = false;
    btn.textContent = 'RE-PROVISION AS WITHDRAW CARD (v' + nextVersion + ')';
    btn.classList.remove('opacity-50', 'bg-gray-600');
    btn.classList.add('bg-emerald-600', 'hover:bg-emerald-500');
    document.getElementById('term-provision-status').classList.add('hidden');
    document.getElementById('term-program-section').classList.add('hidden');
    document.getElementById('terminated-view').classList.remove('hidden');
  }

  function showWipedCard(result) {
    clearErrors();
    hideAllViews();
    currentTerminatedUid = result.uidHex;
    setCurrentProgrammingEndpoint(result.programmingEndpoint);
    var version = result.keyVersion || 1;
    document.getElementById('wiped-uid-display').textContent = 'UID: ' + result.uidHex.toUpperCase();
    // The state as the Worker has it: a card that a tap discovered is asked to confirm the same way (issue #208).
    var wipedState = result.cardState || 'active';
    document.getElementById('wiped-state').textContent = wipedState;
    document.getElementById('wiped-state-detail').textContent = wipedState;
    document.getElementById('wiped-version').textContent = version;
    document.getElementById('wiped-key-version').textContent = version;
    document.getElementById('wiped-next-version').textContent = version + 1;
    var btn = document.getElementById('wiped-confirm-btn');
    btn.disabled = false;
    btn.textContent = 'YES, THIS CARD HAS BEEN WIPED';
    btn.classList.remove('opacity-50', 'bg-gray-600');
    btn.classList.add('bg-red-600', 'hover:bg-red-500');
    document.getElementById('wiped-confirm-status').classList.add('hidden');
    document.getElementById('wiped-detection-view').classList.remove('hidden');
  }

  function confirmWipedCard() {
    var uid = currentTerminatedUid;
    if (!uid) return;
    var view = viewSeq;
    var btn = document.getElementById('wiped-confirm-btn');
    var status = document.getElementById('wiped-confirm-status');
    btn.disabled = true;
    btn.textContent = 'TERMINATING...';
    btn.classList.add('opacity-50');
    status.classList.remove('hidden');
    status.className = 'mt-3 text-center text-sm text-gray-400';
    status.textContent = 'Terminating card...';

    fetch(API_HOST + '/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ uid: uid, action: 'terminate' }),
    }).then(parseJsonResponse)
    .then(function(result) {
      // The operator has scanned again: this answer is for a card no longer on screen.
      if (view !== viewSeq) return;
      if (result.ok && result.data.success) {
        status.className = 'mt-3 text-center text-sm text-emerald-400';
        status.textContent = 'Card terminated. Ready for re-provision at version ' + (result.data.keyVersion || 2) + '.';
        btn.textContent = 'TERMINATED';
        btn.classList.remove('bg-red-600', 'hover:bg-red-500');
        btn.classList.add('bg-gray-600');
        cancelPendingTerminatedView();
        terminatedViewTimer = setTimeout(function() {
          terminatedViewTimer = null;
          if (view !== viewSeq) return;
          showTerminatedCard({
            uidHex: uid,
            keyVersion: result.data.keyVersion || 2,
            cardState: 'terminated',
            programmingEndpoint: result.data.programmingEndpoint,
          });
        }, 1500);
      } else {
        throw new Error(result.data.error || 'Termination failed');
      }
    }).catch(function(e) {
      if (typeof window.reportClientError === 'function') window.reportClientError(e, 'login.js:terminate');
      if (view !== viewSeq) return;
      status.className = 'mt-3 text-center text-sm text-red-400';
      status.textContent = 'Error: ' + e.message;
      btn.disabled = false;
      btn.textContent = 'YES, THIS CARD HAS BEEN WIPED';
      btn.classList.remove('opacity-50');
    });
  }

  function fetchWipeKeys() {
    var uid = document.getElementById('priv-uid-display').textContent.replace('UID: ', '').toLowerCase();
    if (!uid) return;
    var btn = document.getElementById('priv-fetch-wipe-btn');
    var status = document.getElementById('priv-wipe-status');
    btn.disabled = true;
    btn.textContent = 'FETCHING...';
    btn.classList.add('opacity-50');
    status.classList.remove('hidden');
    status.className = 'mt-3 text-center text-sm text-gray-400';
    status.textContent = 'Retrieving wipe keys...';

    fetch(API_HOST + '/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ uid: uid, action: 'request-wipe' }),
    }).then(parseJsonResponse)
    .then(function(result) {
      if (result.ok && result.data.success) {
        btn.textContent = 'WIPE KEYS RETRIEVED';
        btn.classList.remove('bg-red-600', 'hover:bg-red-500');
        btn.classList.add('bg-gray-600');
        status.className = 'mt-3 text-center text-sm text-emerald-400';
        status.textContent = 'Card is now pending wipe (v' + result.data.keyVersion + ')';
        renderQrCode('qr-priv-wipe', result.data.wipeJson);
        document.getElementById('priv-wipe-link').href = result.data.wipeDeeplink;
        document.getElementById('priv-wipe-json').textContent = result.data.wipeJson;
        document.getElementById('priv-wipe-result').classList.remove('hidden');
      } else {
        throw new Error(result.data.error || 'Failed to fetch wipe keys');
      }
    }).catch(function(e) {
      if (typeof window.reportClientError === 'function') window.reportClientError(e, 'login.js:fetch-wipe-keys');
      status.className = 'mt-3 text-center text-sm text-red-400';
      status.textContent = 'Error: ' + e.message;
      btn.disabled = false;
      btn.textContent = 'GET WIPE KEYS';
      btn.classList.remove('opacity-50');
    });
  }

  function setTopUpButtonBusy(busy) {
    var btn = document.getElementById('topup-btn') || document.querySelector('[data-action="topup"]');
    if (!btn) return;
    btn.disabled = !!busy;
    btn.textContent = busy ? 'PROCESSING...' : 'TOP UP';
    if (busy) {
      btn.classList.add('opacity-50');
    } else {
      btn.classList.remove('opacity-50');
    }
  }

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

  function topUpKeyFor(uid, amount) {
    if (topUpIntent.uid === uid && topUpIntent.amount === amount && topUpIntent.key) return topUpIntent.key;
    topUpIntent = { uid: uid, amount: amount, key: generateUuid() };
    return topUpIntent.key;
  }

  function forgetTopUpKey() {
    topUpIntent = { uid: null, amount: 0, key: '' };
  }

  // Nothing of the previous card's top-up stays on the next card's view.
  function resetTopUpForm() {
    var statusEl = document.getElementById('topup-status');
    if (statusEl) {
      statusEl.textContent = '';
      statusEl.classList.add('hidden');
    }
    var amountInput = document.getElementById('topup-amount');
    if (amountInput) amountInput.value = '';
  }

  function topUpBalance() {
    if (topUpInFlight || !currentUid) return;
    var btn = document.getElementById('topup-btn') || document.querySelector('[data-action="topup"]');
    if (btn && btn.disabled) return;
    var amountInput = document.getElementById('topup-amount');
    var statusEl = document.getElementById('topup-status');
    var amount = parseInt(amountInput.value, 10);
    if (!amount || amount <= 0) {
      statusEl.textContent = 'Enter a positive amount';
      statusEl.className = 'text-xs mt-2 text-red-400';
      statusEl.classList.remove('hidden');
      return;
    }
    var seq = ++topUpSeq;
    topUpInFlight = true;
    setTopUpButtonBusy(true);
    statusEl.textContent = 'Processing...';
    statusEl.className = 'text-xs mt-2 text-gray-400';
    statusEl.classList.remove('hidden');
    var payload = { uid: currentUid, action: 'top-up', amount: amount };
    var idempotencyKey = topUpKeyFor(currentUid, amount);
    if (idempotencyKey) payload.idempotencyKey = idempotencyKey;

    fetch(API_HOST + '/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    }).then(parseJsonResponse)
    .then(function(res) {
      if (seq !== topUpSeq) return;
      if (res.ok && res.data.success) {
        forgetTopUpKey();
        document.getElementById('priv-balance').textContent = res.data.balance;
        amountInput.value = '';
        statusEl.textContent = res.data.message;
        statusEl.className = 'text-xs mt-2 text-emerald-400';
      } else {
        if (res.status === 409) forgetTopUpKey();
        statusEl.textContent = res.data.error || 'Top-up failed';
        statusEl.className = 'text-xs mt-2 text-red-400';
      }
      topUpInFlight = false;
      setTopUpButtonBusy(false);
    }).catch(function(e) {
      if (seq !== topUpSeq) return;
      if (typeof window.reportClientError === 'function') window.reportClientError(e, 'login.js:topup');
      statusEl.textContent = 'Error: ' + e.message;
      statusEl.className = 'text-xs mt-2 text-red-400';
      topUpInFlight = false;
      setTopUpButtonBusy(false);
    });
  }

  function parseJsonResponse(resp) {
    return resp.text().then(function(text) {
      var data;
      if (text) {
        try { data = JSON.parse(text); } catch (e) { data = undefined; }
      }
      if (!data || typeof data !== 'object' || Array.isArray(data)) {
        // An error page, an empty body, or a bare value: said as what it is and reported (issue
        // #146), instead of being read as an answer with nothing in it, or as a "Cannot read
        // properties of null".
        throw new Error('The server sent no JSON object (HTTP ' + resp.status + ')');
      }
      return { ok: resp.ok, status: resp.status, data: data };
    });
  }

  function recoverFailedWipeConfirmation(errorMsg, statusText) {
    hideAllViews();
    document.getElementById('login-view').classList.remove('hidden');
    showPersistentError(errorMsg);
    var statusEl = document.getElementById('scan-status');
    if (statusEl && statusText) {
      statusEl.textContent = statusText;
    }
    scanner.scan().then(function() {
      var errorBox = document.getElementById('error-box');
      if (statusEl && statusText && errorBox && !errorBox.classList.contains('hidden')) {
        statusEl.textContent = statusText;
      }
    });
  }

  // Returns the confirmation's promise so the caller's flow stays busy until the
  // terminate request has settled. A flow that was superseded renders nothing.
  // The caller has already dropped stale flows; the checks below cover a flow
  // that is superseded while this request is in flight.
  function autoConfirmWipe(result, flow) {
    clearErrors();
    var statusEl = document.getElementById('scan-status');
    if (statusEl) statusEl.textContent = 'Confirming card wipe...';
    showNdef('No NDEF record found. UID: ' + result.uidHex.toUpperCase());
    return fetch(API_HOST + '/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ uid: result.uidHex, action: 'terminate' }),
    }).then(parseJsonResponse)
    .then(function(res) {
      if (flowIsStale(flow)) return;
      if (res.ok && res.data.success) {
        showTerminatedCard({
          uidHex: result.uidHex,
          keyVersion: res.data.keyVersion || (result.keyVersion + 1),
          cardState: 'terminated',
          programmingEndpoint: res.data.programmingEndpoint,
        });
      } else {
        recoverFailedWipeConfirmation(
          'Failed to confirm wipe: ' + (res.data.error || ('HTTP ' + res.status)),
          'Failed. Tap card to retry.'
        );
      }
    }).catch(function(e) {
      if (flowIsStale(flow)) return;
      if (typeof window.reportClientError === 'function') window.reportClientError(e, 'login.js:confirm-wipe');
      recoverFailedWipeConfirmation('Wipe confirmation error: ' + e.message, 'Error. Tap to retry.');
    });
  }

  function reprovisionCard() {
    if (!currentTerminatedUid) return;
    var btn = document.getElementById('term-provision-btn');
    var status = document.getElementById('term-provision-status');
    btn.disabled = true;
    btn.textContent = 'PROVISIONING...';
    btn.classList.add('opacity-50');
    status.classList.remove('hidden');
    status.className = 'mt-3 text-center text-sm text-gray-400';
    status.textContent = 'Generating new keys...';

    var endpoint = buildProgrammingEndpointUrl();
    fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ UID: currentTerminatedUid }),
    }).then(function(resp) { return resp.json().then(function(data) { return { ok: resp.ok, data: data }; }); })
    .then(function(result) {
      if (result.ok) {
        status.className = 'mt-3 text-center text-sm text-emerald-400';
        status.textContent = 'Card re-provisioned at version ' + (result.data.Version || 2) + '!';
        btn.textContent = 'PROVISIONED';
        btn.classList.remove('bg-emerald-600', 'hover:bg-emerald-500');
        btn.classList.add('bg-gray-600');
        var deeplink = buildProgrammingDeeplink(endpoint);
        renderQrCode('qr-term-program', deeplink);
        document.getElementById('term-program-deeplink').href = deeplink;
        document.getElementById('term-keys-delivered-time').textContent = 'Keys generated just now.';
        document.getElementById('term-program-section').classList.remove('hidden');
      } else {
        throw new Error(result.data.error || 'Provisioning failed');
      }
    }).catch(function(e) {
      if (typeof window.reportClientError === 'function') window.reportClientError(e, 'login.js:reprovision');
      status.className = 'mt-3 text-center text-sm text-red-400';
      status.textContent = 'Error: ' + e.message;
      btn.disabled = false;
      var prevVersion = document.getElementById('term-version').textContent;
      btn.textContent = 'RE-PROVISION AS WITHDRAW CARD (v' + (parseInt(prevVersion) + 1) + ')';
      btn.classList.remove('opacity-50');
    });
  }

  function reprovisionPrivateCard() {
    var uid = document.getElementById('priv-uid-display').textContent.replace('UID: ', '').toLowerCase();
    if (!uid) return;
    var btn = document.getElementById('priv-reprovision-btn');
    var status = document.getElementById('priv-reprovision-status');
    btn.disabled = true;
    btn.textContent = 'PROVISIONING...';
    btn.classList.add('opacity-50');
    status.classList.remove('hidden');
    status.className = 'mt-3 text-center text-sm text-gray-400';
    status.textContent = 'Generating new keys...';

    var endpoint = buildProgrammingEndpointUrl();
    fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ UID: uid }),
    }).then(function(resp) { return resp.json().then(function(data) { return { ok: resp.ok, data: data }; }); })
    .then(function(result) {
      if (result.ok) {
        status.className = 'mt-3 text-center text-sm text-emerald-400';
        status.textContent = 'Re-provisioned at version ' + (result.data.Version || 2) + '!';
        btn.textContent = 'PROVISIONED';
        btn.classList.remove('bg-emerald-600', 'hover:bg-emerald-500');
        btn.classList.add('bg-gray-600');
        var deeplink = buildProgrammingDeeplink(endpoint);
        renderQrCode('qr-priv-reprovision', deeplink);
        document.getElementById('priv-reprovision-deeplink').href = deeplink;
        document.getElementById('priv-reprovision-program').classList.remove('hidden');
      } else {
        throw new Error(result.data.error || 'Provisioning failed');
      }
    }).catch(function(e) {
      if (typeof window.reportClientError === 'function') window.reportClientError(e, 'login.js:reprovision-private');
      status.className = 'mt-3 text-center text-sm text-red-400';
      status.textContent = 'Error: ' + e.message;
      btn.disabled = false;
      btn.textContent = 'RE-PROVISION CARD';
      btn.classList.remove('opacity-50');
    });
  }

  function validateWithServer(p, c) {
    return fetch(API_HOST + '/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ p: p, c: c }),
    }).then(function(resp) { return resp.json(); });
  }

  function validateUid(uid) {
    return fetch(API_HOST + '/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ uid: uid }),
    }).then(function(resp) { return resp.json(); });
  }

  function rescanCard() {
    topUpSeq++;
    topUpInFlight = false;
    setTopUpButtonBusy(false);
    resetTopUpForm();
    beginCardView();
    hideAllViews();
    document.getElementById('login-view').classList.remove('hidden');
    document.getElementById('scan-status').textContent = 'Scanning... tap your card';
    scanner.scan();
  }
})();
