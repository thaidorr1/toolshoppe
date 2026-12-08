// Frontend logic for Shopee High-Commission Finder

const API_BASE = ""; // Always use same-origin relative paths (compatible with Cloudflare Tunnel HTTPS)
const SESSION_STORAGE_KEY = "shopee_aff_session_id";

function getOrCreateSessionId() {
  try {
    let sid = localStorage.getItem(SESSION_STORAGE_KEY);
    if (sid && /^[a-zA-Z0-9_-]{8,64}$/.test(sid)) {
      return sid;
    }
    if (window.crypto && typeof window.crypto.randomUUID === "function") {
      sid = window.crypto.randomUUID();
    } else {
      sid =
        "sess_" +
        Date.now().toString(36) +
        "_" +
        Math.random().toString(36).slice(2, 10) +
        Math.random().toString(36).slice(2, 10);
    }
    localStorage.setItem(SESSION_STORAGE_KEY, sid);
    return sid;
  } catch {
    return "default";
  }
}

const SESSION_ID = getOrCreateSessionId();

function apiFetch(path, options = {}) {
  const headers = new Headers(options.headers || {});
  headers.set("X-Session-ID", SESSION_ID);
  return fetch(`${API_BASE}${path}`, {
    ...options,
    headers,
  });
}

const state = {
  allProducts: [],
  visibleProducts: [],
  selectedImageFile: null,
  selectedImagePreviewUrl: null,
  mockMode: false,
  useOpenApi: false,
  hasOwnCookie: false,
  hasHostCookie: false,
  cookieStatus: "missing_cookie",
  shopeeLoggedIn: false,
  geminiConfigured: false,
  isSearching: false,
  isSavingCookies: false,
  hasSearched: false,
  lastSearchPayload: null,
  progressTimers: [],
};

// DOM Elements
const els = {
  btnShopeeLogin: document.getElementById("btn-shopee-login"),
  btnShopeeLoginIcon: document.getElementById("btn-shopee-login-icon"),
  btnShopeeLoginSpinner: document.getElementById("btn-shopee-login-spinner"),
  btnShopeeLoginLabel: document.getElementById("btn-shopee-login-label"),
  loginModal: document.getElementById("login-modal"),
  btnCloseLoginModal: document.getElementById("btn-close-login-modal"),
  sessionIdDisplay: document.getElementById("session-id-display"),
  cookieInput: document.getElementById("cookie-input"),
  btnSaveCookies: document.getElementById("btn-save-cookies"),
  btnSaveCookiesIcon: document.getElementById("btn-save-cookies-icon"),
  btnSaveCookiesSpinner: document.getElementById("btn-save-cookies-spinner"),
  btnSaveCookiesLabel: document.getElementById("btn-save-cookies-label"),
  badgeMockMode: document.getElementById("badge-mock-mode"),
  badgeGeminiStatus: document.getElementById("badge-gemini-status"),
  searchForm: document.getElementById("search-form"),
  dropzone: document.getElementById("dropzone"),
  searchInput: document.getElementById("search-input"),
  imageFileInput: document.getElementById("image-file-input"),
  btnPickImage: document.getElementById("btn-pick-image"),
  btnSearch: document.getElementById("btn-search"),
  btnSearchIcon: document.getElementById("btn-search-icon"),
  btnSearchSpinner: document.getElementById("btn-search-spinner"),
  btnSearchLabel: document.getElementById("btn-search-label"),
  imagePreviewContainer: document.getElementById("image-preview-container"),
  imagePreviewThumb: document.getElementById("image-preview-thumb"),
  imagePreviewName: document.getElementById("image-preview-name"),
  btnRemoveImage: document.getElementById("btn-remove-image"),
  toggleExpandKeywords: document.getElementById("toggle-expand-keywords"),
  subIdInput: document.getElementById("subid-input"),
  loadingProgressSection: document.getElementById("loading-progress-section"),
  progressHeadline: document.getElementById("progress-headline"),
  progressPercent: document.getElementById("progress-percent"),
  progressBarFill: document.getElementById("progress-bar-fill"),
  step1: document.getElementById("step-1"),
  step2: document.getElementById("step-2"),
  step3: document.getElementById("step-3"),
  errorBanner: document.getElementById("error-banner"),
  errorMessage: document.getElementById("error-message"),
  btnCloseError: document.getElementById("btn-close-error"),
  keywordsSection: document.getElementById("keywords-section"),
  extractedProductName: document.getElementById("extracted-product-name"),
  extractedSourceBadge: document.getElementById("extracted-source-badge"),
  searchSpeedBadge: document.getElementById("search-speed-badge"),
  btnForceRefresh: document.getElementById("btn-force-refresh"),
  keywordChips: document.getElementById("keyword-chips"),
  statsBar: document.getElementById("stats-bar"),
  statTotalProducts: document.getElementById("stat-total-products"),
  statMaxRate: document.getElementById("stat-max-rate"),
  statMaxCommission: document.getElementById("stat-max-commission"),
  filterSortBar: document.getElementById("filter-sort-bar"),
  filterMinCommission: document.getElementById("filter-min-commission"),
  filterMinSales: document.getElementById("filter-min-sales"),
  filterMallPreferred: document.getElementById("filter-mall-preferred"),
  sortBy: document.getElementById("sort-by"),
  resultsCountLabel: document.getElementById("results-count-label"),
  exportCategoryName: document.getElementById("export-category-name"),
  btnExportExcel: document.getElementById("btn-export-excel"),
  btnExportExcelIcon: document.getElementById("btn-export-excel-icon"),
  btnExportExcelSpinner: document.getElementById("btn-export-excel-spinner"),
  btnExportExcelLabel: document.getElementById("btn-export-excel-label"),
  btnResetFilters: document.getElementById("btn-reset-filters"),
  emptyState: document.getElementById("empty-state"),
  zeroResultsState: document.getElementById("zero-results-state"),
  btnRetrySearch: document.getElementById("btn-retry-search"),
  noMatchState: document.getElementById("no-match-state"),
  productsGrid: document.getElementById("products-grid"),
  toastContainer: document.getElementById("toast-container"),
};

