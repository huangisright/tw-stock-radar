/* ==========================================================================
   IsRight Lab · 祐見 — 視覺化互動圖表與本機隱私決策引擎 (Vanilla JS + SVG)
   嚴格隱私分離規範：公開程式碼零個資，個人帳務僅讀寫瀏覽器本機 localStorage
   ========================================================================== */

(() => {
  'use strict';

  const STORAGE_KEYS = {
    PROFILE: 'tw_stock_radar_profile_v3',
    CHECKED: 'tw_stock_radar_checked_v3',
    READING_MODE: 'tw_stock_radar_reading_mode',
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
      const recent = (tr.history_120d || []).slice(-20).filter(row => Number.isFinite(row[1]));
      if (recent.length > 1) {
        const closes = recent.map(row => row[1]);
        const low = Math.min(...closes);
        const range = Math.max(...closes) - low;
        const points = closes.map((v, i) => `${i * 200 / (closes.length - 1)},${range ? 38 - 32 * (v - low) / range : 22}`).join(' ');
        $('briefTrend').innerHTML = `<strong>近 ${recent.length} 個交易日收盤走勢</strong>
          <svg class="read-trend" viewBox="0 0 200 44" aria-hidden="true"><polyline points="${points}" fill="none" stroke="currentColor" stroke-width="2.5"/></svg>
          <small>從 ${fmtNum(closes[0])} 點到 ${fmtNum(closes[closes.length - 1])} 點</small>`;
      } else {
        $('briefTrend').textContent = '近期收盤資料不足';
      }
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
        <text x="${padL + 10}" y="${padT + 16}" fill="var(--tw-up)" font-size="11" font-weight="700">本益比偏低 · 季線上方</text>
        <text x="${w - padR - 10}" y="${padT + 16}" text-anchor="end" fill="#f59e0b" font-size="11" font-weight="700">本益比偏高 · 季線上方</text>
        <text x="${padL + 10}" y="${h - padB - 10}" fill="var(--brand-primary)" font-size="11" font-weight="700">本益比偏低 · 季線下方</text>
        <text x="${w - padR - 10}" y="${h - padB - 10}" text-anchor="end" fill="var(--tw-down)" font-size="11" font-weight="700">本益比偏高 · 季線下方</text>

        <!-- 座標刻度 -->
        <text x="${padL}" y="${h - 12}" fill="var(--text-muted)" font-size="10.5">歷史低位</text>
        <text x="${midX}" y="${h - 12}" text-anchor="middle" fill="var(--text-muted)" font-size="10.5">5年位階 50%</text>
        <text x="${w - padR}" y="${h - 12}" text-anchor="end" fill="var(--text-muted)" font-size="10.5">歷史高位</text>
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
        <div class="stat-tile-label">五年後的資產差額</div>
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
    $('radarQualifiedBadge').textContent = `全市場 ${fmtNum(stats.qualified_accel_count || leaders.length)} 檔合格・列出 ${leaders.length} 檔`;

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

    const first = filtered[0];
    $('radarExample').innerHTML = first
      ? `<strong>${escapeHtml(first.name)} · ${escapeHtml(first.rev_ym)} 營收</strong>
         <div class="read-equation"><span>${fmtNum(first.monthly_yoy, 1)}%</span> − <span>${fmtNum(first.cum_yoy, 1)}%</span></div>
         <small>單月年增率減去累計年增率，相差 ${fmtNum(first.accel_gap, 1)} 個百分點。</small>`
      : '目前篩選條件沒有符合的公司';
    // 圖表 3A：前 8 強「累計 YoY vs 最新單月 YoY」雙軌爆發對比圖
    const top8 = filtered.slice(0, 8);
    const maxYoy = Math.max(50, ...top8.map((r) => Math.max(r.monthly_yoy || 0, r.cum_yoy || 0)));
    $('marginalDualBarPanel').innerHTML = `
      <div class="chart-panel-title">
        <span>目前排序前 8 檔的營收增幅</span>
      </div>
      <div class="chart-legend">
        <span class="legend-item"><span class="legend-dot" style="background:var(--tw-up);"></span>單月年增率</span>
        <span class="legend-item"><span class="legend-dot" style="background:#64748b;"></span>截至當月累計年增率</span>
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
      const tip = `${r.code} ${r.name} (${r.industry})｜加速差 +${r.accel_gap}pt｜${r.season || ""} 營益率 ${r.op_margin}%｜每股盈餘 ${r.eps}元`;
      return `
        <g data-tip="${escapeHtml(tip)}" style="cursor:pointer;">
          <circle cx="${cx}" cy="${cy}" r="${rad.toFixed(1)}" fill="${idx < 6 ? 'var(--tw-up)' : 'var(--brand-primary)'}" fill-opacity="0.72" stroke="#fff" stroke-width="1" />
          ${idx < 8 ? `<text x="${cx}" y="${(Number(cy) - rad - 3).toFixed(1)}" text-anchor="middle" fill="var(--text-primary)" font-size="9.5" font-weight="700">${escapeHtml(r.name)}</text>` : ''}
        </g>
      `;
    }).join('');

    $('marginalScatterPanel').innerHTML = `
      <div class="chart-panel-title">
        <span>營收增幅差距與營業利益率</span>
      </div>
      <div class="chart-panel-sub">越往右上角代表「營收爆發力強 ＋ 本業毛利營益率高」（氣泡大小＝當月營收規模）</div>
      <div class="interactive-svg-wrap">
        <svg viewBox="0 0 ${sw} ${sh}" role="img" aria-label="營收邊際加速差與營業利益率散佈圖">
          <rect x="${sxOf(maxGap * 0.35)}" y="${spT}" width="${sw - spR - sxOf(maxGap * 0.35)}" height="${syOf(15) - spT}" fill="rgba(239,68,68,0.07)" rx="6" />
          <text x="${sw - spR - 8}" y="${spT + 14}" text-anchor="end" fill="var(--tw-up)" font-size="10" font-weight="700">右上：增幅差距大、營益率高</text>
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
            <th class="right">每股盈餘 / 營益率 <button type="button" class="th-help" data-concept="marginal_accel" title="看懂 EPS 與營益率">?</button></th>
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
      ${isDemo ? `<div style="margin-bottom:10px;"><span class="badge badge-gold">示範組合 · 匯入後顯示你的持股</span></div>` : ''}
      <div class="dual-donut-grid">
        <div class="donut-box">
          <div style="font-weight:700; font-size:0.9rem; margin-bottom:8px;">帳單上直接持有的資產</div>
          ${surfaceDonut}
          <div class="chart-legend" style="margin-top:10px; justify-content:center;">
            <span class="legend-item"><span class="legend-dot" style="background:#f59e0b;"></span>2330現股 ${((direct2330 / total) * 100).toFixed(1)}%</span>
            <span class="legend-item"><span class="legend-dot" style="background:#64748b;"></span>ETF黑盒 ${((etfTotalVal / total) * 100).toFixed(1)}%</span>
            <span class="legend-item"><span class="legend-dot" style="background:#0ea5e9;"></span>其他電子 ${((otherTechIndiv / total) * 100).toFixed(1)}%</span>
          </div>
        </div>

        <div class="donut-box" style="border-color:var(--brand-primary);">
          <div style="font-weight:700; font-size:0.9rem; margin-bottom:8px; color:var(--brand-primary);">拆開 ETF 後的估算比重</div>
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
            <div class="stat-tile-note">穿透後總計 <strong>${fmtNum(Math.round(trueAllTech / 10000))} 萬</strong> 配置於科技相關持股。</div>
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
              <span class="muted num">電子股比重 ${fmtNum(info.ai_tech_weight, 1)}%</span>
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
      txt.innerHTML = `<span><strong>公開資料模式</strong>　匯入持股可看個人分析，資料只存在這台裝置。</span>`;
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
      chip: "均線與乖離率",
      category: "均線與乖離率",
      title: "收盤比近期平均高多少？",
      oneLiner: "季線和年線分別取近 60 和 240 個交易日的平均收盤價。",
      principle: "乖離率等於收盤價除以均線，再減一。",
      rules: ["均線 100 元、收盤 105 元，乖離率就是 +5%。"],
      action: "對照兩條均線，看看不同期間的方向是否一致。",
    },
    market_chips: {
      chip: "成交與籌碼",
      category: "成交與籌碼",
      title: "最近哪些資金在買賣？",
      oneLiner: "成交金額看交易熱度，法人買賣超看買賣金額的差額。",
      principle: "融資餘額是借錢買股票後尚未償還的金額。",
      rules: ["比較成交金額和近 20 日平均，再看法人近五日合計。"],
      action: "留意資料期間，單日買超無法說明之後的走勢。",
    },
    position_sizing: {
      chip: "股票比重",
      category: "股票比重",
      title: "股票占了多少資產？",
      oneLiner: "股票市值除以總資產，就是持股比重。",
      principle: "本站將股票與債券、現金分開計算。",
      rules: ["股票 60 萬元、總資產 100 萬元，持股比重為 60%。"],
      action: "勾選減碼計畫，查看估算比重如何改變。",
    },
    cycle_55m: {
      chip: "事件日曆",
      category: "事件日曆",
      title: "觀察日期到了要看什麼？",
      oneLiner: "營收揭露與除息提供追蹤公司的時間點。",
      principle: "除息日和股息入帳日是兩個日期。",
      rules: ["第 55 個月是本站設定的觀察日期，無法據此判定市場轉折。"],
      action: "先看公司公告，再和上一期資料比較。",
    },
    three_buckets: {
      chip: "持股分類",
      category: "持股分類",
      title: "哪類持股影響最大？",
      oneLiner: "依用途將部位分成成長、收息與波段三類。",
      principle: "投入金額越大的部位，同樣的漲跌幅對總資產影響越大。",
      rules: ["先比金額，再比各類持股的報酬率。"],
      action: "查看損益圖，找出影響最大的持股。",
    },
    pe_pb_mdd_rsi: {
      chip: "估值與波動",
      category: "估值與波動",
      title: "怎麼看估值和過去的跌幅？",
      oneLiner: "本益比用股價對照每股盈餘，股價淨值比用股價對照每股淨值。",
      principle: "歷史百分位比較同一檔股票的有效歷史資料。",
      rules: ["最大回撤是從先前高點到後續低點的最大跌幅。RSI 衡量近期漲跌動能。"],
      action: "留意獲利變化與資料期間，再判讀估值位置。",
    },
    rule_622: {
      chip: "配置試算",
      category: "配置試算",
      title: "六成、兩成、兩成怎麼算？",
      oneLiner: "模型把資產分給成長、收息與波段三類。",
      principle: "各類報酬率乘上配置比例，加總後用於試算。",
      rules: ["假設投入 100 萬元，三類分別配置 60 萬、20 萬、20 萬。"],
      action: "調低其中一類的假設報酬率，觀察期末差額。",
    },
    marginal_accel: {
      chip: "營收加速",
      category: "營收加速",
      title: "公司最近成長得更快嗎？",
      oneLiner: "單月和累計年增率都和去年同期比較。",
      principle: "兩個年增率相減，差距用百分點表示。",
      rules: ["單月成長 50%、累計成長 20%，單月多出 30 個百分點。"],
      action: "搭配營業利益率，再查下期營收能否延續。",
    },
    insider_pledge: {
      chip: "轉讓與質押",
      category: "轉讓與質押",
      title: "公告裡的股票已經賣了嗎？",
      oneLiner: "申報轉讓列出預計數量、期間和方式，實際成交需另外確認。",
      principle: "設質比例表示董事與監察人持有的股票有多少已作為擔保。",
      rules: ["比較一般交易、信託與贈與，三者用途不同。"],
      action: "查看申報股數占申報人持股的比例。",
    },
    etf_xray: {
      chip: "ETF 重疊",
      category: "ETF 重疊",
      title: "同一家公司占多少？",
      oneLiner: "直接買的股票與 ETF 內持有的同家公司都要計入。",
      principle: "資產中的 ETF 比重乘上該公司在 ETF 內的權重，就是間接比重。",
      rules: ["總資產的四成買入 ETF，其中一半投資甲公司，間接比重就是兩成。"],
      action: "再加上直接持股，並確認權重資料的日期。",
    },
    etf_types: {
      chip: "ETF 類型",
      category: "ETF 類型",
      title: "不同 ETF 主要持有什麼？",
      oneLiner: "市值型、高股息型、債券型與主動型 ETF 的選擇方式不同。",
      principle: "市值型按指數規則配置，高股息型按選股與配息相關條件篩選。",
      rules: ["債券 ETF 會受利率影響，主動型 ETF 的組合會隨經理人的配置變動。"],
      action: "用成分表對照前幾大持股是否重複。",
    },
    yield_cost: {
      chip: "殖利率",
      category: "殖利率",
      title: "殖利率的分母是哪個價格？",
      oneLiner: "成本殖利率用買入成本，現價殖利率用目前價格。",
      principle: "兩者都可以用每股年度股息除以對應價格估算。",
      rules: ["假設一年配 3 元，買入價 50 元，成本殖利率為 6%。"],
      action: "先確認股息是已公布金額或預估值。",
    },
    drip_compound: {
      chip: "股息再投入",
      category: "股息再投入",
      title: "兩條線為什麼會分開？",
      oneLiner: "再投入的股息會成為下一期投資本金。",
      principle: "試算使用你設定的股息與報酬率，每期實際結果會變動。",
      rules: ["兩條線比較期末資產，領出花用的金額已離開帳戶。"],
      action: "調整報酬率，看看不同假設對差額有多大影響。",
    },
    privacy_arch: {
      chip: "本機資料",
      category: "本機資料",
      title: "匯入的持股存在哪裡？",
      oneLiner: "你的股數、成本和現金存在這台裝置的瀏覽器。",
      principle: "網頁讀取公開行情後，在瀏覽器內計算持股分析。",
      rules: ["清除網站資料或更換瀏覽器，都可能需要重新匯入。"],
      action: "把匯入碼保存在私人位置，共用裝置使用後可清除本機資料。",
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
        <h4>一句話讀懂</h4>
        <p style="font-weight:600; color:var(--text-primary);">${fmtRichText(item.oneLiner)}</p>
      </div>

      <div class="concept-section-box">
        <h4>怎麼計算或比較</h4>
        ${paragraphs}
      </div>

      <div class="concept-section-box">
        <h4>怎麼讀</h4>
        <ul>${rulesHtml}</ul>
      </div>

      <div class="concept-section-box" style="border-left:4px solid var(--accent-gold);">
        <h4>接著觀察</h4>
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

  // 顯示各來源資料日期；日期不一致或資料過舊時在頁首下方提示。
  function renderDataDates(market) {
    const dates = market.data_dates || {};
    const md = (d) => (d ? String(d).slice(5).replace('-', '/') : '--');
    const parts = [`大盤 ${md(dates.taiex)}`];
    if (dates.quotes_all && dates.quotes_all !== dates.taiex) parts.push(`個股 ${md(dates.quotes_all)}`);
    $('headerDataTime').textContent = `收盤資料：${parts.join('・')}（${(market.updated_at || '--').slice(5, 16)} 更新）`;

    const notes = [...(market.date_warnings || [])];
    const updated = market.updated_iso ? new Date(market.updated_iso) : null;
    if (updated && !Number.isNaN(updated.getTime())) {
      const hours = (Date.now() - updated.getTime()) / 36e5;
      const day = new Date().getDay();
      const limit = day === 1 ? 84 : (day === 0 || day === 6 ? 72 : 36); // 週末與週一放寬
      if (hours > limit) notes.push(`資料已 ${Math.floor(hours / 24)} 天未更新，可能是雲端排程延遲或目前離線。`);
    }

    const box = $('dataNotice');
    if (!box) return;
    if (!notes.length) { box.hidden = true; return; }
    box.innerHTML = `<strong>資料日期提醒</strong><ul>${notes.map((n) => `<li>${escapeHtml(n)}</li>`).join('')}</ul>`;
    box.hidden = false;
  }

  async function init() {
    loadLocalStorageState();
    bindEvents();
    const readingMode = $('readingMode');
    const applyReadingMode = () => {
      document.querySelectorAll('.analysis-detail').forEach(detail => {
        detail.open = readingMode.value === 'full';
      });
    };
    try {
      if (localStorage.getItem(STORAGE_KEYS.READING_MODE) === 'full') readingMode.value = 'full';
    } catch { /* Reading mode still works without storage. */ }
    applyReadingMode();
    readingMode.addEventListener('change', () => {
      applyReadingMode();
      try { localStorage.setItem(STORAGE_KEYS.READING_MODE, readingMode.value); }
      catch { /* Keep the selection for this visit. */ }
    });

    if ('serviceWorker' in navigator) {
      navigator.serviceWorker.register('./sw.js').catch(() => {});
    }

    try {
      const res = await fetch(`./data/market_data.json?t=${Date.now()}`);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      state.market = await res.json();
      renderDataDates(state.market);
      populateRadarIndustries();
    } catch (err) {
      console.error('載入公開市場雷達資料失敗:', err);
      $('headerDataTime').textContent = '離線或等待雲端排程首次產出資料';
    }


    renderAll();
  }

  document.addEventListener('DOMContentLoaded', init);
})();
