// Frontend logic for Shopee High-Commission Finder

const API_BASE = ""; // Always use same-origin relative paths (compatible with Cloudflare Tunnel HTTPS)
const SESSION_STORAGE_KEY = "shopee_aff_session_id";
const VIDEO_CART_STORAGE_KEY = "shopee_aff_video_cart_v1";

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
  isExporting: false,
  hasSearched: false,
  currentPage: 1,
  pageSize: 24,
  lastSearchPayload: null,
  progressTimers: [],
  videoCart: [],
  publishJobs: [],
  bridgeStatus: { connected: false, publish_connected: false },
  libraryFilter: "all",
  libraryPollTimer: null,
  libraryCountdownTimer: null,
  isGeneratingVideos: false,
  isDownloadingZip: false,
  studioMediaStats: {},
  uploadedUserClips: [],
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
  filterMinCommission: document.getElementById("filter-min-commission"),
  filterCommMin: document.getElementById("filter-comm-min"),
  filterCommMax: document.getElementById("filter-comm-max"),
  filterPricePreset: document.getElementById("filter-price-preset"),
  filterPriceMin: document.getElementById("filter-price-min"),
  filterPriceMax: document.getElementById("filter-price-max"),
  filterMinSales: document.getElementById("filter-min-sales"),
  filterMallPreferred: document.getElementById("filter-mall-preferred"),
  filterQuickSearch: document.getElementById("filter-quick-search"),
  pageSizeSelect: document.getElementById("page-size-select"),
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
  // Video Studio & Dedicated Video Library elements
  btnOpenVideoStudioHeader: document.getElementById("btn-open-video-studio-header"),
  headerVideoCartBadge: document.getElementById("header-video-cart-badge"),
  btnOpenVideoLibraryHeader: document.getElementById("btn-open-video-library-header"),
  headerVideoLibraryBadge: document.getElementById("header-video-library-badge"),
  btnSelectPageVideo: document.getElementById("btn-select-page-video"),
  videoFloatingBar: document.getElementById("video-floating-bar"),
  floatingCartCount: document.getElementById("floating-cart-count"),
  btnClearVideoCart: document.getElementById("btn-clear-video-cart"),
  btnOpenVideoStudio: document.getElementById("btn-open-video-studio"),
  btnOpenVideoStudioLabel: document.getElementById("btn-open-video-studio-label"),
  videoStudioModal: document.getElementById("video-studio-modal"),
  btnCloseVideoStudio: document.getElementById("btn-close-video-studio"),
  btnJumpToLibrary: document.getElementById("btn-jump-to-library"),
  studioJumpLibraryCount: document.getElementById("studio-jump-library-count"),
  videoLibraryModal: document.getElementById("video-library-modal"),
  btnCloseVideoLibrary: document.getElementById("btn-close-video-library"),
  btnJumpToStudio: document.getElementById("btn-jump-to-studio"),
  libraryTotalCount: document.getElementById("library-total-count"),
  libCountAll: document.getElementById("lib-count-all"),
  libCountGenerating: document.getElementById("lib-count-generating"),
  libCountReady: document.getElementById("lib-count-ready"),
  libCountPublished: document.getElementById("lib-count-published"),
  btnCleanupOldJobs: document.getElementById("btn-cleanup-old-jobs"),
  libraryJobsGrid: document.getElementById("library-jobs-grid"),
  studioVoiceSelect: document.getElementById("studio-voice-select"),
  studioSubIdInput: document.getElementById("studio-subid-input"),
  studioDurationInput: document.getElementById("studio-duration-input"),
  studioDurationUnit: document.getElementById("studio-duration-unit"),
  studioDurationHint: document.getElementById("studio-duration-hint"),
  studioContentAngle: document.getElementById("studio-content-angle"),
  studioIncludeBgm: document.getElementById("studio-include-bgm"),
  studioPreferReviewVideos: document.getElementById("studio-prefer-review-videos"),
  btnScanMoreShops: document.getElementById("btn-scan-more-shops"),
  studioUploadClipInput: document.getElementById("studio-upload-clip-input"),
  btnStudioUploadClip: document.getElementById("btn-studio-upload-clip"),
  studioUploadedClipsList: document.getElementById("studio-uploaded-clips-list"),
  studioDelayMin: document.getElementById("studio-delay-min"),
  studioDelayMax: document.getElementById("studio-delay-max"),
  studioManualConfirm: document.getElementById("studio-manual-confirm"),
  studioTiktokToken: document.getElementById("studio-tiktok-token"),
  studioTiktokPostMode: document.getElementById("studio-tiktok-post-mode"),
  studioAutoStartPublish: document.getElementById("studio-auto-start-publish"),
  studioCartListCount: document.getElementById("studio-cart-list-count"),
  studioCartList: document.getElementById("studio-cart-list"),
  btnStudioClearCart: document.getElementById("btn-studio-clear-cart"),
  btnStartBatchGenerate: document.getElementById("btn-start-batch-generate"),
  btnGenIcon: document.getElementById("btn-gen-icon"),
  btnGenSpinner: document.getElementById("btn-gen-spinner"),
  btnGenLabel: document.getElementById("btn-gen-label"),
  studioBridgeBadge: document.getElementById("studio-bridge-badge"),
  btnRefreshPublishJobs: document.getElementById("btn-refresh-publish-jobs"),
  btnDownloadAllZip: document.getElementById("btn-download-all-zip"),
  btnStartBatchPublish: document.getElementById("btn-start-batch-publish"),
  studioJobsList: document.getElementById("studio-jobs-list"),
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
    return "Xuất Excel (s.shopee.vn)";
  }
  return "Xuất Excel";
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

