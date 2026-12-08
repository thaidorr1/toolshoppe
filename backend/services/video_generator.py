"""Multi-Scene Cinematic Affiliate Video Generator (Gemini AI + Vietnamese TTS Normalizer + Edge-TTS + Pillow + FFmpeg xfade/zoompan)."""

from __future__ import annotations

import asyncio
import io
import logging
import math
import os
import random
import re
import shutil
import struct
import subprocess
import time
import wave
from pathlib import Path
from typing import Any

import edge_tts
import httpx
from google import genai
from google.genai import types
from PIL import Image, ImageDraw, ImageEnhance, ImageFilter, ImageFont
from pydantic import BaseModel, Field

from backend.config import settings

logger = logging.getLogger(__name__)

VIDEO_WIDTH = 1080
VIDEO_HEIGHT = 1920
VIDEO_FPS = 30
XFADE_DURATION = 0.35

MAX_SOURCE_CLIPS = 8
MAX_CLIP_BYTES = 15 * 1024 * 1024  # 15 MB hard limit per source clip
PUBLIC_SEARCH_TIMEOUT_SECONDS = 10.0

CONTENT_ANGLES: dict[str, dict[str, str]] = {
    "pain_solution": {
        "label": "Đánh vào nỗi đau & Giải pháp (Pain-Point & Solution)",
        "instruction": (
            "Mở đầu bằng một rắc rối hoặc nỗi đau thực tế mà người mua thường gặp phải hàng ngày, "
            "sau đó giới thiệu sản phẩm như giải pháp xử lý gọn gàng, thực tế và dễ thấy hiệu quả."
        ),
    },
    "deal_hunter": {
        "label": "So sánh & Bóc giá hời (Deal Hunter)",
        "instruction": (
            "Tập trung phân tích mức giá cực hời sau khi giảm, tính nhẩm chi phí dùng mỗi ngày chỉ vài nghìn đồng "
            "hoặc so sánh giá trị nhận lại so với các lựa chọn đắt tiền hơn cùng phân khúc."
        ),
    },
    "authentic_review": {
        "label": "Trải nghiệm thực tế / Đập hộp chân thực (Authentic Review)",
        "instruction": (
            "Kể chuyện gần gũi như bạn bè nhắn tin rủ nhau mua đồ: nêu điểm ưng ý nhất khi cầm trên tay, "
            "cảm nhận thực tế sau khi dùng và nhắc nhẹ 1 lưu ý nhỏ khi chọn size/loại để tăng độ tin cậy tuyệt đối."
        ),
    },
    "curiosity_myth": {
        "label": "Cảnh báo & Tò mò (Curiosity / Myth-Busting)",
        "instruction": (
            "Mở đầu bằng câu gây tò mò hoặc đính chính một hiểu lầm phổ biến trước khi mua món đồ này, "
            "giải thích nhanh lý do vì sao nhiều người chọn nhầm và điểm làm mẫu này đáng tiền."
        ),
    },
    "use_case_gift": {
        "label": "Gợi ý theo tình huống / Quà tặng (Use-Case / Lifestyle)",
        "instruction": (
            "Gắn sản phẩm vào một bối cảnh sống cụ thể (đi học, đi làm, phối đồ đi chơi, decor góc làm việc, "
            "hoặc làm quà tặng người yêu/bạn bè) để người xem dễ hình dung mình đang sử dụng."
        ),
    },
}
CONTENT_ANGLE_KEYS = tuple(CONTENT_ANGLES.keys())

HOOK_FORMULAS: tuple[str, ...] = (
    "Câu hỏi chạm đúng nhu cầu thực tế của người xem trong 3 giây đầu (không chào hỏi dài dòng).",
    "Tình huống thực tế bất ngờ hoặc khoảnh khắc 'ước gì biết sớm hơn' khi cầm sản phẩm.",
    "Con số hoặc phép tính chi phí gây bất ngờ (VD: chia ra mỗi ngày chỉ vài nghìn đồng).",
    "Lời khuyên thẳng thắn giúp người xem tránh mất tiền oan trước khi bấm mua.",
    "Chia sẻ trải nghiệm thật sau một thời gian sử dụng và lý do vẫn giữ lại dùng mỗi ngày.",
    "Đính chính một hiểu lầm phổ biến mà 90% người mới mua món đồ này hay gặp phải.",
)

ENGLISH_PHONETIC_MAP: tuple[tuple[str, str], ...] = (
    ("la roche-posay", "La Rốt Pô-dây"),
    ("la roche posay", "La Rốt Pô-dây"),
    ("real madrid", "Rê-an Ma-đrít"),
    ("gel-to-foam", "Gieo tu phom"),
    ("flash sale", "Phờ-lát xêu"),
    ("best seller", "Bét xêu-lơ"),
    ("cerave", "Xê-ra-vi"),
    ("cetaphil", "Xê-ta-phin"),
    ("emirates", "E-mi-rết"),
    ("outfit", "Ao-phít"),
    ("skincare", "Xì-kin-ke"),
    ("cleanser", "Cờ-len-dơ"),
    ("sunscreen", "Xăn-xì-cờ-rin"),
    ("serum", "Xê-rum"),
    ("toner", "Tô-nơ"),
    ("unboxing", "Ăn-bốc-xinh"),
    ("review", "Rì-viu"),
    ("voucher", "Vau-chơ"),
    ("freeship", "Phờ-ri-síp"),
    ("fullbox", "Phun-bốc"),
    ("oversize", "Ô-vơ-sai"),
    ("unisex", "Iu-ni-xếch"),
    ("cotton", "Cốt-tông"),
    ("adidas", "A-đi-đát"),
    ("nike", "Nai-kì"),
    ("cocoon", "Cô-cun"),
    ("simple", "Xim-pồ"),
    ("anker", "An-cơ"),
    ("baseus", "Bây-xớt"),
    ("shopee", "Sóp-pi"),
    ("tiktok", "Tích-tóc"),
    ("reels", "Riu"),
    ("combo", "Com-bô"),
    ("basic", "Bây-dích"),
    ("trend", "Chèn"),
    ("authentic", "Au-then-tích"),
    ("auth", "Au"),
    ("deal", "Điu"),
    ("sale", "Xêu"),
    ("form", "Phom"),
    ("size", "Sai"),
)

MIN_TARGET_DURATION = 10.0
MAX_TARGET_DURATION = 180.0
DEFAULT_TARGET_DURATION = 30.0

ALLOWED_VOICES = {
    "vi-VN-HoaiMyNeural": "Nữ (Hoài My - Truyền cảm)",
    "vi-VN-NamMinhNeural": "Nam (Nam Minh - Rõ ràng)",
}
DEFAULT_VOICE = "vi-VN-HoaiMyNeural"

CAMERA_MOTIONS = (
    "punch_in",       # Scene 1 (Hook): fast punch-in zoom 1.0 -> 1.18
    "orbit_pan",      # Scene 2: smooth horizontal pan left -> right
    "tilt_down",      # Scene 3: vertical close-up tilt top -> bottom at 1.2x
    "pull_back",      # Scene 4: pull-back reveal 1.22 -> 1.0
    "diagonal_glide", # Scene 5: diagonal glide + gentle zoom
)

XFADE_TRANSITIONS = ("smoothleft", "fade", "wipeleft", "slideup")


class SceneBeat(BaseModel):
    narration: str = Field(
        ...,
        description="Lời đọc voiceover cho phân cảnh này (tự nhiên, khớp thời lượng ~3.5-5 giây).",
    )
    subtitle: str = Field(
        ...,
        description="Phụ đề ngắn gọn nổi bật (6-12 từ) hiển thị trên màn hình cho phân cảnh này.",
    )
    badge_text: str = Field(
        default="",
        description="Nhãn góc màn hình ngắn gọn 2-4 từ (VD: DEAL HOT, CẬN CHẤT, GIÁ SỐC, MUA NGAY).",
    )


class CinematicVideoCopy(BaseModel):
    scenes: list[SceneBeat] = Field(
        ...,
        description="Danh sách các phân cảnh (beats) nối tiếp nhau theo đúng số cảnh yêu cầu.",
    )
    caption: str = Field(
        ...,
        description="Caption đăng TikTok / Shopee Video / Facebook Reels hấp dẫn kèm 5-8 hashtag.",
    )
    pinned_comment: str = Field(
        ...,
        description="Mẫu bình luận ghim chốt đơn tự nhiên, kích thích người xem bấm link mua hàng.",
    )


CINEMATIC_PROMPT_TEMPLATE = """Bạn là biên kịch & nhà sáng tạo nội dung Short Video (TikTok, Shopee Video, Facebook Reels) nổi tiếng với phong cách review chân thật, gần gũi như bạn bè chia sẻ.
Thông tin sản phẩm Shopee (đã làm sạch tên):
- Tên sản phẩm: {product_name}
- Giá bán ưu đãi: {price_text}
- Đã bán: {sales_text}
- Đánh giá: {rating_text}
- Loại shop: {shop_type}
- Phản hồi thực tế từ người đã mua trên Shopee:
{buyer_comments_block}

GÓC TIẾP CẬN NỘI DUNG BẮT BUỘC (CONTENT ANGLE):
- Phong cách: **{angle_label}**
- Hướng triển khai: {angle_instruction}

CÔNG THỨC HOOK 3 GIÂY ĐẦU BẮT BUỘC:
- {hook_formula}
- TUYỆT ĐỐI CẤM các câu quảng cáo sáo rỗng như "Dừng lại 3 giây", "Chất liệu bền đẹp đóng gói cực kỹ", "Đánh giá thực tế 4.9/5 sao cực uy tín", "Sản phẩm đang làm mưa làm gió".

YÊU CẦU THỜI LƯỢNG & CẤU TRÚC BẮT BUỘC:
- Tổng thời lượng video mong muốn: **{target_duration} giây**.
- Tổng độ dài lời thoại (`narration` cộng gộp tất cả các cảnh): khoảng **{min_words} đến {max_words} từ tiếng Việt** (tốc độ đọc tự nhiên ~3.5 từ/giây).
- Chia kịch bản thành ĐÚNG **{num_scenes} phân cảnh (scenes)** nối tiếp nhau (mỗi cảnh ~{sec_per_scene} giây):
  * Cảnh 1: Áp dụng đúng công thức Hook ở trên, vào thẳng vấn đề trong 3 giây đầu.
  * Cảnh 2 đến Cảnh {mid_end}: Triển khai nội dung theo đúng góc tiếp cận **{angle_label}**, lồng ghép tự nhiên chi tiết thực tế từ phản hồi người mua (nếu có).
  * Cảnh {pre_last}: Chốt điểm đáng tiền / mức giá {price_text} hoặc 1 lưu ý nhỏ chân thực giúp người xem tin tưởng hơn.
  * Cảnh {num_scenes} (CTA): Gợi ý tự nhiên bấm xem giỏ hàng góc trái hoặc link ở bình luận ghim.
- Trong mỗi cảnh:
  * `narration`: Lời đọc mượt mà như nói chuyện đời thường, KHÔNG chứa emoji, hashtag hay ký tự đặc biệt (#, *, /, |).
  * `subtitle`: Câu phụ đề ngắn gọn, súc tích (5-10 từ, tối đa 2 dòng ngắn) khớp nhịp đọc.
  * `badge_text`: Để trống "".
- `caption`: Caption chuẩn SEO chứa từ khóa ngách tự nhiên + 5-7 hashtag ngách (không lặp khuôn mẫu cũ), phù hợp với nền tảng {platform_hint}.
- `pinned_comment`: Mẫu bình luận ghim tự nhiên, khác biệt theo góc tiếp cận (chưa cần tự bịa link, hệ thống sẽ gắn link Affiliate).

Trả về JSON đúng schema."""


