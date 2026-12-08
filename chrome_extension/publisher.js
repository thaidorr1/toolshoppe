// Auto-upload automation script injected into TikTok Studio, Shopee Video Creator, and Facebook Reels Composer

(function initShopeeAffiliatePublisher() {
  if (window.__shopeeAffiliatePublisher) {
    return;
  }

  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  function showOverlayBanner(message, tone = "info") {
    const id = "__shopee_aff_pub_banner";
    let el = document.getElementById(id);
    if (!el) {
      el = document.createElement("div");
      el.id = id;
      Object.assign(el.style, {
        position: "fixed",
        top: "16px",
        right: "16px",
        zIndex: "2147483647",
        maxWidth: "380px",
        padding: "12px 16px",
        borderRadius: "12px",
        fontFamily: "-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif",
        fontSize: "13px",
        fontWeight: "600",
        lineHeight: "1.45",
        boxShadow: "0 12px 30px rgba(15, 23, 42, 0.28)",
        color: "#ffffff",
        transition: "all 0.2s ease",
      });
      document.documentElement.appendChild(el);
    }
    const bgMap = {
      info: "linear-gradient(135deg, #0f172a, #1e293b)",
      success: "linear-gradient(135deg, #059669, #047857)",
      warning: "linear-gradient(135deg, #ea580c, #dc2626)",
      error: "linear-gradient(135deg, #dc2626, #991b1b)",
    };
    el.style.background = bgMap[tone] || bgMap.info;
    el.textContent = `[Shopee Affiliate Auto] ${message}`;
  }

  function base64ToFile(base64Str, filename, mimeType = "video/mp4") {
    const binaryStr = atob(base64Str);
    const len = binaryStr.length;
    const bytes = new Uint8Array(len);
    for (let i = 0; i < len; i++) {
      bytes[i] = binaryStr.charCodeAt(i);
    }
    const blob = new Blob([bytes], { type: mimeType });
    return new File([blob], filename, { type: mimeType, lastModified: Date.now() });
  }

  function queryDeepAll(selector, root = document) {
    const results = [];
    try {
      results.push(...root.querySelectorAll(selector));
    } catch {
      // ignore invalid selector
    }
    const allEls = root.querySelectorAll ? root.querySelectorAll("*") : [];
    for (const node of allEls) {
      if (node.shadowRoot) {
        results.push(...queryDeepAll(selector, node.shadowRoot));
      }
    }
    return results;
  }

  async function waitForElement(selectors, timeoutMs = 25000, predicate = null) {
    const list = Array.isArray(selectors) ? selectors : [selectors];
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      for (const sel of list) {
        const matches = queryDeepAll(sel);
        for (const el of matches) {
          if (!predicate || predicate(el)) {
            return el;
          }
        }
      }
      await sleep(450);
    }
    return null;
  }

  function findFileInput(platform) {
    const inputs = queryDeepAll('input[type="file"]');
    if (!inputs.length) return null;
    const videoInput = inputs.find((inp) => {
      const accept = String(inp.getAttribute("accept") || "").toLowerCase();
      return accept.includes("video") || accept.includes("mp4") || accept === "" || accept === "*/*";
    });
    if (videoInput) return videoInput;
    if (platform === "tiktok") return inputs[0];
    return inputs[0];
  }

  async function attachVideoFile(file, platform) {
    const deadline = Date.now() + 25000;
    let fileInput = null;
    while (Date.now() < deadline) {
      fileInput = findFileInput(platform);
      if (fileInput) break;
      await sleep(500);
    }
    if (!fileInput) {
      throw new Error("Không tìm thấy ô <input type='file'> tải video trên trang. Hãy kiểm tra bạn đã đăng nhập tài khoản chưa.");
    }

    const dt = new DataTransfer();
    dt.items.add(file);
    fileInput.files = dt.files;
    fileInput.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
    fileInput.dispatchEvent(new Event("change", { bubbles: true, composed: true }));
    return true;
  }

  async function fillCaptionField(editor, captionText) {
    if (!editor || !captionText) return false;
    editor.focus();
    await sleep(250);

    if (editor.tagName === "TEXTAREA" || editor.tagName === "INPUT") {
      const proto = editor.tagName === "TEXTAREA" ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
      if (setter) {
        setter.call(editor, captionText);
      } else {
        editor.value = captionText;
      }
      editor.dispatchEvent(new Event("input", { bubbles: true }));
      editor.dispatchEvent(new Event("change", { bubbles: true }));
      return true;
    }

    // Contenteditable (TikTok Draft.js/Lexical, Facebook Reels, Shopee Video)
    try {
      const selection = window.getSelection();
      const range = document.createRange();
      range.selectNodeContents(editor);
      selection.removeAllRanges();
      selection.addRange(range);
      document.execCommand("delete", false, null);
      await sleep(150);
      const inserted = document.execCommand("insertText", false, captionText);
      if (!inserted) {
        editor.textContent = captionText;
      }
    } catch {
      editor.textContent = captionText;
    }

    editor.dispatchEvent(
      new InputEvent("input", {
        bubbles: true,
        cancelable: true,
        inputType: "insertText",
        data: captionText,
      })
    );
    editor.dispatchEvent(new Event("change", { bubbles: true }));
    return true;
  }

  function findClickableButtonByText(patterns) {
    const candidates = queryDeepAll('button, [role="button"]');
    for (const btn of candidates) {
      const text = (btn.innerText || btn.textContent || btn.getAttribute("aria-label") || "").trim().toLowerCase();
      if (!text) continue;
      const isDisabled =
        Boolean(btn.disabled) ||
        btn.getAttribute("aria-disabled") === "true" ||
        btn.classList.contains("disabled");
      if (isDisabled) continue;
      if (patterns.some((re) => re.test(text))) {
        return btn;
      }
    }
    return null;
  }

  async function tryAttachShopeeProductTag(payload) {
    try {
      const addProdBtn = findClickableButtonByText([
        /thêm sản phẩm/i,
        /gắn sản phẩm/i,
        /add product/i,
        /liên kết sản phẩm/i,
      ]);
      if (!addProdBtn) return false;
      addProdBtn.click();
      await sleep(1200);

      const searchInput = await waitForElement(
        ['input[placeholder*="link" i]', 'input[placeholder*="sản phẩm" i]', 'input[placeholder*="tìm" i]', 'input[type="search"]'],
        6000
      );
      if (searchInput) {
        const query = payload.affiliate_link || (payload.product_info && payload.product_info.productName) || "";
        if (query) {
          await fillCaptionField(searchInput, query);
          searchInput.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", code: "Enter", bubbles: true }));
          await sleep(1500);
        }
      }
      return true;
    } catch {
      return false;
    }
  }

  async function runPublish(payload) {
    const platform = String(payload.platform || "tiktok").toLowerCase();
    const caption = String(payload.caption || "").trim();
    const manualConfirm = Boolean(payload.manual_confirm);
    const filename = `${payload.job_id || "affiliate_video"}.mp4`;

    showOverlayBanner(`Đang chuẩn bị video cho ${platform}...`, "info");

    if (!payload.video_base64) {
      return {
        status: "failed",
        error: "Không nhận được dữ liệu file video MP4 từ Extension background.",
      };
    }

    try {
      const file = base64ToFile(payload.video_base64, filename, "video/mp4");
      showOverlayBanner("Đang nạp file video .mp4 vào trình tải lên...", "info");
      await attachVideoFile(file, platform);
      await sleep(2500);

      // Platform-specific caption selectors
      let captionSelectors = [
        '[contenteditable="true"][role="textbox"]',
        '.public-DraftEditor-content[contenteditable="true"]',
        'div[contenteditable="true"]',
        "textarea",
      ];
      if (platform === "shopee_video") {
        captionSelectors = [
          'textarea[placeholder*="mô tả" i]',
          'textarea[placeholder*="chú thích" i]',
          'div[contenteditable="true"]',
          "textarea",
        ];
      } else if (platform === "facebook_reels") {
        captionSelectors = [
          '[role="textbox"][contenteditable="true"]',
          'div[aria-label*="mô tả" i][contenteditable="true"]',
          'div[aria-label*="Describe" i][contenteditable="true"]',
          'div[contenteditable="true"]',
          "textarea",
        ];
      }

      showOverlayBanner("Đang điền Caption + Hashtag...", "info");
      const editor = await waitForElement(captionSelectors, 25000, (el) => {
        const rect = el.getBoundingClientRect();
        return rect.width > 40 && rect.height > 16;
      });
      if (editor && caption) {
        await fillCaptionField(editor, caption);
      }

      if (platform === "shopee_video") {
        showOverlayBanner("Đang thử gắn thẻ sản phẩm Shopee...", "info");
        await tryAttachShopeeProductTag(payload);
      }

      if (manualConfirm) {
        showOverlayBanner(
          "Đã nạp xong Video & Caption! Chế độ Duyệt tay đang bật — hãy kiểm tra và bấm nút Đăng.",
          "success"
        );
        return {
          status: "waiting_manual_confirm",
          post_url: window.location.href,
        };
      }

      // Auto-publish mode: wait for upload completion & enabled Publish button
      showOverlayBanner("Đang chờ video xử lý xong để tự động bấm Đăng...", "info");
      const publishPatterns =
        platform === "tiktok"
          ? [/^đăng$/i, /^post$/i, /đăng ngay/i, /^publish$/i]
          : platform === "shopee_video"
          ? [/^đăng$/i, /đăng ngay/i, /^post$/i, /^publish$/i]
          : [/^chia sẻ$/i, /^đăng$/i, /^share$/i, /^publish$/i, /^post$/i];

      const waitDeadline = Date.now() + 90000;
      let publishBtn = null;
      while (Date.now() < waitDeadline) {
        publishBtn = findClickableButtonByText(publishPatterns);
        if (publishBtn) break;
        await sleep(1500);
      }

      if (!publishBtn) {
        showOverlayBanner(
          "Video đã nạp nhưng chưa tìm thấy nút Đăng sẵn sàng. Bạn có thể bấm Đăng thủ công.",
          "warning"
        );
        return {
          status: "waiting_manual_confirm",
          post_url: window.location.href,
        };
      }

      publishBtn.click();
      showOverlayBanner("Đã kích hoạt nút Đăng! Đang chờ xác nhận...", "success");
      await sleep(4000);

      return {
        status: "published",
        post_url: window.location.href,
      };
    } catch (err) {
      const msg = err && err.message ? err.message : String(err);
      showOverlayBanner(`Lỗi: ${msg}`, "error");
      return {
        status: "failed",
        error: msg,
      };
    }
  }

  window.__shopeeAffiliatePublisher = { runPublish };
})();