function getFilteredAndSortedProducts() {
  const commPreset = Number(els.filterMinCommission?.value) || 0;
  const commMinRaw = els.filterCommMin && els.filterCommMin.value.trim() !== "" ? Number(els.filterCommMin.value) : null;
  const commMaxRaw = els.filterCommMax && els.filterCommMax.value.trim() !== "" ? Number(els.filterCommMax.value) : null;
  const effectiveCommMin = commMinRaw !== null && !Number.isNaN(commMinRaw) ? commMinRaw : commPreset;
  const effectiveCommMax = commMaxRaw !== null && !Number.isNaN(commMaxRaw) ? commMaxRaw : null;

  const priceMinRaw = els.filterPriceMin && els.filterPriceMin.value.trim() !== "" ? Number(els.filterPriceMin.value) : null;
  const priceMaxRaw = els.filterPriceMax && els.filterPriceMax.value.trim() !== "" ? Number(els.filterPriceMax.value) : null;
  let effectivePriceMin = priceMinRaw !== null && !Number.isNaN(priceMinRaw) ? priceMinRaw : null;
  let effectivePriceMax = priceMaxRaw !== null && !Number.isNaN(priceMaxRaw) ? priceMaxRaw : null;

  if (effectivePriceMin === null && effectivePriceMax === null && els.filterPricePreset && els.filterPricePreset.value !== "all") {
    const [pMinStr, pMaxStr] = els.filterPricePreset.value.split("-");
    if (pMinStr) effectivePriceMin = Number(pMinStr);
    if (pMaxStr) effectivePriceMax = Number(pMaxStr);
  }

  const minSales = Number(els.filterMinSales?.value) || 0;
  const mallOrPreferredOnly = Boolean(els.filterMallPreferred?.checked);
  const quickQuery = normalizeTextVN(els.filterQuickSearch ? els.filterQuickSearch.value : "");
  const quickTokens = quickQuery ? quickQuery.split(" ").filter(Boolean) : [];
  const sortMode = els.sortBy ? els.sortBy.value : "default";

  const filtered = state.allProducts.filter((item) => {
    const rate = Number(item.commissionRate) || 0;
    const price = Number(item.priceMin) || 0;
    const sales = Number(item.sales) || 0;

    if (rate < effectiveCommMin) return false;
    if (effectiveCommMax !== null && rate > effectiveCommMax) return false;
    if (effectivePriceMin !== null && price < effectivePriceMin) return false;
    if (effectivePriceMax !== null && price > effectivePriceMax) return false;
    if (sales < minSales) return false;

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

  if (sortMode !== "default") {
    filtered.sort((a, b) => {
      switch (sortMode) {
        case "commission_rate_asc":
          return (
            (a.commissionRate || 0) - (b.commissionRate || 0) ||
            (a.estimated_commission || 0) - (b.estimated_commission || 0)
          );
        case "estimated_commission_desc":
          return (
            (b.estimated_commission || 0) - (a.estimated_commission || 0) ||
            (b.commissionRate || 0) - (a.commissionRate || 0)
          );
        case "price_asc":
          return (a.priceMin || 0) - (b.priceMin || 0);
        case "price_desc":
          return (b.priceMin || 0) - (a.priceMin || 0);
        case "sales_desc":
          return (b.sales || 0) - (a.sales || 0);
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

  const pageSizeVal = els.pageSizeSelect ? els.pageSizeSelect.value : "24";
  const perPage = pageSizeVal === "all" ? visibleProducts.length : Math.max(1, Number(pageSizeVal) || 24);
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
          inCart ? "border-shopee-500 ring-2 ring-shopee-500/20" : "border-slate-200/90"
        } shadow-xs hover:shadow-lg hover:-translate-y-0.5 hover:border-shopee-200 transition-all duration-200 flex flex-col overflow-hidden">
          <!-- Thumbnail & Floating Badges -->
          <div class="relative aspect-square bg-slate-100 overflow-hidden">
            <img
              src="${escapeHtml(item.imageUrl)}"
              alt="${escapeHtml(item.productName)}"
              loading="lazy"
              class="w-full h-full object-cover group-hover:scale-105 transition-transform duration-300"
            />
            <!-- Multi-Select Video Queue Checkbox + Shop Type Badge (Top Left) -->
            <div class="absolute top-2.5 left-2.5 flex items-center gap-1.5">
              <label
                title="Chọn sản phẩm vào hàng đợi Tạo & Đăng Video"
                class="inline-flex items-center justify-center w-7 h-7 rounded-lg ${
                  inCart ? "bg-shopee-500 text-white" : "bg-white/95 text-slate-700 hover:bg-orange-50"
                } border border-slate-200/90 shadow-sm cursor-pointer transition"
              >
                <input
                  type="checkbox"
                  class="cb-video-queue w-4 h-4 accent-shopee-500 cursor-pointer"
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
                class="btn-toggle-video-queue w-full inline-flex items-center justify-center gap-1.5 px-3 py-2 rounded-xl text-xs font-bold transition shadow-2xs border ${
                  inCart
                    ? "bg-emerald-50 hover:bg-emerald-100 text-emerald-700 border-emerald-300"
                    : "bg-orange-50 hover:bg-orange-100 text-shopee-700 border-orange-200"
                }"
                data-cart-key="${escapeHtml(cartKey)}"
              >
                <i data-lucide="${inCart ? "check-circle-2" : "video"}" class="w-3.5 h-3.5"></i>
                <span>${inCart ? "Đã thêm vào hàng đợi Video" : "+ Thêm vào hàng đợi Video"}</span>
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

  // If filtered list is empty, default source radio to 'all'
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

  // Sync edits back to main inputs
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

  // Instant client-side filter, sort & pagination reset
  const onFilterChanged = () => {
    state.currentPage = 1;
    renderProducts();
  };

  if (els.filterMinCommission) {
    els.filterMinCommission.addEventListener("change", () => {
      if (els.filterCommMin) els.filterCommMin.value = "";
      onFilterChanged();
    });
  }
  if (els.filterPricePreset) {
    els.filterPricePreset.addEventListener("change", () => {
      if (els.filterPriceMin) els.filterPriceMin.value = "";
      if (els.filterPriceMax) els.filterPriceMax.value = "";
      onFilterChanged();
    });
  }

  [
    els.filterMinSales,
    els.filterMallPreferred,
    els.sortBy,
    els.pageSizeSelect,
  ].forEach((control) => {
    if (control) control.addEventListener("change", onFilterChanged);
  });

  [
    els.filterCommMin,
    els.filterCommMax,
    els.filterPriceMin,
    els.filterPriceMax,
    els.filterQuickSearch,
  ].forEach((inputEl) => {
    if (inputEl) inputEl.addEventListener("input", onFilterChanged);
  });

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

  els.btnResetFilters.addEventListener("click", () => {
    if (els.filterMinCommission) els.filterMinCommission.value = "0";
    if (els.filterCommMin) els.filterCommMin.value = "";
    if (els.filterCommMax) els.filterCommMax.value = "";
    if (els.filterPricePreset) els.filterPricePreset.value = "all";
    if (els.filterPriceMin) els.filterPriceMin.value = "";
    if (els.filterPriceMax) els.filterPriceMax.value = "";
    if (els.filterMinSales) els.filterMinSales.value = "0";
    if (els.filterMallPreferred) els.filterMallPreferred.checked = false;
    if (els.filterQuickSearch) els.filterQuickSearch.value = "";
    if (els.sortBy) els.sortBy.value = "default";
    state.currentPage = 1;
    renderProducts();
  });

  // Event delegation for Video Queue toggle, Copy Link gốc & Copy Link Aff buttons
  els.productsGrid.addEventListener("click", (e) => {
    const toggleVideoBtn = e.target.closest(".btn-toggle-video-queue");
    if (toggleVideoBtn) {
      const key = toggleVideoBtn.dataset.cartKey || "";
      toggleProductByCartKey(key);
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
    const cb = e.target.closest(".cb-video-queue");
    if (cb) {
      const key = cb.dataset.cartKey || "";
      toggleProductByCartKey(key);
    }
  });

  // Video Studio & Floating Toolbar events
  if (els.btnSelectPageVideo) {
    els.btnSelectPageVideo.addEventListener("click", addVisiblePageToVideoCart);
  }
  if (els.btnClearVideoCart) {
    els.btnClearVideoCart.addEventListener("click", clearVideoCart);
  }
  if (els.btnStudioClearCart) {
    els.btnStudioClearCart.addEventListener("click", clearVideoCart);
  }
  if (els.btnScanMoreShops) {
    els.btnScanMoreShops.addEventListener("click", () => discoverCartMediaStats(true));
  }
  if (els.btnOpenVideoStudio) {
    els.btnOpenVideoStudio.addEventListener("click", () => openVideoStudioModal());
  }
  if (els.btnOpenVideoStudioHeader) {
    els.btnOpenVideoStudioHeader.addEventListener("click", () => openVideoStudioModal());
  }
  if (els.btnCloseVideoStudio) {
    els.btnCloseVideoStudio.addEventListener("click", closeVideoStudioModal);
  }
  if (els.videoStudioModal) {
    els.videoStudioModal.addEventListener("click", (e) => {
      if (e.target === els.videoStudioModal) closeVideoStudioModal();
    });
  }
  if (els.btnJumpToLibrary) {
    els.btnJumpToLibrary.addEventListener("click", () => {
      closeVideoStudioModal();
      openVideoLibraryModal();
    });
  }
  if (els.btnOpenVideoLibraryHeader) {
    els.btnOpenVideoLibraryHeader.addEventListener("click", () => openVideoLibraryModal());
  }
  if (els.btnCloseVideoLibrary) {
    els.btnCloseVideoLibrary.addEventListener("click", closeVideoLibraryModal);
  }
  if (els.videoLibraryModal) {
    els.videoLibraryModal.addEventListener("click", (e) => {
      if (e.target === els.videoLibraryModal) closeVideoLibraryModal();
    });
  }
  if (els.btnJumpToStudio) {
    els.btnJumpToStudio.addEventListener("click", () => {
      closeVideoLibraryModal();
      openVideoStudioModal();
    });
  }
  document.querySelectorAll(".library-filter-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.libraryFilter = btn.dataset.filter || "all";
      updateLibraryFilterButtonsUI();
      renderVideoLibrary();
    });
  });
  if (els.btnCleanupOldJobs) {
    els.btnCleanupOldJobs.addEventListener("click", handleCleanupOldJobs);
  }
  if (els.btnStartBatchGenerate) {
    els.btnStartBatchGenerate.addEventListener("click", startBatchGenerateVideos);
  }
  if (els.btnStudioUploadClip && els.studioUploadClipInput) {
    els.btnStudioUploadClip.addEventListener("click", () => els.studioUploadClipInput.click());
    els.studioUploadClipInput.addEventListener("change", (e) => {
      const files = Array.from(e.target.files || []);
      if (files.length) handleUploadUserClips(files);
      e.target.value = "";
    });
  }
  if (els.studioUploadedClipsList) {
    els.studioUploadedClipsList.addEventListener("click", (e) => {
      const rm = e.target.closest(".btn-remove-uploaded-clip");
      if (rm) {
        const cid = rm.dataset.clipId;
        state.uploadedUserClips = state.uploadedUserClips.filter((c) => c.clip_id !== cid);
        renderUploadedClipsList();
      }
    });
  }
  document.querySelectorAll(".studio-duration-preset").forEach((btn) => {
    btn.addEventListener("click", () => {
      const secs = Number(btn.dataset.seconds) || 30;
      if (els.studioDurationUnit) els.studioDurationUnit.value = "seconds";
      if (els.studioDurationInput) {
        els.studioDurationInput.min = "10";
        els.studioDurationInput.max = "180";
        els.studioDurationInput.step = "1";
        els.studioDurationInput.value = String(secs);
      }
      updateStudioDurationUI();
    });
  });
  if (els.studioDurationInput) {
    els.studioDurationInput.addEventListener("input", updateStudioDurationUI);
  }
  if (els.studioDurationUnit) {
    els.studioDurationUnit.addEventListener("change", () => {
      const unit = els.studioDurationUnit.value;
      const cur = Number(els.studioDurationInput?.value) || 30;
      if (unit === "minutes") {
        const mins = Math.min(3, Math.max(0.2, Math.round((cur / 60) * 10) / 10));
        if (els.studioDurationInput) {
          els.studioDurationInput.min = "0.2";
          els.studioDurationInput.max = "3";
          els.studioDurationInput.step = "0.1";
          els.studioDurationInput.value = String(mins);
        }
      } else {
        const secs = Math.min(180, Math.max(10, Math.round(cur * 60)));
        if (els.studioDurationInput) {
          els.studioDurationInput.min = "10";
          els.studioDurationInput.max = "180";
          els.studioDurationInput.step = "1";
          els.studioDurationInput.value = String(secs);
        }
      }
      updateStudioDurationUI();
    });
  }
  if (els.btnRefreshPublishJobs) {
    els.btnRefreshPublishJobs.addEventListener("click", () => fetchPublishJobs(true));
  }
  if (els.btnStartBatchPublish) {
    els.btnStartBatchPublish.addEventListener("click", startBatchPublishAll);
  }
  if (els.btnDownloadAllZip) {
    els.btnDownloadAllZip.addEventListener("click", downloadAllVideosZip);
  }
  if (els.studioCartList) {
    els.studioCartList.addEventListener("click", (e) => {
      const rmBtn = e.target.closest(".btn-remove-cart-item");
      if (rmBtn) {
        removeCartItemByKey(rmBtn.dataset.cartKey || "");
      }
    });
  }
  if (els.libraryJobsGrid) {
    els.libraryJobsGrid.addEventListener("click", (e) => {
      const copyCapBtn = e.target.closest(".btn-job-copy-caption");
      if (copyCapBtn) {
        handleCopyJobCaption(copyCapBtn.dataset.jobId);
        return;
      }
      const copyPinnedBtn = e.target.closest(".btn-job-copy-pinned");
      if (copyPinnedBtn) {
        handleCopyJobPinnedComment(copyPinnedBtn.dataset.jobId);
        return;
      }
      const saveBtn = e.target.closest(".btn-job-save-copy");
      if (saveBtn) {
        handleSaveJobCopy(saveBtn.dataset.jobId);
        return;
      }
      const pubNowBtn = e.target.closest(".btn-job-publish-now");
      if (pubNowBtn) {
        handlePublishJobNow(pubNowBtn.dataset.jobId);
        return;
      }
      const delBtn = e.target.closest(".btn-job-delete");
      if (delBtn) {
        handleDeletePublishJob(delBtn.dataset.jobId);
      }
    });
  }

  // Quick sample buttons in empty state
  document.querySelectorAll(".quick-sample").forEach((btn) => {
    btn.addEventListener("click", () => {
      els.searchInput.value = btn.textContent.trim();
      els.searchInput.focus();
    });
  });
}

// =========================================================================
// Multi-Session Video Cart (localStorage) & Batch Video Studio Dashboard
// =========================================================================

function getProductCartKey(item) {
  if (!item) return "";
  const shopId = String(item.shopId || item.shop_id || "").trim();
  const itemId = String(item.itemId || item.item_id || "").trim();
  if (shopId && itemId) return `${shopId}_${itemId}`;
  if (itemId) return `item_${itemId}`;
  if (item.offerLink) return String(item.offerLink).trim();
  return String(item.productName || "").trim().slice(0, 80);
}

function loadVideoCart() {
  try {
    const raw = localStorage.getItem(VIDEO_CART_STORAGE_KEY);
    const parsed = raw ? JSON.parse(raw) : [];
    state.videoCart = Array.isArray(parsed) ? parsed : [];
  } catch {
    state.videoCart = [];
  }
  updateVideoCartUI();
}

function saveVideoCart() {
  try {
    localStorage.setItem(VIDEO_CART_STORAGE_KEY, JSON.stringify(state.videoCart));
  } catch {
    // Ignore storage quota errors
  }
}

function isProductKeyInCart(cartKey) {
  if (!cartKey) return false;
  return state.videoCart.some((p) => getProductCartKey(p) === cartKey);
}

function toggleProductByCartKey(cartKey) {
  if (!cartKey) return;
  const idx = state.videoCart.findIndex((p) => getProductCartKey(p) === cartKey);
  if (idx >= 0) {
    state.videoCart.splice(idx, 1);
    saveVideoCart();
    updateVideoCartUI();
    renderProducts();
    showToast("Đã bỏ sản phẩm khỏi hàng đợi Video.");
    return;
  }
  const found =
    state.allProducts.find((p) => getProductCartKey(p) === cartKey) ||
    state.visibleProducts.find((p) => getProductCartKey(p) === cartKey);
  if (!found) return;
  state.videoCart.push({ ...found });
  saveVideoCart();
  updateVideoCartUI();
  renderProducts();
  showToast(`Đã thêm vào hàng đợi Video (${state.videoCart.length} sản phẩm)!`);
}

function addVisiblePageToVideoCart() {
  if (!state.visibleProducts.length) {
    showToast("Không có sản phẩm nào để chọn.", "error");
    return;
  }
  const pageSizeVal = els.pageSizeSelect ? els.pageSizeSelect.value : "24";
  const perPage = pageSizeVal === "all" ? state.visibleProducts.length : Math.max(1, Number(pageSizeVal) || 24);
  const startIdx = (state.currentPage - 1) * perPage;
  const pageItems = state.visibleProducts.slice(startIdx, startIdx + perPage);

  let added = 0;
  for (const item of pageItems) {
    const key = getProductCartKey(item);
    if (!isProductKeyInCart(key)) {
      state.videoCart.push({ ...item });
      added++;
    }
  }
  saveVideoCart();
  updateVideoCartUI();
  renderProducts();
  if (added > 0) {
    showToast(`Đã thêm ${added} sản phẩm vào hàng đợi Video (Tổng: ${state.videoCart.length})!`);
  } else {
    showToast("Tất cả sản phẩm trên trang này đã có trong hàng đợi Video.");
  }
}

function removeCartItemByKey(cartKey) {
  state.videoCart = state.videoCart.filter((p) => getProductCartKey(p) !== cartKey);
  saveVideoCart();
  updateVideoCartUI();
  renderStudioCartList();
  renderProducts();
}

function clearVideoCart() {
  if (!state.videoCart.length) return;
  state.videoCart = [];
  saveVideoCart();
  updateVideoCartUI();
  renderStudioCartList();
  renderProducts();
  showToast("Đã xóa sạch giỏ sản phẩm Video.");
}

function updateVideoCartUI() {
  const count = state.videoCart.length;
  if (els.headerVideoCartBadge) els.headerVideoCartBadge.textContent = String(count);
  if (els.floatingCartCount) els.floatingCartCount.textContent = String(count);
  if (els.tabQueueCount) els.tabQueueCount.textContent = String(count);
  if (els.studioCartListCount) els.studioCartListCount.textContent = String(count);
  if (els.btnOpenVideoStudioLabel) {
    els.btnOpenVideoStudioLabel.textContent = `Tạo & Đăng Video Hàng Loạt (${count} sản phẩm)`;
  }
  if (els.videoFloatingBar) {
    els.videoFloatingBar.classList.toggle("hidden", count === 0);
  }
}

function renderStudioCartList() {
  if (!els.studioCartList) return;
  if (!state.videoCart.length) {
    els.studioCartList.innerHTML = `
      <div class="rounded-xl border border-dashed border-slate-300 bg-slate-50 p-6 text-center text-xs text-slate-500">
        Chưa có sản phẩm nào trong giỏ Video. Hãy tích chọn sản phẩm trên danh sách tìm kiếm!
      </div>
    `;
    return;
  }

  els.studioCartList.innerHTML = state.videoCart
    .map((item, idx) => {
      const key = getProductCartKey(item);
      const mediaKey = `${item.shopId || ""}_${item.itemId || ""}`;
      const stats = state.studioMediaStats[mediaKey];
      const localImgCount = Array.isArray(item.images) && item.images.length ? item.images.length : item.imageUrl ? 1 : 0;
      const localVidCount = Array.isArray(item.videos) ? item.videos.length : 0;
      const vidCount = stats ? stats.total_videos : localVidCount;
      const segCount = stats ? (stats.estimated_real_segments || vidCount * 2) : localVidCount * 2;
      const shopsCount = stats ? (stats.shops_scanned || 1) : 1;
      const imgCount = stats ? Math.max(stats.total_images, localImgCount) : localImgCount;
      const mediaBadge = stats
        ? `<span class="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10.5px] font-semibold ${
            segCount > 0 ? "bg-emerald-50 text-emerald-700 border border-emerald-200" : "bg-slate-100 text-slate-600 border border-slate-200"
          }">🎬 Đã gom ${segCount} cảnh quay thật từ ${shopsCount} shop + ${imgCount} ảnh</span>`
        : `<span class="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10.5px] font-medium bg-slate-100 text-slate-500 border border-slate-200">🔍 Đang quét video xuyên shop + ${imgCount} ảnh...</span>`;

      return `
        <div class="flex items-center gap-3 p-2.5 rounded-xl border border-slate-200 bg-white hover:border-shopee-200 transition">
          <span class="text-xs font-bold text-slate-400 w-5 text-center">${idx + 1}</span>
          <img
            src="${escapeHtml(item.imageUrl || "")}"
            alt=""
            class="w-12 h-12 rounded-lg object-cover border border-slate-200 shrink-0 bg-slate-100"
          />
          <div class="flex-1 min-w-0">
            <p class="text-xs font-semibold text-slate-900 truncate">${escapeHtml(item.productName || "Sản phẩm Shopee")}</p>
            <div class="flex flex-wrap items-center gap-2 mt-0.5 text-[11px] text-slate-500">
              <span class="font-bold text-slate-800">${escapeHtml(formatVND(item.priceMin || item.price))}</span>
              <span class="text-shopee-600 font-bold">HH ${escapeHtml(item.commissionRate || 0)}%</span>
              <span>Đã bán ${escapeHtml(formatSales(item.sales))}</span>
            </div>
            <div class="mt-1">${mediaBadge}</div>
          </div>
          <button
            type="button"
            class="btn-remove-cart-item p-1.5 rounded-lg text-slate-400 hover:text-red-600 hover:bg-red-50 transition"
            data-cart-key="${escapeHtml(key)}"
            title="Xóa khỏi giỏ"
          >
            <i data-lucide="trash-2" class="w-4 h-4"></i>
          </button>
        </div>
      `;
    })
    .join("");
  refreshIcons();
}

function renderUploadedClipsList() {
  if (!els.studioUploadedClipsList) return;
  if (!state.uploadedUserClips.length) {
    els.studioUploadedClipsList.innerHTML = `<span>Chưa có clip riêng nào (tùy chọn, tối đa 25MB/clip).</span>`;
    return;
  }
  els.studioUploadedClipsList.innerHTML = state.uploadedUserClips
    .map(
      (c) => `
      <span class="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-emerald-50 text-emerald-800 border border-emerald-200 font-semibold">
        <span>🎥 ${escapeHtml(c.filename)}</span>
        <button type="button" class="btn-remove-uploaded-clip text-emerald-600 hover:text-red-600" data-clip-id="${escapeHtml(c.clip_id)}" title="Gỡ clip">✕</button>
      </span>
    `
    )
    .join("");
}

async function handleUploadUserClips(files) {
  for (const file of files) {
    const fd = new FormData();
    fd.append("file", file);
    try {
      showToast(`Đang tải lên ${file.name}...`, "success", 2200);
      const res = await apiFetch("/api/videos/upload-clip", {
        method: "POST",
        body: fd,
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(data.detail || `Tải clip thất bại (HTTP ${res.status})`);
      }
      state.uploadedUserClips.push({
        clip_id: data.clip_id,
        filename: data.filename || file.name,
        size_bytes: data.size_bytes || file.size,
      });
      renderUploadedClipsList();
      showToast(`Đã tải lên clip thật: ${data.filename || file.name}!`);
    } catch (err) {
      showToast(err.message || `Không thể tải ${file.name}.`, "error", 4500);
    }
  }
}

async function discoverCartMediaStats(forceDeepScan = false) {
  if (!state.videoCart.length) return;
  if (forceDeepScan && els.btnScanMoreShops) {
    els.btnScanMoreShops.disabled = true;
    showToast("Đang quét thêm video review thật từ top shop bán chạy cùng sản phẩm...", "success", 2800);
  }
  try {
    const res = await apiFetch("/api/videos/discover-media", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        products: state.videoCart,
        sibling_products: state.allProducts || [],
        max_shops: forceDeepScan ? 7 : 5,
      }),
    });
    if (!res.ok) return;
    const data = await res.json().catch(() => ({}));
    for (const m of data.media || []) {
      const mk = `${m.shopId || ""}_${m.itemId || ""}`;
      state.studioMediaStats[mk] = m;
    }
    renderStudioCartList();
    if (forceDeepScan) {
      showToast("Đã cập nhật danh sách cảnh quay thật từ đa shop!");
    }
  } catch {
    // Silent fallback
  } finally {
    if (els.btnScanMoreShops) els.btnScanMoreShops.disabled = false;
  }
}

