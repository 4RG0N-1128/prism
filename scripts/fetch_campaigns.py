#!/usr/bin/env python3
"""Prism キャンペーン・クーポン自動収集バッチ（AI / LLM API 完全不使用）

- requests + LegacyTLSAdapter (dポイント等のレガシーTLS再ネゴシエーション対応)
- Playwright (単一ヘッドレス Chromium 使い回しによる JS 描画・403 対策)
- BeautifulSoup / feedparser による軽量HTML・RSS解析
自動ログイン・自動エントリーは一切行いません。
"""

from __future__ import annotations

import argparse
import hashlib
import json
import re
import ssl
import sys
import unicodedata
from datetime import date, datetime, timedelta, timezone
from pathlib import Path
from typing import Any
from urllib.parse import urljoin, urlparse

import feedparser
import requests
from bs4 import BeautifulSoup
from requests.adapters import HTTPAdapter

ROOT = Path(__file__).resolve().parent.parent
RULES_PATH = ROOT / "data" / "rules.json"
OUTPUT_PATH = ROOT / "data" / "campaigns.json"

JST = timezone(timedelta(hours=9))
REQUEST_TIMEOUT = 10
PW_TIMEOUT_MS = 15000
MAX_PER_SOURCE = 6

DESKTOP_UA = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
)

HEADERS = {
    "User-Agent": DESKTOP_UA,
    "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
    "Accept-Language": "ja,en-US;q=0.8,en;q=0.6",
}

EMOJI_RE = re.compile(
    "["
    "\U0001F000-\U0001FAFF"
    "\U00002600-\U000027BF"
    "\U0000FE00-\U0000FE0F"
    "\U0000200D"
    "]+"
)

NOISE_TITLE_RE = re.compile(
    r"^(トップ|ホーム|一覧|詳細|詳しくはこちら|もっと見る|閉じる|ログイン|新規登録|"
    r"会員登録|よくある質問|FAQ|利用規約|プライバシー|お問い合わせ|ヘルプ|ガイド|"
    r"サイトマップ|会社概要|採用|ニュースリリース|お知らせ|戻る|次へ|前へ|"
    r"エントリー|キャンペーン一覧|クーポン一覧|メニュー|検索|アプリ|"
    r"ダウンロード|シェア|ツイート|LINE|Facebook|Instagram|YouTube|X|"
    r"すべて|すべて表示|開催中|実施中|おすすめ|新着|絞り込み|条件をクリア|"
    r"PontaWeb会員登録|クーポン|キャンペーン)$",
    re.IGNORECASE,
)

# 明確なノイズのみ除外（手持ち決済の開催中キャンペーンを過剰に落とさない）
NOISE_CONTAINS_RE = re.compile(
    r"(その他のクーポン|一覧へ戻る|一覧に戻る|新規入会|新規ご入会|カードを作成|"
    r"2枚目の楽天カード|家族カード作成|プレミアムカード|ゴールドカード|"
    r"キャッシング|リボ払い|自動でリボ|web\s*会員登録|会員登録はこちら|"
    r"ポイント通帳|ログインして|おすすめのキャンペーン|終了したキャンペーン|"
    r"クレカ発行申込|発行申込|ハピタス|お買い忘れはありませんか|"
    r"ソフトバンクユーザー限定|ワイモバイルユーザー限定|linemo|"
    r"楽天トラベル|クレカ積立|ポイント投資|ポイント運用|資産運用|"
    r"住宅ローン|自動車保険|医療保険|fx取引|口座開設|楽天証券|sbi証券|"
    r"マネックス証券|終了しました|受付終了|開催終了|jafに新規|カードの紹介|"
    r"友達紹介|お友だち紹介|ダウンロードはこちら|アプリをインストール|"
    r"プライバシーポリシー|ご利用条件|よくあるご質問|推奨環境|メンテナンス|"
    r"利用規約|設定方法|使い方|始め方|はじめ方)",
    re.IGNORECASE,
)

# タイトル末尾にくっつきやすい付帯情報を description 側へ分離
TITLE_SPLIT_RE = re.compile(
    r"\s*(?:開催期間\s*[:：]|キャンペーン期間\s*[:：]|実施期間\s*[:：]|"
    r"期間\s*[:：]|進呈条件|対象条件)"
)

# 街の店舗決済と無関係な純デジタル/旅行/EC特集等を除外するフィルタ
NON_STREET_RE = re.compile(
    r"(kindle|lineマンガ|マンガ|電子書籍|dブック|dbook|コミック|宿予約|宿泊|じゃらん|"
    r"旅行|ホテル|映画gift|映画ギフト|ギフトを送る|paypayギフト|楽天モバイル|"
    r"楽天ブックス|楽天kobo|楽天ファッション|楽天市場|spu楽天カード|最強トクトク特集|"
    r"見てポイント|ポイ活情報を掲載|ポイントギャラリー|ファンケル|dショッピング|"
    r"エディオンネットショップ|ネットショップ|オンライン限定|リクルートid連携)",
    re.IGNORECASE,
)

# 対象商品限定（SKU）や条件付き還元を識別するパターン
SKU_OR_COND_RE = re.compile(
    r"(対象商品|skuキャンペーン|各種対象|ブライトニング|エリクシール|マキアージュ|"
    r"アベンヌ|nオーガニック|抽選で|当たる|山分け|スクラッチ|くじ|スタンプ|"
    r"はじめて|対象者限定|自治体|宅配・テイクアウト|テイクアウト)",
    re.IGNORECASE,
)

# 公式キャンペーンドメイン（ブログ記事から直リンクを優先抽出する対象）
OFFICIAL_CAMPAIGN_DOMAINS = (
    "rakuten-card.co.jp",
    "pay.rakuten.co.jp",
    "point.rakuten.co.jp",
    "dpoint.docomo.ne.jp",
    "paypay.ne.jp",
    "smbc-card.com",
    "smbc.co.jp",
    "ponta.jp",
    "tsite.jp",
    "vpoint.jp",
)

# 一覧トップページとみなして個別案件から除外するパス正規化セット
LIST_INDEX_PATHS = {
    "",
    "/",
    "/campaign",
    "/campaign/index.html",
    "/event",
    "/event/index.html",
    "/list/all",
    "/point",
    "/c/campaign",
    "/c/campaign/index.html",
    "/camp/vcoupon",
    "/camp/vcoupon/index.jsp",
    "/event/jumbo-coupon",
}

UNRELATED_ONLY_RE = re.compile(
    r"(au\s?pay|d払い|メルペイ|ファミペイ|nanaco|suica|pasmo|quicpay|jcb|amex|ダイナース)",
    re.IGNORECASE,
)

USER_PAYMENT_KEYWORDS: dict[str, tuple[str, ...]] = {
    "olive_credit": ("olive", "オリーブ", "三井住友", "スマホのタッチ", "タッチ決済", "vクーポン", "vpass"),
    "vpoint": ("vポイント", "vクーポン", "vpass", "tsite", "t-site", "ウエル活", "ウエルシア"),
    "paypay": ("paypay", "ペイペイ"),
    "rakuten_card": ("楽天カード",),
    "rakuten_pay": ("楽天ペイ", "楽天キャッシュ", "超トク"),
    "rakuten_point": ("楽天ポイント",),
    "dpoint": ("dポイント", "dポイントクラブ"),
    "ponta": ("ponta", "ポンタ"),
}

