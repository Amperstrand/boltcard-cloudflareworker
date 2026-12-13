(function () {
  function init() {
    var btn = document.getElementById("print-report-btn");
    if (btn) {
      btn.addEventListener("click", function () {
        window.print();
      });
    }
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init);
  } else {
    init();
  }
})();