function escapeHtml(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function formatVND(amount) {
  const num = Number(amount) || 0;
  return `${Math.round(num).toLocaleString("vi-VN")}đ`;
}

function formatSales(sales) {
  const num = Number(sales) || 0;
  if (num >= 1000) {
    const k = (num / 1000).toFixed(1).replace(/\.0$/, "");
    return `${k}k`;
  }
  return num.toLocaleString("vi-VN");
}

function refreshIcons() {
  if (window.lucide && typeof window.lucide.createIcons === "function") {
    window.lucide.createIcons();
  }
}

function showToast(message, type = "success", durationMs = 2800) {
  const toast = document.createElement("div");
  const isError = type === "error";
  toast.className = [
    "pointer-events-auto flex items-center gap-2 px-4 py-2.5 rounded-xl shadow-lg text-sm font-medium border transition-all duration-200 max-w-md",
    isError
      ? "bg-red-600 text-white border-red-700"
      : "bg-slate-900 text-white border-slate-800",
  ].join(" ");
  toast.innerHTML = `
    <i data-lucide="${isError ? "alert-circle" : "check-circle-2"}" class="w-4 h-4 ${
      isError ? "text-red-200" : "text-emerald-400"
    } shrink-0"></i>
    <span>${escapeHtml(message)}</span>
  `;
  els.toastContainer.appendChild(toast);
  refreshIcons();

  setTimeout(() => {
    toast.classList.add("opacity-0", "translate-y-2");
    setTimeout(() => toast.remove(), 220);
  }, durationMs);
}

function showError(msg) {
  els.errorMessage.textContent = msg;
  els.errorBanner.classList.remove("hidden");
}

function hideError() {
  els.errorBanner.classList.add("hidden");
  els.errorMessage.textContent = "";
}

function clearProgressTimers() {
  state.progressTimers.forEach((id) => clearTimeout(id));
  state.progressTimers = [];
}

function setProgressStep(stepNum, percent, headline) {
  els.progressHeadline.textContent = headline;
  els.progressPercent.textContent = `${percent}%`;
  els.progressBarFill.style.width = `${percent}%`;

  const stepEls = [els.step1, els.step2, els.step3];
  stepEls.forEach((el, idx) => {
    const num = idx + 1;
    if (num < stepNum) {
      el.className =
        "flex items-center gap-2 px-3 py-2 rounded-xl border border-emerald-200 bg-emerald-50 text-emerald-700 font-medium transition";
    } else if (num === stepNum) {
      el.className =
        "flex items-center gap-2 px-3 py-2 rounded-xl border border-shopee-200 bg-shopee-50 text-shopee-700 font-semibold transition";
    } else {
      el.className =
        "flex items-center gap-2 px-3 py-2 rounded-xl border border-slate-200 bg-slate-50 text-slate-400 font-medium transition";
    }
  });
}

function setLoading(loading) {
  state.isSearching = loading;
  els.btnSearch.disabled = loading;
  if (els.btnForceRefresh) els.btnForceRefresh.disabled = loading;
  els.btnSearchIcon.classList.toggle("hidden", loading);
  els.btnSearchSpinner.classList.toggle("hidden", !loading);
  els.btnSearchLabel.textContent = loading ? "Đang quét..." : "Tìm Hoa Hồng Cao";

  clearProgressTimers();

  if (loading) {
    els.emptyState.classList.add("hidden");
    if (els.zeroResultsState) els.zeroResultsState.classList.add("hidden");
    els.noMatchState.classList.add("hidden");
    els.productsGrid.classList.add("hidden");
    els.statsBar.classList.add("hidden");
    els.filterSortBar.classList.add("hidden");
    els.loadingProgressSection.classList.remove("hidden");

    setProgressStep(1, 22, "Đang phân tích AI và mở rộng từ khóa...");
    state.progressTimers.push(
      setTimeout(() => {
        setProgressStep(2, 60, "Đang quét song song 3 tab trên Shopee Affiliate...");
      }, 1600)
    );
    state.progressTimers.push(
      setTimeout(() => {
        setProgressStep(3, 88, "Đang lọc trùng và xếp hạng hoa hồng cao nhất...");
      }, 5200)
    );
  } else {
    els.loadingProgressSection.classList.add("hidden");
  }
}

function setSelectedImage(file) {
  if (!file || !file.type.startsWith("image/")) {
    showToast("Vui lòng chọn tệp hình ảnh hợp lệ.", "error");
    return;
  }

  clearSelectedImage();
  state.selectedImageFile = file;
  state.selectedImagePreviewUrl = URL.createObjectURL(file);
  els.imagePreviewThumb.src = state.selectedImagePreviewUrl;
  els.imagePreviewName.textContent = file.name || "Ảnh từ Clipboard";
  els.imagePreviewContainer.classList.remove("hidden");
}

function clearSelectedImage() {
  if (state.selectedImagePreviewUrl) {
    URL.revokeObjectURL(state.selectedImagePreviewUrl);
  }
  state.selectedImageFile = null;
  state.selectedImagePreviewUrl = null;
  els.imageFileInput.value = "";
  els.imagePreviewThumb.src = "";
  els.imagePreviewName.textContent = "";
  els.imagePreviewContainer.classList.add("hidden");
}

function getExportExcelButtonLabel() {
  if (state.hasOwnCookie || state.useOpenApi || state.mockMode) {
    return "Xuất Excel Top 6 (s.shopee.vn)";
  }
  return "Xuất Excel Top 6 (Link ngắn)";
}

function updateExportExcelButtonLabel() {
  if (els.btnExportExcelLabel && !els.btnExportExcel?.disabled) {
    els.btnExportExcelLabel.textContent = getExportExcelButtonLabel();
  }
}

async function fetchHealthStatus() {
  try {
    const res = await apiFetch("/api/health");
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();

    state.mockMode = Boolean(data.mock_mode);
    state.useOpenApi = Boolean(data.use_open_api);
    state.hasOwnCookie = Boolean(data.has_own_cookie);
    state.hasHostCookie = Boolean(data.has_host_cookie);
    state.cookieStatus = data.cookie_status || (state.hasOwnCookie ? "own_cookie" : state.hasHostCookie ? "host_fallback" : "missing_cookie");
    state.shopeeLoggedIn = state.hasOwnCookie;
    state.geminiConfigured = Boolean(data.gemini_configured);

    if (state.mockMode) {
      els.badgeMockMode.className =
        "inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-xs font-medium bg-amber-50 text-amber-800 border border-amber-200";
      els.badgeMockMode.textContent = "🟡 Chế độ Mock Data";
      els.btnShopeeLogin.classList.add("hidden");
    } else if (state.useOpenApi) {
      els.badgeMockMode.className =
        "inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-xs font-medium bg-emerald-50 text-emerald-800 border border-emerald-200";
      els.badgeMockMode.textContent = "🟢 Shopee Open API Live";
      els.btnShopeeLogin.classList.add("hidden");
    } else {
      els.btnShopeeLogin.classList.remove("hidden");
      if (state.cookieStatus === "own_cookie") {
        els.badgeMockMode.className =
          "inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-xs font-medium bg-emerald-50 text-emerald-800 border border-emerald-200";
        els.badgeMockMode.textContent = "🟢 Đã Nạp Cookie Riêng";
        els.btnShopeeLogin.className =
          "inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full text-xs font-semibold bg-white hover:bg-slate-50 text-slate-700 border border-slate-200 shadow-2xs transition disabled:opacity-60 disabled:cursor-not-allowed";
        els.btnShopeeLoginLabel.textContent = "Cài đặt Cookie";
      } else if (state.cookieStatus === "host_fallback") {
        els.badgeMockMode.className =
          "inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-xs font-medium bg-emerald-50 text-emerald-800 border border-emerald-200";
        els.badgeMockMode.textContent = "🟢 Sẵn Sàng Tìm Kiếm (Dùng Phiên Máy Chủ)";
        els.btnShopeeLogin.className =
          "inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full text-xs font-semibold bg-gradient-to-r from-orange-500 to-red-600 hover:from-orange-600 hover:to-red-700 text-white shadow-xs transition disabled:opacity-60 disabled:cursor-not-allowed";
        els.btnShopeeLoginLabel.textContent = "Cài đặt Cookie";
      } else {
        els.badgeMockMode.className =
          "inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-xs font-medium bg-orange-50 text-orange-800 border border-orange-200";
        els.badgeMockMode.textContent = "🟠 Chưa Nạp Cookie Máy Chủ";
        els.btnShopeeLogin.className =
          "inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full text-xs font-semibold bg-gradient-to-r from-orange-500 to-red-600 hover:from-orange-600 hover:to-red-700 text-white shadow-xs transition disabled:opacity-60 disabled:cursor-not-allowed";
        els.btnShopeeLoginLabel.textContent = "Cài đặt Cookie";
      }
    }

    updateExportExcelButtonLabel();

    if (state.geminiConfigured) {
      els.badgeGeminiStatus.className =
        "inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-xs font-medium bg-emerald-50 text-emerald-800 border border-emerald-200";
      els.badgeGeminiStatus.textContent = "🟢 Gemini AI Ready";
    } else {
      els.badgeGeminiStatus.className =
        "inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-xs font-medium bg-red-50 text-red-700 border border-red-200";
      els.badgeGeminiStatus.textContent = "🔴 Thiếu GEMINI_API_KEY";
    }
  } catch (err) {
    els.badgeMockMode.className =
      "inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-xs font-medium bg-red-50 text-red-700 border border-red-200";
    els.badgeMockMode.textContent = "🔴 Lỗi kết nối Server";
    els.badgeGeminiStatus.textContent = "⚪ Không xác định";
  }
}

function openLoginModal() {
  if (els.sessionIdDisplay) {
    els.sessionIdDisplay.textContent = SESSION_ID.slice(0, 12);
  }
  if (els.loginModal) {
    els.loginModal.classList.remove("hidden");
    refreshIcons();
  }
}

function closeLoginModal() {
  if (els.loginModal) {
    els.loginModal.classList.add("hidden");
  }
}

async function handleSaveCookies() {
  if (state.isSavingCookies) return;
  const rawCookies = (els.cookieInput && els.cookieInput.value ? els.cookieInput.value : "").trim();
  if (!rawCookies) {
    showToast("Vui lòng dán chuỗi Cookie hoặc JSON Cookie trước khi lưu.", "error");
    return;
  }

  state.isSavingCookies = true;
  if (els.btnSaveCookies) els.btnSaveCookies.disabled = true;
  if (els.btnSaveCookiesIcon) els.btnSaveCookiesIcon.classList.add("hidden");
  if (els.btnSaveCookiesSpinner) els.btnSaveCookiesSpinner.classList.remove("hidden");
  if (els.btnSaveCookiesLabel) els.btnSaveCookiesLabel.textContent = "Đang nạp & kiểm tra Cookie...";

  try {
    const res = await apiFetch("/api/session/cookies", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ cookies: rawCookies }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(data.detail || `Nạp Cookie thất bại (HTTP ${res.status})`);
    }

    if (data.shopee_logged_in) {
      showToast(data.message || "Đã đăng nhập Shopee Affiliate thành công cho phiên của bạn!", "success", 5500);
      if (els.cookieInput) els.cookieInput.value = "";
      hideError();
      closeLoginModal();
    } else {
      showToast(data.message || "Cookie chưa hợp lệ hoặc đã hết hạn.", "error", 6500);
    }
  } catch (err) {
    showError(err.message || "Không thể nạp Cookie vào phiên trình duyệt.");
    showToast(err.message || "Nạp Cookie thất bại.", "error", 5000);
  } finally {
    state.isSavingCookies = false;
    if (els.btnSaveCookies) els.btnSaveCookies.disabled = false;
    if (els.btnSaveCookiesIcon) els.btnSaveCookiesIcon.classList.remove("hidden");
    if (els.btnSaveCookiesSpinner) els.btnSaveCookiesSpinner.classList.add("hidden");
    if (els.btnSaveCookiesLabel) els.btnSaveCookiesLabel.textContent = "Kiểm tra & Lưu Cookie";
    await fetchHealthStatus();
  }
}