BLOG_TARGET_KEYWORDS = (
    "paypay", "ペイペイ", "楽天ペイ", "楽天カード", "楽天キャッシュ", "楽天ポイント",
    "vポイント", "vクーポン", "olive", "オリーブ", "三井住友", "dポイント", "ponta",
    "ポンタ", "ウエルシア", "ウエル活", "コンビニ", "セブン", "ローソン", "ファミマ",
    "ファミリーマート", "マクドナルド", "マック", "すかいらーく", "ガスト", "サイゼリヤ",
    "ドトール", "すき家", "はま寿司", "モス", "マツキヨ", "ドラッグストア",
)

DATE_RANGE_RE = re.compile(
    r"(?:(20\d{2})\s*[年/\-\.])?\s*(\d{1,2})\s*[月/\-\.]\s*(\d{1,2})\s*日?\s*"
    r"(?:\([^)]*\))?\s*(?:\d{1,2}:\d{2})?\s*[〜～~\-－–ーから]+\s*"
    r"(?:(20\d{2})\s*[年/\-\.])?\s*(\d{1,2})\s*[月/\-\.]\s*(\d{1,2})\s*日?"
)
END_ONLY_RE = re.compile(
    r"(?:(20\d{2})\s*[年/\-\.])?\s*(\d{1,2})\s*[月/\-\.]\s*(\d{1,2})\s*日?\s*(?:まで|終了)"
)

BENEFIT_PATTERNS = [
    re.compile(r"(最大\s*\d+(?:\.\d+)?\s*[%％](?:\s*還元|\s*オフ|\s*戻ってくる|\s*相当)?)"),
    re.compile(r"([+＋]\s*\d+(?:\.\d+)?\s*[%％](?:\s*還元)?)"),
    re.compile(r"(ポイント\s*\d+\s*倍)"),
    re.compile(r"(最大\s*\d+\s*倍)"),
    re.compile(r"(\d+\s*倍)"),
    re.compile(r"(最大\s*[\d,]+\s*(?:円分|円相当|ポイント|pt|P))"),
    re.compile(r"([\d,]+\s*(?:円分|円オフ|円引き|ポイント|pt)\s*(?:プレゼント|進呈|還元|当たる|もらえる))"),
    re.compile(r"(\d+(?:\.\d+)?\s*[%％]\s*(?:還元|オフ|割引|戻ってくる|増量))"),
]

ENTRY_REQUIRED_RE = re.compile(
    r"(要エントリー|事前エントリー|エントリーが必要|エントリー必須|エントリーのうえ|"
    r"クーポン.*獲得|クーポン.*セット|事前セット|エントリー受付中|エントリー)"
)
ENTRY_FREE_RE = re.compile(r"(エントリー不要|事前登録不要|エントリーは必要ありません)")


class LegacyTLSAdapter(HTTPAdapter):
    """dpoint.docomo.ne.jp 等の UNSAFE_LEGACY_RENEGOTIATION_DISABLED を回避するアダプタ"""

    def init_poolmanager(self, *args, **kwargs):
        ctx = ssl.create_default_context()
        ctx.options |= getattr(ssl, "OP_LEGACY_SERVER_CONNECT", 0x4)
        kwargs["ssl_context"] = ctx
        return super().init_poolmanager(*args, **kwargs)


class PlaywrightFetcher:
    """単一ヘッドレス Chromium を全 JS 描画サイトで使い回す軽量フェッチャー"""

    def __init__(self) -> None:
        self._pw = None
        self._browser = None
        self._context = None
        self.available = False
        self.init_error: str | None = None

    def __enter__(self) -> "PlaywrightFetcher":
        try:
            from playwright.sync_api import sync_playwright

            self._pw = sync_playwright().start()
            self._browser = self._pw.chromium.launch(
                headless=True,
                args=[
                    "--disable-blink-features=AutomationControlled",
                    "--no-sandbox",
                    "--disable-dev-shm-usage",
                ],
            )
            self._context = self._browser.new_context(
                user_agent=DESKTOP_UA,
                locale="ja-JP",
                timezone_id="Asia/Tokyo",
                viewport={"width": 1280, "height": 900},
            )

            def _block_heavy(route):
                if route.request.resource_type in {"image", "media", "font"}:
                    route.abort()
                else:
                    route.continue_()

            self._context.route("**/*", _block_heavy)
            self.available = True
        except Exception as exc:
            self.init_error = f"{type(exc).__name__}: {exc}"
            self.available = False
        return self

    def __exit__(self, exc_type, exc, tb) -> None:
        for closer in (self._context, self._browser):
            if closer is not None:
                try:
                    closer.close()
                except Exception:
                    pass
        if self._pw is not None:
            try:
                self._pw.stop()
            except Exception:
                pass

    def get_html(self, url: str, wait_ms: int = 1200) -> tuple[str, str]:
        if not self.available or self._context is None:
            raise RuntimeError(self.init_error or "Playwright unavailable")
        page = self._context.new_page()
        page.set_default_timeout(PW_TIMEOUT_MS)
        try:
            page.goto(url, wait_until="domcontentloaded", timeout=PW_TIMEOUT_MS)
            try:
                page.wait_for_load_state("networkidle", timeout=5000)
            except Exception:
                pass
            if wait_ms > 0:
                page.wait_for_timeout(wait_ms)
            return page.content(), page.url
        finally:
            try:
                page.close()
            except Exception:
                pass


def clean_text(raw: str | None) -> str:
    if not raw:
        return ""
    text = unicodedata.normalize("NFKC", raw)
    text = EMOJI_RE.sub("", text)
    text = re.sub(r"\s+", " ", text).strip()
    return text


def normalize_for_match(raw: str) -> str:
    nfkc = unicodedata.normalize("NFKC", raw).lower()
    hira = re.sub(
        r"[\u30a1-\u30f6]",
        lambda m: chr(ord(m.group(0)) - 0x60),
        nfkc,
    )
    return re.sub(r"[\s\-_'\"’・/()（）\[\]!?！？.,、。:：|｜]+", "", hira)


def is_ascii_word(s: str) -> bool:
    return all(ord(ch) < 128 for ch in s)


def domain_allowed(url: str, allowed_domains: tuple[str, ...]) -> bool:
    if not allowed_domains:
        return True
    host = urlparse(url).netloc.lower()
    return any(host == d or host.endswith(f".{d}") for d in allowed_domains)


def load_rules() -> dict[str, Any]:
    return json.loads(RULES_PATH.read_text(encoding="utf-8"))