function openVideoStudioModal() {
  if (els.studioSubIdInput && els.subIdInput && !els.studioSubIdInput.value.trim()) {
    els.studioSubIdInput.value = els.subIdInput.value.trim();
  }
  renderStudioCartList();
  renderUploadedClipsList();
  if (els.videoStudioModal) {
    els.videoStudioModal.classList.remove("hidden");
    refreshIcons();
  }
  discoverCartMediaStats(false);
  fetchPublishJobs(false);
}

function closeVideoStudioModal() {
  if (els.videoStudioModal) {
    els.videoStudioModal.classList.add("hidden");
  }
}

function openVideoLibraryModal() {
  if (els.videoLibraryModal) {
    els.videoLibraryModal.classList.remove("hidden");
    refreshIcons();
  }
  updateLibraryFilterButtonsUI();
  fetchPublishJobs(false);
  startLibraryPolling();
}

function closeVideoLibraryModal() {
  if (els.videoLibraryModal) {
    els.videoLibraryModal.classList.add("hidden");
  }
  stopLibraryPolling();
}

function startLibraryPolling() {
  stopLibraryPolling();
  state.libraryPollTimer = setInterval(() => {
    if (els.videoLibraryModal && !els.videoLibraryModal.classList.contains("hidden")) {
      fetchPublishJobs(false);
    }
  }, 3000);
  state.libraryCountdownTimer = setInterval(() => {
    if (els.videoLibraryModal && !els.videoLibraryModal.classList.contains("hidden")) {
      tickLibraryCountdowns();
    }
  }, 1000);
}