function renderExtractedKeywords(info, meta = {}) {
  if (!info) {
    els.keywordsSection.classList.add("hidden");
    return;
  }

  els.extractedProductName.textContent = info.product_name || info.main_keyword || "";
  if (els.exportCategoryName) {
    els.exportCategoryName.value = info.product_name || info.main_keyword || "";
  }

  const sourceLabels = {
    image: "Nguồn: Phân tích hình ảnh",
    url_title: "Nguồn: Tiêu đề từ URL",
    url_image: "Nguồn: Ảnh og:image từ URL",
    text: "Nguồn: Tên sản phẩm",
  };
  els.extractedSourceBadge.textContent = sourceLabels[info.source] || "";

  if (typeof meta.elapsed_ms === "number") {
    const secs = (meta.elapsed_ms / 1000).toFixed(2);
    els.searchSpeedBadge.classList.remove("hidden");
    if (meta.from_cache) {
      els.searchSpeedBadge.className =
        "inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-[11px] font-semibold bg-emerald-50 text-emerald-700 border border-emerald-200";
      els.searchSpeedBadge.textContent = `⚡ Cache tức thì (${secs}s)`;
    } else {
      els.searchSpeedBadge.className =
        "inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-[11px] font-medium bg-blue-50 text-blue-700 border border-blue-200";
      els.searchSpeedBadge.textContent = `⏱ Quét mới (${secs}s)`;
    }
  } else {
    els.searchSpeedBadge.classList.add("hidden");
  }

  const chips = [];
  if (info.main_keyword) {
    chips.push(`
      <span class="inline-flex items-center gap-1 px-3 py-1 rounded-full text-xs font-semibold bg-shopee-50 text-shopee-600 border border-shopee-200">
        <i data-lucide="star" class="w-3 h-3"></i>
        ${escapeHtml(info.main_keyword)}
      </span>
    `);
  }

  const alts = Array.isArray(info.alternative_keywords) ? info.alternative_keywords : [];
  for (const kw of alts) {
    if (!kw || kw.toLowerCase() === (info.main_keyword || "").toLowerCase()) continue;
    chips.push(`
      <span class="inline-flex items-center px-3 py-1 rounded-full text-xs font-medium bg-slate-100 text-slate-700 border border-slate-200">
        ${escapeHtml(kw)}
      </span>
    `);
  }

  els.keywordChips.innerHTML = chips.join("");
  els.keywordsSection.classList.remove("hidden");
  refreshIcons();
}