def build_merchant_index(rules: dict[str, Any]) -> list[dict[str, Any]]:
    index: list[dict[str, Any]] = []
    for m in rules.get("merchants", []):
        if m.get("id") == "generic_store":
            continue
        raw_terms = [m.get("name", ""), m.get("short_name", ""), *(m.get("keywords") or [])]
        terms: list[tuple[str, bool]] = []
        seen: set[str] = set()
        for t in raw_terms:
            norm = normalize_for_match(t)
            if len(norm) < 2 or norm in seen:
                continue
            ascii_only = is_ascii_word(norm)
            if ascii_only and len(norm) < 4:
                continue
            if norm in {"一般", "その他", "コンビニ", "カフェ", "スーパー", "マック"}:
                continue
            seen.add(norm)
            terms.append((norm, ascii_only))
        index.append({"id": m["id"], "category": m.get("category", ""), "terms": terms})
    return index


def match_merchants(text: str, merchant_index: list[dict[str, Any]]) -> tuple[list[str], list[str]]:
    norm_text = normalize_for_match(text)
    lower_raw = unicodedata.normalize("NFKC", text).lower()
    matched_ids: list[str] = []
    categories: list[str] = []
    for entry in merchant_index:
        hit = False
        for term, ascii_only in entry["terms"]:
            if ascii_only:
                if re.search(rf"\b{re.escape(term)}\b", lower_raw):
                    hit = True
                    break
            else:
                if term in norm_text:
                    hit = True
                    break
        if hit:
            matched_ids.append(entry["id"])
            if entry["category"] and entry["category"] not in categories:
                categories.append(entry["category"])
    return matched_ids, categories


def detect_payment_methods(text: str, default_methods: list[str]) -> list[str]:
    lower = unicodedata.normalize("NFKC", text).lower()
    found = [
        method_id
        for method_id, kws in USER_PAYMENT_KEYWORDS.items()
        if any(kw in lower for kw in kws)
    ]
    return found if found else list(default_methods)


def is_irrelevant_to_user(text: str, detected_methods: list[str], from_official: bool) -> bool:
    if from_official:
        return False
    lower = unicodedata.normalize("NFKC", text).lower()
    has_user_kw = any(kw in lower for kw in BLOG_TARGET_KEYWORDS)
    if not has_user_kw and UNRELATED_ONLY_RE.search(lower):
        return True
    if not has_user_kw and not detected_methods:
        return True
    return len(detected_methods) == 0


def safe_date(year: int, month: int, day: int) -> str | None:
    try:
        return date(year, month, day).isoformat()
    except ValueError:
        return None


def extract_dates(text: str, today: date) -> tuple[str | None, str | None]:
    m = DATE_RANGE_RE.search(text)
    if m:
        y1, mo1, d1, y2, mo2, d2 = m.groups()
        year1 = int(y1) if y1 else today.year
        year2 = int(y2) if y2 else year1
        if not y2 and int(mo2) < int(mo1) - 1:
            year2 += 1
        return safe_date(year1, int(mo1), int(d1)), safe_date(year2, int(mo2), int(d2))

    m2 = END_ONLY_RE.search(text)
    if m2:
        y2, mo2, d2 = m2.groups()
        year2 = int(y2) if y2 else today.year
        if not y2 and int(mo2) < today.month - 2:
            year2 += 1
        return None, safe_date(year2, int(mo2), int(d2))

    return None, None


def is_list_index_url(url: str) -> bool:
    parsed = urlparse(url)
    path = parsed.path.rstrip("/").lower()
    if path in LIST_INDEX_PATHS:
        return True
    if parsed.netloc.lower() == "point.recruit.co.jp" and path in {"", "/point"} and "tab=campaign" in parsed.query.lower():
        return True
    return False


def unwrap_redirect_url(url: str) -> str:
    """dポイント等の redirectID 付き中間LPから可能であれば元URLを保持しつつ判定に使う"""
    return url


def extract_bonus_rate(text: str, is_fallback: bool = False) -> float | None:
    """決定論的に計算可能な還元上乗せ率（%）のみ数値で返す。抽選・山分け・固定円は None。"""
    if is_fallback:
        return None
    if re.search(r"(抽選|当たる|全額|山分け|スクラッチ|くじ|100ポイント|円オフ|円引き|倍|宿予約)", text):
        # ただし「最大20%戻ってくる」のような明確なパーセント付与が「抽選」以外で書かれている場合は許容
        if re.search(r"(抽選|当たる|全額|山分け|スクラッチ|くじ|倍)", text):
            return None
    # 明示的な +X% または 最大X%還元/戻ってくる/オフ
    m_plus = re.search(r"[+＋]\s*(\d+(?:\.\d+)?)\s*[%％]", text)
    if m_plus:
        val = float(m_plus.group(1))
        if 0 < val <= 50:
            return val
    m_pct = re.search(r"(?:最大\s*)?(\d+(?:\.\d+)?)\s*[%％]\s*(?:還元|戻ってくる|オフ|割引|相当)", text)
    if m_pct:
        val = float(m_pct.group(1))
        if 0 < val <= 50:
            return val
    return None


def classify_scope(merchant_ids: list[str], categories: list[str], combined: str, is_fallback: bool, force_all_merchants: bool) -> str:
    if is_fallback:
        return "merchant" if merchant_ids else "street_wide"
    if SKU_OR_COND_RE.search(combined):
        return "sku_or_cond"
    if merchant_ids:
        return "merchant"
    if categories:
        return "category"
    if force_all_merchants:
        return "street_wide"
    return "sku_or_cond"


def build_guide_steps(
    *,
    source_label: str,
    requires_entry: bool,
    entry_label: str,
    launch_app_id: str | None,
    url_type: str,
    scope: str,
) -> list[str]:
    steps: list[str] = []
    if launch_app_id:
        steps.append(f"{source_label}アプリを開き、クーポン・キャンペーン画面で対象内容を確認する。")
    elif url_type == "direct":
        steps.append(f"公式の個別ページを開き、{entry_label}の条件を確認する。")
    else:
        steps.append(f"{source_label}の公式一覧ページで、今いるお店向けの企画を探す。")

    if requires_entry:
        if "クーポン" in entry_label:
            steps.append("会計前に必ずクーポンを獲得・セット済みの状態にする。")
        else:
            steps.append("決済・提示の前にエントリーを完了させておく。")
    else:
        steps.append("事前エントリー不要でそのまま対象条件を満たせば適用される。")

    if scope == "sku_or_cond":
        steps.append("対象商品や決済金額などの条件に当てはまるか会計前に確認する。")
    else:
        steps.append("レジでは該当のポイント提示または決済手段で支払う。")
    return steps


def extract_benefit(text: str, default: str = "特典あり") -> str:
    for pat in BENEFIT_PATTERNS:
        m = pat.search(text)
        if m:
            val = clean_text(m.group(1)).replace("％", "%").replace("＋", "+")
            if len(val) <= 22:
                return val
    return default


def extract_entry_info(text: str, default_required: bool, default_label: str) -> tuple[bool, str]:
    if ENTRY_FREE_RE.search(text):
        return False, "エントリー不要"
    if ENTRY_REQUIRED_RE.search(text):
        if "クーポン" in text and ("獲得" in text or "セット" in text):
            return True, "要クーポン獲得" if "獲得" in text else "要クーポンセット"
        return True, "要エントリー"
    return default_required, default_label


