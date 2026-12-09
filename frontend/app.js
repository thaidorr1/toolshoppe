// Frontend logic for Shopee High-Commission Finder (Multi-Search + Persistent Cart + Grouped Excel Export)

const API_BASE =
  window.location.protocol === "file:" ? "http://127.0.0.1:8000" : "";
const SESSION_STORAGE_KEY = "shopee_aff_session_id";
const BRIDGE_TOKEN_STORAGE_KEY = "shopee_aff_bridge_token_v1";
const PRODUCT_CART_STORAGE_KEY = "shopee_aff_product_cart_v1";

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

function getOrCreateBridgeToken() {
  try {
    let token = localStorage.getItem(BRIDGE_TOKEN_STORAGE_KEY);
    if (token && /^[a-zA-Z0-9_-]{6,64}$/.test(token)) {
      return token;
    }
    const chars = "abcdefghijklmnopqrstuvwxyz0123456789";
    let suffix = "";
    if (window.crypto && typeof window.crypto.getRandomValues === "function") {
      const buf = new Uint8Array(8);
      window.crypto.getRandomValues(buf);
      for (let i = 0; i < buf.length; i++) {
        suffix += chars[buf[i] % chars.length];
      }
    } else {
      suffix = Math.random().toString(36).slice(2, 10);
    }
    token = `user_${suffix}`;
    localStorage.setItem(BRIDGE_TOKEN_STORAGE_KEY, token);
    return token;
  } catch {
    return "default";
  }
}

const SESSION_ID = getOrCreateSessionId();
const BRIDGE_TOKEN = getOrCreateBridgeToken();

function getBridgeSessionToken() {
  return BRIDGE_TOKEN || getOrCreateBridgeToken();
}