function stopLibraryPolling() {
  if (state.libraryPollTimer) {
    clearInterval(state.libraryPollTimer);
    state.libraryPollTimer = null;
  }
  if (state.libraryCountdownTimer) {
    clearInterval(state.libraryCountdownTimer);
    state.libraryCountdownTimer = null;
  }
}

function formatRemainingCountdown(expiresAtIso, fallbackSeconds = 0) {
  let rem = fallbackSeconds;
  if (expiresAtIso) {
    const expMs = Date.parse(expiresAtIso);
    if (!Number.isNaN(expMs)) {
      rem = Math.max(0, Math.floor((expMs - Date.now()) / 1000));
    }
  }
  if (rem <= 0) return "Đã hết hạn lưu tạm";
  const hrs = Math.floor(rem / 3600);
  const mins = Math.floor((rem % 3600) / 60);
  const secs = rem % 60;
  if (hrs > 0) return `Còn ${hrs}g ${String(mins).padStart(2, "0")}p`;
  return `Còn ${mins}p ${String(secs).padStart(2, "0")}s`;
}

function formatFileSizeMB(bytes) {
  const num = Number(bytes) || 0;
  if (num <= 0) return "";
  return `${(num / (1024 * 1024)).toFixed(1)} MB`;
}

function tickLibraryCountdowns() {
  if (!els.libraryJobsGrid) return;
  els.libraryJobsGrid.querySelectorAll("[data-expires-at]").forEach((el) => {
    const exp = el.dataset.expiresAt;
    if (exp) {
      el.textContent = `⏳ ${formatRemainingCountdown(exp)}`;
    }
  });
}

