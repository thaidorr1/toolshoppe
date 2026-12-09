"""Service for extracting product search keywords using Gemini AI (with retry & regex fallback)."""

from __future__ import annotations

import asyncio
import logging
import re
import time
import unicodedata
from typing import Any

import httpx
from google import genai
from google.genai import types
from pydantic import BaseModel, Field

from backend.config import settings
from backend.services.input_parser import parse_url_metadata

logger = logging.getLogger(__name__)

MAX_GEMINI_RETRIES = 2  # 1 initial attempt + max 1 retry
RETRY_BACKOFF_SECONDS = (0.35,)
GEMINI_TEXT_TIMEOUT_SECONDS = 3.5
GEMINI_IMAGE_TIMEOUT_SECONDS = 12.0
EXTRACTION_CACHE_TTL_SECONDS = 5 * 60.0  # 5 minutes

_TEXT_EXPANSION_CACHE: dict[tuple[str, bool], tuple[float, KeywordExtractionResult]] = {}

PROMO_SPAM_PATTERNS = [
    r"\[[^\]]*\]",
    r"\([^\)]*(?:freeship|sale|xả kho|giảm giá|chính hãng|hoàn xu|hỏa tốc|flash)[^\)]*\)",
    r"\b(?:freeship|free\s*ship|chính\s*hãng|hoàn\s*xu|mã\s*giảm\s*giá|giảm\s*sốc|giá\s*rẻ|giá\s*sỉ|tận\s*kho|hot\s*trend|siêu\s*hot|bán\s*chạy|flash\s*sale|sale\s*sốc|sale|xả\s*kho|fullbox|full\s*box|loại\s*1|hỏa\s*tốc|nhập\s*mã|tặng\s*kèm|voucher|deal\s*sốc|siêu\s*rẻ|cam\s*kết|bảo\s*hành\s*\d+\s*(?:tháng|năm))\b",
]


class MissingGeminiAPIKeyError(ValueError):
    """Raised when GEMINI_API_KEY is not configured in environment/.env."""


class KeywordExtractionResult(BaseModel):
    product_name: str = Field(
        ...,
        description="Tên sản phẩm đã được làm sạch, chuẩn tiếng Việt, không chứa từ rác quảng cáo.",
    )
    main_keyword: str = Field(
        ...,
        description="Từ khóa tìm kiếm chính xác nhất trên Shopee, ngắn gọn dài khoảng 3-6 từ.",
    )
    alternative_keywords: list[str] = Field(
        default_factory=list,
        description=(
            "Tối đa 2 từ khóa mở rộng sát nghĩa (bỏ bớt tính từ quá hẹp, đồng nghĩa hoặc theo kiểu dáng/công dụng) "
            "để tăng độ phủ và tìm thêm nhiều shop tương tự trên Shopee."
        ),
    )


IMAGE_EXTRACTION_PROMPT = """Bạn là chuyên gia tìm kiếm sản phẩm trên sàn thương mại điện tử Shopee Việt Nam.
Hãy quan sát thật kỹ hình ảnh sản phẩm và phân tích chi tiết:
1. Loại sản phẩm chính xác là gì?
2. Thương hiệu / nhãn hiệu (nếu nhìn thấy) và mã model / dung tích / phiên bản (VD: B5, SPF50, 236ml...).
3. Kiểu dáng, chất liệu và công dụng chính.

Dựa trên phân tích đó, hãy trả về JSON đúng cấu trúc:
- product_name: Tên sản phẩm đầy đủ, rõ ràng, tự nhiên bằng tiếng Việt.
- main_keyword: Từ khóa tìm kiếm chính xác nhất trên Shopee (dài 2-6 từ, giữ nguyên tên thương hiệu & mã model nếu có).
- alternative_keywords: Tối đa 2 từ khóa đồng nghĩa hoặc sát với mặt hàng người mua thường gõ nhất trên Shopee.
  QUY TẮC BẮT BUỘC:
  * KHÓA THƯƠNG HIỆU & MÃ MODEL: Nếu sản phẩm có tên hãng (VD: Cerave, Cetaphil, Simple, Cocoon, Anker, Baseus...) hoặc mã model (B5, SPF50, 236ml...), MỌI từ khóa mở rộng BẮT BUỘC phải giữ nguyên tên hãng / mã đó (tuyệt đối không làm rơi mất tên hãng).
  * TUYỆT ĐỐI KHÔNG cắt rời từ ghép tiếng Việt làm biến đổi nghĩa (VD: "bao lì xì" không tách thành "bao lì" / "bao xì"; "dầu gội đầu" không tách thành "dầu gội" / "gội đầu").
  * Nếu tên sản phẩm chi tiết từ 5 từ trở lên, chỉ sinh tối đa 1 biến thể rút gọn giữ nguyên loại sản phẩm + hãng + mã chính.
"""

