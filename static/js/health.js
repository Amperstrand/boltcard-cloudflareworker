// health.js — classic script (no import/export)

(function() {
  var loadingEl = document.getElementById('loading');
  var contentEl = document.getElementById('content');
  var errorBox = document.getElementById('error-box');
  var errorMessage = document.getElementById('error-message');
  var refreshBtn = document.getElementById('refresh-btn');
  var logoutBtn = document.getElementById('logout-btn');
  var lastUpdatedEl = document.getElementById('last-updated');

  var statusBadge = document.getElementById('status-badge');
  var kvStatus = document.getElementById('kv-status');
  var doStatus = document.getElementById('do-status');
  var kvLatency = document.getElementById('kv-latency');
  var doLatency = document.getElementById('do-latency');
  var versionEl = document.getElementById('version');
  var responseTimeEl = document.getElementById('response-time');

  var seen1h = document.getElementById('seen-1h');
  var seen24h = document.getElementById('seen-24h');
  var seen7d = document.getElementById('seen-7d');
  var topBalancesTbody = document.getElementById('top-balances-tbody');
  var noTopBalances = document.getElementById('no-top-balances');

  var cardTotal = document.getElementById('card-total');
  var cardActive = document.getElementById('card-active');
  var cardDiscovered = document.getElementById('card-discovered');
  var cardPending = document.getElementById('card-pending');
  var cardKeysDelivered = document.getElementById('card-keys-delivered');
  var cardTerminated = document.getElementById('card-terminated');

  var finTopupCount = document.getElementById('fin-topup-count');
  var finTopupTotal = document.getElementById('fin-topup-total');
  var finChargeCount = document.getElementById('fin-charge-count');
  var finChargeTotal = document.getElementById('fin-charge-total');
  var finRefundCount = document.getElementById('fin-refund-count');
  var finRefundTotal = document.getElementById('fin-refund-total');
  var finVoidCount = document.getElementById('fin-void-count');
  var finVoidTotal = document.getElementById('fin-void-total');
  var finOutstanding = document.getElementById('fin-outstanding');
  var finNetCash = document.getElementById('fin-net-cash');

  var eventsTbody = document.getElementById('events-tbody');
  var noEvents = document.getElementById('no-events');
  var cardsNote = document.getElementById('cards-note');
  var figuresNote = document.getElementById('figures-note');

  var refreshTimer = null;
  var firstLoad = true;
  var REFRESH_INTERVAL = 30000;

  function showLoading() {
    loadingEl.classList.remove('hidden');
    contentEl.classList.add('hidden');
    errorBox.classList.add('hidden');
  }

  function showContent() {
    loadingEl.classList.add('hidden');
    contentEl.classList.remove('hidden');
    errorBox.classList.add('hidden');
  }

  function showError(msg) {
    loadingEl.classList.add('hidden');
    contentEl.classList.add('hidden');
    errorBox.classList.remove('hidden');
    errorMessage.textContent = msg;
  }

  function formatNum(n) {
    return Number(n || 0).toLocaleString();
  }

  function formatClock(ms) {
    var d = new Date(ms);
    var h = String(d.getHours()).padStart(2, '0');
    var m = String(d.getMinutes()).padStart(2, '0');
    var s = String(d.getSeconds()).padStart(2, '0');
    return h + ':' + m + ':' + s;
  }

  function relativeTime(epochMs) {
    var now = Date.now();
    var diff = Math.floor((now - epochMs) / 1000);
    if (diff < 0) return 'just now';
    if (diff < 60) return diff + 's ago';
    if (diff < 3600) return Math.floor(diff / 60) + 'm ago';
    if (diff < 86400) return Math.floor(diff / 3600) + 'h ago';
    return Math.floor(diff / 86400) + 'd ago';
  }

  function setStatusBadge(overall) {
    var label, cls;
    if (overall === 'healthy') {
      label = 'HEALTHY';
      cls = 'px-3 py-1 rounded-full text-xs font-semibold bg-emerald-900/50 border border-emerald-700 text-emerald-400';
    } else if (overall === 'degraded') {
      label = 'DEGRADED';
      cls = 'px-3 py-1 rounded-full text-xs font-semibold bg-amber-900/50 border border-amber-700 text-amber-400';
    } else {
      label = 'DOWN';
      cls = 'px-3 py-1 rounded-full text-xs font-semibold bg-red-900/50 border border-red-700 text-red-400';
    }
    statusBadge.textContent = label;
    statusBadge.className = cls;
  }

  function renderSystemIndicator(el, status) {
    if (status === 'ok') {
      el.textContent = '\u2713 OK';
      el.className = 'text-lg font-bold text-emerald-400';
    } else {
      el.textContent = '\u2717 ERROR';
      el.className = 'text-lg font-bold text-red-400';
    }
  }

  function actionLabel(action) {
    var labels = {
      topup: 'Top-up',
      charge: 'Charge',
      refund: 'Refund',
      void: 'Void',
      terminate: 'Terminate',
      wipe: 'Wipe',
      activate: 'Activate'
    };
    return labels[action] || action;
  }

  function actionColor(action) {
    var colors = {
      topup: 'text-emerald-400',
      charge: 'text-blue-400',
      refund: 'text-amber-400',
      void: 'text-red-400',
      terminate: 'text-red-400',
      wipe: 'text-orange-400',
      activate: 'text-cyan-400'
    };
    return colors[action] || 'text-gray-300';
  }

  function renderData(data) {
    var sys = data.system || {};
    setStatusBadge(sys.overall || 'down');
    renderSystemIndicator(kvStatus, sys.kv);
    renderSystemIndicator(doStatus, sys.durableObject);

    versionEl.textContent = data.version || '\u2014';
    if (data.responseTimeMs != null) {
      responseTimeEl.textContent = data.responseTimeMs + ' ms';
    }

    var lat = data.latency || {};
    kvLatency.textContent = lat.kvMs != null ? lat.kvMs + ' ms' : '\u2014';
    doLatency.textContent = lat.doMs != null ? lat.doMs + ' ms' : 'n/a';

    // The financial figures are absent when they could not be read (D-041). They are then shown
    // as unread, never as zero: zero would read as a venue where nothing was ever paid in.
    var f = data.financials;
    if (f) {
      finTopupCount.textContent = formatNum(f.topupCount) + ' txns';
      finTopupTotal.textContent = formatNum(f.topupTotal);
      finChargeCount.textContent = formatNum(f.chargeCount) + ' txns';
      finChargeTotal.textContent = formatNum(f.chargeTotal);
      finRefundCount.textContent = formatNum(f.refundCount) + ' txns';
      finRefundTotal.textContent = formatNum(f.refundTotal);
      finVoidCount.textContent = formatNum(f.voidCount) + ' txns';
      finVoidTotal.textContent = formatNum(f.voidTotal);
      finOutstanding.textContent = formatNum(f.outstandingBalance);
      finNetCash.textContent = formatNum(f.netCashIn);
      setFiguresNote('');
    } else {
      finTopupCount.textContent = '\u2014 txns';
      finTopupTotal.textContent = '\u2014';
      finChargeCount.textContent = '\u2014 txns';
      finChargeTotal.textContent = '\u2014';
      finRefundCount.textContent = '\u2014 txns';
      finRefundTotal.textContent = '\u2014';
      finVoidCount.textContent = '\u2014 txns';
      finVoidTotal.textContent = '\u2014';
      finOutstanding.textContent = '\u2014';
      finNetCash.textContent = '\u2014';
      setFiguresNote('The financial summary could not be read. It is not zero.');
    }

    eventsTbody.replaceChildren();
    var events = data.recentEvents;
    if (!events) {
      noEvents.textContent = 'The recent activity could not be read.';
      noEvents.classList.remove('hidden');
    } else if (events.length === 0) {
      noEvents.textContent = 'No recent activity';
      noEvents.classList.remove('hidden');
    } else {
      noEvents.classList.add('hidden');
      for (var i = 0; i < events.length; i++) {
        var ev = events[i];
        var tr = document.createElement('tr');
        tr.className = 'border-b border-gray-700/50 text-gray-300';

        var tdTime = document.createElement('td');
        tdTime.className = 'px-3 py-2';
        tdTime.textContent = ev.timestamp ? relativeTime(ev.timestamp) : '\u2014';

        var tdAction = document.createElement('td');
        tdAction.className = 'px-3 py-2 font-semibold ' + actionColor(ev.action);
        tdAction.textContent = actionLabel(ev.action);

        var tdUid = document.createElement('td');
        tdUid.className = 'px-3 py-2 font-mono text-gray-500';
        tdUid.textContent = ev.uid ? ev.uid.slice(0, 8) : '\u2014';

        var tdAmount = document.createElement('td');
        tdAmount.className = 'px-3 py-2 text-right';
        if (ev.details && ev.details.amount != null) {
          tdAmount.textContent = formatNum(ev.details.amount);
        } else {
          tdAmount.textContent = '\u2014';
        }

        tr.appendChild(tdTime);
        tr.appendChild(tdAction);
        tr.appendChild(tdUid);
        tr.appendChild(tdAmount);
        eventsTbody.appendChild(tr);
      }
    }

    lastUpdatedEl.textContent = 'Updated ' + formatClock(Date.now());
    showContent();
  }

  function emptyCardFigures() {
    return { cards: {}, seen: { last1h: 0, last24h: 0, last7d: 0 }, topBalances: [] };
  }

  function setFiguresNote(text) {
    if (!figuresNote) return;
    figuresNote.textContent = text;
    if (text) {
      figuresNote.classList.remove('hidden');
    } else {
      figuresNote.classList.add('hidden');
    }
  }

  // A warning is amber; the time of the last count is gray, and stays.
  function setCardsNote(text, warn) {
    if (!cardsNote) return;
    cardsNote.textContent = text;
    cardsNote.className = 'text-xs mb-2 ' + (warn ? 'text-amber-400' : 'text-gray-500');
    if (text) {
      cardsNote.classList.remove('hidden');
    } else {
      cardsNote.classList.add('hidden');
    }
  }

  function renderCardFigures(figures) {
    var seen = figures.seen || {};
    seen1h.textContent = figures.counted ? formatNum(seen.last1h) : '\u2014';
    seen24h.textContent = figures.counted ? formatNum(seen.last24h) : '\u2014';
    seen7d.textContent = figures.counted ? formatNum(seen.last7d) : '\u2014';

    topBalancesTbody.replaceChildren();
    var top = figures.topBalances || [];
    // "No cards with balance" says the cards were counted and none has one.
    if (top.length === 0 && figures.counted) {
      noTopBalances.classList.remove('hidden');
    } else {
      noTopBalances.classList.add('hidden');
      for (var t = 0; t < top.length; t++) {
        var card = top[t];
        var row = document.createElement('tr');
        row.className = 'border-b border-gray-700/50 text-gray-300';

        var tdUid = document.createElement('td');
        tdUid.className = 'px-3 py-2 font-mono text-gray-400';
        tdUid.textContent = card.uid ? card.uid.slice(0, 10) : '\u2014';

        var tdState = document.createElement('td');
        tdState.className = 'px-3 py-2 text-gray-500';
        tdState.textContent = card.state || '\u2014';

        var tdSeen = document.createElement('td');
        tdSeen.className = 'px-3 py-2 text-gray-500';
        tdSeen.textContent = card.updatedAt ? relativeTime(card.updatedAt) : '\u2014';

        var tdBal = document.createElement('td');
        tdBal.className = 'px-3 py-2 text-right font-bold text-white';
        tdBal.textContent = formatNum(card.balance);

        row.appendChild(tdUid);
        row.appendChild(tdState);
        row.appendChild(tdSeen);
        row.appendChild(tdBal);
        topBalancesTbody.appendChild(row);
      }
    }

    var c = figures.counted ? figures.cards : {};
    cardTotal.textContent = c.total == null ? '\u2014' : formatNum(c.total);
    cardActive.textContent = c.active == null ? '\u2014' : formatNum(c.active);
    cardDiscovered.textContent = c.discovered == null ? '\u2014' : formatNum(c.discovered);
    cardPending.textContent = c.pending == null ? '\u2014' : formatNum(c.pending);
    cardKeysDelivered.textContent = c.keys_delivered == null ? '\u2014' : formatNum(c.keys_delivered);
    cardTerminated.textContent = c.terminated == null ? '\u2014' : formatNum(c.terminated);
  }

  function addCardPage(figures, page) {
    var counts = page.cards || {};
    for (var key in counts) {
      if (!Object.prototype.hasOwnProperty.call(counts, key)) continue;
      figures.cards[key] = (Number(figures.cards[key]) || 0) + (Number(counts[key]) || 0);
    }
    var seen = page.seen || {};
    figures.seen.last1h += Number(seen.last1h) || 0;
    figures.seen.last24h += Number(seen.last24h) || 0;
    figures.seen.last7d += Number(seen.last7d) || 0;
    figures.topBalances = figures.topBalances
      .concat(page.topBalances || [])
      .sort(function(a, b) { return b.balance - a.balance; })
      .slice(0, 10);
  }

  // The cards are counted one index page per request (issue #168), so that no request grows
  // with the number of cards. The pages are added up here, and what could not be read is said.
  var cardsRequestId = 0;
  var MAX_CARD_PAGES = 1000;
  // The cards change slowly: they are counted on the first load and on a manual refresh, and on an
  // automatic refresh once the last count is this old. The note says when they were last counted.
  var CARDS_MAX_AGE_MS = 5 * 60 * 1000;
  var cardsCountedAt = null;

  function cardsDue() {
    return cardsCountedAt === null || Date.now() - cardsCountedAt >= CARDS_MAX_AGE_MS;
  }

  function countedAt(clock) {
    return ' Counted at ' + formatClock(clock) + '.';
  }

  // What a failed count says. A count that got some pages leaves them on screen as incomplete, and
  // they are counted again at the next refresh; one that got none leaves the last complete count.
  function countFailed(pages, why) {
    if (pages > 0) {
      cardsCountedAt = null;
      return 'The cards could not be counted (' + why + '). What is shown is incomplete.';
    }
    if (cardsCountedAt === null) {
      renderCardFigures(emptyCardFigures());
      return 'The cards could not be counted (' + why + ').';
    }
    return 'The cards could not be counted again (' + why + '). Shown: the count of ' + formatClock(cardsCountedAt) + '.';
  }

  async function loadCards() {
    var id = ++cardsRequestId;
    var figures = { counted: false, cards: {}, seen: { last1h: 0, last24h: 0, last7d: 0 }, topBalances: [] };
    var cursor = null;
    var pages = 0;
    var unread = 0;
    // A count that runs again keeps the figures of the last complete one until its first page is in.
    if (cardsCountedAt === null) renderCardFigures(emptyCardFigures());
    setCardsNote('Counting cards\u2026', false);
    try {
      do {
        var resp = await fetch('/operator/health/cards' + (cursor ? '?cursor=' + encodeURIComponent(cursor) : ''));
        if (resp.redirected) {
          if (id === cardsRequestId) setCardsNote('The session has ended. Reload the page to sign in again.', true);
          return;
        }
        if (!resp.ok) {
          if (id === cardsRequestId) setCardsNote(countFailed(pages, 'HTTP ' + resp.status), true);
          return;
        }
        var page = await resp.json();
        addCardPage(figures, page);
        figures.counted = true;
        unread += (page.read && Number(page.read.unread)) || 0;
        cursor = page.nextCursor || null;
        pages += 1;
        // A newer count has started: its figures replace these.
        if (id !== cardsRequestId) return;
        renderCardFigures(figures);
      } while (cursor && pages < MAX_CARD_PAGES);
    } catch (e) {
      if (id === cardsRequestId) setCardsNote(countFailed(pages, e.message || 'network error'), true);
      return;
    }
    cardsCountedAt = Date.now();
    if (unread > 0) {
      setCardsNote(unread + (unread === 1 ? ' card could' : ' cards could') + ' not be read. The counts are short by that many.' + countedAt(cardsCountedAt), true);
    } else if (cursor) {
      setCardsNote('Stopped after ' + MAX_CARD_PAGES + ' pages. The counts are incomplete.' + countedAt(cardsCountedAt), true);
    } else {
      setCardsNote('Cards counted at ' + formatClock(cardsCountedAt) + '.', false);
    }
  }

  // One count at a time. Refreshes that arrive while one runs join it: each page of a count reads
  // up to a thousand cards in the Worker, and a count that is abandoned for a newer one is wasted.
  var cardsCount = null;

  function countCards() {
    if (!cardsCount) {
      cardsCount = loadCards().then(
        function () { cardsCount = null; },
        function () { cardsCount = null; },
      );
    }
    return cardsCount;
  }

  async function loadData(withCards) {
    if (firstLoad) {
      showLoading();
    }
    try {
      var resp = await fetch('/operator/health/data');
      if (resp.redirected) {
        showError('The session has ended. Reload the page to sign in again.');
        return;
      }
      if (!resp.ok) {
        showError('Failed to load data (HTTP ' + resp.status + ')');
        return;
      }
      var data = await resp.json();
      renderData(data);
      firstLoad = false;
    } catch (e) {
      showError('Network error: ' + (e.message || 'Could not reach server'));
      return;
    }
    if (withCards || cardsDue()) {
      await countCards();
    }
  }

  function autoRefresh() {
    loadData(false);
  }

  function manualRefresh() {
    loadData(true);
  }

  function operatorLogout() {
    fetch('/operator/logout', { method: 'POST' }).then(function() { window.location.href = '/operator/login'; });
  }

  function startAutoRefresh() {
    if (refreshTimer) clearInterval(refreshTimer);
    refreshTimer = setInterval(autoRefresh, REFRESH_INTERVAL);
  }

  refreshBtn.addEventListener('click', manualRefresh);
  logoutBtn.addEventListener('click', operatorLogout);

  loadData(true);
  startAutoRefresh();
})();