function updateLibraryFilterButtonsUI() {
  document.querySelectorAll(".library-filter-btn").forEach((btn) => {
    const isActive = (btn.dataset.filter || "all") === state.libraryFilter;
    btn.className = isActive
      ? "library-filter-btn px-3 py-1.5 rounded-xl text-xs font-bold bg-slate-900 text-white transition"
      : "library-filter-btn px-3 py-1.5 rounded-xl text-xs font-semibold bg-slate-100 text-slate-700 hover:bg-slate-200 transition";
  });
}

function getSelectedTargetDurationSeconds() {
  const raw = Number(els.studioDurationInput?.value);
  const unit = els.studioDurationUnit ? els.studioDurationUnit.value : "seconds";
  if (Number.isNaN(raw) || raw <= 0) return 30;
  const secs = unit === "minutes" ? raw * 60 : raw;
  return Math.round(Math.max(10, Math.min(180, secs)) * 10) / 10;
}

function updateStudioDurationUI() {
  const secs = getSelectedTargetDurationSeconds();
  const scenes = Math.max(4, Math.min(20, Math.round(secs / 4.2)));
  const words = Math.round(secs * 3.5);
  if (els.studioDurationHint) {
    els.studioDurationHint.textContent = `≈ ${scenes} phân cảnh • ~${words} từ (${Math.round(secs)}s)`;
  }
  document.querySelectorAll(".studio-duration-preset").forEach((btn) => {
    const isMatch = Math.abs(Number(btn.dataset.seconds) - secs) < 0.5;
    btn.className = isMatch
      ? "studio-duration-preset px-2.5 py-1.5 rounded-lg border border-shopee-500 bg-shopee-50 text-shopee-700 font-bold transition"
      : "studio-duration-preset px-2.5 py-1.5 rounded-lg border border-slate-200 bg-white text-slate-700 font-semibold hover:bg-slate-50 transition";
  });
}

async function startBatchGenerateVideos() {
  if (state.isGeneratingVideos) return;
  if (!state.videoCart.length) {
    showToast("Giỏ sản phẩm Video đang trống. Hãy chọn ít nhất 1 sản phẩm!", "error");
    return;
  }

  const platforms = Array.from(document.querySelectorAll(".studio-platform-cb:checked")).map((cb) => cb.value);
  if (!platforms.length) {
    showToast("Vui lòng chọn ít nhất 1 nền tảng đăng video.", "error");
    return;
  }

  const publishMode =
    document.querySelector('input[name="studio-publish-mode"]:checked')?.value || "auto";
  const voice = els.studioVoiceSelect ? els.studioVoiceSelect.value : "vi-VN-HoaiMyNeural";
  const subId = (els.studioSubIdInput ? els.studioSubIdInput.value : "").trim();
  const targetDurationSeconds = getSelectedTargetDurationSeconds();
  const includeBgm = els.studioIncludeBgm ? Boolean(els.studioIncludeBgm.checked) : true;
  const preferReviewVideos = els.studioPreferReviewVideos
    ? Boolean(els.studioPreferReviewVideos.checked)
    : true;
  const contentAngle = els.studioContentAngle ? els.studioContentAngle.value : "auto_rotate";
  const userClipIds = state.uploadedUserClips.map((c) => c.clip_id);
  const delayMin = Math.max(0, Number(els.studioDelayMin?.value ?? 3));
  const delayMax = Math.max(delayMin, Number(els.studioDelayMax?.value ?? 5));
  const manualConfirm = Boolean(els.studioManualConfirm?.checked);
  const tiktokToken = (els.studioTiktokToken ? els.studioTiktokToken.value : "").trim();
  const tiktokPostMode = els.studioTiktokPostMode ? els.studioTiktokPostMode.value : "DIRECT_POST";
  const autoStartPublish = Boolean(els.studioAutoStartPublish?.checked);

  state.isGeneratingVideos = true;
  if (els.btnStartBatchGenerate) els.btnStartBatchGenerate.disabled = true;
  if (els.btnGenIcon) els.btnGenIcon.classList.add("hidden");
  if (els.btnGenSpinner) els.btnGenSpinner.classList.remove("hidden");
  if (els.btnGenLabel) els.btnGenLabel.textContent = "Đang khởi tạo hàng đợi dựng Video...";

  try {
    const res = await apiFetch("/api/videos/batch-generate", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        products: state.videoCart,
        sub_id: subId,
        voice,
        platforms,
        publish_mode: publishMode,
        delay_min_minutes: delayMin,
        delay_max_minutes: delayMax,
        manual_confirm: manualConfirm,
        tiktok_access_token: tiktokToken,
        tiktok_post_mode: tiktokPostMode,
        target_duration_seconds: targetDurationSeconds,
        include_bgm: includeBgm,
        prefer_review_videos: preferReviewVideos,
        content_angle: contentAngle,
        sibling_products: state.allProducts || [],
        user_clip_ids: userClipIds,
        auto_start_publish: autoStartPublish,
      }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(data.detail || `Không thể khởi tạo dựng video (HTTP ${res.status})`);
    }
    showToast(
      `Đã đưa ${data.count || state.videoCart.length} video vào xưởng dựng! Chuyển sang Kho Video Đã Tạo để theo dõi.`,
      "success",
      4500
    );
    closeVideoStudioModal();
    state.libraryFilter = "all";
    openVideoLibraryModal();
  } catch (err) {
    showToast(err.message || "Lỗi khởi tạo dựng Video.", "error", 5000);
  } finally {
    state.isGeneratingVideos = false;
    if (els.btnStartBatchGenerate) els.btnStartBatchGenerate.disabled = false;
    if (els.btnGenIcon) els.btnGenIcon.classList.remove("hidden");
    if (els.btnGenSpinner) els.btnGenSpinner.classList.add("hidden");
    if (els.btnGenLabel) els.btnGenLabel.textContent = "Bắt đầu Dựng Video Hàng Loạt";
  }
}

