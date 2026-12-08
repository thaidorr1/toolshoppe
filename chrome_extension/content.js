// Keep the MV3 Service Worker awake while a Shopee Affiliate tab is open
function pingServiceWorker() {
  try {
    chrome.runtime.sendMessage({ type: "KEEP_ALIVE" }, () => {
      // Ignore transient errors if the extension reloads
      void chrome.runtime.lastError;
    });
  } catch {
    // Extension context invalidated on reload
  }
}

pingServiceWorker();
setInterval(pingServiceWorker, 2000);