def clean_product_title(raw_title: str, max_words: int = 12) -> str:
    """Remove Shopee promo spam ([FREESHIP - AUTH], -- Combo...), special chars, and trailing cut-off words."""
    text = str(raw_title or "").strip()
    if not text:
        return "Sản phẩm chính hãng"

    # Remove bracketed promo tags & trailing combo/variant suffixes
    text = re.sub(r"\[[^\]]*\]", " ", text)
    text = re.sub(r"\([^\)]*(?:freeship|auth|chính hãng|sale|hoàn xu|mã giảm|voucher|hỏa tốc|flash|tặng kèm)[^\)]*\)", " ", text, flags=re.IGNORECASE)
    text = re.sub(r"\s*--+\s*.*$", " ", text)
    text = re.sub(r"\s*\|\s*.*$", " ", text)
    text = re.sub(
        r"\b(?:freeship|free\s*ship|auth|chính\s*hãng|hoàn\s*xu|mã\s*giảm\s*giá|giảm\s*sốc|giá\s*rẻ|giá\s*sỉ|tận\s*kho|hot\s*trend|siêu\s*hot|flash\s*sale|xả\s*kho|hỏa\s*tốc|voucher|deal\s*sốc)\b",
        " ",
        text,
        flags=re.IGNORECASE,
    )
    # Remove emojis & decorative punctuation
    text = re.sub(r"[🔥💥⚡✅❌❤️🛒👉👇★☆•~*#@!_]+", " ", text)
    text = re.sub(r"^\s*[-/,;:.]+\s*|\s*[-/,;:.]+\s*$", "", text)
    words = [w.strip(",.;:-") for w in text.split() if w.strip(",.;:-")]
    if not words:
        return " ".join(str(raw_title).split()[:6]) or "Sản phẩm"

    trimmed = words[:max_words]
    # Drop dangling connector/preposition words at the end so title never sounds cut off mid-phrase
    dangling = {"cho", "của", "và", "với", "từ", "tại", "bằng", "về", "như", "hoặc", "kèm", "loại", "mẫu"}
    while len(trimmed) > 3 and trimmed[-1].lower() in dangling:
        trimmed.pop()

    return " ".join(trimmed).strip()


# ---------------------------------------------------------------------------
# Vietnamese Number, Currency & Unit Normalizer for Smooth Edge-TTS Reading
# ---------------------------------------------------------------------------

_VN_DIGITS = ("không", "một", "hai", "ba", "bốn", "năm", "sáu", "bảy", "tám", "chín")


def _read_three_digits(num: int, full_hundreds: bool = False) -> str:
    hundreds = num // 100
    tens = (num % 100) // 10
    ones = num % 10
    parts: list[str] = []

    if hundreds > 0 or full_hundreds:
        parts.append(f"{_VN_DIGITS[hundreds]} trăm")
        if tens == 0 and ones > 0:
            parts.append("lẻ")

    if tens > 1:
        parts.append(f"{_VN_DIGITS[tens]} mươi")
        if ones == 1:
            parts.append("mốt")
        elif ones == 4:
            parts.append("tư")
        elif ones == 5:
            parts.append("lăm")
        elif ones > 0:
            parts.append(_VN_DIGITS[ones])
    elif tens == 1:
        parts.append("mười")
        if ones == 5:
            parts.append("lăm")
        elif ones > 0:
            parts.append(_VN_DIGITS[ones])
    else:
        if ones > 0:
            parts.append(_VN_DIGITS[ones])

    return " ".join(parts).strip()


def int_to_vietnamese_words(n: int) -> str:
    """Convert a non-negative integer into natural spoken Vietnamese words."""
    if n < 0:
        return f"âm {int_to_vietnamese_words(-n)}"
    if n == 0:
        return "không"

    scales = ("", "nghìn", "triệu", "tỷ")
    groups: list[int] = []
    rem = n
    while rem > 0:
        groups.append(rem % 1000)
        rem //= 1000

    parts: list[str] = []
    highest = len(groups) - 1
    for idx in range(highest, -1, -1):
        val = groups[idx]
        if val == 0:
            continue
        full_h = idx < highest
        chunk = _read_three_digits(val, full_hundreds=full_h)
        scale = scales[idx] if idx < len(scales) else ""
        parts.append(f"{chunk} {scale}".strip())
    return " ".join(parts).strip()


def _decimal_str_to_vn(raw_num: str) -> str:
    """Convert integer or decimal string (e.g. '219.000', '15.5', '1,5') to Vietnamese words."""
    s = raw_num.strip()
    # Thousand-separated integer: e.g. 219.000 or 1.250.000 or 219,000
    if re.fullmatch(r"\d{1,3}(?:[.,]\d{3})+", s):
        digits = re.sub(r"[.,]", "", s)
        return int_to_vietnamese_words(int(digits))

    # Decimal number: e.g. 15.5 or 4,9
    m = re.fullmatch(r"(\d+)[.,](\d+)", s)
    if m:
        int_part = int_to_vietnamese_words(int(m.group(1)))
        frac_raw = m.group(2).rstrip("0")
        if not frac_raw:
            return int_part
        if len(frac_raw) <= 2:
            frac_part = int_to_vietnamese_words(int(frac_raw))
        else:
            frac_part = " ".join(_VN_DIGITS[int(ch)] for ch in frac_raw)
        return f"{int_part} phẩy {frac_part}"

    if s.isdigit():
        return int_to_vietnamese_words(int(s))
    return s


def normalize_vietnamese_for_tts(text: str) -> str:
    """Normalize English brand phonetics, prices, percentages, measurements, ratings, and numbers for fluid Vietnamese TTS."""
    s = str(text or "")
    # Remove markdown / decorative characters that make TTS pause awkwardly
    s = re.sub(r"[#*|`~•★☆🔥💥⚡✅❌❤️🛒👉👇]+", " ", s)

    # 0. English brand & fashion/skincare terms -> natural Vietnamese phonetics
    for eng, vn_phonetic in ENGLISH_PHONETIC_MAP:
        s = re.sub(rf"(?<!\w){re.escape(eng)}(?!\w)", vn_phonetic, s, flags=re.IGNORECASE)

    # 1. Rating patterns like 4.9/5 or 5/5
    def _repl_rating(m: re.Match[str]) -> str:
        return f"{_decimal_str_to_vn(m.group(1))} trên {_decimal_str_to_vn(m.group(2))}"

    s = re.sub(r"\b(\d+(?:[.,]\d+)?)\s*/\s*(\d+(?:[.,]\d+)?)\b", _repl_rating, s)

    # 2. Currency shorthand like 219k, 1.5k (only when preceded by price context or standalone k)
    def _repl_k_currency(m: re.Match[str]) -> str:
        val_words = _decimal_str_to_vn(m.group(1))
        return f"{val_words} nghìn đồng"

    s = re.sub(
        r"\b(\d{1,4}(?:[.,]\d{1,2})?)\s*k(?:\s*đ|\s*vnd|\s*vnđ)?\b",
        _repl_k_currency,
        s,
        flags=re.IGNORECASE,
    )

    # 3. Full VND currency: 219.000đ, 219000 đ, 1.250.000 VNĐ
    def _repl_vnd(m: re.Match[str]) -> str:
        return f"{_decimal_str_to_vn(m.group(1))} đồng"

    s = re.sub(
        r"\b(\d{1,3}(?:[.,]\d{3})+|\d+)\s*(?:vnđ|vnd|đ)\b",
        _repl_vnd,
        s,
        flags=re.IGNORECASE,
    )

    # 4. Percentages: 65%, 15.5%
    def _repl_pct(m: re.Match[str]) -> str:
        return f"{_decimal_str_to_vn(m.group(1))} phần trăm"

    s = re.sub(r"\b(\d+(?:[.,]\d+)?)\s*%", _repl_pct, s)

    # 5. Measurement units: ml, l, kg, g, mg, cm, mm, m, w, mah, h, giờ, phút
    unit_map = {
        "ml": "mi-li-lít",
        "mg": "mi-li-gam",
        "kg": "ki-lô-gam",
        "g": "gam",
        "gr": "gam",
        "cm": "xen-ti-mét",
        "mm": "mi-li-mét",
        "mah": "mi-li-am-pe giờ",
        "w": "oát",
        "hz": "héc",
        "gb": "ghi-ga-bai",
        "tb": "tê-ra-bai",
        "h": "giờ",
        "l": "lít",
    }

    def _repl_unit(m: re.Match[str]) -> str:
        num_words = _decimal_str_to_vn(m.group(1))
        unit_key = m.group(2).lower()
        return f"{num_words} {unit_map.get(unit_key, unit_key)}"

    s = re.sub(
        r"\b(\d+(?:[.,]\d+)?)\s*(ml|mg|kg|gr|g|cm|mm|mah|w|hz|gb|tb|h|l)\b",
        _repl_unit,
        s,
        flags=re.IGNORECASE,
    )

    # 6. Thousand-separated or standalone numbers (e.g. 10.000+, 24, 365)
    def _repl_num(m: re.Match[str]) -> str:
        raw = m.group(1)
        plus = " hơn" if m.group(2) else ""
        return f"{_decimal_str_to_vn(raw)}{plus}"

    s = re.sub(r"\b(\d{1,3}(?:[.,]\d{3})+|\d+(?:[.,]\d+)?)(\+)?\b", _repl_num, s)

    # Clean whitespace
    s = re.sub(r"\s+([,.!?])", r"\1", s)
    return " ".join(s.split()).strip()