TEXT_EXTRACTION_PROMPT_TEMPLATE = """Bạn là chuyên gia tối ưu từ khóa tìm kiếm sản phẩm trên Shopee Việt Nam.
Đầu vào thô từ người dùng hoặc tiêu đề trang web:
"{raw_text}"

Hãy thực hiện:
1. Loại bỏ toàn bộ từ rác quảng cáo, khuyến mãi, ký tự đặc biệt (ví dụ: [Mã giảm giá], [FREESHIP], Freeship, Chính hãng, Hoàn xu, Sale, Hot trend, Giảm sốc, Giá rẻ, emoji, dấu ngoặc vuông...).
2. Chuẩn hóa tên sản phẩm rõ ràng, đúng trọng tâm bằng tiếng Việt.
3. Tạo 1 từ khóa tìm kiếm chính xác nhất trên Shopee (giữ nguyên danh từ ghép tiếng Việt + tên thương hiệu + mã model nếu có).
4. Tạo tối đa 2 từ khóa mở rộng sát với mặt hàng người mua tìm nhất trên Shopee.
   QUY TẮC BẮT BUỘC:
   - KHÓA THƯƠNG HIỆU & MÃ MODEL: Nếu từ khóa gốc có tên thương hiệu (VD: Cerave, Cetaphil, Simple, Cocoon, Anker, Baseus...), mã model (B5, SPF50, 236ml...) hoặc tên riêng, TẤT CẢ từ khóa mở rộng BẮT BUỘC phải giữ nguyên tên thương hiệu / mã đó!
     * VD đúng: "sữa rửa mặt Cerave" -> ["sữa rửa mặt Cerave cho da dầu", "sữa rửa mặt Cerave dịu nhẹ"] (KHÔNG bao giờ sinh "sữa rửa mặt dịu nhẹ" bị mất chữ Cerave).
   - Nếu người dùng nhập tên chi tiết từ 5 từ trở lên, chỉ sinh tối đa 1 biến thể rút gọn giữ nguyên: loại sản phẩm + hãng + mã chính.
   - TUYỆT ĐỐI KHÔNG cắt rời từ ghép tiếng Việt làm biến đổi nghĩa (VD: "bao lì xì" -> ["bao lì xì tết", "phong bao lì xì"], không tách thành "bao lì", "bao xì").

Trả về JSON đúng cấu trúc schema đã định nghĩa.
"""


def _get_genai_client(timeout_seconds: float = GEMINI_TEXT_TIMEOUT_SECONDS) -> genai.Client:
    api_key = settings.GEMINI_API_KEY.strip()
    if not api_key:
        raise MissingGeminiAPIKeyError(
            "Chưa cấu hình GEMINI_API_KEY trong file .env. "
            "Vui lòng thêm GEMINI_API_KEY=<your_api_key> vào file .env rồi thử lại."
        )
    timeout_ms = max(1000, int(timeout_seconds * 1000))
    return genai.Client(
        api_key=api_key,
        http_options=types.HttpOptions(timeout=timeout_ms),
    )


def _is_transient_gemini_error(exc: Exception) -> bool:
    text = str(exc).upper()
    return any(
        marker in text
        for marker in (
            "503",
            "UNAVAILABLE",
            "OVERLOADED",
            "429",
            "RESOURCE_EXHAUSTED",
            "DEADLINE_EXCEEDED",
            "TIMEOUT",
            "INTERNAL",
        )
    )


