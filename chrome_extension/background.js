const DEFAULT_SERVER_URL = "https://toolshoppe.onrender.com";
const DEFAULT_BRIDGE_SECRET = "thanhcong123@";

let isPolling = false;
let pollAbortController = null;
let currentConfig = {
  serverUrl: DEFAULT_SERVER_URL,
  bridgeSecret: DEFAULT_BRIDGE_SECRET,
  bridgeToken: "",
};

const POLL_CLIENT_TIMEOUT_MS = 18000;

function abortActivePolls() {
  try {
    if (pollAbortController) pollAbortController.abort();
  } catch {
    // ignore
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function normalizeServerUrl(raw) {
  const cleaned = String(raw || "").trim().replace(/\/+$/, "");
  return cleaned || DEFAULT_SERVER_URL;
}

function normalizeBridgeToken(raw) {
  return String(raw || "").trim().replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 64);
}

async function loadBridgeConfig() {
  try {
    const stored = await chrome.storage.local.get(["serverUrl", "bridgeSecret", "bridgeToken"]);
    currentConfig = {
      serverUrl: normalizeServerUrl(stored.serverUrl),
      bridgeSecret:
        typeof stored.bridgeSecret === "string"
          ? stored.bridgeSecret.trim()
          : DEFAULT_BRIDGE_SECRET,
      bridgeToken: normalizeBridgeToken(stored.bridgeToken),
    };
  } catch {
    currentConfig = {
      serverUrl: DEFAULT_SERVER_URL,
      bridgeSecret: DEFAULT_BRIDGE_SECRET,
      bridgeToken: "",
    };
  }
  return currentConfig;
}

function buildBridgeHeaders(extra = {}) {
  const headers = { ...extra };
  if (currentConfig.bridgeSecret) {
    headers["X-Bridge-Secret"] = currentConfig.bridgeSecret;
  }
  if (currentConfig.bridgeToken) {
    headers["X-Bridge-Token"] = currentConfig.bridgeToken;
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

const OFFER_PAGE_URL = "https://affiliate.shopee.vn/offer/product_offer";

function waitForTabReady(tabId, timeoutMs = 20000) {
  return new Promise((resolve) => {
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      chrome.tabs.onUpdated.removeListener(onUpdated);
      clearTimeout(timer);
      resolve();
    };
    const onUpdated = (updatedTabId, info) => {
      if (updatedTabId === tabId && info.status === "complete") {
        done();
      }
    };
    const timer = setTimeout(done, timeoutMs);
    chrome.tabs.onUpdated.addListener(onUpdated);
    chrome.tabs.get(tabId, (t) => {
      if (!chrome.runtime.lastError && t && t.status === "complete" && !t.discarded) {
        done();
      }
    });
  });
}

async function findShopeeAffiliateTab() {
  const tabs = await chrome.tabs.query({ url: "https://affiliate.shopee.vn/*" });
  if (!tabs || tabs.length === 0) {
    return null;
  }
  const offerTab = tabs.find((t) => (t.url || "").includes("/offer/product_offer"));
  return offerTab || tabs[0];
}

async function ensureAwakeShopeeTab(forceReload = false) {
  let tab = await findShopeeAffiliateTab();
  if (!tab || !tab.id) {
    tab = await chrome.tabs.create({ url: OFFER_PAGE_URL, active: false });
    if (!tab || !tab.id) return null;
    await waitForTabReady(tab.id, 20000);
    await sleep(1200);
    return tab;
  }

  if (tab.discarded || forceReload) {
    try {
      await chrome.tabs.reload(tab.id);
      await waitForTabReady(tab.id, 20000);
      await sleep(1200);
    } catch {
      // Fallback: open a fresh offer tab
      tab = await chrome.tabs.create({ url: OFFER_PAGE_URL, active: false });
      if (tab && tab.id) {
        await waitForTabReady(tab.id, 20000);
        await sleep(1200);
      }
    }
  }
  return tab;
}

// Executed inside the MAIN world of affiliate.shopee.vn so Shopee's native JS SDK signs x-sap-ri & x-sap-sec
async function runInPageSearch(keywords, limit) {
  const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const pageLimit = Math.min(50, Math.max(20, Number(limit) || 50));

  // Fetch a single page using Shopee Affiliate's default relevance order (sort_type=1)
  const fetchPage = async (kw, pageIndex) => {
    const pageOffset = pageIndex * pageLimit;
    const url =
      "/api/v3/offer/product/list" +
      "?list_type=0&keyword=" +
      encodeURIComponent(kw) +
      "&sort_type=1" +
      "&page_offset=" +
      pageOffset +
      "&page_limit=" +
      pageLimit +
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

  const outputs = [];
  for (let i = 0; i < keywords.length; i++) {
    const kw = keywords[i];
    // Primary keyword: scan 3 pages (page 1..3 -> up to 150 items); expanded keywords: 1 page (50 items)
    const maxPages = i === 0 ? 3 : 1;
    const mergedList = [];
    let lastResp = null;

    for (let pageIdx = 0; pageIdx < maxPages; pageIdx++) {
      if (i > 0 || pageIdx > 0) {
        await delay(300);
      }
      const res = await fetchPage(kw, pageIdx);
      lastResp = res;

      if (res.status !== 200 || !res.data || res.data.code !== 0 || res.data.error) {
        break;
      }
      const pageItems =
        res.data.data && Array.isArray(res.data.data.list)
          ? res.data.data.list
          : [];
      mergedList.push(...pageItems);

      // Stop early if Shopee returned fewer items than pageLimit (no more pages)
      if (pageItems.length < pageLimit) {
        break;
      }
    }

    if (mergedList.length > 0 && lastResp) {
      outputs.push({
        keyword: kw,
        status: 200,
        url: lastResp.url,
        data: { code: 0, data: { list: mergedList } },
        text: "",
      });
    } else if (lastResp) {
      outputs.push({ keyword: kw, ...lastResp });
    }
  }
  return outputs;
}

// Executed inside the MAIN world of affiliate.shopee.vn to convert product URLs into s.shopee.vn shortlinks
async function runInPageShortLinks(urls, rawSubId) {
  const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const cleanUrls = Array.isArray(urls) ? urls.map((u) => String(u || "").trim()) : [];
  const subIds = String(rawSubId || "")
    .split(",")
    .map((s) => s.replace(/[^a-zA-Z0-9_-]/g, "").trim())
    .filter(Boolean)
    .slice(0, 5);
  const advParams = {};
  for (let i = 0; i < subIds.length; i++) {
    advParams[`subId${i + 1}`] = subIds[i];
  }
  const shortlinkRe = /https?:\/\/s\.shopee\.vn\/[A-Za-z0-9_-]+/g;

  const getCsrfToken = () => {
    const raw = document.cookie || "";
    const m1 = raw.match(/(?:^|;\s*)csrftoken=([^;]+)/);
    if (m1 && m1[1]) return decodeURIComponent(m1[1].trim());
    const m2 = raw.match(/(?:^|;\s*)SPC_CDS=([^;]+)/);
    if (m2 && m2[1]) return decodeURIComponent(m2[1].trim());
    return "";
  };

  const buildHeaders = () => {
    const headers = {
      "Content-Type": "application/json",
      Accept: "application/json",
      "affiliate-program-type": "1",
    };
    const csrf = getCsrfToken();
    if (csrf) headers["x-csrftoken"] = csrf;
    return headers;
  };

  const batchMutation = `
    mutation batchCustomLink($linkParams: [CustomLinkParam!]!, $sourceCaller: SourceCaller) {
      batchCustomLink(linkParams: $linkParams, sourceCaller: $sourceCaller) {
        shortLink
        longLink
        failCode
      }
    }
  `;
  const singleMutation = `
    mutation GenerateShortLink($originUrl: String!, $subIds: [String!]) {
      generateShortLink(input: {originUrl: $originUrl, subIds: $subIds}) {
        shortLink
      }
    }
  `;

  const results = new Array(cleanUrls.length).fill("");
  const batchSize = 3;

  async function processChunk(indices) {
    const chunkUrls = indices.map((idx) => cleanUrls[idx]);
    const linkParams = chunkUrls.map((u) => ({
      originalLink: u,
      advancedLinkParams: advParams,
    }));

    // 1. Batch GraphQL endpoint with matching operationName & x-csrftoken
    try {
      const resp = await fetch("https://affiliate.shopee.vn/api/v3/gql?q=batchCustomLink", {
        method: "POST",
        credentials: "include",
        headers: buildHeaders(),
        body: JSON.stringify({
          operationName: "batchCustomLink",
          query: batchMutation,
          variables: {
            linkParams,
            sourceCaller: "CUSTOM_LINK_CALLER",
          },
        }),
      });
      const text = await resp.text();
      let data = null;
      try {
        data = JSON.parse(text);
      } catch {
        data = null;
      }
      if (!resp.ok || (data && data.errors)) {
        console.warn("[ShopeeBridge] batchCustomLink error:", resp.status, (data && data.errors) || text.slice(0, 220));
      }
      const arr = data && data.data && Array.isArray(data.data.batchCustomLink) ? data.data.batchCustomLink : [];
      for (let i = 0; i < indices.length; i++) {
        const entry = arr[i];
        const sl = entry && typeof entry.shortLink === "string" ? entry.shortLink.trim() : "";
        if (sl && sl.includes("s.shopee.vn/")) {
          results[indices[i]] = sl;
        } else if (entry && entry.failCode) {
          console.warn("[ShopeeBridge] batchCustomLink failCode:", entry.failCode, "url:", chunkUrls[i]);
        }
      }
    } catch (err) {
      console.warn("[ShopeeBridge] batchCustomLink exception:", err);
    }

    // 2. Single fallback: POST https://affiliate.shopee.vn/api/v3/gql?q=generateShortLink
    for (let i = 0; i < indices.length; i++) {
      const targetIdx = indices[i];
      if (results[targetIdx] || !cleanUrls[targetIdx]) continue;
      try {
        const sResp = await fetch("https://affiliate.shopee.vn/api/v3/gql?q=generateShortLink", {
          method: "POST",
          credentials: "include",
          headers: buildHeaders(),
          body: JSON.stringify({
            operationName: "GenerateShortLink",
            query: singleMutation,
            variables: {
              originUrl: cleanUrls[targetIdx],
              subIds,
            },
          }),
        });
        const sText = await sResp.text();
        let sData = null;
        try {
          sData = JSON.parse(sText);
        } catch {
          sData = null;
        }
        if (!sResp.ok || (sData && sData.errors)) {
          console.warn(
            "[ShopeeBridge] generateShortLink error:",
            sResp.status,
            (sData && sData.errors) || sText.slice(0, 220)
          );
        }
        let sl =
          sData &&
          sData.data &&
          sData.data.generateShortLink &&
          typeof sData.data.generateShortLink.shortLink === "string"
            ? sData.data.generateShortLink.shortLink.trim()
            : "";
        if (!sl) {
          const matches = sText.match(shortlinkRe);
          if (matches && matches.length > 0) sl = matches[0];
        }
        if (sl && sl.includes("s.shopee.vn/")) {
          results[targetIdx] = sl;
        }
      } catch (err) {
        console.warn("[ShopeeBridge] generateShortLink exception:", err);
      }
    }
  }

  for (let start = 0; start < cleanUrls.length; start += batchSize) {
    if (start > 0) await delay(250);
    const indices = [];
    for (let j = start; j < Math.min(cleanUrls.length, start + batchSize); j++) {
      if (cleanUrls[j]) indices.push(j);
    }
    if (indices.length) {
      await processChunk(indices);
    }
  }

  // Automatic 1x retry for any failed URLs
  const failedIndices = [];
  for (let i = 0; i < cleanUrls.length; i++) {
    if (cleanUrls[i] && !results[i]) failedIndices.push(i);
  }
  if (failedIndices.length > 0) {
    await delay(350);
    for (let start = 0; start < failedIndices.length; start += batchSize) {
      if (start > 0) await delay(250);
      await processChunk(failedIndices.slice(start, start + batchSize));
    }
  }

  return results;
}

async function executeScriptWithWakeRetry(func, args) {
  let tab = await ensureAwakeShopeeTab(false);
  if (!tab || !tab.id) {
    throw new Error(
      "Không tìm thấy hoặc không thể mở tab https://affiliate.shopee.vn/offer/product_offer trên Chrome."
    );
  }

  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const injected = await chrome.scripting.executeScript({
        target: { tabId: tab.id },
        world: "MAIN",
        args,
        func,
      });
      const out = injected && injected[0] ? injected[0].result : null;
      if (Array.isArray(out)) {
        return out;
      }
    } catch (err) {
      if (attempt === 1) throw err;
    }

    // Tab may be asleep/frozen by Chrome -> wake/reload tab and retry once
    tab = await ensureAwakeShopeeTab(true);
    if (!tab || !tab.id) {
      throw new Error("Tab Shopee Affiliate không phản hồi sau khi đánh thức.");
    }
  }
  return null;
}

async function handleTask(task) {
  const taskId = task.task_id;
  const command = String(task.command || "search");

  try {
    if (command === "generate_shortlinks") {
      const urls = Array.isArray(task.urls) ? task.urls : [];
      const subId = String(task.sub_id || "").trim();
      const links = await executeScriptWithWakeRetry(runInPageShortLinks, [urls, subId]);
      if (!Array.isArray(links)) {
        await postBridgeResult(taskId, null, "Không nhận được danh sách link rút gọn từ tab Shopee Affiliate.");
        return;
      }
      await postBridgeResult(taskId, links, null);
      return;
    }

    const keywords = Array.isArray(task.keywords) ? task.keywords : [];
    const limit = Number(task.limit) || 20;

    const results = await executeScriptWithWakeRetry(runInPageSearch, [keywords, limit]);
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
      let timerId = null;
      try {
        pollAbortController = new AbortController();
        timerId = setTimeout(() => {
          try {
            pollAbortController.abort();
          } catch {
            // ignore
          }
        }, POLL_CLIENT_TIMEOUT_MS);

        const pollUrl = `${currentConfig.serverUrl}/api/bridge/poll`;
        const resp = await fetch(pollUrl, {
          method: "GET",
          cache: "no-store",
          headers: buildBridgeHeaders(),
          signal: pollAbortController.signal,
        });
        clearTimeout(timerId);
        if (!resp.ok) {
          await sleep(2500);
          continue;
        }
        const payload = await resp.json().catch(() => ({}));
        if (payload && payload.task && payload.task.task_id) {
          await handleTask(payload.task);
        }
      } catch (err) {
        if (timerId) clearTimeout(timerId);
        if (err && err.name === "AbortError") {
          await sleep(150);
          continue;
        }
        await sleep(2000);
      }
    }
  } finally {
    isPolling = false;
  }
}

