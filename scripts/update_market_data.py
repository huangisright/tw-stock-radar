#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
台股獲利最大化個人入口 v3.0 — 雲端公開市場雷達資料更新腳本
100% Python 標準庫實作（免任何第三方套件、免任何 API Key）
雲端零個資規範：本腳本僅抓取公開市場指數、財報、月營收、內部人申報與代表性標的指標，不含任何個人部位資料。
"""

import concurrent.futures
import datetime
import json
import math
import os
import ssl
import sys
import time
import urllib.error
import urllib.parse
import urllib.request

# 台灣時區 (UTC+8)
TW_TZ = datetime.timezone(datetime.timedelta(hours=8))

# 建立相容性 SSL Context（處理部分政府公開資料端點憑證鏈差異）
SSL_CTX = ssl.create_default_context()
SSL_CTX.check_hostname = False
SSL_CTX.verify_mode = ssl.CERT_NONE

HEADERS = {
    "User-Agent": (
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) "
        "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36"
    ),
    "Accept": "application/json, text/plain, */*",
}

# 公開市場代表性標的池（涵蓋市值型/高息型/美債/主動型 ETF 與各產業龍頭權值股，絕不含任何個人股數或成本）
PUBLIC_BENCHMARK_UNIVERSE = [
    # 代表性 ETF
    "0050", "0056", "00878", "00919", "00929", "00679B", "00687B", "00981A",
    # 半導體與 AI 核心權值
    "2330", "2454", "2317", "2308", "2382", "3711", "2303", "3034", "2379",
    "3231", "6669", "3017", "2345",
    # 記憶體、網通與電子通路
    "2408", "2344", "3702", "4906", "2324",
    # 電信、食品零售與民生防禦
    "2412", "3045", "4904", "1216", "2912",
    # 金融控股與傳產景氣指標
    "2881", "2882", "2884", "2886", "2891", "2892", "2002", "1301", "2603",
]


def fetch_json(url: str, timeout: int = 20, retries: int = 2):
    """使用標準庫 urllib 抓取 JSON，具備自動重試機制。"""
    last_err = None
    for attempt in range(retries + 1):
        try:
            req = urllib.request.Request(url, headers=HEADERS)
            with urllib.request.urlopen(req, timeout=timeout, context=SSL_CTX) as resp:
                raw = resp.read()
                text = raw.decode("utf-8", errors="replace").strip()
                if not text:
                    return None
                return json.loads(text)
        except Exception as exc:
            last_err = exc
            if attempt < retries:
                time.sleep(0.8 * (attempt + 1))
    print(f"[WARN] 無法取得 {url}: {last_err}", file=sys.stderr)
    return None


def to_float(val, default=None):
    """安全轉換數值（自動過濾逗號、空白、--、空字串）。"""
    if val is None:
        return default
    if isinstance(val, (int, float)):
        if math.isnan(val) or math.isinf(val):
            return default
        return float(val)
    s = str(val).strip().replace(",", "").replace("%", "").replace("+", "")
    if s in ("", "-", "--", "---", "N/A", "null", "None", "X"):
        return default
    try:
        v = float(s)
        if math.isnan(v) or math.isinf(v):
            return default
        return v
    except ValueError:
        return default


def roc_to_iso(roc_str: str) -> str:
    """將民國日期如 '1151204' 或 '11510' 轉為易讀格式。"""
    if not roc_str:
        return ""
    s = str(roc_str).strip().replace("/", "").replace("-", "")
    if len(s) == 7 and s.isdigit():
        y = int(s[:3]) + 1911
        return f"{y}-{s[3:5]}-{s[5:7]}"
    if len(s) == 5 and s.isdigit():
        y = int(s[:3]) + 1911
        return f"{y}-{s[3:5]}"
    return str(roc_str).strip()


def fetch_all_quotes():
    """抓取上市 (TWSE) 與上櫃 (TPEx) 全市場最新收盤行情。"""
    quotes = {}
    twse_data = fetch_json("https://openapi.twse.com.tw/v1/exchangeReport/STOCK_DAY_ALL") or []
    for row in twse_data:
        code = str(row.get("Code", "")).strip()
        if not code:
            continue
        close = to_float(row.get("ClosingPrice"))
        chg = to_float(row.get("Change"), 0.0)
        vol_shares = to_float(row.get("TradeVolume"), 0.0) or 0.0
        prev = (close - chg) if (close is not None and chg is not None) else None
        chg_pct = round((chg / prev) * 100, 2) if (prev and prev > 0) else 0.0
        quotes[code] = {
            "code": code,
            "name": str(row.get("Name", "")).strip(),
            "market": "TWSE",
            "date": roc_to_iso(row.get("Date", "")),
            "close": close,
            "change": chg,
            "change_pct": chg_pct,
            "volume_lots": int(round(vol_shares / 1000.0)),
        }

    tpex_data = fetch_json("https://www.tpex.org.tw/openapi/v1/tpex_mainboard_quotes") or []
    for row in tpex_data:
        code = str(row.get("SecuritiesCompanyCode", "")).strip()
        if not code or code in quotes:
            continue
        close = to_float(row.get("Close"))
        chg = to_float(row.get("Change"), 0.0)
        vol_shares = to_float(row.get("TradingShares"), 0.0) or 0.0
        prev = (close - chg) if (close is not None and chg is not None) else None
        chg_pct = round((chg / prev) * 100, 2) if (prev and prev > 0) else 0.0
        quotes[code] = {
            "code": code,
            "name": str(row.get("CompanyName", "")).strip(),
            "market": "TPEx",
            "date": roc_to_iso(row.get("Date", "")),
            "close": close,
            "change": chg,
            "change_pct": chg_pct,
            "volume_lots": int(round(vol_shares / 1000.0)),
        }

    print(f"[INFO] 全市場收盤報價載入完成：共 {len(quotes)} 檔")
    return quotes


def fetch_financials_and_revenues(quotes: dict):
    """
    抓取全市場 1,900+ 檔上市櫃財報（EPS、營益率）與月營收，
    篩出「單月 YoY 大幅超越累計 YoY」且獲利穩健之邊際加速飆股榜（排除建材營造一次性交屋假象）。
    """
    income_map = {}
    income_endpoints = [
        ("TWSE", "https://openapi.twse.com.tw/v1/opendata/t187ap06_L_ci"),
        ("TWSE", "https://openapi.twse.com.tw/v1/opendata/t187ap06_L_fh"),
        ("TWSE", "https://openapi.twse.com.tw/v1/opendata/t187ap06_L_basi"),
        ("TWSE", "https://openapi.twse.com.tw/v1/opendata/t187ap06_L_bd"),
        ("TWSE", "https://openapi.twse.com.tw/v1/opendata/t187ap06_L_ins"),
        ("TWSE", "https://openapi.twse.com.tw/v1/opendata/t187ap06_L_mim"),
        ("TPEx", "https://www.tpex.org.tw/openapi/v1/mopsfin_t187ap06_O_ci"),
        ("TPEx", "https://www.tpex.org.tw/openapi/v1/mopsfin_t187ap06_O_basi"),
        ("TPEx", "https://www.tpex.org.tw/openapi/v1/mopsfin_t187ap06_O_bd"),
        ("TPEx", "https://www.tpex.org.tw/openapi/v1/mopsfin_t187ap06_O_fh"),
        ("TPEx", "https://www.tpex.org.tw/openapi/v1/mopsfin_t187ap06_O_ins"),
        ("TPEx", "https://www.tpex.org.tw/openapi/v1/mopsfin_t187ap06_O_mim"),
    ]

    for mkt, url in income_endpoints:
        rows = fetch_json(url, timeout=18, retries=1)
        if not isinstance(rows, list):
            continue
        for r in rows:
            code = str(r.get("公司代號") or r.get("SecuritiesCompanyCode") or "").strip()
            if not code:
                continue
            yr = str(r.get("年度") or r.get("Year") or "").strip()
            sn = str(r.get("季別") or r.get("Season") or "").strip()
            eps = to_float(r.get("基本每股盈餘（元）"))
            net_int = to_float(r.get("利息淨收益"), 0.0) or 0.0
            non_int = to_float(r.get("利息以外淨收益"), 0.0) or 0.0
            fh_rev = (net_int + non_int) if (net_int + non_int) > 0 else None
            rev = (
                to_float(r.get("營業收入"))
                or fh_rev
                or to_float(r.get("收益"))
                or to_float(r.get("淨收益"))
            )
            op_inc = (
                to_float(r.get("營業利益（損失）"))
                or to_float(r.get("繼續營業單位稅前淨利（淨損）"))
                or to_float(r.get("繼續營業單位稅前損益"))
                or to_float(r.get("稅前淨利（淨損）"))
            )
            op_margin = round((op_inc / rev) * 100, 2) if (rev and rev > 0 and op_inc is not None and abs(op_inc / rev) <= 1.0) else None
            yr_ad = (int(yr) + 1911) if yr.isdigit() else yr
            season_tag = f"{yr_ad}Q{sn}" if yr and sn else "最新季"
            income_map[code] = {
                "eps": eps,
                "op_margin": op_margin,
                "season": season_tag,
                "market": mkt,
            }

    rev_twse = fetch_json("https://openapi.twse.com.tw/v1/opendata/t187ap05_L") or []
    rev_tpex = fetch_json("https://www.tpex.org.tw/openapi/v1/mopsfin_t187ap05_O") or []

    all_rev_rows = [("TWSE", r) for r in rev_twse] + [("TPEx", r) for r in rev_tpex]
    rev_map = {}
    candidates = []
    excluded_construction = 0
    latest_rev_ym = ""

    construction_keywords = ("建材營造", "營建", "營造")
    oneoff_remark_keywords = ("交屋", "完工入帳", "處分不動產", "營建個案", "建案", "營建收入", "房地", "土地處分")

    for mkt, r in all_rev_rows:
        code = str(r.get("公司代號", "")).strip()
        if not code:
            continue
        name = str(r.get("公司名稱", "")).strip()
        industry = str(r.get("產業別", "")).strip()
        ym = roc_to_iso(r.get("資料年月", ""))
        if ym and ym > latest_rev_ym:
            latest_rev_ym = ym

        cur_rev_k = to_float(r.get("營業收入-當月營收"), 0.0) or 0.0  # 單位：千元
        mom = to_float(r.get("營業收入-上月比較增減(%)"))
        yoy = to_float(r.get("營業收入-去年同月增減(%)"))
        cum_yoy = to_float(r.get("累計營業收入-前期比較增減(%)"))
        remark = str(r.get("備註", "")).strip()

        fin = income_map.get(code, {})
        eps = fin.get("eps")
        op_margin = fin.get("op_margin")
        season_tag = fin.get("season", "Q3")

        rev_map[code] = {
            "name": name,
            "market": mkt,
            "industry": industry,
            "rev_ym": ym,
            "monthly_rev_yi": round(cur_rev_k / 100000.0, 2),  # 轉為億元
            "mom": round(mom, 2) if mom is not None else None,
            "yoy": round(yoy, 2) if yoy is not None else None,
            "cum_yoy": round(cum_yoy, 2) if cum_yoy is not None else None,
            "eps": eps,
            "op_margin": op_margin,
            "season": season_tag,
        }

        # 排除建材營造業與一次性交屋入帳假象
        is_construction = any(k in industry for k in construction_keywords) or code.startswith(("25", "55"))
        is_oneoff_delivery = any(k in remark for k in oneoff_remark_keywords)
        if is_construction or is_oneoff_delivery:
            excluded_construction += 1
            continue

        if yoy is None or cum_yoy is None:
            continue

        accel_gap = yoy - cum_yoy
        q_info = quotes.get(code, {})
        close_price = q_info.get("close")
        vol_lots = q_info.get("volume_lots", 0)

        # 邊際加速飆股精選條件：
        # 1. 單月 YoY >= 20% 且「單月 YoY 超越累計 YoY」幅度 >= 15 個百分點
        # 2. 排除極端低基期空殼股：當月營收 >= 1.2 億元 (120,000 千元) 且成交量 >= 300 張
        # 3. 本業真正賺錢：財報 EPS > 0 且 營業利益率 > 3%
        # 4. 排除單月暴衝 > 600% 但月減劇烈之異常一次性認列
        if (
            yoy >= 20.0
            and accel_gap >= 15.0
            and yoy <= 500.0
            and (mom is None or mom >= -18.0)
            and cur_rev_k >= 120000
            and vol_lots >= 300
            and eps is not None
            and eps > 0
            and op_margin is not None
            and op_margin >= 3.0
        ):
            # 綜合邊際加速評分：兼顧加速斜率、單月爆發力、營益率品質與月增動能
            score = (
                min(accel_gap, 120.0) * 0.48
                + min(yoy, 150.0) * 0.25
                + min(max(op_margin, 0.0), 40.0) * 0.45
                + min(max(mom or 0.0, -10.0), 50.0) * 0.20
            )
            candidates.append({
                "code": code,
                "name": q_info.get("name") or name,
                "market": mkt,
                "industry": industry or "一般產業",
                "close": close_price,
                "change_pct": q_info.get("change_pct", 0.0),
                "volume_lots": vol_lots,
                "rev_ym": ym,
                "monthly_rev_yi": round(cur_rev_k / 100000.0, 2),
                "monthly_yoy": round(yoy, 2),
                "cum_yoy": round(cum_yoy, 2),
                "accel_gap": round(accel_gap, 2),
                "mom": round(mom, 2) if mom is not None else 0.0,
                "eps": round(eps, 2),
                "op_margin": round(op_margin, 2),
                "season": season_tag,
                "accel_score": round(score, 1),
                "remark": remark if remark != "-" else "",
            })

    candidates.sort(key=lambda x: x["accel_score"], reverse=True)
    stats = {
        "total_revenue_companies": len(all_rev_rows),
        "total_income_companies": len(income_map),
        "excluded_construction_count": excluded_construction,
        "qualified_accel_count": len(candidates),
        "latest_rev_ym": latest_rev_ym,
    }
    print(
        f"[INFO] 財報與月營收掃描完成：營收 {len(all_rev_rows)} 檔 / 財報 {len(income_map)} 檔 / "
        f"排除營建交屋 {excluded_construction} 檔 / 邊際加速入選 {len(candidates)} 檔"
    )
    return candidates[:40], rev_map, income_map, stats


def fetch_insider_alerts(quotes: dict):
    """
    抓取證交所 t187ap12_L（大股東/董事申報轉讓）與 t187ap11_L（董監設質比例）建立內部人防雷警報。
    """
    transfers_raw = fetch_json("https://openapi.twse.com.tw/v1/opendata/t187ap12_L") or []
    transfers = []
    for r in transfers_raw:
        code = str(r.get("公司代號", "")).strip()
        if not code:
            continue
        name = str(r.get("公司名稱", "")).strip()
        role = str(r.get("申報人身分", "")).strip()
        declarant = str(r.get("姓名", "")).strip()
        method = str(r.get("預定轉讓方式及股數-轉讓方式", "")).strip()
        shares = to_float(r.get("預定轉讓方式及股數-轉讓股數"), 0.0) or 0.0
        cur_hold = to_float(r.get("目前持有股數-自有持股"), 0.0) or 0.0
        period = str(r.get("有效轉讓期間", "")).strip()
        report_date = roc_to_iso(r.get("出表日期", ""))

        q_info = quotes.get(code, {})
        close = q_info.get("close")
        est_val_wan = round((shares * close) / 10000.0, 1) if close else None
        transfer_ratio = round((shares / cur_hold) * 100, 2) if cur_hold > 0 else None

        if any(k in method for k in ("一般交易", "鉅額", "盤後定價")):
            risk_level = "high"
            risk_tag = "市場直接賣壓"
        elif "信託" in method:
            risk_level = "low"
            risk_tag = "信託規劃"
        elif "贈與" in method:
            risk_level = "low"
            risk_tag = "家族贈與"
        else:
            risk_level = "medium"
            risk_tag = "特定人轉讓"

        transfers.append({
            "report_date": report_date,
            "code": code,
            "name": q_info.get("name") or name,
            "role": role,
            "declarant": declarant,
            "method": method,
            "shares": int(shares),
            "lots": round(shares / 1000.0, 1),
            "current_shares": int(cur_hold),
            "transfer_pct_of_holding": transfer_ratio,
            "close": close,
            "est_value_wan": est_val_wan,
            "period": period,
            "risk_level": risk_level,
            "risk_tag": risk_tag,
        })

    # 依風險等級與預估金額排序
    risk_order = {"high": 0, "medium": 1, "low": 2}
    transfers.sort(key=lambda x: (risk_order.get(x["risk_level"], 3), -(x["est_value_wan"] or x["lots"])))

    # 聚合 t187ap11_L 董監設質比例（依公司代號彙整全體董監持股與設質股數）
    pledge_raw = fetch_json("https://openapi.twse.com.tw/v1/opendata/t187ap11_L") or []
    company_pledge = {}
    for r in pledge_raw:
        code = str(r.get("公司代號", "")).strip()
        if not code:
            continue
        name = str(r.get("公司名稱", "")).strip()
        ym = roc_to_iso(r.get("資料年月", ""))
        title = str(r.get("職稱", "")).strip()
        person = str(r.get("姓名", "")).strip()
        hold = to_float(r.get("目前持股"), 0.0) or 0.0
        pledged = to_float(r.get("設質股數"), 0.0) or 0.0
        rel_hold = to_float(r.get("內部人關係人目前持股合計"), 0.0) or 0.0
        rel_pledged = to_float(r.get("內部人關係人設質股數"), 0.0) or 0.0
        ind_pct = to_float(r.get("設質股數佔持股比例"), 0.0) or 0.0

        rec = company_pledge.setdefault(code, {
            "code": code,
            "name": quotes.get(code, {}).get("name") or name,
            "data_ym": ym,
            "board_hold_shares": 0.0,
            "board_pledge_shares": 0.0,
            "rel_hold_shares": 0.0,
            "rel_pledge_shares": 0.0,
            "max_insider_pct": 0.0,
            "max_insider_who": "",
        })
        rec["board_hold_shares"] += hold
        rec["board_pledge_shares"] += pledged
        rec["rel_hold_shares"] += rel_hold
        rec["rel_pledge_shares"] += rel_pledged
        if pledged >= 500_000 and ind_pct > rec["max_insider_pct"]:
            rec["max_insider_pct"] = round(ind_pct, 2)
            rec["max_insider_who"] = f"{title} {person}".strip()

    high_pledge_list = []
    pledge_lookup = {}

    for code, rec in company_pledge.items():
        total_hold = rec["board_hold_shares"]
        total_pledge = rec["board_pledge_shares"]
        board_pct = round((total_pledge / total_hold) * 100, 2) if total_hold > 0 else 0.0
        pledge_lots = int(round(total_pledge / 1000.0))

        if board_pct >= 10.0 or rec["max_insider_pct"] >= 50.0 or code in PUBLIC_BENCHMARK_UNIVERSE:
            pledge_lookup[code] = {
                "board_pledge_pct": board_pct,
                "pledge_lots": pledge_lots,
                "max_insider_pct": rec["max_insider_pct"],
                "max_insider_who": rec["max_insider_who"],
                "data_ym": rec["data_ym"],
            }

        if (board_pct >= 30.0 or rec["max_insider_pct"] >= 75.0) and pledge_lots >= 1000:
            q_info = quotes.get(code, {})
            high_pledge_list.append({
                "code": code,
                "name": rec["name"],
                "data_ym": rec["data_ym"],
                "board_pledge_pct": board_pct,
                "pledge_lots": pledge_lots,
                "board_hold_lots": int(round(total_hold / 1000.0)),
                "max_insider_pct": rec["max_insider_pct"],
                "max_insider_who": rec["max_insider_who"],
                "close": q_info.get("close"),
                "change_pct": q_info.get("change_pct", 0.0),
                "severity": "critical" if board_pct >= 50.0 else "warning",
            })

    high_pledge_list.sort(key=lambda x: (x["board_pledge_pct"], x["pledge_lots"]), reverse=True)
    print(
        f"[INFO] 內部人防雷掃描完成：申報轉讓 {len(transfers)} 筆 / "
        f"高設質警戒 {len(high_pledge_list)} 檔"
    )
    return transfers[:50], high_pledge_list[:40], pledge_lookup


def calc_rsi14(closes: list):
    """計算標準 Wilder 14 日 RSI。"""
    if len(closes) < 15:
        return None
    gains = []
    losses = []
    for i in range(1, 15):
        diff = closes[i] - closes[i - 1]
        gains.append(max(diff, 0.0))
        losses.append(max(-diff, 0.0))
    avg_gain = sum(gains) / 14.0
    avg_loss = sum(losses) / 14.0
    for i in range(15, len(closes)):
        diff = closes[i] - closes[i - 1]
        gain = max(diff, 0.0)
        loss = max(-diff, 0.0)
        avg_gain = (avg_gain * 13.0 + gain) / 14.0
        avg_loss = (avg_loss * 13.0 + loss) / 14.0
    if avg_loss == 0:
        return 100.0
    rs = avg_gain / avg_loss
    return round(100.0 - (100.0 / (1.0 + rs)), 2)


def calc_mdd(closes: list):
    """計算期間最大回撤 (Maximum Drawdown %)，回傳負值百分比，如 -18.5。"""
    if not closes:
        return None
    peak = closes[0]
    mdd = 0.0
    for c in closes:
        if c > peak:
            peak = c
        if peak > 0:
            dd = ((c - peak) / peak) * 100.0
            if dd < mdd:
                mdd = dd
    return round(mdd, 2)


def calc_percentile(history_vals: list, current_val: float):
    """計算 5 年歷史百分位 (0 ~ 100)。"""
    valid = [v for v in history_vals if v is not None and v > 0]
    if len(valid) < 30 or current_val is None or current_val <= 0:
        return None
    below = sum(1 for v in valid if v <= current_val)
    return round((below / len(valid)) * 100.0, 1)


def fetch_finmind_ticker(code: str, start_price: str, start_5y: str, start_inst: str, is_etf: bool):
    """抓取單一標的 FinMind 歷史股價、5年 PE/PB 百分位與 20 日外資/投信買賣超。"""
    base = "https://api.finmindtrade.com/api/v4/data"
    result = {
        "code": code,
        "ma20": None,
        "ma60": None,
        "ma240": None,
        "bias_ma20": None,
        "bias_ma60": None,
        "bias_ma240": None,
        "mdd_1y": None,
        "rsi14": None,
        "pe": None,
        "pb": None,
        "dividend_yield": None,
        "pe_pct_5y": None,
        "pb_pct_5y": None,
        "foreign_20d_lots": None,
        "trust_20d_lots": None,
        "price_date": None,
        "fm_close": None,
        "fm_change": None,
    }

    # 1. 歷史股價（計算 MA20 / MA60 / MA240 乖離、1Y MDD、RSI14）
    p_url = f"{base}?dataset=TaiwanStockPrice&data_id={urllib.parse.quote(code)}&start_date={start_price}"
    p_res = fetch_json(p_url, timeout=20, retries=1)
    p_rows = (p_res or {}).get("data") or []
    closes = [to_float(r.get("close")) for r in p_rows if to_float(r.get("close")) and to_float(r.get("close")) > 0]

    valid_rows = [r for r in p_rows if (to_float(r.get("close")) or 0) > 0]
    if valid_rows:
        last_p = valid_rows[-1]
        result["price_date"] = last_p.get("date")
        result["fm_close"] = to_float(last_p.get("close"))
        result["fm_change"] = to_float(last_p.get("spread"), 0.0)

    if closes:
        cur = closes[-1]
        if len(closes) >= 20:
            ma20 = sum(closes[-20:]) / 20.0
            result["ma20"] = round(ma20, 2)
            result["bias_ma20"] = round(((cur / ma20) - 1.0) * 100.0, 2)
        if len(closes) >= 60:
            ma60 = sum(closes[-60:]) / 60.0
            result["ma60"] = round(ma60, 2)
            result["bias_ma60"] = round(((cur / ma60) - 1.0) * 100.0, 2)
        if len(closes) >= 240:
            ma240 = sum(closes[-240:]) / 240.0
            result["ma240"] = round(ma240, 2)
            result["bias_ma240"] = round(((cur / ma240) - 1.0) * 100.0, 2)

        window_1y = closes[-245:] if len(closes) >= 245 else closes
        result["mdd_1y"] = calc_mdd(window_1y)
        result["rsi14"] = calc_rsi14(closes[-120:] if len(closes) >= 120 else closes)

    # 2. 5 年 PE / PB 百分位（個股適用）
    if not is_etf:
        v_url = f"{base}?dataset=TaiwanStockPER&data_id={urllib.parse.quote(code)}&start_date={start_5y}"
        v_res = fetch_json(v_url, timeout=20, retries=1)
        v_rows = (v_res or {}).get("data") or []
        if v_rows:
            pe_hist = [to_float(r.get("PER")) for r in v_rows]
            pb_hist = [to_float(r.get("PBR")) for r in v_rows]
            last_v = v_rows[-1]
            cur_pe = to_float(last_v.get("PER"))
            cur_pb = to_float(last_v.get("PBR"))
            cur_dy = to_float(last_v.get("dividend_yield"))
            result["pe"] = round(cur_pe, 2) if cur_pe else None
            result["pb"] = round(cur_pb, 2) if cur_pb else None
            result["dividend_yield"] = round(cur_dy, 2) if cur_dy else None
            result["pe_pct_5y"] = calc_percentile(pe_hist, cur_pe)
            result["pb_pct_5y"] = calc_percentile(pb_hist, cur_pb)

    # 3. 20 日累計外資 / 投信買賣超（張）
    i_url = (
        f"{base}?dataset=TaiwanStockInstitutionalInvestorsBuySell"
        f"&data_id={urllib.parse.quote(code)}&start_date={start_inst}"
    )
    i_res = fetch_json(i_url, timeout=20, retries=1)
    i_rows = (i_res or {}).get("data") or []
    if i_rows:
        dates = sorted({r.get("date") for r in i_rows if r.get("date")})[-20:]
        date_set = set(dates)
        f_net = 0.0
        t_net = 0.0
        for r in i_rows:
            if r.get("date") not in date_set:
                continue
            nm = r.get("name", "")
            net = (to_float(r.get("buy"), 0.0) or 0.0) - (to_float(r.get("sell"), 0.0) or 0.0)
            if nm in ("Foreign_Investor", "Foreign_Dealer_Self"):
                f_net += net
            elif nm == "Investment_Trust":
                t_net += net
        result["foreign_20d_lots"] = int(round(f_net / 1000.0))
        result["trust_20d_lots"] = int(round(t_net / 1000.0))

    return result


def fetch_taiex_radar(today: datetime.date):
    """
    計算 TAIEX 加權指數水位警戒（季線/年線乖離、成交量熱度、5日三大法人、融資餘額）與建議持股成數。
    """
    start_price = (today - datetime.timedelta(days=450)).isoformat()
    start_margin = (today - datetime.timedelta(days=45)).isoformat()
    base = "https://api.finmindtrade.com/api/v4/data"

    p_res = fetch_json(f"{base}?dataset=TaiwanStockPrice&data_id=TAIEX&start_date={start_price}")
    p_rows = (p_res or {}).get("data") or []

    if not p_rows:
        # 備援：從證交所 FMTQIK 讀取近期大盤指數
        fmt = fetch_json("https://openapi.twse.com.tw/v1/exchangeReport/FMTQIK") or []
        for r in fmt:
            p_rows.append({
                "date": roc_to_iso(r.get("Date", "")),
                "close": to_float(r.get("TAIEX")),
                "spread": to_float(r.get("Change")),
                "Trading_money": to_float(r.get("TradeValue")),
            })

    closes = [to_float(r.get("close")) for r in p_rows if to_float(r.get("close"))]
    turnovers = [to_float(r.get("Trading_money")) for r in p_rows if to_float(r.get("Trading_money"))]
    last_row = p_rows[-1] if p_rows else {}
    latest_date = last_row.get("date", today.isoformat())
    cur_close = closes[-1] if closes else 0.0
    spread = to_float(last_row.get("spread"), 0.0) or 0.0
    prev_close = cur_close - spread
    change_pct = round((spread / prev_close) * 100.0, 2) if prev_close > 0 else 0.0

    ma20 = round(sum(closes[-20:]) / 20.0, 2) if len(closes) >= 20 else None
    ma60 = round(sum(closes[-60:]) / 60.0, 2) if len(closes) >= 60 else None
    ma240 = round(sum(closes[-240:]) / 240.0, 2) if len(closes) >= 240 else None
    bias_20 = round(((cur_close / ma20) - 1.0) * 100.0, 2) if ma20 else 0.0
    bias_60 = round(((cur_close / ma60) - 1.0) * 100.0, 2) if ma60 else 0.0
    bias_240 = round(((cur_close / ma240) - 1.0) * 100.0, 2) if ma240 else 0.0
    rsi14 = calc_rsi14(closes[-120:] if len(closes) >= 120 else closes)
    mdd_1y = calc_mdd(closes[-245:] if len(closes) >= 245 else closes)

    # 成交量熱度（億元）
    cur_turn_yi = round((turnovers[-1] / 1e8), 1) if turnovers else 0.0
    ma20_turn_yi = round((sum(turnovers[-20:]) / min(len(turnovers), 20)) / 1e8, 1) if turnovers else 1.0
    vol_ratio = round(cur_turn_yi / ma20_turn_yi, 2) if ma20_turn_yi > 0 else 1.0
    if vol_ratio >= 1.45:
        vol_heat_label = "爆量過熱警戒"
    elif vol_ratio >= 1.15:
        vol_heat_label = "放量活絡"
    elif vol_ratio >= 0.80:
        vol_heat_label = "溫和量能"
    else:
        vol_heat_label = "量縮沉澱"

    # 5 日三大法人買賣超（透過證交所 BFI82U 取最近 5 個交易日）
    recent_dates = [r.get("date", "").replace("-", "") for r in p_rows[-5:] if r.get("date")]
    foreign_5d_yi = 0.0
    trust_5d_yi = 0.0
    dealer_5d_yi = 0.0
    inst_days_ok = 0

    for d_str in recent_dates:
        bfi_url = f"https://www.twse.com.tw/rwd/zh/fund/BFI82U?response=json&dayDate={d_str}&type=day"
        bfi = fetch_json(bfi_url, timeout=10, retries=1)
        rows = (bfi or {}).get("data") or []
        if not rows:
            continue
        inst_days_ok += 1
        for item in rows:
            if len(item) < 4:
                continue
            cat = str(item[0])
            net_nt = to_float(item[3], 0.0) or 0.0
            if "外資" in cat:
                foreign_5d_yi += net_nt / 1e8
            elif "投信" in cat:
                trust_5d_yi += net_nt / 1e8
            elif "自營商" in cat:
                dealer_5d_yi += net_nt / 1e8

    total_inst_5d_yi = round(foreign_5d_yi + trust_5d_yi + dealer_5d_yi, 1)
    foreign_5d_yi = round(foreign_5d_yi, 1)
    trust_5d_yi = round(trust_5d_yi, 1)
    dealer_5d_yi = round(dealer_5d_yi, 1)

    # 大盤融資餘額（億元）
    m_res = fetch_json(f"{base}?dataset=TaiwanStockTotalMarginPurchaseShortSale&start_date={start_margin}")
    m_rows = [
        r for r in ((m_res or {}).get("data") or [])
        if r.get("name") == "MarginPurchaseMoney" and to_float(r.get("TodayBalance"))
    ]
    margin_yi = 0.0
    margin_5d_diff_yi = 0.0
    margin_20d_diff_yi = 0.0
    if m_rows:
        cur_m = to_float(m_rows[-1]["TodayBalance"], 0.0) or 0.0
        margin_yi = round(cur_m / 1e8, 1)
        if len(m_rows) >= 6:
            m5 = to_float(m_rows[-6]["TodayBalance"], cur_m) or cur_m
            margin_5d_diff_yi = round((cur_m - m5) / 1e8, 1)
        if len(m_rows) >= 21:
            m20 = to_float(m_rows[-21]["TodayBalance"], cur_m) or cur_m
            margin_20d_diff_yi = round((cur_m - m20) / 1e8, 1)

    # 多因子量化計算「建議持股成數」與晨間結論
    base_pct = 70
    adjustments = []
    factors = []

    # 因子 1：年線與季線水位
    if bias_240 >= 20.0:
        adjustments.append(("高於年線至少 20%", -10))
        factors.append(f"年線正乖離達 +{bias_240}%（偏高檔區，宜分批鎖利減碼弱勢股）")
    elif bias_240 >= 10.0:
        adjustments.append(("高於年線至少 10%", -5))
        factors.append(f"年線正乖離 +{bias_240}%（中長多頭延續，但追高風險遞增）")
    elif bias_240 < 0.0:
        adjustments.append(("低於年線", +12))
        factors.append(f"跌破年線 {bias_240}%（長線價值浮現區，可分批低接市值核心）")
    else:
        factors.append(f"年線乖離 +{bias_240}%（長線結構穩健）")

    if bias_60 < 0.0:
        adjustments.append(("低於季線", -5))
        factors.append(f"指數位於季線之下（乖離 {bias_60}%，短中期整理格局，嚴格汰弱留強）")
    elif bias_60 > 8.0:
        adjustments.append(("高於季線超過 8%", -5))
        factors.append(f"季線正乖離 +{bias_60}%（短線乖離偏熱，勿追高單一題材股）")
    else:
        factors.append(f"站穩季線之上（季線乖離 +{bias_60}%，多方趨勢支撐有效）")

    # 因子 2：量能熱度
    if vol_ratio >= 1.45:
        adjustments.append(("成交金額達月均 1.45 倍", -5))
        factors.append(f"成交量 {cur_turn_yi} 億為月均量 {vol_ratio} 倍（高檔爆量警戒）")
    elif vol_ratio <= 0.78 and bias_60 < 0:
        adjustments.append(("低於季線且成交金額不及或等於月均 0.78 倍", +5))
        factors.append(f"成交量縮至月均量 {vol_ratio} 倍（殺盤力道收斂）")
    else:
        factors.append(f"成交金額 {cur_turn_yi} 億（量能比 {vol_ratio}x，屬{vol_heat_label}）")

    # 因子 3：5日法人態度
    if foreign_5d_yi <= -600:
        adjustments.append(("外資近五日賣超至少 600 億", -5))
        factors.append(f"近 5 日外資累計調節 {foreign_5d_yi} 億（權值股短線受壓，保留機動現金）")
    elif foreign_5d_yi >= 400:
        adjustments.append(("外資近五日買超至少 400 億", +5))
        factors.append(f"近 5 日外資買超 +{foreign_5d_yi} 億（國際資金偏多回補）")
    else:
        factors.append(f"近 5 日三大法人合計 {total_inst_5d_yi:+.1f} 億（外資 {foreign_5d_yi:+.1f} 億 / 投信 {trust_5d_yi:+.1f} 億）")

    # 因子 4：融資籌碼穩定度
    if margin_20d_diff_yi >= 220:
        adjustments.append(("融資近 20 日增加至少 220 億", -5))
        factors.append(f"大盤融資餘額 {margin_yi} 億（近20日增 +{margin_20d_diff_yi} 億，散戶槓桿偏熱）")
    elif margin_20d_diff_yi <= -180:
        adjustments.append(("融資近 20 日減少至少 180 億", +5))
        factors.append(f"大盤融資近20日減肥 {margin_20d_diff_yi} 億（浮額有效清洗）")
    else:
        factors.append(f"大盤融資餘額 {margin_yi} 億（近5日變動 {margin_5d_diff_yi:+.1f} 億，籌碼中性）")

    equity_pct = base_pct + sum(delta for _, delta in adjustments)
    equity_pct = max(40, min(85, int(round(equity_pct / 5.0) * 5)))
    cash_pct = 100 - equity_pct

    if equity_pct <= 55:
        alert_level = "high_caution"
        status_badge = "高檔震盪・逢彈減碼弱勢股"
        verdict = (
            f"加權指數 {cur_close:,.0f} 點（季線乖離 {bias_60:+.1f}%、年線乖離 {bias_240:+.1f}%），"
            f"建議總持股水位控制在 {equity_pct}% 左右，保留 {cash_pct}% 現金與債券緩衝；"
            f"優先逢反彈分批減碼高成本景氣循環股與弱勢股，將資金集中於 0050/龍頭核心。"
        )
    elif equity_pct <= 70:
        alert_level = "balanced_discipline"
        status_badge = "多頭紀律・汰弱留強控水位"
        verdict = (
            f"加權指數收 {cur_close:,.0f} 點，"
            f"建議維持 {equity_pct}% 核心持股＋{cash_pct}% 機動現金；"
            f"核心市值與收息底座續抱，聽消息與破線弱勢波段股按計畫掛單汰弱換強。"
        )
    else:
        alert_level = "value_accumulate"
        status_badge = "價值浮現・分批低接核心"
        verdict = (
            f"大盤回檔至 {cur_close:,.0f} 點（年線乖離 {bias_240:+.1f}%），"
            f"建議可將持股水位逐步拉升至 {equity_pct}%，動用機動現金分批買進 0050 與高邊際加速龍頭。"
        )

    # 輸出近 120 個交易日走勢與均線序列供前端繪製互動走勢＋量能圖
    valid_rows = [r for r in p_rows if to_float(r.get("close"))]
    history_120d = []
    start_idx = max(0, len(valid_rows) - 120)
    all_c = [to_float(r.get("close")) for r in valid_rows]
    for idx in range(start_idx, len(valid_rows)):
        r = valid_rows[idx]
        c_val = round(all_c[idx], 2)
        m20_v = round(sum(all_c[idx - 19 : idx + 1]) / 20.0, 2) if idx >= 19 else None
        m60_v = round(sum(all_c[idx - 59 : idx + 1]) / 60.0, 2) if idx >= 59 else None
        m240_v = round(sum(all_c[idx - 239 : idx + 1]) / 240.0, 2) if idx >= 239 else None
        t_yi = round((to_float(r.get("Trading_money"), 0.0) or 0.0) / 1e8, 1)
        history_120d.append([
            str(r.get("date", ""))[-8:],  # YY-MM-DD or YYYY-MM-DD tail
            c_val,
            m20_v,
            m60_v,
            m240_v,
            t_yi,
        ])

    return {
        "date": latest_date,
        "close": cur_close,
        "change": spread,
        "change_pct": change_pct,
        "ma20": ma20,
        "ma60": ma60,
        "ma240": ma240,
        "bias_ma20": bias_20,
        "bias_ma60": bias_60,
        "bias_ma240": bias_240,
        "rsi14": rsi14,
        "mdd_1y": mdd_1y,
        "turnover_yi": cur_turn_yi,
        "ma20_turnover_yi": ma20_turn_yi,
        "vol_ratio": vol_ratio,
        "vol_heat_label": vol_heat_label,
        "foreign_5d_yi": foreign_5d_yi,
        "trust_5d_yi": trust_5d_yi,
        "dealer_5d_yi": dealer_5d_yi,
        "total_inst_5d_yi": total_inst_5d_yi,
        "inst_days_sampled": inst_days_ok,
        "margin_yi": margin_yi,
        "margin_5d_diff_yi": margin_5d_diff_yi,
        "margin_20d_diff_yi": margin_20d_diff_yi,
        "equity_base_pct": base_pct,
        "equity_adjustments": adjustments,
        "suggested_equity_pct": equity_pct,
        "suggested_cash_pct": cash_pct,
        "alert_level": alert_level,
        "status_badge": status_badge,
        "morning_verdict": verdict,
        "factors": factors,
        "history_120d": history_120d,
    }


def get_public_etf_xray_meta():
    """提供 0050 / 0056 / 00919 / 00981A 公開成分股結構（供前端穿透 X 光計算真實曝險）。"""
    return {
        "0050": {
            "code": "0050",
            "name": "元大台灣50",
            "type": "市值成長核心",
            "tsmc_weight": 58.2,
            "ai_tech_weight": 85.9,
            "finance_weight": 9.6,
            "non_tech_weight": 4.5,
            "top_holdings": [
                {"code": "2330", "name": "台積電", "weight": 58.2, "sector": "AI/半導體"},
                {"code": "2317", "name": "鴻海", "weight": 4.8, "sector": "AI伺服器/組裝"},
                {"code": "2454", "name": "聯發科", "weight": 4.5, "sector": "AI/IC設計"},
                {"code": "2308", "name": "台達電", "weight": 2.3, "sector": "AI電源/散熱"},
                {"code": "2382", "name": "廣達", "weight": 1.9, "sector": "AI伺服器"},
                {"code": "2881", "name": "富邦金", "weight": 1.7, "sector": "金融控股"},
                {"code": "2882", "name": "國泰金", "weight": 1.5, "sector": "金融控股"},
                {"code": "3711", "name": "日月光投控", "weight": 1.3, "sector": "先進封裝"},
            ],
        },
        "0056": {
            "code": "0056",
            "name": "元大高股息",
            "type": "季配收息底座",
            "tsmc_weight": 0.0,
            "ai_tech_weight": 65.3,
            "finance_weight": 16.5,
            "non_tech_weight": 18.2,
            "top_holdings": [
                {"code": "2303", "name": "聯電", "weight": 4.6, "sector": "成熟製程半導體"},
                {"code": "2454", "name": "聯發科", "weight": 4.2, "sector": "AI/IC設計"},
                {"code": "2603", "name": "長榮", "weight": 4.1, "sector": "航運傳產"},
                {"code": "2891", "name": "中信金", "weight": 3.9, "sector": "金融控股"},
                {"code": "3034", "name": "聯詠", "weight": 3.8, "sector": "IC設計"},
                {"code": "2382", "name": "廣達", "weight": 3.6, "sector": "AI伺服器"},
                {"code": "3231", "name": "緯創", "weight": 3.4, "sector": "AI伺服器"},
                {"code": "3702", "name": "大聯大", "weight": 2.9, "sector": "半導體通路"},
            ],
        },
        "00919": {
            "code": "00919",
            "name": "群益台灣精選高息",
            "type": "季配高息底座",
            "tsmc_weight": 0.0,
            "ai_tech_weight": 53.6,
            "finance_weight": 19.4,
            "non_tech_weight": 27.0,
            "top_holdings": [
                {"code": "2303", "name": "聯電", "weight": 9.4, "sector": "成熟製程半導體"},
                {"code": "2603", "name": "長榮", "weight": 9.1, "sector": "航運傳產"},
                {"code": "2891", "name": "中信金", "weight": 8.8, "sector": "金融控股"},
                {"code": "2454", "name": "聯發科", "weight": 8.2, "sector": "AI/IC設計"},
                {"code": "3034", "name": "聯詠", "weight": 6.5, "sector": "IC設計"},
                {"code": "2881", "name": "富邦金", "weight": 5.8, "sector": "金融控股"},
                {"code": "2618", "name": "長榮航", "weight": 5.2, "sector": "航運觀光"},
                {"code": "3711", "name": "日月光投控", "weight": 4.6, "sector": "先進封裝"},
            ],
        },
        "00981A": {
            "code": "00981A",
            "name": "主動統一台股增長",
            "type": "主動成長衛星",
            "tsmc_weight": 9.8,
            "ai_tech_weight": 92.0,
            "finance_weight": 2.5,
            "non_tech_weight": 5.5,
            "top_holdings": [
                {"code": "2330", "name": "台積電", "weight": 9.8, "sector": "AI/先進製程"},
                {"code": "2454", "name": "聯發科", "weight": 6.8, "sector": "AI/IC設計"},
                {"code": "2317", "name": "鴻海", "weight": 6.2, "sector": "AI伺服器機櫃"},
                {"code": "2308", "name": "台達電", "weight": 5.6, "sector": "AI電源液冷"},
                {"code": "2382", "name": "廣達", "weight": 5.4, "sector": "AI伺服器"},
                {"code": "3017", "name": "奇鋐", "weight": 4.9, "sector": "AI液冷散熱"},
                {"code": "6669", "name": "緯穎", "weight": 4.8, "sector": "ASIC伺服器"},
                {"code": "2345", "name": "智邦", "weight": 4.1, "sector": "800G高速網通"},
            ],
        },
    }


def get_public_dividend_meta():
    """
    公開代表性 ETF 與權值股配息月份與預估每股年配息參考表（供未匯入與匯入後試算 1~12 月現金流月曆）。
    """
    return {
        "0050": {"months": [1, 7], "est_annual_dps": 1.80, "freq": "半年配"},
        "0056": {"months": [1, 4, 7, 10], "est_annual_dps": 3.60, "freq": "季配"},
        "00878": {"months": [2, 5, 8, 11], "est_annual_dps": 2.00, "freq": "季配"},
        "00919": {"months": [3, 6, 9, 12], "est_annual_dps": 2.80, "freq": "季配"},
        "00929": {"months": [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12], "est_annual_dps": 1.20, "freq": "月配"},
        "00679B": {"months": [2, 5, 8, 11], "est_annual_dps": 1.16, "freq": "季配(海外免二代健保)"},
        "00687B": {"months": [3, 6, 9, 12], "est_annual_dps": 1.20, "freq": "季配(海外免二代健保)"},
        "00981A": {"months": [], "est_annual_dps": 0.0, "freq": "不配息・自動滾入淨值"},
        "2330": {"months": [3, 6, 9, 12], "est_annual_dps": 18.00, "freq": "季配"},
        "2317": {"months": [7], "est_annual_dps": 5.80, "freq": "年配"},
        "2454": {"months": [1, 7], "est_annual_dps": 60.00, "freq": "半年配"},
        "2412": {"months": [7], "est_annual_dps": 5.00, "freq": "年配"},
        "1216": {"months": [8], "est_annual_dps": 3.15, "freq": "年配"},
        "2884": {"months": [7], "est_annual_dps": 1.30, "freq": "年配"},
        "2912": {"months": [7], "est_annual_dps": 9.00, "freq": "年配"},
        "3702": {"months": [7], "est_annual_dps": 3.85, "freq": "年配"},
        "2002": {"months": [8], "est_annual_dps": 0.35, "freq": "年配"},
        "2408": {"months": [7], "est_annual_dps": 0.0, "freq": "視景氣盈餘配發"},
        "4906": {"months": [7], "est_annual_dps": 1.20, "freq": "年配"},
    }


# ETF 成分權重與預估配息為手動維護的參考值（非每日抓取），改數字時請一併更新這個日期。
STATIC_META_AS_OF = "2026-12"


def summarize_data_dates(quotes: dict, taiex_radar: dict, scan_stats: dict, ticker_metrics: dict):
    """整理各資料來源的最新日期，並在日期不一致時產生警示文字。"""
    counts = {}
    for q in quotes.values():
        d = q.get("date")
        if d:
            counts[d] = counts.get(d, 0) + 1
    quotes_date = max(counts, key=counts.get) if counts else None
    taiex_date = (taiex_radar or {}).get("date")
    tm_dates = sorted({v.get("price_date") for v in ticker_metrics.values() if v.get("price_date")})

    data_dates = {
        "taiex": taiex_date,
        "quotes_all": quotes_date,
        "ticker_metrics_latest": tm_dates[-1] if tm_dates else None,
        "ticker_metrics_oldest": tm_dates[0] if tm_dates else None,
        "revenue_ym": (scan_stats or {}).get("latest_rev_ym"),
    }

    warnings = []
    if taiex_date and quotes_date and quotes_date < taiex_date:
        warnings.append(
            f"全市場個股報價為 {quotes_date}，比大盤指數（{taiex_date}）舊；"
            f"邊際雷達與自訂持股的現價可能晚一天。"
        )
    if taiex_date and tm_dates and tm_dates[0] < taiex_date:
        stale = [c for c, v in ticker_metrics.items() if (v.get("price_date") or "") < taiex_date]
        warnings.append(f"代表性標的中有 {len(stale)} 檔報價早於大盤日期（{', '.join(stale[:5])}）。")
    return data_dates, warnings


def main():
    t0 = time.time()
    now_tw = datetime.datetime.now(TW_TZ)
    today = now_tw.date()
    print(f"[START] 台股公開市場雷達資料更新開始 ({now_tw.strftime('%Y-%m-%d %H:%M:%S')} TST)")

    # 1. 全市場上市櫃收盤行情
    quotes = fetch_all_quotes()

    # 2. 全市場 1,900+ 檔財報與月營收（篩出邊際加速飆股榜）
    marginal_leaders, rev_map, income_map, scan_stats = fetch_financials_and_revenues(quotes)

    # 3. 證交所內部人申報轉讓與董監設質比例防雷
    insider_transfers, high_pledge_stocks, pledge_lookup = fetch_insider_alerts(quotes)

    # 4. TAIEX 加權指數水位警戒與建議持股成數
    taiex_radar = fetch_taiex_radar(today)

    # 5. FinMind 代表性公開標的池＋前 8 名邊際加速精銳股之深度技術/估值/籌碼指標
    target_codes = list(dict.fromkeys(
        PUBLIC_BENCHMARK_UNIVERSE + [item["code"] for item in marginal_leaders[:8]]
    ))
    start_price = (today - datetime.timedelta(days=450)).isoformat()
    start_5y = (today - datetime.timedelta(days=365 * 5)).isoformat()
    start_inst = (today - datetime.timedelta(days=40)).isoformat()

    ticker_metrics = {}
    print(f"[INFO] 開始平行計算 {len(target_codes)} 檔公開代表性標的與精選股之 5Y PE/PB、均線乖離、MDD 與法人籌碼...")

    with concurrent.futures.ThreadPoolExecutor(max_workers=3) as pool:
        future_map = {
            pool.submit(
                fetch_finmind_ticker,
                code,
                start_price,
                start_5y,
                start_inst,
                code.startswith("00"),
            ): code
            for code in target_codes
        }
        for fut in concurrent.futures.as_completed(future_map):
            code = future_map[fut]
            try:
                fm = fut.result()
            except Exception as exc:
                print(f"[WARN] FinMind {code} 失敗: {exc}", file=sys.stderr)
                fm = {"code": code}

            q = quotes.get(code, {})
            rv = rev_map.get(code, {})
            inc = income_map.get(code, {})
            plg = pledge_lookup.get(code, {})

            # 證交所 STOCK_DAY_ALL 常比 FinMind 晚一天更新；取日期較新的收盤價，
            # 避免「大盤是今天、個股是昨天」混在同一畫面。
            q_date = q.get("date") or ""
            fm_date = fm.get("price_date") or ""
            if fm.get("fm_close") and fm_date > q_date:
                px_close = fm["fm_close"]
                px_change = fm.get("fm_change") or 0.0
                prev_close = px_close - px_change
                px_change_pct = round(px_change / prev_close * 100.0, 2) if prev_close > 0 else 0.0
                px_date, px_source = fm_date, "FinMind"
            else:
                px_close = q.get("close")
                px_change = q.get("change", 0.0)
                px_change_pct = q.get("change_pct", 0.0)
                px_date, px_source = (q_date or None), "TWSE/TPEx"

            ticker_metrics[code] = {
                "code": code,
                "name": q.get("name") or rv.get("name") or code,
                "market": q.get("market") or rv.get("market") or "TWSE",
                "industry": rv.get("industry") or ("ETF/指數工具" if code.startswith("00") else ""),
                "close": px_close,
                "change": px_change,
                "change_pct": px_change_pct,
                "price_date": px_date,
                "price_source": px_source,
                "volume_lots": q.get("volume_lots", 0),
                "rev_ym": rv.get("rev_ym"),
                "monthly_yoy": rv.get("yoy"),
                "cum_yoy": rv.get("cum_yoy"),
                "eps": inc.get("eps"),
                "op_margin": inc.get("op_margin"),
                "season": inc.get("season"),
                "ma20": fm.get("ma20"),
                "ma60": fm.get("ma60"),
                "ma240": fm.get("ma240"),
                "bias_ma20": fm.get("bias_ma20"),
                "bias_ma60": fm.get("bias_ma60"),
                "bias_ma240": fm.get("bias_ma240"),
                "mdd_1y": fm.get("mdd_1y"),
                "rsi14": fm.get("rsi14"),
                "pe": fm.get("pe"),
                "pb": fm.get("pb"),
                "dividend_yield": fm.get("dividend_yield"),
                "pe_pct_5y": fm.get("pe_pct_5y"),
                "pb_pct_5y": fm.get("pb_pct_5y"),
                "foreign_20d_lots": fm.get("foreign_20d_lots"),
                "trust_20d_lots": fm.get("trust_20d_lots"),
                "board_pledge_pct": plg.get("board_pledge_pct", 0.0),
            }

    # 將 FinMind 估值/籌碼補充回邊際加速前段班
    insider_transfer_codes = {t["code"] for t in insider_transfers if t["risk_level"] == "high"}
    for item in marginal_leaders:
        c = item["code"]
        tm = ticker_metrics.get(c, {})
        item["pe"] = tm.get("pe")
        item["pe_pct_5y"] = tm.get("pe_pct_5y")
        item["foreign_20d_lots"] = tm.get("foreign_20d_lots")
        item["trust_20d_lots"] = tm.get("trust_20d_lots")
        item["bias_ma60"] = tm.get("bias_ma60")
        item["board_pledge_pct"] = pledge_lookup.get(c, {}).get("board_pledge_pct", 0.0)
        item["has_insider_sale"] = c in insider_transfer_codes

    # 全市場精簡收盤速查字典：支援任何使用者在本機匯入任意上市櫃股票或 ETF 皆可即時計價！
    # 格式: { code: [name, close, change_pct, monthly_yoy, cum_yoy, eps, op_margin] }
    quotes_compact = {}
    for code, q in quotes.items():
        if q.get("close") is None:
            continue
        rv = rev_map.get(code, {})
        inc = income_map.get(code, {})
        quotes_compact[code] = [
            q.get("name", ""),
            q.get("close"),
            q.get("change_pct", 0.0),
            rv.get("yoy"),
            rv.get("cum_yoy"),
            inc.get("eps"),
            inc.get("op_margin"),
        ]

    data_dates, date_warnings = summarize_data_dates(quotes, taiex_radar, scan_stats, ticker_metrics)
    for w in date_warnings:
        print(f"[WARN] {w}", file=sys.stderr)

    payload = {
        "schema_version": "3.1.0",
        "privacy_mode": "CLOUD_ZERO_PII_PUBLIC_RADAR",
        "updated_at": now_tw.strftime("%Y-%m-%d %H:%M:%S TST"),
        "updated_iso": now_tw.isoformat(),
        "data_dates": data_dates,
        "date_warnings": date_warnings,
        "static_meta_as_of": STATIC_META_AS_OF,
        "taiex_radar": taiex_radar,
        "scan_stats": scan_stats,
        "marginal_leaders": marginal_leaders,
        "insider_alerts": {
            "transfers": insider_transfers,
            "high_pledge": high_pledge_stocks,
            "pledge_lookup": pledge_lookup,
        },
        "ticker_metrics": ticker_metrics,
        "etf_xray": get_public_etf_xray_meta(),
        "dividend_meta": get_public_dividend_meta(),
        "quotes_compact": quotes_compact,
    }

    repo_root = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
    out_path = os.path.join(repo_root, "data", "market_data.json")
    os.makedirs(os.path.dirname(out_path), exist_ok=True)
    with open(out_path, "w", encoding="utf-8") as f:
        json.dump(payload, f, ensure_ascii=False, separators=(",", ":"))

    size_kb = os.path.getsize(out_path) / 1024.0
    elapsed = time.time() - t0
    print(f"[DONE] 已輸出 {out_path} ({size_kb:.1f} KB)，耗時 {elapsed:.1f} 秒")


if __name__ == "__main__":
    main()