def is_valid_url(url: str) -> bool:
    if not url:
        return False
    parsed = urlparse(url)
    return parsed.scheme in {"http", "https"} and bool(parsed.netloc)


def make_id(source: str, title: str, url: str) -> str:
    digest = hashlib.sha1(f"{source}|{title}|{url}".encode("utf-8")).hexdigest()[:10]
    return f"{source}-{digest}"


def split_title_and_meta(raw_title: str, raw_desc: str) -> tuple[str, str]:
    title = clean_text(raw_title)
    desc = clean_text(raw_desc)
    title = re.sub(r"^[>＞・\-–\s]+", "", title)
    title = re.sub(r"^20\d{2}[./-]\d{1,2}[./-]\d{1,2}\s*", "", title)
    parts = TITLE_SPLIT_RE.split(title, maxsplit=1)
    if len(parts) == 2 and len(parts[0].strip()) >= 8:
        tail = clean_text(title[len(parts[0]):])
        title = clean_text(parts[0])
        desc = clean_text(f"{tail} {desc}")
    return title, desc


def fetch_html_requests(session: requests.Session, url: str) -> tuple[str, str]:
    resp = session.get(url, timeout=REQUEST_TIMEOUT, headers=HEADERS, allow_redirects=True)
    resp.raise_for_status()
    if resp.encoding is None or resp.encoding.lower() in {"iso-8859-1", "latin-1"}:
        resp.encoding = resp.apparent_encoding or "utf-8"
    return resp.text, str(resp.url)


def make_campaign_item(
    *,
    source: str,
    source_label: str,
    title: str,
    description: str,
    url: str,
    merchant_index: list[dict[str, Any]],
    today: date,
    default_payments: list[str],
    default_benefit: str = "特典あり",
    default_entry_required: bool = True,
    default_entry_label: str = "要確認",
    launch_app_id: str | None = None,
    action_label: str | None = None,
    from_official: bool = True,
    is_fallback: bool = False,
    force_all_merchants: bool = False,
) -> dict[str, Any] | None:
    title, desc = split_title_and_meta(title, description)
    if len(title) < 6 or NOISE_TITLE_RE.match(title):
        return None
    if not is_fallback and NOISE_CONTAINS_RE.search(title):
        return None
    # ブログ記事見出しに「終了」バッジが付いているものは除外
    if not is_fallback and re.search(r"(?:^|\s)終了(?:\s|$)", title):
        return None

    if len(title) > 76:
        title = title[:74].rstrip(" ・-–|｜") + "…"
    if len(desc) > 120:
        desc = desc[:118].rstrip(" ・-–、。") + "…"
    if not desc:
        desc = "最新の適用条件・対象店舗は公式ページでご確認ください。"

    if not is_valid_url(url) or "/closed/" in url.lower():
        return None

    # 個別案件（フォールバック以外）では一覧トップURL自体を除外
    if not is_fallback and is_list_index_url(url):
        return None

    combined = f"{title} {desc}"

    # 街の店舗決済と無関係な純デジタル/旅行/EC特集は除外
    if not is_fallback and NON_STREET_RE.search(f"{combined} {url}"):
        return None

    payments = detect_payment_methods(combined, default_payments)
    if from_official:
        for dp in default_payments:
            if dp not in payments:
                payments.insert(0, dp)
    if is_irrelevant_to_user(combined, payments, from_official):
        return None

    start_date, end_date = extract_dates(combined, today)
    if end_date:
        try:
            if date.fromisoformat(end_date) < today:
                return None
        except ValueError:
            end_date = None

    # URLスラッグ（例: /cp_7/skylark_261201_8023/）も店舗照合に活用
    parsed_url = urlparse(url)
    url_slug_hint = re.sub(r"[/_\-\d]+", " ", parsed_url.path)
    merchant_ids, categories = match_merchants(f"{combined} {url_slug_hint}", merchant_index)
    all_merchants = force_all_merchants or (len(merchant_ids) == 0 and not SKU_OR_COND_RE.search(combined))

    benefit = extract_benefit(combined, default_benefit)
    req_entry, entry_label = extract_entry_info(combined, default_entry_required, default_entry_label)

    # url_type / bonus_rate / scope / guide_steps
    if is_fallback:
        url_type = "app_only" if (launch_app_id and ("vcoupon" in source or "jumbo" in source)) else "list"
    elif is_list_index_url(url):
        url_type = "list"
    else:
        url_type = "direct"

    bonus_rate = extract_bonus_rate(combined, is_fallback=is_fallback)
    scope = classify_scope(merchant_ids, categories, combined, is_fallback, force_all_merchants)
    guide_steps = build_guide_steps(
        source_label=action_label.replace("で開く", "") if action_label and "で開く" in action_label else source_label,
        requires_entry=req_entry,
        entry_label=entry_label,
        launch_app_id=launch_app_id,
        url_type=url_type,
        scope=scope,
    )

    item: dict[str, Any] = {
        "id": make_id(source, title, url),
        "source": source,
        "source_label": source_label,
        "title": title,
        "benefit_summary": benefit,
        "description": desc,
        "merchant_ids": merchant_ids,
        "categories": categories,
        "payment_methods": payments,
        "all_merchants": all_merchants,
        "requires_entry": req_entry,
        "entry_label": entry_label,
        "start_date": start_date,
        "end_date": end_date,
        "url": url,
        "url_type": url_type,
        "bonus_rate": bonus_rate,
        "scope": scope,
        "guide_steps": guide_steps,
        "is_fallback": is_fallback,
    }
    if launch_app_id:
        item["launch_app_id"] = launch_app_id
        item["action_label"] = action_label or "アプリで開く"
    return item