def _call_gemini_with_retry(
    client: genai.Client,
    contents: Any,
    config: types.GenerateContentConfig,
    max_attempts: int = MAX_GEMINI_RETRIES,
    deadline_seconds: float | None = None,
) -> Any:
    """Call Gemini with short timeout and at most 1 retry on transient errors."""
    last_exc: Exception | None = None
    started_at = time.monotonic()
    for attempt in range(max(1, max_attempts)):
        if deadline_seconds is not None and (time.monotonic() - started_at) >= deadline_seconds:
            raise TimeoutError(f"Gemini exceeded {deadline_seconds:.1f}s timeout budget")
        try:
            return client.models.generate_content(
                model=settings.GEMINI_MODEL,
                contents=contents,
                config=config,
            )
        except Exception as exc:
            last_exc = exc
            # On 503/overloaded or timeout during fast text expansion, fail fast to local fallback
            if "503" in str(exc) or "UNAVAILABLE" in str(exc).upper() or "TIMEOUT" in str(exc).upper():
                if attempt >= max_attempts - 1 or (
                    deadline_seconds is not None and (time.monotonic() - started_at) >= deadline_seconds * 0.6
                ):
                    raise
            if _is_transient_gemini_error(exc) and attempt < max_attempts - 1:
                delay = RETRY_BACKOFF_SECONDS[min(attempt, len(RETRY_BACKOFF_SECONDS) - 1)]
                if deadline_seconds is not None:
                    remaining = deadline_seconds - (time.monotonic() - started_at)
                    if remaining <= delay + 0.5:
                        raise
                logger.warning(
                    "Gemini API transient error (attempt %d/%d): %s. Retrying in %.2fs...",
                    attempt + 1,
                    max_attempts,
                    exc,
                    delay,
                )
                time.sleep(delay)
                continue
            raise
    if last_exc is not None:
        raise last_exc
    raise RuntimeError("Gemini API call failed unexpectedly.")


def _parse_structured_response(response: Any) -> KeywordExtractionResult:
    if getattr(response, "parsed", None) is not None:
        parsed = response.parsed
        if isinstance(parsed, KeywordExtractionResult):
            return parsed
        return KeywordExtractionResult.model_validate(parsed)

    text = getattr(response, "text", None)
    if not text:
        raise RuntimeError("Gemini không trả về nội dung hợp lệ.")
    return KeywordExtractionResult.model_validate_json(text)


_COMMON_VN_NO_DIACRITIC_WORDS = {
    "ao", "quan", "vay", "dam", "giay", "dep", "tui", "vi", "mu", "non", "kinh",
    "dong", "ho", "nhan", "vong", "day", "chuyen", "bong", "tai", "nghe", "loa",
    "sac", "cap", "pin", "op", "lung", "dan", "cuong", "luc", "dien", "thoai",
    "may", "tinh", "ban", "phim", "chuot", "quat", "den", "noi", "chao", "bep",
    "binh", "ly", "coc", "chen", "bat", "dua", "muong", "thung", "ke", "tu",
    "sua", "rua", "mat", "kem", "chong", "nang", "duong", "am", "son", "moi",
    "phan", "nuoc", "hoa", "tay", "trang", "dau", "goi", "xa", "tam", "xit",
    "thom", "mat", "na", "bao", "li", "xi", "tet", "phong", "nam", "nu", "be",
    "tre", "em", "cho", "cua", "va", "voi", "loai", "hang", "moi", "dep", "gia",
    "re", "cao", "tot", "sieu", "chinh", "bo", "set", "combo", "mau", "size",
    "den", "trang", "do", "xanh", "vang", "hong", "xam", "da", "kho", "nhay",
    "cam", "nhe", "ben", "gon", "mini", "to", "nho", "dai", "ngan", "rong",
    "form", "full", "box", "hot", "trend", "sale", "free", "ship", "xtra",
}


def _strip_accents_lower(text: str) -> str:
    raw = (text or "").replace("đ", "d").replace("Đ", "D")
    decomposed = unicodedata.normalize("NFKD", raw)
    no_marks = "".join(ch for ch in decomposed if not unicodedata.combining(ch))
    return " ".join(re.sub(r"[^a-z0-9\s]+", " ", no_marks.lower()).split())


