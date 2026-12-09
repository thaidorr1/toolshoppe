const DEFAULT_SERVER_URL = "https://toolshoppe.onrender.com";
const LOCAL_SERVER_URL = "http://127.0.0.1:8000";
const DEFAULT_BRIDGE_SECRET = "thanhcong123@";
const OFFER_URL = "https://affiliate.shopee.vn/offer/product_offer";

const statusDot = document.getElementById("status-dot");
const statusText = document.getElementById("status-text");
const statusMeta = document.getElementById("status-meta");
const inputBridgeToken = document.getElementById("input-bridge-token");
const btnPasteToken = document.getElementById("btn-paste-token");
const inputServerUrl = document.getElementById("input-server-url");
const inputBridgeSecret = document.getElementById("input-bridge-secret");
const btnSaveConfig = document.getElementById("btn-save-config");
const btnUseCloud = document.getElementById("btn-use-cloud");
const btnUseLocal = document.getElementById("btn-use-local");
const saveMsg = document.getElementById("save-msg");
const btnOpenOffer = document.getElementById("btn-open-offer");

let activeServerUrl = DEFAULT_SERVER_URL;
let activeBridgeToken = "";

function normalizeServerUrl(raw) {
  const cleaned = String(raw || "").trim().replace(/\/+$/, "");
  return cleaned || DEFAULT_SERVER_URL;
}

function normalizeBridgeToken(raw) {
  return String(raw || "").trim().replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 64);
}

async function loadSavedConfig() {
  const stored = await chrome.storage.local.get(["serverUrl", "bridgeSecret", "bridgeToken"]);
  activeServerUrl = normalizeServerUrl(stored.serverUrl);
  activeBridgeToken = normalizeBridgeToken(stored.bridgeToken);
  const secretVal =
    typeof stored.bridgeSecret === "string" ? stored.bridgeSecret.trim() : DEFAULT_BRIDGE_SECRET;

  inputServerUrl.value = activeServerUrl;
  inputBridgeToken.value = activeBridgeToken;
  inputBridgeSecret.value = secretVal;
}

async function refreshStatus() {
  const tokenParam = activeBridgeToken ? `?token=${encodeURIComponent(activeBridgeToken)}` : "";
  const statusUrl = `${activeServerUrl}/api/bridge/status${tokenParam}`;
  const headers = {};
  if (activeBridgeToken) {
    headers["X-Bridge-Token"] = activeBridgeToken;
  }
  const tokenDisplay = activeBridgeToken || "default";

  try {
    const resp = await fetch(statusUrl, { cache: "no-store", headers });
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    const data = await resp.json();
    if (data && data.connected) {
      statusDot.className = "dot online";
      statusText.textContent = "Đã kết nối Server";
      const seen =
        typeof data.last_seen_seconds === "number"
          ? `${data.last_seen_seconds}s trước`
          : "vừa xong";
      statusMeta.textContent = `${activeServerUrl} • Phiên: ${tokenDisplay} • Ping: ${seen}`;
    } else {
      statusDot.className = "dot offline";
      statusText.textContent = "Chưa kết nối Bridge";
      statusMeta.textContent = `${activeServerUrl} • Phiên: ${tokenDisplay} • Kiểm tra Mã phiên hoặc tab Shopee.`;
    }
  } catch {
    statusDot.className = "dot offline";
    statusText.textContent = "Mất kết nối Server";
    statusMeta.textContent = `Không truy cập được ${activeServerUrl}`;
  }
}

async function saveAndReconnect(serverUrl, bridgeSecret, bridgeToken, successLabel) {
  activeServerUrl = normalizeServerUrl(serverUrl);
  activeBridgeToken = normalizeBridgeToken(bridgeToken);
  const cleanSecret = String(bridgeSecret ?? "").trim();

  inputServerUrl.value = activeServerUrl;
  inputBridgeToken.value = activeBridgeToken;
  inputBridgeSecret.value = cleanSecret;

  await chrome.storage.local.set({
    serverUrl: activeServerUrl,
    bridgeSecret: cleanSecret,
    bridgeToken: activeBridgeToken,
  });

  try {
    chrome.runtime.sendMessage({ type: "RECONNECT_BRIDGE" }, () => {
      void chrome.runtime.lastError;
    });
  } catch {
    // ignore
  }

  saveMsg.textContent = successLabel;
  setTimeout(async () => {
    await refreshStatus();
  }, 550);
  setTimeout(() => {
    saveMsg.textContent = "";
  }, 3000);
}

if (btnPasteToken) {
  btnPasteToken.addEventListener("click", async () => {
    try {
      const clipText = await navigator.clipboard.readText();
      const cleaned = normalizeBridgeToken(clipText);
      if (cleaned) {
        inputBridgeToken.value = cleaned;
        saveMsg.textContent = `Đã dán mã phiên: ${cleaned}`;
        setTimeout(() => {
          saveMsg.textContent = "";
        }, 2200);
      } else {
        saveMsg.textContent = "Clipboard không chứa mã phiên hợp lệ.";
      }
    } catch {
      inputBridgeToken.focus();
      saveMsg.textContent = "Nhấn Ctrl+V để dán mã phiên vào ô.";
    }
  });
}

btnSaveConfig.addEventListener("click", async () => {
  const serverUrl = normalizeServerUrl(inputServerUrl.value);
  const bridgeSecret = String(inputBridgeSecret.value || "").trim();
  const bridgeToken = normalizeBridgeToken(inputBridgeToken.value);
  await saveAndReconnect(
    serverUrl,
    bridgeSecret,
    bridgeToken,
    "Đã lưu cấu hình! Đang kết nối lại ngay..."
  );
});

if (btnUseCloud) {
  btnUseCloud.addEventListener("click", async () => {
    const bridgeSecret = String(inputBridgeSecret.value || "").trim() || DEFAULT_BRIDGE_SECRET;
    const bridgeToken = normalizeBridgeToken(inputBridgeToken.value);
    await saveAndReconnect(
      DEFAULT_SERVER_URL,
      bridgeSecret,
      bridgeToken,
      "Đã chuyển sang Render Cloud (toolshoppe.onrender.com)!"
    );
  });
}

if (btnUseLocal) {
  btnUseLocal.addEventListener("click", async () => {
    const bridgeSecret = String(inputBridgeSecret.value || "").trim();
    const bridgeToken = normalizeBridgeToken(inputBridgeToken.value);
    await saveAndReconnect(
      LOCAL_SERVER_URL,
      bridgeSecret,
      bridgeToken,
      "Đã chuyển sang Local (127.0.0.1:8000)!"
    );
  });
}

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