def extract_campaign_cards_smart(
    html: str,
    base_url: str,
    *,
    source: str,
    source_label: str,
    merchant_index: list[dict[str, Any]],
    today: date,
    default_payments: list[str],
    allowed_domains: tuple[str, ...] = (),
    href_pattern: str = "",
    require_keywords: tuple[str, ...] = (),
    default_benefit: str = "特典あり",
    default_entry_required: bool = True,
    default_entry_label: str = "要確認",
    launch_app_id: str | None = None,
    action_label: str | None = None,
    from_official: bool = True,
    limit: int = MAX_PER_SOURCE,
) -> list[dict[str, Any]]:
    soup = BeautifulSoup(html, "html.parser")
    for tag in soup(["script", "style", "noscript", "header", "footer", "nav"]):
        tag.decompose()

    href_re = re.compile(href_pattern, re.IGNORECASE) if href_pattern else None
    results: list[dict[str, Any]] = []
    seen_titles: set[str] = set()
    seen_urls: set[str] = set()

    def try_add(raw_title: str, raw_desc: str, raw_href: str) -> bool:
        if not raw_href or raw_href.startswith(("#", "javascript:", "mailto:", "tel:")):
            return False
        full_url = urljoin(base_url, raw_href.strip())
        if not is_valid_url(full_url):
            return False
        if allowed_domains and not domain_allowed(full_url, allowed_domains):
            return False
        if href_re and not href_re.search(full_url):
            return False
        if is_list_index_url(full_url):
            return False

        title_clean = clean_text(raw_title)
        desc_clean = clean_text(raw_desc)
        if len(title_clean) < 7 or len(title_clean) > 180:
            return False
        if require_keywords:
            hay = f"{title_clean} {desc_clean}".lower()
            if not any(k in hay for k in require_keywords):
                return False

        item = make_campaign_item(
            source=source,
            source_label=source_label,
            title=title_clean,
            description=desc_clean,
            url=full_url,
            merchant_index=merchant_index,
            today=today,
            default_payments=default_payments,
            default_benefit=default_benefit,
            default_entry_required=default_entry_required,
            default_entry_label=default_entry_label,
            launch_app_id=launch_app_id,
            action_label=action_label,
            from_official=from_official,
        )
        if not item:
            return False

        nt = normalize_for_match(item["title"])
        if nt in seen_titles or full_url in seen_urls:
            return False
        seen_titles.add(nt)
        seen_urls.add(full_url)
        results.append(item)
        return True

    # Pass 1: カードコンテナ単位でタイトル・本文・最適詳細リンクを精度良く取得
    containers = soup.select(
        "article, li, [class*='campaign' i], [class*='cpn' i], [class*='coupon' i], [class*='card' i]"
    )
    for node in containers:
        if len(results) >= limit:
            break
        anchors = node.find_all("a", href=True)
        if not anchors:
            continue
        # パンくず・一覧リンクを避けて個別詳細URLを持つ最適アンカーを選ぶ
        best_anchor = None
        for cand_a in anchors:
            cand_href = cand_a.get("href", "").strip()
            if not cand_href or cand_href.startswith(("#", "javascript:", "mailto:", "tel:")):
                continue
            cand_full = urljoin(base_url, cand_href)
            if not is_valid_url(cand_full) or is_list_index_url(cand_full):
                continue
            if allowed_domains and not domain_allowed(cand_full, allowed_domains):
                continue
            if href_re and not href_re.search(cand_full):
                continue
            best_anchor = cand_a
            break
        if not best_anchor:
            continue
        heading = node.find(["h2", "h3", "h4", "p", "strong"], class_=re.compile("title|name|head|ttl", re.I))
        if heading is None:
            heading = node.find(["h2", "h3", "h4"])
        raw_title = heading.get_text(" ", strip=True) if heading else best_anchor.get_text(" ", strip=True)
        if len(clean_text(raw_title)) < 7:
            img = node.find("img", alt=True)
            if img and img.get("alt"):
                raw_title = img["alt"]
        full_text = clean_text(node.get_text(" ", strip=True))
        if len(full_text) > 450:
            # 親リスト全体などの巨大コンテナはスキップ
            continue
        desc = full_text.replace(clean_text(raw_title), "").strip(" ・|｜")
        try_add(raw_title, desc, best_anchor["href"])

    # Pass 2: 不足分は <a> 要素ベースで補完
    if len(results) < limit:
        for a in soup.find_all("a", href=True):
            if len(results) >= limit:
                break
            raw_title = a.get_text(" ", strip=True)
            if len(clean_text(raw_title)) < 7:
                img = a.find("img", alt=True)
                if img and img.get("alt"):
                    raw_title = img["alt"]
            parent = a.find_parent(["li", "article", "section", "div"])
            desc = ""
            if parent:
                pt = clean_text(parent.get_text(" ", strip=True))
                if 0 < len(pt) <= 360 and pt != clean_text(raw_title):
                    desc = pt.replace(clean_text(raw_title), "").strip(" ・|｜")
            try_add(raw_title, desc, a["href"])

    return results


def extract_blog_items(
    html: str,
    page_url: str,
    *,
    source: str,
    source_label: str,
    merchant_index: list[dict[str, Any]],
    today: date,
    default_payments: list[str],
    limit: int = 5,
) -> list[dict[str, Any]]:
    soup = BeautifulSoup(html, "html.parser")
    for tag in soup(["script", "style", "noscript", "header", "footer", "nav", "aside"]):
        tag.decompose()

    main = (
        soup.select_one(".entry-content")
        or soup.select_one("article")
        or soup.find("main")
        or soup.body
        or soup
    )
    results: list[dict[str, Any]] = []
    seen_titles: set[str] = set()

    for node in main.find_all(["h2", "h3", "h4", "li"]):
        if len(results) >= limit:
            break
        raw_title = clean_text(node.get_text(" ", strip=True))
        if len(raw_title) < 10 or len(raw_title) > 120:
            continue
        if re.match(r"^(目次|まとめ|関連記事|プロフィール|おすすめ記事|コメント|あわせて読みたい)", raw_title):
            continue

        desc = ""
        link_url = page_url
        official_link_url = ""
        if node.name in {"h2", "h3", "h4"}:
            parts: list[str] = []
            for sib in node.find_all_next(["p", "li", "h2", "h3", "h4"], limit=4):
                if sib.name in {"h2", "h3", "h4"}:
                    break
                st = clean_text(sib.get_text(" ", strip=True))
                if st:
                    parts.append(st)
                for a in sib.find_all("a", href=True):
                    cand = urljoin(page_url, a["href"].strip())
                    if not is_valid_url(cand) or is_list_index_url(cand):
                        continue
                    if not official_link_url and domain_allowed(cand, OFFICIAL_CAMPAIGN_DOMAINS):
                        official_link_url = cand
                    elif link_url == page_url:
                        link_url = cand
            desc = " ".join(parts)[:200]
        else:
            for a in node.find_all("a", href=True):
                cand = urljoin(page_url, a["href"].strip())
                if not is_valid_url(cand) or is_list_index_url(cand):
                    continue
                if not official_link_url and domain_allowed(cand, OFFICIAL_CAMPAIGN_DOMAINS):
                    official_link_url = cand
                elif link_url == page_url:
                    link_url = cand

        if official_link_url:
            link_url = official_link_url

        hay = f"{raw_title} {desc}".lower()
        if not any(k in hay for k in BLOG_TARGET_KEYWORDS):
            continue

        item = make_campaign_item(
            source=source,
            source_label=source_label,
            title=raw_title,
            description=desc,
            url=link_url,
            merchant_index=merchant_index,
            today=today,
            default_payments=default_payments,
            default_benefit="まとめ情報",
            default_entry_required=True,
            default_entry_label="要確認",
            from_official=False,
        )
        if not item:
            continue
        nt = normalize_for_match(item["title"])
        if nt in seen_titles:
            continue
        seen_titles.add(nt)
        results.append(item)

    return results


