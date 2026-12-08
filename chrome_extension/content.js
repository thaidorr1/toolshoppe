// Keep the MV3 Service Worker awake while a Shopee Affiliate tab is open
// and expose product image gallery & buyer review media extraction helpers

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

function normalizeShopeeImageUrl(raw) {
  if (!raw || typeof raw !== "string") return "";
  const cleaned = raw.trim();
  if (!cleaned) return "";
  if (/^https?:\/\//i.test(cleaned)) {
    return cleaned.replace(/_tn(\.[a-zA-Z0-9]+)?(\?.*)?$/, "$1$2");
  }
  return `https://down-vn.img.susercontent.com/file/${cleaned.replace(/^\/+/, "").replace(/_tn$/, "")}`;
}

function extractVisibleProductGallery() {
  const urls = [];
  const seen = new Set();
  const imgs = document.querySelectorAll('img[src*="susercontent.com"], img[src*="shopee"]');
  for (const img of imgs) {
    const src = normalizeShopeeImageUrl(img.currentSrc || img.src || "");
    if (!src || seen.has(src)) continue;
    if (img.naturalWidth > 0 && img.naturalWidth < 160) continue;
    seen.add(src);
    urls.push(src);
    if (urls.length >= 12) break;
  }
  return urls;
}

async function fetchShopeeBuyerReviewMedia(shopId, itemId) {
  const reviewVideos = [];
  const reviewImages = [];
  const reviewComments = [];
  const seenV = new Set();
  const seenI = new Set();
  const seenC = new Set();
  if (!shopId || !itemId) {
    return { review_videos: reviewVideos, review_images: reviewImages, review_comments: reviewComments };
  }

  try {
    const ratingsUrl =
      `https://shopee.vn/api/v2/item/get_ratings?itemid=${encodeURIComponent(itemId)}` +
      `&shopid=${encodeURIComponent(shopId)}&filter=3&type=3&limit=15&offset=0`;
    const resp = await fetch(ratingsUrl, {
      method: "GET",
      credentials: "include",
      headers: { Accept: "application/json" },
    });
    if (resp.ok) {
      const json = await resp.json().catch(() => ({}));
      const ratings = (json && json.data && Array.isArray(json.data.ratings)) ? json.data.ratings : [];
      for (const r of ratings) {
        if (Array.isArray(r.videos)) {
          for (const v of r.videos) {
            let u = v && typeof v.url === "string" ? v.url.trim() : "";
            if (u.startsWith("//")) u = `https:${u}`;
            if (/^https?:\/\//i.test(u) && !seenV.has(u)) {
              seenV.add(u);
              reviewVideos.push(u);
            }
          }
        }
        if (Array.isArray(r.images)) {
          for (const img of r.images) {
            const u = normalizeShopeeImageUrl(img);
            if (u && !seenI.has(u)) {
              seenI.add(u);
              reviewImages.push(u);
            }
          }
        }
        const commentText = String(r.comment || "").replace(/\s+/g, " ").trim();
        const lc = commentText.toLowerCase();
        if (
          commentText.length >= 18 &&
          commentText.length <= 180 &&
          !lc.includes("nhận xu") &&
          !lc.includes("mang tính chất") &&
          !seenC.has(lc)
        ) {
          seenC.add(lc);
          reviewComments.push(commentText);
        }
      }
    }
  } catch {
    // Ignore CORS or network failures
  }

  return {
    review_videos: reviewVideos.slice(0, 8),
    review_images: reviewImages.slice(0, 10),
    review_comments: reviewComments.slice(0, 6),
  };
}

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (!message) return;
  if (message.type === "EXTRACT_SHOPEE_GALLERY") {
    sendResponse({ ok: true, images: extractVisibleProductGallery() });
    return;
  }
  if (message.type === "FETCH_PRODUCT_REVIEW_MEDIA") {
    fetchShopeeBuyerReviewMedia(message.shopId, message.itemId)
      .then((data) => sendResponse({ ok: true, ...data }))
      .catch(() => sendResponse({ ok: false, review_videos: [], review_images: [] }));
    return true;
  }
});

pingServiceWorker();
setInterval(pingServiceWorker, 2000);
