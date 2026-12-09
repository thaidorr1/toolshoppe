"""Client for querying Shopee Affiliate products via curl_cffi + Cookie, Open API, or Mock Mode."""

from __future__ import annotations

import asyncio
import hashlib
import json
import logging
import random
import re
import threading
import time
import unicodedata
from pathlib import Path
from typing import Any
from urllib.parse import parse_qsl, quote, urlencode, urlparse, urlunparse

import httpx
from curl_cffi.requests import AsyncSession

from backend.config import settings
from backend.services.extension_bridge import extension_bridge

logger = logging.getLogger(__name__)

SHOPEE_AFFILIATE_HOME_URL = "https://affiliate.shopee.vn"
SHOPEE_AFFILIATE_DASHBOARD_URL = "https://affiliate.shopee.vn/dashboard"
SHOPEE_AFFILIATE_DASHBOARD_DATE_URL = "https://affiliate.shopee.vn/api/v3/dashboard/latest_report_date"
SHOPEE_AFFILIATE_OFFER_URL = "https://affiliate.shopee.vn/offer/product_offer"
SHOPEE_AFFILIATE_CUSTOM_LINK_URL = "https://affiliate.shopee.vn/offer/custom_link"
SHOPEE_AFFILIATE_GQL_URL = "https://affiliate.shopee.vn/api/v3/gql"
SHOPEE_AFFILIATE_BATCH_CUSTOM_LINK_URL = "https://affiliate.shopee.vn/api/v3/gql?q=batchCustomLink"
SHOPEE_AFFILIATE_OFFER_LIST_URL = "https://affiliate.shopee.vn/api/v3/offer/product/list"
SHOPEE_IMAGE_CDN_PREFIX = "https://down-vn.img.susercontent.com/file/"

DEFAULT_SESSION_ID = "default"
CURL_IMPERSONATE = "chrome124"
REQUEST_TIMEOUT_SECONDS = 15

SHORTLINK_RE = re.compile(r"https://s\.shopee\.vn/[A-Za-z0-9_-]+")

PRODUCT_OFFER_V2_QUERY = """
query ProductOfferV2($listType: Int, $keyword: String, $sortType: Int, $page: Int, $limit: Int) {
  productOfferV2(listType: $listType, keyword: $keyword, sortType: $sortType, page: $page, limit: $limit) {
    nodes {
      itemId
      shopId
      productName
      imageUrl
      priceMin
      priceMax
      sales
      ratingStar
      commissionRate
      sellerCommissionRate
      shopeeCommissionRate
      commission
      offerLink
      productLink
      shopName
      shopType
    }
  }
}
"""

BATCH_CUSTOM_LINK_MUTATION = """
mutation batchCustomLink($linkParams: [CustomLinkParam!]!) {
  batchCustomLink(linkParams: $linkParams) {
    shortLink
    longLink
    failCode
  }
}
"""

GENERATE_SHORT_LINK_MUTATION = """
mutation generateShortLink($input: ShortLinkInput!) {
  generateShortLink(input: $input) {
    shortLink
  }
}
"""

MOCK_PRODUCT_TEMPLATES = [
    ("[Chính Hãng] {kw} Bản Cao Cấp Đa Năng Bảo Hành 12 Tháng", "Mall", 28.0, 38.0),
    ("{kw} Xtra Hot Trend 2026 Siêu Bền Tiết Kiệm Điện", "Yêu thích+", 24.0, 35.0),
    ("{kw} Cao Cấp Tặng Kèm Phụ Kiện Fullbox Loại 1", "Mall", 20.0, 32.0),
    ("[Mã Giảm Giá] {kw} Mini Gọn Nhẹ Tiện Lợi Mang Theo", "Yêu thích+", 18.0, 30.0),
    ("{kw} Mẫu Mới Nhất Công Suất Lớn Dùng Cực Êm", "Yêu thích", 16.0, 28.0),
    ("{kw} Giá Sỉ Tận Kho Cam Kết Đúng Mô Tả", "Shop thường", 15.0, 26.0),
    ("Combo {kw} Phiên Bản Nâng Cấp Kèm Dây Sạc Nhanh", "Mall", 14.0, 25.0),
    ("{kw} Thiết Kế Sang Trọng Phù Hợp Văn Phòng Du Lịch", "Yêu thích+", 12.0, 22.0),
    ("{kw} Chống Ồn Thế Hệ Mới Pin Trâu Dùng Cả Ngày", "Yêu thích", 11.0, 20.0),
    ("{kw} Bản Tiêu Chuẩn Dễ Sử Dụng Cho Gia Đình", "Shop thường", 10.0, 18.0),
    ("{kw} Nội Địa Trung Loại Tốt Bảo Hành Đổi Mới 30 Ngày", "Yêu thích", 9.0, 16.0),
    ("{kw} Giá Rẻ Hủy Diệt Freeship Toàn Quốc", "Shop thường", 8.0, 14.0),
]

MOCK_SHOP_NAMES = [
    "Gia Dụng Thông Minh Official",
    "TechLife Mall VN",
    "Kho Sỉ Phụ Kiện 24h",
    "SmartHome Store",
    "Phụ Kiện Số Chính Hãng",
    "Tiện Ích Đời Sống Shop",
    "MiniTech Official Store",
    "Tổng Kho Gia Dụng Hà Nội",
    "Sài Gòn Digital Mall",
    "BestDeal Affiliate VN",
    "TrendyGadget Store",
    "HomePlus Việt Nam",
]

VIETNAMESE_STOPWORDS = {
    "cua", "cho", "va", "voi", "loai", "mau", "hang", "moi", "dep", "gia", "re",
    "cao", "cap", "tot", "sieu", "chinh", "nam", "nu", "bo", "set", "combo",
    "full", "hot", "trend", "sale", "freeship", "free", "ship", "xtra", "mall",
    "shop", "chuan", "xin", "nhat", "ban", "lo", "cai", "chiec", "doi", "size",
    "den", "trang", "do", "xanh", "vang", "hong", "xam", "unisex", "style",
    "phong", "cach", "thoi", "trang", "tien", "loi", "da", "nang", "mini",
    "sach", "thom", "mem", "min", "chai", "hop", "goi", "tui", "chiet", "nhap",
}

COMMON_VN_PRODUCT_SYNONYMS: dict[str, tuple[str, ...]] = {
    "dau goi": ("dau goi", "goi dau", "shampoo"),
    "sua tam": ("sua tam", "tam goi", "body wash", "shower gel"),
    "sua rua": ("sua rua", "rua mat", "cleanser"),
    "kem chong": ("kem chong", "chong nang", "sunscreen"),
    "ao thun": ("ao thun", "ao phong", "t shirt", "tshirt"),
    "quan ao": ("quan ao", "do bo", "bo do"),
    "bong da": ("bong da", "da bong", "football", "soccer"),
    "tai nghe": ("tai nghe", "earphone", "headphone", "airpods"),
    "quat cam": ("quat cam", "quat mini", "quat tich", "quat dien"),
    "sac du": ("sac du", "pin du", "powerbank"),
    "nuoc hoa": ("nuoc hoa", "perfume", "xit thom"),
}


class ShopeeNotLoggedInError(RuntimeError):
    """Raised when no valid Shopee Affiliate Cookie is available or the Cookie has expired."""


def sanitize_session_id(session_id: str | None) -> str:
    """Normalize a client X-Session-ID into a safe identifier."""
    raw = (session_id or "").strip()
    cleaned = re.sub(r"[^a-zA-Z0-9_-]", "", raw)[:64]
    return cleaned or DEFAULT_SESSION_ID


def normalize_cookie_header(cookie_input: str) -> str:
    """Convert raw Cookie header string or JSON cookie array into a clean 'k1=v1; k2=v2' header."""
    raw = (cookie_input or "").strip()
    if not raw:
        return ""

    # Strip leading "cookie:" prefix (case-insensitive) if copied directly from DevTools
    raw = re.sub(r"^\s*cookie\s*:\s*", "", raw, flags=re.IGNORECASE).strip()

    # 1. JSON cookie array/object (Cookie-Editor / EditThisCookie)
    if raw.startswith("[") or raw.startswith("{"):
        try:
            parsed = json.loads(raw)
            if isinstance(parsed, dict):
                parsed = parsed.get("cookies") if isinstance(parsed.get("cookies"), list) else [parsed]
            if isinstance(parsed, list):
                pairs: list[str] = []
                seen: set[str] = set()
                for item in parsed:
                    if not isinstance(item, dict):
                        continue
                    name = str(item.get("name") or "").strip()
                    value = str(item.get("value") or "").replace("\r", "").replace("\n", "").strip()
                    domain = str(item.get("domain") or ".shopee.vn").lower()
                    if not name or name in seen or "shopee" not in domain:
                        continue
                    seen.add(name)
                    pairs.append(f"{name}={value}")
                if pairs:
                    return "; ".join(pairs)
        except Exception:
            pass

    # 2. Raw "key1=val1; key2=val2" string (remove all \r and \n)
    raw = raw.replace("\r", "").replace("\n", " ").strip()
    pairs_raw: list[str] = []
    seen_raw: set[str] = set()
    for part in raw.split(";"):
        seg = part.strip()
        if not seg or "=" not in seg:
            continue
        name, value = seg.split("=", 1)
        name = name.strip()
        value = value.strip()
        if not name or name in seen_raw:
            continue
        seen_raw.add(name)
        pairs_raw.append(f"{name}={value}")
    return "; ".join(pairs_raw)


