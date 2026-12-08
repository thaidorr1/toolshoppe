from functools import lru_cache
from pathlib import Path
from pydantic_settings import BaseSettings, SettingsConfigDict

BASE_DIR = Path(__file__).resolve().parent.parent


class Settings(BaseSettings):
    GEMINI_API_KEY: str = ""
    GEMINI_MODEL: str = "gemini-2.5-flash"
    SHOPEE_APP_ID: str = ""
    SHOPEE_APP_SECRET: str = ""
    SHOPEE_API_URL: str = "https://open-api.affiliate.shopee.vn/graphql"
    MOCK_MODE: bool = False
    COOKIE_STORE_FILE: str = "./data/session_cookies.json"
    BRIDGE_SECRET: str = ""
    DEFAULT_SHOPEE_COOKIE: str = ""
    TIKTOK_ACCESS_TOKEN: str = ""
    TIKTOK_POST_MODE: str = "DIRECT_POST"
    VIDEO_TMP_DIR: str = "./backend/tmp_videos"
    VIDEO_RETENTION_SECONDS: int = 7200

    model_config = SettingsConfigDict(
        env_file=".env",
        env_file_encoding="utf-8",
        extra="ignore",
    )

    @property
    def use_open_api(self) -> bool:
        return bool(self.SHOPEE_APP_ID.strip() and self.SHOPEE_APP_SECRET.strip())

    @property
    def cookie_store_path(self) -> Path:
        raw = Path(self.COOKIE_STORE_FILE)
        if raw.is_absolute():
            return raw
        return (BASE_DIR / raw).resolve()

    @property
    def video_tmp_path(self) -> Path:
        raw = Path(self.VIDEO_TMP_DIR)
        if raw.is_absolute():
            return raw
        return (BASE_DIR / raw).resolve()


@lru_cache
def get_settings() -> Settings:
    return Settings()


settings = get_settings()