def _extract_locked_tokens(source_text: str) -> set[str]:
    """Identify brand names, English words, proper nouns, or numeric/model codes that MUST be preserved."""
    locked: set[str] = set()
    raw_tokens = re.findall(r"[A-Za-z0-9À-ỹ]+", source_text or "")
    for idx, tok in enumerate(raw_tokens):
        norm = _strip_accents_lower(tok)
        if not norm or len(norm) < 2:
            continue
        # 1. Contains digits -> model/volume/spec code (e.g. B5, SPF50, 236ml, S24, 65W)
        if any(ch.isdigit() for ch in norm):
            locked.add(norm)
            continue
        # 2. Pure ASCII token with no Vietnamese accents
        is_pure_ascii = tok.isascii()
        if is_pure_ascii:
            # Explicit capitalized proper noun / brand (not just sentence-initial word) or non-Vietnamese spelling
            has_non_vn_letters = any(ch in norm for ch in ("f", "j", "w", "z")) or bool(
                re.search(r"(ck|ph|sh|th|wh|wr|kn|qu|ee|oo|ll|ss|tt|cc|pp|bb|dd|gg|rr|nn|mm|zz|ve$|le$|er$|or$|on$|us$|is$|ix$|ex$)", norm)
            )
            is_capitalized_brand = (idx > 0 and tok[0].isupper()) or (
                any(ch.isupper() for ch in tok[1:])
            )
            if norm not in _COMMON_VN_NO_DIACRITIC_WORDS and (
                has_non_vn_letters or is_capitalized_brand or len(norm) >= 5
            ):
                locked.add(norm)
    return locked


def _is_meaningless_fragment(main_kw: str, candidate: str) -> bool:
    """Reject candidate keywords that are merely chopped subsets/fragments of Vietnamese compound words."""
    main_tokens = [t for t in re.split(r"\s+", main_kw.strip().lower()) if t]
    cand_tokens = [t for t in re.split(r"\s+", candidate.strip().lower()) if t]
    if not cand_tokens:
        return True
    # Reject single-word fragments when main keyword has 2+ words
    if len(main_tokens) >= 2 and len(cand_tokens) < 2:
        return True
    # Reject any shorter strict subset of a 2..4-word main keyword (e.g. "bao lì", "bao xì" from "bao lì xì";
    # "dầu gội", "gội đầu" from "dầu gội đầu")
    if len(main_tokens) <= 4 and len(cand_tokens) < len(main_tokens):
        if all(tok in main_tokens for tok in cand_tokens):
            return True
    return False


def _clean_alternative_keywords(
    main_kw: str,
    alts: list[str],
    max_count: int = 2,
    raw_source: str = "",
) -> list[str]:
    # If user entered a detailed product name (>= 5 words), allow at most 1 expanded variant
    main_word_count = len([t for t in re.split(r"\s+", main_kw.strip()) if t])
    effective_max = 1 if main_word_count >= 5 else max_count

    locked_tokens = _extract_locked_tokens(raw_source or main_kw)
    cleaned: list[str] = []
    seen = {main_kw.strip().lower()}
    for kw in alts:
        val = " ".join(str(kw).split()).strip()
        if not val or val.lower() in seen:
            continue
        if _is_meaningless_fragment(main_kw, val):
            continue
        # Post-check: every locked brand/model/English/numeric token from source MUST remain in expanded keyword
        if locked_tokens:
            cand_norm_tokens = set(_strip_accents_lower(val).split())
            cand_norm_str = f" {_strip_accents_lower(val)} "
            if not all(
                (lt in cand_norm_tokens or f" {lt} " in cand_norm_str or lt in cand_norm_str)
                for lt in locked_tokens
            ):
                continue
        seen.add(val.lower())
        cleaned.append(val)
        if len(cleaned) >= effective_max:
            break
    return cleaned


