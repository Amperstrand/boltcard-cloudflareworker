// test-error.js — classic script (no import/export): Error Reporting Smoke Test page (GET /test-error).
// Depends on: client-error.js (window.reportClientError and the window error reporters).
(function () {
  var logEl = document.getElementById('log');
  if (!logEl) return;

  function log(msg, cls) {
    var d = document.createElement('div');
    d.className = cls || '';
    d.textContent = new Date().toISOString().substring(11, 19) + ' ' + msg;
    logEl.appendChild(d);
    logEl.scrollTop = logEl.scrollHeight;
  }

  function metaContent(name) {
    var el = document.querySelector('meta[name="' + name + '"]');
    return el ? el.content : '';
  }

  function runTest1() {
    log('TEST 1: Firing reportClientError("smoke-test", ...) ...');
    window.reportClientError(new Error('Intentional smoke test error #1 - reportClientError direct'), 'smoke-test');
    fetch('/api/client-error', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        message: 'Intentional smoke test error #1 - verify direct',
        source: 'smoke-test-verify',
        deploy: metaContent('deploy-revision'),
        js: metaContent('js-fingerprint'),
        url: location.pathname,
        ts: Date.now()
      })
    }).then(function (r) {
      if (r && r.status === 204) log('TEST 1: /api/client-error responded 204 OK', 'text-emerald-400');
      else log('TEST 1: /api/client-error responded ' + (r ? r.status : 'no response'), 'text-red-400');
    }).catch(function (e) {
      log('TEST 1: fetch failed: ' + e.message, 'text-red-400');
    });
  }

  function runTest2() {
    log('TEST 2: Throwing unhandled Error ...');
    setTimeout(function () { throw new Error('Intentional smoke test error #2 - unhandled exception'); }, 50);
    setTimeout(function () { log('TEST 2: Error thrown. Check wrangler tail for "onerror" source.'); }, 500);
  }

  function runTest3() {
    log('TEST 3: Firing unhandled promise rejection ...');
    Promise.reject(new Error('Intentional smoke test error #3 - unhandled rejection'));
    setTimeout(function () { log('TEST 3: Rejection fired. Check wrangler tail for "unhandledrejection" source.'); }, 500);
  }

  function runAll() {
    logEl.replaceChildren();
    log('=== Running all smoke tests ===');
    runTest1();
    setTimeout(runTest2, 1000);
    setTimeout(runTest3, 2000);
    setTimeout(function () {
      log('=== All tests fired. Verify 3 client-error entries in wrangler tail ===');
      log('Expected: source=smoke-test, source=onerror:..., source=unhandledrejection');
    }, 3500);
  }

  var buttons = {
    'smoke-1': runTest1,
    'smoke-2': runTest2,
    'smoke-3': runTest3,
    'smoke-4': runAll
  };
  Object.keys(buttons).forEach(function (id) {
    var btn = document.getElementById(id);
    if (btn) btn.addEventListener('click', buttons[id]);
  });
})();