def fetch_with_fallback_pw(
    session: requests.Session,
    pw: PlaywrightFetcher,
    url: str,
    extractor,
    prefer_playwright: bool = False,
) -> tuple[list[dict[str, Any]], str]:
    """requests / Playwright を適切に使い分けて (items, mode_used) を返す"""
    last_err: Exception | None = None

    if not prefer_playwright:
        try:
            html, final_url = fetch_html_requests(session, url)
            items = extractor(html, final_url)
            if items:
                return items, "requests"
        except Exception as exc:
            last_err = exc

    if pw.available:
        try:
            html, final_url = pw.get_html(url)
            items = extractor(html, final_url)
            if items:
                return items, "playwright"
            if prefer_playwright:
                return [], "playwright"
        except Exception as exc:
            last_err = exc

    if prefer_playwright:
        try:
            html, final_url = fetch_html_requests(session, url)
            items = extractor(html, final_url)
            return items, "requests"
        except Exception as exc:
            last_err = exc

    if last_err is not None:
        raise last_err
    return [], "playwright" if prefer_playwright else "requests"


# --- 個別ソース取得関数 ---

def run_smbc_vcoupon(session, pw, mi, today):
    url = "https://www.smbc-card.com/camp/vcoupon/index.jsp"
    return fetch_with_fallback_pw(
        session,
        pw,
        url,
        lambda html, base: extract_campaign_cards_smart(
            html,
            base,
            source="smbc_vcoupon",
            source_label="Vクーポン",
            merchant_index=mi,
            today=today,
            default_payments=["olive_credit", "vpoint"],
            allowed_domains=("smbc-card.com", "smbc.co.jp"),
            href_pattern=r"/(camp|mem|vcoupon|personal)/[^/?#]+",
            require_keywords=("クーポン", "ポイント", "還元", "キャンペーン", "%", "vポイント", "タッチ"),
            default_benefit="Vクーポン還元",
            default_entry_required=True,
            default_entry_label="要クーポンセット",
            launch_app_id="vpass",
            action_label="Vpassで開く",
            limit=6,
        ),
        prefer_playwright=True,
    )


def run_vpoint_tsite(session, pw, mi, today):
    url = "https://cpn.tsite.jp/list/all"
    return fetch_with_fallback_pw(
        session,
        pw,
        url,
        lambda html, base: extract_campaign_cards_smart(
            html,
            base,
            source="vpoint_tsite",
            source_label="Vポイント",
            merchant_index=mi,
            today=today,
            default_payments=["vpoint"],
            allowed_domains=("tsite.jp", "vpoint.jp", "ccc.co.jp"),
            href_pattern=r"/(detail|offer|cpn|campaign)/[^/?#]+",
            require_keywords=("ポイント", "キャンペーン", "倍", "還元", "抽選", "プレゼント", "ウエルシア", "vポイント", "%"),
            default_benefit="ポイント特典",
            default_entry_required=True,
            default_entry_label="要エントリー",
            limit=6,
        ),
        prefer_playwright=True,
    )


def run_paypay_event(session, pw, mi, today):
    url = "https://paypay.ne.jp/event/"
    return fetch_with_fallback_pw(
        session,
        pw,
        url,
        lambda html, base: extract_campaign_cards_smart(
            html,
            base,
            source="paypay",
            source_label="PayPay",
            merchant_index=mi,
            today=today,
            default_payments=["paypay"],
            allowed_domains=("paypay.ne.jp",),
            href_pattern=r"/event/[a-z0-9\-_/]+",
            require_keywords=("paypay", "クーポン", "還元", "戻ってくる", "キャンペーン", "対象", "抽選", "%", "ポイント"),
            default_benefit="クーポン・還元",
            default_entry_required=True,
            default_entry_label="要クーポン獲得",
            launch_app_id="paypay",
            action_label="PayPayで開く",
            limit=6,
        ),
        prefer_playwright=True,
    )


def run_paypay_jumbo(session, pw, mi, today):
    url = "https://paypay.ne.jp/event/jumbo-coupon/"
    return fetch_with_fallback_pw(
        session,
        pw,
        url,
        lambda html, base: extract_campaign_cards_smart(
            html,
            base,
            source="paypay",
            source_label="PayPay",
            merchant_index=mi,
            today=today,
            default_payments=["paypay"],
            allowed_domains=("paypay.ne.jp",),
            href_pattern=r"/(event|guide/coupon)",
            require_keywords=("paypay", "クーポン", "還元", "戻ってくる", "対象", "最大", "%"),
            default_benefit="クーポン還元",
            default_entry_required=True,
            default_entry_label="要クーポン獲得",
            launch_app_id="paypay",
            action_label="PayPayで開く",
            limit=4,
        ),
        prefer_playwright=True,
    )


def run_rakuten_card(session, pw, mi, today):
    url = "https://www.rakuten-card.co.jp/campaign/"
    return fetch_with_fallback_pw(
        session,
        pw,
        url,
        lambda html, base: extract_campaign_cards_smart(
            html,
            base,
            source="rakuten_card",
            source_label="楽天カード",
            merchant_index=mi,
            today=today,
            default_payments=["rakuten_card"],
            allowed_domains=("rakuten-card.co.jp",),
            href_pattern=r"/campaign/[^/?#]+",
            require_keywords=("ポイント", "還元", "キャンペーン", "倍", "進呈", "抽選", "クーポン", "街"),
            default_benefit="ポイント特典",
            default_entry_required=True,
            default_entry_label="要エントリー",
            limit=6,
        ),
        prefer_playwright=True,
    )


def run_rakuten_pay(session, pw, mi, today):
    url = "https://pay.rakuten.co.jp/campaign/"
    return fetch_with_fallback_pw(
        session,
        pw,
        url,
        lambda html, base: extract_campaign_cards_smart(
            html,
            base,
            source="rakuten_pay",
            source_label="楽天ペイ",
            merchant_index=mi,
            today=today,
            default_payments=["rakuten_pay", "rakuten_card"],
            allowed_domains=("rakuten.co.jp", "r10.to"),
            href_pattern=r"/campaign/",
            require_keywords=("ポイント", "還元", "キャンペーン", "倍", "進呈", "抽選", "クーポン", "楽天ペイ", "楽天キャッシュ", "%"),
            default_benefit="ポイント還元",
            default_entry_required=True,
            default_entry_label="要エントリー",
            launch_app_id="rakuten_pay",
            action_label="楽天ペイで開く",
            limit=6,
        ),
        prefer_playwright=True,
    )


def run_dpoint(session, pw, mi, today):
    url = "https://dpoint.docomo.ne.jp/campaign/index.html"
    return fetch_with_fallback_pw(
        session,
        pw,
        url,
        lambda html, base: extract_campaign_cards_smart(
            html,
            base,
            source="dpoint",
            source_label="dポイント",
            merchant_index=mi,
            today=today,
            default_payments=["dpoint"],
            allowed_domains=("docomo.ne.jp",),
            href_pattern=r"/(cp_|campaign|ct|content)",
            require_keywords=("ポイント", "キャンペーン", "倍", "還元", "抽選", "スタンプ", "プレゼント", "%"),
            default_benefit="ポイント特典",
            default_entry_required=True,
            default_entry_label="要エントリー",
            limit=6,
        ),
        prefer_playwright=False,
    )