function updateLibraryBadges() {
  const jobs = state.publishJobs || [];
  const total = jobs.length;
  const generating = jobs.filter((j) => j.status === "queued" || j.status === "generating").length;
  const ready = jobs.filter((j) => j.status === "ready" || j.status === "processing").length;
  const published = jobs.filter((j) => j.status === "published").length;

  if (els.headerVideoLibraryBadge) els.headerVideoLibraryBadge.textContent = String(total);
  if (els.studioJumpLibraryCount) els.studioJumpLibraryCount.textContent = String(total);
  if (els.libraryTotalCount) els.libraryTotalCount.textContent = String(total);
  if (els.libCountAll) els.libCountAll.textContent = String(total);
  if (els.libCountGenerating) els.libCountGenerating.textContent = String(generating);
  if (els.libCountReady) els.libCountReady.textContent = String(ready);
  if (els.libCountPublished) els.libCountPublished.textContent = String(published);
}

async function fetchPublishJobs(showFeedback = false) {
  try {
    const res = await apiFetch("/api/publish/jobs");
    if (!res.ok) return;
    const data = await res.json();
    state.publishJobs = Array.isArray(data.jobs) ? data.jobs : [];
    state.bridgeStatus = data.bridge_status || { connected: false, publish_connected: false };

    updateLibraryBadges();
    updateStudioBridgeBadge();

    // Never interrupt active video playback or user typing inside an open edit box during background poll
    const activeEl = document.activeElement;
    const isEditingField =
      activeEl &&
      els.libraryJobsGrid &&
      els.libraryJobsGrid.contains(activeEl) &&
      (activeEl.tagName === "TEXTAREA" || activeEl.tagName === "INPUT");
    const isVideoPlaying =
      els.libraryJobsGrid &&
      Array.from(els.libraryJobsGrid.querySelectorAll("video")).some((v) => !v.paused && !v.ended);

    if ((!isEditingField && !isVideoPlaying) || showFeedback) {
      renderVideoLibrary();
    } else {
      tickLibraryCountdowns();
    }
    if (showFeedback) {
      showToast("Đã làm mới Kho Video Đã Tạo.");
    }
  } catch {
    // Ignore transient polling errors
  }
}

function updateStudioBridgeBadge() {
  if (!els.studioBridgeBadge) return;
  const connected = Boolean(state.bridgeStatus?.publish_connected || state.bridgeStatus?.connected);
  if (connected) {
    els.studioBridgeBadge.className =
      "inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full font-semibold bg-emerald-100 text-emerald-800 border border-emerald-200";
    els.studioBridgeBadge.textContent = "🟢 Chrome Extension Bridge sẵn sàng đăng";
  } else {
    els.studioBridgeBadge.className =
      "inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full font-semibold bg-amber-100 text-amber-800 border border-amber-200";
    els.studioBridgeBadge.textContent = "🟠 Extension Bridge offline (vẫn xem & tải .mp4/.zip bình thường)";
  }
}

function getJobStatusBadgeHtml(status) {
  const map = {
    queued: {
      cls: "bg-slate-100 text-slate-700 border-slate-200",
      label: "⏳ Xếp hàng",
    },
    generating: {
      cls: "bg-blue-50 text-blue-700 border-blue-200 animate-pulse",
      label: "🎬 Đang dựng...",
    },
    ready: {
      cls: "bg-emerald-50 text-emerald-700 border-emerald-200",
      label: "✅ Sẵn sàng",
    },
    processing: {
      cls: "bg-indigo-50 text-indigo-700 border-indigo-200 animate-pulse",
      label: "🚀 Đang đăng...",
    },
    published: {
      cls: "bg-teal-50 text-teal-800 border-teal-200",
      label: "🎉 Đã đăng",
    },
    failed: {
      cls: "bg-red-50 text-red-700 border-red-200",
      label: "❌ Lỗi",
    },
  };
  const info = map[status] || map.queued;
  return `<span class="inline-flex items-center px-2 py-0.5 rounded-full text-[10.5px] font-bold border ${info.cls}">${info.label}</span>`;
}

function formatPlatformLabel(p) {
  if (p === "tiktok") return "TikTok";
  if (p === "shopee_video") return "Shopee Video";
  if (p === "facebook_reels") return "FB Reels";
  return p;
}

function formatAngleShortLabel(angleKey, fullLabel) {
  const shortMap = {
    pain_solution: "Nỗi đau & Giải pháp",
    deal_hunter: "Bóc giá hời",
    authentic_review: "Đập hộp chân thực",
    curiosity_myth: "Cảnh báo & Tò mò",
    use_case_gift: "Tình huống / Quà tặng",
    auto_rotate: "Đa phong cách",
  };
  return shortMap[angleKey] || fullLabel || "Review thật";
}

function getFilteredLibraryJobs() {
  const jobs = state.publishJobs || [];
  if (state.libraryFilter === "generating") {
    return jobs.filter((j) => j.status === "queued" || j.status === "generating");
  }
  if (state.libraryFilter === "ready") {
    return jobs.filter((j) => j.status === "ready" || j.status === "processing");
  }
  if (state.libraryFilter === "published") {
    return jobs.filter((j) => j.status === "published");
  }
  return jobs;
}