function apiFetch(path, options = {}) {
  const headers = new Headers(options.headers || {});
  headers.set("X-Session-ID", SESSION_ID);
  headers.set("X-Bridge-Token", getBridgeSessionToken());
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
  isExporting: false,
  isExportingCart: false,
  hasSearched: false,
  currentPage: 1,
  pageSize: 24,
  lastSearchPayload: null,
  progressTimers: [],
  productCart: [],
  bridgeStatus: { connected: false },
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
  tabBtnBridge: document.getElementById("tab-btn-bridge"),
  tabBtnCookie: document.getElementById("tab-btn-cookie"),
  tabPanelBridge: document.getElementById("tab-panel-bridge"),
  tabPanelCookie: document.getElementById("tab-panel-cookie"),
  modalBridgeStatusPill: document.getElementById("modal-bridge-status-pill"),
  btnRefreshBridgeStatus: document.getElementById("btn-refresh-bridge-status"),
  bridgeTokenInput: document.getElementById("bridge-token-input"),
  btnCopyBridgeToken: document.getElementById("btn-copy-bridge-token"),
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
  toggleStrictMatch: document.getElementById("toggle-strict-match"),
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
  filterMallPreferred: document.getElementById("filter-mall-preferred"),
  filterQuickSearch: document.getElementById("filter-quick-search"),
  resultsCountLabel: document.getElementById("results-count-label"),
  btnOpenCartToolbar: document.getElementById("btn-open-cart-toolbar"),
  toolbarCartBadge: document.getElementById("toolbar-cart-badge"),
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
  paginationBar: document.getElementById("pagination-bar"),
  paginationInfo: document.getElementById("pagination-info"),
  paginationControls: document.getElementById("pagination-controls"),
  exportModal: document.getElementById("export-modal"),
  btnCloseExportModal: document.getElementById("btn-close-export-modal"),
  exportCountFiltered: document.getElementById("export-count-filtered"),
  exportCountAll: document.getElementById("export-count-all"),
  exportLimitInput: document.getElementById("export-limit-input"),
  exportSortBy: document.getElementById("export-sort-by"),
  exportModalGroupName: document.getElementById("export-modal-group-name"),
  exportModalSubId: document.getElementById("export-modal-subid"),
  btnConfirmExportExcel: document.getElementById("btn-confirm-export-excel"),
  btnConfirmExportIcon: document.getElementById("btn-confirm-export-icon"),
  btnConfirmExportSpinner: document.getElementById("btn-confirm-export-spinner"),
  btnConfirmExportLabel: document.getElementById("btn-confirm-export-label"),
  toastContainer: document.getElementById("toast-container"),
  // Product Cart & Batch Excel Export Modal
  btnOpenCartHeader: document.getElementById("btn-open-cart-header"),
  headerCartBadge: document.getElementById("header-cart-badge"),
  btnSelectPageCart: document.getElementById("btn-select-page-cart"),
  cartFloatingBar: document.getElementById("cart-floating-bar"),
  floatingCartCount: document.getElementById("floating-cart-count"),
  btnClearCartFloating: document.getElementById("btn-clear-cart-floating"),
  btnOpenCartFloating: document.getElementById("btn-open-cart-floating"),
  btnOpenCartFloatingLabel: document.getElementById("btn-open-cart-floating-label"),
  cartExportModal: document.getElementById("cart-export-modal"),
  btnCloseCartModal: document.getElementById("btn-close-cart-modal"),
  cartModalCount: document.getElementById("cart-modal-count"),
  cartLinksPerProduct: document.getElementById("cart-links-per-product"),
  cartExportSubId: document.getElementById("cart-export-subid"),
  cartListCount: document.getElementById("cart-list-count"),
  cartItemsList: document.getElementById("cart-items-list"),
  btnClearCartModal: document.getElementById("btn-clear-cart-modal"),
  cartExportSummary: document.getElementById("cart-export-summary"),
  btnConfirmCartExport: document.getElementById("btn-confirm-cart-export"),
  btnCartExportIcon: document.getElementById("btn-cart-export-icon"),
  btnCartExportSpinner: document.getElementById("btn-cart-export-spinner"),
  btnCartExportLabel: document.getElementById("btn-cart-export-label"),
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
    if (els.paginationBar) els.paginationBar.classList.add("hidden");
    if (els.keywordsSection) els.keywordsSection.classList.add("hidden");
    els.statsBar.classList.add("hidden");
    els.filterSortBar.classList.add("hidden");
    els.loadingProgressSection.classList.remove("hidden");

    setProgressStep(1, 22, "Đang phân tích AI và mở rộng từ khóa...");
    state.progressTimers.push(
      setTimeout(() => {
        setProgressStep(2, 60, "Đang quét song song 3 từ khóa trên Shopee Affiliate...");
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
    return "Xuất nhanh Excel (s.shopee.vn)";
  }
  return "Xuất nhanh Excel";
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
    state.bridgeStatus = { connected: Boolean(data.bridge_connected) };
    state.hasOwnCookie = Boolean(data.has_own_cookie);
    state.hasHostCookie = Boolean(data.has_host_cookie);
    state.cookieStatus =
      data.cookie_status ||
      (state.hasOwnCookie ? "own_cookie" : state.hasHostCookie ? "host_fallback" : "missing_cookie");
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
      if (!data.bridge_connected) {
        els.badgeMockMode.className =
          "inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-xs font-medium bg-amber-50 text-amber-800 border border-amber-200 hover:ring-2 hover:ring-amber-400/40 cursor-pointer transition";
        els.badgeMockMode.textContent = "🟠 Bridge Offline (Bấm để kết nối)";
      } else if (state.cookieStatus === "own_cookie") {
        els.badgeMockMode.className =
          "inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-xs font-medium bg-emerald-50 text-emerald-800 border border-emerald-200 hover:ring-2 hover:ring-emerald-400/40 cursor-pointer transition";
        els.badgeMockMode.textContent = "🟢 Bridge Online • Đã Nạp Cookie Riêng";
        els.btnShopeeLogin.className =
          "inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full text-xs font-semibold bg-white hover:bg-slate-50 text-slate-700 border border-slate-200 shadow-2xs transition disabled:opacity-60 disabled:cursor-not-allowed";
        els.btnShopeeLoginLabel.textContent = "Cài đặt Cookie";
      } else {
        els.badgeMockMode.className =
          "inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-xs font-medium bg-emerald-50 text-emerald-800 border border-emerald-200 hover:ring-2 hover:ring-emerald-400/40 cursor-pointer transition";
        els.badgeMockMode.textContent = `🟢 Bridge Online (${BRIDGE_TOKEN})`;
        els.btnShopeeLogin.className =
          "inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full text-xs font-semibold bg-gradient-to-r from-orange-500 to-red-600 hover:from-orange-600 hover:to-red-700 text-white shadow-xs transition disabled:opacity-60 disabled:cursor-not-allowed";
        els.btnShopeeLoginLabel.textContent = "Cài đặt Cookie";
      }
    }

    if (els.modalBridgeStatusPill) {
      if (data.bridge_connected) {
        const seenText =
          typeof data.bridge_last_seen_seconds === "number"
            ? ` (Ping ${data.bridge_last_seen_seconds}s trước)`
            : "";
        els.modalBridgeStatusPill.className = "text-xs font-bold text-emerald-700";
        els.modalBridgeStatusPill.textContent = `🟢 Đã kết nối Extension Bridge${seenText}`;
      } else {
        els.modalBridgeStatusPill.className = "text-xs font-bold text-amber-700";
        els.modalBridgeStatusPill.textContent = "🟠 Chưa kết nối Extension cho mã phiên này";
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
  } catch {
    els.badgeMockMode.className =
      "inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-xs font-medium bg-red-50 text-red-700 border border-red-200";
    els.badgeMockMode.textContent = "🔴 Lỗi kết nối Server";
    els.badgeGeminiStatus.textContent = "⚪ Không xác định";
  }
}

function switchConnectModalTab(tabName = "bridge") {
  const isBridge = tabName !== "cookie";
  if (els.tabPanelBridge) els.tabPanelBridge.classList.toggle("hidden", !isBridge);
  if (els.tabPanelCookie) els.tabPanelCookie.classList.toggle("hidden", isBridge);

  if (els.tabBtnBridge) {
    els.tabBtnBridge.className = isBridge
      ? "px-3.5 py-2 text-xs font-bold border-b-2 border-shopee-500 text-shopee-600 transition"
      : "px-3.5 py-2 text-xs font-semibold border-b-2 border-transparent text-slate-500 hover:text-slate-800 transition";
  }
  if (els.tabBtnCookie) {
    els.tabBtnCookie.className = !isBridge
      ? "px-3.5 py-2 text-xs font-bold border-b-2 border-shopee-500 text-shopee-600 transition"
      : "px-3.5 py-2 text-xs font-semibold border-b-2 border-transparent text-slate-500 hover:text-slate-800 transition";
  }
}

function openLoginModal(defaultTab = "cookie") {
  if (els.sessionIdDisplay) {
    els.sessionIdDisplay.textContent = BRIDGE_TOKEN;
  }
  if (els.bridgeTokenInput) {
    els.bridgeTokenInput.value = BRIDGE_TOKEN;
  }
  switchConnectModalTab(defaultTab);
  if (els.loginModal) {
    els.loginModal.classList.remove("hidden");
    refreshIcons();
  }
  fetchHealthStatus();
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

function normalizeTextVN(str) {
  return String(str || "")
    .replace(/đ/g, "d")
    .replace(/Đ/g, "D")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9\s]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

// ---------------------------------------------------------------------------
// Persistent Product Cart (localStorage across searches & pages)
// ---------------------------------------------------------------------------

function getProductCartKey(item) {
  const sid = String(item.shopId || item.shop_id || "").trim();
  const iid = String(item.itemId || item.item_id || "").trim();
  if (sid || iid) return `${sid}_${iid}`;
  return String(item.offerLink || item.productName || "").trim();
}

function isProductKeyInCart(key) {
  return state.productCart.some((p) => getProductCartKey(p) === key);
}

function saveProductCart() {
  try {
    localStorage.setItem(PRODUCT_CART_STORAGE_KEY, JSON.stringify(state.productCart));
  } catch {
    // ignore quota errors
  }
}

function loadProductCart() {
  try {
    const raw = localStorage.getItem(PRODUCT_CART_STORAGE_KEY);
    if (!raw) {
      state.productCart = [];
    } else {
      const parsed = JSON.parse(raw);
      state.productCart = Array.isArray(parsed) ? parsed : [];
    }
  } catch {
    state.productCart = [];
  }
  updateCartUI();
}

function toggleProductByCartKey(key) {
  if (!key) return;
  const idx = state.productCart.findIndex((p) => getProductCartKey(p) === key);
  if (idx >= 0) {
    state.productCart.splice(idx, 1);
    showToast("Đã bỏ sản phẩm khỏi Giỏ.");
  } else {
    const found =
      state.visibleProducts.find((p) => getProductCartKey(p) === key) ||
      state.allProducts.find((p) => getProductCartKey(p) === key);
    if (!found) return;
    state.productCart.push(found);
    showToast("Đã thêm sản phẩm vào Giỏ!");
  }
  saveProductCart();
  updateCartUI();
  renderProducts();
}

function addVisiblePageToCart() {
  if (!state.visibleProducts.length) return;
  const perPage = Math.max(1, Number(state.pageSize) || 24);
  const startIdx = (state.currentPage - 1) * perPage;
  const pageItems = state.visibleProducts.slice(startIdx, startIdx + perPage);

  let added = 0;
  for (const item of pageItems) {
    const k = getProductCartKey(item);
    if (!isProductKeyInCart(k)) {
      state.productCart.push(item);
      added++;
    }
  }
  saveProductCart();
  updateCartUI();
  renderProducts();
  showToast(
    added > 0
      ? `Đã thêm ${added} sản phẩm vào Giỏ (Tổng: ${state.productCart.length} SP)!`
      : "Tất cả sản phẩm trên trang này đã có trong Giỏ."
  );
}

function removeCartItemByKey(key) {
  state.productCart = state.productCart.filter((p) => getProductCartKey(p) !== key);
  saveProductCart();
  updateCartUI();
  renderCartModalList();
  renderProducts();
}

function clearProductCart() {
  if (!state.productCart.length) return;
  state.productCart = [];
  saveProductCart();
  updateCartUI();
  renderCartModalList();
  renderProducts();
  showToast("Đã xóa toàn bộ Giỏ sản phẩm.");
}

function updateCartUI() {
  const count = state.productCart.length;
  if (els.headerCartBadge) els.headerCartBadge.textContent = String(count);
  if (els.toolbarCartBadge) els.toolbarCartBadge.textContent = String(count);
  if (els.floatingCartCount) els.floatingCartCount.textContent = String(count);
  if (els.btnOpenCartFloatingLabel) {
    els.btnOpenCartFloatingLabel.textContent = `Xem Giỏ & Xuất Excel (${count} SP)`;
  }
  if (els.cartModalCount) els.cartModalCount.textContent = String(count);
  if (els.cartListCount) els.cartListCount.textContent = String(count);

  if (els.cartFloatingBar) {
    if (count > 0) {
      els.cartFloatingBar.classList.remove("hidden");
    } else {
      els.cartFloatingBar.classList.add("hidden");
    }
  }
  updateCartExportSummary();
}

function getCartLinksPerProduct() {
  const raw = Number(els.cartLinksPerProduct?.value || 5);
  if (Number.isNaN(raw) || raw < 1) return 1;
  return Math.min(50, Math.floor(raw));
}

function updateCartNPresetHighlight(nVal) {
  document.querySelectorAll(".cart-n-preset").forEach((btn) => {
    const isMatch = String(btn.dataset.n) === String(nVal);
    btn.className = isMatch
      ? "cart-n-preset px-3 py-1.5 rounded-lg border border-emerald-500 bg-emerald-50 text-emerald-700 font-bold transition"
      : "cart-n-preset px-3 py-1.5 rounded-lg border border-slate-200 bg-white text-slate-700 font-semibold hover:bg-slate-50 transition";
  });
  document.querySelectorAll(".cart-n-dynamic").forEach((span) => {
    span.textContent = String(nVal);
  });
  updateCartExportSummary();
}

function updateCartExportSummary() {
  if (!els.cartExportSummary) return;
  const count = state.productCart.length;
  const n = getCartLinksPerProduct();
  const fmt = document.querySelector('input[name="cart-download-format"]:checked')?.value || "single_xlsx";
  if (count === 0) {
    els.cartExportSummary.textContent = "Giỏ hàng đang trống. Hãy tích chọn sản phẩm từ kết quả tìm kiếm.";
    if (els.btnConfirmCartExport) els.btnConfirmCartExport.disabled = true;
    return;
  }
  if (els.btnConfirmCartExport && !state.isExportingCart) {
    els.btnConfirmCartExport.disabled = false;
  }
  const totalRows = count * n;
  els.cartExportSummary.textContent =
    fmt === "zip_per_product"
      ? `${count} file .xlsx trong 1 file .zip • Tối đa ${n} link/SP (~${totalRows} dòng)`
      : `1 file .xlsx (1 Sheet gom ${count} khối sản phẩm) • Tối đa ${n} link/SP (~${totalRows} dòng)`;
}

function renderCartModalList() {
  if (!els.cartItemsList) return;
  if (!state.productCart.length) {
    els.cartItemsList.innerHTML = `
      <div class="rounded-xl border border-dashed border-slate-200 bg-slate-50 p-6 text-center text-xs text-slate-500">
        Chưa có sản phẩm nào trong Giỏ. Hãy đóng cửa sổ này và tích chọn sản phẩm bạn muốn xuất Excel.
      </div>
    `;
    updateCartExportSummary();
    return;
  }

  els.cartItemsList.innerHTML = state.productCart
    .map((item, idx) => {
      const key = getProductCartKey(item);
      return `
        <div class="flex items-center gap-3 p-2.5 rounded-xl border border-slate-200 bg-white hover:border-emerald-200 transition">
          <span class="w-6 h-6 rounded-lg bg-slate-100 text-slate-700 font-bold text-[11px] flex items-center justify-center shrink-0">
            ${idx + 1}
          </span>
          <img
            src="${escapeHtml(item.imageUrl || "")}"
            alt="${escapeHtml(item.productName || "")}"
            class="w-11 h-11 rounded-lg object-cover border border-slate-200 bg-slate-100 shrink-0"
          />
          <div class="flex-1 min-w-0">
            <p class="text-xs font-semibold text-slate-900 truncate" title="${escapeHtml(item.productName || "")}">
              ${escapeHtml(item.productName || "Sản phẩm Shopee")}
            </p>
            <div class="flex flex-wrap items-center gap-x-2.5 gap-y-0.5 text-[11px] text-slate-500 mt-0.5">
              <span class="truncate max-w-[180px]">${escapeHtml(item.shopName || "Shopee Seller")}</span>
              <span>•</span>
              <strong class="text-slate-700">${escapeHtml(formatVND(item.priceMin))}</strong>
              <span>•</span>
              <strong class="text-shopee-600">${escapeHtml(item.commissionRate)}% HH</strong>
            </div>
          </div>
          <button
            type="button"
            class="btn-remove-cart-item p-1.5 rounded-lg text-slate-400 hover:text-red-600 hover:bg-red-50 transition shrink-0"
            data-cart-key="${escapeHtml(key)}"
            title="Xóa khỏi giỏ"
          >
            <i data-lucide="x" class="w-4 h-4"></i>
          </button>
        </div>
      `;
    })
    .join("");

  updateCartExportSummary();
  refreshIcons();
}

function openCartModal() {
  if (els.cartExportSubId && els.subIdInput) {
    els.cartExportSubId.value = els.subIdInput.value.trim();
  }
  updateCartNPresetHighlight(getCartLinksPerProduct());
  renderCartModalList();
  if (els.cartExportModal) {
    els.cartExportModal.classList.remove("hidden");
    refreshIcons();
  }
}

function closeCartModal() {
  if (els.cartExportModal) {
    els.cartExportModal.classList.add("hidden");
  }
}

async function confirmCartExcelExport() {
  if (state.isExportingCart) return;
  if (!state.productCart.length) {
    showToast("Giỏ sản phẩm đang trống, vui lòng chọn ít nhất 1 sản phẩm.", "error");
    return;
  }

  const linksPerProduct = getCartLinksPerProduct();
  const linkMode =
    document.querySelector('input[name="cart-link-mode"]:checked')?.value || "top_shops";
  const downloadFormat =
    document.querySelector('input[name="cart-download-format"]:checked')?.value || "single_xlsx";
  const subId = (els.cartExportSubId ? els.cartExportSubId.value : els.subIdInput?.value || "").trim();

  if (els.subIdInput && subId) {
    els.subIdInput.value = subId;
  }

  state.isExportingCart = true;
  if (els.btnConfirmCartExport) els.btnConfirmCartExport.disabled = true;
  if (els.btnCartExportIcon) els.btnCartExportIcon.classList.add("hidden");
  if (els.btnCartExportSpinner) els.btnCartExportSpinner.classList.remove("hidden");
  if (els.btnCartExportLabel) {
    els.btnCartExportLabel.textContent =
      linkMode === "top_shops"
        ? `Đang săn Top ${linksPerProduct} shop/SP & tạo file...`
        : `Đang tạo ${linksPerProduct} SubID/SP & xuất file...`;
  }

  try {
    const res = await apiFetch("/api/export-cart-excel", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        products: state.productCart,
        links_per_product: linksPerProduct,
        link_mode: linkMode,
        download_format: downloadFormat,
        sub_id: subId,
      }),
    });

    if (!res.ok) {
      const errData = await res.json().catch(() => ({}));
      throw new Error(errData.detail || `Xuất Excel từ giỏ thất bại (HTTP ${res.status})`);
    }

    const blob = await res.blob();
    const disposition = res.headers.get("content-disposition") || "";
    const match = disposition.match(/filename="?([^"]+)"?/i);
    const defaultName =
      downloadFormat === "zip_per_product"
        ? `shopee_gio_hang_${state.productCart.length}sp.zip`
        : `shopee_gio_hang_${state.productCart.length}sp.xlsx`;
    const filename = match ? match[1] : defaultName;

    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);

    closeCartModal();
    showToast(
      `Đã tải xuống ${filename} (${state.productCart.length} sản phẩm × ${linksPerProduct} link)!`,
      "success",
      4500
    );
  } catch (err) {
    showError(err.message || "Không thể xuất Excel từ giỏ hàng.");
    showToast(err.message || "Xuất Excel từ giỏ thất bại.", "error", 5000);
  } finally {
    state.isExportingCart = false;
    if (els.btnConfirmCartExport) els.btnConfirmCartExport.disabled = state.productCart.length === 0;
    if (els.btnCartExportIcon) els.btnCartExportIcon.classList.remove("hidden");
    if (els.btnCartExportSpinner) els.btnCartExportSpinner.classList.add("hidden");
    if (els.btnCartExportLabel) els.btnCartExportLabel.textContent = "Xuất Excel từ Giỏ";
  }
}