def _regex_fallback_extract(raw_text: str, expand: bool = True) -> KeywordExtractionResult:
    """Fallback keyword cleaner & expander using regex when Gemini API is overloaded."""
    cleaned = raw_text
    for pattern in PROMO_SPAM_PATTERNS:
        cleaned = re.sub(pattern, " ", cleaned, flags=re.IGNORECASE)

    # Remove non-word decorative symbols while preserving Vietnamese diacritics
    cleaned = re.sub(r"[|_~*#@!•★☆🔥💥⚡✅❌❤️]+", " ", cleaned)
    cleaned = re.sub(r"\s*[-/|,;:]+\s*", " ", cleaned)
    cleaned = " ".join(cleaned.split()).strip()

    if not cleaned:
        cleaned = " ".join(raw_text.split()).strip()

    tokens = cleaned.split()
    main_keyword = " ".join(tokens[:5]) if len(tokens) > 5 else cleaned

    if not expand:
        return KeywordExtractionResult(
            product_name=cleaned,
            main_keyword=main_keyword,
            alternative_keywords=[],
        )

    # Never chop 2-3 word Vietnamese compound nouns into broken fragments
    candidates: list[str] = []
    if len(tokens) >= 5:
        candidates.append(" ".join(tokens[:4]))
        candidates.append(f"{' '.join(tokens[:3])} cao cấp")
    else:
        candidates.append(f"{main_keyword} cao cấp")
        candidates.append(f"{main_keyword} chính hãng")

    alts = _clean_alternative_keywords(main_keyword, candidates, max_count=2)
    return KeywordExtractionResult(
        product_name=cleaned,
        main_keyword=main_keyword,
        alternative_keywords=alts,
    )


def extract_from_image(image_bytes: bytes, mime_type: str) -> KeywordExtractionResult:
    """Analyze a product image with Gemini (max 1 retry) and return structured Shopee keywords."""
    if not image_bytes:
        raise ValueError("Dữ liệu ảnh rỗng.")

    client = _get_genai_client(timeout_seconds=GEMINI_IMAGE_TIMEOUT_SECONDS)
    image_part = types.Part.from_bytes(
        data=image_bytes,
        mime_type=mime_type or "image/jpeg",
    )

    response = _call_gemini_with_retry(
        client,
        contents=[IMAGE_EXTRACTION_PROMPT, image_part],
        config=types.GenerateContentConfig(
            response_mime_type="application/json",
            response_schema=KeywordExtractionResult,
            temperature=0.25,
        ),
        max_attempts=MAX_GEMINI_RETRIES,
        deadline_seconds=GEMINI_IMAGE_TIMEOUT_SECONDS,
    )
    result = _parse_structured_response(response)
    result.alternative_keywords = _clean_alternative_keywords(
        result.main_keyword, result.alternative_keywords, max_count=2
    )
    return result


def extract_from_text(raw_text: str, expand: bool = True) -> KeywordExtractionResult:
    """Clean raw product text and optionally expand with 3.5s timeout, 5-min cache, and 0ms local fallback."""
    cleaned_input = " ".join(raw_text.split()).strip()
    if not cleaned_input:
        raise ValueError("Tên sản phẩm hoặc mô tả đầu vào không được để trống.")

    if not expand:
        return KeywordExtractionResult(
            product_name=cleaned_input,
            main_keyword=cleaned_input,
            alternative_keywords=[],
        )

    cache_key = (cleaned_input.lower(), bool(expand))
    cached_entry = _TEXT_EXPANSION_CACHE.get(cache_key)
    if cached_entry is not None:
        expires_at, cached_res = cached_entry
        if time.monotonic() < expires_at:
            return cached_res.model_copy(deep=True)
        _TEXT_EXPANSION_CACHE.pop(cache_key, None)

    try:
        client = _get_genai_client(timeout_seconds=GEMINI_TEXT_TIMEOUT_SECONDS)
    except MissingGeminiAPIKeyError:
        logger.warning("GEMINI_API_KEY missing; falling back to local keyword extractor.")
        res = _regex_fallback_extract(cleaned_input, expand=expand)
        _TEXT_EXPANSION_CACHE[cache_key] = (time.monotonic() + EXTRACTION_CACHE_TTL_SECONDS, res)
        return res

    prompt = TEXT_EXTRACTION_PROMPT_TEMPLATE.format(raw_text=cleaned_input)

    try:
        response = _call_gemini_with_retry(
            client,
            contents=prompt,
            config=types.GenerateContentConfig(
                response_mime_type="application/json",
                response_schema=KeywordExtractionResult,
                temperature=0.25,
            ),
            max_attempts=MAX_GEMINI_RETRIES,
            deadline_seconds=GEMINI_TEXT_TIMEOUT_SECONDS,
        )
        result = _parse_structured_response(response)
        result.alternative_keywords = _clean_alternative_keywords(
            result.main_keyword,
            result.alternative_keywords,
            max_count=2,
            raw_source=cleaned_input,
        )
        _TEXT_EXPANSION_CACHE[cache_key] = (time.monotonic() + EXTRACTION_CACHE_TTL_SECONDS, result)
        return result
    except Exception as exc:
        logger.warning(
            "Gemini text extraction failed/timed out (%s); instant local fallback.",
            exc,
        )
        res = _regex_fallback_extract(cleaned_input, expand=expand)
        _TEXT_EXPANSION_CACHE[cache_key] = (time.monotonic() + EXTRACTION_CACHE_TTL_SECONDS, res)
        return res


