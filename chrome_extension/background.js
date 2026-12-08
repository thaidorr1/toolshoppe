const DEFAULT_SERVER_URL = "http://127.0.0.1:8000";

const PLATFORM_UPLOAD_URLS = {
  tiktok: "https://www.tiktok.com/tiktokstudio/upload",
  shopee_video: "https://creator.shopee.vn/creator-center/video/upload",
  facebook_reels: "https://business.facebook.com/latest/reels_composer",
};

let isPolling = false;
let isPublishPolling = false;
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

async function postPublishResult(taskId, { status = "published", postUrl = "", error = null, details = null } = {}) {
  try {
    const resultUrl = `${currentConfig.serverUrl}/api/bridge/publish_result`;
    await fetch(resultUrl, {
      method: "POST",
      headers: buildBridgeHeaders({ "Content-Type": "application/json" }),
      body: JSON.stringify({
        task_id: taskId,
        status,
        post_url: postUrl || null,
        error: error ? String(error) : null,
        details: details ?? null,
      }),
    });
  } catch (err) {
    console.warn("[ShopeeBridge] Failed to post publish result:", err);
  }
}

function arrayBufferToBase64(buffer) {
  const bytes = new Uint8Array(buffer);
  const chunkSize = 0x8000;
  let binary = "";
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const slice = bytes.subarray(i, i + chunkSize);
    binary += String.fromCharCode.apply(null, slice);
  }
  return btoa(binary);
}

function waitForTabComplete(tabId, timeoutMs = 40000) {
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
    chrome.tabs.get(tabId, (tab) => {
      if (!chrome.runtime.lastError && tab && tab.status === "complete") {
        done();
      }
    });
  });
}

async function handlePublishTask(task) {
  const taskId = task.task_id;
  const platform = String(task.platform || "tiktok").toLowerCase();
  const uploadUrl = PLATFORM_UPLOAD_URLS[platform] || PLATFORM_UPLOAD_URLS.tiktok;

  try {
    const rawVideoUrl = String(task.video_url || `/api/videos/${task.job_id}.mp4`);
    const fullVideoUrl = rawVideoUrl.startsWith("http")
      ? rawVideoUrl
      : `${currentConfig.serverUrl}${rawVideoUrl.startsWith("/") ? "" : "/"}${rawVideoUrl}`;

    const videoResp = await fetch(fullVideoUrl, {
      method: "GET",
      cache: "no-store",
      headers: buildBridgeHeaders(),
    });
    if (!videoResp.ok) {
      throw new Error(`Không tải được file video từ server (HTTP ${videoResp.status})`);
    }
    const videoBuf = await videoResp.arrayBuffer();
    const videoBase64 = arrayBufferToBase64(videoBuf);

    const createdTab = await chrome.tabs.create({ url: uploadUrl, active: true });
    if (!createdTab || !createdTab.id) {
      throw new Error(`Không thể mở tab tải lên cho ${platform}.`);
    }

    await waitForTabComplete(createdTab.id, 45000);
    await sleep(2500);

    await chrome.scripting.executeScript({
      target: { tabId: createdTab.id },
      files: ["publisher.js"],
    });

    const payload = {
      job_id: task.job_id,
      platform,
      caption: task.caption || "",
      pinned_comment: task.pinned_comment || "",
      affiliate_link: task.affiliate_link || "",
      product_info: task.product_info || {},
      manual_confirm: Boolean(task.manual_confirm),
      video_base64: videoBase64,
    };

    const execRes = await chrome.scripting.executeScript({
      target: { tabId: createdTab.id },
      args: [payload],
      func: async (arg) => {
        if (!window.__shopeeAffiliatePublisher) {
          return { status: "failed", error: "Publisher script chưa được khởi tạo trên trang." };
        }
        return await window.__shopeeAffiliatePublisher.runPublish(arg);
      },
    });

    const outcome = execRes && execRes[0] ? execRes[0].result : null;
    if (!outcome || outcome.status === "failed") {
      await postPublishResult(taskId, {
        status: "failed",
        error: (outcome && outcome.error) || `Đăng video lên ${platform} không thành công.`,
      });
      return;
    }

    await postPublishResult(taskId, {
      status: outcome.status || "published",
      postUrl: outcome.post_url || "",
      error: null,
      details: { platform, tab_id: createdTab.id },
    });
  } catch (err) {
    await postPublishResult(taskId, {
      status: "failed",
      error: `Lỗi tự động đăng ${platform}: ${err && err.message ? err.message : err}`,
    });
  }
}