function toCleanShopeeProductUrl(item) {
  const rawLink = String(item.offerLink || "").trim();
  const prodMatch = rawLink.match(/\/product\/(\d+)\/(\d+)/);
  if (prodMatch) {
    return `https://shopee.vn/product/${prodMatch[1]}/${prodMatch[2]}`;
  }
  const dashMatch = rawLink.match(/-i\.(\d+)\.(\d+)/);
  if (dashMatch) {
    return `https://shopee.vn/product/${dashMatch[1]}/${dashMatch[2]}`;
  }
  const shopId = String(item.shopId || item.shop_id || "").trim();
  const itemId = String(item.itemId || item.item_id || "").trim();
  if (/^\d+$/.test(shopId) && /^\d+$/.test(itemId)) {
    return `https://shopee.vn/product/${shopId}/${itemId}`;
  }
  if (/^https?:\/\/(www\.)?shopee\.vn\//i.test(rawLink)) {
    return rawLink.split("?")[0];
  }
  if (item.productName) {
    return `https://shopee.vn/search?keyword=${encodeURIComponent(String(item.productName).trim())}`;
  }
  return rawLink || "#";
}

function getSourceBadgeHtml(sourceType) {
  if (sourceType === "shopee_main") {
    return `<span class="inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-[10px] font-semibold bg-blue-50 text-blue-700 border border-blue-200">🛒 Sàn Shopee (~3%)</span>`;
  }
  return `<span class="inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-[10px] font-bold bg-orange-50 text-shopee-600 border border-orange-200">🔥 Hoa hồng Xtra</span>`;
}