// ---------------------------------------------------------------------------
// Filtering, Sorting, Pagination & Product Grid Rendering
// ---------------------------------------------------------------------------

function getTotalCommissionRate(item) {
  const direct = Number(item.commissionRate);
  if (!Number.isNaN(direct) && direct > 0) return direct;
  const shopee = Number(item.shopeeCommissionRate) || 0;
  const xtra = Number(item.sellerCommissionRate) || 0;
  return shopee + xtra;
}

function getFilteredAndSortedProducts() {
  const mallOrPreferredOnly = Boolean(els.filterMallPreferred?.checked);
  const quickQuery = normalizeTextVN(els.filterQuickSearch ? els.filterQuickSearch.value : "");
  const quickTokens = quickQuery ? quickQuery.split(" ").filter(Boolean) : [];

  const filtered = state.allProducts.filter((item) => {
    if (mallOrPreferredOnly) {
      const st = String(item.shopType || "").toLowerCase();
      if (!st.includes("mall") && !st.includes("yêu thích")) return false;
    }

    if (quickTokens.length > 0) {
      const hay = normalizeTextVN(`${item.productName || ""} ${item.shopName || ""}`);
      if (!quickTokens.every((tok) => hay.includes(tok))) return false;
    }

    return true;
  });

  // Default: always sort by Total % Commission (Shopee + Xtra) desc -> Estimated Commission desc -> Sales desc
  filtered.sort((a, b) => {
    const rateDiff = getTotalCommissionRate(b) - getTotalCommissionRate(a);
    if (Math.abs(rateDiff) > 1e-6) return rateDiff;
    const estDiff = (Number(b.estimated_commission) || 0) - (Number(a.estimated_commission) || 0);
    if (Math.abs(estDiff) > 1e-6) return estDiff;
    return (Number(b.sales) || 0) - (Number(a.sales) || 0);
  });

  return filtered;
}

