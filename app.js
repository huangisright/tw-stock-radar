/* ==========================================================================
   台股獲利王 v3.0 — 前端互動核心邏輯 (Vanilla JS)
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
    profile: null, // { cash, holdings: [...], actionPlan: [...] }
    checkedMap: {},
    activeTab: 'morning',
    xrayMode: 'penetrated', // 'surface' | 'penetrated'
    simSyncedWithProfile: false,
    dripSyncedWithProfile: false,
    deferredPwaPrompt: null,
  };

  /* -------------------- 工具函式 -------------------- */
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

  function decodeImportPayload(rawInput) {
    const trimmed = (rawInput || '').trim();
    if (!trimmed) throw new Error('請貼上匯入碼或 JSON 內容');

    let parsed = null;
    if (trimmed.startsWith('{')) {
      parsed = JSON.parse(trimmed);
    } else {
      // 移除可能因複製產生的換行、空白或 URL-safe 字元差異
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

    const cash = Math.max(0, Number(parsed.cash || 0));
    const holdings = parsed.holdings.map((h) => {
      const code = String(h.code || '').trim();
      const shares = Number(h.shares || 0);
      const totalCost = Number(h.totalCost || (shares * Number(h.avgCost || 0)) || 0);
      const avgCost = Number(h.avgCost || (shares > 0 ? totalCost / shares : 0));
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
    // 若使用者僅匯入純持股清單而未附帶自訂掛單，依紀律規則動態產生預設檢視清單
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

    // 統計已打勾減碼股數與回收資金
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

    const totalAssetsRaw = rawMarketVal + cash;
    const postActionCash = cash + checkedProceeds;
    const totalAssetsPost = postActionEquityVal + postActionBondVal + postActionCash;

    return {
      cash,
      checkedProceeds,
      postActionCash,
      rawMarketVal,
      rawTotalCost,
      rawTotalPnl: rawMarketVal - rawTotalCost,
      rawTotalRetPct: rawTotalCost > 0 ? ((rawMarketVal - rawTotalCost) / rawTotalCost) * 100 : 0,
      totalAssetsRaw,
      totalAssetsPost,
      postActionEquityVal,
      postActionBondVal,
      equityRatioRaw: totalAssetsRaw > 0 ? ((rawMarketVal - enrichedHoldings.filter(x => x.isBond).reduce((s, x) => s + x.mktVal, 0)) / totalAssetsRaw) * 100 : 0,
      equityRatioPost: totalAssetsPost > 0 ? (postActionEquityVal / totalAssetsPost) * 100 : 0,
      bondRatioPost: totalAssetsPost > 0 ? (postActionBondVal / totalAssetsPost) * 100 : 0,
      cashRatioPost: totalAssetsPost > 0 ? (postActionCash / totalAssetsPost) * 100 : 0,
      holdings: enrichedHoldings,
      actionPlan: enrichedPlan,
    };
  }

  /* -------------------- 分頁 1：晨報 ＆ 行動 -------------------- */
  function renderMorningTab(snap) {
    const tr = state.market?.taiex_radar;
    if (tr) {
      $('taiexDateBadge').textContent = `TAIEX 收盤水位｜${tr.date}`;
      $('taiexCloseVal').textContent = fmtNum(tr.close, 2);
      const chgEl = $('taiexChangeVal');
      chgEl.textContent = `${fmtSigned(tr.change, 2)} (${fmtSigned(tr.change_pct, 2, '%')})`;
      chgEl.className = `num ${colorClass(tr.change)}`;

      const alertBadge = $('taiexAlertBadge');
      alertBadge.textContent = tr.status_badge || '紀律控管';
      alertBadge.className = `badge ${
        tr.alert_level === 'high_caution' ? 'badge-danger' : tr.alert_level === 'value_accumulate' ? 'badge-safe' : 'badge-gold'
      }`;

      $('taiexSuggestedPct').textContent = `${tr.suggested_equity_pct}%`;
      $('morningVerdictCopy').textContent = tr.morning_verdict;

      $('tileMaBias').innerHTML = `<span class="${colorClass(tr.bias_ma60)}">${fmtSigned(tr.bias_ma60, 1, '%')}</span> / <span class="${colorClass(tr.bias_ma240)}">${fmtSigned(tr.bias_ma240, 1, '%')}</span>`;
      $('tileMaNote').textContent = `季線 ${fmtNum(tr.ma60, 0)}｜年線 ${fmtNum(tr.ma240, 0)}｜RSI ${fmtNum(tr.rsi14, 1)}`;

      $('tileVolumeHeat').textContent = `${fmtNum(tr.turnover_yi, 0)} 億 (${tr.vol_ratio}x)`;
      $('tileVolumeNote').textContent = `20日均量 ${fmtNum(tr.ma20_turnover_yi, 0)} 億・${tr.vol_heat_label}`;

      $('tileInst5d').innerHTML = `<span class="${colorClass(tr.total_inst_5d_yi)}">${fmtSigned(tr.total_inst_5d_yi, 1, ' 億')}</span>`;
      $('tileInstNote').textContent = `外資 ${fmtSigned(tr.foreign_5d_yi, 1)} 億｜投信 ${fmtSigned(tr.trust_5d_yi, 1)} 億`;

      $('tileMargin').textContent = `${fmtNum(tr.margin_yi, 0)} 億`;
      $('tileMarginNote').textContent = `5日 ${fmtSigned(tr.margin_5d_diff_yi, 1)} 億｜20日 ${fmtSigned(tr.margin_20d_diff_yi, 1)} 億`;
    }

    // 1B. 真實資金水位條 ＆ 可打勾分批減碼掛單表
    const wrap = $('waterAndChecklistContainer');
    const resetBtn = $('resetChecklistBtn');
    const suggestedPct = tr?.suggested_equity_pct ?? 65;

    if (!snap) {
      resetBtn.hidden = true;
      wrap.innerHTML = `
        <div class="water-gauge-wrap">
          <div class="water-gauge-labels">
            <span>公開大盤建議股票水位上限：<strong>${suggestedPct}%</strong></span>
            <span class="muted">建議保留現金＆美債緩衝：${100 - suggestedPct}%</span>
          </div>
          <div class="water-track">
            <div class="water-fill-equity" style="width:${suggestedPct}%"></div>
          </div>
        </div>
        <div class="locked-placeholder">
          <div style="font-size:1.6rem;">🔒</div>
          <h3>尚未匯入本機部位資料</h3>
          <p>本公開網頁遵循雲端零個資原則。點擊下方按鈕貼上您的專屬 Base64/JSON 匯入碼，即可在瀏覽器本機解鎖「真實資金水位條」與「分批減碼掛單即時連動表」。</p>
          <button type="button" class="btn btn-primary" data-open-vault="1">立即貼上本機匯入碼解鎖</button>
        </div>
      `;
    } else {
      resetBtn.hidden = false;
      const eqPct = snap.equityRatioPost;
      const bondPct = snap.bondRatioPost;
      const cashPct = snap.cashRatioPost;
      const overUnder = eqPct - suggestedPct;
      const statusHtml = overUnder > 5
        ? `<span class="badge badge-danger">股票水位高於大盤建議 +${fmtNum(overUnder, 1)}%・宜按表逢彈減碼</span>`
        : overUnder < -5
          ? `<span class="badge badge-safe">水位低於上限 ${fmtNum(Math.abs(overUnder), 1)}%・具備低接加碼彈性</span>`
          : `<span class="badge badge-brand">水位符合大盤紀律區間（誤差 ±5% 內）</span>`;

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

      wrap.innerHTML = `
        <div style="display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:8px; margin-bottom:8px;">
          <div style="font-size:0.86rem;">總資產規模：<strong class="num">${fmtNum(snap.totalAssetsPost)} 元</strong></div>
          ${statusHtml}
        </div>
        <div class="water-gauge-wrap">
          <div class="water-gauge-labels">
            <span>🔵 股票曝險 <strong class="num">${fmtNum(eqPct, 1)}%</strong> (${fmtNum(Math.round(snap.postActionEquityVal / 10000))}萬)</span>
            <span>🟡 美債底座 <strong class="num">${fmtNum(bondPct, 1)}%</strong> (${fmtNum(Math.round(snap.postActionBondVal / 10000))}萬)</span>
            <span>🟢 機動現金 <strong class="num">${fmtNum(cashPct, 1)}%</strong> (${fmtNum(Math.round(snap.postActionCash / 10000))}萬)</span>
          </div>
          <div class="water-track" title="藍：股票部位 / 黃：美債ETF / 灰底剩餘：機動現金">
            <div class="water-fill-equity" style="width:${Math.min(100, eqPct).toFixed(1)}%"></div>
            <div class="water-fill-bond" style="width:${Math.min(100 - eqPct, bondPct).toFixed(1)}%"></div>
          </div>
          <div class="water-target-marker">
            <span>原始股票水位：<strong class="num">${fmtNum(snap.equityRatioRaw, 1)}%</strong> ➔ 勾選執行後：<strong class="num">${fmtNum(eqPct, 1)}%</strong>（大盤建議上限 ${suggestedPct}%）</span>
            <span>已勾選回收現金：<strong class="num">+${fmtNum(snap.checkedProceeds)} 元</strong></span>
          </div>
        </div>
        <div class="checklist-list" style="margin-top:14px;">
          ${checklistHtml}
        </div>
      `;
    }

    // 1C. 證交所最新內部人賣股警報 ＋ 本機持股交叉比對
    renderMorningInsider(snap);

    // 1D. 關鍵事件倒數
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

    const topItems = transfers.slice(0, 5);
    const listHtml = topItems.length
      ? topItems.map((t) => `
          <div style="padding:10px 12px; border-radius:10px; background:var(--bg-surface-elevated); border:1px solid var(--border-subtle); margin-bottom:8px; display:flex; justify-content:space-between; gap:10px; align-items:center;">
            <div>
              <div style="font-weight:700; font-size:0.89rem;">
                <span class="badge ${t.risk_level === 'high' ? 'badge-danger' : 'badge-warn'}">${escapeHtml(t.risk_tag)}</span>
                ${escapeHtml(t.code)} ${escapeHtml(t.name)} — ${escapeHtml(t.role)} (${escapeHtml(t.declarant)})
              </div>
              <div class="muted" style="font-size:0.78rem; margin-top:3px;">
                方式：${escapeHtml(t.method)}｜期間：${escapeHtml(t.period)}｜占其持股 ${t.transfer_pct_of_holding ?? '--'}%
              </div>
            </div>
            <div style="text-align:right; white-space:nowrap;">
              <div class="num up" style="font-weight:700; font-size:0.9rem;">${fmtNum(t.lots, 0)} 張</div>
              <div class="muted num" style="font-size:0.75rem;">約 ${t.est_value_wan ? fmtNum(t.est_value_wan, 0) + ' 萬' : '--'}</div>
            </div>
          </div>
        `).join('')
      : `<div class="muted" style="padding:16px 0;">今日暫無最新大股東申報轉讓紀錄。</div>`;

    container.innerHTML = personalBanner + listHtml + `
      <div style="text-align:right; margin-top:6px;">
        <button type="button" class="btn" data-jump-tab="radar" style="font-size:0.78rem;">查看完整申報轉讓＆高設質防雷榜 ➔</button>
      </div>
    `;
  }

  function renderCountdowns() {
    const now = new Date();
    const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    const msPerDay = 86400000;

    // 1. 每月 10 號月營收截止日
    let revTarget = new Date(now.getFullYear(), now.getMonth(), 10);
    if (todayStart > revTarget) {
      revTarget = new Date(now.getFullYear(), now.getMonth() + 1, 10);
    }
    const revDays = Math.round((revTarget - todayStart) / msPerDay);

    // 2. 近期核心 ETF / 台積電除息觀察日（季配/半年配固定月份中旬約 16~18 號）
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

    // 3. 2027/05 台股景氣循環「第 55 個月」觀察窗（自 2022/10 低點 12,629 起算第 55 個月）
    const cycleTarget = new Date(2027, 4, 1); // 2027-05-01
    const cycleDays = Math.round((cycleTarget - todayStart) / msPerDay);
    const monthsElapsed = (now.getFullYear() - 2022) * 12 + (now.getMonth() + 1 - 10);

    $('countdownContainer').innerHTML = `
      <div class="countdown-card">
        <div>
          <span class="badge badge-brand">每月基本面檢核</span>
          <h3 style="margin:8px 0 2px; font-size:0.96rem;">每月 10 號月營收全數揭露日</h3>
          <div class="countdown-days">${revDays === 0 ? '今日截止！' : `倒數 ${revDays} 天`}</div>
        </div>
        <p class="muted" style="margin:0; font-size:0.79rem;">
          目標日：${revTarget.getFullYear()}/${String(revTarget.getMonth() + 1).padStart(2, '0')}/10｜檢視持股單月 YoY 是否超越累計 YoY，淘汰營收失速股。
        </p>
      </div>

      <div class="countdown-card">
        <div>
          <span class="badge badge-safe">現金流再投入節點</span>
          <h3 style="margin:8px 0 2px; font-size:0.96rem;">${escapeHtml(nextEx?.label || '近期核心除息窗')}</h3>
          <div class="countdown-days">${nextEx?.days === 0 ? '今日除息！' : `倒數 ${nextEx?.days ?? '--'} 天`}</div>
        </div>
        <p class="muted" style="margin:0; font-size:0.79rem;">
          預估基準：${nextEx ? `${nextEx.dt.getFullYear()}/${String(nextEx.dt.getMonth() + 1).padStart(2, '0')}/${String(nextEx.dt.getDate()).padStart(2, '0')}` : '--'}｜領息入帳後紀律回買 0050 啟動複利滾雪球。
        </p>
      </div>

      <div class="countdown-card">
        <div>
          <span class="badge badge-gold">長波段費波那契轉折窗</span>
          <h3 style="margin:8px 0 2px; font-size:0.96rem;">2027/05 第 55 個月景氣觀察窗</h3>
          <div class="countdown-days">${cycleDays > 0 ? `倒數 ${cycleDays} 天` : '已進入觀察窗'}</div>
        </div>
        <p class="muted" style="margin:0; font-size:0.79rem;">
          自 2022/10 底部起算目前已走 <strong>第 ${Math.max(1, monthsElapsed)} 個月</strong>｜接近第 53～55 個月宜逐步調降總持股成數、鎖定長波段戰果。
        </p>
      </div>
    `;
  }

  /* -------------------- 分頁 2：獲利王（真實帳單照妖鏡 ＋ 6-2-2 模擬器） -------------------- */
  function renderProfitTab(snap) {
    const mirrorEl = $('billMirrorContainer');
    const detailCard = $('holdingsDetailCard');
    const totalBadge = $('portfolioTotalSummaryBadge');

    if (!snap) {
      detailCard.hidden = true;
      totalBadge.innerHTML = `<span class="badge badge-gold">公開教學範例模式</span>`;
      mirrorEl.innerHTML = `
        <div class="locked-placeholder">
          <div style="font-size:1.6rem;">🪞</div>
          <h3>匯入本機部位，立即啟動「真實帳單績效照妖鏡」</h3>
          <p>系統將自動把您的持股歸入「成長核心（如 0050/2330）」、「收息防禦底座（如 0056/00919/電信金融美債）」與「聽消息/景氣循環波段股」，殘酷對比各區塊真實報酬率與損益貢獻金額！</p>
          <button type="button" class="btn btn-primary" data-open-vault="1">貼上本機匯入碼解鎖帳單照妖鏡</button>
        </div>
      `;
    } else {
      detailCard.hidden = false;
      const signCls = colorClass(snap.rawTotalPnl);
      totalBadge.innerHTML = `
        <span class="badge ${snap.rawTotalPnl >= 0 ? 'badge-danger' : 'badge-safe'}" style="font-size:0.84rem; padding:5px 12px;">
          現股總損益：${fmtSigned(snap.rawTotalPnl, 0, ' 元')} (${fmtSigned(snap.rawTotalRetPct, 2, '%')})
        </span>
      `;

      const bucketDefs = [
        {
          key: 'growth_core',
          title: '🚀 成長核心引擎',
          desc: '市值型 ETF / 台積電 / AI 權值核心',
          match: (h) => h.bucket === 'growth_core',
        },
        {
          key: 'dividend_base',
          title: '🛡️ 收息與防禦底座',
          desc: '高息 ETF / 電信金融民生 / 美債20年',
          match: (h) => h.bucket === 'dividend_base' || h.bucket === 'bond_defensive',
        },
        {
          key: 'swing_trade',
          title: '🎢 聽消息 / 景氣循環波段股',
          desc: '高波動單一題材、面板記憶體鋼鐵網通波段',
          match: (h) => h.bucket !== 'growth_core' && h.bucket !== 'dividend_base' && h.bucket !== 'bond_defensive',
        },
      ];

      const bucketCardsHtml = bucketDefs.map((b) => {
        const items = snap.holdings.filter(b.match);
        const cost = items.reduce((s, x) => s + x.totalCost, 0);
        const val = items.reduce((s, x) => s + x.mktVal, 0);
        const pnl = val - cost;
        const ret = cost > 0 ? (pnl / cost) * 100 : 0;
        const shareOfEquity = snap.rawMarketVal > 0 ? (val / snap.rawMarketVal) * 100 : 0;
        const cls = colorClass(pnl);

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

      mirrorEl.innerHTML = `<div class="grid-3">${bucketCardsHtml}</div>`;

      // 渲染 15 檔完整估值與技術健檢總表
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
              <th class="right">PE (5年位階)</th>
              <th class="right">PB (5年位階)</th>
              <th class="right">季線 / 年線乖離</th>
              <th class="right">1Y MDD / RSI14</th>
              <th class="right">20日外資 / 投信(張)</th>
            </tr>
          </thead>
          <tbody>${rowsHtml}</tbody>
        </table>
      `;

      // 首次載入本機部位時，自動將真實總資產同步至 6-2-2 模擬器起始值
      if (!state.simSyncedWithProfile) {
        const realWan = Math.round(snap.totalAssetsRaw / 10000);
        const slider = $('simInitialWan');
        if (slider && realWan >= 50 && realWan <= 3000) {
          slider.value = String(realWan);
          state.simSyncedWithProfile = true;
        }
      }
    }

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

    // 6-2-2 加權組合年化報酬率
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
        <div class="stat-tile-label">5 年多創造超額財富差距</div>
        <div class="stat-tile-val" style="color:var(--brand-primary);">${fmtSigned(diffWan, 1, ' 萬')}</div>
        <div class="stat-tile-note">對照未汰弱組合終值 ${fmtNum(endDrag, 1)} 萬</div>
      </div>
    `;

    $('sim622ChartBox').innerHTML = buildDualLineSvg(
      pts622,
      ptsDrag,
      ['現在', '第1年', '第2年', '第3年', '第4年', '第5年'],
      '6-2-2 獲利王配置',
      '未汰弱波段拖累組'
    );
  }

  function buildDualLineSvg(seriesA, seriesB, labels, nameA, nameB) {
    const w = 520;
    const h = 220;
    const padL = 52;
    const padR = 20;
    const padT = 26;
    const padB = 34;
    const allVals = [...seriesA, ...seriesB];
    const minV = Math.min(...allVals) * 0.94;
    const maxV = Math.max(...allVals) * 1.05 || 100;
    const span = Math.max(1, maxV - minV);

    const xOf = (i) => padL + (i / (labels.length - 1)) * (w - padL - padR);
    const yOf = (v) => padT + (1 - (v - minV) / span) * (h - padT - padB);

    const pathA = seriesA.map((v, i) => `${i === 0 ? 'M' : 'L'}${xOf(i).toFixed(1)},${yOf(v).toFixed(1)}`).join(' ');
    const pathB = seriesB.map((v, i) => `${i === 0 ? 'M' : 'L'}${xOf(i).toFixed(1)},${yOf(v).toFixed(1)}`).join(' ');

    const dotsA = seriesA.map((v, i) => `<circle cx="${xOf(i).toFixed(1)}" cy="${yOf(v).toFixed(1)}" r="4" fill="var(--brand-primary)" />`).join('');
    const dotsB = seriesB.map((v, i) => `<circle cx="${xOf(i).toFixed(1)}" cy="${yOf(v).toFixed(1)}" r="3.5" fill="var(--text-muted)" />`).join('');

    const xLabels = labels.map((lb, i) =>
      `<text x="${xOf(i).toFixed(1)}" y="${h - 10}" text-anchor="middle" fill="var(--text-muted)" font-size="11">${lb}</text>`
    ).join('');

    const yTicks = [0, 0.5, 1].map((t) => {
      const val = minV + span * t;
      const y = yOf(val).toFixed(1);
      return `
        <line x1="${padL}" y1="${y}" x2="${w - padR}" y2="${y}" stroke="var(--border-subtle)" stroke-dasharray="3 3" />
        <text x="${padL - 6}" y="${Number(y) + 4}" text-anchor="end" fill="var(--text-muted)" font-size="10.5">${fmtNum(val, 0)}萬</text>
      `;
    }).join('');

    return `
      <svg viewBox="0 0 ${w} ${h}" role="img" aria-label="${nameA} 與 ${nameB} 成長曲線比較圖">
        ${yTicks}
        <path d="${pathB}" fill="none" stroke="var(--text-muted)" stroke-width="2.2" stroke-dasharray="5 4" />
        <path d="${pathA}" fill="none" stroke="var(--brand-primary)" stroke-width="3.2" />
        ${dotsB}
        ${dotsA}
        ${xLabels}
        <circle cx="${padL + 6}" cy="12" r="4" fill="var(--brand-primary)" />
        <text x="${padL + 15}" y="16" fill="var(--text-primary)" font-size="11" font-weight="600">${escapeHtml(nameA)}</text>
        <circle cx="${padL + 165}" cy="12" r="4" fill="var(--text-muted)" />
        <text x="${padL + 174}" y="16" fill="var(--text-secondary)" font-size="11">${escapeHtml(nameB)}</text>
      </svg>
    `;
  }

  /* -------------------- 分頁 3：邊際雷達 -------------------- */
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

    $('marginalTableWrap').innerHTML = `
      <table class="data-table">
        <thead>
          <tr>
            <th>代號 / 名稱</th>
            <th>產業別</th>
            <th class="right">收盤 (漲跌)</th>
            <th class="right">單月 YoY</th>
            <th class="right">累計 YoY</th>
            <th class="right">邊際加速差</th>
            <th class="right">月增 MoM</th>
            <th class="right">Q3 EPS / 營益率</th>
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
            <th>轉讓方式</th>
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

    // 董監高設質表
    const pledges = state.market?.insider_alerts?.high_pledge || [];
    $('highPledgeTableWrap').innerHTML = `
      <table class="data-table" style="min-width:520px;">
        <thead>
          <tr>
            <th>標的</th>
            <th class="right">全體董監設質比</th>
            <th class="right">設質總張數</th>
            <th>最高質押內部人</th>
          </tr>
        </thead>
        <tbody>
          ${pledges.slice(0, 25).map((p) => `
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

  /* -------------------- 分頁 4：穿透 X 光 -------------------- */
  function renderXrayTab(snap) {
    const etfMeta = state.market?.etf_xray || {};
    const compEl = $('xrayComparisonContainer');

    $('xraySurfaceBtn').classList.toggle('active', state.xrayMode === 'surface');
    $('xrayPenetratedBtn').classList.toggle('active', state.xrayMode === 'penetrated');

    if (!snap) {
      compEl.innerHTML = `
        <div class="locked-placeholder">
          <div style="font-size:1.6rem;">🔬</div>
          <h3>匯入本機部位後即可對比「表面帳單占比 vs 穿透後真實台積電 / AI 總曝險」</h3>
          <p>許多投資人以為自己台積電買很少，穿透 0050（含約 58% 台積電）與主動成長 ETF 後才發現真實半導體與 AI 曝險超過總資產 7 成！下方可先瀏覽公開四大 ETF 底層結構。</p>
          <button type="button" class="btn btn-primary" data-open-vault="1">貼上本機匯入碼啟動 X 光穿透</button>
        </div>
      `;
    } else {
      const total = snap.totalAssetsRaw;
      const direct2330 = snap.holdings.find((h) => h.code === '2330')?.mktVal || 0;
      const techIndivCodes = new Set(['2330', '2317', '2408', '3702', '4906', '2454', '2308', '2382', '2303', '3034']);
      const directTechIndiv = snap.holdings
        .filter((h) => !h.code.startsWith('00') && techIndivCodes.has(h.code))
        .reduce((s, h) => s + h.mktVal, 0);
      const etfTotalVal = snap.holdings
        .filter((h) => h.code.startsWith('00') && !h.isBond)
        .reduce((s, h) => s + h.mktVal, 0);
      const bondAndCash = snap.cash + snap.holdings.filter((h) => h.isBond).reduce((s, h) => s + h.mktVal, 0);

      // 穿透計算隱藏在 ETF 裡的台積電與 AI/電子金額
      let hidden2330 = 0;
      let hiddenTech = 0;
      snap.holdings.forEach((h) => {
        const meta = etfMeta[h.code];
        if (meta) {
          hidden2330 += h.mktVal * (meta.tsmc_weight / 100);
          hiddenTech += h.mktVal * (meta.ai_tech_weight / 100);
        }
      });

      const true2330 = direct2330 + hidden2330;
      const trueTechAll = directTechIndiv + hiddenTech;
      const nonTechVal = Math.max(0, total - trueTechAll - bondAndCash);

      const surface2330Pct = (direct2330 / total) * 100;
      const true2330Pct = (true2330 / total) * 100;
      const surfaceTechPct = (directTechIndiv / total) * 100;
      const trueTechPct = (trueTechAll / total) * 100;

      const isPen = state.xrayMode === 'penetrated';
      const rows = isPen
        ? [
            { label: '🔥 穿透後「真實 2330 台積電」總曝險（現股＋0050/00981A 內含）', val: true2330, pct: true2330Pct, gold: true },
            { label: '⚡ 穿透後「真實 AI / 半導體 / 電子股」總曝險（含全數台股 ETF 底層電子）', val: trueTechAll, pct: trueTechPct, gold: false },
            { label: '🏦 穿透後「金融 / 電信 / 食品民生傳產」真實占比', val: nonTechVal, pct: (nonTechVal / total) * 100, gold: false },
            { label: '🛡️ 美債 20 年 ETF ＋ 帳外機動現金緩衝', val: bondAndCash, pct: (bondAndCash / total) * 100, gold: false },
          ]
        : [
            { label: '📄 表面帳單「2330 台積電」現股直接占比（未計入 ETF 內含部位）', val: direct2330, pct: surface2330Pct, gold: true },
            { label: '📦 表面帳單「台股 ETF 合計 (0050/0056/00919/00981A)」模糊黑盒占比', val: etfTotalVal, pct: (etfTotalVal / total) * 100, gold: false },
            { label: '💻 表面帳單「電子個股直接持有 (鴻海/南亞科/大聯大/正文等)」占比', val: directTechIndiv - direct2330, pct: ((directTechIndiv - direct2330) / total) * 100, gold: false },
            { label: '🛡️ 美債 20 年 ETF ＋ 帳外機動現金緩衝', val: bondAndCash, pct: (bondAndCash / total) * 100, gold: false },
          ];

      compEl.innerHTML = `
        <div class="grid-2" style="margin-bottom:16px;">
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
            <div class="stat-tile-note">穿透後總計 <strong>${fmtNum(Math.round(trueTechAll / 10000))} 萬</strong> 高度連動電子景氣，故減碼弱勢記憶體/網通極為關鍵！</div>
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

    // 四大 ETF 成分股拆解卡
    const userHoldMap = Object.fromEntries((snap?.holdings || []).map((h) => [h.code, h]));
    $('etfAnatomyGrid').innerHTML = ['0050', '0056', '00919', '00981A'].map((code) => {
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

  /* -------------------- 分頁 5：股息複利 -------------------- */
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
        <div class="locked-placeholder" style="padding:18px;">
          <p style="margin-bottom:10px;">匯入本機部位後，月曆將自動乘上您的實際股數，精算 1～12 月預估領息金額、成本殖利率與月均被動現金流。</p>
          <button type="button" class="btn btn-primary" data-open-vault="1">貼上本機匯入碼計算專屬領息月曆</button>
        </div>
      `;
      Object.entries(divMeta).forEach(([code, meta]) => {
        (meta.months || []).forEach((m) => {
          months[m - 1].items.push({ code, text: `${code} (${meta.freq})` });
        });
      });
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
      // 方案 A：股息領現花掉（僅保留原本金自然成長）
      spentCashAccum += curDiv;
      seriesSpend.push(Number(principal.toFixed(1)));

      // 方案 B：股息 100% 自動回買 0050 參與年化複利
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

    $('dripChartBox').innerHTML = buildDualLineSvg(
      seriesReinvest,
      seriesSpend,
      ['現在', 'Y1', 'Y2', 'Y3', 'Y4', 'Y5', 'Y6', 'Y7', 'Y8', 'Y9', 'Y10'],
      '100% 股息回買 0050 總資產',
      '股息領現花掉後剩餘本金'
    );
  }

  /* -------------------- 狀態列、主題切換與保險箱視窗 -------------------- */
  function updatePrivacyBanner(snap) {
    const banner = $('privacyBanner');
    const txt = $('privacyBannerText');
    const openBtn = $('openVaultBtn');
    const bannerBtn = $('bannerImportBtn');

    if (!snap) {
      banner.className = 'privacy-banner locked';
      txt.innerHTML = `<span>🛡️ <strong>雲端零個資公開模式</strong>：GitHub 公開倉庫不含任何個人股數、成本或現金。點擊右側貼上本機匯入碼即可在瀏覽器解鎖專屬儀表板。</span>`;
      openBtn.textContent = '🔑 匯入本機部位';
      openBtn.className = 'btn btn-primary';
      bannerBtn.textContent = '貼上本機匯入碼';
    } else {
      banner.className = 'privacy-banner unlocked';
      txt.innerHTML = `<span>✅ <strong>本機隱私部位已解鎖（僅存於此裝置 localStorage）</strong>：共載入 <strong>${snap.holdings.length} 檔現股</strong>＋機動現金，即時總資產 <strong class="num">${fmtNum(snap.totalAssetsRaw)} 元</strong>。</span>`;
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

  function openVaultModal() {
    const modal = $('vaultModal');
    const msg = $('vaultFeedbackMsg');
    msg.textContent = '';
    if (state.profile) {
      $('vaultImportTextarea').value = encodeUtf8Base64(state.profile);
      msg.style.color = 'var(--text-muted)';
      msg.textContent = '上方顯示您目前儲存於本機的 Base64 匯入碼，可直接複製同步至手機，或貼上新碼覆蓋。';
    } else {
      $('vaultImportTextarea').value = '';
    }
    modal.classList.add('open');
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

  function bindEvents() {
    // 桌機與手機 5 分頁切換
    document.querySelectorAll('[data-tab]').forEach((btn) => {
      btn.addEventListener('click', () => switchTab(btn.dataset.tab));
    });

    // 深淺色切換
    $('themeToggleBtn').addEventListener('click', () => {
      const cur = document.documentElement.getAttribute('data-theme');
      applyTheme(cur === 'dark' ? 'light' : 'dark');
    });

    // 開關本機保險箱 Modal
    $('openVaultBtn').addEventListener('click', openVaultModal);
    $('bannerImportBtn').addEventListener('click', openVaultModal);
    $('closeVaultModalBtn').addEventListener('click', closeVaultModal);
    $('cancelVaultBtn').addEventListener('click', closeVaultModal);
    $('vaultModal').addEventListener('click', (e) => {
      if (e.target === $('vaultModal')) closeVaultModal();
    });

    // 動態委派事件（打勾分批減碼、跳轉分頁、開啟匯入窗）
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
      const openBtn = e.target.closest('[data-open-vault]');
      if (openBtn) {
        openVaultModal();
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

    // 儲存並解鎖本機部位
    $('saveVaultBtn').addEventListener('click', () => {
      const raw = $('vaultImportTextarea').value;
      const msg = $('vaultFeedbackMsg');
      try {
        const parsed = decodeImportPayload(raw);
        state.profile = parsed;
        state.simSyncedWithProfile = false;
        state.dripSyncedWithProfile = false;
        localStorage.setItem(STORAGE_KEYS.PROFILE, JSON.stringify(parsed));
        msg.style.color = 'var(--tw-down)';
        msg.textContent = `✅ 成功匯入 ${parsed.holdings.length} 檔持股至本機 localStorage！`;
        renderAll();
        setTimeout(closeVaultModal, 450);
      } catch (err) {
        msg.style.color = 'var(--tw-up)';
        msg.textContent = `❌ 匯入失敗：${err.message}`;
      }
    });

    // 複製 Base64 匯出碼
    $('exportBase64Btn').addEventListener('click', async () => {
      const msg = $('vaultFeedbackMsg');
      if (!state.profile) {
        msg.style.color = 'var(--tw-up)';
        msg.textContent = '目前本機尚無部位可供匯出。';
        return;
      }
      const b64 = encodeUtf8Base64(state.profile);
      $('vaultImportTextarea').value = b64;
      try {
        await navigator.clipboard.writeText(b64);
        msg.style.color = 'var(--tw-down)';
        msg.textContent = '✅ 已複製專屬 Base64 匯入碼至剪貼簿！可貼至手機瀏覽器同步解鎖。';
      } catch (_) {
        $('vaultImportTextarea').select();
        msg.style.color = 'var(--brand-primary)';
        msg.textContent = '已產生 Base64 碼於文字框，請全選複製。';
      }
    });

    // 清除本機個資
    $('clearVaultBtn').addEventListener('click', () => {
      localStorage.removeItem(STORAGE_KEYS.PROFILE);
      localStorage.removeItem(STORAGE_KEYS.CHECKED);
      state.profile = null;
      state.checkedMap = {};
      $('vaultImportTextarea').value = '';
      $('vaultFeedbackMsg').style.color = 'var(--text-muted)';
      $('vaultFeedbackMsg').textContent = '🗑️ 已徹底清除本機瀏覽器內所有個人部位資料，恢復公開零個資模式。';
      renderAll();
    });

    // 6-2-2 模擬器滑桿
    ['simInitialWan', 'simMonthlyWan', 'simCoreRet', 'simBaseRet', 'simSatRet', 'simDragRet'].forEach((id) => {
      $(id).addEventListener('input', renderSim622);
    });

    // 邊際雷達搜尋與排序
    $('radarSearchInput').addEventListener('input', () => renderRadarTab(computePortfolioSnapshot()));
    $('radarIndustrySelect').addEventListener('change', () => renderRadarTab(computePortfolioSnapshot()));
    $('radarSortSelect').addEventListener('change', () => renderRadarTab(computePortfolioSnapshot()));

    // 穿透 X 光切換
    $('xraySurfaceBtn').addEventListener('click', () => {
      state.xrayMode = 'surface';
      renderXrayTab(computePortfolioSnapshot());
    });
    $('xrayPenetratedBtn').addEventListener('click', () => {
      state.xrayMode = 'penetrated';
      renderXrayTab(computePortfolioSnapshot());
    });

    // 股息 10 年複利滑桿
    ['dripBaseWan', 'dripAnnualDivWan', 'drip0050Return', 'dripDivGrowth'].forEach((id) => {
      $(id).addEventListener('input', renderDripSim);
    });

    // PWA 安裝提示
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
  }

  async function init() {
    loadLocalStorageState();
    bindEvents();

    // 註冊 PWA Service Worker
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
