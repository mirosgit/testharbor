from functools import lru_cache

from pydantic_settings import BaseSettings, SettingsConfigDict


class Settings(BaseSettings):
    model_config = SettingsConfigDict(env_file=".env", extra="ignore")

    database_url: str = "postgresql+asyncpg://testharbor:testharbor@localhost:5433/testharbor"
    secret_key: str = "change-me-please"
    session_max_age_days: int = 14
    seed_demo: bool = True
    # Set to true when serving over HTTPS so the session cookie gets the Secure flag.
    secure_cookies: bool = False
    # Runs' HTML reports uploaded by agents (a volume in docker-compose.yml).
    reports_dir: str = "/data/reports"
    max_report_mb: int = 500
    # A second origin the reports are served from, e.g. https://reports.example.com (dev: http://127.0.0.1:3001).
    # Only there do they get a real origin, which Playwright's trace viewer needs. Empty: the app's origin, fully
    # sandboxed (traces only download).
    reports_url: str = ""
    # Keep the reports in an S3 bucket instead of reports_dir: AWS S3 or a compatible store (MinIO, Cloudflare R2,
    # Backblaze B2…). Empty bucket: the local folder. TestHarbor still serves them; the bucket stays private.
    s3_bucket: str = ""
    s3_prefix: str = "reports/"
    s3_endpoint_url: str = ""  # empty for AWS; e.g. https://<account>.r2.cloudflarestorage.com, http://minio:9000
    s3_region: str = ""
    # Empty: boto3's own lookup (AWS_* variables, an instance or task role).
    s3_access_key_id: str = ""
    s3_secret_access_key: str = ""
    s3_force_path_style: bool = False  # the bucket in the path, not the host name (MinIO and some others)


@lru_cache
def get_settings() -> Settings:
    return Settings()