def run_ponta(session, pw, mi, today):
    candidate_urls = (
        "https://www.ponta.jp/c/campaign/",
        "https://point.recruit.co.jp/point/?tab=campaign",
    )
    last_err: Exception | None = None
    last_mode = "playwright"
    for url in candidate_urls:
        try:
            items, mode = fetch_with_fallback_pw(
                session,
                pw,
                url,
                lambda html, base: extract_campaign_cards_smart(
                    html,
                    base,
                    source="ponta",
                    source_label="Ponta",
                    merchant_index=mi,
                    today=today,
                    default_payments=["ponta"],
                    allowed_domains=("recruit.co.jp", "ponta.jp"),
                    href_pattern=r"/(campaign|c/campaign|ponta|cp)/[^/?#]+",
                    require_keywords=("ponta", "ポンタ", "ポイント", "キャンペーン", "倍", "抽選", "ローソン", "プレゼント", "%"),
                    default_benefit="ポイント特典",
                    default_entry_required=True,
                    default_entry_label="要エントリー",
                    limit=6,
                ),
                prefer_playwright=True,
            )
            last_mode = mode
            if items:
                return items, mode
        except Exception as exc:
            last_err = exc
    if last_err is not None:
        raise last_err
    return [], last_mode


def run_paynomi(session, pw, mi, today):
    # 1. RSS フィードを requests で取得し feedparser へ渡す
    try:
        resp = session.get("https://paynomi.com/feed/", timeout=REQUEST_TIMEOUT, headers=HEADERS)
        if resp.ok and resp.content:
            feed = feedparser.parse(resp.content)
            items: list[dict[str, Any]] = []
            for entry in getattr(feed, "entries", [])[:20]:
                title = clean_text(getattr(entry, "title", ""))
                link = getattr(entry, "link", "")
                raw_summary = getattr(entry, "summary", "") or ""
                summary = BeautifulSoup(raw_summary, "html.parser").get_text(" ", strip=True)
                hay = f"{title} {summary}".lower()
                if not any(k in hay for k in BLOG_TARGET_KEYWORDS):
                    continue
                item = make_campaign_item(
                    source="paynomi",
                    source_label="ペイのみ",
                    title=title,
                    description=summary,
                    url=link,
                    merchant_index=mi,
                    today=today,
                    default_payments=[],
                    default_benefit="横断まとめ",
                    default_entry_required=True,
                    default_entry_label="要確認",
                    from_official=False,
                )
                if item:
                    items.append(item)
                if len(items) >= 5:
                    break
            if items:
                return items, "rss"
    except Exception:
        pass

    # 2. RSS が空なら HTML の記事見出しを取得
    return fetch_with_fallback_pw(
        session,
        pw,
        "https://paynomi.com/",
        lambda html, base: extract_blog_items(
            html,
            base,
            source="paynomi",
            source_label="ペイのみ",
            merchant_index=mi,
            today=today,
            default_payments=[],
            limit=5,
        ),
        prefer_playwright=False,
    )


def run_beedash_rakuten(session, pw, mi, today):
    url = "https://bee-dash.com/blog-entry-18253.html"
    return fetch_with_fallback_pw(
        session,
        pw,
        url,
        lambda html, base: extract_blog_items(
            html,
            base,
            source="beedash_rakuten",
            source_label="楽天まとめ",
            merchant_index=mi,
            today=today,
            default_payments=["rakuten_card", "rakuten_pay", "rakuten_point"],
            limit=5,
        ),
        prefer_playwright=False,
    )


def run_dpinvest(session, pw, mi, today):
    url = "https://dp-invest.hateblo.jp/entry/2021/05/17/133745"
    return fetch_with_fallback_pw(
        session,
        pw,
        url,
        lambda html, base: extract_blog_items(
            html,
            base,
            source="dpinvest",
            source_label="ポイ活まとめ",
            merchant_index=mi,
            today=today,
            default_payments=[],
            limit=5,
        ),
        prefer_playwright=False,
    )


# --- 公式常設フォールバック枠（それでも 0 件だったサービスのみ補完） ---

def build_official_fallbacks(merchant_index: list[dict[str, Any]], today: date) -> dict[str, dict[str, Any]]:
    defs = [
        dict(
            source="smbc_vcoupon",
            source_label="Vクーポン",
            title="Vクーポン 対象店舗の上乗せ還元を確認",
            description="セブン-イレブン・ローソン・飲食店等の対象クーポンをVpassアプリで事前セットすると通常還元に上乗せ。",
            url="https://www.smbc-card.com/camp/vcoupon/index.jsp",
            default_payments=["olive_credit", "vpoint"],
            default_benefit="常設・要セット",
            default_entry_required=True,
            default_entry_label="要クーポンセット",
            launch_app_id="vpass",
            action_label="Vpassで開く",
            explicit_merchant_ids=[
                "seven_eleven", "lawson", "mcdonalds", "saizeriya", "skylark",
                "doutor", "sukiya", "hamazushi", "mos_burger", "ministop",
            ],
        ),
        dict(
            source="vpoint_tsite",
            source_label="Vポイント",
            title="Vポイント 開催中キャンペーン一覧",
            description="ウエルシアや提携チェーン向けのエントリー制ボーナスポイント企画を公式一覧で随時チェック。",
            url="https://cpn.tsite.jp/list/all",
            default_payments=["vpoint"],
            default_benefit="一覧確認",
            default_entry_required=True,
            default_entry_label="要エントリー確認",
            launch_app_id="vpoint",
            action_label="Vポイントで開く",
            force_all_merchants=True,
        ),
        dict(
            source="paypay",
            source_label="PayPay",
            title="PayPayクーポン 対象ストア・個人店を確認",
            description="ドラッグストア・飲食店・個人店向けのPayPayクーポンが週替わり・月替わりで更新中。決済前に獲得必須。",
            url="https://paypay.ne.jp/event/jumbo-coupon/",
            default_payments=["paypay"],
            default_benefit="クーポン対象",
            default_entry_required=True,
            default_entry_label="要クーポン獲得",
            launch_app_id="paypay",
            action_label="PayPayで開く",
            force_all_merchants=True,
        ),
        dict(
            source="rakuten_card",
            source_label="楽天カード",
            title="楽天カード 街の利用向けキャンペーン一覧",
            description="楽天カードでの街の決済に適用できるエントリー型キャンペーンを公式ページで一括確認。",
            url="https://www.rakuten-card.co.jp/campaign/",
            default_payments=["rakuten_card"],
            default_benefit="一覧確認",
            default_entry_required=True,
            default_entry_label="要エントリー確認",
            force_all_merchants=True,
        ),
        dict(
            source="rakuten_pay",
            source_label="楽天ペイ",
            title="楽天ペイ 超トク還元・ポイント二重取り",
            description="楽天キャッシュ払いとポイントカード提示を組み合わせる定番企画。ファミリーマート・吉野家等で有効。",
            url="https://pay.rakuten.co.jp/campaign/chotoku-kangen/",
            default_payments=["rakuten_pay", "rakuten_card"],
            default_benefit="最大1.5%還元",
            default_entry_required=True,
            default_entry_label="要エントリー確認",
            launch_app_id="rakuten_pay",
            action_label="楽天ペイで開く",
            force_all_merchants=True,
        ),
        dict(
            source="dpoint",
            source_label="dポイント",
            title="dポイントクラブ 開催中キャンペーン一覧",
            description="ローソン・ファミリーマート・すかいらーく・ドトール・マツキヨ等の提示特典を公式一覧で確認。",
            url="https://dpoint.docomo.ne.jp/campaign/index.html",
            default_payments=["dpoint"],
            default_benefit="一覧確認",
            default_entry_required=True,
            default_entry_label="要エントリー確認",
            launch_app_id="dpoint",
            action_label="dポイントで開く",
            force_all_merchants=True,
        ),
        dict(
            source="ponta",
            source_label="Ponta",
            title="Ponta 開催中キャンペーン一覧",
            description="ローソンやはま寿司などPonta提携先向けのポイント倍付け・抽選キャンペーンを確認。",
            url="https://www.ponta.jp/c/campaign/",
            default_payments=["ponta"],
            default_benefit="一覧確認",
            default_entry_required=True,
            default_entry_label="要エントリー確認",
            launch_app_id="ponta",
            action_label="Pontaで開く",
            force_all_merchants=True,
        ),
    ]
    out: dict[str, dict[str, Any]] = {}
    for d in defs:
        explicit_ids = d.pop("explicit_merchant_ids", None)
        item = make_campaign_item(
            merchant_index=merchant_index,
            today=today,
            from_official=True,
            is_fallback=True,
            **d,
        )
        if item:
            if explicit_ids:
                item["merchant_ids"] = explicit_ids
                item["all_merchants"] = False
            if d.get("force_all_merchants"):
                item["all_merchants"] = True
            out[d["source"]] = item
    return out


