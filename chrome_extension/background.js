const DEFAULT_SERVER_URL = "http://127.0.0.1:8000";

let isPolling = false;
let currentConfig = {
  serverUrl: DEFAULT_SERVER_URL,
  bridgeSecret: "",
};

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function normalizeServerUrl(raw) {
  const cleaned = String(raw || "").trim().replace(/\/+$/, "");
  return cleaned || DEFAULT_SERVER_URL;
}

async function loadBridgeConfig() {
  try {
    const stored = await chrome.storage.local.get(["serverUrl", "bridgeSecret"]);
    currentConfig = {
      serverUrl: normalizeServerUrl(stored.serverUrl),
      bridgeSecret: String(stored.bridgeSecret || "").trim(),
    };
  } catch {
    currentConfig = { serverUrl: DEFAULT_SERVER_URL, bridgeSecret: "" };
  }
  return currentConfig;
}

function buildBridgeHeaders(extra = {}) {
  const headers = { ...extra };
  if (currentConfig.bridgeSecret) {
    headers["X-Bridge-Secret"] = currentConfig.bridgeSecret;
  }
  return headers;
}

async function postBridgeResult(taskId, results, error = null) {
  try {
    const resultUrl = `${currentConfig.serverUrl}/api/bridge/result`;
    await fetch(resultUrl, {
      method: "POST",
      headers: buildBridgeHeaders({ "Content-Type": "application/json" }),
      body: JSON.stringify({
        task_id: taskId,
        results: results ?? null,
        error: error ? String(error) : null,
      }),
    });
  } catch (err) {
    console.warn("[ShopeeBridge] Failed to post result:", err);
  }
}

async function findShopeeAffiliateTab() {
  const tabs = await chrome.tabs.query({ url: "https://affiliate.shopee.vn/*" });
  if (!tabs || tabs.length === 0) {
    return null;
  }
  const offerTab = tabs.find((t) => (t.url || "").includes("/offer/product_offer"));
  return offerTab || tabs[0];
}

// Executed inside the MAIN world of affiliate.shopee.vn so Shopee's native JS SDK signs x-sap-ri & x-sap-sec
async function runInPageSearch(keywords, limit) {
  const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  const fetchOne = async (kw) => {
    const trySort = async (sortType) => {
      const url =
        "/api/v3/offer/product/list" +
        "?list_type=0&keyword=" +
        encodeURIComponent(kw) +
        "&sort_type=" +
        sortType +
        "&page_offset=0&page_limit=" +
        limit +
        "&client_type=1";

      try {
        const resp = await fetch(url, {
          method: "GET",
          credentials: "include",
          headers: {
            "Affiliate-Program-Type": "1",
            Accept: "application/json",
          },
        });
        const text = await resp.text();
        let data = null;
        try {
          data = JSON.parse(text);
        } catch {
          data = null;
        }
        return {
          status: resp.status,
          url: resp.url || location.href,
          data,
          text: text.slice(0, 300),
        };
      } catch (err) {
        return {
          status: 0,
          url: location.href,
          data: null,
          text: String(err),
        };
      }
    };

    let res = await trySort(5);
    const list5 =
      res.data && res.data.data && Array.isArray(res.data.data.list)
        ? res.data.data.list
        : [];
    if (res.status === 200 && res.data && res.data.code === 0 && list5.length === 0) {
      await delay(200);
      res = await trySort(1);
    }
    return { keyword: kw, ...res };
  };

  const outputs = [];
  for (let i = 0; i < keywords.length; i++) {
    if (i > 0) {
      await delay(350);
    }
    outputs.push(await fetchOne(keywords[i]));
  }
  return outputs;
}

async function handleTask(task) {
  const taskId = task.task_id;
  const keywords = Array.isArray(task.keywords) ? task.keywords : [];
  const limit = Number(task.limit) || 20;

  try {
    const tab = await findShopeeAffiliateTab();
    if (!tab || !tab.id) {
      await postBridgeResult(
        taskId,
        null,
        "Không tìm thấy tab https://affiliate.shopee.vn/offer/product_offer đang mở trên Chrome. Hãy mở tab đó và đăng nhập sẵn!"
      );
      return;
    }

    const injected = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      world: "MAIN",
      args: [keywords, limit],
      func: runInPageSearch,
    });

    const results = injected && injected[0] ? injected[0].result : null;
    if (!Array.isArray(results)) {
      await postBridgeResult(
        taskId,
        null,
        "Không nhận được dữ liệu tìm kiếm từ tab Shopee Affiliate. Hãy thử tải lại (F5) tab Shopee Affiliate."
      );
      return;
    }

    await postBridgeResult(taskId, results, null);
  } catch (err) {
    await postBridgeResult(taskId, null, `Lỗi thực thi trên tab Shopee Affiliate: ${err.message || err}`);
  }
}

async function startPollingLoop() {
  if (isPolling) return;
  isPolling = true;

  try {
    await loadBridgeConfig();
    while (true) {
      try {
        const pollUrl = `${currentConfig.serverUrl}/api/bridge/poll`;
        const resp = await fetch(pollUrl, {
          method: "GET",
          cache: "no-store",
          headers: buildBridgeHeaders(),
        });
        if (!resp.ok) {
          // 403 wrong secret or server restarting -> wait 2.5s before retrying
          await sleep(2500);
          continue;
        }
        const payload = await resp.json().catch(() => ({}));
        if (payload && payload.task && payload.task.task_id) {
          await handleTask(payload.task);
        }
      } catch {
        // Server not started yet or temporarily unreachable
        await sleep(2000);
      }
    }
  } finally {
    isPolling = false;
  }
}

chrome.storage.onChanged.addListener((changes, areaName) => {
  if (areaName !== "local") return;
  if (changes.serverUrl) {
    currentConfig.serverUrl = normalizeServerUrl(changes.serverUrl.newValue);
  }
  if (changes.bridgeSecret) {
    currentConfig.bridgeSecret = String(changes.bridgeSecret.newValue || "").trim();
  }
});

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message && message.type === "KEEP_ALIVE") {
    startPollingLoop();
    sendResponse({ ok: true, polling: isPolling });
  }
});

chrome.runtime.onInstalled.addListener(() => {
  startPollingLoop();
});

chrome.runtime.onStartup.addListener(() => {
  startPollingLoop();
});

startPollingLoop();
