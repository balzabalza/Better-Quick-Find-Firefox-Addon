(function () {
  "use strict";

  const message = (key) => browser.i18n.getMessage(key) || "";
  document.querySelectorAll("[data-i18n]").forEach((element) => {
    element.textContent = message(element.getAttribute("data-i18n"));
  });
  document.querySelectorAll("[data-i18n-placeholder]").forEach((element) => {
    element.placeholder = message(element.getAttribute("data-i18n-placeholder"));
  });

  const modeSelect = document.getElementById("site-mode");
  const domainsInput = document.getElementById("site-domains");
  const saveButton = document.getElementById("save-settings");
  const status = document.getElementById("save-status");

  browser.storage.local.get({ siteFilterMode: "blacklist", siteFilterDomains: [] })
    .then((settings) => {
      modeSelect.value = settings.siteFilterMode === "whitelist" ? "whitelist" : "blacklist";
      domainsInput.value = Array.isArray(settings.siteFilterDomains)
        ? settings.siteFilterDomains.join("\n") : "";
    })
    .catch(() => { status.textContent = message("settingsError"); });

  saveButton.addEventListener("click", async () => {
    const domains = domainsInput.value.split(/[\n,;]+/)
      .map((value) => value.trim()).filter(Boolean);
    saveButton.disabled = true;
    try {
      await browser.storage.local.set({
        siteFilterMode: modeSelect.value,
        siteFilterDomains: domains
      });
      status.textContent = message("settingsSaved");
    } catch (error) {
      status.textContent = message("settingsError");
    } finally {
      saveButton.disabled = false;
    }
  });
})();