function getShopTypeBadgeHtml(shopType) {
  const normalized = String(shopType || "").toLowerCase();
  if (normalized.includes("mall")) {
    return `<span class="px-2 py-0.5 rounded-md text-[11px] font-bold bg-red-600 text-white shadow-xs">Mall</span>`;
  }
  if (normalized.includes("yêu thích")) {
    return `<span class="px-2 py-0.5 rounded-md text-[11px] font-semibold bg-shopee-500 text-white shadow-xs">${escapeHtml(shopType)}</span>`;
  }
  return `<span class="px-2 py-0.5 rounded-md text-[11px] font-medium bg-slate-900/75 text-white backdrop-blur-xs">${escapeHtml(shopType || "Shop thường")}</span>`;
}

function getFilteredAndSortedProducts() {
  const minCommission = Number(els.filterMinCommission.value) || 0;
  const minSales = Number(els.filterMinSales.value) || 0;
  const mallOrPreferredOnly = els.filterMallPreferred.checked;
  const sortMode = els.sortBy.value;

  const filtered = state.allProducts.filter((item) => {
    if ((Number(item.commissionRate) || 0) < minCommission) return false;
    if ((Number(item.sales) || 0) < minSales) return false;
    if (mallOrPreferredOnly) {
      const st = String(item.shopType || "").toLowerCase();
      if (!st.includes("mall") && !st.includes("yêu thích")) return false;
    }
    return true;
  });

  if (sortMode !== "default") {
    filtered.sort((a, b) => {
      switch (sortMode) {
        case "estimated_commission_desc":
          return (b.estimated_commission || 0) - (a.estimated_commission || 0);
        case "sales_desc":
          return (b.sales || 0) - (a.sales || 0);
        case "price_asc":
          return (a.priceMin || 0) - (b.priceMin || 0);
        case "commission_rate_desc":
        default:
          return (
            (b.commissionRate || 0) - (a.commissionRate || 0) ||
            (b.estimated_commission || 0) - (a.estimated_commission || 0)
          );
      }
    });
  }

  return filtered;
}

function updateStatsBar(products) {
  if (!products.length) {
    els.statsBar.classList.add("hidden");
    return;
  }

  let maxRate = 0;
  let maxEstCommission = 0;
  for (const item of products) {
    const rate = Number(item.commissionRate) || 0;
    const est = Number(item.estimated_commission) || 0;
    if (rate > maxRate) maxRate = rate;
    if (est > maxEstCommission) maxEstCommission = est;
  }

  els.statTotalProducts.textContent = products.length.toLocaleString("vi-VN");
  els.statMaxRate.textContent = `${maxRate}%`;
  els.statMaxCommission.textContent = formatVND(maxEstCommission);
  els.statsBar.classList.remove("hidden");
}

