/* ==========================================================================
   IsRight Lab · 祐見 — 視覺化互動圖表與本機隱私決策引擎 (Vanilla JS + SVG)
   嚴格隱私分離規範：公開程式碼零個資，個人帳務僅讀寫瀏覽器本機 localStorage
   ========================================================================== */

(() => {
  'use strict';

  const STORAGE_KEYS = {
    PROFILE: 'tw_stock_radar_profile_v3',
    CHECKED: 'tw_stock_radar_checked_v3',
    THEME: 'tw_stock_radar_theme_v3',
  };

  const state = {
    market: null,
    profile: null,
    checkedMap: {},
    activeTab: 'morning',
    xrayMode: 'penetrated',
    simSyncedWithProfile: false,
    dripSyncedWithProfile: false,
    deferredPwaPrompt: null,
  };

  const $ = (id) => document.getElementById(id);

  function fmtNum(n, digits = 0) {
    if (n === null || n === undefined || Number.isNaN(Number(n))) return '--';
    return Number(n).toLocaleString('zh-TW', {
      minimumFractionDigits: digits,
      maximumFractionDigits: digits,
    });
  }

  function fmtSigned(n, digits = 1, suffix = '') {
    if (n === null || n === undefined || Number.isNaN(Number(n))) return '--';
    const v = Number(n);
    const sign = v > 0 ? '+' : '';
    return `${sign}${v.toLocaleString('zh-TW', {
      minimumFractionDigits: digits,
      maximumFractionDigits: digits,
    })}${suffix}`;
  }

  function colorClass(val) {
    const v = Number(val);
    if (Number.isNaN(v) || v === 0) return '';
    return v > 0 ? 'up' : 'down';
  }

  function escapeHtml(str) {
    return String(str ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  /* UTF-8 安全 Base64 編解碼 */
  function encodeUtf8Base64(obj) {
    const jsonStr = JSON.stringify(obj);
    const bytes = new TextEncoder().encode(jsonStr);
    let bin = '';
    for (let i = 0; i < bytes.length; i++) {
      bin += String.fromCharCode(bytes[i]);
    }
    return btoa(bin);
  }

  function toCleanNumber(v) {
    if (typeof v === 'number') return Number.isFinite(v) ? v : 0;
    const s = String(v ?? '').replace(/,/g, '').replace(/[^\d.-]/g, '');
    const n = Number(s);
    return Number.isFinite(n) ? n : 0;
  }

  function decodeImportPayload(rawInput) {
    let trimmed = (rawInput || '').trim();
    if (!trimmed) throw new Error('請貼上匯入碼或 JSON 內容');

    // 自動剝除 AI 常見的 ```json ... ``` 或 ``` ... ``` 外框
    trimmed = trimmed.replace(/^```(?:json|text|base64)?\s*/i, '').replace(/\s*```$/i, '').trim();

    let parsed = null;
    const firstBrace = trimmed.indexOf('{');
    const lastBrace = trimmed.lastIndexOf('}');
    if (firstBrace !== -1 && lastBrace > firstBrace) {
      parsed = JSON.parse(trimmed.slice(firstBrace, lastBrace + 1));
    } else {
      const cleanB64 = trimmed.replace(/\s+/g, '').replace(/-/g, '+').replace(/_/g, '/');
      const bin = atob(cleanB64);
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) {
        bytes[i] = bin.charCodeAt(i);
      }
      const jsonText = new TextDecoder('utf-8').decode(bytes);
      parsed = JSON.parse(jsonText);
    }

    if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.holdings)) {
      throw new Error('格式驗證失敗：缺少 holdings 持股陣列');
    }

    const cash = Math.max(0, toCleanNumber(parsed.cash));
    const holdings = parsed.holdings.map((h) => {
      const code = String(h.code || '').trim().toUpperCase();
      let shares = toCleanNumber(h.shares);
      // 防呆：若 AI 誤填「張數」欄位 lots 而未填 shares
      if (!shares && h.lots) shares = toCleanNumber(h.lots) * 1000;
      const rawAvg = toCleanNumber(h.avgCost);
      const rawTotal = toCleanNumber(h.totalCost);
      const totalCost = rawTotal > 0 ? Math.round(rawTotal) : Math.round(shares * rawAvg);
      const avgCost = rawAvg > 0 ? rawAvg : (shares > 0 ? totalCost / shares : 0);
      return {
        code,
        name: String(h.name || code).trim(),
        shares,
        totalCost,
        avgCost: Number(avgCost.toFixed(2)),
        bucket: h.bucket || inferBucket(code),
      };
    }).filter((h) => h.code && h.shares > 0);

    if (!holdings.length) {
      throw new Error('未偵測到有效持股明細');
    }

    const actionPlan = Array.isArray(parsed.actionPlan) && parsed.actionPlan.length
      ? parsed.actionPlan
      : buildAutoActionPlan(holdings);

    return {
      version: '3.0',
      cash,
      holdings,
      actionPlan,
    };
  }

  function inferBucket(code) {
    if (['0050', '006208', '2330', '2454', '2317', '2308', '00981A'].includes(code)) {
      return 'growth_core';
    }
    if (['0056', '00878', '00919', '00929', '00679B', '00687B', '2412', '1216', '2884', '2881', '2882', '2886', '2891', '3702'].includes(code)) {
      return 'dividend_base';
    }
    return 'swing_trade';
  }

  function buildAutoActionPlan(holdings) {
    const plan = [];
    holdings.forEach((h) => {
      if (h.bucket === 'swing_trade') {
        plan.push({
          id: `auto-${h.code}`,
          code: h.code,
          name: h.name,
          sellShares: h.shares,
          tag: '汰弱檢視',
          note: '非核心波段部位：若跌破季線或基本面失速，逢反彈優先回收現金轉入核心資產',
        });
      }
    });
    return plan;
  }

  /* -------------------- 通用 SVG 甜甜圈繪製器 -------------------- */
  function buildDonutSvg(segments, centerTop, centerBottom, size = 196) {
    const cx = size / 2;
    const cy = size / 2;
    const r = size * 0.36;
    const strokeW = size * 0.145;
    const circum = 2 * Math.PI * r;
    const total = segments.reduce((s, x) => s + Math.max(0, x.value), 0) || 1;

    let offsetAcc = 0;
    const arcs = segments.map((seg) => {
      const pct = Math.max(0, seg.value) / total;
      const len = pct * circum;
      const dashArray = `${Math.max(0, len - 1.5).toFixed(2)} ${circum.toFixed(2)}`;
      const dashOffset = (-offsetAcc).toFixed(2);
      offsetAcc += len;
      const tip = `${seg.label}：${(pct * 100).toFixed(1)}%${seg.sub ? ` (${seg.sub})` : ''}`;
      return `<circle cx="${cx}" cy="${cy}" r="${r}" fill="none" stroke="${seg.color}" stroke-width="${strokeW}"
        stroke-dasharray="${dashArray}" stroke-dashoffset="${dashOffset}"
        transform="rotate(-90 ${cx} ${cy})" data-tip="${escapeHtml(tip)}" style="cursor:pointer; transition:stroke-dasharray 0.35s ease;" />`;
    }).join('');

    return `
      <svg viewBox="0 0 ${size} ${size}" style="width:${size}px; max-width:100%; height:auto;">
        <circle cx="${cx}" cy="${cy}" r="${r}" fill="none" stroke="var(--bg-surface-muted)" stroke-width="${strokeW}" />
        ${arcs}
        <text x="${cx}" y="${cy - 4}" text-anchor="middle" fill="var(--text-muted)" font-size="11" font-weight="600">${escapeHtml(centerTop)}</text>
        <text x="${cx}" y="${cy + 16}" text-anchor="middle" fill="var(--text-primary)" font-size="15.5" font-weight="800" font-family="var(--font-mono)">${escapeHtml(centerBottom)}</text>
      </svg>
    `;
  }

  /* -------------------- 通用半圓儀表板繪製器 -------------------- */
  function buildGaugeSvg(pctValue, targetPct, labelText) {
    const w = 230;
    const h = 132;
    const cx = 115;
    const cy = 108;
    const r = 78;
    const clamp = Math.max(0, Math.min(100, Number(pctValue) || 0));
    const tClamp = Math.max(0, Math.min(100, Number(targetPct) || 65));

    const polar = (deg, rad = r) => {
      const a = (deg * Math.PI) / 180;
      return [cx + rad * Math.cos(a), cy + rad * Math.sin(a)];
    };

    const arcPath = (startPct, endPct) => {
      const d1 = 180 + (startPct / 100) * 180;
      const d2 = 180 + (endPct / 100) * 180;
      const [x1, y1] = polar(d1);
      const [x2, y2] = polar(d2);
      return `M ${x1.toFixed(1)} ${y1.toFixed(1)} A ${r} ${r} 0 0 1 ${x2.toFixed(1)} ${y2.toFixed(1)}`;
    };

    // 指針角度 (180度 ~ 360度)
    const needleDeg = 180 + (clamp / 100) * 180;
    const [nx, ny] = polar(needleDeg, r - 12);

    // 建議上限刻度線
    const tDeg = 180 + (tClamp / 100) * 180;
    const [tx1, ty1] = polar(tDeg, r - 11);
    const [tx2, ty2] = polar(tDeg, r + 11);

    return `
      <svg viewBox="0 0 ${w} ${h}" style="max-width:240px; width:100%; height:auto;">
        <path d="${arcPath(0, 100)}" fill="none" stroke="#0ea5e9" stroke-width="14" stroke-linecap="round" opacity="0.7" />
        <text x="30" y="126" text-anchor="middle" fill="var(--text-muted)" font-size="10">低 0%</text>
        <text x="200" y="126" text-anchor="middle" fill="var(--text-muted)" font-size="10">高 100%</text>
        <!-- 建議上限標記線 -->
        <line x1="${tx1.toFixed(1)}" y1="${ty1.toFixed(1)}" x2="${tx2.toFixed(1)}" y2="${ty2.toFixed(1)}" stroke="#fbbf24" stroke-width="3" />
        <!-- 指針 -->
        <line x1="${cx}" y1="${cy}" x2="${nx.toFixed(1)}" y2="${ny.toFixed(1)}" stroke="var(--text-primary)" stroke-width="3.2" stroke-linecap="round" />
        <circle cx="${cx}" cy="${cy}" r="5.5" fill="var(--brand-primary)" />
        <text x="${cx}" y="${cy - 18}" text-anchor="middle" fill="var(--text-primary)" font-size="18" font-weight="800" font-family="var(--font-mono)">${clamp.toFixed(1)}%</text>
        <text x="${cx}" y="${cy + 18}" text-anchor="middle" fill="var(--text-muted)" font-size="10.5">${escapeHtml(labelText)}</text>
      </svg>
    `;
  }

  /* -------------------- 報價與投資組合即時運算 -------------------- */
  function getLiveQuote(code) {
    const m = state.market;
    if (!m) return { name: code, close: null, change_pct: 0, metrics: null };
    const tm = m.ticker_metrics?.[code] || null;
    const qc = m.quotes_compact?.[code] || null;
    return {
      name: tm?.name || (qc ? qc[0] : code),
      close: tm?.close ?? (qc ? qc[1] : null),
      change_pct: tm?.change_pct ?? (qc ? qc[2] : 0),
      monthly_yoy: tm?.monthly_yoy ?? (qc ? qc[3] : null),
      cum_yoy: tm?.cum_yoy ?? (qc ? qc[4] : null),
      eps: tm?.eps ?? (qc ? qc[5] : null),
      op_margin: tm?.op_margin ?? (qc ? qc[6] : null),
      metrics: tm,
    };
  }

  function computePortfolioSnapshot() {
    if (!state.profile) return null;
    const { cash, holdings, actionPlan } = state.profile;

    const soldSharesByCode = {};
    let checkedProceeds = 0;
    const enrichedPlan = (actionPlan || []).map((item) => {
      const q = getLiveQuote(item.code);
      const refPrice = q.close || holdings.find((h) => h.code === item.code)?.avgCost || 0;
      const estNetProceeds = Math.round(item.sellShares * refPrice * (1 - 0.004425));
      const isChecked = Boolean(state.checkedMap[item.id]);
      if (isChecked) {
        soldSharesByCode[item.code] = (soldSharesByCode[item.code] || 0) + item.sellShares;
        checkedProceeds += estNetProceeds;
      }
      return {
        ...item,
        close: refPrice,
        estNetProceeds,
        isChecked,
      };
    });

    let rawMarketVal = 0;
    let rawTotalCost = 0;
    let postActionEquityVal = 0;
    let postActionBondVal = 0;

    const enrichedHoldings = holdings.map((h) => {
      const q = getLiveQuote(h.code);
      const price = q.close ?? h.avgCost;
      const mktVal = Math.round(h.shares * price);
      const pnl = mktVal - h.totalCost;
      const retPct = h.totalCost > 0 ? (pnl / h.totalCost) * 100 : 0;

      const sold = Math.min(h.shares, soldSharesByCode[h.code] || 0);
      const remainShares = h.shares - sold;
      const remainVal = Math.round(remainShares * price);

      rawMarketVal += mktVal;
      rawTotalCost += h.totalCost;

      const isBond = h.code.endsWith('B');
      if (isBond) {
        postActionBondVal += remainVal;
      } else {
        postActionEquityVal += remainVal;
      }

      return {
        ...h,
        name: q.name || h.name,
        close: price,
        change_pct: q.change_pct || 0,
        mktVal,
        pnl,
        retPct,
        remainShares,
        remainVal,
        isBond,
        monthly_yoy: q.monthly_yoy,
        cum_yoy: q.cum_yoy,
        eps: q.eps,
        op_margin: q.op_margin,
        metrics: q.metrics,
      };
    });

    const rawBondVal = enrichedHoldings.filter((x) => x.isBond).reduce((s, x) => s + x.mktVal, 0);
    const rawEquityVal = rawMarketVal - rawBondVal;
    const totalAssetsRaw = rawMarketVal + cash;
    const postActionCash = cash + checkedProceeds;
    const totalAssetsPost = postActionEquityVal + postActionBondVal + postActionCash;

    return {
      cash,
      checkedProceeds,
      postActionCash,
      rawMarketVal,
      rawEquityVal,
      rawBondVal,
      rawTotalCost,
      rawTotalPnl: rawMarketVal - rawTotalCost,
      rawTotalRetPct: rawTotalCost > 0 ? ((rawMarketVal - rawTotalCost) / rawTotalCost) * 100 : 0,
      totalAssetsRaw,
      totalAssetsPost,
      postActionEquityVal,
      postActionBondVal,
      equityRatioRaw: totalAssetsRaw > 0 ? (rawEquityVal / totalAssetsRaw) * 100 : 0,
      equityRatioPost: totalAssetsPost > 0 ? (postActionEquityVal / totalAssetsPost) * 100 : 0,
      bondRatioPost: totalAssetsPost > 0 ? (postActionBondVal / totalAssetsPost) * 100 : 0,
      cashRatioPost: totalAssetsPost > 0 ? (postActionCash / totalAssetsPost) * 100 : 0,
      holdings: enrichedHoldings,
      actionPlan: enrichedPlan,
    };
  }

  /* -------------------- 分頁 1：晨報 ＆ 行動（含 120 日走勢量能互動圖＋水位儀表圖） -------------------- */
  function renderTaiexHistoryChart(tr) {
    const svgWrap = $('taiexHistorySvgWrap');
    const readout = $('taiexHoverReadout');
    const hist = tr?.history_120d || [];
    if (!hist.length) {
      svgWrap.innerHTML = `<div class="muted" style="padding:18px; text-align:center;">暫無歷史序列資料</div>`;
      return;
    }

    const w = 780;
    const h = 250;
    const padL = 54;
    const padR = 16;
    const padT = 14;
    const priceH = 152;
    const volTop = 180;
    const volH = 44;

    const allPrices = [];
    let maxVol = 1;
    hist.forEach((d) => {
      if (d[1]) allPrices.push(d[1]);
      if (d[3]) allPrices.push(d[3]);
      if (d[4]) allPrices.push(d[4]);
      if (d[5] > maxVol) maxVol = d[5];
    });
    const minP = Math.min(...allPrices) * 0.985;
    const maxP = Math.max(...allPrices) * 1.015;
    const spanP = Math.max(1, maxP - minP);

    const xOf = (i) => padL + (i / Math.max(1, hist.length - 1)) * (w - padL - padR);
    const yOfP = (p) => padT + (1 - (p - minP) / spanP) * priceH;
    const barW = Math.max(2, ((w - padL - padR) / hist.length) * 0.68);

    const makeLine = (colIdx) => {
      let dStr = '';
      hist.forEach((row, i) => {
        const val = row[colIdx];
        if (!val) return;
        dStr += `${dStr ? ' L' : 'M'}${xOf(i).toFixed(1)},${yOfP(val).toFixed(1)}`;
      });
      return dStr;
    };

    const closePath = makeLine(1);
    const ma60Path = makeLine(3);
    const ma240Path = makeLine(4);
    const areaPath = `${closePath} L${xOf(hist.length - 1).toFixed(1)},${(padT + priceH).toFixed(1)} L${xOf(0).toFixed(1)},${(padT + priceH).toFixed(1)} Z`;

    const yGrid = [0, 0.5, 1].map((t) => {
      const pVal = minP + spanP * t;
      const y = yOfP(pVal).toFixed(1);
      return `
        <line x1="${padL}" y1="${y}" x2="${w - padR}" y2="${y}" stroke="var(--border-subtle)" stroke-dasharray="3 3" />
        <text x="${padL - 6}" y="${Number(y) + 4}" text-anchor="end" fill="var(--text-muted)" font-size="10.5" font-family="var(--font-mono)">${fmtNum(pVal, 0)}</text>
      `;
    }).join('');

    const volBars = hist.map((row, i) => {
      const v = row[5] || 0;
      const bh = (v / maxVol) * volH;
      const x = xOf(i) - barW / 2;
      const y = volTop + volH - bh;
      const prevC = i > 0 ? hist[i - 1][1] : row[1];
      const isUp = row[1] >= prevC;
      const fill = v > (tr.ma20_turnover_yi || 6000) * 1.35
        ? '#f59e0b'
        : isUp
          ? 'rgba(248, 113, 113, 0.62)'
          : 'rgba(52, 211, 153, 0.58)';
      return `<rect x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="${barW.toFixed(1)}" height="${Math.max(1, bh).toFixed(1)}" fill="${fill}" rx="1" />`;
    }).join('');

    const xTicks = [0, Math.floor(hist.length * 0.25), Math.floor(hist.length * 0.5), Math.floor(hist.length * 0.75), hist.length - 1]
      .map((idx) => `<text x="${xOf(idx).toFixed(1)}" y="${h - 6}" text-anchor="middle" fill="var(--text-muted)" font-size="10.5" font-family="var(--font-mono)">${escapeHtml(hist[idx][0])}</text>`)
      .join('');

    svgWrap.innerHTML = `
      <svg id="taiexInteractiveSvg" viewBox="0 0 ${w} ${h}" role="img" aria-label="TAIEX 近120日收盤、季線、年線與成交量互動走勢圖">
        <defs>
          <linearGradient id="taiexAreaGrad" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stop-color="var(--brand-primary)" stop-opacity="0.28" />
            <stop offset="100%" stop-color="var(--brand-primary)" stop-opacity="0.01" />
          </linearGradient>
        </defs>
        ${yGrid}
        <path d="${areaPath}" fill="url(#taiexAreaGrad)" />
        <path d="${ma240Path}" fill="none" stroke="#10b981" stroke-width="2" stroke-dasharray="5 3" />
        <path d="${ma60Path}" fill="none" stroke="#f59e0b" stroke-width="2" />
        <path d="${closePath}" fill="none" stroke="var(--brand-primary)" stroke-width="2.6" />
        <line x1="${padL}" y1="${volTop}" x2="${w - padR}" y2="${volTop}" stroke="var(--border-subtle)" />
        <text x="${padL - 6}" y="${volTop + 12}" text-anchor="end" fill="var(--text-muted)" font-size="9.5">量(億)</text>
        ${volBars}
        ${xTicks}
        <line id="taiexCrossLine" x1="0" y1="${padT}" x2="0" y2="${volTop + volH}" stroke="var(--text-primary)" stroke-width="1" stroke-dasharray="3 3" visibility="hidden" />
        <circle id="taiexCrossDot" cx="0" cy="0" r="4.5" fill="var(--brand-primary)" stroke="var(--bg-surface)" stroke-width="2" visibility="hidden" />
      </svg>
    `;

    const formatRowReadout = (row) => {
      const b60 = row[3] ? (((row[1] / row[3]) - 1) * 100).toFixed(1) : '--';
      const b240 = row[4] ? (((row[1] / row[4]) - 1) * 100).toFixed(1) : '--';
      readout.innerHTML = `
        <span>📅 <strong>${escapeHtml(row[0])}</strong></span>
        <span>收盤 <strong style="color:var(--brand-primary);">${fmtNum(row[1], 0)}</strong></span>
        <span>季線 <strong style="color:#f59e0b;">${fmtNum(row[3], 0)}</strong> (${b60 > 0 ? '+' : ''}${b60}%)</span>
        <span>年線 <strong style="color:#10b981;">${fmtNum(row[4], 0)}</strong> (${b240 > 0 ? '+' : ''}${b240}%)</span>
        <span>量能 <strong>${fmtNum(row[5], 0)} 億</strong></span>
      `;
    };
    formatRowReadout(hist[hist.length - 1]);

    const svgEl = $('taiexInteractiveSvg');
    const crossLine = $('taiexCrossLine');
    const crossDot = $('taiexCrossDot');

    const onMove = (clientX) => {
      const rect = svgEl.getBoundingClientRect();
      const relX = ((clientX - rect.left) / rect.width) * w;
      const ratio = Math.max(0, Math.min(1, (relX - padL) / (w - padL - padR)));
      const idx = Math.round(ratio * (hist.length - 1));
      const row = hist[idx];
      if (!row) return;
      const cx = xOf(idx).toFixed(1);
      const cy = yOfP(row[1]).toFixed(1);
      crossLine.setAttribute('x1', cx);
      crossLine.setAttribute('x2', cx);
      crossLine.setAttribute('visibility', 'visible');
      crossDot.setAttribute('cx', cx);
      crossDot.setAttribute('cy', cy);
      crossDot.setAttribute('visibility', 'visible');
      formatRowReadout(row);
    };

    svgEl.addEventListener('mousemove', (e) => onMove(e.clientX));
    svgEl.addEventListener('touchmove', (e) => {
      if (e.touches?.[0]) onMove(e.touches[0].clientX);
    }, { passive: true });
    svgEl.addEventListener('mouseleave', () => {
      crossLine.setAttribute('visibility', 'hidden');
      crossDot.setAttribute('visibility', 'hidden');
      formatRowReadout(hist[hist.length - 1]);
    });
  }

  function renderMorningTab(snap) {
    const tr = state.market?.taiex_radar;
    if (tr) {
      $('taiexDateBadge').textContent = `TAIEX 收盤水位｜${tr.date}`;
      $('taiexCloseVal').textContent = fmtNum(tr.close, 2);
      const chgEl = $('taiexChangeVal');
      chgEl.textContent = `${fmtSigned(tr.change, 2)} (${fmtSigned(tr.change_pct, 2, '%')})`;
      chgEl.className = `num ${colorClass(tr.change)}`;

      const describeAverage = (days, average, bias) => {
        if (!average || !Number.isFinite(bias)) return `近 ${days} 日均線資料不足`;
        if (bias === 0) return `與近 ${days} 日均線持平`;
        return `${bias > 0 ? '高於' : '低於'}近 ${days} 日均線 ${fmtNum(Math.abs(bias), 1)}%`;
      };
      $('morningFacts').textContent = `加權指數收 ${fmtNum(tr.close)} 點，${describeAverage(60, tr.ma60, tr.bias_ma60)}，${describeAverage(240, tr.ma240, tr.bias_ma240)}。`;
      $('taiexSuggestedPct').textContent = `${tr.suggested_equity_pct}%`;
      const changes = tr.equity_adjustments;
      if (Array.isArray(changes)) {
        const steps = changes.map(([reason, delta]) =>
          `${reason}，${delta > 0 ? '加' : '減'} ${Math.abs(delta)} 個百分點`);
        const raw = changes.reduce((pct, entry) => pct + entry[1], tr.equity_base_pct);
        const rounded = raw !== tr.suggested_equity_pct ? '，套用 40%～85% 範圍及 5 個百分點級距後' : '';
        $('morningRule').textContent = `從 ${tr.equity_base_pct}% 起算。${steps.join('；') || '各項規則均未調整比重'}。${rounded ? rounded.slice(1) : '試算結果'}為 ${tr.suggested_equity_pct}%。`;
      } else {
        $('morningRule').textContent = `試算比重為 ${tr.suggested_equity_pct}%。這份快照未提供加減明細。`;
      }
      $('morningWatch').textContent = tr.ma60
        ? `下次收盤看指數是否${tr.bias_ma60 < 0 ? '回到' : '守住'}季線，再看近 20 日融資餘額的變動是否跨過加減分門檻（減少 180 億或增加 220 億）。`
        : '待季線資料齊備，再比較收盤位置。';

      $('tileMaBias').innerHTML = `<span class="${colorClass(tr.bias_ma60)}">${fmtSigned(tr.bias_ma60, 1, '%')}</span> / <span class="${colorClass(tr.bias_ma240)}">${fmtSigned(tr.bias_ma240, 1, '%')}</span>`;
      $('tileMaNote').textContent = `季線 ${fmtNum(tr.ma60, 0)}｜年線 ${fmtNum(tr.ma240, 0)}｜RSI ${fmtNum(tr.rsi14, 1)}`;

      $('tileVolumeHeat').textContent = `${fmtNum(tr.turnover_yi, 0)} 億 (${tr.vol_ratio}x)`;
      $('tileVolumeNote').textContent = `20日均量 ${fmtNum(tr.ma20_turnover_yi, 0)} 億・${tr.vol_heat_label}`;

      $('tileInst5d').innerHTML = `<span class="${colorClass(tr.total_inst_5d_yi)}">${fmtSigned(tr.total_inst_5d_yi, 1, ' 億')}</span>`;
      $('tileInstNote').textContent = `外資 ${fmtSigned(tr.foreign_5d_yi, 1)} 億｜投信 ${fmtSigned(tr.trust_5d_yi, 1)} 億`;

      $('tileMargin').textContent = `${fmtNum(tr.margin_yi, 0)} 億`;
      $('tileMarginNote').textContent = `5日 ${fmtSigned(tr.margin_5d_diff_yi, 1)} 億｜20日 ${fmtSigned(tr.margin_20d_diff_yi, 1)} 億`;

      renderTaiexHistoryChart(tr);
    }

    const gaugeWrap = $('waterVisualGaugeWrap');
    const wrap = $('waterAndChecklistContainer');
    const resetBtn = $('resetChecklistBtn');
    const suggestedPct = tr?.suggested_equity_pct ?? 65;

    if (!snap) {
      resetBtn.hidden = true;
      gaugeWrap.innerHTML = `
        <div class="chart-panel" style="display:flex; flex-wrap:wrap; align-items:center; justify-content:space-around; gap:14px;">
          ${buildGaugeSvg(suggestedPct, suggestedPct, '規則試算股票比重')}
          <div style="max-width:260px; font-size:0.82rem; color:var(--text-secondary);">
            <div style="font-weight:700; color:var(--text-primary); margin-bottom:4px;">股票占總資產的比重</div>
            黃線是本站規則的試算值。匯入部位後，指針會顯示你的股票比重；勾選減碼計畫可查看執行後的估算。
          </div>
        </div>
      `;
      wrap.innerHTML = `
        <div class="locked-placeholder">
          <div style="font-size:1.5rem;">🔒</div>
          <h3>尚未匯入本機部位資料</h3>
          <p>點擊下方貼上專屬 Base64/JSON 匯入碼，即可在瀏覽器本機解鎖「真實資金甜甜圈圖」、「減碼前後水位視覺柱」與「可打勾掛單連動表」。</p>
          <button type="button" class="btn btn-primary" data-open-vault="1">立即貼上本機匯入碼解鎖</button>
        </div>
      `;
    } else {
      resetBtn.hidden = false;
      const eqPct = snap.equityRatioPost;
      const bondPct = snap.bondRatioPost;
      const cashPct = snap.cashRatioPost;
      const rawEqPct = snap.equityRatioRaw;

      const donutSvg = buildDonutSvg(
        [
          { label: '台股現股曝險', value: snap.postActionEquityVal, color: '#0ea5e9', sub: `${fmtNum(Math.round(snap.postActionEquityVal / 10000))}萬` },
          { label: '美債防禦底座', value: snap.postActionBondVal, color: '#f59e0b', sub: `${fmtNum(Math.round(snap.postActionBondVal / 10000))}萬` },
          { label: '機動現金部位', value: snap.postActionCash, color: '#10b981', sub: `${fmtNum(Math.round(snap.postActionCash / 10000))}萬` },
        ],
        '總資產規模',
        `${fmtNum(Math.round(snap.totalAssetsPost / 10000))}萬`,
        166
      );

      gaugeWrap.innerHTML = `
        <div class="chart-panel">
          <div style="display:grid; grid-template-columns: repeat(auto-fit, minmax(180px, 1fr)); align-items:center; gap:12px;">
            <div style="display:flex; flex-direction:column; align-items:center;">
              ${buildGaugeSvg(eqPct, suggestedPct, '勾選後股票比重')}
            </div>
            <div style="display:flex; flex-direction:column; align-items:center;">
              ${donutSvg}
              <div class="chart-legend" style="margin-top:6px; margin-bottom:0; justify-content:center;">
                <span class="legend-item"><span class="legend-dot" style="background:#0ea5e9;"></span>股票 ${fmtNum(eqPct, 1)}%</span>
                <span class="legend-item"><span class="legend-dot" style="background:#f59e0b;"></span>美債 ${fmtNum(bondPct, 1)}%</span>
                <span class="legend-item"><span class="legend-dot" style="background:#10b981;"></span>現金 ${fmtNum(cashPct, 1)}%</span>
              </div>
            </div>
          </div>

          <!-- 減碼前 vs 減碼後 vs 大盤建議安全線 視覺橫條對照 -->
          <div style="margin-top:12px; padding-top:10px; border-top:1px solid var(--border-subtle); font-size:0.78rem;">
            <div style="display:flex; justify-content:space-between; margin-bottom:3px;">
              <span class="muted">減碼前原始股票水位</span><strong class="num">${fmtNum(rawEqPct, 1)}%</strong>
            </div>
            <div class="xray-bar-bg" style="height:9px; margin-bottom:8px;">
              <div class="xray-bar-fill" style="width:${Math.min(100, rawEqPct).toFixed(1)}%; background:#64748b;"></div>
            </div>
            <div style="display:flex; justify-content:space-between; margin-bottom:3px;">
              <span><strong>打勾執行後股票水位</strong>（對照黃線為規則試算值 ${suggestedPct}%）</span>
              <strong class="num" style="color:var(--brand-primary);">${fmtNum(eqPct, 1)}% (回收 +${fmtNum(Math.round(snap.checkedProceeds / 10000), 1)} 萬現金)</strong>
            </div>
            <div class="xray-bar-bg" style="height:11px; position:relative;">
              <div class="xray-bar-fill" style="width:${Math.min(100, eqPct).toFixed(1)}%; background:${eqPct > suggestedPct + 5 ? 'var(--tw-up)' : '#10b981'};"></div>
              <div style="position:absolute; top:0; bottom:0; left:${suggestedPct}%; width:2.5px; background:#fbbf24;" title="黃線為規則試算值 ${suggestedPct}%"></div>
            </div>
          </div>
        </div>
      `;

      const checklistHtml = snap.actionPlan.map((item) => `
        <label class="check-item ${item.isChecked ? 'checked' : ''}" for="chk-${escapeHtml(item.id)}">
          <input type="checkbox" id="chk-${escapeHtml(item.id)}" data-check-id="${escapeHtml(item.id)}" ${item.isChecked ? 'checked' : ''} />
          <div class="check-item-body">
            <div class="check-item-title">
              <span class="badge ${item.tag?.includes('分批') ? 'badge-gold' : 'badge-danger'}">${escapeHtml(item.tag || '減碼行動')}</span>
              <span class="title-text">${escapeHtml(item.code)} ${escapeHtml(item.name)}｜減碼 ${fmtNum(item.sellShares / 1000, item.sellShares % 1000 === 0 ? 0 : 2)} 張 (${fmtNum(item.sellShares)} 股)</span>
            </div>
            <div class="check-item-desc">${escapeHtml(item.note || '')}（參考現價 ${fmtNum(item.close, 2)} 元）</div>
          </div>
          <div class="check-item-cash">
            <div class="${item.isChecked ? 'down' : ''}">+${fmtNum(item.estNetProceeds)} 元</div>
            <div class="muted" style="font-size:0.72rem;">預估回收淨額</div>
          </div>
        </label>
      `).join('');

      wrap.innerHTML = `<div class="checklist-list">${checklistHtml}</div>`;
    }

    renderMorningInsider(snap);
    renderCountdowns();
  }

  function renderMorningInsider(snap) {
    const container = $('morningInsiderContainer');
    const transfers = state.market?.insider_alerts?.transfers || [];
    const pledgeLookup = state.market?.insider_alerts?.pledge_lookup || {};
    const highTransfers = transfers.filter((t) => t.risk_level === 'high');

    $('insiderCountBadge').textContent = `最新申報 ${transfers.length} 筆（直接賣壓 ${highTransfers.length} 筆）`;

    let personalBanner = '';
    if (snap) {
      const myCodes = new Set(snap.holdings.map((h) => h.code));
      const hitTransfers = transfers.filter((t) => myCodes.has(t.code));
      const hitPledges = snap.holdings
        .map((h) => ({ ...h, pledge: pledgeLookup[h.code]?.board_pledge_pct || 0 }))
        .filter((h) => h.pledge >= 30);

      if (hitTransfers.length === 0 && hitPledges.length === 0) {
        personalBanner = `
          <div style="padding:10px 13px; border-radius:10px; background:var(--safe-bg); color:var(--safe-text); font-size:0.83rem; font-weight:600; margin-bottom:12px;">
            ✅ 本機持股防雷掃描通過：您持有的 ${snap.holdings.length} 檔標的目前「0 檔大股東申報賣股」且「0 檔董監高質押異常 (>=30%)」。
          </div>
        `;
      } else {
        const msgs = [
          ...hitTransfers.map((t) => `${t.code} ${t.name} (${t.declarant} 申報 ${t.lots} 張)`),
          ...hitPledges.map((p) => `${p.code} ${p.name} (董監設質 ${p.pledge}%)`),
        ];
        personalBanner = `
          <div style="padding:10px 13px; border-radius:10px; background:var(--danger-bg); color:var(--danger-text); font-size:0.83rem; font-weight:600; margin-bottom:12px;">
            ⚠️ 本機持股內部人警戒：${escapeHtml(msgs.join('、'))}，請留意籌碼鬆動風險！
          </div>
        `;
      }
    }

    // 視覺化：申報轉讓預估賣壓橫條對比
    const topItems = transfers.slice(0, 5);
    const maxWan = Math.max(1, ...topItems.map((x) => x.est_value_wan || 100));
    const listHtml = topItems.length
      ? topItems.map((t) => {
          const pctW = Math.min(100, ((t.est_value_wan || 50) / maxWan) * 100);
          return `
            <div style="padding:10px 12px; border-radius:10px; background:var(--bg-surface-elevated); border:1px solid var(--border-subtle); margin-bottom:8px;">
              <div style="display:flex; justify-content:space-between; gap:10px; align-items:center;">
                <div>
                  <div style="font-weight:700; font-size:0.88rem;">
                    <span class="badge ${t.risk_level === 'high' ? 'badge-danger' : 'badge-warn'}">${escapeHtml(t.risk_tag)}</span>
                    ${escapeHtml(t.code)} ${escapeHtml(t.name)} — ${escapeHtml(t.declarant)}
                  </div>
                  <div class="muted" style="font-size:0.76rem; margin-top:2px;">
                    ${escapeHtml(t.role)}｜${escapeHtml(t.method)}｜占其持股 ${t.transfer_pct_of_holding ?? '--'}%
                  </div>
                </div>
                <div style="text-align:right; white-space:nowrap;">
                  <div class="num up" style="font-weight:700; font-size:0.9rem;">${fmtNum(t.lots, 0)} 張</div>
                  <div class="muted num" style="font-size:0.74rem;">約 ${t.est_value_wan ? fmtNum(t.est_value_wan, 0) + ' 萬' : '--'}</div>
                </div>
              </div>
              <div class="xray-bar-bg" style="height:6px; margin-top:7px;">
                <div class="xray-bar-fill" style="width:${pctW.toFixed(1)}%; background:var(--tw-up);"></div>
              </div>
            </div>
          `;
        }).join('')
      : `<div class="muted" style="padding:16px 0;">今日暫無最新大股東申報轉讓紀錄。</div>`;

    container.innerHTML = personalBanner + listHtml + `
      <div style="text-align:right; margin-top:6px;">
        <button type="button" class="btn" data-jump-tab="radar" style="font-size:0.78rem;">查看完整申報轉讓＆高設質防雷圖表 ➔</button>
      </div>
    `;
  }

  function renderCountdowns() {
    const now = new Date();
    const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    const msPerDay = 86400000;

    let revTarget = new Date(now.getFullYear(), now.getMonth(), 10);
    if (todayStart > revTarget) {
      revTarget = new Date(now.getFullYear(), now.getMonth() + 1, 10);
    }
    const revDays = Math.round((revTarget - todayStart) / msPerDay);
    const revPct = Math.max(5, Math.min(100, ((30 - revDays) / 30) * 100));

    const exSchedule = [
      { m: 1, d: 17, label: '0050 半年配 ＆ 0056 季配除息窗' },
      { m: 2, d: 18, label: '00679B 美債 ＆ 00878 季配除息窗' },
      { m: 3, d: 18, label: '00919 高息 ＆ 2330 台積電季配除息窗' },
      { m: 4, d: 18, label: '0056 元大高股息 Q2 除息窗' },
      { m: 5, d: 18, label: '00679B 美債 Q2 除息窗' },
      { m: 6, d: 16, label: '00919 ＆ 2330 台積電 Q2 除息窗' },
      { m: 7, d: 16, label: '0050、0056 ＆ 台股除權息旺季高峰' },
      { m: 8, d: 18, label: '00679B 美債 ＆ 食品傳產除息窗' },
      { m: 9, d: 17, label: '00919 ＆ 2330 台積電 Q3 除息窗' },
      { m: 10, d: 17, label: '0056 元大高股息 Q4 除息窗' },
      { m: 11, d: 17, label: '00679B 美債 Q4 除息窗' },
      { m: 12, d: 17, label: '00919 高息 ＆ 2330 台積電年末除息窗' },
    ];
    let nextEx = null;
    for (let offset = 0; offset <= 12; offset++) {
      const candYear = now.getFullYear() + Math.floor((now.getMonth() + offset) / 12);
      const candMonth = ((now.getMonth() + offset) % 12) + 1;
      const spec = exSchedule.find((x) => x.m === candMonth);
      if (spec) {
        const dt = new Date(candYear, candMonth - 1, spec.d);
        if (dt >= todayStart) {
          nextEx = { dt, days: Math.round((dt - todayStart) / msPerDay), label: spec.label };
          break;
        }
      }
    }
    const exPct = Math.max(8, Math.min(100, ((31 - (nextEx?.days ?? 15)) / 31) * 100));

    const cycleTarget = new Date(2027, 4, 1);
    const cycleDays = Math.round((cycleTarget - todayStart) / msPerDay);
    const monthsElapsed = Math.max(1, (now.getFullYear() - 2022) * 12 + (now.getMonth() + 1 - 10));
    const cyclePct = Math.min(100, (monthsElapsed / 55) * 100);

    $('countdownContainer').innerHTML = `
      <div class="countdown-card">
        <div>
          <span class="badge badge-brand">每月基本面檢核</span>
          <h3 style="margin:8px 0 2px; font-size:0.96rem;">每月 10 號月營收全數揭露日</h3>
          <div class="countdown-days">${revDays === 0 ? '今日截止！' : `倒數 ${revDays} 天`}</div>
          <div class="xray-bar-bg" style="height:7px; margin:6px 0 8px;">
            <div class="xray-bar-fill" style="width:${revPct.toFixed(0)}%;"></div>
          </div>
        </div>
        <p class="muted" style="margin:0; font-size:0.79rem;">
          目標日：${revTarget.getFullYear()}/${String(revTarget.getMonth() + 1).padStart(2, '0')}/10｜檢視持股單月 YoY 是否超越累計 YoY。
        </p>
      </div>

      <div class="countdown-card">
        <div>
          <span class="badge badge-safe">現金流再投入節點</span>
          <h3 style="margin:8px 0 2px; font-size:0.96rem;">${escapeHtml(nextEx?.label || '近期核心除息窗')}</h3>
          <div class="countdown-days">${nextEx?.days === 0 ? '今日除息！' : `倒數 ${nextEx?.days ?? '--'} 天`}</div>
          <div class="xray-bar-bg" style="height:7px; margin:6px 0 8px;">
            <div class="xray-bar-fill" style="width:${exPct.toFixed(0)}%; background:#10b981;"></div>
          </div>
        </div>
        <p class="muted" style="margin:0; font-size:0.79rem;">
          預估基準：${nextEx ? `${nextEx.dt.getFullYear()}/${String(nextEx.dt.getMonth() + 1).padStart(2, '0')}/${String(nextEx.dt.getDate()).padStart(2, '0')}` : '--'}｜領息後紀律回買 0050 滾雪球。
        </p>
      </div>

      <div class="countdown-card">
        <div>
          <span class="badge badge-gold">長波段費波那契進度 (${monthsElapsed}/55 個月)</span>
          <h3 style="margin:8px 0 2px; font-size:0.96rem;">2027/05 第 55 個月景氣觀察窗</h3>
          <div class="countdown-days">${cycleDays > 0 ? `倒數 ${cycleDays} 天` : '已進入觀察窗'}</div>
          <div class="xray-bar-bg" style="height:7px; margin:6px 0 8px;">
            <div class="xray-bar-fill gold" style="width:${cyclePct.toFixed(1)}%;"></div>
          </div>
        </div>
        <p class="muted" style="margin:0; font-size:0.79rem;">
          自 2022/10 低點起算已走 <strong>${cyclePct.toFixed(0)}% 週期（第 ${monthsElapsed} 個月）</strong>｜接近第 53～55 個月宜逐步鎖利降水位。
        </p>
      </div>
    `;
  }

  /* -------------------- 分頁 2：績效＆配置（盈虧雙向瀑布圖 ＋ 三大部位柱圖 ＋ 估值四象限氣泡圖） -------------------- */
  function renderBucketGroupedSvg(buckets, isDemo) {
    const w = 440;
    const h = 215;
    const padL = 48;
    const padR = 16;
    const padT = 28;
    const padB = 42;
    const maxV = Math.max(10, ...buckets.flatMap((b) => [b.costWan, b.valWan])) * 1.15;

    const groupW = (w - padL - padR) / buckets.length;
    const barW = Math.min(34, groupW * 0.28);

    const yOf = (v) => padT + (1 - v / maxV) * (h - padT - padB);
    const baseLine = h - padB;

    const barsSvg = buckets.map((b, i) => {
      const cx = padL + groupW * (i + 0.5);
      const yCost = yOf(b.costWan);
      const yVal = yOf(b.valWan);
      const hCost = Math.max(2, baseLine - yCost);
      const hVal = Math.max(2, baseLine - yVal);
      const isGain = b.valWan >= b.costWan;
      const valColor = isGain ? 'var(--tw-up)' : 'var(--tw-down)';
      const diffSign = b.valWan - b.costWan >= 0 ? '+' : '';

      return `
        <g data-tip="${escapeHtml(`${b.label}｜成本 ${fmtNum(b.costWan, 1)} 萬 ➔ 市值 ${fmtNum(b.valWan, 1)} 萬 (${diffSign}${fmtNum(b.valWan - b.costWan, 1)} 萬)`)}">
          <rect x="${(cx - barW - 3).toFixed(1)}" y="${yCost.toFixed(1)}" width="${barW}" height="${hCost.toFixed(1)}" fill="#64748b" opacity="0.72" rx="4" />
          <rect x="${(cx + 3).toFixed(1)}" y="${yVal.toFixed(1)}" width="${barW}" height="${hVal.toFixed(1)}" fill="${valColor}" rx="4" />
          <text x="${(cx + 3 + barW / 2).toFixed(1)}" y="${(yVal - 6).toFixed(1)}" text-anchor="middle" fill="${valColor}" font-size="10.5" font-weight="700" font-family="var(--font-mono)">${diffSign}${fmtNum(b.valWan - b.costWan, 0)}萬</text>
          <text x="${cx.toFixed(1)}" y="${h - 16}" text-anchor="middle" fill="var(--text-primary)" font-size="11.5" font-weight="600">${escapeHtml(b.shortLabel)}</text>
        </g>
      `;
    }).join('');

    const yTicks = [0, 0.5, 1].map((t) => {
      const v = maxV * t;
      const y = yOf(v).toFixed(1);
      return `
        <line x1="${padL}" y1="${y}" x2="${w - padR}" y2="${y}" stroke="var(--border-subtle)" stroke-dasharray="3 3" />
        <text x="${padL - 6}" y="${Number(y) + 4}" text-anchor="end" fill="var(--text-muted)" font-size="10" font-family="var(--font-mono)">${fmtNum(v, 0)}萬</text>
      `;
    }).join('');

    return `
      <div class="chart-panel-title">
        <span>📊 三大部位「投入成本 vs 目前市值」對比圖</span>
        ${isDemo ? '<span class="badge badge-gold">公開示意範本</span>' : '<span class="badge badge-brand">本機真實部位</span>'}
      </div>
      <div class="chart-legend">
        <span class="legend-item"><span class="legend-dot" style="background:#64748b;"></span>投入總成本</span>
        <span class="legend-item"><span class="legend-dot" style="background:var(--tw-up);"></span>獲利增值市值</span>
        <span class="legend-item"><span class="legend-dot" style="background:var(--tw-down);"></span>縮水虧損市值</span>
      </div>
      <div class="interactive-svg-wrap">
        <svg viewBox="0 0 ${w} ${h}" role="img" aria-label="三大部位投入成本與目前市值分組柱狀對比圖">
          ${yTicks}
          ${barsSvg}
        </svg>
      </div>
    `;
  }

  function renderDivergingPnlPanel(items, isDemo) {
    const sorted = [...items].sort((a, b) => b.pnlWan - a.pnlWan);
    const maxAbs = Math.max(1, ...sorted.map((x) => Math.abs(x.pnlWan)));

    const rowsHtml = sorted.map((it) => {
      const ratio = (Math.abs(it.pnlWan) / maxAbs) * 48; // 左右各最多 48%
      const isPos = it.pnlWan >= 0;
      const barHtml = isPos
        ? `<div class="diverging-bar-pos" style="left:50%; width:${ratio.toFixed(1)}%;"></div>`
        : `<div class="diverging-bar-neg" style="right:50%; width:${ratio.toFixed(1)}%;"></div>`;

      return `
        <div class="diverging-row" data-tip="${escapeHtml(`${it.name}｜未實現損益 ${fmtSigned(it.pnlWan, 1, ' 萬')} (${fmtSigned(it.retPct, 1, '%')})`)}">
          <div class="diverging-name">${escapeHtml(it.name)}</div>
          <div class="diverging-track">
            <div class="diverging-zero" style="left:50%;"></div>
            ${barHtml}
          </div>
          <div class="num ${isPos ? 'up' : 'down'}" style="text-align:right; font-weight:700;">
            ${fmtSigned(it.pnlWan, 1, '萬')}
          </div>
        </div>
      `;
    }).join('');

    return `
      <div class="chart-panel-title">
        <span>⚖️ 個股盈虧貢獻「正負雙向橫條圖」</span>
        ${isDemo ? '<span class="badge badge-gold">公開示意範本</span>' : '<span class="badge badge-brand">右紅賺・左綠賠</span>'}
      </div>
      <div class="chart-panel-sub">中軸向右為獲利功臣（紅）、向左為拖累失血點（綠），一眼鎖定汰弱目標</div>
      <div style="max-height:245px; overflow-y:auto; padding-right:4px;">
        ${rowsHtml}
      </div>
    `;
  }

  function renderValuationQuadrantChart(snap) {
    const wrap = $('valuationQuadrantSvgWrap');
    const badge = $('quadrantModeBadge');
    const tmMap = state.market?.ticker_metrics || {};

    let points = [];
    if (snap) {
      badge.textContent = '本機持股估值×趨勢象限（氣泡大小＝市值占比）';
      snap.holdings.forEach((h) => {
        const m = h.metrics || tmMap[h.code] || {};
        const xPePct = m.pe_pct_5y ?? (h.code.startsWith('00') ? 50 : null);
        const yBias60 = m.bias_ma60;
        if (xPePct !== null && yBias60 !== null && yBias60 !== undefined) {
          points.push({
            code: h.code,
            name: h.name,
            x: Math.max(3, Math.min(97, Number(xPePct))),
            y: Math.max(-24, Math.min(24, Number(yBias60))),
            rawBias: Number(yBias60),
            pe: m.pe,
            pePct: xPePct,
            weight: Math.max(5, Math.min(22, Math.sqrt(h.mktVal / snap.totalAssetsRaw) * 34)),
            isEtf: h.code.startsWith('00'),
          });
        }
      });
    } else {
      badge.textContent = '公開代表性權值龍頭象限（匯入後切換個人持股氣泡）';
      Object.values(tmMap).forEach((m) => {
        if (m.pe_pct_5y !== null && m.pe_pct_5y !== undefined && m.bias_ma60 !== null && m.bias_ma60 !== undefined) {
          points.push({
            code: m.code,
            name: m.name,
            x: Math.max(3, Math.min(97, Number(m.pe_pct_5y))),
            y: Math.max(-24, Math.min(24, Number(m.bias_ma60))),
            rawBias: Number(m.bias_ma60),
            pe: m.pe,
            pePct: m.pe_pct_5y,
            weight: 8.5,
            isEtf: false,
          });
        }
      });
    }

    if (!points.length) {
      wrap.innerHTML = `<div class="muted" style="padding:20px; text-align:center;">載入估值象限資料中...</div>`;
      return;
    }

    const w = 740;
    const h = 290;
    const padL = 52;
    const padR = 24;
    const padT = 22;
    const padB = 38;

    const xOf = (pct) => padL + (pct / 100) * (w - padL - padR);
    const yOf = (bias) => padT + ((25 - bias) / 50) * (h - padT - padB); // +25 top, -25 bottom
    const midX = xOf(50);
    const midY = yOf(0);

    const bubbles = points.map((pt) => {
      const cx = xOf(pt.x).toFixed(1);
      const cy = yOf(pt.y).toFixed(1);
      let fill = '#0ea5e9';
      if (pt.y >= 0 && pt.x <= 50) fill = '#ef4444'; // 強勢且便宜（黃金紅）
      else if (pt.y >= 0 && pt.x > 50) fill = '#f59e0b'; // 強勢高估動能
      else if (pt.y < 0 && pt.x > 60) fill = '#10b981'; // 偏貴且破季線（警戒綠）

      const tip = `${pt.code} ${pt.name}｜${pt.isEtf ? 'ETF均線位階' : `PE ${pt.pe ?? '--'}x (5年位階 ${pt.pePct}%)`}｜季線乖離 ${fmtSigned(pt.rawBias, 1, '%')}`;
      return `
        <g data-tip="${escapeHtml(tip)}" style="cursor:pointer;">
          <circle cx="${cx}" cy="${cy}" r="${pt.weight.toFixed(1)}" fill="${fill}" fill-opacity="0.72" stroke="#ffffff" stroke-width="1.3" />
          <text x="${cx}" y="${(Number(cy) - pt.weight - 4).toFixed(1)}" text-anchor="middle" fill="var(--text-primary)" font-size="10" font-weight="700">${escapeHtml(pt.name)}</text>
        </g>
      `;
    }).join('');

    wrap.innerHTML = `
      <svg viewBox="0 0 ${w} ${h}" role="img" aria-label="五年PE百分位與季線乖離四象限氣泡圖">
        <!-- 四象限底色區塊 -->
        <rect x="${padL}" y="${padT}" width="${midX - padL}" height="${midY - padT}" fill="rgba(239,68,68,0.06)" />
        <rect x="${midX}" y="${padT}" width="${w - padR - midX}" height="${midY - padT}" fill="rgba(245,158,11,0.05)" />
        <rect x="${padL}" y="${midY}" width="${midX - padL}" height="${h - padB - midY}" fill="rgba(14,165,233,0.05)" />
        <rect x="${midX}" y="${midY}" width="${w - padR - midX}" height="${h - padB - midY}" fill="rgba(16,185,129,0.07)" />

        <!-- 十字中軸線 -->
        <line x1="${midX}" y1="${padT}" x2="${midX}" y2="${h - padB}" stroke="var(--border-strong)" stroke-dasharray="4 4" />
        <line x1="${padL}" y1="${midY}" x2="${w - padR}" y2="${midY}" stroke="var(--border-strong)" stroke-width="1.4" />

        <!-- 四象限文字標籤 -->
        <text x="${padL + 10}" y="${padT + 16}" fill="var(--tw-up)" font-size="11" font-weight="700">🔥 左上：估值合理＋站上季線（黃金核心區）</text>
        <text x="${w - padR - 10}" y="${padT + 16}" text-anchor="end" fill="#f59e0b" font-size="11" font-weight="700">🚀 右上：強勢動能區（順勢續抱勿追高）</text>
        <text x="${padL + 10}" y="${h - padB - 10}" fill="var(--brand-primary)" font-size="11" font-weight="700">💎 左下：歷史低位階整理區（等待站回均線）</text>
        <text x="${w - padR - 10}" y="${h - padB - 10}" text-anchor="end" fill="var(--tw-down)" font-size="11" font-weight="700">⚠️ 右下：估值偏高＋跌破季線（優先汰弱區）</text>

        <!-- 座標刻度 -->
        <text x="${padL}" y="${h - 12}" fill="var(--text-muted)" font-size="10.5">PE 0% (極便宜)</text>
        <text x="${midX}" y="${h - 12}" text-anchor="middle" fill="var(--text-muted)" font-size="10.5">5年位階 50%</text>
        <text x="${w - padR}" y="${h - 12}" text-anchor="end" fill="var(--text-muted)" font-size="10.5">PE 100% (極昂貴)</text>
        <text x="${padL - 6}" y="${padT + 10}" text-anchor="end" fill="var(--text-muted)" font-size="10">+25%</text>
        <text x="${padL - 6}" y="${midY + 4}" text-anchor="end" fill="var(--text-primary)" font-size="10" font-weight="700">季線 0%</text>
        <text x="${padL - 6}" y="${h - padB}" text-anchor="end" fill="var(--text-muted)" font-size="10">-25%</text>

        ${bubbles}
      </svg>
    `;
  }

  function renderProfitTab(snap) {
    const mirrorEl = $('billMirrorContainer');
    const detailCard = $('holdingsDetailCard');
    const totalBadge = $('portfolioTotalSummaryBadge');
    const bucketChartPanel = $('bucketGroupedChartPanel');
    const pnlChartPanel = $('pnlWaterfallChartPanel');

    if (!snap) {
      detailCard.hidden = true;
      totalBadge.innerHTML = `<span class="badge badge-gold">公開教學範例模式</span>`;

      // 未匯入前亦呈現視覺化公開示意圖表，讓使用者先感受視覺效果
      bucketChartPanel.innerHTML = renderBucketGroupedSvg(
        [
          { label: '成長核心範例', shortLabel: '成長核心(60%)', costWan: 480, valWan: 595 },
          { label: '收息底座範例', shortLabel: '收息底座(20%)', costWan: 180, valWan: 215 },
          { label: '聽消息波段範例', shortLabel: '波段題材股', costWan: 320, valWan: 272 },
        ],
        true
      );
      pnlChartPanel.innerHTML = renderDivergingPnlPanel(
        [
          { name: '市值成長核心範例', pnlWan: 92.0, retPct: 24.5 },
          { name: '高息防禦ETF範例', pnlWan: 35.0, retPct: 19.4 },
          { name: '傳產低效股範例', pnlWan: -11.5, retPct: -8.2 },
          { name: '重倉景氣循環範例', pnlWan: -36.5, retPct: -13.8 },
        ],
        true
      );

      mirrorEl.innerHTML = `
        <div class="locked-placeholder">
          <div style="font-size:1.5rem;">🪞</div>
          <h3>匯入本機部位，立即將上方兩張圖切換為您的「真實帳單盈虧瀑布圖」</h3>
          <p>系統將自動計算您每一檔持股的真實賺賠金額與三大部位貢獻，1 秒看清獲利引擎與失血點！</p>
          <button type="button" class="btn btn-primary" data-open-vault="1">貼上本機匯入碼解鎖真實圖表</button>
        </div>
      `;
    } else {
      detailCard.hidden = false;
      totalBadge.innerHTML = `
        <span class="badge ${snap.rawTotalPnl >= 0 ? 'badge-danger' : 'badge-safe'}" style="font-size:0.84rem; padding:5px 12px;">
          現股總損益：${fmtSigned(snap.rawTotalPnl, 0, ' 元')} (${fmtSigned(snap.rawTotalRetPct, 2, '%')})
        </span>
      `;

      const bucketDefs = [
        {
          key: 'growth_core',
          title: '🚀 成長核心引擎',
          shortLabel: '成長核心',
          desc: '市值型 ETF / 台積電 / AI 權值核心',
          match: (h) => h.bucket === 'growth_core',
        },
        {
          key: 'dividend_base',
          title: '🛡️ 收息與防禦底座',
          shortLabel: '收息防禦底座',
          desc: '高息 ETF / 電信金融民生 / 美債20年',
          match: (h) => h.bucket === 'dividend_base' || h.bucket === 'bond_defensive',
        },
        {
          key: 'swing_trade',
          title: '🎢 聽消息 / 景氣循環波段股',
          shortLabel: '景氣波段股',
          desc: '高波動單一題材、記憶體鋼鐵零售網通',
          match: (h) => h.bucket !== 'growth_core' && h.bucket !== 'dividend_base' && h.bucket !== 'bond_defensive',
        },
      ];

      const bucketSummaryData = [];
      const bucketCardsHtml = bucketDefs.map((b) => {
        const items = snap.holdings.filter(b.match);
        const cost = items.reduce((s, x) => s + x.totalCost, 0);
        const val = items.reduce((s, x) => s + x.mktVal, 0);
        const pnl = val - cost;
        const ret = cost > 0 ? (pnl / cost) * 100 : 0;
        const shareOfEquity = snap.rawMarketVal > 0 ? (val / snap.rawMarketVal) * 100 : 0;
        const cls = colorClass(pnl);

        bucketSummaryData.push({
          label: b.title,
          shortLabel: b.shortLabel,
          costWan: cost / 10000,
          valWan: val / 10000,
        });

        const itemTags = items.map((x) =>
          `<span class="mini-tag">${escapeHtml(x.code)} ${escapeHtml(x.name)} <strong class="${colorClass(x.retPct)}">${fmtSigned(x.retPct, 1, '%')}</strong></span>`
        ).join('');

        return `
          <div class="bucket-card">
            <div style="display:flex; justify-content:space-between; align-items:flex-start; gap:6px;">
              <div>
                <h3 style="margin:0; font-size:0.98rem;">${b.title}</h3>
                <div class="muted" style="font-size:0.76rem;">${b.desc}</div>
              </div>
              <span class="badge badge-brand">占現股 ${fmtNum(shareOfEquity, 1)}%</span>
            </div>
            <div style="margin:14px 0 10px;">
              <div class="muted" style="font-size:0.76rem;">帳面未實現損益（總報酬率）</div>
              <div class="num ${cls}" style="font-size:1.38rem; font-weight:800;">
                ${fmtSigned(pnl, 0, ' 元')} <span style="font-size:0.95rem;">(${fmtSigned(ret, 2, '%')})</span>
              </div>
            </div>
            <div style="display:flex; justify-content:space-between; font-size:0.8rem; color:var(--text-secondary); margin-bottom:10px;">
              <span>投入成本：<strong class="num">${fmtNum(cost)}</strong></span>
              <span>目前市值：<strong class="num">${fmtNum(val)}</strong></span>
            </div>
            <div class="month-tags">${itemTags || '<span class="muted">無部位</span>'}</div>
          </div>
        `;
      }).join('');

      bucketChartPanel.innerHTML = renderBucketGroupedSvg(bucketSummaryData, false);
      pnlChartPanel.innerHTML = renderDivergingPnlPanel(
        snap.holdings.map((h) => ({
          name: `${h.code} ${h.name}`,
          pnlWan: h.pnl / 10000,
          retPct: h.retPct,
        })),
        false
      );

      mirrorEl.innerHTML = `<div class="grid-3">${bucketCardsHtml}</div>`;

      // 渲染完整明細表
      const sortedHoldings = [...snap.holdings].sort((a, b) => b.mktVal - a.mktVal);
      const rowsHtml = sortedHoldings.map((h) => {
        const m = h.metrics || {};
        const peText = m.pe ? `${fmtNum(m.pe, 1)}x (${m.pe_pct_5y ?? '--'}%)` : '--';
        const pbText = m.pb ? `${fmtNum(m.pb, 2)}x (${m.pb_pct_5y ?? '--'}%)` : '--';
        const biasText = (m.bias_ma60 !== null && m.bias_ma60 !== undefined)
          ? `<span class="${colorClass(m.bias_ma60)}">${fmtSigned(m.bias_ma60, 1, '%')}</span> / <span class="${colorClass(m.bias_ma240)}">${fmtSigned(m.bias_ma240, 1, '%')}</span>`
          : '--';
        const instText = (m.foreign_20d_lots !== null && m.foreign_20d_lots !== undefined)
          ? `<span class="${colorClass(m.foreign_20d_lots)}">${fmtSigned(m.foreign_20d_lots, 0)}</span> / <span class="${colorClass(m.trust_20d_lots)}">${fmtSigned(m.trust_20d_lots, 0)}</span>`
          : '--';

        return `
          <tr>
            <td>
              <strong>${escapeHtml(h.code)} ${escapeHtml(h.name)}</strong>
              <div class="muted" style="font-size:0.73rem;">市值占比 ${fmtNum((h.mktVal / snap.totalAssetsRaw) * 100, 1)}%</div>
            </td>
            <td class="right num">${fmtNum(h.shares)}</td>
            <td class="right num">${fmtNum(h.avgCost, 2)}</td>
            <td class="right num">
              <strong>${fmtNum(h.close, 2)}</strong>
              <div class="${colorClass(h.change_pct)}" style="font-size:0.73rem;">${fmtSigned(h.change_pct, 2, '%')}</div>
            </td>
            <td class="right num">${fmtNum(h.mktVal)}</td>
            <td class="right num ${colorClass(h.pnl)}">
              <strong>${fmtSigned(h.pnl, 0)}</strong>
              <div style="font-size:0.74rem;">${fmtSigned(h.retPct, 2, '%')}</div>
            </td>
            <td class="right num">${peText}</td>
            <td class="right num">${pbText}</td>
            <td class="right num">${biasText}</td>
            <td class="right num">${m.mdd_1y !== null && m.mdd_1y !== undefined ? fmtNum(m.mdd_1y, 1) + '%' : '--'} / ${m.rsi14 ?? '--'}</td>
            <td class="right num">${instText}</td>
          </tr>
        `;
      }).join('');

      $('holdingsFullTableWrap').innerHTML = `
        <table class="data-table">
          <thead>
            <tr>
              <th>標的代號 / 名稱</th>
              <th class="right">持有股數</th>
              <th class="right">成本均價</th>
              <th class="right">最新收盤</th>
              <th class="right">目前市值</th>
              <th class="right">未實現損益 (%)</th>
              <th class="right">PE (5年位階) <button type="button" class="th-help" data-concept="pe_pb_mdd_rsi" title="看懂 PE 與 5 年位階">?</button></th>
              <th class="right">PB (5年位階) <button type="button" class="th-help" data-concept="pe_pb_mdd_rsi" title="看懂 PB 股價淨值比">?</button></th>
              <th class="right">季線 / 年線乖離 <button type="button" class="th-help" data-concept="ma_bias" title="看懂季線與年線乖離">?</button></th>
              <th class="right">1Y MDD / RSI14 <button type="button" class="th-help" data-concept="pe_pb_mdd_rsi" title="看懂最大回撤 MDD 與 RSI">?</button></th>
              <th class="right">20日外資 / 投信(張) <button type="button" class="th-help" data-concept="market_chips" title="看懂外資與投信買賣超">?</button></th>
            </tr>
          </thead>
          <tbody>${rowsHtml}</tbody>
        </table>
      `;

      if (!state.simSyncedWithProfile) {
        const realWan = Math.round(snap.totalAssetsRaw / 10000);
        const slider = $('simInitialWan');
        if (slider && realWan >= 50 && realWan <= 3000) {
          slider.value = String(realWan);
          state.simSyncedWithProfile = true;
        }
      }
    }

    renderValuationQuadrantChart(snap);
    renderSim622();
  }

  function renderSim622() {
    const initWan = Number($('simInitialWan').value);
    const monWan = Number($('simMonthlyWan').value);
    const coreR = Number($('simCoreRet').value) / 100;
    const baseR = Number($('simBaseRet').value) / 100;
    const satR = Number($('simSatRet').value) / 100;
    const dragR = Number($('simDragRet').value) / 100;

    $('simInitialWanVal').textContent = `${fmtNum(initWan)} 萬`;
    $('simMonthlyWanVal').textContent = `${fmtNum(monWan, 1)} 萬`;
    $('simCoreRetVal').textContent = `${fmtNum(coreR * 100, 1)}%`;
    $('simBaseRetVal').textContent = `${fmtNum(baseR * 100, 1)}%`;
    $('simSatRetVal').textContent = `${fmtNum(satR * 100, 1)}%`;
    $('simDragRetVal').textContent = `${fmtNum(dragR * 100, 1)}%`;

    const blend622 = 0.6 * coreR + 0.2 * baseR + 0.2 * satR;
    const years = 5;
    const pts622 = [initWan];
    const ptsDrag = [initWan];

    let v622 = initWan;
    let vDrag = initWan;
    const mRate622 = Math.pow(1 + blend622, 1 / 12) - 1;
    const mRateDrag = Math.pow(1 + Math.max(-0.9, dragR), 1 / 12) - 1;

    for (let y = 1; y <= years; y++) {
      for (let m = 0; m < 12; m++) {
        v622 = v622 * (1 + mRate622) + monWan;
        vDrag = vDrag * (1 + mRateDrag) + monWan;
      }
      pts622.push(Number(v622.toFixed(1)));
      ptsDrag.push(Number(vDrag.toFixed(1)));
    }

    const end622 = pts622[years];
    const endDrag = ptsDrag[years];
    const diffWan = end622 - endDrag;

    $('sim622KpiRow').innerHTML = `
      <div class="stat-tile">
        <div class="stat-tile-label">6-2-2 紀律配置 5 年後終值</div>
        <div class="stat-tile-val up">${fmtNum(end622, 1)} 萬</div>
        <div class="stat-tile-note">組合加權年化約 ${fmtNum(blend622 * 100, 2)}%</div>
      </div>
      <div class="stat-tile">
        <div class="stat-tile-label">5 年多創造超額財富開口</div>
        <div class="stat-tile-val" style="color:var(--brand-primary);">${fmtSigned(diffWan, 1, ' 萬')}</div>
        <div class="stat-tile-note">對照未汰弱組合終值 ${fmtNum(endDrag, 1)} 萬</div>
      </div>
    `;

    $('sim622ChartBox').innerHTML = buildDualAreaScissorsSvg(
      pts622,
      ptsDrag,
      ['現在', '第1年', '第2年', '第3年', '第4年', '第5年'],
      '6-2-2 紀律核心配置',
      '未汰弱波段拖累組',
      'simGrad622'
    );
  }

  /* 升級版：附剪刀差陰影面積與懸停提示之雙曲線圖 */
  function buildDualAreaScissorsSvg(seriesA, seriesB, labels, nameA, nameB, gradId) {
    const w = 530;
    const h = 235;
    const padL = 54;
    const padR = 22;
    const padT = 28;
    const padB = 34;
    const allVals = [...seriesA, ...seriesB];
    const minV = Math.min(...allVals) * 0.94;
    const maxV = Math.max(...allVals) * 1.06 || 100;
    const span = Math.max(1, maxV - minV);

    const xOf = (i) => padL + (i / (labels.length - 1)) * (w - padL - padR);
    const yOf = (v) => padT + (1 - (v - minV) / span) * (h - padT - padB);

    const pathA = seriesA.map((v, i) => `${i === 0 ? 'M' : 'L'}${xOf(i).toFixed(1)},${yOf(v).toFixed(1)}`).join(' ');
    const pathB = seriesB.map((v, i) => `${i === 0 ? 'M' : 'L'}${xOf(i).toFixed(1)},${yOf(v).toFixed(1)}`).join(' ');

    // 剪刀差夾層多邊形面積
    const forwardA = seriesA.map((v, i) => `${xOf(i).toFixed(1)},${yOf(v).toFixed(1)}`).join(' L');
    const backwardB = [...seriesB].reverse().map((v, revIdx) => {
      const i = seriesB.length - 1 - revIdx;
      return `${xOf(i).toFixed(1)},${yOf(v).toFixed(1)}`;
    }).join(' L');
    const scissorsPoly = `M${forwardA} L${backwardB} Z`;

    const dotsA = seriesA.map((v, i) => {
      const gap = (v - seriesB[i]).toFixed(1);
      const tip = `${labels[i]}｜${nameA}：${fmtNum(v, 1)} 萬 vs ${nameB}：${fmtNum(seriesB[i], 1)} 萬（差距 ${gap >= 0 ? '+' : ''}${gap} 萬）`;
      return `<circle cx="${xOf(i).toFixed(1)}" cy="${yOf(v).toFixed(1)}" r="5" fill="var(--brand-primary)" stroke="var(--bg-surface)" stroke-width="1.5" data-tip="${escapeHtml(tip)}" style="cursor:pointer;" />`;
    }).join('');

    const dotsB = seriesB.map((v, i) =>
      `<circle cx="${xOf(i).toFixed(1)}" cy="${yOf(v).toFixed(1)}" r="3.5" fill="var(--text-muted)" />`
    ).join('');

    const xLabels = labels.map((lb, i) =>
      `<text x="${xOf(i).toFixed(1)}" y="${h - 10}" text-anchor="middle" fill="var(--text-muted)" font-size="10.5">${lb}</text>`
    ).join('');

    const yTicks = [0, 0.5, 1].map((t) => {
      const val = minV + span * t;
      const y = yOf(val).toFixed(1);
      return `
        <line x1="${padL}" y1="${y}" x2="${w - padR}" y2="${y}" stroke="var(--border-subtle)" stroke-dasharray="3 3" />
        <text x="${padL - 6}" y="${Number(y) + 4}" text-anchor="end" fill="var(--text-muted)" font-size="10.5" font-family="var(--font-mono)">${fmtNum(val, 0)}萬</text>
      `;
    }).join('');

    return `
      <svg viewBox="0 0 ${w} ${h}" role="img" aria-label="${nameA} 與 ${nameB} 複利剪刀差面積比較圖">
        <defs>
          <linearGradient id="${gradId}" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stop-color="var(--brand-primary)" stop-opacity="0.30" />
            <stop offset="100%" stop-color="var(--brand-primary)" stop-opacity="0.04" />
          </linearGradient>
        </defs>
        ${yTicks}
        <path d="${scissorsPoly}" fill="url(#${gradId})" />
        <path d="${pathB}" fill="none" stroke="var(--text-muted)" stroke-width="2.2" stroke-dasharray="5 4" />
        <path d="${pathA}" fill="none" stroke="var(--brand-primary)" stroke-width="3.2" />
        ${dotsB}
        ${dotsA}
        ${xLabels}
        <circle cx="${padL + 6}" cy="13" r="4.5" fill="var(--brand-primary)" />
        <text x="${padL + 15}" y="17" fill="var(--text-primary)" font-size="11" font-weight="700">${escapeHtml(nameA)}</text>
        <circle cx="${padL + 185}" cy="13" r="4" fill="var(--text-muted)" />
        <text x="${padL + 194}" y="17" fill="var(--text-secondary)" font-size="11">${escapeHtml(nameB)}</text>
      </svg>
    `;
  }

  /* -------------------- 分頁 3：邊際雷達（雙軌營收爆發長條圖 ＋ 加速×營益率氣泡圖 ＋ 高設質警戒橫條） -------------------- */
  function populateRadarIndustries() {
    const leaders = state.market?.marginal_leaders || [];
    const indSet = new Set(leaders.map((x) => x.industry).filter(Boolean));
    const sel = $('radarIndustrySelect');
    const current = sel.value;
    sel.innerHTML = `<option value="ALL">全部非營建產業 (${leaders.length})</option>` +
      [...indSet].sort().map((ind) => `<option value="${escapeHtml(ind)}">${escapeHtml(ind)}</option>`).join('');
    if ([...indSet].includes(current)) sel.value = current;
  }

  function renderRadarTab(snap) {
    const stats = state.market?.scan_stats || {};
    const leaders = state.market?.marginal_leaders || [];
    $('radarScanSubtitle').textContent =
      `已掃描全市場 ${fmtNum(stats.total_revenue_companies || 1989)} 檔月營收 (${stats.latest_rev_ym || '最新月'}) 與 ${fmtNum(stats.total_income_companies || 1988)} 檔財報｜自動排除 ${fmtNum(stats.excluded_construction_count || 0)} 檔建材營造與一次性交屋假象`;
    $('radarQualifiedBadge').textContent = `全市場 ${fmtNum(stats.qualified_accel_count || leaders.length)} 檔合格・精選前 ${leaders.length} 強`;

    const q = ($('radarSearchInput').value || '').trim().toLowerCase();
    const ind = $('radarIndustrySelect').value;
    const sortKey = $('radarSortSelect').value || 'accel_score';
    const myCodes = new Set((snap?.holdings || []).map((h) => h.code));

    const filtered = leaders
      .filter((item) => {
        if (ind !== 'ALL' && item.industry !== ind) return false;
        if (!q) return true;
        return (
          item.code.toLowerCase().includes(q) ||
          item.name.toLowerCase().includes(q) ||
          (item.industry || '').toLowerCase().includes(q)
        );
      })
      .sort((a, b) => (Number(b[sortKey]) || 0) - (Number(a[sortKey]) || 0));

    // 圖表 3A：前 8 強「累計 YoY vs 最新單月 YoY」雙軌爆發對比圖
    const top8 = filtered.slice(0, 8);
    const maxYoy = Math.max(50, ...top8.map((r) => Math.max(r.monthly_yoy || 0, r.cum_yoy || 0)));
    $('marginalDualBarPanel').innerHTML = `
      <div class="chart-panel-title">
        <span>🔥 前 8 強「最新單月 YoY vs 累計 YoY」雙軌加速圖</span>
      </div>
      <div class="chart-legend">
        <span class="legend-item"><span class="legend-dot" style="background:var(--tw-up);"></span>最新單月營收 YoY (衝刺斜率)</span>
        <span class="legend-item"><span class="legend-dot" style="background:#64748b;"></span>前月累計 YoY (原基準)</span>
      </div>
      <div>
        ${top8.map((r) => {
          const wMon = Math.max(4, Math.min(100, (Math.max(0, r.monthly_yoy) / maxYoy) * 100));
          const wCum = Math.max(2, Math.min(100, (Math.max(0, r.cum_yoy) / maxYoy) * 100));
          return `
            <div class="dual-bar-row" data-tip="${escapeHtml(`${r.code} ${r.name}｜單月 YoY +${r.monthly_yoy}% vs 累計 YoY ${fmtSigned(r.cum_yoy, 1, '%')}（邊際加速 +${r.accel_gap} pt）`)}">
              <div class="dual-bar-head">
                <span><strong>${escapeHtml(r.code)} ${escapeHtml(r.name)}</strong> <span class="muted" style="font-size:0.72rem;">${escapeHtml(r.industry)}</span></span>
                <span class="num up"><strong>單月 +${fmtNum(r.monthly_yoy, 1)}%</strong> <span class="muted">(加速 +${fmtNum(r.accel_gap, 0)}pt)</span></span>
              </div>
              <div class="dual-bar-tracks">
                <div class="dual-bar-line" style="width:${wMon.toFixed(1)}%; background:linear-gradient(90deg, #f97316, var(--tw-up));"></div>
                <div class="dual-bar-line" style="width:${wCum.toFixed(1)}%; background:#64748b; opacity:0.65;"></div>
              </div>
            </div>
          `;
        }).join('') || '<div class="muted">無符合條件標的</div>'}
      </div>
    `;

    // 圖表 3B：邊際加速差 (X) × Q3 營益率 (Y) 品質散佈氣泡圖
    const scatterItems = filtered.slice(0, 30);
    const sw = 460;
    const sh = 245;
    const spL = 44;
    const spR = 18;
    const spT = 20;
    const spB = 34;
    const maxGap = Math.max(60, ...scatterItems.map((x) => Math.min(220, x.accel_gap || 0))) * 1.08;
    const maxMargin = Math.max(25, ...scatterItems.map((x) => Math.min(60, x.op_margin || 0))) * 1.1;

    const sxOf = (g) => spL + (Math.min(maxGap, Math.max(0, g)) / maxGap) * (sw - spL - spR);
    const syOf = (m) => spT + (1 - Math.min(maxMargin, Math.max(0, m)) / maxMargin) * (sh - spT - spB);

    const scatterDots = scatterItems.map((r, idx) => {
      const cx = sxOf(r.accel_gap).toFixed(1);
      const cy = syOf(r.op_margin).toFixed(1);
      const rad = Math.max(5.5, Math.min(13, Math.log10((r.monthly_rev_yi || 1) + 1) * 6.5));
      const tip = `${r.code} ${r.name} (${r.industry})｜加速差 +${r.accel_gap}pt｜Q3 營益率 ${r.op_margin}%｜Q3 EPS ${r.eps}元`;
      return `
        <g data-tip="${escapeHtml(tip)}" style="cursor:pointer;">
          <circle cx="${cx}" cy="${cy}" r="${rad.toFixed(1)}" fill="${idx < 6 ? 'var(--tw-up)' : 'var(--brand-primary)'}" fill-opacity="0.72" stroke="#fff" stroke-width="1" />
          ${idx < 8 ? `<text x="${cx}" y="${(Number(cy) - rad - 3).toFixed(1)}" text-anchor="middle" fill="var(--text-primary)" font-size="9.5" font-weight="700">${escapeHtml(r.name)}</text>` : ''}
        </g>
      `;
    }).join('');

    $('marginalScatterPanel').innerHTML = `
      <div class="chart-panel-title">
        <span>💎 營收加速差 × Q3 營益率「真獲利品質氣泡圖」</span>
      </div>
      <div class="chart-panel-sub">越往右上角代表「營收爆發力強 ＋ 本業毛利營益率高」（氣泡大小＝當月營收規模）</div>
      <div class="interactive-svg-wrap">
        <svg viewBox="0 0 ${sw} ${sh}" role="img" aria-label="營收邊際加速差與營業利益率散佈圖">
          <rect x="${sxOf(maxGap * 0.35)}" y="${spT}" width="${sw - spR - sxOf(maxGap * 0.35)}" height="${syOf(15) - spT}" fill="rgba(239,68,68,0.07)" rx="6" />
          <text x="${sw - spR - 8}" y="${spT + 14}" text-anchor="end" fill="var(--tw-up)" font-size="10" font-weight="700">★ 右上黃金雙優區 (高加速+高營益率)</text>
          <line x1="${spL}" y1="${sh - spB}" x2="${sw - spR}" y2="${sh - spB}" stroke="var(--border-strong)" />
          <line x1="${spL}" y1="${spT}" x2="${spL}" y2="${sh - spB}" stroke="var(--border-strong)" />
          <text x="${(spL + sw - spR) / 2}" y="${sh - 8}" text-anchor="middle" fill="var(--text-muted)" font-size="10.5">邊際加速差 (單月YoY - 累計YoY, +pt) ➔</text>
          <text x="${spL - 6}" y="${spT + 8}" text-anchor="end" fill="var(--text-muted)" font-size="10">${fmtNum(maxMargin, 0)}%</text>
          <text x="${spL - 6}" y="${sh - spB}" text-anchor="end" fill="var(--text-muted)" font-size="10">0%</text>
          ${scatterDots}
        </svg>
      </div>
    `;

    // 表格明細
    $('marginalTableWrap').innerHTML = `
      <table class="data-table">
        <thead>
          <tr>
            <th>代號 / 名稱</th>
            <th>產業別</th>
            <th class="right">收盤 (漲跌)</th>
            <th class="right">單月 YoY <button type="button" class="th-help" data-concept="marginal_accel" title="看懂單月與累計 YoY">?</button></th>
            <th class="right">累計 YoY</th>
            <th class="right">邊際加速差 <button type="button" class="th-help" data-concept="marginal_accel" title="看懂邊際加速差">?</button></th>
            <th class="right">月增 MoM</th>
            <th class="right">Q3 EPS / 營益率 <button type="button" class="th-help" data-concept="marginal_accel" title="看懂 EPS 與營益率">?</button></th>
            <th class="right">綜合評分</th>
          </tr>
        </thead>
        <tbody>
          ${filtered.map((r) => `
            <tr>
              <td>
                <strong>${escapeHtml(r.code)} ${escapeHtml(r.name)}</strong>
                <span class="muted" style="font-size:0.72rem;">${r.market}</span>
                ${myCodes.has(r.code) ? '<span class="badge badge-brand">本機持股</span>' : ''}
                ${r.has_insider_sale ? '<span class="badge badge-danger">申報賣股</span>' : ''}
              </td>
              <td>${escapeHtml(r.industry)}</td>
              <td class="right num">
                ${fmtNum(r.close, 2)}
                <div class="${colorClass(r.change_pct)}" style="font-size:0.73rem;">${fmtSigned(r.change_pct, 2, '%')}</div>
              </td>
              <td class="right num up"><strong>${fmtSigned(r.monthly_yoy, 1, '%')}</strong></td>
              <td class="right num">${fmtSigned(r.cum_yoy, 1, '%')}</td>
              <td class="right num up"><strong>+${fmtNum(r.accel_gap, 1)} pt</strong></td>
              <td class="right num ${colorClass(r.mom)}">${fmtSigned(r.mom, 1, '%')}</td>
              <td class="right num">${fmtNum(r.eps, 2)} 元 / ${fmtNum(r.op_margin, 1)}%</td>
              <td class="right num"><span class="badge badge-brand">${fmtNum(r.accel_score, 1)}</span></td>
            </tr>
          `).join('') || '<tr><td colspan="9" class="muted" style="text-align:center; padding:20px;">無符合篩選條件之標的</td></tr>'}
        </tbody>
      </table>
    `;

    // 申報轉讓表
    const transfers = state.market?.insider_alerts?.transfers || [];
    $('insiderTransferTableWrap').innerHTML = `
      <table class="data-table" style="min-width:520px;">
        <thead>
          <tr>
            <th>標的</th>
            <th>申報人</th>
            <th>轉讓方式 <button type="button" class="th-help" data-concept="insider_pledge" title="分辨一般交易與贈與信託">?</button></th>
            <th class="right">申報張數</th>
            <th class="right">預估金額</th>
          </tr>
        </thead>
        <tbody>
          ${transfers.map((t) => `
            <tr>
              <td>
                <strong>${escapeHtml(t.code)} ${escapeHtml(t.name)}</strong>
                <div class="muted" style="font-size:0.72rem;">${escapeHtml(t.report_date)}</div>
              </td>
              <td>
                ${escapeHtml(t.declarant)}
                <div class="muted" style="font-size:0.72rem;">${escapeHtml(t.role)}</div>
              </td>
              <td><span class="badge ${t.risk_level === 'high' ? 'badge-danger' : 'badge-warn'}">${escapeHtml(t.risk_tag)}</span></td>
              <td class="right num up"><strong>${fmtNum(t.lots, 0)} 張</strong></td>
              <td class="right num">${t.est_value_wan ? fmtNum(t.est_value_wan, 0) + ' 萬' : '--'}</td>
            </tr>
          `).join('') || '<tr><td colspan="5" class="muted">目前無申報轉讓資料</td></tr>'}
        </tbody>
      </table>
    `;

    // 董監高設質視覺橫條 ＋ 表格
    const pledges = state.market?.insider_alerts?.high_pledge || [];
    $('highPledgeVisualBars').innerHTML = `
      <div class="chart-panel">
        <div class="chart-panel-sub" style="margin-bottom:8px;">前 6 名極端董監設質比例視覺警戒條（黃線 50% 警戒 / 紅底 >80% 斷頭高危）</div>
        ${pledges.slice(0, 6).map((p) => `
          <div style="margin-bottom:8px;">
            <div style="display:flex; justify-content:space-between; font-size:0.78rem; margin-bottom:2px;">
              <span><strong>${escapeHtml(p.code)} ${escapeHtml(p.name)}</strong> <span class="muted">(${fmtNum(p.pledge_lots)} 張質押)</span></span>
              <strong class="num up">${fmtNum(p.board_pledge_pct, 1)}%</strong>
            </div>
            <div class="xray-bar-bg" style="height:9px; position:relative;">
              <div class="xray-bar-fill" style="width:${Math.min(100, p.board_pledge_pct).toFixed(1)}%; background:linear-gradient(90deg, #f59e0b, #ef4444);"></div>
              <div style="position:absolute; left:50%; top:0; bottom:0; width:1.5px; background:#fbbf24;"></div>
            </div>
          </div>
        `).join('')}
      </div>
    `;

    $('highPledgeTableWrap').innerHTML = `
      <table class="data-table" style="min-width:520px;">
        <thead>
          <tr>
            <th>標的</th>
            <th class="right">全體董監設質比 <button type="button" class="th-help" data-concept="insider_pledge" title="看懂董監設質比">?</button></th>
            <th class="right">設質總張數</th>
            <th>最高質押內部人</th>
          </tr>
        </thead>
        <tbody>
          ${pledges.slice(0, 20).map((p) => `
            <tr>
              <td>
                <strong>${escapeHtml(p.code)} ${escapeHtml(p.name)}</strong>
                ${myCodes.has(p.code) ? '<span class="badge badge-danger">本機持股</span>' : ''}
              </td>
              <td class="right num"><span class="badge ${p.board_pledge_pct >= 50 ? 'badge-danger' : 'badge-warn'}">${fmtNum(p.board_pledge_pct, 1)}%</span></td>
              <td class="right num">${fmtNum(p.pledge_lots, 0)} 張</td>
              <td style="font-size:0.78rem;">${escapeHtml(p.max_insider_who || '--')} (${fmtNum(p.max_insider_pct, 1)}%)</td>
            </tr>
          `).join('')}
        </tbody>
      </table>
    `;
  }

  /* -------------------- 分頁 4：穿透 X 光（表面 vs 穿透並排雙圓環圖 ＋ 四大 ETF 100% 堆疊橫條圖） -------------------- */
  function renderXrayTab(snap) {
    const etfMeta = state.market?.etf_xray || {};
    const dualDonutEl = $('xrayDualDonutContainer');
    const compEl = $('xrayComparisonContainer');

    $('xraySurfaceBtn').classList.toggle('active', state.xrayMode === 'surface');
    $('xrayPenetratedBtn').classList.toggle('active', state.xrayMode === 'penetrated');

    // 準備雙圓環資料（未匯入時提供公開範本，匯入後計算本人真實穿透）
    let isDemo = false;
    let total = 10000000;
    let direct2330 = 350000;
    let etfTotalVal = 4400000;
    let otherTechIndiv = 3500000;
    let nonTechDirect = 1150000;
    let bondAndCash = 600000;
    let hidden2330 = 2100000;
    let hiddenOtherTech = 1350000;

    if (!snap) {
      isDemo = true;
    } else {
      total = snap.totalAssetsRaw;
      direct2330 = snap.holdings.find((h) => h.code === '2330')?.mktVal || 0;
      const techIndivCodes = new Set(['2330', '2317', '2408', '3702', '4906', '2454', '2308', '2382', '2303', '3034']);
      const directTechIndiv = snap.holdings
        .filter((h) => !h.code.startsWith('00') && techIndivCodes.has(h.code))
        .reduce((s, h) => s + h.mktVal, 0);
      otherTechIndiv = Math.max(0, directTechIndiv - direct2330);
      etfTotalVal = snap.holdings
        .filter((h) => h.code.startsWith('00') && !h.isBond)
        .reduce((s, h) => s + h.mktVal, 0);
      bondAndCash = snap.cash + snap.holdings.filter((h) => h.isBond).reduce((s, h) => s + h.mktVal, 0);
      nonTechDirect = Math.max(0, total - direct2330 - otherTechIndiv - etfTotalVal - bondAndCash);

      hidden2330 = 0;
      let hiddenTechTotal = 0;
      snap.holdings.forEach((h) => {
        const meta = etfMeta[h.code];
        if (meta) {
          hidden2330 += h.mktVal * (meta.tsmc_weight / 100);
          hiddenTechTotal += h.mktVal * (meta.ai_tech_weight / 100);
        }
      });
      hiddenOtherTech = Math.max(0, hiddenTechTotal - hidden2330);
    }

    const true2330 = direct2330 + hidden2330;
    const trueOtherTech = otherTechIndiv + hiddenOtherTech;
    const trueAllTech = true2330 + trueOtherTech;
    const trueNonTech = Math.max(0, total - trueAllTech - bondAndCash);

    const surfaceDonut = buildDonutSvg(
      [
        { label: '表面 2330 現股', value: direct2330, color: '#f59e0b' },
        { label: '台股 ETF 黑盒未拆解', value: etfTotalVal, color: '#64748b' },
        { label: '其他電子個股', value: otherTechIndiv, color: '#0ea5e9' },
        { label: '金融傳產民生', value: nonTechDirect, color: '#14b8a6' },
        { label: '美債與機動現金', value: bondAndCash, color: '#10b981' },
      ],
      '表面台積電占比',
      `${((direct2330 / total) * 100).toFixed(1)}%`,
      190
    );

    const penetratedDonut = buildDonutSvg(
      [
        { label: '穿透後真實 2330 台積電', value: true2330, color: '#f59e0b' },
        { label: '其他 AI / 半導體 / 電子', value: trueOtherTech, color: '#0ea5e9' },
        { label: '金融 / 電信 / 民生傳產', value: trueNonTech, color: '#14b8a6' },
        { label: '美債與機動現金', value: bondAndCash, color: '#10b981' },
      ],
      '穿透真實台積電',
      `${((true2330 / total) * 100).toFixed(1)}%`,
      190
    );

    dualDonutEl.innerHTML = `
      ${isDemo ? `<div style="margin-bottom:10px;"><span class="badge badge-gold">公開視覺範本模式：匯入本機部位後將自動替換為您真實資產的雙環 X 光圖</span></div>` : ''}
      <div class="dual-donut-grid">
        <div class="donut-box">
          <div style="font-weight:700; font-size:0.9rem; margin-bottom:8px;">📄 穿透前：券商表面帳單視角</div>
          ${surfaceDonut}
          <div class="chart-legend" style="margin-top:10px; justify-content:center;">
            <span class="legend-item"><span class="legend-dot" style="background:#f59e0b;"></span>2330現股 ${((direct2330 / total) * 100).toFixed(1)}%</span>
            <span class="legend-item"><span class="legend-dot" style="background:#64748b;"></span>ETF黑盒 ${((etfTotalVal / total) * 100).toFixed(1)}%</span>
            <span class="legend-item"><span class="legend-dot" style="background:#0ea5e9;"></span>其他電子 ${((otherTechIndiv / total) * 100).toFixed(1)}%</span>
          </div>
        </div>

        <div class="donut-box" style="border-color:var(--brand-primary);">
          <div style="font-weight:700; font-size:0.9rem; margin-bottom:8px; color:var(--brand-primary);">🔬 穿透後：X 光真實底層總曝險</div>
          ${penetratedDonut}
          <div class="chart-legend" style="margin-top:10px; justify-content:center;">
            <span class="legend-item"><span class="legend-dot" style="background:#f59e0b;"></span>真實台積電 ${((true2330 / total) * 100).toFixed(1)}%</span>
            <span class="legend-item"><span class="legend-dot" style="background:#0ea5e9;"></span>其他AI電子 ${((trueOtherTech / total) * 100).toFixed(1)}%</span>
            <span class="legend-item"><span class="legend-dot" style="background:#10b981;"></span>債＋現金 ${((bondAndCash / total) * 100).toFixed(1)}%</span>
          </div>
        </div>
      </div>
    `;

    if (!snap) {
      compEl.innerHTML = `
        <div class="locked-placeholder" style="padding:18px;">
          <p style="margin-bottom:10px;">點擊下方貼上本機匯入碼，即可精算您個人隱藏在 0050 / 00981A 內的「隱形台積電新台幣金額」與「真實 AI 電子總曝險百分比」。</p>
          <button type="button" class="btn btn-primary" data-open-vault="1">貼上本機匯入碼精算個人穿透金額</button>
        </div>
      `;
    } else {
      const surface2330Pct = (direct2330 / total) * 100;
      const true2330Pct = (true2330 / total) * 100;
      const surfaceTechPct = ((direct2330 + otherTechIndiv) / total) * 100;
      const trueTechPct = (trueAllTech / total) * 100;

      const isPen = state.xrayMode === 'penetrated';
      const rows = isPen
        ? [
            { label: '🔥 穿透後「真實 2330 台積電」總曝險（現股＋0050/00981A 內含）', val: true2330, pct: true2330Pct, gold: true },
            { label: '⚡ 穿透後「真實 AI / 半導體 / 電子股」總曝險（含全數台股 ETF 底層電子）', val: trueAllTech, pct: trueTechPct, gold: false },
            { label: '🏦 穿透後「金融 / 電信 / 食品民生傳產」真實占比', val: trueNonTech, pct: (trueNonTech / total) * 100, gold: false },
            { label: '🛡️ 美債 20 年 ETF ＋ 帳外機動現金緩衝', val: bondAndCash, pct: (bondAndCash / total) * 100, gold: false },
          ]
        : [
            { label: '📄 表面帳單「2330 台積電」現股直接占比（未計入 ETF 內含部位）', val: direct2330, pct: surface2330Pct, gold: true },
            { label: '📦 表面帳單「台股 ETF 合計 (0050/0056/00919/00981A)」模糊黑盒占比', val: etfTotalVal, pct: (etfTotalVal / total) * 100, gold: false },
            { label: '💻 表面帳單「電子個股直接持有 (鴻海/南亞科/大聯大/正文等)」占比', val: otherTechIndiv, pct: (otherTechIndiv / total) * 100, gold: false },
            { label: '🛡️ 美債 20 年 ETF ＋ 帳外機動現金緩衝', val: bondAndCash, pct: (bondAndCash / total) * 100, gold: false },
          ];

      compEl.innerHTML = `
        <div class="grid-2" style="margin-bottom:14px;">
          <div class="stat-tile">
            <div class="stat-tile-label">台積電 (2330) 表面帳單 vs X光穿透真實占比</div>
            <div class="stat-tile-val">
              <span class="muted">${fmtNum(surface2330Pct, 1)}%</span> ➔ <span style="color:var(--accent-gold);">${fmtNum(true2330Pct, 1)}%</span>
            </div>
            <div class="stat-tile-note">現股 ${fmtNum(Math.round(direct2330 / 10000))} 萬 ＋ ETF 隱形持有 ${fmtNum(Math.round(hidden2330 / 10000))} 萬 ＝ <strong>共 ${fmtNum(Math.round(true2330 / 10000))} 萬</strong></div>
          </div>
          <div class="stat-tile">
            <div class="stat-tile-label">AI / 半導體 / 電子股 表面個股 vs 穿透總曝險</div>
            <div class="stat-tile-val">
              <span class="muted">${fmtNum(surfaceTechPct, 1)}%</span> ➔ <span style="color:var(--brand-primary);">${fmtNum(trueTechPct, 1)}%</span>
            </div>
            <div class="stat-tile-note">穿透後總計 <strong>${fmtNum(Math.round(trueAllTech / 10000))} 萬</strong> 高度連動科技週期，故減碼弱勢記憶體/網通極為關鍵！</div>
          </div>
        </div>
        <div>
          ${rows.map((r) => `
            <div class="xray-bar-row">
              <div class="xray-bar-header">
                <span><strong>${r.label}</strong></span>
                <span class="num"><strong>${fmtNum(r.pct, 1)}%</strong> (${fmtNum(Math.round(r.val))} 元)</span>
              </div>
              <div class="xray-bar-bg">
                <div class="xray-bar-fill ${r.gold ? 'gold' : ''}" style="width:${Math.min(100, r.pct).toFixed(1)}%"></div>
              </div>
            </div>
          `).join('')}
        </div>
      `;
    }

    // 圖表 4B：四大 ETF 100% 堆疊結構橫條圖
    const etfCodes = ['0050', '0056', '00919', '00981A'];
    $('etfStackedChartPanel').innerHTML = `
      <div class="chart-panel-title">
        <span>📊 四大 ETF 底層產業含金量 100% 堆疊橫條對比</span>
      </div>
      <div class="chart-legend">
        <span class="legend-item"><span class="legend-dot" style="background:#f59e0b;"></span>2330 台積電</span>
        <span class="legend-item"><span class="legend-dot" style="background:#0ea5e9;"></span>其他 AI / 半導體 / 電子</span>
        <span class="legend-item"><span class="legend-dot" style="background:#14b8a6;"></span>金融控股</span>
        <span class="legend-item"><span class="legend-dot" style="background:#64748b;"></span>航運 / 傳產民生</span>
      </div>
      ${etfCodes.map((code) => {
        const info = etfMeta[code];
        if (!info) return '';
        const w2330 = info.tsmc_weight || 0;
        const wOtherTech = Math.max(0, (info.ai_tech_weight || 0) - w2330);
        const wFin = info.finance_weight || 0;
        const wNon = Math.max(0, 100 - w2330 - wOtherTech - wFin);
        return `
          <div class="stacked-bar-row">
            <div style="display:flex; justify-content:space-between; font-size:0.81rem; margin-bottom:4px;">
              <strong>${escapeHtml(info.code)} ${escapeHtml(info.name)} (${escapeHtml(info.type)})</strong>
              <span class="muted num">總電子含金量 ${fmtNum(info.ai_tech_weight, 1)}%</span>
            </div>
            <div class="stacked-bar-track">
              ${w2330 > 0 ? `<div class="stacked-seg" style="width:${w2330}%; background:#f59e0b;" data-tip="${code} 台積電權重：${w2330}%">${w2330 >= 8 ? `台積 ${w2330}%` : ''}</div>` : ''}
              <div class="stacked-seg" style="width:${wOtherTech}%; background:#0ea5e9;" data-tip="${code} 其他AI電子權重：${wOtherTech.toFixed(1)}%">電子 ${wOtherTech.toFixed(0)}%</div>
              <div class="stacked-seg" style="width:${wFin}%; background:#14b8a6;" data-tip="${code} 金融權重：${wFin}%">${wFin >= 8 ? `金融 ${wFin}%` : ''}</div>
              <div class="stacked-seg" style="width:${wNon}%; background:#64748b;" data-tip="${code} 傳產航運權重：${wNon.toFixed(1)}%">${wNon >= 10 ? `傳產 ${wNon.toFixed(0)}%` : ''}</div>
            </div>
          </div>
        `;
      }).join('')}
    `;

    // 四大 ETF 成分股卡片
    const userHoldMap = Object.fromEntries((snap?.holdings || []).map((h) => [h.code, h]));
    $('etfAnatomyGrid').innerHTML = etfCodes.map((code) => {
      const info = etfMeta[code];
      if (!info) return '';
      const myEtf = userHoldMap[code];
      const myVal = myEtf ? myEtf.mktVal : 0;

      return `
        <div class="bucket-card">
          <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:10px;">
            <div>
              <h3 style="margin:0; font-size:0.98rem;">${escapeHtml(info.code)} ${escapeHtml(info.name)}</h3>
              <div class="muted" style="font-size:0.76rem;">${escapeHtml(info.type)}｜AI電子權重 ${info.ai_tech_weight}%｜台積電 ${info.tsmc_weight}%</div>
            </div>
            ${myVal > 0 ? `<span class="badge badge-brand">本機市值 ${fmtNum(Math.round(myVal / 10000), 1)} 萬</span>` : `<span class="badge badge-gold">公開權重</span>`}
          </div>
          <table class="data-table" style="min-width:100%; font-size:0.8rem;">
            <thead>
              <tr>
                <th>前八大成分股</th>
                <th>產業角色</th>
                <th class="right">權重</th>
                ${myVal > 0 ? '<th class="right">穿透間接持有</th>' : ''}
              </tr>
            </thead>
            <tbody>
              ${info.top_holdings.map((th) => `
                <tr>
                  <td><strong>${escapeHtml(th.code)} ${escapeHtml(th.name)}</strong></td>
                  <td class="muted">${escapeHtml(th.sector)}</td>
                  <td class="right num">${fmtNum(th.weight, 1)}%</td>
                  ${myVal > 0 ? `<td class="right num">${fmtNum(Math.round((myVal * th.weight) / 100))} 元</td>` : ''}
                </tr>
              `).join('')}
            </tbody>
          </table>
        </div>
      `;
    }).join('');
  }

  /* -------------------- 分頁 5：股息複利（1~12 月現金流柱狀圖 ＋ 月曆 ＋ 10年剪刀差圖） -------------------- */
  function renderMonthlyDividendBarSvg(months, isUnlocked, curMonth) {
    const w = 740;
    const h = 215;
    const padL = 54;
    const padR = 20;
    const padT = 26;
    const padB = 34;

    const vals = months.map((m) => (isUnlocked ? Math.round(m.amount) : m.items.length));
    const maxV = Math.max(1, ...vals) * 1.18;
    const avgV = vals.reduce((s, v) => s + v, 0) / 12;

    const colW = (w - padL - padR) / 12;
    const barW = Math.min(34, colW * 0.58);
    const baseLine = h - padB;
    const yOf = (v) => padT + (1 - v / maxV) * (h - padT - padB);

    const bars = months.map((mc, i) => {
      const v = vals[i];
      const x = padL + colW * (i + 0.5) - barW / 2;
      const y = yOf(v);
      const bh = Math.max(2, baseLine - y);
      const isCur = mc.m === curMonth;
      const isPeak = v >= maxV * 0.6;
      const fill = isCur ? '#f59e0b' : isPeak ? 'var(--tw-up)' : 'var(--brand-primary)';
      const tip = isUnlocked
        ? `${mc.m} 月預估領息：NT$ ${fmtNum(v)} 元｜${mc.items.map((x) => x.text).join('、') || '當月無除息入帳'}`
        : `${mc.m} 月公開代表性除息標的：共 ${v} 檔 (${mc.items.map((x) => x.code).join('、')})`;

      return `
        <g data-tip="${escapeHtml(tip)}" style="cursor:pointer;">
          <rect x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="${barW.toFixed(1)}" height="${bh.toFixed(1)}" fill="${fill}" rx="5" />
          ${v > 0 ? `<text x="${(x + barW / 2).toFixed(1)}" y="${(y - 5).toFixed(1)}" text-anchor="middle" fill="var(--text-primary)" font-size="9.5" font-weight="700" font-family="var(--font-mono)">${isUnlocked ? (v >= 1000 ? (v / 1000).toFixed(1) + 'k' : v) : v + '檔'}</text>` : ''}
          <text x="${(x + barW / 2).toFixed(1)}" y="${h - 11}" text-anchor="middle" fill="${isCur ? '#f59e0b' : 'var(--text-muted)'}" font-size="11" font-weight="${isCur ? '800' : '600'}">${mc.m}月</text>
        </g>
      `;
    }).join('');

    const avgY = yOf(avgV).toFixed(1);

    return `
      <div class="chart-panel-title">
        <span>📊 ${isUnlocked ? '1～12 月預估現金股息柱狀分布圖（含月均線）' : '1～12 月台股熱門 ETF / 權值股除息熱度分布圖'}</span>
        <span class="badge badge-brand">${isUnlocked ? `月均現金流 $${fmtNum(Math.round(avgV))} 元` : '匯入後切換個人金額柱狀圖'}</span>
      </div>
      <div class="chart-legend">
        <span class="legend-item"><span class="legend-dot" style="background:var(--tw-up);"></span>旺季高峰月</span>
        <span class="legend-item"><span class="legend-dot" style="background:var(--brand-primary);"></span>常態季配月</span>
        <span class="legend-item"><span class="legend-dot" style="background:#f59e0b;"></span>當下月份</span>
        <span class="legend-item"><span class="legend-line" style="background:#10b981;"></span>月均基準虛線</span>
      </div>
      <div class="interactive-svg-wrap">
        <svg viewBox="0 0 ${w} ${h}" role="img" aria-label="1至12月股息分布柱狀圖">
          <line x1="${padL}" y1="${baseLine}" x2="${w - padR}" y2="${baseLine}" stroke="var(--border-strong)" />
          <line x1="${padL}" y1="${avgY}" x2="${w - padR}" y2="${avgY}" stroke="#10b981" stroke-width="1.6" stroke-dasharray="5 4" />
          <text x="${padL - 6}" y="${Number(avgY) + 4}" text-anchor="end" fill="#10b981" font-size="9.5" font-weight="700">月均</text>
          ${bars}
        </svg>
      </div>
    `;
  }

  function renderDividendTab(snap) {
    const divMeta = state.market?.dividend_meta || {};
    const curMonth = new Date().getMonth() + 1;
    const months = Array.from({ length: 12 }, (_, idx) => ({
      m: idx + 1,
      amount: 0,
      items: [],
    }));

    if (!snap) {
      $('dividendAnnualBadge').innerHTML = `<span class="badge badge-gold">公開配息時程模式</span>`;
      $('dividendSummaryRow').innerHTML = `
        <div class="locked-placeholder" style="padding:16px;">
          <p style="margin-bottom:10px;">匯入本機部位後，下方柱狀圖與月曆將自動乘上您的實際股數，精算 1～12 月預估領息金額、成本殖利率與月均被動現金流。</p>
          <button type="button" class="btn btn-primary" data-open-vault="1">貼上本機匯入碼計算專屬領息柱狀圖</button>
        </div>
      `;
      Object.entries(divMeta).forEach(([code, meta]) => {
        (meta.months || []).forEach((m) => {
          months[m - 1].items.push({ code, text: `${code} (${meta.freq})` });
        });
      });
      $('dividendBarChartPanel').innerHTML = renderMonthlyDividendBarSvg(months, false, curMonth);
    } else {
      let totalAnnualDiv = 0;
      snap.holdings.forEach((h) => {
        const meta = divMeta[h.code];
        if (!meta || !meta.months?.length || !meta.est_annual_dps) return;
        const annualCash = h.shares * meta.est_annual_dps;
        const perPayout = annualCash / meta.months.length;
        totalAnnualDiv += annualCash;
        meta.months.forEach((m) => {
          months[m - 1].amount += perPayout;
          months[m - 1].items.push({
            code: h.code,
            text: `${h.code} ${h.name} +${fmtNum(Math.round(perPayout))}`,
          });
        });
      });

      const yieldOnCost = snap.rawTotalCost > 0 ? (totalAnnualDiv / snap.rawTotalCost) * 100 : 0;
      const currentYield = snap.rawMarketVal > 0 ? (totalAnnualDiv / snap.rawMarketVal) * 100 : 0;

      $('dividendAnnualBadge').innerHTML = `
        <span class="badge badge-safe" style="font-size:0.84rem; padding:5px 12px;">
          全年預估總領息：NT$ ${fmtNum(Math.round(totalAnnualDiv))} 元
        </span>
      `;

      $('dividendSummaryRow').innerHTML = `
        <div class="grid-4">
          <div class="stat-tile">
            <div class="stat-tile-label">全年預估現金股息</div>
            <div class="stat-tile-val up">${fmtNum(Math.round(totalAnnualDiv))} 元</div>
            <div class="stat-tile-note">免賣股自然現金流</div>
          </div>
          <div class="stat-tile">
            <div class="stat-tile-label">平均每月被動現金流</div>
            <div class="stat-tile-val">${fmtNum(Math.round(totalAnnualDiv / 12))} 元/月</div>
            <div class="stat-tile-note">可全數定期回買 0050</div>
          </div>
          <div class="stat-tile">
            <div class="stat-tile-label">現股組合「成本殖利率」</div>
            <div class="stat-tile-val" style="color:var(--brand-primary);">${fmtNum(yieldOnCost, 2)}%</div>
            <div class="stat-tile-note">依原始總投入成本計</div>
          </div>
          <div class="stat-tile">
            <div class="stat-tile-label">現股組合「現價殖利率」</div>
            <div class="stat-tile-val">${fmtNum(currentYield, 2)}%</div>
            <div class="stat-tile-note">0050/2330 偏重資本利得</div>
          </div>
        </div>
      `;

      $('dividendBarChartPanel').innerHTML = renderMonthlyDividendBarSvg(months, true, curMonth);

      if (!state.dripSyncedWithProfile && totalAnnualDiv > 0) {
        const eqWan = Math.round(snap.rawMarketVal / 10000);
        const divWan = Number((totalAnnualDiv / 10000).toFixed(1));
        if (eqWan >= 50 && eqWan <= 3000) $('dripBaseWan').value = String(eqWan);
        if (divWan >= 2 && divWan <= 150) $('dripAnnualDivWan').value = String(divWan);
        state.dripSyncedWithProfile = true;
      }
    }

    $('dividendCalendarGrid').innerHTML = months.map((mc) => `
      <div class="month-cell ${mc.m === curMonth ? 'current-month' : ''}">
        <div>
          <div class="month-header">
            <span class="month-name">${mc.m} 月</span>
            ${mc.m === curMonth ? '<span class="badge badge-brand">本月</span>' : ''}
          </div>
          ${snap
            ? `<div class="month-amount">${mc.amount > 0 ? `$${fmtNum(Math.round(mc.amount))}` : '$0'}</div>`
            : `<div class="muted" style="font-size:0.76rem; margin-bottom:6px;">除息/配息觀察月</div>`}
        </div>
        <div class="month-tags">
          ${mc.items.length
            ? mc.items.map((it) => `<span class="mini-tag">${escapeHtml(it.text)}</span>`).join('')
            : '<span class="muted" style="font-size:0.73rem;">蓄力複利月</span>'}
        </div>
      </div>
    `).join('');

    renderDripSim();
  }

  function renderDripSim() {
    const baseWan = Number($('dripBaseWan').value);
    const divWan = Number($('dripAnnualDivWan').value);
    const r0050 = Number($('drip0050Return').value) / 100;
    const gDiv = Number($('dripDivGrowth').value) / 100;

    $('dripBaseWanVal').textContent = `${fmtNum(baseWan)} 萬`;
    $('dripAnnualDivWanVal').textContent = `${fmtNum(divWan, 1)} 萬`;
    $('drip0050ReturnVal').textContent = `${fmtNum(r0050 * 100, 1)}%`;
    $('dripDivGrowthVal').textContent = `${fmtNum(gDiv * 100, 1)}%`;

    const seriesSpend = [baseWan];
    const seriesReinvest = [baseWan];

    let principal = baseWan;
    let curDiv = divWan;
    let dripPool0050 = 0;
    let spentCashAccum = 0;

    for (let y = 1; y <= 10; y++) {
      principal = principal * (1 + gDiv);
      spentCashAccum += curDiv;
      seriesSpend.push(Number(principal.toFixed(1)));

      dripPool0050 = (dripPool0050 + curDiv) * (1 + r0050);
      seriesReinvest.push(Number((principal + dripPool0050).toFixed(1)));

      curDiv = curDiv * (1 + gDiv);
    }

    const endSpend = seriesSpend[10];
    const endReinvest = seriesReinvest[10];
    const gapWan = endReinvest - endSpend;

    $('dripKpiRow').innerHTML = `
      <div class="stat-tile">
        <div class="stat-tile-label">100% 回買 0050 十年後總資產</div>
        <div class="stat-tile-val up">${fmtNum(endReinvest, 1)} 萬</div>
        <div class="stat-tile-note">其中股息滾出 0050 部位達 ${fmtNum(dripPool0050, 1)} 萬</div>
      </div>
      <div class="stat-tile">
        <div class="stat-tile-label">對比「股息領現花掉」十年差距</div>
        <div class="stat-tile-val" style="color:var(--brand-primary);">+${fmtNum(gapWan, 1)} 萬</div>
        <div class="stat-tile-note">十年累計領現約 ${fmtNum(spentCashAccum, 1)} 萬，再投入多滾出 ${fmtNum(gapWan - spentCashAccum, 1)} 萬複利！</div>
      </div>
    `;

    $('dripChartBox').innerHTML = buildDualAreaScissorsSvg(
      seriesReinvest,
      seriesSpend,
      ['現在', 'Y1', 'Y2', 'Y3', 'Y4', 'Y5', 'Y6', 'Y7', 'Y8', 'Y9', 'Y10'],
      '100% 股息回買 0050 總資產',
      '股息領現花掉後剩餘本金',
      'dripGrad10Y'
    );
  }

  /* -------------------- 狀態列、主題、全域圖表懸浮提示與保險箱 -------------------- */
  function updatePrivacyBanner(snap) {
    const banner = $('privacyBanner');
    const txt = $('privacyBannerText');
    const openBtn = $('openVaultBtn');
    const bannerBtn = $('bannerImportBtn');

    if (!snap) {
      banner.className = 'privacy-banner locked';
      txt.innerHTML = `<span>🛡️ <strong>雲端零個資公開模式</strong>：GitHub 公開倉庫不含任何個人股數、成本或現金。點擊右側貼上本機匯入碼即可將全站圖表切換為您的真實部位。</span>`;
      openBtn.textContent = '🔑 匯入本機部位';
      openBtn.className = 'btn btn-primary';
      bannerBtn.textContent = '貼上本機匯入碼';
    } else {
      banner.className = 'privacy-banner unlocked';
      txt.innerHTML = `<span>✅ <strong>本機隱私部位已解鎖（僅存於此裝置 localStorage）</strong>：全站視覺圖表已綁定您的 <strong>${snap.holdings.length} 檔現股</strong>＋機動現金，即時總資產 <strong class="num">${fmtNum(snap.totalAssetsRaw)} 元</strong>。</span>`;
      openBtn.textContent = '🔐 本機已解鎖・管理';
      openBtn.className = 'btn btn-unlocked';
      bannerBtn.textContent = '管理 / 匯出備份碼';
    }
  }

  function renderAll() {
    const snap = computePortfolioSnapshot();
    updatePrivacyBanner(snap);
    renderMorningTab(snap);
    renderProfitTab(snap);
    renderRadarTab(snap);
    renderXrayTab(snap);
    renderDividendTab(snap);
  }

  function switchTab(tabName) {
    state.activeTab = tabName;
    document.querySelectorAll('.tab-panel').forEach((el) => {
      el.classList.toggle('active', el.id === `panel-${tabName}`);
    });
    document.querySelectorAll('.desktop-tab-btn, .mobile-tab-btn').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.tab === tabName);
    });
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }

  function applyTheme(theme) {
    const t = theme === 'light' ? 'light' : 'dark';
    document.documentElement.setAttribute('data-theme', t);
    $('themeIcon').textContent = t === 'dark' ? '☀️' : '🌙';
    const meta = $('metaThemeColor');
    if (meta) meta.setAttribute('content', t === 'dark' ? '#0A101D' : '#F4F6F9');
    try {
      localStorage.setItem(STORAGE_KEYS.THEME, t);
    } catch (_) {}
  }

  function lookupStockLabel(code) {
    const c = String(code || '').trim().toUpperCase();
    if (!c) return '輸入代號自動帶出名稱';
    const q = getLiveQuote(c);
    if (q && q.close !== null && q.name && q.name !== c) {
      return `${q.name} (現價 ${q.close})`;
    }
    return q?.name && q.name !== c ? q.name : '上市櫃代號';
  }

  function createHoldingFormRowHtml(h = {}) {
    const code = h.code || '';
    const shares = h.shares || '';
    const avgCost = h.avgCost || '';
    const bucket = h.bucket || 'auto';
    return `
      <div class="vault-holding-row">
        <div class="vault-field">
          <label>代號 · <span class="v-stock-label" style="color:var(--brand-primary); font-weight:600;">${escapeHtml(lookupStockLabel(code))}</span></label>
          <input type="text" class="v-code num" placeholder="如 0050、2330" value="${escapeHtml(code)}" />
        </div>
        <div class="vault-field">
          <label>持有股數（1張=1000股）</label>
          <input type="number" class="v-shares num" min="1" step="1" placeholder="如 1000" value="${escapeHtml(shares)}" />
        </div>
        <div class="vault-field">
          <label>買進均價（元/股）</label>
          <input type="number" class="v-avg num" min="0" step="0.01" placeholder="如 85.5" value="${escapeHtml(avgCost)}" />
        </div>
        <div class="vault-field">
          <label>部位角色分類</label>
          <select class="v-bucket">
            <option value="auto" ${bucket === 'auto' ? 'selected' : ''}>✨ 系統自動分類</option>
            <option value="growth_core" ${bucket === 'growth_core' ? 'selected' : ''}>🚀 成長核心</option>
            <option value="dividend_base" ${bucket === 'dividend_base' ? 'selected' : ''}>🛡️ 收息防禦底座</option>
            <option value="swing_trade" ${bucket === 'swing_trade' ? 'selected' : ''}>🎢 波段觀察股</option>
          </select>
        </div>
        <div style="padding-top:14px; text-align:right;">
          <button type="button" class="btn btn-icon v-remove-row" title="刪除此檔">✕</button>
        </div>
      </div>
    `;
  }

  function setVaultPaneMode(mode) {
    const isForm = mode === 'form';
    $('vaultTabFormBtn').classList.toggle('active', isForm);
    $('vaultTabCodeBtn').classList.toggle('active', !isForm);
    $('vaultFormPane').hidden = !isForm;
    $('vaultCodePane').hidden = isForm;
  }

  function populateVaultForm(prof) {
    $('vaultCashInput').value = prof ? String(prof.cash || 0) : '0';
    const wrap = $('vaultHoldingRowsWrap');
    if (prof && prof.holdings?.length) {
      wrap.innerHTML = prof.holdings.map((h) => createHoldingFormRowHtml(h)).join('');
    } else {
      wrap.innerHTML = createHoldingFormRowHtml({});
    }
  }

  function collectProfileFromForm() {
    const cash = Math.max(0, Number($('vaultCashInput').value || 0));
    const rowEls = document.querySelectorAll('#vaultHoldingRowsWrap .vault-holding-row');
    const holdings = [];
    rowEls.forEach((row) => {
      const code = String(row.querySelector('.v-code')?.value || '').trim().toUpperCase();
      const shares = Number(row.querySelector('.v-shares')?.value || 0);
      const avgCost = Number(row.querySelector('.v-avg')?.value || 0);
      const rawBucket = row.querySelector('.v-bucket')?.value || 'auto';
      if (!code || shares <= 0) return;
      const q = getLiveQuote(code);
      const refAvg = avgCost > 0 ? avgCost : (q.close || 0);
      const existing = state.profile?.holdings?.find((x) => x.code === code);
      const totalCost = existing && Math.abs(existing.avgCost - refAvg) < 0.015 && existing.shares === shares
        ? existing.totalCost
        : Math.round(shares * refAvg);
      holdings.push({
        code,
        name: (q.name && q.name !== code) ? q.name : (existing?.name || code),
        shares,
        totalCost,
        avgCost: Number(refAvg.toFixed(2)),
        bucket: rawBucket === 'auto' ? inferBucket(code) : rawBucket,
      });
    });

    if (!holdings.length) {
      throw new Error('請至少填寫一檔有效股票代號與股數（或切換至右側貼上 Base64 匯入碼）');
    }

    const heldCodes = new Set(holdings.map((h) => h.code));
    const keptCustomPlan = (state.profile?.actionPlan || []).filter(
      (p) => heldCodes.has(p.code) && !String(p.id || '').startsWith('auto-')
    );
    const coveredByCustom = new Set(keptCustomPlan.map((p) => p.code));
    const extraAutoPlan = buildAutoActionPlan(holdings.filter((h) => !coveredByCustom.has(h.code)));

    return {
      version: '3.0',
      cash,
      holdings,
      actionPlan: [...keptCustomPlan, ...extraAutoPlan],
    };
  }

  function openVaultModal(preferCodeMode = false) {
    const modal = $('vaultModal');
    const msg = $('vaultFeedbackMsg');
    msg.textContent = '';
    populateVaultForm(state.profile);
    if (state.profile) {
      $('vaultImportTextarea').value = encodeUtf8Base64(state.profile);
    } else {
      $('vaultImportTextarea').value = '';
    }
    setVaultPaneMode(preferCodeMode ? 'code' : 'form');
    modal.classList.add('open');
  }

  /* -------------------- 白話投資原理小教室知識庫 (12 大核心主題) -------------------- */
  const CONCEPT_LIBRARY = {
    ma_bias: {
      chip: '1. 季線・年線與乖離率',
      category: '大盤與趨勢溫度計',
      title: '什麼是「季線 (MA60)・年線 (MA240)」與「乖離率」？',
      oneLiner: '均線就是「過去一段時間大家的平均買進成本」；乖離率則是「現在股價跑離平均成本有多遠」，就像溜狗時小狗離主人牽繩的距離！',
      principle: '• 季線 (MA60)：過去 60 個交易日（約 3 個月）的平均收盤價，代表「中期趨勢生命線」。股價在季線之上，代表近一季買進的人平均是賺錢的；一旦跌破季線（負乖離），這批人全部變成套牢冤魂，股價反彈回季線時他們會搶著賣出解套，形成壓力。\n• 年線 (MA240)：過去 240 個交易日（約 1 年）的平均成本，是機構法人公認的「長線牛熊分界線」。',
      rules: [
        '🟢 站上季線且乖離在 0% ～ +6%：最舒服的多頭健康漫步區，核心持股安心續抱。',
        '🔴 年線正乖離超過 +15% ～ +20%：小狗跑離主人太遠了！市場過度樂觀，隨時容易拉回修正，切忌追高並應分批減碼弱勢股。',
        '🟡 跌破季線但還在年線之上（季線負乖離）：短中期進入整理修正，這時要「汰弱留強」，把破線虧損的波段股逢反彈減碼。',
        '💎 大盤跌破年線（年線負乖離）：歷史級恐慌特價區！別人恐懼時，正是動用機動現金分批低接 0050 的黃金時刻。',
      ],
      action: '看盤先看位置再決定動作：不看均線位置就憑感覺買賣，最容易在乖離過大時追在山頂、在跌回年線支撐時砍在阿呆谷！',
    },
    market_chips: {
      chip: '2. 量能・三大法人・融資',
      category: '市場籌碼與散戶溫度',
      title: '成交量熱度、三大法人與「融資餘額」怎麼看？',
      oneLiner: '股價是錢堆出來的！「三大法人」是市場裡最有錢的專業大戶，「融資」則是借錢買股的散戶；跟緊大戶、避開散戶一窩蜂借錢過熱，勝率就過半！',
      principle: '• 成交量熱度（量能比）：拿今天大盤成交金額除以過去 20 天平均量。高檔突然放大到 1.45 倍以上叫「爆量」，往往是大戶趁熱鬧把股票倒給散戶。\n• 三大法人：指「外資（國際基金，最影響台積電與權值股）」、「投信（國內ETF與基金經理人，最愛買中小型成長股）」、「自營商（券商短線部位）」。\n• 融資餘額：散戶向券商「借錢開槓桿（自備4成、借6成）」買股票的總欠款。借錢的人心態最浮躁，一跌就會怕、大跌就會被券商強制賣股（斷頭）。',
      rules: [
        '🔴 警訊組合：大盤高檔爆大量 ＋ 外資連續大賣 ＋ 融資餘額近 20 日暴增超過 200 億 ➔ 典型「大人偷溜、散戶借錢接刀」，必須提高現金水位！',
        '🟢 轉機組合：大盤大跌後量縮（沒人想賣了）＋ 融資餘額大減清洗乾淨 ＋ 投信/外資開始轉買 ➔ 籌碼沉澱完畢，底部近了！',
      ],
      action: '不用每天盯著法人買幾張而緊張，重點看「連續 5～20 天的累積方向」：優先抱緊外資或投信站在買方的核心股，避開法人一路倒貨、融資卻一直增加的弱勢股。',
    },
    position_sizing: {
      chip: '3. 水位控管＆分批減碼',
      category: '資金風控與人性克服',
      title: '為什麼要控管「持股水位」？為什麼減碼要「分批留底倉」？',
      oneLiner: '留有現金，大跌時你是拿著購物袋去百貨公司週年慶掃貨的貴賓；滿手股票沒現金，大跌時你只能看著帳單失眠！',
      principle: '散戶最常犯兩個極端錯誤：第一是永遠把錢買滿（100% 持股），遇到股災完全沒子彈買便宜的 0050；第二是單一景氣股買太重套牢後，因為「怕一賣掉就漲回來（賣飛恐懼）」而完全不敢動，結果從小賠抱成腰斬！\n「逢反彈分批減碼、留小部分底倉（例如 7 張分兩批減 4 張、留 3 張）」是專治人性心魔的專業處方：漲上去你還有底倉可以跟著解套開心；萬一繼續跌，你已經把大半資金救出來了！',
      rules: [
        '🔵 股票水位高於系統建議上限（如 >70%~80%）：趁盤勢反彈，優先勾選減碼「破線弱勢股」與「占總資產過高的單一景氣股」。',
        '🟢 機動現金維持 15%～30%：平時看似少賺一點點，但只要遇到一年 1～2 次的大回檔，這筆現金低接創造的超額報酬遠勝平時死抱弱勢股。',
      ],
      action: '在分頁 1 直接試著「打勾」每一筆減碼單，親眼看看圓環圖裡的現金緩衝怎麼變厚、股票風險怎麼降回安全綠區，照表掛單就不會被盤中情緒左右！',
    },
    cycle_55m: {
      chip: '4. 10號營收＆第55個月窗',
      category: '台股時間節奏密碼',
      title: '為什麼要盯「每月 10 號」與「2027/05 第 55 個月觀察窗」？',
      oneLiner: '台股有兩個超準的生理時鐘：小週期看「每月 10 號月營收體檢」，大週期看「約 55 個月一次的景氣牛熊大循環」！',
      principle: '• 每月 10 號月營收（台灣獨有優勢！）：美股一季才公布一次財報，但台灣法律規定上市櫃公司「每個月 10 號前」必須公布上個月營業額！讓你每個月都能提早發現誰訂單暴增、誰業績衰退。\n• 第 55 個月景氣觀察窗：回顧台股歷史與國發會景氣循環，從空頭大底部起算（本輪起點為 2022 年 10 月加權指數 12,629 點），經歷復甦、成長到過熱榮景頂峰，往往落在費波那契時間序列第 52～55 個月前後（即 2027 年春季至 5 月附近）。',
      rules: [
        '📅 每月 1～10 號：打開本系統分頁 3「邊際雷達」，檢查有沒有新冒出來的營收加速黑馬，同時檢查手中個股營收有沒有連月衰退。',
        '⏳ 接近第 52～55 個月（2027 上半年）：當市場人人都在喊萬里無雲時，記得逐步把波段獲利鎖進美債與現金底座，不當最後一棒！',
      ],
      action: '時間倒數計時器的目的不是預測哪一天會崩盤，而是提醒自己「現在處於春夏秋冬哪個季節」——春天勇敢播種、深秋記得收割！',
    },
    three_buckets: {
      chip: '5. 帳單照妖鏡三大部位',
      category: '獲利結構診斷',
      title: '什麼是「成長核心 vs 收息底座 vs 聽消息波段股」？',
      oneLiner: '把投資組合想像成一支球隊：前鋒負責得分（成長核心）、後衛負責守門發薪水（收息底座），最怕請了一堆不防守又狂失誤的臨時工（聽消息景氣波段股）！',
      principle: '• 🚀 成長核心（如 0050、2330 台積電）：跟著台灣最強前 50 大企業與全球 AI 生產力一起長大，是讓資產翻倍的真正引擎。\n• 🛡️ 收息與防禦底座（如 0056、00919、中華電、金融、美債 20 年）：波動較溫和，每年穩定配發股息現金流，大盤震盪時幫你穩住心態。\n• 🎢 聽消息／景氣循環波段股（如記憶體、鋼鐵、面板、航運、題材中小型股）：獲利高度看報價臉色，報價好時新聞天天吹捧，等散戶重倉買進往往已是景氣高點，一跌就是三、五成！',
      rules: [
        '✅ 健康帳單：成長核心占最大宗並創造主要正報酬，收息底座穩定正貢獻，波段股即使看錯也只占總資金極小比例（不傷筋骨）。',
        '⚠️ 危險帳單：單一檔景氣循環股投入金額竟然跟 0050 一樣大！一旦逆風就會把核心股賺的錢全部賠光。',
      ],
      action: '到分頁 2 看一眼「正負雙向橫條圖」：把左邊綠色虧損長條透過分批減碼瘦身，把回收的錢轉去右邊紅色長條的核心資產，你的資產曲線就會立刻脫胎換骨！',
    },
    pe_pb_mdd_rsi: {
      chip: '6. PE/PB位階・MDD・RSI',
      category: '個股估值與風險指標',
      title: '一次看懂：5 年 PE/PB 百分位、1Y MDD 最大回撤與 RSI14',
      oneLiner: 'PE/PB 位階告訴你「現在買貴還是買便宜」；MDD 告訴你「最痛會跌多深」；RSI 告訴你「短線大家是不是搶過頭了」！',
      principle: '• 本益比 (PE) 與 5 年位階 (%)：PE＝股價 ÷ 每股盈餘（回本年數）。但不同產業合理 PE 不同（台積電 20 倍算合理、傳產 20 倍可能太貴），所以直接看「5 年歷史位階 %」最準！例如位階 25% 代表現在比過去 5 年裡 75% 的時間都便宜；位階 90% 代表處於 5 年最貴前 10%！\n• 股價淨值比 (PB)：股價 ÷ 公司清算帳面價值。金融股與景氣循環股（如記憶體、鋼鐵）看 PB 比看 PE 準——因為景氣頂峰時 PE 看起來很低（假便宜），但 PB 位階往往高達 80% 以上（真昂貴）！\n• 1Y MDD（近一年最大回撤）：過去一年從最高點摔到最低點跌掉幾 %（例如 -51% 代表曾腰斬），用來衡量這檔股票「脾氣有多暴烈」。\n• RSI14（相對強弱指標 0~100）：短線買賣力道溫度計。',
      rules: [
        '🟢 5年 PE/PB 位階 < 35%：歷史偏便宜區（但需排除本業正在衰退的夕陽股）。',
        '🔴 5年 PE/PB 位階 > 80% 且 RSI14 > 75：歷史昂貴區＋短線過熱搶買，切勿追高！',
        '💎 RSI14 < 30：短線恐慌超賣區，好股票常在此出現反彈買點。',
      ],
      action: '買進任何個股前，先喵一眼它的「1Y MDD」與「PB 5年位階」：如果一檔股票動輒回撤 -50% 且 PB 位階在 80% 高檔，絕對不可重倉！',
    },
    rule_622: {
      chip: '7. 6-2-2 黃金配置法則',
      category: '長線獲利最大化藍圖',
      title: '什麼是「6-2-2 獲利最大化黃金配置法則」？',
      oneLiner: '60% 買台灣國運與 AI 龍頭賺複利、20% 買高息與美債領現金、20% 留機動資金抓飆股或等崩盤撿便宜——進可攻、退可守！',
      principle: '為什麼多數散戶忙進忙出 5 年，績效卻輸給單純買 0050？因為把太多資金卡在不會長大的傳產股或套牢的題材股。6-2-2 法則把資金明確切出三個專用帳戶：\n1. 【60% 成長核心】：鎖定 0050、2330 等具備護城河的市值龍頭，平時打死不賣，完整吃下長線複利。\n2. 【20% 收息底座】：配置 0056、00919、電信金融與美債 20 年，提供穩定現金流與抗跌緩衝。\n3. 【20% 機動現金＆邊際加速衛星】：平時握有現金，只有當大盤回檔或分頁 3 出現「高邊際加速精銳股」時才小部位出擊，且嚴守停損停利。',
      rules: [
        '📌 單一衛星波段股上限：絕不超過總資產的 5%～8%（例如 1,000 萬總資產，單一題材股最多買 50～80 萬，絕不買到 280 萬！）。',
        '📌 每年一次再平衡：若股票大漲超過設定比例，把多賺的獲利撥一點回美債與現金，自動達成「高賣低買」。',
      ],
      action: '在分頁 2 下方拉動「6-2-2 模擬器」滑桿，比較 11% 加權年化與 5.5% 拖累組在 5 年後的終值差距，這就是紀律配置的價值！',
    },
    marginal_accel: {
      chip: '8. 邊際加速＆排除營建',
      category: '全市場黑馬選股邏輯',
      title: '什麼是「單月 YoY 大幅超越累計 YoY」？為何要排除營建股？',
      oneLiner: '股價最會飆的時刻，不是公司「本來就很好」，而是公司「突然比前幾個月變得更好（踩油門加速）」的那一瞬間！',
      principle: '• YoY（年增率）：跟「去年同一個月」比成長多少 %（避免淡旺季誤差）。\n• 累計 YoY：今年 1 月累積到現在，跟去年同期比成長多少 %（代表過去幾個月的平均表現）。\n• 邊際加速差（單月 YoY － 累計 YoY）：如果前 10 個月累計只成長 +10%，最新單月突然跳到 +55%（加速差 +45 pt），代表新訂單或新產品剛開始大爆發！\n• 搭配 Q3 EPS（每股賺幾元）與營益率（本業每做 100 元生意實賺幾元）：確保不是靠賣土地業外充數，而是本業真正在賺錢！',
      rules: [
        '🚫 為什麼自動排除營建股？建商蓋房子 3 年沒營收，交屋那個月營收年增率常暴衝 +500%～+2,000%，但房子交完下個月營收又沒了！新手看營收排行去追營建股最容易套在山頂，所以系統已自動幫您過濾掉。',
        '✅ 精銳入選條件：單月 YoY ≥ 20% ＋ 超越累計 YoY ≥ 15 個百分點 ＋ Q3 EPS > 0 ＋ 營益率 ≥ 3% ＋ 成交量足夠。',
      ],
      action: '想用小資金做波段時，別再聽親友或群組報明牌！直接從分頁 3 右上角「高加速＋高營益率」名單中挑選站上季線的標的。',
    },
    insider_pledge: {
      chip: '9. 申報轉讓＆董監質押',
      category: '證交所內部人防雷',
      title: '怎麼看懂「大股東申報轉讓」與「董監設質斷頭地雷」？',
      oneLiner: '沒有人比公司老闆跟董事更清楚自家生意好不好！老闆偷偷在市場大賣股票、或把股票拿去銀行押滿借錢，我們一定要第一時間避開！',
      principle: '台灣證交所規定，公司董事、經理人或持股超過 10% 的大股東要賣股票前，必須提前公告「申報轉讓 (t187ap12_L)」；拿股票去銀行抵押借錢則會揭露在「董監設質 (t187ap11_L)」。\n但申報轉讓要看懂「轉讓方式」才不會自己嚇自己：\n• 🔴 一般交易／鉅額逐筆：代表三天後大股東真的要在公開市場直接倒貨賣股票換現金，屬於「真實直接賣壓」！\n• 🟢 贈與／信託：通常是老闆把股票過戶給小孩節稅或做家族信託，股票沒有賣到市場上，影響較小。\n• 💣 董監設質過高（>50%～80%）：代表大股東缺錢把自家股票押給銀行。萬一遇到大盤崩跌，銀行會追繳保證金，大股東補不出錢就會被銀行「強制砍倉斷頭」，引發連續跌停無量崩盤！',
      rules: [
        '🚨 看到持股出現「一般交易」大額申報轉讓（動輒數千至數萬張）：短線籌碼承壓，切勿急著去接刀攤平。',
        '💣 全體董監設質比 > 50%（甚至 80% 以上）：列入拒絕往來黑名單，再便宜都不碰！',
      ],
      action: '本系統每天收盤自動抓證交所最新名單，並在分頁 1 自動幫您的本機持股做防雷比對，顯示綠色勾勾就代表您的持股很乾淨！',
    },
    etf_xray: {
      chip: '10. ETF 穿透 X 光原理',
      category: '隱藏風險透視',
      title: '什麼是「ETF 穿透 X 光」？為什麼帳面占比會騙人？',
      oneLiner: '買 ETF 就像買「綜合滷味拼盤」——如果你買了三盤不同名字的拼盤，裡面卻全都放滿豆干，你實際吃進去的豆干早就超標了！',
      principle: '在券商 App 裡，`0050` 只會顯示為一列「元大台灣50」，你不會感覺到裡面有約 **58.2% 是台積電 (`2330`)**、高達 **85.9% 全是科技電子股**；`0056` 與 `00919` 雖然叫高股息，底層也有 **53%～65% 是半導體、AI 伺服器與 IC 設計電子股**；`00981A` 主動成長 ETF 更有 **92% 是 AI 電子股**！\n當我們把每一檔 ETF 按成分股權重「拆開還原」加總到你的現股上，才能看到你真正的風險集中度。',
      rules: [
        '🔍 常見震撼發現：帳面上以為台積電只占 3%，穿透後才發現台積電其實占了總資產將近 24%（已經非常充足）！',
        '⚡ 電子總曝險警覺：若穿透後 AI 與電子股已占總資產 70% 以上，代表科技業好你已經大賺，千萬別再把剩下的錢重壓在二線虧損電子股上。',
      ],
      action: '在分頁 4 切換「表面帳單占比」與「穿透後真實曝險」，觀察左右兩個圓環的變化，買新股票前先確認不會重複堆疊同一種風險！',
    },
    etf_types: {
      chip: '11. 四大類 ETF 差異',
      category: '工具特性比較',
      title: '市值型 (0050)、高股息 (0056/00919)、美債 (00679B) 與主動型 (00981A) 差在哪？',
      oneLiner: '沒有哪一檔 ETF 最完美，只有搞懂它們各自的「任務分工」，才不會拿螺絲起子去釘鐵釘！',
      principle: '• 市值型 ETF (`0050`)：自動買進台灣市值最大的前 50 強公司，弱者淘汰、強者越買越多。配息率看似不高，但長期「股價成長＋含息總報酬」是台股最強王者。\n• 高股息 ETF (`0056`、`00919`)：挑選預測或當下配息率較高的成熟企業（不含低殖利率但高成長的台積電）。優點是每季現金流豐厚、心理踏實；缺點是遇到台積電獨漲的大多頭時漲幅會落後大盤。\n• 長天期美債 ETF (`00679B`)：借錢給美國政府收利息，屬於「海外所得免扣二代健保補充保費」，且在股市發生系統性崩盤、聯準會降息時具備避險緩衝效果，但受匯率與利率波動影響。\n• 主動型台股增長 ETF (`00981A`)：由基金經理人主動挑選高成長 AI 供應鏈（單一持股上限約 10%），不配息、獲利直接滾入淨值，波動比 0050 更大，適合當衛星配置。',
      rules: [
        '🏆 資產累積期主力：以 `0050` 為大宗（60% 核心），讓台積電與龍頭企業幫你衝總報酬。',
        '💵 現金流輔助：以 `0056`/`00919`/`00679B` 為收息防禦底座（20%），領到的息在年輕或資產累積期回買 `0050`。',
      ],
      action: '參考分頁 4 的「100% 堆疊結構橫條圖」，一眼就能看清這幾檔 ETF 肚子裡裝的東西完全不同、剛好互補！',
    },
    yield_cost: {
      chip: '12. 成本殖利率 vs 現價',
      category: '領息觀念釐清',
      title: '「成本殖利率」與「現價殖利率」差在哪裡？該看哪一個？',
      oneLiner: '「成本殖利率」用來犒賞過去買得早的自己；「現價殖利率」用來判斷現在這筆錢值不值得繼續放這裡！',
      principle: '舉個超簡單的例子：你多年前用 **28 元**買進一檔高股息 ETF，今年它配息 **3.6 元**，而它現在股價已經漲到 **48 元**：\n• 你的【成本殖利率】＝ 3.6 ÷ 28 ＝ **12.8%**（看著超爽！代表當初投入的本金每年回本超過一成！）\n• 它的【現價殖利率】＝ 3.6 ÷ 48 ＝ **7.5%**（代表如果你今天拿新錢去買，或是把現在 48 元市值的資金留在裡面，真實的年配息率是 7.5%）。',
      rules: [
        '😊 抱股信心看「成本殖利率」：當大盤震盪時，看到自己持有成本極低、每年領息超過成本 8%~10%，能幫助你安心抱緊好資產不被洗出場。',
        '🧮 資金效率看「現價殖利率＋總報酬率」：如果一檔老傳產股股價不漲反跌、現價殖利率只剩 1%~2%，就算以前買過也該汰弱換強！',
      ],
      action: '在分頁 5 上方同時幫您算出了「成本殖利率」與「現價殖利率」，兩個數字一起看最客觀！',
    },
    drip_compound: {
      chip: '13. 股息回買 0050 複利',
      category: '財富滾雪球引擎',
      title: '為什麼「股息 100% 回買 0050」10 年會拉開這麼驚人的差距？',
      oneLiner: '單利是「本金生利息，利息花光光」；複利是「本金生兒子（股息），兒子再去買 0050 生孫子」——時間越久，孫子賺的比本金還多！',
      principle: '很多人喜歡買高股息領現金，但如果還沒退休就把每年領到的 20 幾萬股息拿去吃大餐或放銀行活存，你的股票張數永遠不會增加。\n反過來，如果你採用**「高息底座生現金 ➔ 100% 自動買進 0050 零股／整張」**：\n1. 你完全不用動用薪水，每年就有免費銀彈逢低買進台灣最強 50 大企業。\n2. 買進的 `0050` 本身長期年化成長率高，第二年這批 `0050` 又會漲價並配息，形成「雙層指數加速曲線」！',
      rules: [
        '🌱 前 1～3 年：兩條線看起來差距還不大（這時最容易沒耐心放棄）。',
        '🌳 第 6～10 年：複利拐點出現！藍線（回買 0050）會像飛機起飛一樣向上彎曲，多滾出數百萬的純複利紅利！',
      ],
      action: '每次收到股息入帳通知簡訊的當天（或隔天），不用猜高低點，直接把那筆金額下單買進 `0050` 零股，這是最簡單卻最無敵的致富習慣！',
    },
    privacy_arch: {
      chip: '14. 雲端零個資安全原理',
      category: '資訊安全與隱私',
      title: '為什麼這個公開網站「完全不會外洩」我的個人資產？',
      oneLiner: 'GitHub 雲端只負責每天幫你準備好「公開報紙（全市場行情）」，而你的「私人帳本」只鎖在你自己手機或電腦瀏覽器的保險箱裡！',
      principle: '一般記帳網站或投資 App 需要你註冊帳號，把你的持股跟金額傳送到廠商的雲端資料庫儲存——萬一伺服器被駭，個資就外流了。\n本系統採用「雲端與本機徹底分離」設計：\n1. **雲端公開倉庫 (`market_data.json`)**：每天傍晚 18:30 自動去證交所抓全市場公開收盤價與財報，裡面沒有任何人的持股資料。\n2. **您的瀏覽器 (`localStorage`)**：當您貼上 Base64 匯入碼時，解碼與加減乘除全部在「您手機/電腦自己的晶片裡」離線算完，不會發送任何一筆網路請求把您的持股傳出去！',
      rules: [
        '📱 換手機或電腦時：因為資料只存在原本那台裝置裡，換新手機開啟網址時會看到空白公開版，只要貼上同一組 Base64 匯入碼就瞬間同步了！',
        '🗑️ 公用電腦使用後：點一下「清除本機個資」按鈕，該台瀏覽器內的紀錄就會一秒歸零。',
      ],
      action: '請把對話中的「Base64 專屬匯入碼」保存在您個人的密碼本或私人備忘錄中，隨時都能在自己的手機與電腦安心使用！',
    },
  };

  function openConceptModal(conceptKey) {
    const key = CONCEPT_LIBRARY[conceptKey] ? conceptKey : 'ma_bias';
    const item = CONCEPT_LIBRARY[key];
    const modal = $('conceptModal');
    if (!modal) return;

    $('conceptCategoryBadge').textContent = `白話投資小教室｜${item.category}`;
    $('conceptModalTitle').textContent = item.title;

    // 渲染上方所有主題快速切換膠囊，方便使用者順便瀏覽其他不懂的概念
    $('conceptTopicChips').innerHTML = Object.entries(CONCEPT_LIBRARY).map(([k, v]) => `
      <button type="button" class="concept-chip ${k === key ? 'active' : ''}" data-concept="${k}">
        ${escapeHtml(v.chip)}
      </button>
    `).join('');

    const fmtRichText = (txt) =>
      escapeHtml(txt)
        .replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>')
        .replace(/`(.+?)`/g, '<code class="num" style="padding:1px 5px; border-radius:4px; background:var(--bg-surface-muted); color:var(--brand-primary);">$1</code>');

    const paragraphs = item.principle.split('\n').map((p) => `<p style="margin-bottom:7px;">${fmtRichText(p)}</p>`).join('');
    const rulesHtml = item.rules.map((r) => `<li>${fmtRichText(r)}</li>`).join('');

    $('conceptModalBody').innerHTML = `
      <div class="concept-section-box" style="border-left:4px solid var(--brand-primary);">
        <h4>🎯 一句話白話秒懂</h4>
        <p style="font-weight:600; color:var(--text-primary);">${fmtRichText(item.oneLiner)}</p>
      </div>

      <div class="concept-section-box">
        <h4>⚙️ 背後的運作原理是什麼？</h4>
        ${paragraphs}
      </div>

      <div class="concept-section-box">
        <h4>🚦 實戰怎麼看紅綠燈？（判讀標準）</h4>
        <ul>${rulesHtml}</ul>
      </div>

      <div class="concept-section-box" style="border-left:4px solid var(--accent-gold);">
        <h4>💡 套用在您的投資該怎麼做？</h4>
        <p>${fmtRichText(item.action)}</p>
      </div>
    `;

    modal.classList.add('open');
  }

  function closeConceptModal() {
    const modal = $('conceptModal');
    if (modal) modal.classList.remove('open');
  }

  function closeVaultModal() {
    $('vaultModal').classList.remove('open');
  }

  function loadLocalStorageState() {
    try {
      const savedTheme = localStorage.getItem(STORAGE_KEYS.THEME);
      if (savedTheme) {
        applyTheme(savedTheme);
      } else {
        const prefersLight = window.matchMedia && window.matchMedia('(prefers-color-scheme: light)').matches;
        applyTheme(prefersLight ? 'light' : 'dark');
      }

      const rawProfile = localStorage.getItem(STORAGE_KEYS.PROFILE);
      if (rawProfile) {
        state.profile = decodeImportPayload(rawProfile);
      }

      const rawChecked = localStorage.getItem(STORAGE_KEYS.CHECKED);
      if (rawChecked) {
        state.checkedMap = JSON.parse(rawChecked) || {};
      }
    } catch (err) {
      console.warn('讀取本機 localStorage 失敗:', err);
    }
  }

  function bindGlobalChartTooltips() {
    const tipEl = $('chartFloatingTip');
    if (!tipEl) return;

    const showTip = (e) => {
      const target = e.target.closest('[data-tip]');
      if (!target) {
        tipEl.style.display = 'none';
        return;
      }
      tipEl.textContent = target.getAttribute('data-tip');
      tipEl.style.display = 'block';
      const x = Math.min(window.innerWidth - 265, Math.max(10, e.clientX + 14));
      const y = Math.max(10, e.clientY - 42);
      tipEl.style.left = `${x}px`;
      tipEl.style.top = `${y}px`;
    };

    document.addEventListener('mousemove', showTip);
    document.addEventListener('scroll', () => {
      tipEl.style.display = 'none';
    }, { passive: true });
  }

  function bindEvents() {
    document.querySelectorAll('[data-tab]').forEach((btn) => {
      btn.addEventListener('click', () => switchTab(btn.dataset.tab));
    });

    $('themeToggleBtn').addEventListener('click', () => {
      const cur = document.documentElement.getAttribute('data-theme');
      applyTheme(cur === 'dark' ? 'light' : 'dark');
    });

    $('openVaultBtn').addEventListener('click', () => openVaultModal(false));
    $('bannerImportBtn').addEventListener('click', () => openVaultModal(false));
    $('closeVaultModalBtn').addEventListener('click', closeVaultModal);
    $('cancelVaultBtn').addEventListener('click', closeVaultModal);
    $('vaultModal').addEventListener('click', (e) => {
      if (e.target === $('vaultModal')) closeVaultModal();
    });

    $('vaultTabFormBtn')?.addEventListener('click', () => setVaultPaneMode('form'));
    $('vaultTabCodeBtn')?.addEventListener('click', () => setVaultPaneMode('code'));

    $('copyAiPromptBtn')?.addEventListener('click', async () => {
      const aiPrompt = [
        '請幫我辨識我上傳的「券商 App 股票庫存截圖」，轉成 IsRight Lab 專用的 JSON 匯入格式（請直接輸出純 JSON 程式碼區塊，不要加註解）：',
        '',
        '【重要換算規則】',
        '1. shares 一律填「股數」（若截圖單位是「張」，1 張 = 1000 股；若是零股則照實填股數，不加逗號）。',
        '2. avgCost 填「買進成交均價 / 成本均價」，totalCost 填「付出總成本」（若截圖只有其中一個，另一個請用 shares × avgCost 算出整數）。',
        '3. cash 填我的「可用機動現金」（我稍後沒特別說的話先填 0）。',
        '4. bucket 請依標的特性自動歸類為以下三選一：',
        '   - "growth_core"（如 0050、006208、2330、2454、2317、主動成長ETF等市值/AI核心）',
        '   - "dividend_base"（如 0056、00878、00919、金融股、電信民生股、美債ETF等收息防禦底座）',
        '   - "swing_trade"（其他單一題材股、景氣循環股、中小型波段股）',
        '',
        '【請嚴格輸出以下 JSON 結構】',
        '{',
        '  "version": "3.0",',
        '  "cash": 0,',
        '  "holdings": [',
        '    { "code": "0050", "name": "元大台灣50", "shares": 1000, "totalCost": 95000, "avgCost": 95.0, "bucket": "growth_core" }',
        '  ]',
        '}',
      ].join('\n');

      setVaultPaneMode('code');
      const msg = $('vaultFeedbackMsg');
      try {
        await navigator.clipboard.writeText(aiPrompt);
        msg.style.color = 'var(--tw-down)';
        msg.textContent = '✅ 已複製 AI 截圖指令！請打開 ChatGPT 或 Gemini 貼上指令＋上傳券商庫存截圖，再將 AI 回傳結果貼回上方框框儲存即可！';
      } catch (_) {
        $('vaultImportTextarea').value = aiPrompt;
        $('vaultImportTextarea').select();
        msg.style.color = 'var(--brand-primary)';
        msg.textContent = '已將 AI 截圖指令顯示於上方文字框，請全選複製貼給 AI，完成後再把 AI 產出的 JSON 貼回此處！';
      }
    });

    $('addHoldingRowBtn')?.addEventListener('click', () => {
      const wrap = $('vaultHoldingRowsWrap');
      wrap.insertAdjacentHTML('beforeend', createHoldingFormRowHtml({}));
    });

    $('vaultHoldingRowsWrap')?.addEventListener('input', (e) => {
      if (e.target.classList.contains('v-code')) {
        const row = e.target.closest('.vault-holding-row');
        const lbl = row?.querySelector('.v-stock-label');
        if (lbl) lbl.textContent = lookupStockLabel(e.target.value);
      }
    });

    $('vaultHoldingRowsWrap')?.addEventListener('click', (e) => {
      const rmBtn = e.target.closest('.v-remove-row');
      if (rmBtn) {
        const rows = document.querySelectorAll('#vaultHoldingRowsWrap .vault-holding-row');
        if (rows.length > 1) {
          rmBtn.closest('.vault-holding-row')?.remove();
        } else {
          $('vaultHoldingRowsWrap').innerHTML = createHoldingFormRowHtml({});
        }
      }
    });

    // 白話投資原理視窗關閉事件
    $('closeConceptModalBtn')?.addEventListener('click', closeConceptModal);
    $('doneConceptBtn')?.addEventListener('click', closeConceptModal);
    $('conceptModal')?.addEventListener('click', (e) => {
      if (e.target === $('conceptModal')) closeConceptModal();
    });
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        closeConceptModal();
        closeVaultModal();
      }
    });

    document.body.addEventListener('change', (e) => {
      const chk = e.target.closest('[data-check-id]');
      if (chk) {
        const id = chk.getAttribute('data-check-id');
        state.checkedMap[id] = chk.checked;
        try {
          localStorage.setItem(STORAGE_KEYS.CHECKED, JSON.stringify(state.checkedMap));
        } catch (_) {}
        renderMorningTab(computePortfolioSnapshot());
      }
    });

    document.body.addEventListener('click', (e) => {
      const conceptBtn = e.target.closest('[data-concept]');
      if (conceptBtn) {
        e.preventDefault();
        openConceptModal(conceptBtn.getAttribute('data-concept'));
        return;
      }
      const openBtn = e.target.closest('[data-open-vault]');
      if (openBtn) {
        openVaultModal(false);
        return;
      }
      const jumpBtn = e.target.closest('[data-jump-tab]');
      if (jumpBtn) {
        switchTab(jumpBtn.getAttribute('data-jump-tab'));
      }
    });

    $('resetChecklistBtn').addEventListener('click', () => {
      state.checkedMap = {};
      try {
        localStorage.removeItem(STORAGE_KEYS.CHECKED);
      } catch (_) {}
      renderMorningTab(computePortfolioSnapshot());
    });

    $('saveVaultBtn').addEventListener('click', () => {
      const msg = $('vaultFeedbackMsg');
      const isFormMode = !$('vaultFormPane').hidden;
      try {
        let parsed;
        if (isFormMode) {
          parsed = collectProfileFromForm();
        } else {
          parsed = decodeImportPayload($('vaultImportTextarea').value);
        }
        state.profile = parsed;
        state.simSyncedWithProfile = false;
        state.dripSyncedWithProfile = false;
        localStorage.setItem(STORAGE_KEYS.PROFILE, JSON.stringify(parsed));
        $('vaultImportTextarea').value = encodeUtf8Base64(parsed);
        msg.style.color = 'var(--tw-down)';
        msg.textContent = `✅ 成功儲存 ${parsed.holdings.length} 檔持股至本機並更新全站圖表！`;
        renderAll();
        setTimeout(closeVaultModal, 450);
      } catch (err) {
        msg.style.color = 'var(--tw-up)';
        msg.textContent = `❌ 儲存失敗：${err.message}`;
      }
    });

    $('exportBase64Btn').addEventListener('click', async () => {
      const msg = $('vaultFeedbackMsg');
      let profToExport = state.profile;
      if (!$('vaultFormPane').hidden) {
        try {
          profToExport = collectProfileFromForm();
        } catch (_) {}
      }
      if (!profToExport) {
        msg.style.color = 'var(--tw-up)';
        msg.textContent = '目前本機尚無部位可供匯出，請先填寫持股。';
        return;
      }
      const b64 = encodeUtf8Base64(profToExport);
      $('vaultImportTextarea').value = b64;
      setVaultPaneMode('code');
      try {
        await navigator.clipboard.writeText(b64);
        msg.style.color = 'var(--tw-down)';
        msg.textContent = '✅ 已複製專屬 Base64 備份碼至剪貼簿！可貼到另一支手機或存進個人備忘錄。';
      } catch (_) {
        $('vaultImportTextarea').select();
        msg.style.color = 'var(--brand-primary)';
        msg.textContent = '已產生 Base64 備份碼於文字框，請全選複製。';
      }
    });

    $('clearVaultBtn').addEventListener('click', () => {
      localStorage.removeItem(STORAGE_KEYS.PROFILE);
      localStorage.removeItem(STORAGE_KEYS.CHECKED);
      state.profile = null;
      state.checkedMap = {};
      $('vaultImportTextarea').value = '';
      populateVaultForm(null);
      $('vaultFeedbackMsg').style.color = 'var(--text-muted)';
      $('vaultFeedbackMsg').textContent = '🗑️ 已徹底清除本機瀏覽器內所有個人部位資料，恢復公開零個資模式。';
      renderAll();
    });

    ['simInitialWan', 'simMonthlyWan', 'simCoreRet', 'simBaseRet', 'simSatRet', 'simDragRet'].forEach((id) => {
      $(id).addEventListener('input', renderSim622);
    });

    $('radarSearchInput').addEventListener('input', () => renderRadarTab(computePortfolioSnapshot()));
    $('radarIndustrySelect').addEventListener('change', () => renderRadarTab(computePortfolioSnapshot()));
    $('radarSortSelect').addEventListener('change', () => renderRadarTab(computePortfolioSnapshot()));

    $('xraySurfaceBtn').addEventListener('click', () => {
      state.xrayMode = 'surface';
      renderXrayTab(computePortfolioSnapshot());
    });
    $('xrayPenetratedBtn').addEventListener('click', () => {
      state.xrayMode = 'penetrated';
      renderXrayTab(computePortfolioSnapshot());
    });

    ['dripBaseWan', 'dripAnnualDivWan', 'drip0050Return', 'dripDivGrowth'].forEach((id) => {
      $(id).addEventListener('input', renderDripSim);
    });

    window.addEventListener('beforeinstallprompt', (e) => {
      e.preventDefault();
      state.deferredPwaPrompt = e;
      $('pwaInstallBtn').hidden = false;
    });

    $('pwaInstallBtn').addEventListener('click', async () => {
      if (!state.deferredPwaPrompt) return;
      state.deferredPwaPrompt.prompt();
      await state.deferredPwaPrompt.userChoice;
      state.deferredPwaPrompt = null;
      $('pwaInstallBtn').hidden = true;
    });

    bindGlobalChartTooltips();
  }

  async function init() {
    loadLocalStorageState();
    bindEvents();

    if ('serviceWorker' in navigator) {
      navigator.serviceWorker.register('./sw.js').catch(() => {});
    }

    try {
      const res = await fetch(`./data/market_data.json?t=${Date.now()}`);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      state.market = await res.json();
      $('headerDataTime').textContent = `公開市場更新：${state.market.updated_at || '--'}`;
      populateRadarIndustries();
    } catch (err) {
      console.error('載入公開市場雷達資料失敗:', err);
      $('headerDataTime').textContent = '離線或等待雲端排程首次產出資料';
    }

    renderAll();
  }

  document.addEventListener('DOMContentLoaded', init);
})();