def extract_csrftoken(cookie_header: str) -> str:
    """Extract csrftoken value from a normalized Cookie header string."""
    match = re.search(r"(?:^|;\s*)csrftoken=([^;\s]+)", cookie_header or "", flags=re.IGNORECASE)
    return match.group(1).strip() if match else ""


def _to_float(value: Any, default: float = 0.0) -> float:
    if isinstance(value, str):
        cleaned = value.strip().replace("%", "").replace(",", ".")
        match = re.search(r"-?\d+(?:\.\d+)?", cleaned)
        if match:
            try:
                return float(match.group(0))
            except ValueError:
                return default
        return default
    try:
        return float(value)
    except (TypeError, ValueError):
        return default


def _to_int(value: Any, default: int = 0) -> int:
    if isinstance(value, str):
        cleaned = value.strip().lower()
        k_match = re.search(r"(\d+(?:[.,]\d+)?)\s*(k|nghìn|nghin)", cleaned)
        if k_match:
            num = float(k_match.group(1).replace(",", "."))
            return int(round(num * 1000))
        m_match = re.search(r"(\d+(?:[.,]\d+)?)\s*(tr|triệu|m)", cleaned)
        if m_match:
            num = float(m_match.group(1).replace(",", "."))
            return int(round(num * 1_000_000))
        digits = re.sub(r"[^\d]", "", cleaned)
        if digits:
            return int(digits)
        return default
    try:
        return int(float(value))
    except (TypeError, ValueError):
        return default


def _normalize_price(value: Any) -> int:
    """Normalize Shopee price to VND integer (handles 100000x micro-unit format)."""
    raw_num = _to_int(value, 0)
    if raw_num <= 0:
        return 0
    if raw_num >= 1_000_000_000 or (raw_num >= 100_000_000 and raw_num % 1000 == 0):
        return int(round(raw_num / 100_000))
    return raw_num


def _normalize_rate(value: Any) -> float:
    """Normalize commission rate to percentage (0-100)."""
    if value is None or value == "":
        return 0.0
    if isinstance(value, str) and "%" in value:
        return round(_to_float(value, 0.0), 2)

    rate = _to_float(value, 0.0)
    if rate <= 0:
        return 0.0
    if rate <= 1.0:
        rate *= 100.0
    elif rate > 100.0:
        if rate > 1000.0:
            rate = rate / 1000.0
        else:
            rate = rate / 100.0
        if rate > 100.0:
            rate = rate / 100.0
    return round(rate, 2)


def _normalize_image_url(image: Any) -> str:
    text = str(image or "").strip()
    if not text:
        return ""
    if text.startswith("http://") or text.startswith("https://"):
        url = text
    elif text.startswith("//"):
        url = f"https:{text}"
    else:
        url = f"{SHOPEE_IMAGE_CDN_PREFIX}{text.lstrip('/')}"
    # Strip Shopee thumbnail suffix `_tn` to always retrieve full-resolution images
    if url.endswith("_tn"):
        url = url[:-3]
    else:
        url = re.sub(r"_tn(\.[a-zA-Z0-9]+)(\?.*)?$", r"\1\2", url)
    return url


def _extract_video_urls(entry: dict[str, Any], card: dict[str, Any] | None = None) -> list[str]:
    """Extract official shop video URLs (video_info_list / video) from Shopee product payload."""
    card = card if isinstance(card, dict) else {}
    urls: list[str] = []
    seen: set[str] = set()

    def _add_url(raw: Any) -> None:
        if not raw or not isinstance(raw, str):
            return
        u = raw.strip()
        if u.startswith("//"):
            u = f"https:{u}"
        if u.startswith(("http://", "https://")) and u not in seen:
            seen.add(u)
            urls.append(u)

    def _inspect_video_obj(obj: Any) -> None:
        if isinstance(obj, str):
            _add_url(obj)
        elif isinstance(obj, dict):
            for k in ("default_format", "formats"):
                val = obj.get(k)
                if isinstance(val, dict):
                    _add_url(val.get("url"))
                elif isinstance(val, list):
                    for fmt in val:
                        if isinstance(fmt, dict):
                            _add_url(fmt.get("url"))
            for k in ("url", "video_url", "mp4_url", "play_url"):
                _add_url(obj.get(k))
        elif isinstance(obj, list):
            for item in obj:
                _inspect_video_obj(item)

    for src in (entry, card):
        for key in ("review_videos", "videos", "video_info_list", "video_list", "video"):
            if key in src:
                _inspect_video_obj(src.get(key))

    return urls[:8]


def _extract_image_gallery(entry: dict[str, Any], card: dict[str, Any] | None = None) -> list[str]:
    """Collect all unique high-resolution product images (gallery 5-10 angles) from Shopee payload."""
    card = card if isinstance(card, dict) else {}
    raw_candidates: list[Any] = []

    for src in (entry, card):
        for list_key in ("gallery_images", "images", "imageList", "image_list", "productImages"):
            vals = src.get(list_key)
            if isinstance(vals, list):
                raw_candidates.extend(vals)
        for single_key in ("imageUrl", "image_url", "image", "cover_image"):
            val = src.get(single_key)
            if val:
                raw_candidates.append(val)
        tier_vars = src.get("tier_variations")
        if isinstance(tier_vars, list):
            for tv in tier_vars:
                if isinstance(tv, dict) and isinstance(tv.get("images"), list):
                    raw_candidates.extend(tv["images"])

    gallery: list[str] = []
    seen: set[str] = set()
    for raw_img in raw_candidates:
        url = _normalize_image_url(raw_img)
        if not url or url in seen:
            continue
        seen.add(url)
        gallery.append(url)
        if len(gallery) >= 12:
            break
    return gallery


def _normalize_shop_type(shop_type: Any, item_card: dict[str, Any] | None = None) -> str:
    """Convert Shopee numeric/list/flag shopType into a readable Vietnamese label."""
    if isinstance(shop_type, str) and shop_type.strip():
        lowered = shop_type.strip().lower()
        if "mall" in lowered or "official" in lowered:
            return "Mall"
        if "yêu thích+" in lowered or "preferred+" in lowered or "preferred plus" in lowered:
            return "Yêu thích+"
        if "yêu thích" in lowered or "preferred" in lowered:
            return "Yêu thích"
        return shop_type.strip()

    mapping = {1: "Mall", 2: "Yêu thích+", 4: "Yêu thích"}
    if isinstance(shop_type, list):
        for code in (1, 2, 4):
            if code in shop_type:
                return mapping[code]
        return "Shop thường"

    if isinstance(shop_type, int) and shop_type in mapping:
        return mapping[shop_type]

    if item_card:
        if item_card.get("is_official_shop") or item_card.get("shop_type") == 1:
            return "Mall"
        if item_card.get("is_preferred_plus_seller"):
            return "Yêu thích+"
        if item_card.get("shopee_verified"):
            return "Yêu thích"

    return "Shop thường"


def normalize_text(text: str) -> str:
    """Normalize text: lowercase, strip Vietnamese diacritics, keep only letters, digits, and single spaces."""
    raw = (text or "").replace("đ", "d").replace("Đ", "D")
    decomposed = unicodedata.normalize("NFKD", raw)
    no_marks = "".join(ch for ch in decomposed if not unicodedata.combining(ch))
    cleaned = re.sub(r"[^a-z0-9\s]+", " ", no_marks.lower())
    return " ".join(cleaned.split())


def _strip_vn_accents(text: str) -> str:
    """Alias for normalize_text."""
    return normalize_text(text)


CORE_FILLER_STOPWORDS = {
    "cho", "cua", "va", "voi", "loai", "chinh", "hang", "gia", "re", "tot",
    "cao", "cap", "moi", "dep", "sieu", "hot", "trend", "sale", "freeship",
    "free", "ship", "xtra", "mall", "shop", "chuan", "xin", "nhat", "ban",
    "full", "box", "fullbox", "combo", "set", "bo", "cai", "chiec", "doi",
    "tu", "tai", "den", "la", "cac", "nhung", "duoc", "nhu", "khi",
}


def _extract_mandatory_core_tokens(keyword: str) -> list[str]:
    """Extract mandatory core tokens (product type + brand + model) ignoring meaningless connector/filler words."""
    norm = normalize_text(keyword)
    if not norm:
        return []
    tokens = [t for t in norm.split() if len(t) >= 2 or t.isdigit()]
    core = [t for t in tokens if t not in CORE_FILLER_STOPWORDS]
    # Deduplicate preserving order
    seen: set[str] = set()
    unique: list[str] = []
    for tok in (core if core else tokens):
        if tok not in seen:
            seen.add(tok)
            unique.append(tok)
    return unique


def _matches_all_core_tokens(product_name: str, core_tokens: list[str]) -> bool:
    """Check whether normalized productName contains every mandatory core token."""
    if not core_tokens:
        return True
    norm_title = normalize_text(product_name)
    if not norm_title:
        return False
    title_tokens = set(norm_title.split())
    compact_title = norm_title.replace(" ", "")
    for tok in core_tokens:
        if tok in title_tokens:
            continue
        # Allow substring match for brand/model codes (e.g. "cerave", "spf50", "236ml")
        if len(tok) >= 3 and (tok in norm_title or tok in compact_title):
            continue
        return False
    return True