function renderProducts() {
  if (!state.allProducts.length) {
    els.productsGrid.classList.add("hidden");
    els.noMatchState.classList.add("hidden");
    els.filterSortBar.classList.add("hidden");
    els.statsBar.classList.add("hidden");
    state.visibleProducts = [];

    if (state.hasSearched) {
      els.emptyState.classList.add("hidden");
      if (els.zeroResultsState) {
        els.zeroResultsState.classList.remove("hidden");
      }
      refreshIcons();
    } else {
      if (els.zeroResultsState) els.zeroResultsState.classList.add("hidden");
      els.emptyState.classList.remove("hidden");
    }
    return;
  }

  els.emptyState.classList.add("hidden");
  if (els.zeroResultsState) els.zeroResultsState.classList.add("hidden");
  els.filterSortBar.classList.remove("hidden");

  const visibleProducts = getFilteredAndSortedProducts();
  state.visibleProducts = visibleProducts;
  updateStatsBar(visibleProducts.length ? visibleProducts : state.allProducts);
  els.resultsCountLabel.textContent = `Đang hiển thị ${visibleProducts.length} / ${state.allProducts.length} sản phẩm`;

  if (!visibleProducts.length) {
    els.productsGrid.classList.add("hidden");
    els.noMatchState.classList.remove("hidden");
    refreshIcons();
    return;
  }

  els.noMatchState.classList.add("hidden");
  els.productsGrid.classList.remove("hidden");

  els.productsGrid.innerHTML = visibleProducts
    .map((item) => {
      const priceText =
        item.priceMax && item.priceMax > item.priceMin
          ? `${formatVND(item.priceMin)} - ${formatVND(item.priceMax)}`
          : formatVND(item.priceMin);

      const safeOfferUrl = escapeHtml(item.offerLink || "#");
      const cleanOriginUrl = toCleanShopeeProductUrl(item);
      const safeOriginUrl = escapeHtml(cleanOriginUrl);

      return `
        <article class="group bg-white rounded-2xl border border-slate-200/90 shadow-xs hover:shadow-lg hover:-translate-y-0.5 hover:border-shopee-200 transition-all duration-200 flex flex-col overflow-hidden">
          <!-- Thumbnail & Floating Badges -->
          <div class="relative aspect-square bg-slate-100 overflow-hidden">
            <img
              src="${escapeHtml(item.imageUrl)}"
              alt="${escapeHtml(item.productName)}"
              loading="lazy"
              class="w-full h-full object-cover group-hover:scale-105 transition-transform duration-300"
            />
            <!-- Shop Type Badge (Top Left) -->
            <div class="absolute top-2.5 left-2.5 flex flex-wrap gap-1">
              ${getShopTypeBadgeHtml(item.shopType)}
            </div>

            <!-- Prominent Total Commission Gradient Badge (Top Right) -->
            <div class="absolute top-2.5 right-2.5 px-2.5 py-1 rounded-xl bg-gradient-to-r from-orange-500 to-red-600 text-white text-xs font-extrabold shadow-md flex items-center gap-1">
              <i data-lucide="flame" class="w-3.5 h-3.5"></i>
              <span>${escapeHtml(item.commissionRate)}%</span>
            </div>

            <!-- Matched Keyword Chip (Bottom) -->
            ${
              item.matched_keyword
                ? `<span class="absolute bottom-2 left-2 right-2 truncate px-2.5 py-1 rounded-lg bg-white/92 backdrop-blur-xs text-[11px] font-medium text-slate-700 border border-slate-200/80 shadow-2xs">
                    Khớp: ${escapeHtml(item.matched_keyword)}
                  </span>`
                : ""
            }
          </div>

          <!-- Card Body -->
          <div class="p-4 flex-1 flex flex-col justify-between gap-3">
            <div class="space-y-2">
              <div class="flex items-center justify-between gap-1.5">
                ${getSourceBadgeHtml(item.sourceType)}
                <span class="text-[11px] text-slate-500 font-medium">Đã bán ${escapeHtml(formatSales(item.sales))}</span>
              </div>

              <h3 class="text-sm font-semibold text-slate-900 line-clamp-2 min-h-[2.5rem] leading-snug" title="${escapeHtml(item.productName)}">
                ${escapeHtml(item.productName)}
              </h3>

              <div class="flex items-baseline justify-between gap-2">
                <span class="text-base font-bold text-slate-900">${escapeHtml(priceText)}</span>
              </div>

              <div class="flex items-center justify-between gap-2 text-xs text-slate-500">
                <p class="truncate flex items-center gap-1" title="${escapeHtml(item.shopName)}">
                  <i data-lucide="store" class="w-3.5 h-3.5 text-slate-400 shrink-0"></i>
                  <span class="truncate">${escapeHtml(item.shopName || "Shopee Seller")}</span>
                </p>
                ${
                  Number(item.ratingStar) > 0
                    ? `<span class="inline-flex items-center gap-0.5 shrink-0">
                        <i data-lucide="star" class="w-3.5 h-3.5 text-amber-400 fill-amber-400"></i>
                        <strong class="text-slate-700">${escapeHtml(item.ratingStar)}</strong>
                      </span>`
                    : ""
                }
              </div>
            </div>

            <!-- Commission Highlight Box -->
            <div class="rounded-xl bg-gradient-to-br from-emerald-50 via-white to-orange-50/70 border border-emerald-200/80 p-3 space-y-1.5">
              <div class="flex items-center justify-between text-[11px] text-slate-600">
                <span>Shopee: <strong class="text-slate-800">${escapeHtml(item.shopeeCommissionRate)}%</strong></span>
                <span class="text-slate-300">|</span>
                <span>Xtra: <strong class="text-shopee-600">${escapeHtml(item.sellerCommissionRate)}%</strong></span>
              </div>
              <div class="pt-1.5 border-t border-emerald-200/60 flex items-baseline justify-between gap-1">
                <span class="text-[11px] text-emerald-800 font-medium">Thực nhận/đơn:</span>
                <span class="text-base font-extrabold text-emerald-700">~${escapeHtml(formatVND(item.estimated_commission))}</span>
              </div>
            </div>

            <!-- Quick Action Buttons -->
            <div class="space-y-2 pt-0.5">
              <button
                type="button"
                class="btn-copy-origin w-full inline-flex items-center justify-center gap-1.5 px-3 py-2.5 rounded-xl bg-gradient-to-r from-orange-500 to-red-600 hover:from-orange-600 hover:to-red-700 text-white text-xs font-bold transition shadow-2xs"
                data-origin-url="${safeOriginUrl}"
              >
                <i data-lucide="link-2" class="w-3.5 h-3.5"></i>
                <span>Copy Link gốc</span>
              </button>
              <p class="text-[10.5px] leading-snug text-slate-500 text-center">
                Dán vào app Shopee Affiliate để tạo link hoa hồng nếu chưa nạp Cookie
              </p>

              <div class="grid grid-cols-2 gap-2">
                <button
                  type="button"
                  class="btn-copy-aff inline-flex items-center justify-center gap-1.5 px-3 py-2 rounded-xl bg-slate-900 hover:bg-shopee-500 text-white text-xs font-semibold transition shadow-2xs"
                  data-offer-link="${safeOfferUrl}"
                  data-item-id="${escapeHtml(item.itemId)}"
                >
                  <i data-lucide="copy" class="w-3.5 h-3.5"></i>
                  <span>Copy Link Aff</span>
                </button>

                <a
                  href="${safeOriginUrl}"
                  target="_blank"
                  rel="noopener noreferrer"
                  class="inline-flex items-center justify-center gap-1.5 px-3 py-2 rounded-xl bg-slate-100 hover:bg-orange-50 text-slate-700 hover:text-shopee-600 border border-slate-200 hover:border-shopee-200 text-xs font-semibold transition"
                >
                  <i data-lucide="external-link" class="w-3.5 h-3.5"></i>
                  <span>Xem Shopee</span>
                </a>
              </div>
            </div>
          </div>
        </article>
      `;
    })
    .join("");

  refreshIcons();
}