async def _download_image(image_url: str) -> tuple[bytes, str]:
    async with httpx.AsyncClient(follow_redirects=True, timeout=10.0) as client:
        response = await client.get(image_url)
        response.raise_for_status()
        content_type = response.headers.get("content-type", "image/jpeg").split(";")[0].strip()
        if not content_type.startswith("image/"):
            content_type = "image/jpeg"
        return response.content, content_type


async def extract_keywords(
    image_bytes: bytes | None = None,
    mime_type: str | None = None,
    url: str | None = None,
    product_name: str | None = None,
    expand: bool = True,
) -> dict[str, Any]:
    """Unified coordinator for extracting Shopee search keywords from image, URL, or text."""
    if image_bytes:
        result = await asyncio.to_thread(
            extract_from_image,
            image_bytes,
            mime_type or "image/jpeg",
        )
        return {
            **result.model_dump(),
            "source": "image",
        }

    if url and url.strip():
        metadata = await parse_url_metadata(url)
        raw_title = (metadata.get("raw_title") or "").strip()
        image_url = metadata.get("image_url")
        final_url = metadata.get("final_url") or url.strip()

        if raw_title:
            try:
                result = await asyncio.wait_for(
                    asyncio.to_thread(extract_from_text, raw_title, expand),
                    timeout=GEMINI_TEXT_TIMEOUT_SECONDS,
                )
            except asyncio.TimeoutError:
                logger.warning("extract_from_text(url_title) timed out after %.1fs; using local fallback.", GEMINI_TEXT_TIMEOUT_SECONDS)
                result = _regex_fallback_extract(raw_title, expand=expand)
            return {
                **result.model_dump(),
                "source": "url_title",
                "raw_title": raw_title,
                "image_url": image_url,
                "final_url": final_url,
            }

        if image_url:
            downloaded_bytes, downloaded_mime = await _download_image(image_url)
            result = await asyncio.to_thread(
                extract_from_image,
                downloaded_bytes,
                downloaded_mime,
            )
            return {
                **result.model_dump(),
                "source": "url_image",
                "raw_title": "",
                "image_url": image_url,
                "final_url": final_url,
            }

        raise ValueError(
            "Không thể trích xuất tiêu đề hoặc hình ảnh sản phẩm từ URL này. "
            "Hãy thử nhập trực tiếp tên sản phẩm hoặc tải ảnh lên."
        )

    if product_name and product_name.strip():
        try:
            result = await asyncio.wait_for(
                asyncio.to_thread(extract_from_text, product_name, expand),
                timeout=GEMINI_TEXT_TIMEOUT_SECONDS,
            )
        except asyncio.TimeoutError:
            logger.warning("extract_from_text(text) timed out after %.1fs; using local fallback.", GEMINI_TEXT_TIMEOUT_SECONDS)
            result = _regex_fallback_extract(product_name, expand=expand)
        return {
            **result.model_dump(),
            "source": "text",
        }

    raise ValueError("Vui lòng cung cấp ít nhất một đầu vào: ảnh, đường link URL, hoặc tên sản phẩm.")
