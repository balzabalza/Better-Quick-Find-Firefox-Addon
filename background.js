// Background script – only forwards keyboard-shortcut commands to the page.
// Searching and highlighting are done entirely in the content script.
browser.commands.onCommand.addListener(async (command) => {
  const tabs = await browser.tabs.query({ active: true, currentWindow: true });
  if (!tabs[0]) return;
  const tabId = tabs[0].id;

  if (command === "toggle-find") {
    browser.tabs.sendMessage(tabId, { action: "toggle" }).catch(() => {});
  } else if (command === "find-next") {
    browser.tabs.sendMessage(tabId, { action: "next" }).catch(() => {});
  } else if (command === "find-prev") {
    browser.tabs.sendMessage(tabId, { action: "prev" }).catch(() => {});
  }
});