async function exportTop6ToExcel() {
  const rows = state.visibleProducts.length ? state.visibleProducts : state.allProducts;
  if (!rows.length) {
    showToast("Chưa có dữ liệu sản phẩm để xuất Excel.", "error");
    return;
  }

  const groupName =
    (els.exportCategoryName && els.exportCategoryName.value.trim()) ||
    els.extractedProductName.textContent.trim() ||
    els.searchInput.value.trim() ||
    "Sản phẩm Shopee";
  const subId = els.subIdInput.value.trim();
  const hasShortlinkMode = state.hasOwnCookie || state.useOpenApi || state.mockMode;

  els.btnExportExcel.disabled = true;
  els.btnExportExcelIcon.classList.add("hidden");
  els.btnExportExcelSpinner.classList.remove("hidden");
  els.btnExportExcelLabel.textContent = hasShortlinkMode
    ? "Đang lấy link s.shopee.vn & tạo Excel..."
    : "Đang xuất Excel Top 6...";

  try {
    const res = await apiFetch("/api/export-excel", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        group_name: groupName,
        category_name: groupName,
        products: rows,
        top_n: 6,
        sub_id: subId,
      }),
    });

    if (!res.ok) {
      const errData = await res.json().catch(() => ({}));
      throw new Error(errData.detail || `Xuất Excel thất bại (HTTP ${res.status})`);
    }

    const blob = await res.blob();
    const disposition = res.headers.get("content-disposition") || "";
    const match = disposition.match(/filename="?([^"]+)"?/i);
    const filename = match ? match[1] : `shopee-top6-links.xlsx`;

    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = filename;
    document.body.appendChild(link);
    link.click();
    link.remove();
    URL.revokeObjectURL(url);

    if (hasShortlinkMode) {
      showToast(`Đã tải xuống file ${filename} (Top 6 link s.shopee.vn)!`);
    } else {
      showToast(
        "Đã xuất Excel Top 6 (hoa hồng cao → thấp). Nạp Cookie riêng nếu muốn tự đổi sang link s.shopee.vn.",
        "success",
        5500
      );
    }
  } catch (err) {
    showError(err.message || "Không thể xuất file Excel Top 6 Link.");
    showToast(err.message || "Xuất Excel thất bại.", "error");
  } finally {
    els.btnExportExcel.disabled = false;
    els.btnExportExcelIcon.classList.remove("hidden");
    els.btnExportExcelSpinner.classList.add("hidden");
    els.btnExportExcelLabel.textContent = getExportExcelButtonLabel();
  }
}

async function copyToClipboard(text) {
  if (navigator.clipboard && window.isSecureContext) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // Fallback below
    }
  }
  const textarea = document.createElement("textarea");
  textarea.value = text;
  textarea.style.position = "fixed";
  textarea.style.opacity = "0";
  document.body.appendChild(textarea);
  textarea.focus();
  textarea.select();
  let ok = false;
  try {
    ok = document.execCommand("copy");
  } catch {
    ok = false;
  }
  textarea.remove();
  return ok;
}

async function handleCopyOriginLink(button) {
  const originUrl = button.dataset.originUrl || "";
  if (!originUrl || originUrl === "#") {
    showToast("Sản phẩm không có đường link gốc Shopee.", "error");
    return;
  }

  const originalHtml = button.innerHTML;
  button.disabled = true;
  try {
    await copyToClipboard(originUrl);
    button.classList.remove("from-orange-500", "to-red-600", "hover:from-orange-600", "hover:to-red-700");
    button.classList.add("bg-emerald-600");
    button.innerHTML = `<i data-lucide="check" class="w-3.5 h-3.5"></i><span>Đã copy Link gốc!</span>`;
    refreshIcons();
    showToast("Đã copy Link gốc Shopee! Dán vào app Shopee Affiliate để tạo link hoa hồng.", "success", 4000);

    setTimeout(() => {
      button.classList.remove("bg-emerald-600");
      button.classList.add("from-orange-500", "to-red-600", "hover:from-orange-600", "hover:to-red-700");
      button.innerHTML = originalHtml;
      button.disabled = false;
      refreshIcons();
    }, 2000);
  } catch (err) {
    button.innerHTML = originalHtml;
    button.disabled = false;
    refreshIcons();
    showToast(err.message || "Không thể copy Link gốc.", "error");
  }
}

async function handleCopyAffiliateLink(button) {
  const originUrl = button.dataset.offerLink || "";
  if (!originUrl || originUrl === "#") {
    showToast("Sản phẩm không có đường link Affiliate.", "error");
    return;
  }

  const subId = els.subIdInput.value.trim();
  const originalHtml = button.innerHTML;
  button.disabled = true;

  try {
    let linkToCopy = originUrl;
    if (subId) {
      button.innerHTML = `
        <span class="w-3.5 h-3.5 border-2 border-white/40 border-t-white rounded-full animate-spin"></span>
        <span>Đang tạo...</span>
      `;
      const res = await apiFetch("/api/short-link", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ origin_url: originUrl, sub_id: subId }),
      });
      const data = await res.json();
      if (!res.ok) {
        throw new Error(data.detail || `Lỗi tạo link (HTTP ${res.status})`);
      }
      linkToCopy = data.short_link || originUrl;
    }

    await copyToClipboard(linkToCopy);

    button.classList.remove("bg-slate-900", "hover:bg-shopee-500");
    button.classList.add("bg-emerald-600");
    button.innerHTML = `<i data-lucide="check" class="w-3.5 h-3.5"></i><span>Đã copy!</span>`;
    refreshIcons();

    showToast(
      subId
        ? `Đã copy link Affiliate kèm SubID "${subId}"!`
        : "Đã copy link Affiliate vào Clipboard!"
    );

    setTimeout(() => {
      button.classList.remove("bg-emerald-600");
      button.classList.add("bg-slate-900", "hover:bg-shopee-500");
      button.innerHTML = originalHtml;
      button.disabled = false;
      refreshIcons();
    }, 2000);
  } catch (err) {
    button.innerHTML = originalHtml;
    button.disabled = false;
    refreshIcons();
    showToast(err.message || "Không thể copy link Affiliate.", "error");
  }
}

