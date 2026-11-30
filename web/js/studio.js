/* ==================== O-Cleaner Studio 模式（纯净清透玻璃 ↔ 高斯磨砂 + 比例矩形树图） ==================== */
/* 零第三方依赖；完全复用 app.js 的实时 STATE / FS / selected / selPaths / 分析工具与安全护栏。 */
(function () {
  "use strict";

  const UI_KEY = "oc-ui-mode";
  const MAT_KEY = "oc-glass-mat";
  const ST_THEME_KEY = "oc-st-theme";
  const ST_BG_KEY = "oc-st-bg";
  const ST_SUBS_KEY = "oc-st-subs";
  let stTab = "treemap";   // treemap | games | analysis
  let stQuery = "";
  let stShowSubs = false;
  let stShowAll = false;
  let _mounted = false;
  let _ro = null;

  try { stShowSubs = localStorage.getItem(ST_SUBS_KEY) === "1"; } catch (_) {}

  function openStudioModal(fn) {
    const m = $("modal"), mask = $("mask");
    if (m && mask && m.parentElement !== mask) mask.appendChild(m);
    if (mask) mask.classList.add("on");
    if (typeof fn === "function") fn();
  }

  function isStudio() {
    return document.documentElement.dataset.ui === "studio";
  }

  function getGlassMat() {
    let m = "clear";
    try { m = localStorage.getItem(MAT_KEY) || "clear"; } catch (_) {}
    return m === "frosted" ? "frosted" : "clear";
  }

  function getStTheme() {
    let th = "light";
    try { th = localStorage.getItem(ST_THEME_KEY) || "light"; } catch (_) {}
    return th === "dark" ? "dark" : "light";
  }

  function applyStBg(dataUrl) {
    const bd = $("stBackdrop");
    const clr = $("stBgClearBtn");
    if (dataUrl) {
      if (bd) bd.style.backgroundImage = `url("${dataUrl.replace(/"/g, "")}")`;
      document.documentElement.dataset.stHasBg = "1";
      if (clr) clr.style.display = "inline-flex";
    } else {
      if (bd) bd.style.backgroundImage = "";
      delete document.documentElement.dataset.stHasBg;
      if (clr) clr.style.display = "none";
    }
  }

  function loadStBg() {
    let v = "";
    try { v = localStorage.getItem(ST_BG_KEY) || ""; } catch (_) {}
    applyStBg(v);
  }

  function syncThemeIco() {
    const box = $("stThemeIco");
    if (!box) return;
    const dark = document.documentElement.dataset.stTheme === "dark";
    box.innerHTML = dark
      ? `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M6.34 17.66l-1.41 1.41M19.07 4.93l-1.41 1.41"/></svg>`
      : `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z"/></svg>`;
  }

  function setStTheme(th) {
    const v = th === "dark" ? "dark" : "light";
    document.documentElement.dataset.stTheme = v;
    try { localStorage.setItem(ST_THEME_KEY, v); } catch (_) {}
    syncThemeIco();
  }

  function setGlassMat(mat) {
    const m = mat === "frosted" ? "frosted" : "clear";
    document.documentElement.dataset.glass = m;
    try { localStorage.setItem(MAT_KEY, m); } catch (_) {}
    const lbl = $("stMatLbl");
    if (lbl) lbl.textContent = m === "frosted" ? t("st.glassFrosted", "高斯磨砂") : t("st.glassClear", "清透玻璃");
  }

  function setUiMode(mode) {
    const m = mode === "studio" ? "studio" : "classic";
    document.documentElement.dataset.ui = m;
    try { localStorage.setItem(UI_KEY, m); } catch (_) {}
    if (m === "studio") {
      document.documentElement.dataset.glass = getGlassMat();
      document.documentElement.dataset.stTheme = getStTheme();
      ensureMounted();
      syncThemeIco();
      syncStudio();
    } else if (typeof renderChart === "function" && FS) {
      try { renderOverview(); renderChart(); } catch (_) {}
    }
  }

  /* ---- Squarified Treemap 算法（温和幂律缩放，兼顾真实占比与小项可读性） ---- */
  function squarify(items, x, y, w, h) {
    const rects = [];
    if (!items.length || w <= 2 || h <= 2) return rects;
    const weights = items.map(it => Math.pow(Math.max(1, it.size || 1), 0.72));
    const total = weights.reduce((a, b) => a + b, 0);
    if (total <= 0) return rects;
    const areaScale = (w * h) / total;
    const list = items.map((it, i) => ({ it, area: Math.max(1, weights[i] * areaScale) }));

    function worst(row, side) {
      if (!row.length || side <= 0) return Infinity;
      const sum = row.reduce((a, b) => a + b.area, 0);
      let mx = 0, mn = Infinity;
      for (const r of row) {
        if (r.area > mx) mx = r.area;
        if (r.area < mn) mn = r.area;
      }
      const s2 = side * side;
      return Math.max((s2 * mx) / (sum * sum), (sum * sum) / (s2 * mn));
    }

    let rx = x, ry = y, rw = w, rh = h;
    let row = [];
    for (let i = 0; i < list.length; i++) {
      const cur = list[i];
      const side = Math.min(rw, rh);
      if (!row.length || worst(row.concat(cur), side) <= worst(row, side)) {
        row.push(cur);
      } else {
        layoutRow(row);
        row = [cur];
      }
    }
    if (row.length) layoutRow(row);

    function layoutRow(r) {
      const sum = r.reduce((a, b) => a + b.area, 0);
      const horiz = rw >= rh;
      if (horiz) {
        const colW = rh > 0 ? sum / rh : 0;
        let cy = ry;
        for (const c of r) {
          const ch = colW > 0 ? c.area / colW : 0;
          rects.push({ it: c.it, x: rx, y: cy, w: colW, h: ch });
          cy += ch;
        }
        rx += colW;
        rw = Math.max(0, rw - colW);
      } else {
        const rowH = rw > 0 ? sum / rw : 0;
        let cx = rx;
        for (const c of r) {
          const cw = rowH > 0 ? c.area / rowH : 0;
          rects.push({ it: c.it, x: cx, y: ry, w: cw, h: rowH });
          cx += cw;
        }
        ry += rowH;
        rh = Math.max(0, rh - rowH);
      }
    }
    return rects;
  }

  function isRowPicked(it) {
    if (!it) return false;
    return it.target_id && SCAN[it.target_id]
      ? selected.has(it.target_id)
      : selPaths.has(it.path);
  }

  function toggleRowPick(it) {
    if (!it || it.hidden_group || it.hidden_agg || it.excluded) return;
    const on = !isRowPicked(it);
    if (it.target_id && SCAN[it.target_id]) setSel(it.target_id, on);
    else if (on) selPaths.add(it.path);
    else selPaths.delete(it.path);
    updateFooter();
    syncStudio();
  }

  function getStudioRows() {
    if (!FS || !FS.nodes) return [];
    const parts = typeof fsLayerParts === "function" ? fsLayerParts() : { vis: [], hid: [] };
    let rows = (parts.vis || []).filter(n => (n.size || 0) > 0 && !n.hidden_agg);
    if (stQuery) {
      const q = stQuery.toLowerCase();
      rows = (FS.nodes || []).filter(n =>
        (n.size || 0) > 0 && !n.hidden_sys &&
        (String(n.name || "").toLowerCase().includes(q) || String(n.path || "").toLowerCase().includes(q))
      );
    }
    rows = rows.slice().sort((a, b) => (b.size || 0) - (a.size || 0));
    return rows;
  }

  /* ---- 基于 Snell 折射定律 + 圆角矩形 SDF 的真实 3D 液态玻璃光学贴图生成器 ---- */
  function genOpticalMaps(w, h, radius, bezel, nGlass) {
    const dCv = document.createElement("canvas");
    dCv.width = w; dCv.height = h;
    const dCtx = dCv.getContext("2d");
    const dImg = dCtx.createImageData(w, h);

    const sCv = document.createElement("canvas");
    sCv.width = w; sCv.height = h;
    const sCtx = sCv.getContext("2d");
    const sImg = sCtx.createImageData(w, h);

    const hw = w / 2, hh = h / 2;
    const bx = hw - radius, by = hh - radius;
    const invN = 1.0 / (nGlass || 1.52);

    for (let y = 0; y < h; y++) {
      const py = y + 0.5 - hh;
      const ay = Math.abs(py) - by;
      for (let x = 0; x < w; x++) {
        const px = x + 0.5 - hw;
        const ax = Math.abs(px) - bx;
        const qx = Math.max(ax, 0), qy = Math.max(ay, 0);
        const outD = Math.hypot(qx, qy);
        const inD = Math.min(Math.max(ax, ay), 0);
        const sdf = outD + inD - radius; // <= 0 inside rounded rect
        const distFromEdge = -sdf;
        const idx = (y * w + x) * 4;

        let dx = 0, dy = 0, spec = 0;
        if (distFromEdge >= 0 && distFromEdge < bezel) {
          // 计算指向边缘的单位法线 (nx, ny)
          let nx = 0, ny = 0;
          if (outD > 1e-4) {
            nx = (qx / outD) * (px < 0 ? -1 : 1);
            ny = (qy / outD) * (py < 0 ? -1 : 1);
          } else if (ax > ay) {
            nx = px < 0 ? -1 : 1;
          } else {
            ny = py < 0 ? -1 : 1;
          }
          // 凸面超椭圆玻璃剖面 f(t) = (1 - (1 - t)^4)^(1/4) -> 物理折射斜率（外沿 2.5px 平滑归零防越界蓝边）
          const t = Math.max(0, Math.min(1, distFromEdge / bezel));
          const edgeFade = Math.min(1, distFromEdge / 2.8);
          const u = 1 - t;
          const u3 = u * u * u;
          const slope = u3 / Math.pow(Math.max(0.02, 1 - u3 * u), 0.75);
          const angle = Math.atan(Math.min(4.2, slope * 1.35));
          const sinR = Math.sin(angle) * invN;
          const deflect = Math.sin(angle - Math.asin(Math.min(0.99, sinR)));
          const mag = Math.min(1, deflect * 1.9) * edgeFade;
          dx = -nx * mag;
          dy = -ny * mag;

          // 135° 主高光 + 对角微弱二次反光（真实厚玻璃边缘菲涅尔高光）
          const rim = Math.pow(1 - t, 1.85) * edgeFade;
          const dot1 = Math.max(0, -(nx * 0.72 + ny * 0.70));
          const dot2 = Math.max(0, (nx * 0.65 + ny * 0.76)) * 0.45;
          spec = Math.min(1, rim * (0.12 + Math.pow(dot1, 1.5) * 0.88 + Math.pow(dot2, 1.6) * 0.55));
        }

        dImg.data[idx] = Math.max(0, Math.min(255, Math.round(128 + dx * 127)));
        dImg.data[idx + 1] = Math.max(0, Math.min(255, Math.round(128 + dy * 127)));
        dImg.data[idx + 2] = 128;
        dImg.data[idx + 3] = 255;

        const sv = Math.round(spec * 255);
        sImg.data[idx] = 255;
        sImg.data[idx + 1] = 255;
        sImg.data[idx + 2] = 255;
        sImg.data[idx + 3] = sv;
      }
    }
    dCtx.putImageData(dImg, 0, 0);
    sCtx.putImageData(sImg, 0, 0);
    return { disp: dCv.toDataURL("image/png"), spec: sCv.toDataURL("image/png") };
  }

  function buildLiquidSvg() {
    const card = genOpticalMaps(256, 256, 26, 30, 1.52);
    const pill = genOpticalMaps(384, 64, 30, 18, 1.50);
    const mkFilter = (id, maps, scale) => `
      <filter id="${id}" x="0%" y="0%" width="100%" height="100%" color-interpolation-filters="sRGB">
        <feGaussianBlur in="SourceGraphic" stdDeviation="2.0" edgeMode="duplicate" result="blurBg"/>
        <feImage href="${maps.disp}" x="0" y="0" width="100%" height="100%" preserveAspectRatio="none" result="dMap"/>
        <feDisplacementMap in="blurBg" in2="dMap" scale="${scale}" xChannelSelector="R" yChannelSelector="G" result="refract"/>
        <feImage href="${maps.spec}" x="0" y="0" width="100%" height="100%" preserveAspectRatio="none" result="sMap"/>
        <feBlend in="refract" in2="sMap" mode="screen"/>
      </filter>`;
    return `<svg id="stLiquidSvg" aria-hidden="true" style="position:fixed;width:0;height:0;pointer-events:none;overflow:hidden"><defs>
      ${mkFilter("stLiquidCard", card, 28)}
      ${mkFilter("stLiquidPill", pill, 20)}
    </defs></svg>`;
  }

  function ensureMounted() {
    if (_mounted) return;
    const root = $("studioRoot");
    if (!root) return;
    _mounted = true;
    root.innerHTML = `
      ${buildLiquidSvg()}
      <div class="st-backdrop" id="stBackdrop"></div>
      <div class="st-grain"></div>
      <input type="file" id="stBgFile" accept="image/*" style="display:none">
      <div class="st-glass st-cmd">
        <div class="st-brand">
          <span class="st-brand-ico">
            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1">
              <circle cx="12" cy="12" r="8"/><path d="M12 4a8 8 0 0 1 8 8" stroke="var(--st-mint)"/>
            </svg>
          </span>
          <span>O-Cleaner</span>
        </div>
        <div class="st-search">
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" style="opacity:.65;flex-shrink:0">
            <circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/>
          </svg>
          <input id="stSearch" type="text" placeholder="${esc(t("st.searchPh", "搜索"))}" autocomplete="off">
          <span class="st-kbd">/</span>
        </div>
        <div class="st-seg" id="stDrives"></div>
        <button type="button" class="st-chip" id="stMatBtn">
          <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
            <path d="M12 2.69l5.66 5.66a8 8 0 1 1-11.31 0z"/>
          </svg>
          <span id="stMatLbl">${esc(getGlassMat() === "frosted" ? t("st.glassFrosted", "高斯磨砂") : t("st.glassClear", "清透玻璃"))}</span>
        </button>
        <button type="button" class="st-chip" id="stBgBtn" title="${esc(t("st.bgBtn", "背景图（左键更换 / 右键恢复纯白）"))}" aria-label="${esc(t("st.bgBtn", "背景图（左键更换 / 右键恢复纯白）"))}">
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
            <rect x="3" y="3" width="18" height="18" rx="3"/><circle cx="8.5" cy="8.5" r="1.5"/><path d="m21 15-5-5L5 21"/>
          </svg>
        </button>
        <button type="button" class="st-chip" id="stBgClearBtn" style="display:none" title="${esc(t("st.bgClear", "恢复默认白底"))}">✕ ${esc(t("st.bgClear", "白底"))}</button>
        <button type="button" class="st-chip" id="stThemeBtn" title="${esc(t("st.themeToggle", "切换深色 / 浅色主题"))}" aria-label="${esc(t("st.themeToggle", "切换深色 / 浅色主题"))}">
          <span id="stThemeIco" style="display:inline-flex;align-items:center"></span>
        </button>
        <button type="button" class="st-chip" id="stBackClassic">${esc(t("st.classicBtn", "经典版"))}</button>
      </div>

      <div class="st-body">
        <div class="st-glass st-stage" id="stStage">
          <div class="st-stage-head">
            <div class="st-crumbs" id="stCrumbs"></div>
            <div style="display:flex;align-items:center;gap:8px">
              <button type="button" class="st-chip" id="stSubToggle">${esc(stShowSubs ? t("st.subOn", "展开子项") : t("st.subOff", "仅顶层"))}</button>
              <div class="st-seg" id="stViewTabs">
                <button type="button" data-st="treemap" class="on">${esc(t("st.tabArea", "面积"))}</button>
                <button type="button" data-st="games">${esc(t("st.tabGames", "游戏"))}</button>
                <button type="button" data-st="analysis">${esc(t("st.tabAnalysis", "分析"))}</button>
              </div>
            </div>
          </div>
          <div id="stMain" style="flex:1;display:flex;flex-direction:column;min-height:0;overflow-y:auto;overflow-x:hidden;padding-right:2px"></div>
        </div>

        <div class="st-side">
          <div class="st-glass st-side-card" id="stDriveCard"></div>
          <div class="st-glass st-side-card" style="flex:1;display:flex;flex-direction:column;gap:8px">
            <div style="font-size:12px;font-weight:600;color:var(--st-dim);margin-bottom:2px">${esc(t("st.toolsTitle", "工具"))}</div>
            <button type="button" class="st-tool-row" data-st-tool="games">
              <span class="st-tool-ico"><svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><rect x="2" y="6" width="20" height="12" rx="4"/><path d="M6 12h4M8 10v4M15 11h.01M18 13h.01"/></svg></span>
              <span style="flex:1;font-weight:500">${esc(t("st.toolGames", "游戏残留"))}</span>
              <span class="st-mono st-dim" id="stToolGamesStat">—</span>
            </button>
            <button type="button" class="st-tool-row" data-st-tool="slim">
              <span class="st-tool-ico"><svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><rect x="3" y="3" width="8" height="8" rx="1.5"/><rect x="13" y="3" width="8" height="8" rx="1.5"/><rect x="3" y="13" width="8" height="8" rx="1.5"/><rect x="13" y="13" width="8" height="8" rx="1.5"/></svg></span>
              <span style="flex:1;font-weight:500">${esc(t("st.toolSlim", "系统瘦身"))}</span>
              <span class="st-mono st-dim">DISM</span>
            </button>
            <button type="button" class="st-tool-row" data-st-tool="junction">
              <span class="st-tool-ico"><svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M15 3h6v6M10 14 21 3M21 14v5a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5"/></svg></span>
              <span style="flex:1;font-weight:500">${esc(t("st.toolMove", "无损搬家"))}</span>
              <span class="st-dim">Junction</span>
            </button>
            <button type="button" class="st-tool-row" data-st-tool="dup">
              <span class="st-tool-ico"><svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><rect x="8" y="8" width="12" height="12" rx="2"/><path d="M16 8V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h2"/></svg></span>
              <span style="flex:1;font-weight:500">${esc(t("st.toolDup", "重复文件"))}</span>
              <span class="st-dim">SHA-256</span>
            </button>
            <button type="button" class="st-tool-row" data-st-tool="appclean">
              <span class="st-tool-ico"><svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M12 2v4M12 18v4M4.93 4.93l2.83 2.83M16.24 16.24l2.83 2.83M2 12h4M18 12h4"/></svg></span>
              <span style="flex:1;font-weight:500">${esc(t("st.toolApp", "应用专清"))}</span>
              <span class="st-dim">Cache</span>
            </button>
          </div>
          <button type="button" class="st-cta" id="stCtaBtn" disabled>
            <div>
              <div class="st-dim" id="stCtaSub">${esc(t("st.selZero", "未选择"))}</div>
              <div class="st-mono" style="font-size:19px;font-weight:600;margin-top:2px" id="stCtaMain">${esc(t("st.cleanAction", "清理"))} 0 B</div>
            </div>
            <span class="st-cta-arrow">
              <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2"><path d="M5 12h14M13 5l7 7-7 7"/></svg>
            </span>
          </button>
        </div>
      </div>`;

    syncThemeIco();
    loadStBg();
    $("stMatBtn").addEventListener("click", () => setGlassMat(getGlassMat() === "clear" ? "frosted" : "clear"));
    $("stBgBtn").addEventListener("click", () => { const f = $("stBgFile"); if (f) f.click(); });
    const resetBg = () => {
      try { localStorage.removeItem(ST_BG_KEY); } catch (_) {}
      applyStBg("");
    };
    $("stBgBtn").addEventListener("contextmenu", ev => { ev.preventDefault(); resetBg(); });
    $("stBgClearBtn").addEventListener("click", resetBg);
    $("stSubToggle").addEventListener("click", () => {
      stShowSubs = !stShowSubs;
      try { localStorage.setItem(ST_SUBS_KEY, stShowSubs ? "1" : "0"); } catch (_) {}
      $("stSubToggle").textContent = stShowSubs ? t("st.subOn", "展开子项") : t("st.subOff", "仅顶层");
      if (stTab === "treemap") renderTreemap();
    });
    $("stBgFile").addEventListener("change", ev => {
      const file = ev.target.files && ev.target.files[0];
      ev.target.value = "";
      if (!file) return;
      const reader = new FileReader();
      reader.onload = () => {
        const img = new Image();
        img.onload = () => {
          const maxDim = 1920;
          let w = img.width, h = img.height;
          if (w > maxDim || h > maxDim) {
            const s = maxDim / Math.max(w, h);
            w = Math.round(w * s);
            h = Math.round(h * s);
          }
          const cv = document.createElement("canvas");
          cv.width = w; cv.height = h;
          cv.getContext("2d").drawImage(img, 0, 0, w, h);
          const url = cv.toDataURL("image/jpeg", 0.86);
          applyStBg(url);
          try { localStorage.setItem(ST_BG_KEY, url); } catch (_) {}
        };
        img.src = reader.result;
      };
      reader.readAsDataURL(file);
    });
    $("stThemeBtn").addEventListener("click", () => setStTheme(getStTheme() === "dark" ? "light" : "dark"));
    $("stBackClassic").addEventListener("click", () => setUiMode("classic"));
    root.addEventListener("pointermove", ev => {
      const tile = ev.target && ev.target.closest ? ev.target.closest(".st-tile") : null;
      if (!tile) return;
      const r = tile.getBoundingClientRect();
      tile.style.setProperty("--st-mx", `${(ev.clientX - r.left).toFixed(1)}px`);
      tile.style.setProperty("--st-my", `${(ev.clientY - r.top).toFixed(1)}px`);
    }, { passive: true });
    $("stSearch").addEventListener("input", e => {
      stQuery = e.target.value.trim();
      renderStudioMain();
    });
    $("stViewTabs").querySelectorAll("button").forEach(b => b.addEventListener("click", () => {
      stTab = b.dataset.st;
      $("stViewTabs").querySelectorAll("button").forEach(x => x.classList.toggle("on", x === b));
      if (stTab === "games" && !STEAM && typeof loadSteam === "function") {
        loadSteam().then(() => { if (isStudio()) renderStudioMain(); }).catch(() => {});
      }
      renderStudioMain();
    }));
    root.querySelectorAll("[data-st-tool]").forEach(b => b.addEventListener("click", () => {
      const k = b.dataset.stTool;
      if (k === "games") {
        stTab = "games";
        $("stViewTabs").querySelectorAll("button").forEach(x => x.classList.toggle("on", x.dataset.st === "games"));
        if (!STEAM && typeof loadSteam === "function") {
          loadSteam().then(() => { if (isStudio()) renderStudioMain(); }).catch(() => {});
        }
        renderStudioMain();
      } else if (k === "slim" && typeof openSysSlim === "function") openStudioModal(openSysSlim);
      else if (k === "junction" && typeof openJunctionMove === "function") openStudioModal(openJunctionMove);
      else if (k === "dup" && typeof openDupFiles === "function") openStudioModal(openDupFiles);
      else if (k === "appclean" && typeof openAppClean === "function") openStudioModal(openAppClean);
    }));
    $("stCtaBtn").addEventListener("click", () => {
      const realBtn = $("btnClean");
      if (realBtn && !realBtn.disabled) realBtn.click();
    });

    if (typeof ResizeObserver === "function") {
      _ro = new ResizeObserver(() => {
        if (isStudio() && stTab === "treemap") renderTreemap();
      });
      _ro.observe($("stStage"));
    }
  }

  function renderStudioDrives() {
    const box = $("stDrives");
    if (!box) return;
    const list = (STATE && STATE.drives) || [];
    box.innerHTML = list.map(d =>
      `<button type="button" data-d="${esc(d.letter)}" class="${d.letter === drive ? "on" : ""}">${esc(d.letter)}: ${d.percent}%</button>`
    ).join("");
    box.querySelectorAll("button").forEach(b => b.addEventListener("click", () => {
      const real = document.querySelector(`.drv[data-l="${b.dataset.d}"]`);
      if (real) real.click();
    }));
  }

  function getLayerCleanBytes() {
    if (!FS || !FS.nodes) return 0;
    const rows = getStudioRows();
    return rows.reduce((a, n) => a + (n.cleanable ? (n.size || 0) : 0), 0);
  }

  function renderStudioDriveCard() {
    const card = $("stDriveCard");
    if (!card) return;
    const d = ((STATE && STATE.drives) || []).find(x => x.letter === drive) || (FS && FS.disk) || {};
    const freeBytes = Number(d.free || 0);
    const totalBytes = Math.max(1, Number(d.total || 1));
    const usedBytes = Math.max(0, totalBytes - freeBytes);
    const selBytes = typeof selTotal === "function" ? selTotal() : 0;
    const cleanBytes = getLayerCleanBytes();
    const usedPct = Math.min(100, Math.max(0, Number(d.percent || 0)));
    const recPct = Math.min(usedPct, Math.round((selBytes / totalBytes) * 100));
    const keepPct = Math.max(0, usedPct - recPct);
    const engTxt = FS && FS.engine_secs != null
      ? `${FS.engine === "mft" ? "MFT" : FS.engine === "wiztree" ? "WizTree" : "Scan"} ${FS.engine_secs}s`
      : (FS && FS.engine ? String(FS.engine).toUpperCase() : "—");
    card.innerHTML = `
      <div style="display:flex;justify-content:space-between;align-items:center;font-size:12px">
        <span style="color:var(--st-dim)">${esc(drive)}: ${esc(t("st.freeLabel", "可用"))}</span>
        <span class="st-mono" style="font-size:11px;color:var(--st-mint)">${esc(engTxt)}</span>
      </div>
      <div style="display:flex;align-items:baseline;justify-content:space-between;gap:8px;margin-top:6px">
        <div class="st-mono" style="font-size:28px;font-weight:600;letter-spacing:-0.03em;line-height:1">
          ${esc(d.free_h || fmt(freeBytes))}
        </div>
        <span class="st-mono st-dim" style="font-size:11px">${esc(fmt(usedBytes))} / ${esc(fmt(totalBytes))}</span>
      </div>
      <div class="st-bar">
        <div style="width:${keepPct}%;background:var(--st-dim2)"></div>
        <div style="width:${recPct}%;background:var(--st-mint)"></div>
      </div>
      <div style="display:grid;grid-template-columns:1fr 1fr;gap:12px;margin-top:9px;font-size:11.5px">
        <div style="display:flex;justify-content:space-between;color:var(--st-dim)">
          <span>${esc(t("st.cleanableLbl", "可清理"))}</span>
          <span class="st-mono" style="color:var(--st-mint);font-weight:600">${esc(fmt(cleanBytes))}</span>
        </div>
        <div style="display:flex;justify-content:space-between;color:var(--st-dim)">
          <span>${esc(t("st.afterFree", "预计可用"))}</span>
          <span class="st-mono" style="color:var(--st-fg);font-weight:600">${esc(fmt(freeBytes + selBytes))}</span>
        </div>
      </div>
      <div class="st-presets" id="stPresets">
        <button type="button" data-p="safe">${esc(t("st.presetSafe", "安全清理"))}</button>
        <button type="button" data-p="deep">${esc(t("st.presetDeep", "深度清理"))}</button>
        <button type="button" data-p="none">${esc(t("st.presetClear", "清空选择"))}</button>
      </div>`;
    card.querySelectorAll("#stPresets button").forEach(b => b.addEventListener("click", () => {
      const real = document.querySelector(`.preset[data-p="${b.dataset.p}"]`);
      if (real) real.click();
      setTimeout(syncStudio, 60);
    }));
  }

  function renderStudioCta() {
    const btn = $("stCtaBtn"), sub = $("stCtaSub"), main = $("stCtaMain");
    if (!btn || !sub || !main) return;
    const n = selected.size + selPaths.size;
    const bytes = typeof selTotal === "function" ? selTotal() : 0;
    btn.disabled = n === 0;
    sub.textContent = n > 0
      ? t("st.selCount", "已选 {n} 项").replace("{n}", n)
      : t("st.selZero", "未选择");
    main.textContent = `${t("st.cleanAction", "清理")} ${fmt(bytes)}`;
    const gmStat = $("stToolGamesStat");
    if (gmStat && STEAM && STEAM.orphans) {
      const osz = STEAM.orphans.reduce((a, b) => a + (b.size || 0), 0);
      gmStat.textContent = osz > 0 ? fmt(osz) : `${(STEAM.games || []).length}`;
    }
  }

  function renderCrumbs() {
    const box = $("stCrumbs");
    if (!box) return;
    const cur = fsStack.length ? fsStack[fsStack.length - 1] : null;
    const totalTxt = FS ? (cur ? fmt(cur.size || 0) : (FS.scanned_total_h || "")) : "";
    let html = "";
    if (fsStack.length) {
      html += `<button type="button" data-ci="up" class="st-chip" style="padding:3px 9px;font-size:11px;margin-right:4px">← ${esc(t("st.backUp", "返回"))}</button>`;
    }
    html += `<button type="button" data-ci="-1" style="font-weight:600;color:var(--st-fg)">${esc(drive)}:\\</button>`;
    fsStack.forEach((s, idx) => {
      html += `<span style="color:var(--st-dim2)">›</span><button type="button" data-ci="${idx}">${esc(s.name)}</button>`;
    });
    if (totalTxt) html += `<span class="st-mono st-dim" style="margin-left:6px">${esc(totalTxt)}</span>`;
    const cln = getLayerCleanBytes();
    if (cln > 0) {
      html += `<span class="st-crumb-stat st-mono">${esc(t("st.cleanableLbl", "可清理"))} ${esc(fmt(cln))}</span>`;
    }
    if (stShowAll) {
      html += `<button type="button" data-ci="collapse" class="st-chip" style="padding:2px 9px;font-size:11px;margin-left:6px">${esc(t("st.collapseAll", "收起"))}</button>`;
    }
    box.innerHTML = html;
    box.querySelectorAll("button").forEach(b => b.addEventListener("click", () => {
      const v = b.dataset.ci;
      if (v === "collapse") { stShowAll = false; renderTreemap(); renderCrumbs(); return; }
      stShowAll = false;
      const i = v === "up" ? fsStack.length - 2 : parseInt(v, 10);
      if (i < 0) {
        fsStack = [];
        if (typeof renderOverview === "function") renderOverview();
        if (typeof renderChart === "function") renderChart();
        syncStudio();
        return;
      }
      const target = fsStack[i];
      const key = target ? normKey(target.path) : "";
      const hasCached = !!(FS && ((FS.kids && FS.kids[key] && FS.kids[key].length) || (FS.hiddenKids && FS.hiddenKids[key]) || (FS.nodes && FS.nodes.some(n => n.parent === key))));
      fsStack = fsStack.slice(0, i + 1);
      if (!hasCached && target && typeof fsDrill === "function") {
        fsDrill({ ...target, type: "dir", can_drill: true }).then(() => syncStudio());
        return;
      }
      if (typeof renderOverview === "function") renderOverview();
      if (typeof renderChart === "function") renderChart();
      syncStudio();
    }));
  }

  function renderTreemap() {
    const host = $("stMain");
    if (!host) return;
    const stage = $("stStage");
    const busy = !!$("fsScanning");
    if (stage) stage.classList.toggle("st-scanning", busy);

    if (!FS || !FS.nodes) {
      host.innerHTML = `<div class="st-dim" style="margin:auto;padding:40px 0">${esc(busy ? t("st.scanning", "正在扫描…") : t("st.empty", "暂无数据"))}</div>`;
      return;
    }
    const allRows = getStudioRows();
    if (!allRows.length) {
      host.innerHTML = `<div class="st-dim" style="margin:auto;padding:40px 0">${esc(t("st.empty", "暂无数据"))}</div>`;
      return;
    }
    host.innerHTML = `<div class="st-treemap" id="stTreemap"></div>`;
    const box = $("stTreemap");
    const W = Math.max(320, host.clientWidth - 4 || 720);
    const hostH = Math.max(440, host.clientHeight || 480);
    const maxTiles = stShowAll ? allRows.length : (W >= 820 ? 9 : 7);
    const rows = !stShowAll && allRows.length > maxTiles + 1
      ? [
          ...allRows.slice(0, maxTiles),
          {
            _other: true,
            name: t("st.otherCount", "其他 ({n})").replace("{n}", allRows.length - maxTiles),
            size: allRows.slice(maxTiles).reduce((a, b) => a + (b.size || 0), 0),
          },
        ]
      : allRows.slice(0, 40);
    const H = stShowAll && rows.length > 10 ? Math.max(hostH, rows.length * 54) : hostH;
    box.style.height = `${H}px`;
    box.style.flex = "0 0 auto";
    const layerTotal = Math.max(1, allRows.reduce((a, b) => a + (b.size || 0), 0));
    const gap = 10;
    const rects = squarify(rows, 0, 0, W, H);
    const chkSvg = `<svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3.2"><path d="M20 6 9 17l-5-5"/></svg>`;

    box.innerHTML = rects.map((r, i) => {
      const it = r.it;
      const rw = Math.max(44, r.w - gap);
      const rh = Math.max(44, r.h - gap);
      const canPick = !it._other && !it.hidden_group && !it.hidden_agg && !it.excluded;
      const picked = canPick && isRowPicked(it);
      const cleanCls = !it._other && it.cleanable ? " cleanable" : "";
      const pickCls = picked ? " picked" : "";
      const xl = rw >= 310 && rh >= 260;
      const big = rw >= 240 && rh >= 165;
      const med = rw >= 160 && rh >= 130;
      const compact = rw < 145 || rh < 88;
      const allKids = !it._other && FS.kids ? (FS.kids[normKey(it.path)] || []) : [];
      const parentName = !it._other && stQuery ? String(it.path || "").replace(/\\[^\\]+$/, "") : "";
      const label = it.display_name || it.name;
      const pct = ((it.size || 0) / layerTotal * 100);
      const pctStr = `${pct.toFixed(1)}%`;
      const tip = `${label} · ${fmt(it.size || 0)} (${pctStr})`;
      const chkHtml = canPick ? `<span class="st-chk${picked ? " on" : ""}" data-pick="${i}" title="${esc(t("st.pickTip", "勾选加入清理"))}">${chkSvg}</span>` : "";

      if (compact) {
        return `
          <div class="st-tile${cleanCls}${pickCls}" data-idx="${i}" title="${esc(tip)}"
               style="left:${r.x.toFixed(1)}px;top:${r.y.toFixed(1)}px;width:${rw.toFixed(1)}px;height:${rh.toFixed(1)}px;padding:9px 11px;animation-delay:${i * 20}ms">
            <div style="display:flex;align-items:center;gap:6px;min-width:0;position:relative;z-index:1">
              ${chkHtml}
              <span class="st-tile-name" style="font-size:12px">${esc(label)}</span>
            </div>
            <span class="st-tile-size st-mono" style="font-size:11.5px;color:var(--st-dim)">${esc(fmt(it.size || 0))}</span>
          </div>`;
      }

      const nameSz = xl ? "20px" : big ? "17px" : med ? "14.5px" : "13px";
      const sizeSz = xl ? "21px" : big ? "18px" : med ? "15px" : "13px";
      const catTag = !it._other && it.label && it.label !== label ? it.label : "";
      const kidCount = allKids.length ? t("st.itemsUnit", "{n} 项").replace("{n}", allKids.length) : "";
      const metaHtml = `
        <div class="st-meta">
          <span class="st-mono">${esc(pctStr)}</span>
          ${kidCount ? `<span>·</span><span>${esc(kidCount)}</span>` : ""}
          ${catTag ? `<span class="st-meta-tag">${esc(catTag)}</span>` : ""}
        </div>`;

      let bodyHtml = "";
      let hasSubs = false;
      if (it.cleanable) {
        const subKids = stShowSubs && med && allKids.length ? allKids.slice(0, 2) : [];
        hasSubs = subKids.length > 0;
        bodyHtml = `
          <div style="position:relative;z-index:1">
            <div class="st-tile-name" style="font-size:${med ? "15px" : "13px"}">${esc(label)}</div>
            ${parentName ? `<div class="st-dim" style="margin-top:2px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(parentName)}</div>` : metaHtml}
            ${subKids.length ? `
              <div class="st-tile-sublist">
                ${subKids.map(k => `<div class="st-sub-line"><span class="n">${esc(k.name)}</span><span class="s st-mono">${esc(fmt(k.size || 0))}</span></div>`).join("")}
              </div>` : ""}
          </div>`;
      } else if (stShowSubs && !it._other && xl && allKids.length) {
        hasSubs = true;
        const maxK = Math.max(1, it.size || 1);
        const showKids = allKids.slice(0, 6);
        bodyHtml = `
          <div class="st-tile-subrow">
            ${showKids.map(k => {
              const kp = Math.min(100, Math.max(4, Math.round(((k.size || 0) / maxK) * 100)));
              return `<div class="st-tile-sub">
                <div class="n" title="${esc(k.name)}">${esc(k.name)}</div>
                <div class="s st-mono">${esc(fmt(k.size || 0))} · ${kp}%</div>
                <div class="st-sub-bar"><span style="width:${kp}%"></span></div>
              </div>`;
            }).join("")}
          </div>`;
      } else if (stShowSubs && !it._other && med && allKids.length) {
        hasSubs = true;
        const showKids = allKids.slice(0, rh >= 210 ? 3 : 2);
        bodyHtml = `
          <div class="st-tile-sublist">
            ${showKids.map(k => `<div class="st-sub-line"><span class="n">${esc(k.name)}</span><span class="s st-mono">${esc(fmt(k.size || 0))}</span></div>`).join("")}
          </div>`;
      }

      return `
        <div class="st-tile${cleanCls}${pickCls}${hasSubs ? " has-subs" : ""}" data-idx="${i}" title="${esc(tip)}"
             style="left:${r.x.toFixed(1)}px;top:${r.y.toFixed(1)}px;width:${rw.toFixed(1)}px;height:${rh.toFixed(1)}px;animation-delay:${i * 20}ms">
          <div>
            <div class="st-tile-top">
              <div style="display:flex;align-items:center;gap:8px;min-width:0">
                ${chkHtml}
                ${it.cleanable
                  ? `<span class="st-clean-pill${picked ? " on" : ""}" data-pick="${i}">
                       ${esc(t("badge.clean", "可清理"))}
                     </span>`
                  : `<span class="st-tile-name" style="font-size:${nameSz}">${esc(label)}</span>`}
              </div>
              <span class="st-tile-size st-mono" style="font-size:${sizeSz}">${esc(fmt(it.size || 0))}</span>
            </div>
            ${!it.cleanable ? metaHtml : ""}
          </div>
          ${bodyHtml}
        </div>`;
    }).join("");

    box.querySelectorAll("[data-pick]").forEach(el => el.addEventListener("click", ev => {
      ev.stopPropagation();
      toggleRowPick(rects[+el.dataset.pick].it);
    }));
    box.querySelectorAll(".st-tile").forEach(el => {
      const it = rects[+el.dataset.idx].it;
      el.addEventListener("click", ev => {
        if (ev.target.closest("[data-pick]")) return;
        if (it._other) {
          stShowAll = !stShowAll;
          renderCrumbs();
          renderTreemap();
          return;
        }
        if (ev.ctrlKey || ev.metaKey) { toggleRowPick(it); return; }
        if (it.type === "dir" && it.can_drill) {
          stShowAll = false;
          fsDrill(it).then(() => syncStudio());
        } else if (typeof showDetail === "function") {
          openStudioModal(() => showDetail(it));
        }
      });
      el.addEventListener("contextmenu", ev => {
        if (it._other) return;
        ev.preventDefault();
        if (typeof openRowOverride === "function") openStudioModal(() => openRowOverride(it));
      });
    });
  }

  function renderStudioGames() {
    const host = $("stMain");
    if (!host) return;
    const sections = [
      { title: t("st.gOrphans", "游戏卸载残留"), items: (STEAM && STEAM.orphans) || [], cleanable: true },
      { title: t("st.gSteam", "Steam 游戏库"), items: (STEAM && STEAM.games) || [], cleanable: false },
      { title: t("st.gEpic", "Epic 游戏库"), items: (GAMES && GAMES.epic && GAMES.epic.games) || [], cleanable: false },
      { title: t("st.gGog", "GOG 游戏库"), items: (GAMES && GAMES.gog && GAMES.gog.games) || [], cleanable: false },
    ].filter(s => s.items.length > 0);
    if (!sections.length) {
      host.innerHTML = `<div class="st-dim" style="margin:auto;padding:40px 0">${esc(t("st.loadingGames", "正在读取游戏库…"))}</div>`;
      return;
    }
    const flat = [];
    const chkSvg = `<svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3.2"><path d="M20 6 9 17l-5-5"/></svg>`;
    host.innerHTML = `<div class="st-list">${sections.map(sec => {
      const sorted = sec.items.slice().sort((a, b) => (b.size || 0) - (a.size || 0));
      const sum = sorted.reduce((a, b) => a + (b.size || 0), 0);
      return `<div class="st-gsec">
        <div class="st-gsec-hd">
          <span>${esc(sec.title)} (${sorted.length})</span>
          <span class="st-mono">${esc(fmt(sum))}</span>
        </div>
        ${sorted.map(g => {
          const gi = flat.length;
          const itemPath = g.path || g.install_dir || "";
          const rowObj = { ...g, type: "dir", path: itemPath, cleanable: sec.cleanable };
          flat.push(rowObj);
          const picked = itemPath && isRowPicked(rowObj);
          return `<div class="st-lrow${sec.cleanable ? " cleanable" : ""}" data-gi="${gi}">
            ${itemPath ? `<span class="st-chk${picked ? " on" : ""}" data-gpick="${gi}">${chkSvg}</span>` : ""}
            <span style="flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:13px;font-weight:500">${esc(g.name || g.title || itemPath)}</span>
            ${sec.cleanable ? `<span class="st-clean-pill">${esc(t("badge.clean", "可清理"))}</span>` : ""}
            <span class="st-mono" style="font-size:12.5px;font-weight:600">${esc(g.size_h || fmt(g.size || 0))}</span>
          </div>`;
        }).join("")}
      </div>`;
    }).join("")}</div>`;
    host.querySelectorAll("[data-gpick]").forEach(el => el.addEventListener("click", ev => {
      ev.stopPropagation();
      toggleRowPick(flat[+el.dataset.gpick]);
    }));
    host.querySelectorAll(".st-lrow").forEach(row => row.addEventListener("click", ev => {
      if (ev.target.closest("[data-gpick]")) return;
      const g = flat[+row.dataset.gi];
      if (g && typeof showDetail === "function") openStudioModal(() => showDetail(g));
    }));
  }

  function renderStudioAnalysis() {
    const host = $("stMain");
    if (!host) return;
    const cards = [
      { k: "bf", name: t("bf.title", "全盘大文件排行"), tag: "Top Files", fn: () => typeof openBigFiles === "function" && openStudioModal(openBigFiles) },
      { k: "dup", name: t("dup.title", "重复大文件"), tag: "SHA-256", fn: () => typeof openDupFiles === "function" && openStudioModal(openDupFiles) },
      { k: "ac", name: t("ac.title", "应用专清"), tag: "App Cache", fn: () => typeof openAppClean === "function" && openStudioModal(openAppClean) },
      { k: "bw", name: t("bw.title", "毒瘤软件清除"), tag: "Bloatware", fn: () => typeof openBloatware === "function" && openStudioModal(openBloatware) },
      { k: "slim", name: t("slim.title", "Windows 官方组件安全瘦身"), tag: "DISM", fn: () => typeof openSysSlim === "function" && openStudioModal(openSysSlim) },
      { k: "jm", name: t("st.toolMove", "无损搬家"), tag: "Junction", fn: () => typeof openJunctionMove === "function" && openStudioModal(openJunctionMove) },
      { k: "dl", name: t("dl.title", "下载目录整理建议"), tag: "Downloads", fn: () => typeof openDownloadsAdvice === "function" && openStudioModal(openDownloadsAdvice) },
      { k: "snap", name: t("snap.title", "磁盘快照对比"), tag: "Snapshot", fn: () => typeof openSnapDiff === "function" && openStudioModal(openSnapDiff) },
    ];
    host.innerHTML = `<div class="st-an-grid">${cards.map((c, i) => `
      <div class="st-an-card" data-ai="${i}">
        <div class="st-mono st-dim" style="font-size:11px">${esc(c.tag)}</div>
        <div style="font-size:14.5px;font-weight:600;color:var(--st-fg)">${esc(c.name)}</div>
      </div>`).join("")}</div>`;
    host.querySelectorAll(".st-an-card").forEach(el => el.addEventListener("click", () => cards[+el.dataset.ai].fn()));
  }

  function renderStudioMain() {
    renderCrumbs();
    const subBtn = $("stSubToggle");
    if (subBtn) subBtn.style.display = stTab === "treemap" ? "inline-flex" : "none";
    if (stTab === "treemap") renderTreemap();
    else if (stTab === "games") renderStudioGames();
    else renderStudioAnalysis();
  }

  function syncStudio() {
    if (!isStudio()) return;
    ensureMounted();
    renderStudioDrives();
    renderStudioDriveCard();
    renderStudioCta();
    renderStudioMain();
  }

  /* ---- 挂载切换按钮、快捷键与自动同步 ---- */
  window._studioSync = syncStudio;
  window.setUiMode = setUiMode;

  const btnUi = $("btnUiMode");
  if (btnUi) {
    btnUi.addEventListener("click", () => setUiMode(isStudio() ? "classic" : "studio"));
  }

  document.addEventListener("keydown", ev => {
    if (!isStudio()) return;
    if (ev.key === "/" && !/INPUT|TEXTAREA|SELECT/.test((document.activeElement || {}).tagName || "")) {
      ev.preventDefault();
      const s = $("stSearch");
      if (s) s.focus();
    }
  });

  // 监听经典 DOM 关键节点变动，保证任何扫描/切盘/勾选/清理后 Studio 自动刷新
  let _syncTimer = null;
  const scheduleSync = () => {
    if (!isStudio()) return;
    clearTimeout(_syncTimer);
    _syncTimer = setTimeout(syncStudio, 60);
  };
  if (typeof MutationObserver === "function") {
    const mo = new MutationObserver(scheduleSync);
    ["fsChart", "drives", "selSize", "fsOverview"].forEach(id => {
      const el = $(id);
      if (el) mo.observe(el, { childList: true, subtree: true, characterData: true });
    });
  }

  // 启动时按用户上次偏好恢复界面模式（默认 classic，零破坏）
  try {
    const saved = localStorage.getItem(UI_KEY);
    if (saved === "studio") setUiMode("studio");
  } catch (_) {}
})();