# ---------------------------------------------------------------------------
# Directory & Cleanup Utilities
# ---------------------------------------------------------------------------

def ensure_video_tmp_dir() -> Path:
    tmp_dir = settings.video_tmp_path
    tmp_dir.mkdir(parents=True, exist_ok=True)
    return tmp_dir


def cleanup_old_videos(max_age_seconds: int | None = None) -> int:
    """Remove temporary video/audio/image files older than max_age_seconds (default 2 hours)."""
    tmp_dir = ensure_video_tmp_dir()
    retention = max_age_seconds if max_age_seconds is not None else int(settings.VIDEO_RETENTION_SECONDS or 7200)
    now = time.time()
    removed = 0
    try:
        for entry in tmp_dir.iterdir():
            if not entry.is_file():
                continue
            try:
                age = now - entry.stat().st_mtime
                if age >= retention:
                    entry.unlink(missing_ok=True)
                    removed += 1
            except OSError:
                continue
    except OSError:
        return removed
    if removed > 0:
        logger.info("Cleaned up %d expired file(s) from %s", removed, tmp_dir)
    return removed


def _resolve_ffmpeg_binary() -> str:
    system_ffmpeg = shutil.which("ffmpeg")
    if system_ffmpeg:
        return system_ffmpeg
    try:
        import imageio_ffmpeg

        return imageio_ffmpeg.get_ffmpeg_exe()
    except Exception as exc:
        raise RuntimeError(
            "Không tìm thấy ffmpeg. Vui lòng cài đặt `imageio-ffmpeg` hoặc cài `ffmpeg` vào PATH hệ thống."
        ) from exc


def _format_vnd(amount: Any) -> str:
    try:
        val = int(round(float(amount or 0)))
    except (TypeError, ValueError):
        val = 0
    if val <= 0:
        return "Giá ưu đãi"
    return f"{val:,}đ".replace(",", ".")


def _format_sales(sales: Any) -> str:
    try:
        num = int(sales or 0)
    except (TypeError, ValueError):
        num = 0
    if num >= 1000:
        return f"{num / 1000:.1f}k+".replace(".0k+", "k+")
    return f"{num}+" if num > 0 else "Mới lên kệ"


def clamp_target_duration(raw_seconds: Any) -> float:
    try:
        val = float(raw_seconds)
    except (TypeError, ValueError):
        val = DEFAULT_TARGET_DURATION
    return round(max(MIN_TARGET_DURATION, min(MAX_TARGET_DURATION, val)), 1)


def compute_scene_count(target_duration: float) -> int:
    """Compute ideal scene count (each beat ~3.8-4.8s; minimum 4 scenes, max 20 scenes)."""
    return max(4, min(20, int(round(target_duration / 4.2))))


# ---------------------------------------------------------------------------
# Multi-Scene Gemini AI Script Generator (with Duration-Matched Fallback)
# ---------------------------------------------------------------------------

def resolve_content_angle(content_angle: str | None, rotation_index: int = 0) -> str:
    cleaned = str(content_angle or "auto_rotate").strip().lower()
    if cleaned in CONTENT_ANGLES:
        return cleaned
    return CONTENT_ANGLE_KEYS[rotation_index % len(CONTENT_ANGLE_KEYS)]


def _build_niche_hashtags(clean_title: str, angle_key: str) -> str:
    """Build varied SEO niche hashtags based on cleaned product title + content angle."""
    words = re.findall(r"[a-zA-Z0-9À-ỹ]+", clean_title.lower())
    niche_tags: list[str] = []
    if len(words) >= 2:
        niche_tags.append(f"#{words[0]}{words[1]}")
    if len(words) >= 3:
        niche_tags.append(f"#{words[1]}{words[2]}")
    angle_tag_pools = {
        "pain_solution": ["#giaiphaphangngay", "#meohay", "#reviewchanthat", "#muasamthongminh"],
        "deal_hunter": ["#sandeal", "#giatot", "#dealhoi", "#shopeehaul"],
        "authentic_review": ["#unboxing", "#reviewthat", "#traiNghiemThucTe", "#gocreview"],
        "curiosity_myth": ["#coichungnham", "#kinhnghiemmuahang", "#reviewkhongche", "#xuhuong"],
        "use_case_gift": ["#goiyquatang", "#lifestyle", "#phoido", "#dochoicuocsong"],
    }
    tags = niche_tags + angle_tag_pools.get(angle_key, ["#reviewthat", "#sandeal", "#xuhuong"])
    seen: set[str] = set()
    unique: list[str] = []
    for t in tags:
        lt = t.lower()
        if lt not in seen:
            seen.add(lt)
            unique.append(t)
    return " ".join(unique[:6])


def _build_fallback_cinematic_copy(
    product: dict[str, Any],
    affiliate_link: str,
    target_duration: float,
    content_angle: str = "authentic_review",
    review_comments: list[str] | None = None,
    platforms: list[str] | None = None,
) -> dict[str, Any]:
    clean_name = clean_product_title(str(product.get("productName") or "Sản phẩm Shopee"), max_words=10)
    short_name = clean_product_title(clean_name, max_words=6)
    price_num = int(round(float(product.get("priceMin") or product.get("price") or 0)))
    price_text = _format_vnd(price_num)
    daily_cost = _format_vnd(max(1000, round(price_num / 60.0))) if price_num > 0 else "vài nghìn đồng"
    num_scenes = compute_scene_count(target_duration)
    angle_key = resolve_content_angle(content_angle)
    comments = [c.strip() for c in (review_comments or []) if c and len(c.strip()) >= 15]
    quote_beat = (
        f"Nhiều người mua trước cũng nhận xét thật là: {comments[0][:95]}."
        if comments
        else f"Cảm giác cầm {short_name} ngoài đời thực tế nhìn gọn gàng và chắc tay hơn hẳn trên ảnh."
    )
    quote_sub = (
        f"Người mua khen: {comments[0][:48]}"
        if comments
        else "Cầm thực tế chắc tay hơn cả trên ảnh"
    )

    angle_scripts: dict[str, list[tuple[str, str]]] = {
        "pain_solution": [
            (f"Bạn có hay bị bực mình vì mua phải hàng nhìn ảnh một đằng mà dùng thực tế một nẻo không?", "Đừng để mua nhầm hàng kém chất lượng"),
            (f"Mình cũng từng đổi mấy loại rồi mới dừng lại ở em {short_name} này vì giải quyết đúng vấn đề mình cần.", f"Giải pháp gọn gàng với {short_name[:34]}"),
            (quote_beat, quote_sub),
            (f"Dùng vào nhịp sinh hoạt hàng ngày thấy nhẹ đầu hẳn, thao tác nhanh mà không mất công loay hoay.", "Dùng hàng ngày tiện hơn hẳn"),
            (f"Hiện mức giá đang chỉ khoảng {price_text}, tính ra đầu tư một lần mà dùng được rất lâu.", f"Chỉ khoảng {price_text}, dùng siêu bền"),
            ("Mình để sẵn link nơi mua chuẩn trong giỏ hàng góc trái và bình luận ghim cho bạn tham khảo nhé.", "Xem link chuẩn ở giỏ hàng góc trái"),
        ],
        "deal_hunter": [
            (f"Chia nhỏ ra chưa tới {daily_cost} một ngày cho {short_name}, bạn có tin nổi không?", f"Tính ra chỉ ~{daily_cost} mỗi ngày"),
            (f"Bình thường tìm đúng mẫu {clean_name} ngoài tiệm giá cao hơn kha khá, nay săn đúng đợt giảm còn {price_text}.", f"Săn đợt giảm chỉ còn {price_text}"),
            (quote_beat, quote_sub),
            ("Điểm đáng tiền là chi tiết hoàn thiện ổn định, không có cảm giác bị cắt giảm để bán rẻ.", "Giá hời nhưng hoàn thiện rất ổn"),
            ("Ai đang cân nhắc mua thì nên tranh thủ áp thêm mã giảm ngay lúc còn hàng đủ phân loại.", "Tranh thủ áp mã kẻo hết phân loại"),
            ("Link săn đúng mức giá tốt mình ghim ngay dưới bình luận và giỏ hàng góc trái rồi nha.", "Link săn giá tốt ở bình luận ghim"),
        ],
        "authentic_review": [
            (f"Đập hộp nhanh {short_name} mình vừa nhận được hôm nay xem thực tế có giống lời đồn không nha.", f"Đập hộp thật {short_name[:36]}"),
            (f"Mở ra cầm trên tay là thấy ưng liền, tổng thể {short_name} gọn mắt và đúng như mô tả.", "Mở hộp cầm tay ưng ngay từ đầu"),
            (quote_beat, quote_sub),
            ("Lưu ý nhỏ là bạn nhớ đọc kỹ phân loại hoặc bảng thông số trước khi đặt để chọn đúng bản hợp nhất với mình.", "Nhớ xem kỹ phân loại trước khi đặt"),
            (f"Với tầm giá {price_text} thì mình thấy rất xứng đáng để thử nếu bạn đang cần món này.", f"Tầm giá {price_text} rất đáng thử"),
            ("Mình gắn sẵn link shop uy tín ở giỏ hàng góc trái và bình luận ghim, bạn bấm xem thêm đánh giá nhé.", "Bấm giỏ hàng xem thêm đánh giá thật"),
        ],
        "curiosity_myth": [
            (f"Trước khi bấm mua {short_name}, bạn nên biết một điều mà rất ít người bán nói thẳng.", "Điều cần biết trước khi bấm mua"),
            ("Nhiều người cứ nghĩ đồ giá tầm trung thì khó dùng lâu, nhưng thực tế còn tùy vào cách chọn đúng mẫu.", "Chọn đúng mẫu sẽ khác biệt hoàn toàn"),
            (quote_beat, quote_sub),
            (f"Riêng em {short_name} này làm tốt đúng phần cốt lõi người dùng cần nhất chứ không phô trương thừa thãi.", "Tập trung đúng điểm người dùng cần"),
            (f"Mức giá hiện tại chỉ khoảng {price_text}, đỡ hẳn nỗi lo mất tiền oan vì mua nhầm hàng trôi nổi.", f"Chỉ {price_text}, tránh mất tiền oan"),
            ("Bạn cứ bấm vào giỏ hàng góc trái hoặc bình luận ghim để tự kiểm chứng thêm phản hồi thực tế nha.", "Kiểm chứng ngay ở giỏ hàng góc trái"),
        ],
        "use_case_gift": [
            (f"Nếu bạn đang bí ý tưởng chọn đồ dùng hàng ngày hoặc quà tặng tinh tế thì xem thử {short_name} này nhé.", "Gợi ý dùng hàng ngày hoặc làm quà"),
            (f"Em {short_name} này dễ ứng dụng lắm, mang đi học, đi làm hay dùng ở nhà đều hợp mắt.", "Đi học, đi làm hay ở nhà đều hợp"),
            (quote_beat, quote_sub),
            ("Tặng bạn bè hay người thân cũng rất thiết thực vì nhận xong là dùng được ngay chứ không bị bỏ xó.", "Món quà thiết thực ai cũng dùng được"),
            (f"Chi phí chỉ tầm {price_text} mà nhìn chỉn chu, gọn gàng, không hề bị đau ví.", f"Chỉ tầm {price_text}, gọn đẹp tinh tế"),
            ("Mình để link mua nhanh ở giỏ hàng góc trái và bình luận ghim cho bạn nào cần đặt gấp nhé.", "Link đặt nhanh ở bình luận ghim"),
        ],
    }

    base_beats = angle_scripts.get(angle_key, angle_scripts["authentic_review"])
    scenes: list[dict[str, str]] = []
    if num_scenes <= len(base_beats):
        # Always keep first (Hook) and last (CTA)
        mid = base_beats[1:-1][: max(0, num_scenes - 2)]
        chosen = [base_beats[0]] + mid + [base_beats[-1]]
    else:
        chosen = list(base_beats)
        extra_idx = 0
        extra_pool = [
            (f"Quan sát kỹ các góc của {short_name} sẽ thấy từng đường nét được hoàn thiện khá đều tay.", "Góc cận chi tiết đều tay, gọn mắt"),
            (f"Nếu bạn muốn tiết kiệm thời gian tìm kiếm thì mẫu {short_name} này đang được rất nhiều người chọn sẵn.", "Lựa chọn gọn gàng đỡ tốn công tìm"),
            (f"Tầm tiền {price_text} rất dễ tiếp cận cho cả học sinh, sinh viên lẫn người đi làm.", f"Mức {price_text} dễ tiếp cận mọi nhu cầu"),
        ]
        while len(chosen) < num_scenes:
            chosen.insert(-1, extra_pool[extra_idx % len(extra_pool)])
            extra_idx += 1

    for narr, sub in chosen[:num_scenes]:
        scenes.append({"narration": narr, "subtitle": sub, "badge_text": ""})

    full_voiceover = " ".join(s["narration"] for s in scenes)
    hashtags = _build_niche_hashtags(clean_name, angle_key)
    plat_cta = (
        "Xem ngay ở giỏ hàng góc trái"
        if platforms and ("tiktok" in platforms or "shopee_video" in platforms)
        else "Bấm link dưới bình luận ghim"
    )
    caption_variants = {
        "pain_solution": f"Đỡ hẳn phiền toái từ khi đổi sang {clean_name} ({price_text}). {plat_cta}!\n{hashtags}",
        "deal_hunter": f"Bóc giá hời {clean_name} chỉ còn {price_text} — tính ra dùng siêu tiết kiệm. {plat_cta}!\n{hashtags}",
        "authentic_review": f"Review chân thật {clean_name} sau khi cầm thực tế trên tay ({price_text}). {plat_cta}!\n{hashtags}",
        "curiosity_myth": f"Đừng mua {clean_name} trước khi xem hết video này ({price_text}). {plat_cta}!\n{hashtags}",
        "use_case_gift": f"Gợi ý {clean_name} cực hợp dùng hàng ngày hoặc làm quà tặng ({price_text}). {plat_cta}!\n{hashtags}",
    }
    pinned_variants = {
        "pain_solution": f"Link nơi mua {short_name} chuẩn để tránh mua nhầm ({price_text}): {affiliate_link}",
        "deal_hunter": f"Link săn {short_name} đúng mức giá tốt {price_text} (nhớ áp thêm mã): {affiliate_link}",
        "authentic_review": f"Mình đặt {short_name} ở shop này nha mọi người ({price_text}): {affiliate_link}",
        "curiosity_myth": f"Link xem thêm đánh giá thực tế của {short_name} ({price_text}): {affiliate_link}",
        "use_case_gift": f"Link đặt nhanh {short_name} giao sớm ({price_text}): {affiliate_link}",
    }

    return {
        "scenes": scenes,
        "voiceover_script": full_voiceover,
        "caption": caption_variants.get(angle_key, caption_variants["authentic_review"]),
        "pinned_comment": pinned_variants.get(angle_key, pinned_variants["authentic_review"]),
        "content_angle": angle_key,
    }