function renderVideoLibrary() {
  if (!els.libraryJobsGrid) return;
  const filtered = getFilteredLibraryJobs();

  if (!filtered.length) {
    els.libraryJobsGrid.innerHTML = `
      <div class="col-span-full rounded-2xl border border-dashed border-slate-300 bg-white p-10 text-center space-y-2.5">
        <div class="w-12 h-12 mx-auto rounded-2xl bg-slate-100 text-slate-400 flex items-center justify-center">
          <i data-lucide="film" class="w-6 h-6"></i>
        </div>
        <p class="text-sm font-bold text-slate-700">Chưa có video nào trong mục này</p>
        <p class="text-xs text-slate-500">Bấm <strong>Xưởng Tạo Video</strong> để chọn sản phẩm và dựng video Affiliate 1080×1920 tự động.</p>
      </div>
    `;
    refreshIcons();
    return;
  }

  els.libraryJobsGrid.innerHTML = filtered
    .map((job) => {
      const prod = job.product_info || {};
      const prodName = prod.productName || job.job_id;
      const fileExists = job.video_exists !== undefined ? Boolean(job.video_exists) : Boolean(job.video_url);
      const canPlay = fileExists && Boolean(job.video_url) && ["ready", "processing", "published"].includes(job.status);
      const durText =
        job.duration_seconds > 0
          ? `${Math.round(job.duration_seconds)}s`
          : job.target_duration_seconds
          ? `~${Math.round(job.target_duration_seconds)}s`
          : "";
      const sizeText = formatFileSizeMB(job.file_size_bytes);
      const angleLabel = formatAngleShortLabel(job.content_angle, job.content_angle_label);
      const countdownText =
        canPlay && job.expires_at
          ? formatRemainingCountdown(job.expires_at, job.remaining_seconds || 0)
          : canPlay
          ? "Lưu tạm 2 giờ"
          : job.status === "generating" || job.status === "queued"
          ? "Đang xử lý..."
          : "File tạm đã hết hạn";

      const selectedPlats = new Set(job.platforms || ["tiktok"]);
      const platformStatusTags = (job.platforms || [])
        .map((p) => {
          const pRes = (job.platform_results && job.platform_results[p]) || {};
          const pStatus = pRes.status || "pending";
          if (pStatus === "pending") return "";
          const color =
            pStatus === "published"
              ? "bg-emerald-50 text-emerald-700 border-emerald-200"
              : pStatus === "waiting_manual_confirm"
              ? "bg-amber-50 text-amber-800 border-amber-200"
              : pStatus === "failed"
              ? "bg-red-50 text-red-700 border-red-200"
              : "bg-blue-50 text-blue-700 border-blue-200";
          const link = pRes.post_url
            ? ` <a href="${escapeHtml(pRes.post_url)}" target="_blank" rel="noopener noreferrer" class="underline font-bold">Mở</a>`
            : "";
          return `<span class="inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-[10px] font-semibold border ${color}">${escapeHtml(
            formatPlatformLabel(p)
          )}: ${escapeHtml(pStatus)}${link}</span>`;
        })
        .filter(Boolean)
        .join("");

      const videoArea = canPlay
        ? `
          <div class="relative bg-slate-950 aspect-[9/16] max-h-[380px] w-full flex items-center justify-center overflow-hidden">
            <video
              src="${escapeHtml(job.video_url)}"
              controls
              playsinline
              preload="metadata"
              class="w-full h-full object-contain bg-black"
            ></video>
            <div class="absolute top-2 left-2 flex items-center gap-1 pointer-events-none">
              ${durText ? `<span class="px-2 py-0.5 rounded-md bg-black/75 text-white text-[10.5px] font-bold backdrop-blur-xs">⏱ ${escapeHtml(durText)}</span>` : ""}
              ${sizeText ? `<span class="px-2 py-0.5 rounded-md bg-black/75 text-slate-200 text-[10.5px] font-semibold backdrop-blur-xs">${escapeHtml(sizeText)}</span>` : ""}
            </div>
            <div class="absolute top-2 right-2 pointer-events-none">
              ${getJobStatusBadgeHtml(job.status)}
            </div>
          </div>
        `
        : `
          <div class="relative bg-slate-900 aspect-[9/16] max-h-[260px] w-full flex flex-col items-center justify-center p-4 text-center text-white gap-2">
            ${
              job.status === "generating" || job.status === "queued"
                ? `<span class="w-8 h-8 border-3 border-white/25 border-t-orange-400 rounded-full animate-spin"></span>
                   <p class="text-xs font-bold text-orange-300">${job.status === "generating" ? "Đang dựng video AI 1080×1920..." : "Đang chờ tới lượt dựng..."}</p>`
                : `<i data-lucide="alert-triangle" class="w-8 h-8 text-red-400"></i>
                   <p class="text-xs font-bold text-red-300">${job.status === "failed" ? "Dựng video thất bại" : "File .mp4 tạm đã hết hạn sau 2 giờ"}</p>`
            }
            <div class="absolute top-2 right-2">${getJobStatusBadgeHtml(job.status)}</div>
          </div>
        `;

      return `
        <article class="bg-white rounded-2xl border border-slate-200 shadow-xs hover:shadow-md transition flex flex-col overflow-hidden">
          ${videoArea}

          <div class="p-3.5 flex-1 flex flex-col justify-between gap-3">
            <!-- Title + Angle + Countdown -->
            <div class="space-y-1.5">
              <div class="flex flex-wrap items-center justify-between gap-1.5 text-[10.5px]">
                <span class="px-2 py-0.5 rounded-md bg-orange-50 text-shopee-700 border border-orange-200 font-bold truncate max-w-[60%]">
                  🎭 ${escapeHtml(angleLabel)}
                </span>
                <span
                  class="font-semibold ${canPlay ? "text-slate-600" : "text-red-600"}"
                  ${canPlay && job.expires_at ? `data-expires-at="${escapeHtml(job.expires_at)}"` : ""}
                >⏳ ${escapeHtml(countdownText)}</span>
              </div>

              <h4 class="text-xs sm:text-sm font-bold text-slate-900 line-clamp-2 leading-snug" title="${escapeHtml(prodName)}">
                ${escapeHtml(prodName)}
              </h4>

              ${
                job.real_video_scenes > 0 || job.scene_count > 0
                  ? `<p class="text-[11px] text-slate-500">
                      🎬 ${escapeHtml(job.scene_count || 0)} cảnh${
                        job.real_video_scenes > 0 ? ` (${escapeHtml(job.real_video_scenes)} cảnh quay thật)` : ""
                      }${job.shops_scanned > 1 ? ` • ${escapeHtml(job.shops_scanned)} shop` : ""}
                    </p>`
                  : ""
              }

              ${platformStatusTags ? `<div class="flex flex-wrap gap-1 pt-0.5">${platformStatusTags}</div>` : ""}

              ${
                job.error_message
                  ? `<div class="rounded-lg bg-red-50 border border-red-200 px-2.5 py-1.5 text-[11px] text-red-700">${escapeHtml(
                      job.error_message
                    )}</div>`
                  : ""
              }
            </div>

            <!-- 1-Tap Action Buttons -->
            <div class="space-y-2 pt-2 border-t border-slate-100">
              ${
                canPlay
                  ? `
                <div class="grid grid-cols-2 gap-1.5">
                  <a
                    href="${escapeHtml(job.video_url)}"
                    download="${escapeHtml(job.job_id)}.mp4"
                    class="inline-flex items-center justify-center gap-1 px-2.5 py-2 rounded-xl bg-slate-900 hover:bg-slate-800 text-white text-xs font-bold transition"
                  >
                    <i data-lucide="download" class="w-3.5 h-3.5"></i>
                    <span>Tải .mp4</span>
                  </a>
                  <button
                    type="button"
                    class="btn-job-copy-caption inline-flex items-center justify-center gap-1 px-2.5 py-2 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-800 text-xs font-bold transition"
                    data-job-id="${escapeHtml(job.job_id)}"
                  >
                    <i data-lucide="copy" class="w-3.5 h-3.5"></i>
                    <span>Copy Caption</span>
                  </button>
                </div>

                <button
                  type="button"
                  class="btn-job-copy-pinned w-full inline-flex items-center justify-center gap-1.5 px-3 py-2 rounded-xl bg-orange-50 hover:bg-orange-100 text-shopee-700 border border-orange-200 text-xs font-bold transition"
                  data-job-id="${escapeHtml(job.job_id)}"
                >
                  <i data-lucide="pin" class="w-3.5 h-3.5"></i>
                  <span>Copy Bình luận ghim (s.shopee.vn)</span>
                </button>

                <!-- Inline Channel Picker + Publish Now -->
                <div class="rounded-xl bg-slate-50 border border-slate-200 p-2 space-y-1.5">
                  <div class="flex flex-wrap items-center justify-between gap-1 text-[11px] text-slate-700">
                    <label class="inline-flex items-center gap-1 cursor-pointer">
                      <input type="checkbox" class="job-plat-cb-${escapeHtml(job.job_id)} accent-slate-900" value="tiktok" ${selectedPlats.has("tiktok") ? "checked" : ""} />
                      <span>TikTok</span>
                    </label>
                    <label class="inline-flex items-center gap-1 cursor-pointer">
                      <input type="checkbox" class="job-plat-cb-${escapeHtml(job.job_id)} accent-shopee-500" value="shopee_video" ${selectedPlats.has("shopee_video") ? "checked" : ""} />
                      <span>Shopee</span>
                    </label>
                    <label class="inline-flex items-center gap-1 cursor-pointer">
                      <input type="checkbox" class="job-plat-cb-${escapeHtml(job.job_id)} accent-blue-600" value="facebook_reels" ${selectedPlats.has("facebook_reels") ? "checked" : ""} />
                      <span>Reels</span>
                    </label>
                  </div>
                  <div class="flex items-center gap-1.5">
                    <button
                      type="button"
                      class="btn-job-publish-now flex-1 inline-flex items-center justify-center gap-1.5 px-3 py-2 rounded-lg bg-gradient-to-r from-emerald-600 to-teal-600 hover:from-emerald-700 hover:to-teal-700 text-white text-xs font-bold transition"
                      data-job-id="${escapeHtml(job.job_id)}"
                    >
                      <i data-lucide="send" class="w-3.5 h-3.5"></i>
                      <span>Đăng ngay</span>
                    </button>
                    <button
                      type="button"
                      class="btn-job-delete px-2.5 py-2 rounded-lg bg-white hover:bg-red-50 text-slate-500 hover:text-red-600 border border-slate-200 text-xs font-semibold transition"
                      data-job-id="${escapeHtml(job.job_id)}"
                      title="Xóa video này"
                    >
                      <i data-lucide="trash-2" class="w-3.5 h-3.5"></i>
                    </button>
                  </div>
                </div>

                <!-- Expandable Caption / Pinned Comment Editor -->
                <details class="rounded-xl border border-slate-200 bg-slate-50/70 p-2 text-xs">
                  <summary class="cursor-pointer font-semibold text-slate-700 hover:text-shopee-600 select-none">
                    ✏️ Sửa Caption &amp; Bình luận ghim
                  </summary>
                  <div class="mt-2 space-y-2">
                    <div>
                      <label class="block text-[11px] font-semibold text-slate-600 mb-0.5">Caption + Hashtag:</label>
                      <textarea
                        id="job-caption-${escapeHtml(job.job_id)}"
                        rows="3"
                        class="w-full px-2.5 py-1.5 rounded-lg bg-white border border-slate-200 text-[11.5px] text-slate-800 focus:outline-none focus:border-shopee-500"
                      >${escapeHtml(job.caption || "")}</textarea>
                    </div>
                    <div>
                      <label class="block text-[11px] font-semibold text-slate-600 mb-0.5">Bình luận ghim:</label>
                      <textarea
                        id="job-pinned-${escapeHtml(job.job_id)}"
                        rows="2"
                        class="w-full px-2.5 py-1.5 rounded-lg bg-white border border-slate-200 text-[11.5px] text-slate-800 focus:outline-none focus:border-shopee-500"
                      >${escapeHtml(job.pinned_comment || "")}</textarea>
                    </div>
                    <button
                      type="button"
                      class="btn-job-save-copy w-full inline-flex items-center justify-center gap-1.5 px-3 py-1.5 rounded-lg bg-slate-900 hover:bg-slate-800 text-white text-xs font-bold transition"
                      data-job-id="${escapeHtml(job.job_id)}"
                    >
                      <i data-lucide="save" class="w-3.5 h-3.5"></i>
                      <span>Lưu thay đổi</span>
                    </button>
                  </div>
                </details>
              `
                  : `
                <div class="flex justify-end">
                  <button
                    type="button"
                    class="btn-job-delete inline-flex items-center gap-1 px-3 py-1.5 rounded-lg bg-red-50 hover:bg-red-100 text-red-700 border border-red-200 text-xs font-semibold transition"
                    data-job-id="${escapeHtml(job.job_id)}"
                  >
                    <i data-lucide="trash-2" class="w-3.5 h-3.5"></i>
                    <span>Xóa</span>
                  </button>
                </div>
              `
              }
            </div>
          </div>
        </article>
      `;
    })
    .join("");
  refreshIcons();
}