def _extract_specific_phrases(reference_keywords: list[str]) -> tuple[set[str], set[str]]:
    """Extract required specific 2-word product phrases (bigrams) and fallback single words."""
    phrases: set[str] = set()
    single_fallbacks: set[str] = set()

    anchor_keywords = reference_keywords[:2] if reference_keywords else []
    for kw in anchor_keywords:
        norm_kw = _strip_vn_accents(kw)
        if not norm_kw:
            continue

        for key_phrase, syn_group in COMMON_VN_PRODUCT_SYNONYMS.items():
            if key_phrase in norm_kw:
                phrases.update(syn_group)

        raw_tokens = [t for t in norm_kw.split() if len(t) >= 2]
        trimmed = list(raw_tokens)
        while trimmed and trimmed[0] in VIETNAMESE_STOPWORDS:
            trimmed.pop(0)
        while trimmed and trimmed[-1] in VIETNAMESE_STOPWORDS:
            trimmed.pop()
        if not trimmed:
            trimmed = raw_tokens

        if len(trimmed) >= 2:
            phrases.add(f"{trimmed[0]} {trimmed[1]}")
            if len(trimmed) == 2:
                phrases.add(f"{trimmed[1]} {trimmed[0]}")
            for i in range(len(trimmed) - 1):
                a, b = trimmed[i], trimmed[i + 1]
                if a not in VIETNAMESE_STOPWORDS or b not in VIETNAMESE_STOPWORDS:
                    phrases.add(f"{a} {b}")
        elif len(trimmed) == 1:
            single_fallbacks.add(trimmed[0])

    return phrases, single_fallbacks


def _is_product_relevant(product_name: str, reference_keywords: list[str]) -> bool:
    """Require product title (accent-stripped) to contain a specific product phrase."""
    if not product_name or not reference_keywords:
        return False if not product_name else True

    norm_title = _strip_vn_accents(product_name)
    if not norm_title:
        return False
    title_tokens = set(norm_title.split())
    padded_title = f" {norm_title} "

    phrases, single_fallbacks = _extract_specific_phrases(reference_keywords)
    if phrases:
        for phrase in phrases:
            if f" {phrase} " in padded_title:
                return True
        return False

    if single_fallbacks:
        return any(tok in title_tokens for tok in single_fallbacks)

    return True


def _extract_product_objects_recursive(payload: Any) -> list[dict[str, Any]]:
    """Recursively find every product dict containing item_id/itemId + commission_rate/product_name."""
    found: list[dict[str, Any]] = []
    if not isinstance(payload, (dict, list)):
        return found

    id_keys = ("item_id", "itemId", "itemid")
    detail_keys = (
        "commission_rate",
        "commissionRate",
        "max_commission_rate",
        "seller_commission_rate",
        "product_name",
        "productName",
        "batch_item_for_item_card_full",
        "item_card",
    )

    def walk(obj: Any, depth: int = 0) -> None:
        if depth > 10:
            return
        if isinstance(obj, dict):
            has_id = any(k in obj for k in id_keys)
            has_detail = any(k in obj for k in detail_keys)
            if has_id and has_detail:
                found.append(obj)
                return
            for val in obj.values():
                if isinstance(val, (dict, list)):
                    walk(val, depth + 1)
        elif isinstance(obj, list):
            for el in obj:
                if isinstance(el, (dict, list)):
                    walk(el, depth + 1)

    walk(payload)
    return found


def _parse_web_api_item(entry: dict[str, Any]) -> dict[str, Any] | None:
    """Map an item from Shopee Affiliate internal API to our standard raw product dict."""
    card = entry.get("batch_item_for_item_card_full") or entry.get("item_card") or entry.get("item") or {}
    if not isinstance(card, dict):
        card = {}

    item_id = (
        entry.get("itemId")
        or entry.get("item_id")
        or entry.get("itemid")
        or card.get("itemid")
        or card.get("item_id")
        or ""
    )
    shop_id = (
        entry.get("shopId")
        or entry.get("shop_id")
        or entry.get("shopid")
        or card.get("shopid")
        or card.get("shop_id")
        or ""
    )

    product_name = (
        entry.get("productName")
        or entry.get("product_name")
        or entry.get("item_name")
        or entry.get("name")
        or card.get("name")
        or ""
    )
    if not item_id and not product_name:
        return None

    gallery_images = _extract_image_gallery(entry, card)
    video_urls = _extract_video_urls(entry, card)
    image_raw = (
        entry.get("imageUrl")
        or entry.get("image_url")
        or entry.get("image")
        or card.get("image")
        or (gallery_images[0] if gallery_images else "")
    )
    image_url = _normalize_image_url(image_raw)
    if image_url and image_url not in gallery_images:
        gallery_images.insert(0, image_url)

    price_min_raw = (
        entry.get("priceMin")
        or entry.get("price_min")
        or entry.get("price")
        or card.get("price_min")
        or card.get("price")
        or 0
    )
    price_max_raw = (
        entry.get("priceMax")
        or entry.get("price_max")
        or card.get("price_max")
        or price_min_raw
    )
    price_min = _normalize_price(price_min_raw)
    price_max = _normalize_price(price_max_raw) or price_min

    sales = (
        entry.get("sales")
        or entry.get("historical_sold")
        or entry.get("sold")
        or card.get("historical_sold")
        or card.get("sold")
        or 0
    )

    item_rating = card.get("item_rating") if isinstance(card.get("item_rating"), dict) else {}
    rating_star = (
        entry.get("ratingStar")
        or entry.get("rating_star")
        or item_rating.get("rating_star")
        or card.get("rating_star")
        or 0.0
    )

    shopee_rate_raw = (
        entry.get("shopeeCommissionRate")
        or entry.get("shopee_commission_rate")
        or entry.get("default_commission_rate")
        or entry.get("base_commission_rate")
        or 0
    )
    seller_rate_raw = (
        entry.get("sellerCommissionRate")
        or entry.get("seller_commission_rate")
        or entry.get("extra_commission_rate")
        or entry.get("xtra_commission_rate")
        or 0
    )
    total_rate_raw = (
        entry.get("commissionRate")
        or entry.get("commission_rate")
        or entry.get("max_commission_rate")
        or entry.get("total_commission_rate")
        or 0
    )

    commission_raw = (
        entry.get("commission")
        or entry.get("max_commission")
        or entry.get("est_commission")
        or 0
    )
    commission_val = _normalize_price(commission_raw)

    shop_name = (
        entry.get("shopName")
        or entry.get("shop_name")
        or card.get("shop_name")
        or ""
    )
    shop_type = _normalize_shop_type(
        entry.get("shopType") or entry.get("shop_type"),
        item_card=card,
    )

    raw_link = (
        entry.get("offerLink")
        or entry.get("offer_link")
        or entry.get("short_link")
        or entry.get("long_link")
        or entry.get("product_link")
        or entry.get("productLink")
        or ""
    )

    # Extract shopId/itemId from link if missing
    if (not shop_id or not item_id) and raw_link:
        m = re.search(r"(?:/product/(\d+)/(\d+)|-i\.(\d+)\.(\d+))", str(raw_link))
        if m:
            shop_id = shop_id or m.group(1) or m.group(3) or ""
            item_id = item_id or m.group(2) or m.group(4) or ""

    clean_origin_url = (
        f"https://shopee.vn/product/{shop_id}/{item_id}"
        if (str(shop_id).isdigit() and str(item_id).isdigit())
        else str(raw_link or (f"{SHOPEE_AFFILIATE_OFFER_URL}/{item_id}" if item_id else ""))
    )

    return {
        "itemId": str(item_id or hashlib.md5(str(product_name).encode("utf-8")).hexdigest()[:12]),
        "shopId": str(shop_id or ""),
        "productName": str(product_name),
        "imageUrl": image_url,
        "images": gallery_images,
        "videos": video_urls,
        "priceMin": price_min,
        "priceMax": price_max,
        "sales": _to_int(sales, 0),
        "ratingStar": round(_to_float(rating_star, 0.0), 1),
        "commissionRate": _normalize_rate(total_rate_raw),
        "sellerCommissionRate": _normalize_rate(seller_rate_raw),
        "shopeeCommissionRate": _normalize_rate(shopee_rate_raw),
        "commission": commission_val,
        "offerLink": str(raw_link or clean_origin_url),
        "originUrl": clean_origin_url,
        "shopName": str(shop_name),
        "shopType": shop_type,
        "sourceType": "affiliate_xtra",
    }


def _normalize_shopee_url_key(url: str) -> str:
    """Normalize any Shopee product URL to a canonical key for reliable shortlink mapping."""
    raw = str(url or "").strip()
    if not raw:
        return ""
    m_prod = re.search(r"/product/(\d+)/(\d+)", raw)
    if m_prod:
        return f"https://shopee.vn/product/{m_prod.group(1)}/{m_prod.group(2)}"
    m_dash = re.search(r"-i\.(\d+)\.(\d+)", raw)
    if m_dash:
        return f"https://shopee.vn/product/{m_dash.group(1)}/{m_dash.group(2)}"
    return raw.split("?")[0].rstrip("/").lower()