function buildPaginationPages(currentPage, totalPages) {
  if (totalPages <= 7) {
    return Array.from({ length: totalPages }, (_, i) => i + 1);
  }
  const pages = [1];
  const start = Math.max(2, currentPage - 1);
  const end = Math.min(totalPages - 1, currentPage + 1);
  if (start > 2) pages.push("...");
  for (let p = start; p <= end; p++) pages.push(p);
  if (end < totalPages - 1) pages.push("...");
  pages.push(totalPages);
  return pages;
}

function renderPagination(totalItems, totalPages, startIdx, endIdx) {
  if (!els.paginationBar || !els.paginationControls || !els.paginationInfo) return;
  if (totalItems === 0 || totalPages <= 1) {
    if (totalItems > 0) {
      els.paginationInfo.textContent = `Trang 1 / 1 (Sản phẩm 1–${totalItems} trong tổng ${totalItems})`;
      els.paginationControls.innerHTML = "";
      els.paginationBar.classList.remove("hidden");
    } else {
      els.paginationBar.classList.add("hidden");
    }
    return;
  }

  els.paginationInfo.textContent = `Trang ${state.currentPage} / ${totalPages} (Sản phẩm ${startIdx + 1}–${endIdx} trong tổng ${totalItems})`;

  const btnBase =
    "px-3 py-1.5 rounded-lg text-xs font-semibold border transition disabled:opacity-40 disabled:cursor-not-allowed";
  const parts = [];
  parts.push(
    `<button type="button" class="pagination-btn ${btnBase} bg-white hover:bg-slate-50 text-slate-700 border-slate-200" data-page="${
      state.currentPage - 1
    }" ${state.currentPage <= 1 ? "disabled" : ""}>← Trước</button>`
  );

  for (const item of buildPaginationPages(state.currentPage, totalPages)) {
    if (item === "...") {
      parts.push(`<span class="px-2 text-xs text-slate-400 select-none">...</span>`);
    } else if (item === state.currentPage) {
      parts.push(
        `<button type="button" class="pagination-btn ${btnBase} bg-shopee-500 text-white border-shopee-500 shadow-2xs" data-page="${item}">${item}</button>`
      );
    } else {
      parts.push(
        `<button type="button" class="pagination-btn ${btnBase} bg-white hover:bg-orange-50 hover:text-shopee-600 text-slate-700 border-slate-200" data-page="${item}">${item}</button>`
      );
    }
  }

  parts.push(
    `<button type="button" class="pagination-btn ${btnBase} bg-white hover:bg-slate-50 text-slate-700 border-slate-200" data-page="${
      state.currentPage + 1
    }" ${state.currentPage >= totalPages ? "disabled" : ""}>Sau →</button>`
  );

  els.paginationControls.innerHTML = parts.join("");
  els.paginationBar.classList.remove("hidden");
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
    if (els.paginationBar) els.paginationBar.classList.add("hidden");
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
    if (els.paginationBar) els.paginationBar.classList.add("hidden");
    els.noMatchState.classList.remove("hidden");
    refreshIcons();
    return;
  }

  els.noMatchState.classList.add("hidden");
  els.productsGrid.classList.remove("hidden");

  const perPage = Math.max(1, Number(state.pageSize) || 24);
  const totalPages = Math.max(1, Math.ceil(visibleProducts.length / perPage));
  if (state.currentPage > totalPages) state.currentPage = totalPages;
  if (state.currentPage < 1) state.currentPage = 1;

  const startIdx = (state.currentPage - 1) * perPage;
  const endIdx = Math.min(visibleProducts.length, startIdx + perPage);
  const pageProducts = visibleProducts.slice(startIdx, endIdx);

  els.productsGrid.innerHTML = pageProducts
    .map((item) => {
      const priceText =
        item.priceMax && item.priceMax > item.priceMin
          ? `${formatVND(item.priceMin)} - ${formatVND(item.priceMax)}`
          : formatVND(item.priceMin);

      const safeOfferUrl = escapeHtml(item.offerLink || "#");
      const cleanOriginUrl = toCleanShopeeProductUrl(item);
      const safeOriginUrl = escapeHtml(cleanOriginUrl);
      const cartKey = getProductCartKey(item);
      const inCart = isProductKeyInCart(cartKey);

      return `
        <article class="group bg-white rounded-2xl border ${
          inCart ? "border-emerald-500 ring-2 ring-emerald-500/20" : "border-slate-200/90"
        } shadow-xs hover:shadow-lg hover:-translate-y-0.5 hover:border-shopee-200 transition-all duration-200 flex flex-col overflow-hidden">
          <!-- Thumbnail & Floating Badges -->
          <div class="relative aspect-square bg-slate-100 overflow-hidden">
            <img
              src="${escapeHtml(item.imageUrl)}"
              alt="${escapeHtml(item.productName)}"
              loading="lazy"
              class="w-full h-full object-cover group-hover:scale-105 transition-transform duration-300"
            />
            <!-- Multi-Select Cart Checkbox + Shop Type Badge (Top Left) -->
            <div class="absolute top-2.5 left-2.5 flex items-center gap-1.5">
              <label
                title="Chọn sản phẩm vào Giỏ Xuất Excel"
                class="inline-flex items-center justify-center w-7 h-7 rounded-lg ${
                  inCart ? "bg-emerald-600 text-white" : "bg-white/95 text-slate-700 hover:bg-emerald-50"
                } border border-slate-200/90 shadow-sm cursor-pointer transition"
              >
                <input
                  type="checkbox"
                  class="cb-product-cart w-4 h-4 accent-emerald-600 cursor-pointer"
                  data-cart-key="${escapeHtml(cartKey)}"
                  ${inCart ? "checked" : ""}
                />
              </label>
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
                class="btn-toggle-product-cart w-full inline-flex items-center justify-center gap-1.5 px-3 py-2 rounded-xl text-xs font-bold transition shadow-2xs border ${
                  inCart
                    ? "bg-emerald-50 hover:bg-emerald-100 text-emerald-700 border-emerald-300"
                    : "bg-slate-50 hover:bg-emerald-50 text-slate-800 hover:text-emerald-700 border-slate-200 hover:border-emerald-300"
                }"
                data-cart-key="${escapeHtml(cartKey)}"
              >
                <i data-lucide="${inCart ? "check-circle-2" : "shopping-basket"}" class="w-3.5 h-3.5"></i>
                <span>${inCart ? "Đã thêm vào Giỏ Excel" : "+ Thêm vào Giỏ Excel"}</span>
              </button>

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

  renderPagination(visibleProducts.length, totalPages, startIdx, endIdx);
  refreshIcons();
}

// ---------------------------------------------------------------------------
// Quick Export Modal (Current Search Results)
// ---------------------------------------------------------------------------

function updateExportPresetHighlight(limitVal) {
  document.querySelectorAll(".export-limit-preset").forEach((btn) => {
    const isMatch = String(btn.dataset.limit) === String(limitVal);
    btn.className = isMatch
      ? "export-limit-preset px-2.5 py-1.5 rounded-lg border border-emerald-500 bg-emerald-50 text-emerald-700 font-semibold transition"
      : "export-limit-preset px-2.5 py-1.5 rounded-lg border border-slate-200 bg-white text-slate-700 font-semibold hover:bg-slate-50 transition";
  });
}

function openExportModal() {
  if (!state.allProducts.length) {
    showToast("Chưa có dữ liệu sản phẩm để xuất Excel.", "error");
    return;
  }

  if (els.exportCountFiltered) els.exportCountFiltered.textContent = String(state.visibleProducts.length);
  if (els.exportCountAll) els.exportCountAll.textContent = String(state.allProducts.length);

  const filteredRadio = document.querySelector('input[name="export-source"][value="filtered"]');
  const allRadio = document.querySelector('input[name="export-source"][value="all"]');
  if (state.visibleProducts.length === 0 && allRadio) {
    allRadio.checked = true;
  } else if (filteredRadio) {
    filteredRadio.checked = true;
  }

  const defaultGroup =
    (els.exportCategoryName && els.exportCategoryName.value.trim()) ||
    els.extractedProductName.textContent.trim() ||
    els.searchInput.value.trim() ||
    "Sản phẩm Shopee";
  if (els.exportModalGroupName) els.exportModalGroupName.value = defaultGroup;
  if (els.exportModalSubId) els.exportModalSubId.value = els.subIdInput ? els.subIdInput.value.trim() : "";

  updateExportPresetHighlight(els.exportLimitInput ? els.exportLimitInput.value : "6");

  if (els.exportModal) {
    els.exportModal.classList.remove("hidden");
    refreshIcons();
  }
}

function closeExportModal() {
  if (els.exportModal) {
    els.exportModal.classList.add("hidden");
  }
}

async function confirmExportExcel() {
  if (state.isExporting) return;

  const sourceChoice =
    document.querySelector('input[name="export-source"]:checked')?.value || "filtered";
  const rows =
    sourceChoice === "all"
      ? state.allProducts
      : state.visibleProducts.length
      ? state.visibleProducts
      : state.allProducts;

  if (!rows.length) {
    showToast("Danh sách sản phẩm trống, không thể xuất Excel.", "error");
    return;
  }

  const rawLimit = els.exportLimitInput ? Number(els.exportLimitInput.value) : 6;
  const limitVal = Number.isNaN(rawLimit) || rawLimit < 0 ? 0 : Math.floor(rawLimit);
  const sortByVal = els.exportSortBy ? els.exportSortBy.value : "commission_rate_desc";
  const exportModeVal =
    document.querySelector('input[name="export-mode"]:checked')?.value || "both";

  const groupName =
    (els.exportModalGroupName && els.exportModalGroupName.value.trim()) ||
    (els.exportCategoryName && els.exportCategoryName.value.trim()) ||
    els.extractedProductName.textContent.trim() ||
    els.searchInput.value.trim() ||
    "Sản phẩm Shopee";
  const subId = (els.exportModalSubId ? els.exportModalSubId.value : els.subIdInput.value).trim();
  const hasShortlinkMode = state.hasOwnCookie || state.useOpenApi || state.mockMode;

  if (els.exportCategoryName) els.exportCategoryName.value = groupName;
  if (els.subIdInput) els.subIdInput.value = subId;

  state.isExporting = true;
  if (els.btnConfirmExportExcel) els.btnConfirmExportExcel.disabled = true;
  if (els.btnConfirmExportIcon) els.btnConfirmExportIcon.classList.add("hidden");
  if (els.btnConfirmExportSpinner) els.btnConfirmExportSpinner.classList.remove("hidden");
  if (els.btnConfirmExportLabel) {
    els.btnConfirmExportLabel.textContent = hasShortlinkMode
      ? "Đang lấy link s.shopee.vn & tạo Excel..."
      : "Đang tạo file Excel...";
  }

  try {
    const res = await apiFetch("/api/export-excel", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        group_name: groupName,
        category_name: groupName,
        products: rows,
        limit: limitVal,
        sort_by: sortByVal,
        export_mode: exportModeVal,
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
    const filename = match ? match[1] : `shopee_export.xlsx`;

    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = filename;
    document.body.appendChild(link);
    link.click();
    link.remove();
    URL.revokeObjectURL(url);

    closeExportModal();
    const exportedCount = limitVal > 0 ? Math.min(limitVal, rows.length) : rows.length;
    if (hasShortlinkMode) {
      showToast(`Đã tải xuống ${filename} (${exportedCount} sản phẩm — link s.shopee.vn)!`);
    } else {
      showToast(
        `Đã xuất Excel ${exportedCount} sản phẩm (${filename}). Nạp Cookie riêng nếu muốn tự đổi sang link s.shopee.vn.`,
        "success",
        5500
      );
    }
  } catch (err) {
    showError(err.message || "Không thể xuất file Excel.");
    showToast(err.message || "Xuất Excel thất bại.", "error");
  } finally {
    state.isExporting = false;
    if (els.btnConfirmExportExcel) els.btnConfirmExportExcel.disabled = false;
    if (els.btnConfirmExportIcon) els.btnConfirmExportIcon.classList.remove("hidden");
    if (els.btnConfirmExportSpinner) els.btnConfirmExportSpinner.classList.add("hidden");
    if (els.btnConfirmExportLabel) els.btnConfirmExportLabel.textContent = "Tải xuống Excel (.xlsx)";
  }
}

// ---------------------------------------------------------------------------
// Clipboard & Link Copy Handlers
// ---------------------------------------------------------------------------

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

// ---------------------------------------------------------------------------
// Search Execution
// ---------------------------------------------------------------------------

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
  formData.append("strict_match", !els.toggleStrictMatch || els.toggleStrictMatch.checked ? "true" : "false");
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
    state.currentPage = 1;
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

// ---------------------------------------------------------------------------
// Event Binding & Bootstrap
// ---------------------------------------------------------------------------

function bindEvents() {
  if (els.btnShopeeLogin) {
    els.btnShopeeLogin.addEventListener("click", () => openLoginModal("cookie"));
  }
  if (els.badgeMockMode) {
    els.badgeMockMode.addEventListener("click", () => openLoginModal("bridge"));
  }
  if (els.tabBtnBridge) {
    els.tabBtnBridge.addEventListener("click", () => switchConnectModalTab("bridge"));
  }
  if (els.tabBtnCookie) {
    els.tabBtnCookie.addEventListener("click", () => switchConnectModalTab("cookie"));
  }
  if (els.btnCopyBridgeToken) {
    els.btnCopyBridgeToken.addEventListener("click", async () => {
      await copyToClipboard(BRIDGE_TOKEN);
      showToast(`Đã copy Mã phiên "${BRIDGE_TOKEN}"! Dán vào popup chữ S trên Chrome.`);
    });
  }
  if (els.btnRefreshBridgeStatus) {
    els.btnRefreshBridgeStatus.addEventListener("click", async () => {
      await fetchHealthStatus();
      showToast(
        state.bridgeStatus.connected
          ? "Extension Bridge đang Online!"
          : "Chưa thấy Extension ping cho mã phiên này.",
        state.bridgeStatus.connected ? "success" : "error"
      );
    });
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

  document.querySelectorAll(".quick-sample").forEach((btn) => {
    btn.addEventListener("click", () => {
      els.searchInput.value = btn.textContent.trim();
      executeSearch({ forceRefresh: false });
    });
  });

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

  // Quick Export Modal events
  if (els.btnExportExcel) {
    els.btnExportExcel.addEventListener("click", openExportModal);
  }
  if (els.btnCloseExportModal) {
    els.btnCloseExportModal.addEventListener("click", closeExportModal);
  }
  if (els.exportModal) {
    els.exportModal.addEventListener("click", (e) => {
      if (e.target === els.exportModal) closeExportModal();
    });
  }
  if (els.btnConfirmExportExcel) {
    els.btnConfirmExportExcel.addEventListener("click", confirmExportExcel);
  }
  document.querySelectorAll(".export-limit-preset").forEach((btn) => {
    btn.addEventListener("click", () => {
      const val = btn.dataset.limit ?? "6";
      if (els.exportLimitInput) els.exportLimitInput.value = val;
      updateExportPresetHighlight(val);
    });
  });
  if (els.exportLimitInput) {
    els.exportLimitInput.addEventListener("input", () => {
      updateExportPresetHighlight(els.exportLimitInput.value);
    });
  }

  // Cart & Batch Excel Modal events
  if (els.btnOpenCartHeader) {
    els.btnOpenCartHeader.addEventListener("click", openCartModal);
  }
  if (els.btnOpenCartToolbar) {
    els.btnOpenCartToolbar.addEventListener("click", openCartModal);
  }
  if (els.btnOpenCartFloating) {
    els.btnOpenCartFloating.addEventListener("click", openCartModal);
  }
  if (els.btnCloseCartModal) {
    els.btnCloseCartModal.addEventListener("click", closeCartModal);
  }
  if (els.cartExportModal) {
    els.cartExportModal.addEventListener("click", (e) => {
      if (e.target === els.cartExportModal) closeCartModal();
    });
  }
  if (els.btnSelectPageCart) {
    els.btnSelectPageCart.addEventListener("click", addVisiblePageToCart);
  }
  if (els.btnClearCartFloating) {
    els.btnClearCartFloating.addEventListener("click", clearProductCart);
  }
  if (els.btnClearCartModal) {
    els.btnClearCartModal.addEventListener("click", clearProductCart);
  }
  if (els.btnConfirmCartExport) {
    els.btnConfirmCartExport.addEventListener("click", confirmCartExcelExport);
  }
  document.querySelectorAll(".cart-n-preset").forEach((btn) => {
    btn.addEventListener("click", () => {
      const nVal = btn.dataset.n || "5";
      if (els.cartLinksPerProduct) els.cartLinksPerProduct.value = nVal;
      updateCartNPresetHighlight(nVal);
    });
  });
  if (els.cartLinksPerProduct) {
    els.cartLinksPerProduct.addEventListener("input", () => {
      updateCartNPresetHighlight(getCartLinksPerProduct());
    });
  }
  document.querySelectorAll('input[name="cart-download-format"]').forEach((radio) => {
    radio.addEventListener("change", updateCartExportSummary);
  });
  if (els.cartItemsList) {
    els.cartItemsList.addEventListener("click", (e) => {
      const rmBtn = e.target.closest(".btn-remove-cart-item");
      if (rmBtn) {
        removeCartItemByKey(rmBtn.dataset.cartKey || "");
      }
    });
  }

  // Image picker, paste & drag-drop
  els.btnPickImage.addEventListener("click", () => {
    els.imageFileInput.click();
  });

  els.imageFileInput.addEventListener("change", (e) => {
    const file = e.target.files && e.target.files[0];
    if (file) setSelectedImage(file);
  });

  els.btnRemoveImage.addEventListener("click", clearSelectedImage);
  els.btnCloseError.addEventListener("click", hideError);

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

  // Instant client-side filter & pagination reset
  const onFilterChanged = () => {
    state.currentPage = 1;
    renderProducts();
  };

  if (els.filterMallPreferred) {
    els.filterMallPreferred.addEventListener("change", onFilterChanged);
  }
  if (els.filterQuickSearch) {
    els.filterQuickSearch.addEventListener("input", onFilterChanged);
  }

  if (els.paginationControls) {
    els.paginationControls.addEventListener("click", (e) => {
      const btn = e.target.closest(".pagination-btn");
      if (!btn || btn.disabled) return;
      const targetPage = Number(btn.dataset.page);
      if (!Number.isNaN(targetPage) && targetPage >= 1 && targetPage !== state.currentPage) {
        state.currentPage = targetPage;
        renderProducts();
        if (els.filterSortBar) {
          els.filterSortBar.scrollIntoView({ behavior: "smooth", block: "start" });
        }
      }
    });
  }

  if (els.btnResetFilters) {
    els.btnResetFilters.addEventListener("click", () => {
      if (els.filterMallPreferred) els.filterMallPreferred.checked = false;
      if (els.filterQuickSearch) els.filterQuickSearch.value = "";
      state.currentPage = 1;
      renderProducts();
    });
  }

  // Product Grid delegation: Cart toggle, Copy Link gốc & Copy Link Aff
  els.productsGrid.addEventListener("click", (e) => {
    const toggleCartBtn = e.target.closest(".btn-toggle-product-cart");
    if (toggleCartBtn) {
      toggleProductByCartKey(toggleCartBtn.dataset.cartKey || "");
      return;
    }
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

  els.productsGrid.addEventListener("change", (e) => {
    const cb = e.target.closest(".cb-product-cart");
    if (cb) {
      toggleProductByCartKey(cb.dataset.cartKey || "");
    }
  });
}

document.addEventListener("DOMContentLoaded", () => {
  loadProductCart();
  refreshIcons();
  bindEvents();
  fetchHealthStatus();
});
