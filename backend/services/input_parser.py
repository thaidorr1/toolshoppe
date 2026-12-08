"""Service for parsing user inputs (URLs, text, images)."""

from __future__ import annotations

import re
from urllib.parse import unquote, urlparse

import httpx
from bs4 import BeautifulSoup

SOCIAL_BOT_USER_AGENT = (
    "facebookexternalhit/1.1 (+http://www.facebook.com/externalhit_uatext.php)"
)

GENERIC_TITLE_PATTERNS = (
    "shopee việt nam",
    "shopee vietnam",
    "shopee",
    "tiktok",
    "lazada",
    "tiki",
    "sendo",
    "access denied",
    "just a moment",
    "attention required",
    "robot check",
    "captcha",
    "403 forbidden",
    "404 not found",
    "page not found",
    "login",
    "đăng nhập",
)


def _is_generic_or_empty_title(title: str | None) -> bool:
    """Return True if the extracted HTML title is empty or a generic site/block title."""
    if not title:
        return True

    cleaned = re.sub(r"\s+", " ", title).strip()
    if len(cleaned) < 4:
        return True

    lowered = cleaned.lower()
    if lowered in GENERIC_TITLE_PATTERNS:
        return True

    # Common Shopee/TikTok generic landing page titles
    generic_prefixes = (
        "shopee việt nam |",
        "shopee vietnam |",
        "tiktok - make your day",
        "lazada.vn",
    )
    if any(lowered.startswith(prefix) for prefix in generic_prefixes):
        return True

    return False


def _extract_title_from_url_slug(url: str) -> str:
    """Fallback: extract a readable product title from e-commerce URL slugs."""
    parsed = urlparse(url)
    path = unquote(parsed.path or "").strip("/")
    if not path:
        return ""

    # 1. Shopee format: /<product-slug>-i.<shopid>.<itemid>
    shopee_match = re.search(r"([^/]+)-i\.\d+\.\d+", path)
    if shopee_match:
        slug = shopee_match.group(1)
        return _slug_to_text(slug)

    # 2. Lazada format: /products/<product-slug>-i<itemid>.html
    lazada_match = re.search(r"products/([^/]+?)(?:-i\d+)?(?:\.html)?$", path)
    if lazada_match:
        return _slug_to_text(lazada_match.group(1))

    # 3. Tiki format: /<product-slug>-p<itemid>.html
    tiki_match = re.search(r"([^/]+)-p\d+(?:\.html)?$", path)
    if tiki_match:
        return _slug_to_text(tiki_match.group(1))

    # 4. Generic fallback: take the longest meaningful path segment with hyphens
    segments = [seg for seg in path.split("/") if seg and not seg.isdigit()]
    if not segments:
        return ""

    candidate = max(segments, key=len)
    # Strip trailing .html/.htm and numeric-only IDs
    candidate = re.sub(r"\.html?$", "", candidate, flags=re.IGNORECASE)
    if "-" in candidate and len(candidate) >= 6:
        return _slug_to_text(candidate)

    return ""


def _slug_to_text(slug: str) -> str:
    """Convert a URL slug into cleaned human-readable text."""
    text = slug.replace("-", " ").replace("_", " ")
    text = re.sub(r"\s+", " ", text).strip()
    return text


async def parse_url_metadata(url: str) -> dict[str, str | None]:
    """Fetch a product URL, follow redirects, and extract title + og:image metadata.

    Falls back to parsing the URL slug when the site blocks scraping or returns
    a generic title.
    """
    cleaned_url = url.strip()
    if not cleaned_url:
        return {"raw_title": "", "image_url": None, "final_url": ""}

    if not re.match(r"^https?://", cleaned_url, flags=re.IGNORECASE):
        cleaned_url = f"https://{cleaned_url}"

    headers = {
        "User-Agent": SOCIAL_BOT_USER_AGENT,
        "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
        "Accept-Language": "vi-VN,vi;q=0.9,en-US;q=0.8,en;q=0.7",
    }

    final_url = cleaned_url
    raw_title = ""
    image_url: str | None = None

    try:
        async with httpx.AsyncClient(
            follow_redirects=True,
            timeout=10.0,
            headers=headers,
        ) as client:
            response = await client.get(cleaned_url)
            final_url = str(response.url)

            content_type = response.headers.get("content-type", "").lower()
            if "html" in content_type or not content_type:
                soup = BeautifulSoup(response.text, "html.parser")

                og_title = soup.find("meta", attrs={"property": "og:title"})
                if og_title and og_title.get("content"):
                    raw_title = str(og_title["content"]).strip()

                if _is_generic_or_empty_title(raw_title):
                    title_tag = soup.find("title")
                    if title_tag and title_tag.string:
                        candidate_title = title_tag.string.strip()
                        if not _is_generic_or_empty_title(candidate_title):
                            raw_title = candidate_title

                og_image = soup.find("meta", attrs={"property": "og:image"})
                if og_image and og_image.get("content"):
                    image_url = str(og_image["content"]).strip() or None
    except httpx.HTTPError:
        # Network/timeout/redirect error: fall back to URL slug extraction below
        pass

    if _is_generic_or_empty_title(raw_title):
        fallback_title = _extract_title_from_url_slug(final_url)
        if not fallback_title and final_url != cleaned_url:
            fallback_title = _extract_title_from_url_slug(cleaned_url)
        raw_title = fallback_title

    return {
        "raw_title": raw_title,
        "image_url": image_url,
        "final_url": final_url,
    }