def _generate_cinematic_copy_sync(
    product: dict[str, Any],
    affiliate_link: str,
    target_duration: float,
    content_angle: str = "auto_rotate",
    rotation_index: int = 0,
    review_comments: list[str] | None = None,
    platforms: list[str] | None = None,
) -> dict[str, Any]:
    angle_key = resolve_content_angle(content_angle, rotation_index=rotation_index)
    api_key = settings.GEMINI_API_KEY.strip()
    if not api_key:
        return _build_fallback_cinematic_copy(
            product,
            affiliate_link,
            target_duration,
            content_angle=angle_key,
            review_comments=review_comments,
            platforms=platforms,
        )

    num_scenes = compute_scene_count(target_duration)
    sec_per_scene = round(target_duration / num_scenes, 1)
    target_words = int(round(target_duration * 3.5))
    min_words = max(40, int(round(target_words * 0.9)))
    max_words = max(min_words + 15, int(round(target_words * 1.12)))

    clean_name = clean_product_title(str(product.get("productName") or "Sản phẩm Shopee"), max_words=12)
    price_text = _format_vnd(product.get("priceMin") or product.get("price"))
    sales_text = _format_sales(product.get("sales"))
    rating_val = product.get("ratingStar") or 4.9
    rating_text = f"{rating_val}/5 sao"
    shop_type = str(product.get("shopType") or "Shop uy tín")

    comments = [c.strip() for c in (review_comments or []) if c and len(c.strip()) >= 15][:5]
    if comments:
        buyer_comments_block = "\n".join(f'  - "{c}"' for c in comments)
    else:
        buyer_comments_block = "  (Chưa có bình luận mẫu — hãy tập trung mô tả công dụng và cảm nhận cầm tay tự nhiên.)"

    angle_info = CONTENT_ANGLES[angle_key]
    hook_formula = random.choice(HOOK_FORMULAS)
    platform_hint = ", ".join(platforms or ["TikTok", "Shopee Video"])

    prompt = CINEMATIC_PROMPT_TEMPLATE.format(
        product_name=clean_name,
        price_text=price_text,
        sales_text=sales_text,
        rating_text=rating_text,
        shop_type=shop_type,
        buyer_comments_block=buyer_comments_block,
        angle_label=angle_info["label"],
        angle_instruction=angle_info["instruction"],
        hook_formula=hook_formula,
        target_duration=int(round(target_duration)),
        min_words=min_words,
        max_words=max_words,
        num_scenes=num_scenes,
        sec_per_scene=sec_per_scene,
        mid_end=max(2, num_scenes - 2),
        pre_last=max(3, num_scenes - 1),
        platform_hint=platform_hint,
    )

    try:
        client = genai.Client(api_key=api_key)
        response = client.models.generate_content(
            model=settings.GEMINI_MODEL,
            contents=prompt,
            config=types.GenerateContentConfig(
                response_mime_type="application/json",
                response_schema=CinematicVideoCopy,
                temperature=0.82,
            ),
        )
        parsed = getattr(response, "parsed", None)
        if parsed is None:
            raw_text = getattr(response, "text", "") or ""
            parsed = CinematicVideoCopy.model_validate_json(raw_text)
        elif not isinstance(parsed, CinematicVideoCopy):
            parsed = CinematicVideoCopy.model_validate(parsed)

        raw_scenes = [
            {
                "narration": " ".join(re.sub(r"[#*|`~]+", " ", sc.narration).split()).strip(),
                "subtitle": " ".join(sc.subtitle.split()).strip(),
                "badge_text": "",
            }
            for sc in parsed.scenes
            if sc.narration and sc.narration.strip()
        ]
        if len(raw_scenes) < 3:
            return _build_fallback_cinematic_copy(
                product,
                affiliate_link,
                target_duration,
                content_angle=angle_key,
                review_comments=review_comments,
                platforms=platforms,
            )

        full_voiceover = " ".join(s["narration"] for s in raw_scenes)
        caption = parsed.caption.strip()
        pinned_base = parsed.pinned_comment.strip()
        if affiliate_link and affiliate_link not in pinned_base:
            pinned_comment = f"{pinned_base}\n{affiliate_link}"
        else:
            pinned_comment = pinned_base or f"Link tham khảo ({price_text}): {affiliate_link}"

        return {
            "scenes": raw_scenes,
            "voiceover_script": full_voiceover,
            "caption": caption,
            "pinned_comment": pinned_comment,
            "content_angle": angle_key,
        }
    except Exception as exc:
        logger.warning("Gemini cinematic script failed (%s); using angle-specific fallback.", exc)
        return _build_fallback_cinematic_copy(
            product,
            affiliate_link,
            target_duration,
            content_angle=angle_key,
            review_comments=review_comments,
            platforms=platforms,
        )


async def generate_cinematic_copy(
    product: dict[str, Any],
    affiliate_link: str,
    target_duration: float,
    content_angle: str = "auto_rotate",
    rotation_index: int = 0,
    review_comments: list[str] | None = None,
    platforms: list[str] | None = None,
) -> dict[str, Any]:
    return await asyncio.to_thread(
        _generate_cinematic_copy_sync,
        product,
        affiliate_link,
        target_duration,
        content_angle,
        rotation_index,
        review_comments,
        platforms,
    )


# ---------------------------------------------------------------------------
# Multi-Angle Product Image Gallery Acquisition & Detail Close-Up Synthesis
# ---------------------------------------------------------------------------

def _upgrade_shopee_image_url(url: str) -> str:
    cleaned = str(url or "").strip()
    if not cleaned:
        return ""
    if cleaned.endswith("_tn"):
        return cleaned[:-3]
    return re.sub(r"_tn(\.[a-zA-Z0-9]+)(\?.*)?$", r"\1\2", cleaned)


