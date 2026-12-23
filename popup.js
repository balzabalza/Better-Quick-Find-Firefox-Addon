(function () {
  "use strict";
  document.querySelectorAll("[data-i18n]").forEach((element) => {
    const key = element.getAttribute("data-i18n");
    element.textContent = browser.i18n.getMessage(key) || "";
  });
})();
