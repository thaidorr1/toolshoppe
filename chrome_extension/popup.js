const DEFAULT_SERVER_URL = "http://127.0.0.1:8000";
const OFFER_URL = "https://affiliate.shopee.vn/offer/product_offer";

const statusDot = document.getElementById("status-dot");
const statusText = document.getElementById("status-text");
const statusMeta = document.getElementById("status-meta");
const inputServerUrl = document.getElementById("input-server-url");
const inputBridgeSecret = document.getElementById("input-bridge-secret");
const btnSaveConfig = document.getElementById("btn-save-config");
const saveMsg = document.getElementById("save-msg");
const btnOpenOffer = document.getElementById("btn-open-offer");

let activeServerUrl = DEFAULT_SERVER_URL;

function normalizeServerUrl(raw) {
  const cleaned = String(raw || "").trim().replace(/\/+$/, "");
  return cleaned || DEFAULT_SERVER_URL;
}

async function loadSavedConfig() {
  const stored = await chrome.storage.local.get(["serverUrl", "bridgeSecret"]);
  activeServerUrl = normalizeServerUrl(stored.serverUrl);
  inputServerUrl.value = activeServerUrl;
  inputBridgeSecret.value = String(stored.bridgeSecret || "");
}

async function refreshStatus() {
  const statusUrl = `${activeServerUrl}/api/bridge/status`;
  try {
    const resp = await fetch(statusUrl, { cache: "no-store" });
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    const data = await resp.json();
    if (data && data.connected) {
      statusDot.className = "dot online";
      statusText.textContent = "Đã kết nối Server";
      const seen =
        typeof data.last_seen_seconds === "number"
          ? `${data.last_seen_seconds}s trước`
          : "vừa xong";
      statusMeta.textContent = `${activeServerUrl} • Ping: ${seen}`;
    } else {
      statusDot.className = "dot offline";
      statusText.textContent = "Chưa kết nối Bridge";
      statusMeta.textContent = `${activeServerUrl} • Mở tab affiliate.shopee.vn hoặc kiểm tra Secret.`;
    }
  } catch {
    statusDot.className = "dot offline";
    statusText.textContent = "Mất kết nối Server";
    statusMeta.textContent = `Không truy cập được ${activeServerUrl}`;
  }
}

btnSaveConfig.addEventListener("click", async () => {
  const serverUrl = normalizeServerUrl(inputServerUrl.value);
  const bridgeSecret = String(inputBridgeSecret.value || "").trim();
  activeServerUrl = serverUrl;
  inputServerUrl.value = serverUrl;

  await chrome.storage.local.set({ serverUrl, bridgeSecret });
  saveMsg.textContent = "Đã lưu cấu hình! Đang kiểm tra kết nối...";
  await refreshStatus();
  setTimeout(() => {
    saveMsg.textContent = "";
  }, 2500);
});

btnOpenOffer.addEventListener("click", async () => {
  const tabs = await chrome.tabs.query({
    url: "https://affiliate.shopee.vn/offer/product_offer*",
  });
  if (tabs && tabs.length > 0 && tabs[0].id) {
    await chrome.tabs.update(tabs[0].id, { active: true });
    if (tabs[0].windowId) {
      await chrome.windows.update(tabs[0].windowId, { focused: true });
    }
  } else {
    await chrome.tabs.create({ url: OFFER_URL });
  }
});

(async () => {
  await loadSavedConfig();
  await refreshStatus();
  setInterval(refreshStatus, 3000);
})();