async def _download_gallery_images(product: dict[str, Any], max_images: int = 10) -> list[Image.Image]:
    raw_urls: list[str] = []
    if isinstance(product.get("images"), list):
        raw_urls.extend(str(u) for u in product["images"] if u)
    if product.get("imageUrl"):
        raw_urls.insert(0, str(product["imageUrl"]))

    unique_urls: list[str] = []
    seen: set[str] = set()
    for raw in raw_urls:
        upgraded = _upgrade_shopee_image_url(raw)
        if upgraded and upgraded not in seen and upgraded.startswith(("http://", "https://")):
            seen.add(upgraded)
            unique_urls.append(upgraded)
        if len(unique_urls) >= max_images:
            break

    if not unique_urls:
        return [Image.new("RGB", (1080, 1080), (241, 245, 249))]

    async def _fetch_one(client: httpx.AsyncClient, url: str) -> Image.Image | None:
        try:
            resp = await client.get(url)
            if resp.status_code == 200 and resp.content:
                img = Image.open(io.BytesIO(resp.content)).convert("RGB")
                if img.width >= 150 and img.height >= 150:
                    return img
        except Exception:
            return None
        return None

    async with httpx.AsyncClient(
        follow_redirects=True,
        timeout=15.0,
        headers={
            "User-Agent": (
                "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
                "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36"
            )
        },
    ) as client:
        fetched = await asyncio.gather(*(_fetch_one(client, u) for u in unique_urls))

    images = [img for img in fetched if img is not None]
    if not images:
        images = [Image.new("RGB", (1080, 1080), (241, 245, 249))]
    return images


def _synthesize_detail_angles(base_images: list[Image.Image], min_angles: int = 6) -> list[Image.Image]:
    """Ensure at least 5-8 distinct camera angles by synthesizing high-res close-up crops when gallery is small."""
    angles: list[Image.Image] = list(base_images)
    if len(angles) >= min_angles:
        return angles

    def _crop_ratio(img: Image.Image, left: float, top: float, right: float, bottom: float) -> Image.Image:
        w, h = img.size
        box = (int(w * left), int(h * top), max(int(w * left) + 64, int(w * right)), max(int(h * top) + 64, int(h * bottom)))
        cropped = img.crop(box)
        return cropped.resize((1080, 1080), Image.Resampling.LANCZOS)

    crop_recipes = [
        (0.14, 0.14, 0.86, 0.86),  # Center macro close-up (logo/label)
        (0.06, 0.02, 0.94, 0.68),  # Upper detail focus
        (0.06, 0.30, 0.94, 0.98),  # Lower detail focus
        (0.00, 0.08, 0.72, 0.92),  # Left-side angle close-up
        (0.28, 0.08, 1.00, 0.92),  # Right-side angle close-up
        (0.10, 0.18, 0.90, 0.88),  # Warm-lit hero zoom
    ]

    idx = 0
    while len(angles) < min_angles and idx < len(crop_recipes) * 2:
        src = base_images[idx % len(base_images)]
        l_r, t_r, r_r, b_r = crop_recipes[idx % len(crop_recipes)]
        variant = _crop_ratio(src, l_r, t_r, r_r, b_r)
        if idx == 5:
            variant = ImageEnhance.Contrast(variant).enhance(1.06)
            variant = ImageEnhance.Color(variant).enhance(1.08)
        angles.append(variant)
        idx += 1

    return angles


# ---------------------------------------------------------------------------
# Full-Screen 1080x1920 Visual Frame & Dynamic Caption HUD Renderer
# ---------------------------------------------------------------------------

def _load_vietnamese_font(size: int, bold: bool = False) -> ImageFont.FreeTypeFont | ImageFont.ImageFont:
    if bold:
        candidates = [
            r"C:\Windows\Fonts\segoeuib.ttf",
            r"C:\Windows\Fonts\arialbd.ttf",
            r"C:\Windows\Fonts\tahomabd.ttf",
            r"C:\Windows\Fonts\calibrib.ttf",
            "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf",
            "/usr/share/fonts/truetype/liberation/LiberationSans-Bold.ttf",
            "/usr/share/fonts/truetype/noto/NotoSans-Bold.ttf",
            "/usr/share/fonts/truetype/freefont/FreeSansBold.ttf",
        ]
    else:
        candidates = [
            r"C:\Windows\Fonts\segoeui.ttf",
            r"C:\Windows\Fonts\arial.ttf",
            r"C:\Windows\Fonts\tahoma.ttf",
            r"C:\Windows\Fonts\calibri.ttf",
            "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf",
            "/usr/share/fonts/truetype/liberation/LiberationSans-Regular.ttf",
            "/usr/share/fonts/truetype/noto/NotoSans-Regular.ttf",
            "/usr/share/fonts/truetype/freefont/FreeSans.ttf",
        ]
    for font_path in candidates:
        if os.path.exists(font_path):
            try:
                return ImageFont.truetype(font_path, size=size)
            except OSError:
                continue
    return ImageFont.load_default()


def _wrap_text(
    draw: ImageDraw.ImageDraw,
    text: str,
    font: ImageFont.ImageFont,
    max_width: int,
    max_lines: int = 3,
) -> list[str]:
    words = text.split()
    lines: list[str] = []
    current = ""
    for word in words:
        candidate = f"{current} {word}".strip()
        bbox = draw.textbbox((0, 0), candidate, font=font)
        if (bbox[2] - bbox[0]) <= max_width:
            current = candidate
        else:
            if current:
                lines.append(current)
            current = word
            if len(lines) >= max_lines:
                break
    if current and len(lines) < max_lines:
        lines.append(current)
    if len(lines) == max_lines and len(" ".join(lines)) < len(text):
        last = lines[-1]
        if len(last) > 3:
            lines[-1] = last[:-3].rstrip() + "..."
    return lines