def _parse_bridge_shortlink_response(
    raw_payload: Any,
    input_urls: list[str],
) -> tuple[list[str], list[str]]:
    """Map raw Extension Bridge shortlink response (list[dict], dict, or list[str]) by both URL and index."""
    shortlinks = [""] * len(input_urls)
    errors = [""] * len(input_urls)
    norm_inputs = [_normalize_shopee_url_key(u) for u in input_urls]

    if isinstance(raw_payload, dict):
        norm_map: dict[str, str] = {}
        for k, v in raw_payload.items():
            nk = _normalize_shopee_url_key(str(k))
            val_str = str(v or "").strip()
            if nk and val_str:
                norm_map[nk] = val_str
        for i, nk in enumerate(norm_inputs):
            cand = norm_map.get(nk) or str(raw_payload.get(input_urls[i]) or "").strip()
            if "s.shopee.vn/" in cand:
                shortlinks[i] = cand
        return shortlinks, errors

    if not isinstance(raw_payload, list):
        return shortlinks, errors

    # Pass 1: match by normalized original_url when entries are dicts
    by_norm_url: dict[str, tuple[str, str]] = {}
    for pos, entry in enumerate(raw_payload):
        if isinstance(entry, dict):
            orig = str(entry.get("original_url") or entry.get("originUrl") or entry.get("url") or "").strip()
            sl = str(entry.get("short_link") or entry.get("shortLink") or "").strip()
            err = str(entry.get("error") or "").strip()
            if orig:
                by_norm_url[_normalize_shopee_url_key(orig)] = (sl, err)
            idx_raw = entry.get("index", pos)
            try:
                idx = int(idx_raw)
            except (TypeError, ValueError):
                idx = pos
            if 0 <= idx < len(input_urls):
                if "s.shopee.vn/" in sl:
                    shortlinks[idx] = sl
                    errors[idx] = ""
                elif err and not shortlinks[idx]:
                    errors[idx] = err
        elif isinstance(entry, str):
            sl = entry.strip()
            if pos < len(input_urls) and "s.shopee.vn/" in sl:
                shortlinks[pos] = sl

    # Pass 2: fill any unmatched slots by normalized URL lookup
    for i, nk in enumerate(norm_inputs):
        if shortlinks[i] or not nk:
            continue
        matched = by_norm_url.get(nk)
        if matched:
            sl, err = matched
            if "s.shopee.vn/" in sl:
                shortlinks[i] = sl
                errors[i] = ""
            elif err and not errors[i]:
                errors[i] = err

    return shortlinks, errors


def _extract_shortlinks_from_obj(obj: Any) -> list[str]:
    found: list[str] = []
    if isinstance(obj, str):
        found.extend(SHORTLINK_RE.findall(obj))
    elif isinstance(obj, list):
        for el in obj:
            found.extend(_extract_shortlinks_from_obj(el))
    elif isinstance(obj, dict):
        for k, v in obj.items():
            if k in ("shortLink", "short_link", "shortUrl", "short_url") and isinstance(v, str):
                m = SHORTLINK_RE.findall(v)
                found.extend(m if m else ([v] if v.startswith("http") else []))
            else:
                found.extend(_extract_shortlinks_from_obj(v))
    return found


def _is_auth_error_payload(status_code: int, payload: Any, text: str = "") -> bool:
    """Return True ONLY for genuine login/session expiry (never misclassify 403 anti-bot as expired cookie)."""
    if status_code == 401:
        return True
    lowered_text = (text or "").lower()
    if "buyer/login" in lowered_text or "accounts.shopee" in lowered_text:
        return True
    if isinstance(payload, dict):
        code = payload.get("code")
        msg = str(payload.get("msg") or payload.get("message") or "").lower()
        if code in (401, 10001, 10002) and any(
            tok in msg for tok in ("login", "unauthor", "session", "not logged")
        ):
            return True
        errors = payload.get("errors")
        if isinstance(errors, list) and errors:
            err_str = " ".join(str(e).lower() for e in errors)
            if any(tok in err_str for tok in ("not login", "not logged", "unauthor", "session expired")):
                return True
    return False


def _format_shopee_error(status_code: int, payload: Any, text: str = "") -> str:
    """Format exact HTTP status, Shopee JSON code/error/msg, and body snippet without swallowing root cause."""
    code = payload.get("code") if isinstance(payload, dict) else None
    err_val = payload.get("error") if isinstance(payload, dict) else None
    msg = str(
        (payload.get("msg") or payload.get("message") or payload.get("error_msg") or "")
        if isinstance(payload, dict)
        else ""
    ).strip()
    parts = [f"HTTP {status_code}"]
    if code is not None:
        parts.append(f"code={code}")
    if err_val not in (None, "", 0, False):
        parts.append(f"error={err_val}")
    if msg:
        parts.append(f"msg={msg}")
    snippet = re.sub(r"\s+", " ", (text or "").strip())[:220]
    if snippet:
        parts.append(f"body={snippet}")
    return ", ".join(parts)


