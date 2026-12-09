// Keep the MV3 Service Worker awake while a Shopee Affiliate tab is open
// and handle short-link generation requests directly inside affiliate.shopee.vn

function pingServiceWorker() {
  try {
    chrome.runtime.sendMessage({ type: "KEEP_ALIVE" }, () => {
      void chrome.runtime.lastError;
    });
  } catch {
    // Extension context invalidated on reload
  }
}

function getShopeeCsrfToken() {
  const raw = document.cookie || "";
  const matchCsrf = raw.match(/(?:^|;\s*)csrftoken=([^;]+)/);
  if (matchCsrf && matchCsrf[1]) return decodeURIComponent(matchCsrf[1].trim());
  const matchSpcCds = raw.match(/(?:^|;\s*)SPC_CDS=([^;]+)/);
  if (matchSpcCds && matchSpcCds[1]) return decodeURIComponent(matchSpcCds[1].trim());
  return "";
}

function parseSubIdsList(rawSubId) {
  if (Array.isArray(rawSubId)) {
    return rawSubId
      .map((s) => String(s || "").replace(/[^a-zA-Z0-9_-]/g, "").trim())
      .filter(Boolean)
      .slice(0, 5);
  }
  return String(rawSubId || "")
    .split(",")
    .map((s) => s.replace(/[^a-zA-Z0-9_-]/g, "").trim())
    .filter(Boolean)
    .slice(0, 5);
}

function buildAdvancedLinkParams(subIds) {
  const params = {};
  for (let i = 0; i < Math.min(5, subIds.length); i++) {
    params[`subId${i + 1}`] = subIds[i];
  }
  return params;
}

async function generateShortLinksViaShopee(urls, rawSubId) {
  const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const cleanUrls = Array.isArray(urls) ? urls.map((u) => String(u || "").trim()) : [];
  const subIds = parseSubIdsList(rawSubId);
  const advParams = buildAdvancedLinkParams(subIds);
  const shortlinkRe = /https?:\/\/s\.shopee\.vn\/[A-Za-z0-9_-]+/g;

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

  const buildHeaders = () => {
    const headers = {
      "Content-Type": "application/json",
      Accept: "application/json",
      "affiliate-program-type": "1",
    };
    const csrf = getShopeeCsrfToken();
    if (csrf) {
      headers["x-csrftoken"] = csrf;
    }
    return headers;
  };

  const results = new Array(cleanUrls.length).fill("");
  const batchSize = 3;

  async function processChunk(indices) {
    const chunkUrls = indices.map((idx) => cleanUrls[idx]);
    const linkParams = chunkUrls.map((u) => ({
      originalLink: u,
      advancedLinkParams: advParams,
    }));

    // 1. Batch GraphQL: POST https://affiliate.shopee.vn/api/v3/gql?q=batchCustomLink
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
      console.warn("[ShopeeBridge] batchCustomLink network exception:", err);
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
        console.warn("[ShopeeBridge] generateShortLink network exception:", err);
      }
    }
  }

  // Pass 1: small batches of 3 with 250ms pacing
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

  // Pass 2: 1 automatic retry for any failed URLs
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

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (!message) return;
  if (message.type === "GENERATE_SHORTLINKS") {
    generateShortLinksViaShopee(message.urls || [], message.sub_id || "")
      .then((links) => sendResponse({ ok: true, links }))
      .catch((err) => sendResponse({ ok: false, error: String(err && err.message ? err.message : err) }));
    return true;
  }
});

pingServiceWorker();
setInterval(pingServiceWorker, 2000);