async function executeSearch({ forceRefresh = false } = {}) {
  if (state.isSearching) return;

  hideError();

  const textValue = els.searchInput.value.trim();
  const hasImage = Boolean(state.selectedImageFile);

  if (!textValue && !hasImage) {
    showError("Vui lòng nhập tên sản phẩm, dán link URL hoặc chọn/dán một hình ảnh.");
    return;
  }

  const formData = new FormData();
  formData.append("expand_keywords", els.toggleExpandKeywords.checked ? "true" : "false");
  formData.append("force_refresh", forceRefresh ? "true" : "false");

  if (hasImage) {
    formData.append("image", state.selectedImageFile);
  }

  if (textValue) {
    if (/^https?:\/\//i.test(textValue)) {
      formData.append("url", textValue);
    } else {
      formData.append("product_name", textValue);
    }
  }

  state.lastSearchPayload = { textValue, hasImage };
  setLoading(true);

  try {
    const res = await apiFetch("/api/search", {
      method: "POST",
      body: formData,
    });

    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(data.detail || `Tìm kiếm thất bại (HTTP ${res.status})`);
    }

    setProgressStep(3, 100, "Hoàn tất xếp hạng hoa hồng!");
    state.hasSearched = true;
    state.allProducts = Array.isArray(data.products) ? data.products : [];
    renderExtractedKeywords(data.extracted_info, {
      from_cache: data.from_cache,
      elapsed_ms: data.elapsed_ms,
    });
    renderProducts();

    if (state.allProducts.length > 0) {
      const suffix = data.from_cache ? " (từ bộ nhớ đệm)" : "";
      showToast(`Tìm thấy ${state.allProducts.length} sản phẩm hoa hồng cao${suffix}!`);
    } else {
      showToast("Không tìm thấy sản phẩm khớp từ khóa. Hãy thử từ khóa ngắn hơn!", "error");
    }
  } catch (err) {
    showError(err.message || "Đã xảy ra lỗi khi tìm kiếm sản phẩm.");
    renderProducts();
  } finally {
    setLoading(false);
  }
}

function handleSearchSubmit(event) {
  event.preventDefault();
  executeSearch({ forceRefresh: false });
}

function bindEvents() {
  if (els.btnShopeeLogin) {
    els.btnShopeeLogin.addEventListener("click", openLoginModal);
  }
  if (els.btnCloseLoginModal) {
    els.btnCloseLoginModal.addEventListener("click", closeLoginModal);
  }
  if (els.loginModal) {
    els.loginModal.addEventListener("click", (e) => {
      if (e.target === els.loginModal) closeLoginModal();
    });
  }
  if (els.btnSaveCookies) {
    els.btnSaveCookies.addEventListener("click", handleSaveCookies);
  }
  els.searchForm.addEventListener("submit", handleSearchSubmit);

  if (els.btnForceRefresh) {
    els.btnForceRefresh.addEventListener("click", () => {
      executeSearch({ forceRefresh: true });
    });
  }

  if (els.btnRetrySearch) {
    els.btnRetrySearch.addEventListener("click", () => {
      executeSearch({ forceRefresh: true });
    });
  }

  if (els.btnExportExcel) {
    els.btnExportExcel.addEventListener("click", exportTop6ToExcel);
  }

  els.btnPickImage.addEventListener("click", () => {
    els.imageFileInput.click();
  });

  els.imageFileInput.addEventListener("change", (e) => {
    const file = e.target.files && e.target.files[0];
    if (file) setSelectedImage(file);
  });

  els.btnRemoveImage.addEventListener("click", clearSelectedImage);
  els.btnCloseError.addEventListener("click", hideError);

  // Global Ctrl+V image paste
  window.addEventListener("paste", (e) => {
    const items = e.clipboardData && e.clipboardData.items;
    if (!items) return;
    for (const item of items) {
      if (item.type && item.type.startsWith("image/")) {
        const file = item.getAsFile();
        if (file) {
          setSelectedImage(file);
          showToast("Đã nhận ảnh từ Clipboard!");
          break;
        }
      }
    }
  });

  // Drag & Drop image on dropzone
  ["dragenter", "dragover"].forEach((evtName) => {
    els.dropzone.addEventListener(evtName, (e) => {
      e.preventDefault();
      e.stopPropagation();
      els.dropzone.classList.add("drop-active");
    });
  });

  ["dragleave", "drop"].forEach((evtName) => {
    els.dropzone.addEventListener(evtName, (e) => {
      e.preventDefault();
      e.stopPropagation();
      els.dropzone.classList.remove("drop-active");
    });
  });

  els.dropzone.addEventListener("drop", (e) => {
    const files = e.dataTransfer && e.dataTransfer.files;
    if (files && files.length > 0) {
      setSelectedImage(files[0]);
      showToast("Đã tải ảnh lên khung tìm kiếm!");
    }
  });

  // Instant client-side filter & sort
  [
    els.filterMinCommission,
    els.filterMinSales,
    els.filterMallPreferred,
    els.sortBy,
  ].forEach((control) => {
    control.addEventListener("change", renderProducts);
  });

  els.btnResetFilters.addEventListener("click", () => {
    els.filterMinCommission.value = "0";
    els.filterMinSales.value = "0";
    els.filterMallPreferred.checked = false;
    els.sortBy.value = "default";
    renderProducts();
  });

  // Event delegation for Copy Link gốc & Copy Link Aff buttons
  els.productsGrid.addEventListener("click", (e) => {
    const originBtn = e.target.closest(".btn-copy-origin");
    if (originBtn) {
      handleCopyOriginLink(originBtn);
      return;
    }
    const affBtn = e.target.closest(".btn-copy-aff");
    if (affBtn) {
      handleCopyAffiliateLink(affBtn);
    }
  });

  // Quick sample buttons in empty state
  document.querySelectorAll(".quick-sample").forEach((btn) => {
    btn.addEventListener("click", () => {
      els.searchInput.value = btn.textContent.trim();
      els.searchInput.focus();
    });
  });
}

document.addEventListener("DOMContentLoaded", () => {
  refreshIcons();
  bindEvents();
  fetchHealthStatus();
});