chrome.storage.onChanged.addListener((changes, areaName) => {
  if (areaName !== "local") return;
  let changed = false;
  if (changes.serverUrl) {
    currentConfig.serverUrl = normalizeServerUrl(changes.serverUrl.newValue);
    changed = true;
  }
  if (changes.bridgeSecret) {
    currentConfig.bridgeSecret = String(changes.bridgeSecret.newValue || "").trim();
    changed = true;
  }
  if (changes.bridgeToken) {
    currentConfig.bridgeToken = normalizeBridgeToken(changes.bridgeToken.newValue);
    changed = true;
  }
  if (changed) {
    abortActivePolls();
    startPollingLoop();
  }
});

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message && message.type === "KEEP_ALIVE") {
    startPollingLoop();
    sendResponse({ ok: true, polling: isPolling });
    return;
  }
  if (message && message.type === "RECONNECT_BRIDGE") {
    loadBridgeConfig().then(() => {
      abortActivePolls();
      startPollingLoop();
      sendResponse({ ok: true, serverUrl: currentConfig.serverUrl });
    });
    return true;
  }
});

chrome.runtime.onInstalled.addListener(() => {
  startPollingLoop();
});

chrome.runtime.onStartup.addListener(() => {
  startPollingLoop();
});

startPollingLoop();