def main() -> int:
    parser = argparse.ArgumentParser(description="Prism campaigns fetcher (Playwright + Legacy TLS, no AI/LLM)")
    parser.add_argument("--force", action="store_true", help="差分がなくても updated_at を書き換える")
    args = parser.parse_args()

    now_jst = datetime.now(JST)
    today = now_jst.date()
    rules = load_rules()
    merchant_index = build_merchant_index(rules)

    session = requests.Session()
    session.mount("https://dpoint.docomo.ne.jp", LegacyTLSAdapter())

    tasks = [
        ("dpoint", "https://dpoint.docomo.ne.jp/campaign/index.html", run_dpoint),
        ("paypay_event", "https://paypay.ne.jp/event/", run_paypay_event),
        ("paypay_jumbo", "https://paypay.ne.jp/event/jumbo-coupon/", run_paypay_jumbo),
        ("smbc_vcoupon", "https://www.smbc-card.com/camp/vcoupon/index.jsp", run_smbc_vcoupon),
        ("vpoint_tsite", "https://cpn.tsite.jp/list/all", run_vpoint_tsite),
        ("ponta", "https://point.recruit.co.jp/point/?tab=campaign", run_ponta),
        ("rakuten_card", "https://www.rakuten-card.co.jp/campaign/", run_rakuten_card),
        ("rakuten_pay", "https://pay.rakuten.co.jp/campaign/", run_rakuten_pay),
        ("paynomi", "https://paynomi.com/", run_paynomi),
        ("beedash_rakuten", "https://bee-dash.com/blog-entry-18253.html", run_beedash_rakuten),
        ("dpinvest", "https://dp-invest.hateblo.jp/entry/2021/05/17/133745", run_dpinvest),
    ]

    collected: list[dict[str, Any]] = []
    source_stats: list[dict[str, Any]] = []
    seen_titles: set[str] = set()
    seen_urls: set[str] = set()
    active_sources: set[str] = set()

    print(f"[Prism fetch_campaigns] 開始: {now_jst.isoformat(timespec='seconds')}")
    print("-" * 76)

    with PlaywrightFetcher() as pw:
        if pw.available:
            print("  [INFO ] Playwright Chromium 起動成功（単一インスタンスで使い回し）")
        else:
            print(f"  [WARN ] Playwright 利用不可: {pw.init_error}")

        for key, target_url, fn in tasks:
            try:
                items, mode = fn(session, pw, merchant_index, today)
                added = 0
                for item in items:
                    nt = normalize_for_match(item["title"])
                    u = item["url"]
                    if nt in seen_titles or u in seen_urls:
                        continue
                    seen_titles.add(nt)
                    seen_urls.add(u)
                    collected.append(item)
                    active_sources.add(item["source"])
                    added += 1
                status = "ok" if added > 0 else "empty"
                source_stats.append(
                    {
                        "id": key,
                        "url": target_url,
                        "mode": mode,
                        "status": status,
                        "fetched": len(items),
                        "added": added,
                        "error": None,
                    }
                )
                print(f"  [{status.upper():5}] {key:16} ({mode:10}) fetched={len(items):2} added={added:2}")
            except Exception as exc:
                err_msg = f"{type(exc).__name__}: {exc}"
                source_stats.append(
                    {
                        "id": key,
                        "url": target_url,
                        "mode": "error",
                        "status": "error",
                        "fetched": 0,
                        "added": 0,
                        "error": err_msg[:200],
                    }
                )
                print(f"  [ERROR] {key:16} {err_msg[:90]}")

    # それでも 0 件の主要サービスのみ公式常設フォールバック補完
    fallbacks = build_official_fallbacks(merchant_index, today)
    fallback_added = 0
    for src_id, fb_item in fallbacks.items():
        if src_id not in active_sources:
            collected.append(fb_item)
            fallback_added += 1
            print(f"  [FALLBACK] {src_id:13} 公式常設枠を補完")

    collected.sort(
        key=lambda x: (
            1 if x.get("is_fallback") else 0,
            0 if x.get("merchant_ids") else 1,
            0 if x.get("end_date") else 1,
            x.get("end_date") or "9999-12-31",
            x.get("source", ""),
        )
    )

    if not args.force and OUTPUT_PATH.exists():
        try:
            prev = json.loads(OUTPUT_PATH.read_text(encoding="utf-8"))
            if not prev.get("is_sample") and prev.get("campaigns") == collected:
                print("-" * 76)
                print(f"[Prism fetch_campaigns] 差分なしのため既存ファイルを維持 ({len(collected)} 件)")
                return 0
        except Exception:
            pass

    iso_now = now_jst.isoformat(timespec="seconds")
    payload: dict[str, Any] = {
        "schema_version": 1,
        "updated_at": iso_now,
        "updatedAt": iso_now,
        "is_sample": False,
        "source_stats": source_stats,
        "campaigns": collected,
    }

    OUTPUT_PATH.parent.mkdir(parents=True, exist_ok=True)
    OUTPUT_PATH.write_text(json.dumps(payload, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")

    print("-" * 76)
    print(
        f"[Prism fetch_campaigns] 完了: 合計 {len(collected)} 件 "
        f"(実取得 {len(collected) - fallback_added} 件 / フォールバック {fallback_added} 件) -> {OUTPUT_PATH}"
    )
    return 0


if __name__ == "__main__":
    sys.exit(main())