async function handleSaveJobCopy(jobId) {
  const capEl = document.getElementById(`job-caption-${jobId}`);
  const pinEl = document.getElementById(`job-pinned-${jobId}`);
  if (!capEl || !pinEl) return;

  try {
    const res = await apiFetch(`/api/publish/jobs/${encodeURIComponent(jobId)}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        caption: capEl.value,
        pinned_comment: pinEl.value,
      }),
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error(err.detail || `HTTP ${res.status}`);
    }
    showToast("Đã lưu thay đổi Caption & Bình luận ghim!");
    await fetchPublishJobs(false);
  } catch (err) {
    showToast(err.message || "Không thể lưu nội dung.", "error");
  }
}

async function handleCopyJobCaption(jobId) {
  const capEl = document.getElementById(`job-caption-${jobId}`);
  const job = state.publishJobs.find((j) => j.job_id === jobId);
  const text = (capEl ? capEl.value : job?.caption || "").trim();
  if (!text) {
    showToast("Caption đang trống.", "error");
    return;
  }
  await copyToClipboard(text);
  showToast("Đã copy Caption + Hashtag vào Clipboard!");
}

async function handleCopyJobPinnedComment(jobId) {
  const pinEl = document.getElementById(`job-pinned-${jobId}`);
  const job = state.publishJobs.find((j) => j.job_id === jobId);
  const text = (pinEl ? pinEl.value : job?.pinned_comment || "").trim();
  if (!text) {
    showToast("Bình luận ghim đang trống.", "error");
    return;
  }
  await copyToClipboard(text);
  showToast("Đã copy Bình luận ghim (kèm link Affiliate)!");
}

async function handlePublishJobNow(jobId) {
  const platCbs = Array.from(document.querySelectorAll(`.job-plat-cb-${jobId}:checked`)).map((cb) => cb.value);
  try {
    if (platCbs.length > 0) {
      await apiFetch(`/api/publish/jobs/${encodeURIComponent(jobId)}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ platforms: platCbs }),
      });
    }
    showToast("Đang gửi lệnh đăng video qua Chrome Extension Bridge...", "success", 3500);
    const res = await apiFetch(`/api/publish/jobs/${encodeURIComponent(jobId)}/publish-now`, {
      method: "POST",
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(data.detail || `Đăng video thất bại (HTTP ${res.status})`);
    }
    showToast("Hoàn tất gửi tác vụ đăng video!");
    await fetchPublishJobs(false);
  } catch (err) {
    showToast(err.message || "Đăng video thất bại.", "error", 5000);
    await fetchPublishJobs(false);
  }
}

async function handleDeletePublishJob(jobId) {
  try {
    const res = await apiFetch(`/api/publish/jobs/${encodeURIComponent(jobId)}`, {
      method: "DELETE",
    });
    if (!res.ok) return;
    showToast("Đã xóa video khỏi Kho.");
    await fetchPublishJobs(false);
  } catch {
    showToast("Không thể xóa video.", "error");
  }
}

async function handleCleanupOldJobs() {
  try {
    const res = await apiFetch("/api/publish/jobs/cleanup", { method: "POST" });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(data.detail || `Dọn dẹp thất bại (HTTP ${res.status})`);
    }
    showToast(
      data.removed > 0
        ? `Đã dọn sạch ${data.removed} video lỗi/hết hạn!`
        : "Kho video đang sạch, không có video lỗi hoặc hết hạn."
    );
    await fetchPublishJobs(false);
  } catch (err) {
    showToast(err.message || "Không thể dọn dẹp kho video.", "error");
  }
}

async function startBatchPublishAll() {
  const delayMin = Math.max(0, Number(els.studioDelayMin?.value ?? 3));
  const delayMax = Math.max(delayMin, Number(els.studioDelayMax?.value ?? 5));
  try {
    const res = await apiFetch("/api/publish/start", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        delay_min_minutes: delayMin,
        delay_max_minutes: delayMax,
      }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(data.detail || `Không thể bắt đầu đăng hàng loạt (HTTP ${res.status})`);
    }
    showToast(data.message || "Đã kích hoạt hàng đợi đăng tự động!", "success", 4500);
    await fetchPublishJobs(false);
  } catch (err) {
    showToast(err.message || "Lỗi khởi chạy đăng hàng loạt.", "error", 5000);
  }
}

async function downloadAllVideosZip() {
  if (state.isDownloadingZip) return;
  state.isDownloadingZip = true;
  if (els.btnDownloadAllZip) els.btnDownloadAllZip.disabled = true;
  try {
    const res = await apiFetch("/api/videos/download-zip", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ job_ids: [] }),
    });
    if (!res.ok) {
      const errData = await res.json().catch(() => ({}));
      throw new Error(errData.detail || `Tải file .zip thất bại (HTTP ${res.status})`);
    }
    const blob = await res.blob();
    const disposition = res.headers.get("content-disposition") || "";
    const match = disposition.match(/filename="?([^"]+)"?/i);
    const filename = match ? match[1] : "shopee_affiliate_videos.zip";
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
    showToast(`Đã tải xuống ${filename} kèm file Caption & Bình luận ghim!`);
  } catch (err) {
    showToast(err.message || "Không thể tải file .zip.", "error", 5000);
  } finally {
    state.isDownloadingZip = false;
    if (els.btnDownloadAllZip) els.btnDownloadAllZip.disabled = false;
  }
}

document.addEventListener("DOMContentLoaded", () => {
  loadVideoCart();
  refreshIcons();
  bindEvents();
  fetchHealthStatus();
  fetchPublishJobs(false);
});