async function startPublishPollingLoop() {
  if (isPublishPolling) return;
  isPublishPolling = true;

  try {
    await loadBridgeConfig();
    while (true) {
      try {
        const pollUrl = `${currentConfig.serverUrl}/api/bridge/publish_poll`;
        const resp = await fetch(pollUrl, {
          method: "GET",
          cache: "no-store",
          headers: buildBridgeHeaders(),
        });
        if (!resp.ok) {
          await sleep(2500);
          continue;
        }
        const payload = await resp.json().catch(() => ({}));
        if (payload && payload.task && payload.task.task_id) {
          await handlePublishTask(payload.task);
        }
      } catch {
        await sleep(2500);
      }
    }
  } finally {
    isPublishPolling = false;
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

  // Fetch a single page using Shopee Affiliate's default relevance order (sort_type=1, no forced commission sort)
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
      for (const rawItem of pageItems) {
        if (!rawItem || typeof rawItem !== "object") continue;
        const card = rawItem.batch_item_for_item_card_full || rawItem.item_card || rawItem.item || {};
        const collected = [];
        const pushImg = (v) => {
          if (!v || typeof v !== "string") return;
          const clean = v.trim();
          if (!clean) return;
          const full = /^https?:\/\//i.test(clean)
            ? clean.replace(/_tn(\.[a-zA-Z0-9]+)?$/, "$1")
            : `https://down-vn.img.susercontent.com/file/${clean.replace(/^\/+/, "").replace(/_tn$/, "")}`;
          if (!collected.includes(full)) collected.push(full);
        };
        if (Array.isArray(rawItem.images)) rawItem.images.forEach(pushImg);
        if (Array.isArray(card.images)) card.images.forEach(pushImg);
        if (Array.isArray(card.tier_variations)) {
          for (const tv of card.tier_variations) {
            if (tv && Array.isArray(tv.images)) tv.images.forEach(pushImg);
          }
        }
        pushImg(rawItem.imageUrl || rawItem.image_url || rawItem.image || card.image);
        if (collected.length > 0) {
          rawItem.gallery_images = collected.slice(0, 12);
        }
        const collectedVideos = [];
        const pushVid = (u) => {
          if (!u || typeof u !== "string") return;
          const clean = u.trim().startsWith("//") ? `https:${u.trim()}` : u.trim();
          if (/^https?:\/\//i.test(clean) && !collectedVideos.includes(clean)) {
            collectedVideos.push(clean);
          }
        };
        const vidLists = [rawItem.video_info_list, card.video_info_list, rawItem.videos];
        for (const vl of vidLists) {
          if (!Array.isArray(vl)) continue;
          for (const v of vl) {
            if (typeof v === "string") pushVid(v);
            else if (v && typeof v === "object") {
              if (v.default_format && v.default_format.url) pushVid(v.default_format.url);
              if (Array.isArray(v.formats)) v.formats.forEach((f) => f && pushVid(f.url));
              pushVid(v.url || v.video_url);
            }
          }
        }
        if (collectedVideos.length > 0) {
          rawItem.videos = collectedVideos.slice(0, 6);
        }
      }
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
    startPublishPollingLoop();
    sendResponse({ ok: true, polling: isPolling, publishPolling: isPublishPolling });
  }
});

chrome.runtime.onInstalled.addListener(() => {
  startPollingLoop();
  startPublishPollingLoop();
});

chrome.runtime.onStartup.addListener(() => {
  startPollingLoop();
  startPublishPollingLoop();
});

startPollingLoop();
startPublishPollingLoop();
