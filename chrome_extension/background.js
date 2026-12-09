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
async function runInPageShortLinks(urls, subId) {
  const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const cleanUrls = Array.isArray(urls) ? urls.map((u) => String(u || "").trim()) : [];
  const cleanedSub = String(subId || "").replace(/[^a-zA-Z0-9]/g, "");
  const shortlinkRe = /https?:\/\/s\.shopee\.vn\/[A-Za-z0-9_-]+/g;

  const batchMutation = `
    mutation batchGetCustomLink($linkParams: [CustomLinkParam!], $sourceCaller: SourceCaller){
      batchCustomLink(linkParams: $linkParams, sourceCaller: $sourceCaller){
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
  const maxPerBatch = 5;

  for (let start = 0; start < cleanUrls.length; start += maxPerBatch) {
    if (start > 0) await delay(250);
    const chunk = cleanUrls.slice(start, start + maxPerBatch);
    const linkParams = chunk.map((u) => ({
      originalLink: u,
      advancedLinkParams: cleanedSub ? { subId1: cleanedSub } : {},
    }));

    try {
      const resp = await fetch("/api/v3/gql?q=batchCustomLink", {
        method: "POST",
        credentials: "include",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
          "Affiliate-Program-Type": "1",
        },
        body: JSON.stringify({
          operationName: "batchCustomLink",
          query: batchMutation,
          variables: {
            linkParams,
            sourceCaller: "CUSTOM_LINK_CALLER",
          },
        }),
      });
      const data = await resp.json().catch(() => null);
      const arr = data && data.data && Array.isArray(data.data.batchCustomLink)
        ? data.data.batchCustomLink
        : [];
      for (let i = 0; i < chunk.length; i++) {
        const sl = arr[i] && typeof arr[i].shortLink === "string" ? arr[i].shortLink.trim() : "";
        if (sl && sl.includes("s.shopee.vn/")) {
          results[start + i] = sl;
        }
      }
    } catch {
      // Fallback per-URL below
    }

    // Fallback per-URL for any missing shortLink in this chunk
    for (let i = 0; i < chunk.length; i++) {
      if (results[start + i] || !chunk[i]) continue;
      try {
        const sResp = await fetch("/api/v3/gql", {
          method: "POST",
          credentials: "include",
          headers: {
            "Content-Type": "application/json",
            Accept: "application/json",
            "Affiliate-Program-Type": "1",
          },
          body: JSON.stringify({
            operationName: "GenerateShortLink",
            query: singleMutation,
            variables: {
              originUrl: chunk[i],
              subIds: cleanedSub ? [cleanedSub] : [],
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
          results[start + i] = sl;
        }
      } catch {
        // leave empty
      }
    }
  }

  return results;
}

async function handleTask(task) {
  const taskId = task.task_id;
  const command = String(task.command || "search");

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

    if (command === "generate_shortlinks") {
      const urls = Array.isArray(task.urls) ? task.urls : [];
      const subId = String(task.sub_id || "").trim();
      const injected = await chrome.scripting.executeScript({
        target: { tabId: tab.id },
        world: "MAIN",
        args: [urls, subId],
        func: runInPageShortLinks,
      });
      const links = injected && injected[0] ? injected[0].result : null;
      if (!Array.isArray(links)) {
        await postBridgeResult(taskId, null, "Không nhận được danh sách link rút gọn từ tab Shopee Affiliate.");
        return;
      }
      await postBridgeResult(taskId, links, null);
      return;
    }

    const keywords = Array.isArray(task.keywords) ? task.keywords : [];
    const limit = Number(task.limit) || 20;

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