class ShopeeAffiliateClient:
    """Async client calling Shopee Affiliate internal API via curl_cffi + Cookie (or Open API / Mock Mode)."""

    SEARCH_CACHE_TTL_SECONDS = 5 * 60.0  # 5 minutes

    def __init__(self) -> None:
        self.app_id = settings.SHOPEE_APP_ID.strip()
        self.app_secret = settings.SHOPEE_APP_SECRET.strip()
        self.api_url = settings.SHOPEE_API_URL.strip()
        self.mock_mode = settings.MOCK_MODE
        self.use_open_api = settings.use_open_api
        self.cookie_store_path: Path = settings.cookie_store_path
        self._store_lock = threading.Lock()
        self._cookies: dict[str, dict[str, Any]] = {}
        self._search_cache: dict[tuple[str, str, bool], tuple[float, list[dict[str, Any]]]] = {}
        self.last_shortlink_errors: dict[str, str] = {}
        self._load_cookie_store()

    def get_cached_search(
        self,
        keyword: str,
        sort_by: str = "default",
        mall_only: bool = False,
    ) -> list[dict[str, Any]] | None:
        key = (" ".join(str(keyword or "").strip().lower().split()), str(sort_by or "default").strip().lower(), bool(mall_only))
        entry = self._search_cache.get(key)
        if not entry:
            return None
        expires_at, items = entry
        if time.monotonic() >= expires_at:
            self._search_cache.pop(key, None)
            return None
        return list(items)

    def set_cached_search(
        self,
        keyword: str,
        items: list[dict[str, Any]],
        sort_by: str = "default",
        mall_only: bool = False,
    ) -> None:
        norm_kw = " ".join(str(keyword or "").strip().lower().split())
        if not norm_kw or not items:
            return
        key = (norm_kw, str(sort_by or "default").strip().lower(), bool(mall_only))
        self._search_cache[key] = (time.monotonic() + self.SEARCH_CACHE_TTL_SECONDS, list(items))

    # ------------------------------------------------------------------
    # Persistent Cookie Store (data/session_cookies.json)
    # ------------------------------------------------------------------

    def _load_cookie_store(self) -> None:
        with self._store_lock:
            self._cookies = {}
            if self.cookie_store_path.is_file():
                try:
                    raw = json.loads(self.cookie_store_path.read_text(encoding="utf-8"))
                    if isinstance(raw, dict):
                        loaded: dict[str, dict[str, Any]] = {}
                        for sid, val in raw.items():
                            clean_sid = sanitize_session_id(sid)
                            if isinstance(val, str) and val.strip():
                                loaded[clean_sid] = {"cookie": val.strip(), "updated_at": int(time.time())}
                            elif isinstance(val, dict) and str(val.get("cookie") or "").strip():
                                loaded[clean_sid] = {
                                    "cookie": str(val["cookie"]).strip(),
                                    "updated_at": int(val.get("updated_at") or time.time()),
                                }
                        self._cookies = loaded
                except Exception as exc:
                    logger.warning("Failed to load cookie store %s: %s", self.cookie_store_path, exc)
                    self._cookies = {}

            # Cloud fallback (e.g. Render ephemeral disk): seed 'default' from DEFAULT_SHOPEE_COOKIE env var
            if DEFAULT_SESSION_ID not in self._cookies and settings.DEFAULT_SHOPEE_COOKIE.strip():
                env_cookie = normalize_cookie_header(settings.DEFAULT_SHOPEE_COOKIE)
                if env_cookie:
                    self._cookies[DEFAULT_SESSION_ID] = {
                        "cookie": env_cookie,
                        "updated_at": int(time.time()),
                    }
                    logger.info("Loaded fallback 'default' Shopee Cookie from DEFAULT_SHOPEE_COOKIE env var.")

    def _save_cookie_store_locked(self) -> None:
        try:
            self.cookie_store_path.parent.mkdir(parents=True, exist_ok=True)
            tmp_path = self.cookie_store_path.with_suffix(".tmp")
            tmp_path.write_text(
                json.dumps(self._cookies, ensure_ascii=False, indent=2),
                encoding="utf-8",
            )
            tmp_path.replace(self.cookie_store_path)
        except Exception as exc:
            logger.warning("Failed to save cookie store %s: %s", self.cookie_store_path, exc)

    def _set_session_cookie(self, session_id: str, cookie_header: str) -> None:
        sid = sanitize_session_id(session_id)
        with self._store_lock:
            self._cookies[sid] = {
                "cookie": cookie_header,
                "updated_at": int(time.time()),
            }
            # If server has no 'default' cookie yet, seed 'default' so remote users immediately have search fallback
            if DEFAULT_SESSION_ID not in self._cookies:
                self._cookies[DEFAULT_SESSION_ID] = {
                    "cookie": cookie_header,
                    "updated_at": int(time.time()),
                }
            self._save_cookie_store_locked()

    def _delete_session_cookie(self, session_id: str) -> None:
        sid = sanitize_session_id(session_id)
        with self._store_lock:
            if sid in self._cookies:
                self._cookies.pop(sid, None)
                self._save_cookie_store_locked()

    def _get_own_cookie(self, session_id: str | None) -> str | None:
        sid = sanitize_session_id(session_id)
        with self._store_lock:
            entry = self._cookies.get(sid)
            return str(entry["cookie"]) if entry and entry.get("cookie") else None

    def _find_fallback_cookie(self, exclude_sid: str | None = None) -> tuple[str, str] | None:
        """Return (fallback_sid, cookie_header) preferring 'default', then first valid saved session."""
        excluded = sanitize_session_id(exclude_sid) if exclude_sid else ""
        with self._store_lock:
            if DEFAULT_SESSION_ID != excluded:
                entry = self._cookies.get(DEFAULT_SESSION_ID)
                if entry and entry.get("cookie"):
                    return DEFAULT_SESSION_ID, str(entry["cookie"])
            for sid, entry in self._cookies.items():
                if sid == excluded:
                    continue
                if entry and entry.get("cookie"):
                    return sid, str(entry["cookie"])
        return None

    def get_session_status(self, session_id: str | None) -> dict[str, Any]:
        """Return clear Cookie readiness state for a given user session_id."""
        sid = sanitize_session_id(session_id)
        own_cookie = self._get_own_cookie(sid)
        fallback = self._find_fallback_cookie(exclude_sid=sid)
        has_own = bool(own_cookie)
        has_host = bool(fallback) or (sid == DEFAULT_SESSION_ID and has_own)

        if has_own:
            cookie_status = "own_cookie"
        elif has_host:
            cookie_status = "host_fallback"
        else:
            cookie_status = "missing_cookie"

        with self._store_lock:
            total_sessions = len(self._cookies)

        return {
            "session_id": sid,
            "has_own_cookie": has_own,
            "has_host_cookie": has_host,
            "ready_for_search": has_own or has_host,
            "cookie_status": cookie_status,
            "active_sessions": total_sessions,
        }

    # ------------------------------------------------------------------
    # curl_cffi HTTP Helpers
    # ------------------------------------------------------------------

    @staticmethod
    def _build_affiliate_headers(
        cookie_header: str,
        referer: str = SHOPEE_AFFILIATE_OFFER_URL,
        is_post: bool = False,
    ) -> dict[str, str]:
        headers: dict[str, str] = {
            "cookie": cookie_header,
            "referer": referer,
            "origin": SHOPEE_AFFILIATE_HOME_URL,
            "accept": "application/json, text/plain, */*",
            "accept-language": "vi-VN,vi;q=0.9,en-US;q=0.8,en;q=0.7",
            "Affiliate-Program-Type": "1",
        }
        if is_post:
            headers["content-type"] = "application/json"
        csrf_token = extract_csrftoken(cookie_header)
        if csrf_token:
            headers["x-csrftoken"] = csrf_token
        return headers

    async def verify_cookie(self, cookie_header: str) -> tuple[bool, str]:
        """Verify live against affiliate.shopee.vn/api/v3/dashboard/latest_report_date."""
        headers = self._build_affiliate_headers(cookie_header, referer=SHOPEE_AFFILIATE_DASHBOARD_URL)
        try:
            async with AsyncSession(impersonate=CURL_IMPERSONATE, timeout=REQUEST_TIMEOUT_SECONDS) as session:
                resp = await session.get(
                    SHOPEE_AFFILIATE_DASHBOARD_DATE_URL,
                    headers=headers,
                )
                text = resp.text or ""
                final_url = str(getattr(resp, "url", "") or "")
                try:
                    data = resp.json()
                except Exception:
                    data = None

                err_code = data.get("code") if isinstance(data, dict) else None
                err_msg = str((data.get("msg") or data.get("message") or "") if isinstance(data, dict) else "").strip()

                if "login" in final_url.lower() or _is_auth_error_payload(resp.status_code, data, text):
                    print(
                        f"[SHOPEE_DEBUG] verify_cookie auth_failed status={resp.status_code} "
                        f"code={err_code} final_url={final_url} body={text[:300]!r}",
                        flush=True,
                    )
                    detail = f"HTTP {resp.status_code}"
                    if err_code is not None:
                        detail += f", code={err_code}"
                    if err_msg:
                        detail += f" ({err_msg})"
                    return False, f"Cookie không hợp lệ hoặc phiên đã hết hạn [{detail}]."

                if (
                    resp.status_code == 200
                    and isinstance(data, dict)
                    and (data.get("code") == 0 or data.get("data") is not None)
                ):
                    return True, "Cookie hợp lệ và đã kết nối thành công với Shopee Affiliate!"

                print(
                    f"[SHOPEE_DEBUG] verify_cookie unexpected_response status={resp.status_code} "
                    f"code={err_code} final_url={final_url} body={text[:300]!r}",
                    flush=True,
                )
                detail = f"HTTP {resp.status_code}"
                if err_code is not None:
                    detail += f", code={err_code}"
                if err_msg:
                    detail += f" ({err_msg})"
                return (
                    False,
                    f"Xác thực Cookie thất bại [{detail}]. Hãy kiểm tra lại chuỗi Cookie vừa copy từ affiliate.shopee.vn.",
                )
        except Exception as exc:
            print(f"[SHOPEE_DEBUG] verify_cookie exception: {exc}", flush=True)
            return False, f"Lỗi kết nối khi kiểm tra Cookie với Shopee Affiliate: {exc}"

    async def import_cookies(self, cookie_input: str, session_id: str | None = None) -> dict[str, Any]:
        """Validate and persist Shopee Affiliate Cookie for a user's session_id."""
        sid = sanitize_session_id(session_id)
        cookie_header = normalize_cookie_header(cookie_input)
        if not cookie_header:
            raise ValueError(
                "Không đọc được Cookie hợp lệ. Hãy copy toàn bộ chuỗi 'cookie:' trong F12 -> Network "
                "(hoặc mảng JSON từ Cookie-Editor) rồi dán vào."
            )

        is_valid, message = await self.verify_cookie(cookie_header)
        cookie_count = len([p for p in cookie_header.split(";") if "=" in p])
        if is_valid:
            self._set_session_cookie(sid, cookie_header)
            return {
                "session_id": sid,
                "logged_in": True,
                "cookies_imported": cookie_count,
                "message": f"Đã kiểm tra & lưu {cookie_count} cookie thành công cho phiên của bạn!",
            }

        return {
            "session_id": sid,
            "logged_in": False,
            "cookies_imported": 0,
            "message": message,
        }

    # ------------------------------------------------------------------
    # Product Search via Chrome Extension Bridge (Manifest V3)
    # ------------------------------------------------------------------

    async def _search_keywords_via_bridge(
        self,
        keywords: list[str],
        limit_per_keyword: int = 50,
        bridge_token: str | None = None,
    ) -> dict[str, list[dict[str, Any]]]:
        page_limit = min(50, max(20, int(limit_per_keyword or 50)))
        raw_responses = await extension_bridge.request_search(
            keywords=keywords,
            limit=page_limit,
            timeout=40.0,
            token=bridge_token,
        )

        grouped: dict[str, list[dict[str, Any]]] = {kw: [] for kw in keywords}
        auth_error: ShopeeNotLoggedInError | None = None
        api_error: Exception | None = None

        if not isinstance(raw_responses, list):
            raise RuntimeError(f"Dữ liệu trả về từ Chrome Extension không hợp lệ: {type(raw_responses).__name__}")

        for resp in raw_responses:
            if not isinstance(resp, dict):
                continue
            kw = str(resp.get("keyword") or "")
            status_code = int(resp.get("status") or 0)
            final_url = str(resp.get("url") or "")
            data = resp.get("data")
            text = str(resp.get("text") or "")

            if "login" in final_url.lower() or _is_auth_error_payload(status_code, data, text):
                detail = _format_shopee_error(status_code, data, text)
                print(
                    f"[SHOPEE_DEBUG] bridge_fetch auth_failed kw={kw!r} {detail} final_url={final_url}",
                    flush=True,
                )
                auth_error = ShopeeNotLoggedInError(
                    f"Tab Shopee Affiliate trên Chrome chưa đăng nhập hoặc phiên đã hết hạn [{detail}]."
                )
                continue

            if not isinstance(data, dict) or status_code != 200 or data.get("code") != 0 or data.get("error"):
                detail = _format_shopee_error(status_code, data, text)
                print(
                    f"[SHOPEE_DEBUG] bridge_fetch error kw={kw!r} {detail}",
                    flush=True,
                )
                api_error = api_error or RuntimeError(
                    f"Shopee Affiliate từ chối yêu cầu tìm kiếm '{kw}' ({detail})."
                )
                continue

            data_obj = data.get("data") if isinstance(data.get("data"), dict) else {}
            entries = data_obj.get("list") if isinstance(data_obj.get("list"), list) else []
            raw_items: list[dict[str, Any]] = []
            for entry in entries:
                if not isinstance(entry, dict):
                    continue
                parsed = _parse_web_api_item(entry)
                if parsed:
                    raw_items.append(parsed)

            # Deduplicate preserving Shopee's exact natural order (NO forced commission sort)
            deduped: dict[str, dict[str, Any]] = {}
            for raw in raw_items:
                norm = self._normalize_product(raw, matched_keyword=kw)
                if not _is_product_relevant(norm.get("productName", ""), keywords):
                    continue
                key = norm.get("itemId") or norm.get("productName")
                if not key or key in deduped:
                    continue
                deduped[key] = norm

            grouped[kw] = list(deduped.values())[:150]
            print(
                f"[SHOPEE_DEBUG] source=extension_bridge kw={kw!r} raw={len(raw_items)} kept={len(grouped[kw])}",
                flush=True,
            )

        total_items = sum(len(v) for v in grouped.values())
        if total_items == 0:
            if auth_error is not None:
                raise auth_error
            if api_error is not None:
                raise api_error
        return grouped

    # ------------------------------------------------------------------
    # Internal API Shortlink Generation (Strict Personal Cookie Only)
    # ------------------------------------------------------------------

    async def generate_short_links(
        self,
        urls: list[str],
        sub_id: str = "",
        session_id: str | None = None,
        bridge_token: str | None = None,
    ) -> list[str]:
        """Convert Shopee product URLs to real https://s.shopee.vn/... using caller's Cookie or isolated Extension Bridge."""
        clean_urls = [str(u).strip() for u in urls if str(u).strip()]
        if not clean_urls:
            return []

        if self.mock_mode:
            out: list[str] = []
            for u in clean_urls:
                if "s.shopee.vn/" in u:
                    out.append(u)
                else:
                    h = hashlib.md5(u.encode("utf-8")).hexdigest()[:10]
                    out.append(f"https://s.shopee.vn/{h}")
            return out

        sub_ids = [
            re.sub(r"[^a-zA-Z0-9_-]", "", part).strip()
            for part in str(sub_id or "").split(",")
            if re.sub(r"[^a-zA-Z0-9_-]", "", part).strip()
        ][:5]
        cleaned_sub = ",".join(sub_ids)
        adv_link_params = {
            f"subId{i + 1}": (sub_ids[i] if i < len(sub_ids) else "")
            for i in range(5)
        }

        if self.use_open_api:
            async def _open_api_one(url: str) -> str:
                try:
                    return await self.generate_short_link(url, sub_ids=sub_ids)
                except Exception:
                    return ""

            return list(await asyncio.gather(*(_open_api_one(u) for u in clean_urls)))

        sid = sanitize_session_id(session_id)
        own_cookie = self._get_own_cookie(sid)
        effective_cookie = own_cookie
        bridge_online = extension_bridge.is_connected(bridge_token)
        if not effective_cookie and not bridge_online:
            fb = self._find_fallback_cookie()
            effective_cookie = fb[1] if fb else ""

        # Priority 1: Always route through the user's live Chrome Extension Bridge when online
        # (avoids stale/expired personal cookie blocking Bridge & uses real browser session + anti-bot signatures)
        if bridge_online:
            logger.info(
                "[ExportExcel] Routing shortlinks to session_token=%s, count=%d",
                bridge_token or "default",
                len(clean_urls),
            )
            try:
                raw_bridge_payload = await extension_bridge.request_shortlinks(
                    clean_urls,
                    sub_id=cleaned_sub,
                    token=bridge_token,
                )
                print(f"[SHORTLINK_RAW_BRIDGE] {raw_bridge_payload}", flush=True)
                normalized, bridge_errors = _parse_bridge_shortlink_response(raw_bridge_payload, clean_urls)
                if not hasattr(self, "last_shortlink_errors"):
                    self.last_shortlink_errors: dict[str, str] = {}
                for orig_u, err_msg in zip(clean_urls, bridge_errors):
                    nk = _normalize_shopee_url_key(orig_u)
                    if err_msg:
                        self.last_shortlink_errors[nk] = err_msg
                    elif nk in self.last_shortlink_errors:
                        self.last_shortlink_errors.pop(nk, None)
                converted_count = sum(1 for x in normalized if "s.shopee.vn/" in x)
                print(
                    f"[SHOPEE_DEBUG] source=extension_bridge_shortlink token={bridge_token or 'default'} input={len(clean_urls)} "
                    f"converted={converted_count}",
                    flush=True,
                )
                if converted_count == len(clean_urls) or not effective_cookie:
                    return normalized
                if converted_count > 0:
                    return normalized
            except Exception as bridge_exc:
                logger.warning("Extension Bridge shortlink conversion failed (%s); trying cookie fallback.", bridge_exc)
                if not effective_cookie:
                    fb = self._find_fallback_cookie()
                    effective_cookie = fb[1] if fb else ""

        if not effective_cookie:
            raise ShopeeNotLoggedInError(
                "Chưa kết nối Chrome Extension Bridge và chưa nạp Cookie Shopee Affiliate để rút gọn link s.shopee.vn."
            )

        headers = self._build_affiliate_headers(
            effective_cookie,
            referer=SHOPEE_AFFILIATE_CUSTOM_LINK_URL,
            is_post=True,
        )

        all_converted: list[str] = []
        max_per_batch = 10  # Batch 10 links per request for high throughput

        async with AsyncSession(impersonate=CURL_IMPERSONATE, timeout=REQUEST_TIMEOUT_SECONDS) as session:
            for start_idx in range(0, len(clean_urls), max_per_batch):
                chunk = clean_urls[start_idx : start_idx + max_per_batch]
                chunk_links: list[str] = []

                # 1. Web GraphQL endpoint: POST https://affiliate.shopee.vn/api/v3/gql?q=batchCustomLink
                link_params = [
                    {
                        "originalLink": u,
                        "advancedLinkParams": adv_link_params,
                    }
                    for u in chunk
                ]
                batch_payload = {
                    "operationName": "batchCustomLink",
                    "query": BATCH_CUSTOM_LINK_MUTATION,
                    "variables": {
                        "linkParams": link_params,
                    },
                }
                try:
                    resp = await session.post(
                        SHOPEE_AFFILIATE_BATCH_CUSTOM_LINK_URL,
                        headers=headers,
                        json=batch_payload,
                    )
                    text = resp.text or ""
                    try:
                        data = resp.json()
                    except Exception:
                        data = None

                    if _is_auth_error_payload(resp.status_code, data, text):
                        print(
                            f"[SHOPEE_DEBUG] batchCustomLink auth_failed status={resp.status_code} body={text[:250]!r}",
                            flush=True,
                        )
                        raise ShopeeNotLoggedInError(
                            "Cookie Shopee Affiliate của bạn đã hết hạn. Hãy bấm 'Cài đặt Cookie' để nạp Cookie mới "
                            "hoặc dùng nút 'Copy Link gốc' ở từng sản phẩm."
                        )

                    if resp.status_code == 200 and isinstance(data, dict):
                        batch_arr = (data.get("data") or {}).get("batchCustomLink")
                        if isinstance(batch_arr, list) and batch_arr:
                            chunk_links = [
                                str(item.get("shortLink") or "").strip()
                                for item in batch_arr
                                if isinstance(item, dict)
                            ]
                        else:
                            chunk_links = _extract_shortlinks_from_obj(data)
                    if not chunk_links:
                        print(
                            f"[SHOPEE_DEBUG] batchCustomLink empty status={resp.status_code} body={text[:250]!r}",
                            flush=True,
                        )
                except ShopeeNotLoggedInError:
                    raise
                except Exception as exc:
                    logger.debug("batchCustomLink warning: %s", exc)

                # 2. Fallback per-URL generateShortLink mutation if batch didn't return all links
                if len([x for x in chunk_links if x]) < len(chunk):
                    fallback_links: list[str] = []
                    for idx, orig_url in enumerate(chunk):
                        if idx < len(chunk_links) and chunk_links[idx]:
                            fallback_links.append(chunk_links[idx])
                            continue
                        single_payload = {
                            "operationName": "generateShortLink",
                            "query": GENERATE_SHORT_LINK_MUTATION,
                            "variables": {"input": {"originUrl": orig_url, "subIds": sub_ids}},
                        }
                        try:
                            s_resp = await session.post(
                                f"{SHOPEE_AFFILIATE_GQL_URL}?q=generateShortLink",
                                headers=headers,
                                json=single_payload,
                            )
                            s_text = s_resp.text or ""
                            try:
                                s_data = s_resp.json()
                            except Exception:
                                s_data = None
                            if _is_auth_error_payload(s_resp.status_code, s_data, s_text):
                                raise ShopeeNotLoggedInError(
                                    "Cookie Shopee Affiliate của bạn đã hết hạn. Hãy nạp lại Cookie mới."
                                )
                            short_url = ((s_data or {}).get("data") or {}).get("generateShortLink", {}).get("shortLink")
                            if not short_url:
                                found = _extract_shortlinks_from_obj(s_data)
                                short_url = found[0] if found else ""
                            fallback_links.append(str(short_url or "").strip())
                        except ShopeeNotLoggedInError:
                            raise
                        except Exception:
                            fallback_links.append("")
                    chunk_links = fallback_links

                for idx in range(len(chunk)):
                    all_converted.append(chunk_links[idx] if idx < len(chunk_links) else "")

        # 3. If curl_cffi missed any URLs and Chrome Extension Bridge is online for this token, fill them via Bridge
        missing_indices = [i for i, u in enumerate(all_converted) if "s.shopee.vn/" not in str(u or "")]
        if missing_indices and extension_bridge.is_connected(bridge_token):
            try:
                missing_urls = [clean_urls[i] for i in missing_indices]
                raw_filled = await extension_bridge.request_shortlinks(
                    missing_urls,
                    sub_id=cleaned_sub,
                    token=bridge_token,
                )
                print(f"[SHORTLINK_RAW_BRIDGE] {raw_filled}", flush=True)
                filled_links, _ = _parse_bridge_shortlink_response(raw_filled, missing_urls)
                for idx_pos, sl in zip(missing_indices, filled_links):
                    sl_clean = str(sl or "").strip()
                    if "s.shopee.vn/" in sl_clean:
                        all_converted[idx_pos] = sl_clean
            except Exception as bridge_exc:
                logger.warning("Extension Bridge shortlink fill failed: %s", bridge_exc)

        print(
            f"[SHOPEE_DEBUG] source=curl_cffi_shortlink session={sid} input={len(clean_urls)} "
            f"converted={sum(1 for x in all_converted if 's.shopee.vn/' in x)}",
            flush=True,
        )
        return all_converted

    async def convert_to_affiliate_links(
        self,
        urls: list[str],
        sub_id: str = "",
        session_id: str | None = None,
        retries: int = 1,
        bridge_token: str | None = None,
    ) -> list[str]:
        """Convert product URLs to verified https://s.shopee.vn/... links with automatic retry for failed items."""
        clean_urls = [str(u or "").strip() for u in urls]
        if not clean_urls:
            return []

        results = [""] * len(clean_urls)
        pending_indices = [i for i, u in enumerate(clean_urls) if u]

        for attempt in range(max(1, retries + 1)):
            if not pending_indices:
                break
            batch_urls = [clean_urls[i] for i in pending_indices]
            try:
                converted = await self.generate_short_links(
                    urls=batch_urls,
                    sub_id=sub_id,
                    session_id=session_id,
                    bridge_token=bridge_token,
                )
                for pos, sl in zip(pending_indices, converted):
                    sl_clean = str(sl or "").strip()
                    if sl_clean.lower().startswith(("https://s.shopee.vn/", "http://s.shopee.vn/")):
                        results[pos] = sl_clean
            except Exception as exc:
                logger.warning("convert_to_affiliate_links attempt %d failed: %s", attempt + 1, exc)

            pending_indices = [i for i in pending_indices if not results[i]]
            if pending_indices and attempt < retries:
                await asyncio.sleep(1.0)

        return results

    async def convert_to_shortlinks(
        self,
        urls: list[str],
        sub_id: str = "",
        session_id: str | None = None,
        bridge_token: str | None = None,
    ) -> list[str]:
        """Alias for generate_short_links."""
        return await self.generate_short_links(
            urls=urls,
            sub_id=sub_id,
            session_id=session_id,
            bridge_token=bridge_token,
        )

    # ------------------------------------------------------------------
    # Normalization, Open API, Mock Mode & Public Search Entrypoints
    # ------------------------------------------------------------------

    def _build_auth_header(self, payload_json: str) -> dict[str, str]:
        timestamp = int(time.time())
        signature_factor = f"{self.app_id}{timestamp}{payload_json}{self.app_secret}"
        signature = hashlib.sha256(signature_factor.encode("utf-8")).hexdigest()
        return {
            "Authorization": (
                f"SHA256 Credential={self.app_id}, "
                f"Timestamp={timestamp}, "
                f"Signature={signature}"
            ),
            "Content-Type": "application/json",
        }

    def _normalize_product(self, raw: dict[str, Any], matched_keyword: str) -> dict[str, Any]:
        price_min = _normalize_price(raw.get("priceMin"))
        price_max = _normalize_price(raw.get("priceMax")) or price_min
        if price_max < price_min:
            price_max = price_min

        commission_rate = _normalize_rate(raw.get("commissionRate"))
        shopee_rate = _normalize_rate(raw.get("shopeeCommissionRate"))
        seller_rate = _normalize_rate(raw.get("sellerCommissionRate"))

        if commission_rate == 0.0 and (shopee_rate > 0 or seller_rate > 0):
            commission_rate = round(shopee_rate + seller_rate, 2)
        elif shopee_rate > 0 and seller_rate > 0 and commission_rate < round(shopee_rate + seller_rate, 2):
            commission_rate = round(shopee_rate + seller_rate, 2)

        estimated_commission = round(price_min * (commission_rate / 100.0))
        raw_commission = _normalize_price(raw.get("commission"))

        item_id = str(raw.get("itemId", ""))
        shop_id = str(raw.get("shopId") or raw.get("shop_id") or "")
        offer_link = str(raw.get("offerLink", ""))
        origin_url = str(raw.get("originUrl") or "")
        if not origin_url:
            if shop_id.isdigit() and item_id.isdigit():
                origin_url = f"https://shopee.vn/product/{shop_id}/{item_id}"
            else:
                origin_url = offer_link

        normalized_img = _normalize_image_url(raw.get("imageUrl", ""))
        normalized_gallery = _extract_image_gallery(raw)
        normalized_videos = _extract_video_urls(raw)
        if normalized_img and normalized_img not in normalized_gallery:
            normalized_gallery.insert(0, normalized_img)

        return {
            "itemId": item_id,
            "shopId": shop_id,
            "productName": str(raw.get("productName", "")),
            "imageUrl": normalized_img or (normalized_gallery[0] if normalized_gallery else ""),
            "images": normalized_gallery,
            "videos": normalized_videos,
            "priceMin": price_min,
            "priceMax": price_max,
            "sales": _to_int(raw.get("sales"), 0),
            "ratingStar": round(_to_float(raw.get("ratingStar"), 0.0), 1),
            "commissionRate": commission_rate,
            "sellerCommissionRate": seller_rate,
            "shopeeCommissionRate": shopee_rate,
            "commission": raw_commission if raw_commission > 0 else estimated_commission,
            "estimated_commission": estimated_commission if estimated_commission > 0 else raw_commission,
            "offerLink": offer_link or origin_url,
            "originUrl": origin_url,
            "shopName": str(raw.get("shopName", "")),
            "shopType": _normalize_shop_type(raw.get("shopType")),
            "sourceType": str(raw.get("sourceType") or "affiliate_xtra"),
            "matched_keyword": matched_keyword,
        }

    def _generate_mock_products(self, keyword: str, limit: int = 15) -> list[dict[str, Any]]:
        cleaned_kw = keyword.strip()
        seed = int(hashlib.md5(cleaned_kw.lower().encode("utf-8")).hexdigest()[:8], 16)
        rng = random.Random(seed)

        count = min(max(limit, 1), len(MOCK_PRODUCT_TEMPLATES))
        display_kw = cleaned_kw.title()
        results: list[dict[str, Any]] = []

        for idx in range(count):
            title_tpl, shop_type, min_rate, max_rate = MOCK_PRODUCT_TEMPLATES[idx]
            item_id = str(10_000_000_000 + rng.randint(100_000, 89_999_999))
            shop_id = str(100_000_000 + rng.randint(100_000, 899_999))

            price_min = rng.randrange(45_000, 855_000, 5_000)
            price_max = price_min + rng.choice([0, 15_000, 30_000, 50_000, 100_000])

            commission_rate = round(rng.uniform(min_rate, max_rate), 1)
            shopee_rate = round(rng.uniform(2.5, min(6.5, commission_rate)), 1)
            seller_rate = round(max(0.0, commission_rate - shopee_rate), 1)
            commission_rate = round(shopee_rate + seller_rate, 1)

            sales = rng.randint(120, 28_500)
            rating_star = round(rng.uniform(4.5, 5.0), 1)
            shop_name = MOCK_SHOP_NAMES[idx % len(MOCK_SHOP_NAMES)]

            label = quote(f"{cleaned_kw[:18]} #{idx + 1}")
            image_url = f"https://placehold.co/400x400/FFF3EE/EE4D2D.png?text={label}"

            raw_item = {
                "itemId": item_id,
                "shopId": shop_id,
                "productName": title_tpl.format(kw=display_kw),
                "imageUrl": image_url,
                "priceMin": price_min,
                "priceMax": price_max,
                "sales": sales,
                "ratingStar": rating_star,
                "commissionRate": commission_rate,
                "sellerCommissionRate": seller_rate,
                "shopeeCommissionRate": shopee_rate,
                "commission": round(price_min * (commission_rate / 100.0)),
                "offerLink": f"https://s.shopee.vn/mock-aff-{item_id}",
                "originUrl": f"https://shopee.vn/product/{shop_id}/{item_id}",
                "shopName": shop_name,
                "shopType": shop_type,
            }
            results.append(self._normalize_product(raw_item, matched_keyword=cleaned_kw))

        results.sort(key=lambda item: item["commissionRate"], reverse=True)
        return results

    async def _post_graphql_open_api(self, query: str, variables: dict[str, Any]) -> dict[str, Any]:
        payload = {"query": query, "variables": variables}
        payload_json = json.dumps(payload, separators=(",", ":"), ensure_ascii=False)
        headers = self._build_auth_header(payload_json)

        async with httpx.AsyncClient(timeout=15.0) as client:
            response = await client.post(
                self.api_url,
                content=payload_json.encode("utf-8"),
                headers=headers,
            )
            response.raise_for_status()
            data = response.json()

        if "errors" in data and data["errors"]:
            err_msg = data["errors"][0].get("message", "Lỗi không xác định từ Shopee API")
            raise RuntimeError(f"Shopee GraphQL error: {err_msg}")

        return data.get("data", {})

    async def search_products(
        self,
        keyword: str,
        limit: int = 20,
        session_id: str | None = None,
    ) -> list[dict[str, Any]]:
        """Search high-commission Shopee products for a single keyword."""
        cleaned_kw = keyword.strip()
        if not cleaned_kw:
            return []

        if self.mock_mode:
            return self._generate_mock_products(cleaned_kw, limit=limit)

        if self.use_open_api:
            data = await self._post_graphql_open_api(
                PRODUCT_OFFER_V2_QUERY,
                {"keyword": cleaned_kw, "sortType": 5, "page": 1, "limit": limit},
            )
            nodes = (data.get("productOfferV2") or {}).get("nodes") or []
            return [self._normalize_product(node, matched_keyword=cleaned_kw) for node in nodes]

        grouped = await self.search_keywords_grouped([cleaned_kw], limit_per_keyword=limit, session_id=session_id)
        return grouped.get(cleaned_kw, [])

    async def generate_short_link(
        self,
        origin_url: str,
        sub_ids: list[str] | None = None,
        session_id: str | None = None,
        bridge_token: str | None = None,
    ) -> str:
        """Generate a single Affiliate short link with optional SubIDs."""
        cleaned_url = origin_url.strip()
        if not cleaned_url:
            raise ValueError("origin_url không được để trống.")

        clean_sub_ids = [s.strip() for s in (sub_ids or []) if s and s.strip()]

        if self.mock_mode:
            if not clean_sub_ids:
                return cleaned_url
            parsed = urlparse(cleaned_url)
            query_params = dict(parse_qsl(parsed.query))
            query_params["sub_id"] = "-".join(clean_sub_ids)
            return urlunparse(parsed._replace(query=urlencode(query_params)))

        if self.use_open_api:
            data = await self._post_graphql_open_api(
                GENERATE_SHORT_LINK_MUTATION,
                {"input": {"originUrl": cleaned_url, "subIds": clean_sub_ids}},
            )
            short_link = (data.get("generateShortLink") or {}).get("shortLink")
            if not short_link:
                raise RuntimeError("Không nhận được shortLink từ Shopee API.")
            return str(short_link)

        sub_id = clean_sub_ids[0] if clean_sub_ids else ""
        links = await self.generate_short_links(
            [cleaned_url],
            sub_id=sub_id,
            session_id=session_id,
            bridge_token=bridge_token,
        )
        if links and links[0]:
            return links[0]
        raise RuntimeError("Không thể tạo link rút gọn s.shopee.vn cho sản phẩm này.")

    async def search_keywords_grouped(
        self,
        keywords: list[str],
        limit_per_keyword: int = 50,
        session_id: str | None = None,
        bridge_token: str | None = None,
        sort_by: str = "default",
        mall_only: bool = False,
        force_refresh: bool = False,
    ) -> dict[str, list[dict[str, Any]]]:
        """Search up to 3 keywords via isolated Chrome Extension bridge (with 5-min TTL cache)."""
        unique_keywords: list[str] = []
        seen_kw: set[str] = set()
        for kw in keywords:
            cleaned = kw.strip()
            if cleaned and cleaned.lower() not in seen_kw:
                seen_kw.add(cleaned.lower())
                unique_keywords.append(cleaned)

        unique_keywords = unique_keywords[:3]
        if not unique_keywords:
            return {}

        result_map: dict[str, list[dict[str, Any]]] = {}
        missing_keywords: list[str] = []

        for kw in unique_keywords:
            if not force_refresh:
                cached = self.get_cached_search(kw, sort_by=sort_by, mall_only=mall_only)
                if cached is not None:
                    result_map[kw] = cached
                    continue
            missing_keywords.append(kw)

        if not missing_keywords:
            return result_map

        if self.mock_mode or self.use_open_api:
            batches = await asyncio.gather(
                *(self.search_products(kw, limit=limit_per_keyword, session_id=session_id) for kw in missing_keywords)
            )
            fetched = dict(zip(missing_keywords, batches))
        else:
            fetched = await self._search_keywords_via_bridge(
                keywords=missing_keywords,
                limit_per_keyword=limit_per_keyword,
                bridge_token=bridge_token,
            )

        for kw in missing_keywords:
            items = fetched.get(kw, [])
            if mall_only:
                items = [it for it in items if "mall" in str(it.get("shopType") or "").lower()]
            if items:
                self.set_cached_search(kw, items, sort_by=sort_by, mall_only=mall_only)
            result_map[kw] = items

        return result_map

    @staticmethod
    def merge_and_rank_products(
        batches: list[list[dict[str, Any]]],
        reference_keywords: list[str] | None = None,
        max_items: int = 150,
        strict_match: bool = True,
    ) -> list[dict[str, Any]]:
        """Deduplicate by itemId, classify Group 1 (exact core+brand match) vs Group 2 (partial), preserving Shopee order."""
        deduped: dict[str, dict[str, Any]] = {}
        for batch in batches:
            for item in batch:
                item_id = item.get("itemId")
                if not item_id or item_id in deduped:
                    continue
                if reference_keywords and not _is_product_relevant(
                    str(item.get("productName", "")),
                    reference_keywords,
                ):
                    continue
                deduped[item_id] = item

        ordered_items = list(deduped.values())
        primary_kw = reference_keywords[0] if reference_keywords else ""
        core_tokens = _extract_mandatory_core_tokens(primary_kw)

        def _rank_key(item: dict[str, Any]) -> tuple[float, float, int]:
            total_rate = _to_float(item.get("commissionRate"))
            if total_rate <= 0:
                total_rate = _to_float(item.get("shopeeCommissionRate")) + _to_float(item.get("sellerCommissionRate"))
            est_comm = _to_float(item.get("estimated_commission") or item.get("commission"))
            sales = _to_int(item.get("sales"))
            return (total_rate, est_comm, sales)

        if not core_tokens:
            ordered_items.sort(key=_rank_key, reverse=True)
            return ordered_items[:max_items]

        group1_exact: list[dict[str, Any]] = []
        group2_partial: list[dict[str, Any]] = []
        for item in ordered_items:
            name = str(item.get("productName", ""))
            if _matches_all_core_tokens(name, core_tokens):
                group1_exact.append(item)
            else:
                group2_partial.append(item)

        if strict_match and len(group1_exact) >= 3:
            group1_exact.sort(key=_rank_key, reverse=True)
            return group1_exact[:max_items]

        combined = group1_exact + group2_partial
        combined.sort(key=_rank_key, reverse=True)
        return combined[:max_items]

    async def find_top_commission_shops_for_product(
        self,
        product: dict[str, Any],
        top_n: int = 5,
        session_id: str | None = None,
        bridge_token: str | None = None,
    ) -> list[dict[str, Any]]:
        """Find Top N shops selling the same/similar product, ranked by highest total commissionRate."""
        target_n = max(1, min(50, int(top_n or 5)))
        raw_name = str(product.get("productName") or "").strip()
        matched_kw = str(product.get("matched_keyword") or "").strip()

        # Build a clean, focused query from product name (remove promo tags & symbols)
        cleaned = re.sub(r"\[[^\]]*\]|\([^\)]*\)", " ", raw_name)
        cleaned = re.sub(r"[^\w\sÀ-ỹ]", " ", cleaned)
        words = [w for w in cleaned.split() if len(w) >= 2]
        focused_query = " ".join(words[:7]).strip()
        query = focused_query or matched_kw or raw_name[:60].strip()

        candidates: list[dict[str, Any]] = []
        if query:
            try:
                grouped = await self.search_keywords_grouped(
                    [query],
                    limit_per_keyword=50,
                    session_id=session_id,
                    bridge_token=bridge_token,
                )
                candidates = grouped.get(query, [])
            except Exception as exc:
                logger.warning("find_top_commission_shops_for_product(%s) fallback to origin item: %s", query, exc)

        # Always include the originally selected product so it is never lost
        merged_raw = list(candidates) + [product]

        # Deduplicate by (shopId, itemId) keeping highest commissionRate
        by_key: dict[str, dict[str, Any]] = {}
        for item in merged_raw:
            if not isinstance(item, dict):
                continue
            sid = str(item.get("shopId") or item.get("shop_id") or "").strip()
            iid = str(item.get("itemId") or item.get("item_id") or "").strip()
            key = f"{sid}_{iid}" if (sid or iid) else str(item.get("offerLink") or item.get("productName") or id(item))
            existing = by_key.get(key)
            if existing is None or _to_float(item.get("commissionRate")) > _to_float(existing.get("commissionRate")):
                by_key[key] = item

        deduped = list(by_key.values())
        # Filter to items reasonably relevant to the product if we have enough matches
        core_tokens = _extract_mandatory_core_tokens(query)[:3]
        if core_tokens:
            relevant = [
                it for it in deduped
                if _matches_all_core_tokens(str(it.get("productName") or ""), core_tokens[:2])
            ]
            if len(relevant) >= min(target_n, 2):
                deduped = relevant

        # Rank by total commissionRate desc -> estimated_commission desc -> sales desc
        deduped.sort(
            key=lambda x: (
                _to_float(x.get("commissionRate")),
                _to_float(x.get("estimated_commission") or x.get("commission")),
                _to_int(x.get("sales")),
            ),
            reverse=True,
        )

        # Prefer distinct shops first, then fill remaining slots if needed
        picked: list[dict[str, Any]] = []
        seen_shops: set[str] = set()
        overflow: list[dict[str, Any]] = []
        for item in deduped:
            sid = str(item.get("shopId") or item.get("shop_id") or "").strip()
            if sid and sid in seen_shops:
                overflow.append(item)
                continue
            if sid:
                seen_shops.add(sid)
            picked.append(item)
            if len(picked) >= target_n:
                break

        if len(picked) < target_n:
            for item in overflow:
                picked.append(item)
                if len(picked) >= target_n:
                    break

        return picked[:target_n] if picked else [product]

    async def search_multi_keywords(
        self,
        keywords: list[str],
        limit_per_keyword: int = 20,
        session_id: str | None = None,
    ) -> list[dict[str, Any]]:
        """Search multiple keywords concurrently, deduplicate by itemId, and sort by commissionRate."""
        grouped = await self.search_keywords_grouped(
            keywords,
            limit_per_keyword=limit_per_keyword,
            session_id=session_id,
        )
        return self.merge_and_rank_products(
            list(grouped.values()),
            reference_keywords=keywords,
        )


shopee_client = ShopeeAffiliateClient()