def _render_scene_visual_canvas(img: Image.Image, out_path: Path) -> Path:
    """Create a full-screen 1080x1920 product visual (full-bleed blurred motion backdrop + crisp full-width subject)."""
    # Blurred ambient fill matching the exact product color palette
    bg = img.copy().resize((VIDEO_WIDTH, VIDEO_HEIGHT), Image.Resampling.LANCZOS)
    bg = bg.filter(ImageFilter.GaussianBlur(radius=34))
    bg_dark = ImageEnhance.Brightness(bg).enhance(0.55)
    canvas = bg_dark.convert("RGBA")

    # Fit main product image wide & immersive (full width 1080, centered slightly above middle for subtitle room)
    src = img.copy()
    aspect = src.width / max(1, src.height)
    if aspect < 0.72:
        # Already vertical image -> fill screen cleanly
        target_w = VIDEO_WIDTH
        target_h = int(round(VIDEO_WIDTH / aspect))
        resized = src.resize((target_w, max(VIDEO_HEIGHT, target_h)), Image.Resampling.LANCZOS)
        top_crop = max(0, (resized.height - VIDEO_HEIGHT) // 2)
        fg = resized.crop((0, top_crop, VIDEO_WIDTH, top_crop + VIDEO_HEIGHT))
        canvas.paste(fg.convert("RGBA"), (0, 0))
    else:
        # Square or landscape product photo -> crisp full-width centerpiece (1080x1080..1350) with soft vignette
        target_w = VIDEO_WIDTH
        target_h = min(1360, int(round(VIDEO_WIDTH / max(0.75, aspect))))
        fg = src.resize((target_w, target_h), Image.Resampling.LANCZOS).convert("RGBA")
        # Soft vertical feather at top & bottom edges of the product frame so it blends seamlessly
        alpha = Image.new("L", (target_w, target_h), 255)
        alpha_draw = ImageDraw.Draw(alpha)
        feather = 44
        for i in range(feather):
            val = int(255 * (i / feather))
            alpha_draw.line([(0, i), (target_w, i)], fill=val)
            alpha_draw.line([(0, target_h - 1 - i), (target_w, target_h - 1 - i)], fill=val)
        fg.putalpha(alpha)
        paste_y = max(140, (VIDEO_HEIGHT - target_h) // 2 - 70)
        canvas.alpha_composite(fg, (0, paste_y))

    canvas.convert("RGB").save(out_path, format="JPEG", quality=92)
    return out_path


def _render_scene_hud_overlay(
    *,
    product: dict[str, Any],
    subtitle: str,
    badge_text: str,
    scene_index: int,
    total_scenes: int,
    out_path: Path,
) -> Path:
    """Render minimalist CapCut/Shopee Video HUD: 100% clean top half + crisp outlined lower-third subtitles."""
    hud = Image.new("RGBA", (VIDEO_WIDTH, VIDEO_HEIGHT), (0, 0, 0, 0))
    draw = ImageDraw.Draw(hud)

    clean_sub = " ".join(str(subtitle or "").split()).strip()
    if not clean_sub:
        hud.save(out_path, format="PNG")
        return out_path

    # Safe zone above shopping cart card: ~68% - 76% of 1920px height (y ~ 1305..1460)
    font_sub = _load_vietnamese_font(54, bold=True)
    lines = _wrap_text(draw, clean_sub, font_sub, VIDEO_WIDTH - 130, max_lines=2)
    line_h = 72
    total_sub_h = len(lines) * line_h
    sub_center_y = int(VIDEO_HEIGHT * 0.72)  # ~1382px
    start_y = max(int(VIDEO_HEIGHT * 0.67), sub_center_y - total_sub_h // 2)

    # Optional minimalist accent highlight tag ONLY on opening scene (clean white/sky-blue rounded pill)
    if scene_index == 0:
        short_accent = clean_product_title(str(product.get("productName") or ""), max_words=5)
        if short_accent:
            if len(short_accent) > 32:
                short_accent = short_accent[:30].rstrip() + "..."
            font_tag = _load_vietnamese_font(30, bold=True)
            tb = draw.textbbox((0, 0), short_accent, font=font_tag)
            tw = (tb[2] - tb[0]) + 40
            th = (tb[3] - tb[1]) + 20
            tx = (VIDEO_WIDTH - tw) // 2
            ty = start_y - th - 20
            draw.rounded_rectangle(
                [(tx, ty), (tx + tw, ty + th)],
                radius=18,
                fill=(224, 242, 254, 235),  # soft sky-blue/white minimalist accent pill
            )
            draw.text((tx + 20, ty + 8), short_accent, font=font_tag, fill=(15, 23, 42, 255))

    # Crisp white CapCut-style subtitles with thin black stroke (stroke_width=3) & soft drop shadow
    for idx, line in enumerate(lines):
        lb = draw.textbbox((0, 0), line, font=font_sub, stroke_width=3)
        lw = lb[2] - lb[0]
        tx = (VIDEO_WIDTH - lw) // 2
        ty = start_y + idx * line_h
        # Soft drop shadow
        draw.text((tx + 3, ty + 4), line, font=font_sub, fill=(0, 0, 0, 165))
        # Crisp white text with thin black outline
        draw.text(
            (tx, ty),
            line,
            font=font_sub,
            fill=(255, 255, 255, 255),
            stroke_width=3,
            stroke_fill=(0, 0, 0, 255),
        )

    hud.save(out_path, format="PNG")
    return out_path


# ---------------------------------------------------------------------------
# Subtle Lo-Fi / Ambient Background Music Synthesizer (Pure Python, Royalty-Free)
# ---------------------------------------------------------------------------

def _synthesize_ambient_bgm_wav(out_wav: Path, duration_seconds: float) -> Path:
    """Synthesize a gentle, royalty-free lo-fi ambient chord progression WAV for subtle background warmth."""
    sample_rate = 22050
    total_samples = int(sample_rate * max(5.0, duration_seconds + 1.0))
    # Warm lo-fi progression (Cmaj7 -> Am7 -> Fmaj7 -> G6)
    chords = (
        (261.63, 329.63, 392.00, 493.88),
        (220.00, 261.63, 329.63, 392.00),
        (174.61, 220.00, 261.63, 329.63),
        (196.00, 246.94, 293.66, 329.63),
    )
    chord_dur = 2.6  # seconds per chord
    two_pi = 2.0 * math.pi

    frames = bytearray()
    for i in range(total_samples):
        t = i / sample_rate
        chord_idx = int(t // chord_dur) % len(chords)
        local_t = t % chord_dur
        # Soft attack & release envelope per chord
        env = min(1.0, local_t / 0.25) * min(1.0, max(0.0, (chord_dur - local_t) / 0.35))
        # Subtle pulse
        pulse = 0.85 + 0.15 * math.sin(two_pi * 1.5 * t)
        val = 0.0
        for freq in chords[chord_idx]:
            val += math.sin(two_pi * freq * t) * 0.22
            val += math.sin(two_pi * (freq * 0.5) * t) * 0.08
        sample = max(-1.0, min(1.0, val * env * pulse * 0.55))
        frames.extend(struct.pack("<h", int(sample * 32767)))

    with wave.open(str(out_wav), "wb") as wf:
        wf.setnchannels(1)
        wf.setsampwidth(2)
        wf.setframerate(sample_rate)
        wf.writeframes(bytes(frames))
    return out_wav


# ---------------------------------------------------------------------------
# Edge-TTS Synthesis & Audio Duration Probing
# ---------------------------------------------------------------------------

async def _synthesize_voiceover(text: str, voice: str, out_mp3: Path, rate: str = "+4%") -> Path:
    selected_voice = voice if voice in ALLOWED_VOICES else DEFAULT_VOICE
    spoken_text = normalize_vietnamese_for_tts(text)
    if not spoken_text:
        spoken_text = "Sản phẩm chính hãng giá cực tốt hôm nay, bấm ngay vào giỏ hàng để săn điu nhé!"
    communicate = edge_tts.Communicate(spoken_text, voice=selected_voice, rate=rate)
    await communicate.save(str(out_mp3))
    return out_mp3


def _probe_audio_duration(ffmpeg_bin: str, audio_path: Path) -> float:
    try:
        proc = subprocess.run(
            [ffmpeg_bin, "-i", str(audio_path), "-f", "null", "-"],
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            timeout=20,
            check=False,
        )
        m = re.search(r"Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)", proc.stderr or "")
        if m:
            hours, minutes, seconds = int(m.group(1)), int(m.group(2)), float(m.group(3))
            return max(3.0, hours * 3600 + minutes * 60 + seconds)
    except Exception as exc:
        logger.warning("Failed to probe audio duration: %s", exc)
    return DEFAULT_TARGET_DURATION


# ---------------------------------------------------------------------------
# Multi-Scene FFmpeg Camera Motion & xfade Stitching Pipeline
# ---------------------------------------------------------------------------

def _build_camera_motion_filter(motion: str, frames: int) -> str:
    """Return FFmpeg zoompan expression implementing 5 diverse handheld camera motions."""
    f = max(30, int(frames))
    p = f"on/{f}"  # normalized progress 0.0 -> 1.0

    if motion == "punch_in":
        # Fast punch-in zoom 1.0 -> 1.18 centered
        z_expr = f"1.0+0.18*({p})"
        x_expr = "iw/2-(iw/zoom/2)"
        y_expr = "ih/2-(ih/zoom/2)"
    elif motion == "orbit_pan":
        # Smooth horizontal pan left -> right at 1.16x zoom
        z_expr = "1.16"
        x_expr = f"(iw-iw/zoom)*({p})"
        y_expr = "(ih-ih/zoom)/2"
    elif motion == "tilt_down":
        # Vertical close-up tilt top -> bottom at 1.20x zoom
        z_expr = "1.20"
        x_expr = "(iw-iw/zoom)/2"
        y_expr = f"(ih-ih/zoom)*({p})"
    elif motion == "pull_back":
        # Pull-back full reveal 1.22 -> 1.00
        z_expr = f"max(1.0,1.22-0.22*({p}))"
        x_expr = "iw/2-(iw/zoom/2)"
        y_expr = "ih/2-(ih/zoom/2)"
    else:
        # diagonal_glide: diagonal sweep + gentle zoom 1.04 -> 1.16
        z_expr = f"1.04+0.12*({p})"
        x_expr = f"(iw-iw/zoom)*({p})"
        y_expr = f"(ih-ih/zoom)*(0.2+0.6*({p}))"

    return (
        f"scale=1080:1920,"
        f"zoompan=z='{z_expr}':x='{x_expr}':y='{y_expr}':"
        f"d={f}:s={VIDEO_WIDTH}x{VIDEO_HEIGHT}:fps={VIDEO_FPS},"
        f"format=yuv420p"
    )


def _render_single_scene_clip(
    ffmpeg_bin: str,
    bg_jpg: Path,
    hud_png: Path,
    out_clip: Path,
    duration_sec: float,
    motion: str,
) -> None:
    """Render one animated scene clip with camera motion on product visual and static crisp HUD overlay."""
    frames = max(30, int(round(duration_sec * VIDEO_FPS)))
    motion_vf = _build_camera_motion_filter(motion, frames)
    filter_complex = f"[0:v]{motion_vf}[base];[base][1:v]overlay=0:0:shortest=1,format=yuv420p[vout]"

    cmd = [
        ffmpeg_bin,
        "-y",
        "-loop",
        "1",
        "-i",
        str(bg_jpg),
        "-loop",
        "1",
        "-i",
        str(hud_png),
        "-filter_complex",
        filter_complex,
        "-map",
        "[vout]",
        "-c:v",
        "libx264",
        "-preset",
        "veryfast",
        "-crf",
        "23",
        "-r",
        str(VIDEO_FPS),
        "-t",
        f"{duration_sec:.2f}",
        "-an",
        str(out_clip),
    ]

    proc = subprocess.run(
        cmd,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        timeout=120,
        check=False,
    )
    if proc.returncode != 0 or not out_clip.exists():
        raise RuntimeError(f"FFmpeg dựng phân cảnh thất bại: {(proc.stderr or '')[-450:]}")


def _stitch_scenes_and_audio(
    ffmpeg_bin: str,
    scene_clips: list[tuple[Path, float]],
    voice_mp3: Path,
    bgm_wav: Path | None,
    output_mp4: Path,
) -> float:
    """Stitch scene clips with FFmpeg xfade transitions and mix Edge-TTS voiceover (+ optional 12% BGM)."""
    cmd: list[str] = [ffmpeg_bin, "-y"]
    for clip_path, _ in scene_clips:
        cmd.extend(["-i", str(clip_path)])

    voice_idx = len(scene_clips)
    cmd.extend(["-i", str(voice_mp3)])

    bgm_idx: int | None = None
    if bgm_wav and bgm_wav.exists():
        bgm_idx = voice_idx + 1
        cmd.extend(["-i", str(bgm_wav)])

    filter_parts: list[str] = []

    if len(scene_clips) == 1:
        video_out_label = "[0:v]"
        total_video_dur = scene_clips[0][1]
    else:
        prev_label = "[0:v]"
        running_dur = scene_clips[0][1]
        for idx in range(1, len(scene_clips)):
            next_label = f"[{idx}:v]"
            out_label = f"[vx{idx}]"
            trans = XFADE_TRANSITIONS[(idx - 1) % len(XFADE_TRANSITIONS)]
            offset = max(0.2, running_dur - XFADE_DURATION)
            filter_parts.append(
                f"{prev_label}{next_label}xfade=transition={trans}:duration={XFADE_DURATION:.2f}:offset={offset:.2f}{out_label}"
            )
            prev_label = out_label
            running_dur = offset + scene_clips[idx][1]
        video_out_label = prev_label
        total_video_dur = running_dur

    if bgm_idx is not None:
        filter_parts.append(f"[{voice_idx}:a]volume=1.0[va]")
        filter_parts.append(f"[{bgm_idx}:a]volume=0.12[ba]")
        filter_parts.append("[va][ba]amix=inputs=2:duration=first:dropout_transition=2[aout]")
        audio_map = "[aout]"
    else:
        audio_map = f"{voice_idx}:a"

    if filter_parts:
        cmd.extend(["-filter_complex", ";".join(filter_parts)])

    cmd.extend(
        [
            "-map",
            video_out_label,
            "-map",
            audio_map,
            "-c:v",
            "libx264",
            "-preset",
            "veryfast",
            "-crf",
            "23",
            "-r",
            str(VIDEO_FPS),
            "-pix_fmt",
            "yuv420p",
            "-c:a",
            "aac",
            "-b:a",
            "128k",
            "-ar",
            "44100",
            "-t",
            f"{total_video_dur:.2f}",
            "-movflags",
            "+faststart",
            str(output_mp4),
        ]
    )

    proc = subprocess.run(
        cmd,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        timeout=240,
        check=False,
    )
    if proc.returncode != 0 or not output_mp4.exists() or output_mp4.stat().st_size == 0:
        raise RuntimeError(f"FFmpeg ghép xfade thất bại (code {proc.returncode}): {(proc.stderr or '')[-600:]}")
    return round(total_video_dur, 2)


# ---------------------------------------------------------------------------
# Multi-Source Cross-Shop Real Review Video Discovery, Visual Dedup & Zero-Repeat Cutting
# ---------------------------------------------------------------------------

def _generate_review_search_queries_sync(product: dict[str, Any]) -> list[str]:
    """Use Gemini AI (or fast fallback) to produce 3 natural short review/unboxing video search queries."""
    short_name = clean_product_title(str(product.get("productName") or ""), max_words=6)
    fallback = [
        f"review cận cảnh {short_name}".strip(),
        f"unboxing {short_name}".strip(),
        f"test thực tế {short_name}".strip(),
    ]
    api_key = settings.GEMINI_API_KEY.strip()
    if not api_key or not short_name:
        return [q for q in fallback if len(q) > 7][:3]

    try:
        client = genai.Client(api_key=api_key)
        prompt = (
            f"Với sản phẩm '{short_name}', hãy tạo đúng 3 từ khóa tìm kiếm video review/unboxing dọc bằng tiếng Việt "
            f"(VD: 'review cận cảnh áo Real Madrid', 'unboxing sữa rửa mặt Cerave 236ml'). Chỉ trả về 3 dòng, không đánh số."
        )
        resp = client.models.generate_content(
            model=settings.GEMINI_MODEL,
            contents=prompt,
            config=types.GenerateContentConfig(temperature=0.35),
        )
        lines = [
            " ".join(re.sub(r"^[\-\*\d\.\)\s]+", "", ln).split()).strip()
            for ln in (getattr(resp, "text", "") or "").splitlines()
            if ln.strip()
        ]
        cleaned = [ln for ln in lines if 4 <= len(ln) <= 75][:3]
        return cleaned or fallback
    except Exception:
        return fallback


async def discover_product_media(
    product: dict[str, Any],
    session_id: str = "default",
    sibling_products: list[dict[str, Any]] | None = None,
    max_shops: int = 5,
) -> dict[str, Any]:
    """Cross-shop discovery: harvest 10-25 real buyer review videos, official shop videos, buyer photos & comments."""
    from backend.services.shopee_client import shopee_client

    harvested = await shopee_client.harvest_cross_shop_media(
        product=product,
        sibling_products=sibling_products,
        session_id=session_id,
        max_shops=max_shops,
    )
    # Estimate unique 4s real camera segments available (conservative ~2 segments per harvested video)
    est_segments = min(24, harvested["total_videos"] * 2)
    return {
        **harvested,
        "estimated_real_segments": est_segments,
    }


def _probe_video_clip_info(ffmpeg_bin: str, clip_path: Path) -> tuple[float, int, int] | None:
    """Probe clip duration, width, height via ffmpeg stderr; reject corrupted or ultra-blurry clips."""
    if not clip_path.exists() or clip_path.stat().st_size < 16_000:
        return None
    try:
        proc = subprocess.run(
            [ffmpeg_bin, "-i", str(clip_path), "-f", "null", "-"],
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            timeout=12,
            check=False,
        )
        stderr = proc.stderr or ""
        m_dur = re.search(r"Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)", stderr)
        m_res = re.search(r"Video:.*?,\s*(\d{3,4})x(\d{3,4})", stderr)
        if not m_dur or not m_res:
            return None
        dur = int(m_dur.group(1)) * 3600 + int(m_dur.group(2)) * 60 + float(m_dur.group(3))
        w, h = int(m_res.group(1)), int(m_res.group(2))
        if dur < 2.2 or w < 240 or h < 240:
            return None
        return (dur, w, h)
    except Exception:
        return None


def _compute_clip_visual_signature(ffmpeg_bin: str, clip_path: Path) -> tuple[int, int]:
    """Compute (file_size, 64-bit first-frame perceptual dHash) to eliminate duplicate videos across shops."""
    file_size = clip_path.stat().st_size if clip_path.exists() else 0
    dhash = 0
    try:
        proc = subprocess.run(
            [
                ffmpeg_bin,
                "-ss",
                "0.5",
                "-i",
                str(clip_path),
                "-frames:v",
                "1",
                "-vf",
                "scale=9:8,format=gray",
                "-f",
                "rawvideo",
                "-",
            ],
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            timeout=10,
            check=False,
        )
        raw = proc.stdout or b""
        if len(raw) >= 72:
            bits = 0
            for row in range(8):
                base = row * 9
                for col in range(8):
                    bits <<= 1
                    if raw[base + col] > raw[base + col + 1]:
                        bits |= 1
            dhash = bits
    except Exception:
        dhash = 0
    return (file_size, dhash)


def _is_duplicate_signature(
    sig: tuple[int, int],
    seen_sigs: list[tuple[int, int]],
) -> bool:
    """Detect identical or visually duplicate videos (same byte size or Hamming distance <= 4 on first-frame dHash)."""
    size, dhash = sig
    for prev_size, prev_dhash in seen_sigs:
        if size > 0 and size == prev_size:
            return True
        if dhash != 0 and prev_dhash != 0:
            hamming = (dhash ^ prev_dhash).bit_count()
            if hamming <= 4:
                return True
    return False


def _slice_non_repeating_segments(
    valid_clips: list[tuple[Path, float]],
    segment_len: float = 4.0,
) -> list[tuple[Path, float, float]]:
    """Slice each unique source clip along its timeline (skipping first/last 0.5s) and interleave across clips."""
    per_clip_queues: list[list[tuple[Path, float, float]]] = []
    for cp, dur in valid_clips:
        usable_start = 0.5 if dur > 5.0 else 0.0
        usable_end = max(usable_start + 2.2, dur - (0.5 if dur > 5.0 else 0.0))
        segments: list[tuple[Path, float, float]] = []
        cursor = usable_start
        while cursor + 2.2 <= usable_end and len(segments) < 5:
            avail = min(segment_len + 0.8, usable_end - cursor)
            segments.append((cp, round(cursor, 2), round(avail, 2)))
            cursor += segment_len
        if segments:
            per_clip_queues.append(segments)

    # Round-robin interleave across different source clips so consecutive cuts feel varied & fresh
    interleaved: list[tuple[Path, float, float]] = []
    max_depth = max((len(q) for q in per_clip_queues), default=0)
    for depth in range(max_depth):
        for q in per_clip_queues:
            if depth < len(q):
                interleaved.append(q[depth])
    return interleaved


async def _download_mp4_clips(
    urls: list[str],
    tmp_dir: Path,
    job_id: str,
    max_clips: int = MAX_SOURCE_CLIPS,
) -> list[Path]:
    """Download up to max_clips review .mp4 clips (<15MB each, 10s timeout) into tmp_dir."""
    downloaded: list[Path] = []
    if not urls or max_clips <= 0:
        return downloaded

    async with httpx.AsyncClient(
        follow_redirects=True,
        timeout=PUBLIC_SEARCH_TIMEOUT_SECONDS,
        headers={
            "User-Agent": (
                "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
                "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36"
            ),
            "Referer": "https://shopee.vn/",
        },
    ) as client:
        for idx, url in enumerate(urls):
            if len(downloaded) >= max_clips:
                break
            out_path = tmp_dir / f"{job_id}_src_{idx}.mp4"
            try:
                async with client.stream("GET", url) as resp:
                    if resp.status_code != 200:
                        continue
                    content_len = int(resp.headers.get("content-length") or 0)
                    if content_len > MAX_CLIP_BYTES:
                        continue
                    total_bytes = 0
                    too_large = False
                    with open(out_path, "wb") as fp:
                        async for chunk in resp.aiter_bytes(chunk_size=65536):
                            total_bytes += len(chunk)
                            if total_bytes > MAX_CLIP_BYTES:
                                too_large = True
                                break
                            fp.write(chunk)
                    if too_large or total_bytes < 20_000:
                        out_path.unlink(missing_ok=True)
                        continue
                    downloaded.append(out_path)
            except Exception as exc:
                out_path.unlink(missing_ok=True)
                logger.debug("Review video download skipped (%s): %s", url[:80], exc)
    return downloaded


def _search_public_review_clips_sync(
    queries: list[str],
    tmp_dir: Path,
    job_id: str,
    max_clips: int = 3,
) -> list[Path]:
    """Optional fast public short review video search via yt-dlp (10s timeout, <15MB, prefers vertical HD)."""
    ytdlp_bin = shutil.which("yt-dlp")
    if not ytdlp_bin or not queries or max_clips <= 0:
        return []

    found: list[Path] = []
    for idx, q in enumerate(queries[:3]):
        if len(found) >= max_clips:
            break
        out_tpl = str(tmp_dir / f"{job_id}_pub_{idx}.%(ext)s")
        cmd = [
            ytdlp_bin,
            f"ytsearch1:{q} shorts",
            "--no-playlist",
            "--max-filesize",
            "14M",
            "--match-filter",
            "duration <= 65",
            "-f",
            "mp4[height<=1080]/best[ext=mp4]/best",
            "-o",
            out_tpl,
            "--no-warnings",
            "--quiet",
        ]
        try:
            subprocess.run(
                cmd,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                timeout=PUBLIC_SEARCH_TIMEOUT_SECONDS,
                check=False,
            )
            for candidate in tmp_dir.glob(f"{job_id}_pub_{idx}.*"):
                if candidate.is_file() and 20_000 <= candidate.stat().st_size <= MAX_CLIP_BYTES:
                    found.append(candidate)
                    break
        except Exception:
            continue
    return found


def _render_real_video_scene_clip(
    ffmpeg_bin: str,
    src_clip: Path,
    hud_png: Path,
    out_clip: Path,
    start_sec: float,
    duration_sec: float,
) -> None:
    """Cut a non-repeating real review clip segment, strip raw audio (-an), trim top/bottom logo edges, scale 1080x1920, overlay HUD."""
    vf_real = (
        f"crop=iw:ih*0.88:0:ih*0.06,"
        f"scale={VIDEO_WIDTH}:{VIDEO_HEIGHT}:force_original_aspect_ratio=increase,"
        f"crop={VIDEO_WIDTH}:{VIDEO_HEIGHT},"
        f"fps={VIDEO_FPS},setpts=PTS-STARTPTS,format=yuv420p"
    )
    filter_complex = f"[0:v]{vf_real}[base];[base][1:v]overlay=0:0:shortest=1,format=yuv420p[vout]"

    cmd = [
        ffmpeg_bin,
        "-y",
        "-ss",
        f"{max(0.0, start_sec):.2f}",
        "-t",
        f"{duration_sec:.2f}",
        "-i",
        str(src_clip),
        "-loop",
        "1",
        "-i",
        str(hud_png),
        "-filter_complex",
        filter_complex,
        "-map",
        "[vout]",
        "-c:v",
        "libx264",
        "-preset",
        "veryfast",
        "-crf",
        "23",
        "-r",
        str(VIDEO_FPS),
        "-t",
        f"{duration_sec:.2f}",
        "-an",
        str(out_clip),
    ]

    proc = subprocess.run(
        cmd,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        timeout=120,
        check=False,
    )
    if proc.returncode != 0 or not out_clip.exists():
        raise RuntimeError(f"FFmpeg cắt clip review thật thất bại: {(proc.stderr or '')[-450:]}")


# ---------------------------------------------------------------------------
# Main Public Pipeline Entrypoint
# ---------------------------------------------------------------------------

async def generate_affiliate_video(
    *,
    job_id: str,
    product: dict[str, Any],
    affiliate_link: str,
    voice: str = DEFAULT_VOICE,
    target_duration_seconds: float = DEFAULT_TARGET_DURATION,
    include_bgm: bool = True,
    prefer_review_videos: bool = True,
    content_angle: str = "auto_rotate",
    rotation_index: int = 0,
    platforms: list[str] | None = None,
    sibling_products: list[dict[str, Any]] | None = None,
    user_clip_paths: list[str] | None = None,
    session_id: str = "default",
) -> dict[str, Any]:
    """End-to-end Cross-Shop Real-Review + Zero-Repeat Cinematic Affiliate video generator."""
    cleanup_old_videos()
    tmp_dir = ensure_video_tmp_dir()
    ffmpeg_bin = _resolve_ffmpeg_binary()

    target_dur = clamp_target_duration(target_duration_seconds)
    output_mp4 = tmp_dir / f"{job_id}.mp4"
    voice_mp3 = tmp_dir / f"{job_id}_voice.mp3"
    bgm_wav = tmp_dir / f"{job_id}_bgm.wav"
    temp_files: list[Path] = [voice_mp3, bgm_wav]

    try:
        # 1. Cross-shop media & buyer comment discovery FIRST so real buyer feedback feeds Gemini script
        media_info = await discover_product_media(
            product,
            session_id=session_id,
            sibling_products=sibling_products,
            max_shops=5,
        )
        review_comments = media_info.get("review_comments") or []

        # 2. Generate angle-specific script (with real buyer comments) & download gallery images in parallel
        copy_task = asyncio.create_task(
            generate_cinematic_copy(
                product,
                affiliate_link,
                target_dur,
                content_angle=content_angle,
                rotation_index=rotation_index,
                review_comments=review_comments,
                platforms=platforms,
            )
        )
        merged_product_for_imgs = {
            **product,
            "images": media_info["all_images"],
        }
        gallery_task = asyncio.create_task(_download_gallery_images(merged_product_for_imgs, max_images=16))
        copy_data, raw_gallery = await asyncio.gather(copy_task, gallery_task)

        scenes: list[dict[str, str]] = copy_data["scenes"]
        num_scenes = len(scenes)
        # Synthesize enough distinct photo angles so no photo is EVER repeated if needed as fallback
        angles = _synthesize_detail_angles(raw_gallery, min_angles=max(8, num_scenes))

        # 3. Gather & deduplicate real video clips (User-uploaded -> Cross-shop buyer reviews -> Public yt-dlp)
        valid_real_clips: list[tuple[Path, float]] = []
        seen_signatures: list[tuple[int, int]] = []

        async def _accept_clip_if_unique(cp: Path) -> bool:
            info = await asyncio.to_thread(_probe_video_clip_info, ffmpeg_bin, cp)
            if not info:
                return False
            sig = await asyncio.to_thread(_compute_clip_visual_signature, ffmpeg_bin, cp)
            if _is_duplicate_signature(sig, seen_signatures):
                return False
            seen_signatures.append(sig)
            valid_real_clips.append((cp, info[0]))
            return True

        # 3a. User-uploaded real clips (highest priority)
        for raw_p in user_clip_paths or []:
            await _accept_clip_if_unique(Path(raw_p))

        # 3b. Cross-shop Shopee buyer review & official videos (capped at MAX_SOURCE_CLIPS)
        if prefer_review_videos and len(valid_real_clips) < MAX_SOURCE_CLIPS:
            remaining_slots = MAX_SOURCE_CLIPS - len(valid_real_clips)
            dl_clips = await _download_mp4_clips(
                media_info["all_videos"],
                tmp_dir,
                job_id,
                max_clips=remaining_slots + 2,  # fetch slight buffer in case of dupes
            )
            temp_files.extend(dl_clips)
            for cp in dl_clips:
                if len(valid_real_clips) >= MAX_SOURCE_CLIPS:
                    break
                await _accept_clip_if_unique(cp)

        # 3c. Public short review search (3 Gemini queries, 10s timeout) if we still need more segments
        real_clip_segments = _slice_non_repeating_segments(valid_real_clips, segment_len=4.0)
        if prefer_review_videos and len(real_clip_segments) < num_scenes and len(valid_real_clips) < MAX_SOURCE_CLIPS:
            queries = await asyncio.to_thread(_generate_review_search_queries_sync, product)
            pub_clips = await asyncio.to_thread(
                _search_public_review_clips_sync,
                queries,
                tmp_dir,
                job_id,
                min(3, MAX_SOURCE_CLIPS - len(valid_real_clips)),
            )
            temp_files.extend(pub_clips)
            for cp in pub_clips:
                if len(valid_real_clips) >= MAX_SOURCE_CLIPS:
                    break
                await _accept_clip_if_unique(cp)
            real_clip_segments = _slice_non_repeating_segments(valid_real_clips, segment_len=4.0)

        # 4. Synthesize Edge-TTS voiceover with expanded Vietnamese phonetics & number normalizer
        await _synthesize_voiceover(copy_data["voiceover_script"], voice, voice_mp3)
        audio_dur = _probe_audio_duration(ffmpeg_bin, voice_mp3)

        effective_total_dur = max(audio_dur + 0.6, min(target_dur, audio_dur + 3.0))

        total_overlap = XFADE_DURATION * max(0, num_scenes - 1)
        sum_clip_durs = effective_total_dur + total_overlap
        weights = [max(4, len(sc["narration"].split())) for sc in scenes]
        total_weight = sum(weights)
        clip_durations = [
            max(2.4, round(sum_clip_durs * (w / total_weight), 2))
            for w in weights
        ]

        # 5. Optional subtle ambient BGM synthesis
        active_bgm: Path | None = None
        if include_bgm:
            await asyncio.to_thread(_synthesize_ambient_bgm_wav, bgm_wav, effective_total_dur)
            active_bgm = bgm_wav

        # 6. Render scenes with STRICT ZERO-REPEAT & 80%-100% REAL VIDEO FOOTAGE PRIORITY
        scene_clips: list[tuple[Path, float]] = []
        used_real_segments = 0
        used_photo_indices: set[int] = set()
        real_seg_cursor = 0
        photo_cursor = 0

        for idx, sc in enumerate(scenes):
            bg_jpg = tmp_dir / f"{job_id}_sc{idx}_bg.jpg"
            hud_png = tmp_dir / f"{job_id}_sc{idx}_hud.png"
            clip_mp4 = tmp_dir / f"{job_id}_sc{idx}.mp4"
            temp_files.append(clip_mp4)

            try:
                await asyncio.to_thread(
                    _render_scene_hud_overlay,
                    product=product,
                    subtitle=sc["subtitle"],
                    badge_text="",
                    scene_index=idx,
                    total_scenes=num_scenes,
                    out_path=hud_png,
                )

                rendered_from_real = False
                # Prioritize filling 80%-100% of scenes with unique real video segments (each segment used AT MOST ONCE)
                while real_seg_cursor < len(real_clip_segments) and not rendered_from_real:
                    src_path, seg_start, seg_avail = real_clip_segments[real_seg_cursor]
                    real_seg_cursor += 1
                    seg_dur = min(clip_durations[idx], seg_avail) if seg_avail >= 2.2 else clip_durations[idx]
                    try:
                        await asyncio.to_thread(
                            _render_real_video_scene_clip,
                            ffmpeg_bin,
                            src_path,
                            hud_png,
                            clip_mp4,
                            seg_start,
                            clip_durations[idx] if seg_avail >= clip_durations[idx] - 0.3 else seg_dur,
                        )
                        if seg_dur < clip_durations[idx]:
                            clip_durations[idx] = seg_dur
                        rendered_from_real = True
                        used_real_segments += 1
                    except Exception as exc:
                        logger.warning("Real clip segment %d skipped (%s), trying next unique segment...", idx, exc)

                if not rendered_from_real:
                    # Pick a strictly unused photo angle (never repeating the same image twice)
                    while photo_cursor in used_photo_indices and photo_cursor < len(angles):
                        photo_cursor += 1
                    chosen_idx = photo_cursor if photo_cursor < len(angles) else (idx % len(angles))
                    used_photo_indices.add(chosen_idx)
                    photo_cursor += 1

                    angle_img = angles[chosen_idx]
                    motion = CAMERA_MOTIONS[idx % len(CAMERA_MOTIONS)]
                    await asyncio.to_thread(_render_scene_visual_canvas, angle_img, bg_jpg)
                    await asyncio.to_thread(
                        _render_single_scene_clip,
                        ffmpeg_bin,
                        bg_jpg,
                        hud_png,
                        clip_mp4,
                        clip_durations[idx],
                        motion,
                    )

                scene_clips.append((clip_mp4, clip_durations[idx]))
            finally:
                bg_jpg.unlink(missing_ok=True)
                hud_png.unlink(missing_ok=True)

        # 7. Stitch all scenes with FFmpeg xfade + voiceover + optional 12% BGM
        final_duration = await asyncio.to_thread(
            _stitch_scenes_and_audio,
            ffmpeg_bin,
            scene_clips,
            voice_mp3,
            active_bgm,
            output_mp4,
        )

        return {
            "job_id": job_id,
            "video_path": str(output_mp4),
            "video_url": f"/api/videos/{job_id}.mp4",
            "duration_seconds": final_duration,
            "target_duration_seconds": target_dur,
            "scene_count": num_scenes,
            "real_video_scenes": used_real_segments,
            "shops_scanned": media_info.get("shops_scanned", 1),
            "content_angle": copy_data.get("content_angle", resolve_content_angle(content_angle, rotation_index)),
            "gallery_count": len(raw_gallery),
            "include_bgm": bool(include_bgm),
            "file_size_bytes": output_mp4.stat().st_size,
            "voice": voice if voice in ALLOWED_VOICES else DEFAULT_VOICE,
            "voiceover_script": copy_data["voiceover_script"],
            "caption": copy_data["caption"],
            "pinned_comment": copy_data["pinned_comment"],
            "affiliate_link": affiliate_link,
        }
    finally:
        for tmp in temp_files:
            tmp.unlink(missing_ok=True)
