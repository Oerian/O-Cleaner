"use strict";
const API = "";
const $ = id => document.getElementById(id);
const esc = s => String(s ?? "").replace(/[&<>"']/g,
  c => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
const safeHttpUrl = u => { const s = String(u || "").trim(); return /^https?:\/\//i.test(s) ? s : "#"; };
const fmt = n => {
  if (n === null || n === undefined) return "—";
  const u = ["B","KB","MB","GB","TB"]; let i = 0;
  while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; }
  return (i === 0 ? Math.round(n) : n.toFixed(1)) + " " + u[i];
};
const riskCls = r => ({"无":"b-none","低":"b-low","中":"b-mid","高":"b-high",
  "None":"b-none","Low":"b-low","Medium":"b-mid","High":"b-high"}[r] || "b-none");
let STATE = null, SCAN = {}, selected = new Set(), subSel = {},
    busy = false, drive = "C", customPath = "",
    /* 换算单位选定一次后记住（含「看全部」），刷新与重渲染都不再弹回 */
    convOnly = (() => { try { const v = localStorage.getItem("oc-conv-only"); return v || null; } catch (e) { return null; }})(),
    /* 明细图表 details 的展开状态跨重渲染保留：用户收起后就不再自动展开 */
    CUM_SUB_OPEN = false,
    /* 本次确认弹窗里是否包含「建议保留 / 未识别」项：决定请求是否带
       allow_non_cleanable（后端据此放行用户显式勾选的个人数据目录）。
       以前挂在 window 上绕开顶层作用域，容易和全局同名属性撞车。 */
    hasNonCleanSel = false,
    scope = "all", toastTimer = null;
// 占用排行行内勾选的「按路径清理」集合：行没有对应清理目标（target_id）
// 时走这里，清理请求带 paths 由服务端逐条重新识别校验。
let selPaths = new Set();
// 最近一次 AI 方案里被挑中的目标 id。只用来做「按方案勾选」，
// 不参与清理本身 —— 清理由底部的按钮与后端同一条链路完成。
let AI_PICKS = [];

function toast(msg, action) {
  const el = $("toast");
  clearTimeout(toastTimer);
  el.textContent = "";
  const span = document.createElement("span");
  span.textContent = msg;
  el.appendChild(span);
  if (action && action.label && typeof action.onClick === "function") {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "tiny primary";
    btn.textContent = action.label;
    btn.addEventListener("click", () => {
      el.classList.remove("on");
      action.onClick();
    });
    el.appendChild(btn);
  }
  el.classList.add("on");
  toastTimer = setTimeout(() => el.classList.remove("on"), action ? 5200 : 2600);
}

let _dlgQueue = Promise.resolve();
function _openDlg({ title, msg, isPrompt, defVal, danger, okText, cancelText }) {
  const run = () => new Promise(resolve => {
    const mask = $("dlgMask"), box = $("dlgBox");
    if (!mask || !box) { resolve(isPrompt ? null : false); return; }
    const prev = document.activeElement;
    const okCls = danger ? "danger" : "primary";
    box.innerHTML = `
      <h2 id="dlgTitle">${esc(title || (isPrompt ? t("dlg.prompt", "请输入") : t("dlg.confirm", "确认操作")))}</h2>
      <div class="mbody">
        <p class="dlgmsg">${esc(msg)}</p>
        ${isPrompt ? `<input class="dlginp" id="dlgInp" type="text" value="${esc(defVal ?? "")}">` : ""}
      </div>
      <div class="mfoot">
        <button type="button" class="ghost" id="dlgCancel">${esc(cancelText || t("dlg.cancel", "取消"))}</button>
        <button type="button" class="${okCls}" id="dlgOk">${esc(okText || t("dlg.ok", "确定"))}</button>
      </div>`;
    let settled = false;
    const done = val => {
      if (settled) return;
      settled = true;
      mask.classList.remove("on");
      document.removeEventListener("keydown", onKey, true);
      mask.removeEventListener("click", onMask);
      if (prev && typeof prev.focus === "function") { try { prev.focus(); } catch (_) {} }
      resolve(val);
    };
    const submit = () => done(isPrompt ? ($("dlgInp") ? $("dlgInp").value : "") : true);
    const onKey = ev => {
      if (ev.key === "Escape") { ev.preventDefault(); ev.stopPropagation(); done(isPrompt ? null : false); }
      else if (ev.key === "Enter" && isPrompt) { ev.preventDefault(); ev.stopPropagation(); submit(); }
    };
    const onMask = ev => { if (ev.target === mask) done(isPrompt ? null : false); };
    $("dlgCancel").addEventListener("click", () => done(isPrompt ? null : false));
    $("dlgOk").addEventListener("click", submit);
    mask.addEventListener("click", onMask);
    document.addEventListener("keydown", onKey, true);
    mask.classList.add("on");
    if (isPrompt && $("dlgInp")) {
      $("dlgInp").focus();
      $("dlgInp").select();
    } else if (danger) {
      $("dlgCancel").focus();
    } else {
      $("dlgOk").focus();
    }
  });
  const p = _dlgQueue.then(run, run);
  _dlgQueue = p.catch(() => {});
  return p;
}
function uiConfirm(msg, opts = {}) { return _openDlg({ ...opts, msg, isPrompt: false }); }
function uiPrompt(msg, defVal = "", opts = {}) { return _openDlg({ ...opts, msg, defVal, isPrompt: true }); }

/* 在资源管理器里打开/定位某个路径。白名单 + 同源校验都在后端做，
   前端只管发请求；被拒绝时给出提示而不是静默失败。
   select=true 用 explorer /select 定位并高亮该项（目录不存在时自动退回打开父级）。 */
async function revealPath(path, select) {
  if (!path) return;
  try {
    const res = await fetch(`${API}/__oc__/reveal`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ path, select: !!select })
    });
    if (!res.ok) {
      const j = await res.json().catch(() => ({}));
      toast(j.error || t("toast.noPath","没法打开这个路径（可能不存在或没有权限）"));
    }
  } catch (e) {
    toast(t("toast.openFail","打开失败：") + e);
  }
}

/* ==================== 数据加载 ==================== */
function qs() {
  const q = new URLSearchParams({ drive, scope });
  if (customPath) q.set("custom", customPath);
  // 界面语言随请求上行：英文界面时后端用英文知识库文案覆盖长文本
  q.set("lang", langParam());
  return q;
}
let stateRequest = 0, scanRequest = 0;
async function loadState() {
  const request = ++stateRequest;
  const myDrive = drive, myScope = scope;   // 换盘/换范围守卫：响应到达时已变则丢弃
  const data = await apiJSON(`${API}/__oc__/state?${qs()}`);
  if (request !== stateRequest || drive !== myDrive || scope !== myScope) return false;
  if (!data || data.error) throw new Error(data?.error || t("up.fail","检查失败"));
  STATE = data;
  $("ver").textContent = STATE.app?.version ? "v" + STATE.app.version : "";
  $("upCur").textContent = $("ver").textContent || "";
  // 后端 tagline 是中文；英文界面下用字典文案，避免覆盖掉翻译
  if (STATE.app?.tagline) {
    const tg = $("tag");
    tg.textContent = (i18nLocale() === "en" && I18N_EN.tag) || STATE.app.tagline;
  }
  $("adminwarn").style.display = STATE.is_admin ? "none" : "block";
  $("customPath").value = customPath;
  $("scopeSel").value = scope;
  renderDrives(); renderDisk(); renderPresets(); renderCumulative();
  renderUnits(); renderRules(); renderSchedule(); renderHistory();
  renderGuide(); renderPacks(); renderAI();
  renderSchSummary();
  fetchTrendBanner();
}

/* 磁盘趋势预警横幅（v2.18 Task 3）：预计剩余可用天数 + 高频回涨目录。
   数据来自 /__oc__/trend-forecast（disk-trend.json 线性回归 +
   snapshot_diff 的 hot 目录）。样本不足 / 空间回升时后端返回
   days_left=null，横幅不出现，绝不虚报。sessionStorage 记录本次
   会话是否已手动关闭（同 #orphanwarn 的模式）。 */
let TREND_FC = null;
async function fetchTrendBanner() {
  const myDrive = drive;   // 换盘守卫：响应到达时盘符已变则丢弃
  try {
    const r = await apiJSON(`${API}/__oc__/trend-forecast?drive=${encodeURIComponent(myDrive)}`);
    if (drive !== myDrive) return;
    TREND_FC = (r && r.ok && !r.error) ? r : null;
  } catch (e) { TREND_FC = null; }
  renderTrendBanner();
}
function renderTrendBanner() {
  const el = $("trendBanner");
  if (!el) return;
  let dismissed = false;
  try { dismissed = sessionStorage.getItem("oc-trendwarn") === "1"; } catch (e) {}
  if (dismissed) { el.style.display = "none"; return; }
  const r = TREND_FC;
  if (!r) { el.style.display = "none"; return; }
  const showDays = r.days_left && (r.level === "warn" || r.level === "crit");
  // 高频回涨目录提示删除——横幅只保留剩余天数预警
  if (!showDays) { el.style.display = "none"; return; }
  const parts = [];
  if (showDays) {
    const crit = r.level === "crit";
    parts.push(`<span style="flex:1;${crit ? "color:var(--danger);font-weight:600" : ""}">${
      t("tf.days", "预计 {d}: 盘约 {n} 天后写满（每天约减少 {v}，建议尽快清理）")
        .replace("{d}", esc(r.drive || "?"))
        .replace("{n}", esc(r.days_left))
        .replace("{v}", esc(r.slope_h || "?"))}</span>`);
  }
  el.innerHTML = parts.join(" ") +
    `<button class="tiny ghost" id="trendWarnOk" style="flex:none"
      title="${esc(t("tf.dismiss", "本次会话不再提示"))}">✕</button>`;
  el.style.display = "flex";
  $("trendWarnOk").addEventListener("click", () => {
    el.style.display = "none";
    try { sessionStorage.setItem("oc-trendwarn", "1"); } catch (e) {}
  });
}

/* 定时任务执行摘要横幅（#37）：后台定时清理用户无感知，打开界面时把
   最近一次的成果讲清楚。localStorage 记录已展示的时间戳，同一次不重复弹。 */
function renderSchSummary() {
  const s = STATE.schedule?.last_summary;
  const el = $("schBanner");
  if (!el) return;
  if (!s || !s.time) { el.style.display = "none"; return; }
  let seen = "";
  try { seen = localStorage.getItem("oc-sch-seen") || ""; } catch (e) {}
  if (seen === s.time) { el.style.display = "none"; return; }
  el.style.display = "flex";
  const failPart = s.failed > 0
    ? ` · <span style="color:var(--warn)">${t("sch.sumFailed","{n} 项失败").replace("{n}", s.failed)}</span>` : "";
  el.innerHTML = `
    <span style="flex:1">⏰ ${t("sch.sumHead","定时清理已在后台完成")
      }${s.drive ? `（${esc(s.drive)}:）` : ""} — ${
      t("sch.sumBody","{time}，清理 {n} 项，释放 {v}{fail}")
        .replace("{time}", esc(s.time))
        .replace("{n}", esc(s.targets))
        .replace("{v}", esc(s.freed_h))
        .replace("{fail}", "")}${failPart}</span>
    <button class="tiny ghost" id="schSumOk">${t("sch.sumOk","知道了")}</button>`;
  $("schSumOk").addEventListener("click", () => {
    el.style.display = "none";
    try { localStorage.setItem("oc-sch-seen", s.time); } catch (e) {}
  });
}
async function scan() {
  const request = ++scanRequest;
  const b = $("btnScan");
  const myDrive = drive, myScope = scope, myPath = customPath;   // 换盘守卫：在途响应若盘符已变则整体丢弃
  b.disabled = true; b.textContent = t("scan.running","扫描中…");
  $("scantime").innerHTML = `<span class="spin"></span>${t("scan.tallying","正在统计…")}`;
  try {
    const data = await apiJSON(`${API}/__oc__/scan?${qs()}`);
    if (request !== scanRequest || customPath !== myPath || drive !== myDrive || scope !== myScope) return;   // 旧盘的迟到响应，不渲染
    if (!Array.isArray(data?.results)) throw new Error(data?.error || t("up.fail","检查失败"));
    SCAN = {};
    (data.results || []).forEach(r => SCAN[r.id] = r);
    renderPresets();          // 预设按钮上的「预计可清 n 项」随扫描结果刷新
    renderDisk(data.disk);
    $("scantime").textContent = t("scan.lastTime","上次扫描 {v}").replace("{v}", data.scan_time);
    // 扫描后不自动套预设：勾选只由用户点「一键预设」或手动勾选决定
    updateFooter();
    return true;
  } catch (e) {
    if (request !== scanRequest || customPath !== myPath || drive !== myDrive || scope !== myScope) return;   // 旧盘/旧范围的失败同样不打扰
    $("scantime").innerHTML = '<span class="res-err">' + t("scan.fail","扫描失败：") + esc(e.message) + "</span>";
  } finally {
    if (request === scanRequest) {
      b.disabled = false;
      b.textContent = t("btn.scan","重新扫描");
    }
  }
}

/* ==================== 盘符 ==================== */
function renderDrives() {
  const el = $("drives");
  if (!STATE.drives?.length) { el.innerHTML = ""; return; }
  el.innerHTML = STATE.drives.map(d => {
    const warn = d.percent > 85 ? " warn" : "";
    const sys = d.is_system ? `<span class="sys">${t("drv.system","系统")}</span>` : "";
    return `<div class="drv${d.letter === drive ? " on" : ""}" data-l="${d.letter}"
                 title="${t("drv.title","{letter}: 总计 {t}，已用 {p}%，可用 {f}").replace("{letter}", d.letter).replace("{t}", d.total_h).replace("{p}", d.percent).replace("{f}", d.free_h)}">
      <div class="dl"><span>${d.letter}:</span>${sys}</div>
      <div class="dc">${t("drv.free","可用 {v}").replace("{v}", d.free_h)}</div>
      <div class="db${warn}"><i style="width:${d.percent}%"></i></div>
    </div>`;
  }).join("");
  el.querySelectorAll(".drv").forEach(n => n.addEventListener("click", async () => {
    if (n.dataset.l === drive) return;
    drive = n.dataset.l; selected.clear(); subSel = {}; SCAN = {};
    selPaths.clear(); _bfSelPaths.clear(); _dupSelPaths.clear();
    FS = null;                        // 换盘后全盘结果失效
    try { localStorage.setItem("oc-drive", drive); } catch (e) {}
    // 换到非系统盘时默认只显示「本盘专属项」：
    // 用户级缓存（pip / Chrome 缓存等）永远在系统盘上，挂到 D/E 盘只会造成
    // 「为什么 D 盘有浏览器缓存」这种困惑，而它们本来在 C 盘清单里就有。
    applyDefaultScope();
    renderDrives();
    updateFooter();
    try {
      if (await loadState() === false) return;
    } catch (e) {
      if (drive === n.dataset.l) toast(t("scan.fail","扫描失败：") + e.message);
      return;
    }
    scan();                           // 背景刷新常规项
    if (view === "steam") {
      renderSteamPage();
    } else if (view === "analysis" && _anTool) {
      openAnalysis(_anTool);
    } else {
      // 默认全盘扫描体验：换盘时同样自动全盘扫描新选中的盘
      await startFullScan();
    }
  }));
}

/** 按当前盘决定「清理范围」的默认值：系统盘看全部，数据盘只看本盘。 */
function applyDefaultScope() {
  const isSys = STATE.drives?.find(d => d.letter === drive)?.is_system;
  const want = isSys === false ? "drive" : "all";
  scope = want;
  const sel = $("scopeSel");
  if (sel) sel.value = want;
}

/* ==================== 首次使用：运行环境自检 + WizTree 引导 ==================== */
/* 为什么需要这块：新用户（尤其是把文件夹拷到别的电脑之后）需要一眼看清
   「这台机器上什么能用、什么不能用、要不要装加速组件」。
   实测痛点是：没有引导时用户不知道 WizTree 是可选的、更不知道可以一键装。 */
function renderGuide() {
  const w = (STATE && STATE.wiztree) || {};
  const admin = STATE && STATE.is_admin;
  // 「运行环境」检查项已删：能打开这个面板本身就说明服务在跑，恒绿勾不携带信息
  const rows = [
    { ok: admin, t: t("gd.admin","管理员权限"),
      d: admin ? t("gd.adminOk","已具备")
               : t("gd.adminNo","未具备（系统目录需管理员）") },
    { ok: !!STATE.data_dir, t: t("gd.dataDir","数据目录"), d: (STATE.data_dir || t("gd.unknown","（未知）"))
        + (STATE.data_dir_redirected
           ? t("gd.redirected","（已重定向）") : "") },
    { ok: STATE.data_dir_writable !== false, t: t("gd.dataWrite","目录可写"),
      d: STATE.data_dir_writable !== false
         ? t("gd.dataWriteOk","正常")
         : t("gd.dataWriteNo","不可写，请移到非受保护目录或以管理员运行") },
  ];
  const wzTxt = w.found
    ? `<b class="ok">${t("gd.ready","已就绪")}</b>${w.version ? " · v" + esc(w.version) : ""}
       ${w.portable ? `<span class="vbadge clean">${t("gd.bundled","便携版")}</span>`
                    : `<span class="vbadge unk">${t("gd.sysInstalled","已安装")}</span>`}`
    : `<b class="warn">${t("gd.notInstalled","未安装")}</b>`;
  // 许可说明 details 的展开状态跨重渲染保留（照 CUM_SUB_OPEN 模式）：
  // 每次清理完成后 loadState 都会重绘此面板，不保存的话用户展开就丢
  const _lic = $("guide").querySelector("details.sub");
  const licOpen = _lic ? _lic.open : GUIDE_LIC_OPEN;
  GUIDE_LIC_OPEN = licOpen;
  $("guide").innerHTML = `
    <div class="glist">
      ${rows.map(r => `<div class="gitem">
        <span class="gdot ${r.ok ? "ok" : "warn"}">${r.ok ? "✓" : "!"}</span>
        <span class="gname">${esc(r.t)}</span>
        <span class="gdesc">${esc(r.d)}</span>
      </div>`).join("")}
      <div class="gitem">
        <span class="gdot ${w.found ? "ok" : "warn"}">${w.found ? "✓" : "!"}</span>
        <span class="gname">${t("gd.wiztree","WizTree 加速")}</span>
        <span class="gdesc">${wzTxt}</span>
      </div>
    </div>
    ${w.found ? "" : `
      <button id="btnWizInstall" class="primary" style="width:100%;margin-top:11px">
        ${t("gd.downloadBtn","一键下载 WizTree 便携版（约 7.5 MB）")}</button>
      <div class="gnote">
        ${t("gd.downloadNote","从官方 diskanalyzer.com 下载便携版并解压到本目录")}
        <code>${esc(w.portable_rel || "portable\\WizTree")}</code>，
        ${t("gd.portableProps","<b>不装进系统、不写注册表、不需要管理员权限</b>；连同文件夹拷贝到别的电脑即可直接生效。")}
      </div>`}
    <details class="sub" style="margin-top:12px">
      <summary>${t("gd.licenseHead","第三方组件说明")}</summary>
      <div class="gnote lic" style="margin-top:8px">${esc(w.license_note || "")}
        ${safeHttpUrl(w.homepage) ? `<a href="${esc(safeHttpUrl(w.homepage))}" target="_blank" rel="noopener">${t("gd.homepage","官网")}</a>` : ""}
        ${safeHttpUrl(w.dist_license_url)
          ? ` · <a href="${esc(safeHttpUrl(w.dist_license_url))}" target="_blank" rel="noopener">${t("gd.distLicense","分发许可")}</a>` : ""}
      </div>
    </details>`;
  const _lic2 = $("guide").querySelector("details.sub");
  if (_lic2) {
    _lic2.open = GUIDE_LIC_OPEN;
    _lic2.addEventListener("toggle", () => { GUIDE_LIC_OPEN = _lic2.open; });
  }
  const b = $("btnWizInstall");
  if (b) b.addEventListener("click", installWizTree);
}

/* 下载进行中的模块级守卫：await 期间面板可能被 renderGuide 重绘，
   新按钮是全新可点状态，没有守卫会并发发出两个安装请求 */
let GUIDE_LIC_OPEN = false, WIZ_INSTALLING = false;
async function installWizTree() {
  const b = $("btnWizInstall");
  if (!b || WIZ_INSTALLING) return;
  WIZ_INSTALLING = true;
  b.disabled = true; b.textContent = t("wiz.downloading","正在下载并解压…");
  try {
    const r = await apiJSON(`${API}/__oc__/wiztree/install`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: "{}",
    });
    if (r.status) STATE.wiztree = r.status;
    renderGuide();
    if (r.ok) {
      toast(r.already ? t("wiz.already","WizTree 已经可用") : t("wiz.ready","WizTree 便携版已就绪，扫描会快很多"));
    } else {
      toast(t("wiz.fail","自动安装失败：") + (r.error || t("wiz.unknown","未知原因")));
    }
  } catch (e) {
    // await 期间面板可能已被 renderGuide 重绘，旧 b 引用是游离节点 ——
    // 重新取当前按钮再恢复（与 doClean 的防御写法一致）
    const cur = $("btnWizInstall");
    if (cur) { cur.disabled = false; cur.textContent = t("wiz.retry","重试下载"); }
    toast(t("wiz.fail","自动安装失败：") + e);
  } finally {
    WIZ_INSTALLING = false;
  }
}

/* ==================== 资源包 ==================== */
/* 资源包是纯 JSON 的「识别与释义」数据，决定卡片与磁盘树里「已识别」能覆盖多广。
   这里只做三件事：列出当前装了哪些、允许停用/删除自己导入的、允许导入与更新。
   逐条内容不在界面上编辑 —— 要改就改文件再导入，避免做一套半成品编辑器。 */
function renderPacks() {
  const el = $("packsList");
  if (!el) return;
  const packs = (STATE && STATE.packs) || [];
  const live = packs.filter(p => p.ok && p.enabled);
  const n = live.reduce((a, p) => a + (p.count || 0), 0);
  $("packsHint").textContent = packs.length
    ? t("packs.hint","{live}/{total} 启用 · {n} 条说明").replace("{live}", live.length).replace("{total}", packs.length).replace("{n}", n) : "";
  if (!packs.length) {
    el.innerHTML = `<div class="empty">${t("packs.none","packs/ 目录里还没有资源包。")}</div>`;
    return;
  }
  el.innerHTML = packs.map(p => `
    <div class="packrow${p.ok && p.enabled ? " on" : ""}${p.ok ? "" : " bad"}"
         data-id="${esc(p.id)}">
      <label class="pkhead">
        <input type="checkbox" class="switch" data-pk-toggle
               ${p.enabled ? "checked" : ""} ${p.ok ? "" : "disabled"}>
        <span class="pkname">${esc(packName(p))}</span>
        <span class="pktag">${esc(packTypeLabel(p))}</span>
      </label>
      <div class="pkmeta">${[
        p.version ? "v" + p.version : "", p.updated || "",
        t("packs.entries","{n} 条").replace("{n}", p.count),
        p.source === "user" ? t("packs.userSrc","自己导入") : t("packs.builtinSrc","内置"),
      ].filter(Boolean).map(esc).join(" · ")}</div>
      ${p.ok ? "" : `<div class="pkbad">${t("packs.cantEnable","无法启用：")}${esc(p.error)}</div>`}
      ${p.description ? `<div class="pkdesc">${esc(packDesc(p))}</div>` : ""}
      ${p.source === "user"
        ? `<div class="pkactions"><button class="tiny ghost" data-pk-del>${t("packs.del","删除")}</button></div>`
        : ""}
    </div>`).join("");
  el.querySelectorAll("[data-pk-toggle]").forEach(n => n.addEventListener("change", () =>
    packOp("toggle", { id: n.closest(".packrow").dataset.id, enabled: n.checked })));
  el.querySelectorAll("[data-pk-del]").forEach(n => n.addEventListener("click", async () => {
    const row = n.closest(".packrow");
    if (!(await uiConfirm(t("packs.confirmDel","确定删除资源包「{n}」？\n").replace("{n}", row.dataset.id) +
                 t("packs.confirmDel2","它提供的说明会立即失效，重新导入即可恢复。"), { danger: true }))) return;
    packOp("delete", { id: row.dataset.id });
  }));
}

async function packOp(action, body) {
  const msg = $("packMsg");
  try {
    const r = await apiJSON(`${API}/__oc__/packs/${action}`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body || {}),
    });
    if (r.packs) { STATE.packs = r.packs; renderPacks(); }
    if (action === "update") {
      const okN = (r.updated || []).length, badN = (r.failed || []).length;
      msg.innerHTML = r.error
        ? `<span class="res-err">${t("packs.updateFail","更新失败：")}${esc(r.error)}</span>`
        : t("packs.updateDone","更新完成：成功 {ok} 个{bad}").replace("{ok}", okN)
            .replace("{bad}", badN ? t("packs.updateBad","，失败 {n} 个").replace("{n}", badN) : "") +
          (badN ? `<div style="margin-top:4px">${esc((r.failed || []).join("；"))}</div>` : "");
    } else {
      msg.innerHTML = r.ok
        ? `<span class="res-ok">${esc(r.message || t("packs.applied","已生效"))}</span>`
        : `<span class="res-err">${esc(r.error || t("packs.opFail","操作失败"))}</span>`;
    }
    // 识别结果变了，常规项要重新统计一次，否则卡片上的说明还是旧的
    await scan();
  } catch (e) {
    msg.innerHTML = `<span class="res-err">${t("packs.opFail","操作失败：")}${esc(String(e))}</span>`;
  }
}

/* ==================== 自有 AI ==================== */
function renderAI() {
  const ai = (STATE && STATE.ai) || {};
  $("aiBase").value = ai.base_url || "";
  $("aiModel").value = ai.model || "";
  $("aiEnabled").checked = !!ai.enabled;
  $("aiKey").value = "";
  $("aiKey").placeholder = ai.has_key
    ? t("ai.keySaved","已保存（尾号 {tail}），留空表示不修改").replace("{tail}", ai.key_tail || "****") : "sk-...";
  $("aiHint").textContent = ai.ready ? t("ai.ready","已就绪") : t("ai.optional","可选");
  $("aiState").innerHTML = ai.has_key
    ? t("ai.keyStored","密钥已保存在本机 <code>config/ai.json</code>")
    : t("ai.noKey","尚未填写密钥。只有你自己填的接口会收到它。");
}

/* 接口预设快速填充 + 拉取模型列表（自动识别可用模型，用户可自选或手填） */
document.querySelectorAll("[data-aipreset]").forEach(b =>
  b.addEventListener("click", async () => {
    $("aiBase").value = b.dataset.aipreset;
    // 三轮审计 1.5：探测改走后端 /__oc__/ai/models（服务端直连本机
    // 11434，彻底绕开浏览器跨端口 CORS），并自动把第一个模型填进输入框。
    if (!b.dataset.aipreset.includes("11434")) return;
    await aiFetchModels();
    const first = $("aiModelList") && $("aiModelList").querySelector("option");
    if (first && first.value) {
      $("aiModel").value = first.value;
      toast(t("ai.ollamaOk", "已连接本机 Ollama（离线可用，零数据出网），模型：") + first.value);
    } else {
      toast(t("ai.ollamaDown", "本机 11434 未响应或暂无模型：Ollama 启动 / ollama pull 后重试"));
    }
  }));

async function aiFetchModels() {
  const btn = $("btnAiModels");
  const out = $("aiOut");
  const old = btn.textContent;
  btn.disabled = true; btn.textContent = t("ai.fetching","获取中…");
  try {
    // 先把当前填的接口与密钥存下去，拉列表用的就是刚填的这组；
    // 放进 try 里 —— aiSave 挂了也要走 finally 复位按钮
    await aiSave();
    const r = await apiJSON(`${API}/__oc__/ai/models`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: "{}",
    });
    if (out) out.innerHTML = r.ok
      ? `<span class="res-ok">${t("ai.modelsGot","识别到 {n} 个模型，点击「模型」输入框从下拉建议里选择").replace("{n}", (r.models || []).length)}</span>`
      : `<span class="res-err">${esc(r.error || "获取失败")}</span>`;
    const dl = $("aiModelList");
    if (dl) dl.innerHTML = (r.models || []).map(m => `<option value="${esc(m)}">`).join("");
  } catch (e) {
    if (out) out.innerHTML = `<span class="res-err">${esc(String(e))}</span>`;
  } finally {
    btn.disabled = false; btn.textContent = old;
  }
}
$("btnAiModels").addEventListener("click", aiFetchModels);
$("btnAiClearKey")?.addEventListener("click", aiClearKey);

// 清空已保存的密钥：空字符串在保存语义里等于「不改」，所以必须走独立开关
async function aiClearKey() {
  const btn = $("btnAiClearKey"), old = btn.textContent;
  btn.disabled = true;
  const out = $("aiOut");
  try {
    const r = await apiJSON(`${API}/__oc__/ai/config`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ clear_api_key: true }),
    });
    if (r.ai) { STATE.ai = r.ai; renderAI(); }
    const k = $("aiKey"); if (k) k.value = "";
    if (out) out.innerHTML = r.ok
      ? `<span class="res-ok">${t("ai.keyCleared","密钥已清除")}</span>`
      : `<span class="res-err">${t("ai.saveFail","保存失败")}</span>`;
  } catch (e) {
    if (out) out.innerHTML = `<span class="res-err">${esc(String(e))}</span>`;
  } finally {
    btn.disabled = false; btn.textContent = old;
  }
}

async function aiSave() {
  const msg = $("packMsg");
  const r = await apiJSON(`${API}/__oc__/ai/config`, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      base_url: $("aiBase").value.trim(), model: $("aiModel").value.trim(),
      api_key: $("aiKey").value.trim(), enabled: $("aiEnabled").checked,
    }),
  });
  if (r.ai) { STATE.ai = r.ai; renderAI(); }
  const out = $("aiOut");
  if (out) out.innerHTML = r.ok
    ? `<span class="res-ok">${t("ai.saved","已保存")}</span>` : `<span class="res-err">${t("ai.saveFail","保存失败")}</span>`;
  return msg;
}

async function aiRun(which, body, btn, label) {
  const out = $("aiOut");
  if (!out) return;
  const old = btn.textContent;
  btn.disabled = true; btn.textContent = t("ai.requesting","请求中…");
  out.innerHTML = `<div class="loading"><span class="spin"></span>${t("ai.requesting2","正在请求…")}</div>`;
  try {
    const r = await apiJSON(`${API}/__oc__/ai/${which}`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    if (which === "test") {
      out.innerHTML = aiTestHTML(r);
    } else {
      AI_PICKS = (r.picks || []).map(p => p.id);
      out.innerHTML = aiPlanHTML(r);
      const ab = $("aiApply");
      if (ab) ab.addEventListener("click", aiApplyPicks);
    }
  } catch (e) {
    out.innerHTML = `<div class="errline">${esc(String(e))}</div>`;
  } finally {
    btn.disabled = false; btn.textContent = old || label;
  }
}

/** 把当前清单里「内置判定可清理且已量出体积」的项交给模型挑选。
 *
 * 只送可清理项是刻意的：模型根本没有机会提到不该删的东西，
 * 后面就算它编出一个不在清单里的 id，后端也会直接丢掉。 */
function aiCandidates() {
  // 预定义清理目标本身就是「本工具判定可清理」的项——它们正是界面上
  // 带勾选框、可被预设一键清理的那批。只要扫描确认它在盘上真实存在
  // （已量出体积、没丢、没报错）就是候选；扫描未完成时不猜。
  return (STATE?.targets || []).map(t => {
    const s = SCAN[t.id] || {};
    const measured = s && !s.missing && !s.error && s.size_h;
    return { id: t.id, label: t.label, size_h: s.size_h || "",
             category: t.category, cleanable: !!measured,
             path: t.path };
  }).filter(c => c.cleanable);
}

/** 应用 AI 的挑选结果：**只做勾选**，不触发清理。
 *  真正删除仍要用户点底部按钮、仍要过同一条清理链路。 */
function aiApplyPicks() {
  const known = new Set((STATE?.targets || []).map(t => t.id));
  selected.clear();
  let n = 0;
  AI_PICKS.forEach(id => {
    const s = SCAN[id];
    if (known.has(id) && s && !s.missing && !s.error) { selected.add(id); n++; }
  });
  updateFooter(); renderRules();
  toast(n ? t("toast.picked","已勾选 {n} 项，确认后点底部「清理选中项」").replace("{n}", n) : t("toast.notCleanable","这些项当前不可清理，已忽略"));
}

function aiTestHTML(r) {
  return r.ok
    ? `<div class="dtip" style="margin-top:0">${t("ai.testOk","连接正常，模型回复：")}${esc(r.reply || t("ai.empty","（空）"))}</div>`
    : `<div class="errline">${t("ai.testFail","连接失败：")}${esc(r.error || t("ai.unknown","未知原因"))}</div>`;
}

function aiPlanHTML(r) {
  if (!r.ok) return `<div class="errline">${esc(r.error || t("ai.genFail","生成失败"))}</div>`;
  const picks = r.picks || [];
  const note = r.candidate_count
    ? t("ai.pickedFrom","从 {n} 个内置判定为可清理的项里挑出 {m} 个").replace("{n}", r.candidate_count).replace("{m}", picks.length)
    : t("ai.noCandidates","暂无可清理候选：常规扫描确认本盘的清理项后才会交给模型");
  return `
    <div class="dtip" style="margin-top:0">${esc(r.summary || t("ai.noSummary","（模型没有给出说明）"))}</div>
    <div style="color:var(--dim2);font-size:11.5px;margin:7px 0">${esc(note)}${
      (r.dropped || []).length
        ? t("ai.dropped","；模型还提到 {n} 个不在清单里的 id，已丢弃").replace("{n}", (r.dropped || []).length)
        : ""}</div>
    ${picks.length ? `
      <div class="plist">${picks.map(p => `<div class="prow">
        <span class="pnm">${esc(p.label)}<div class="pwhy">${esc(p.reason || "")}</div></span>
        <span class="psz">${esc(p.size_h || "")}</span>
      </div>`).join("")}</div>
      <button id="aiApply" class="tiny primary" style="margin-top:9px">
        ${t("ai.applyPicks","只勾选这 {n} 项").replace("{n}", picks.length)}</button>
      <div style="color:var(--dim2);font-size:11.5px;margin-top:7px">
        ${t("ai.applyNote","勾选后仍需你点底部的「清理选中项」才会真正执行。AI 不能直接删除任何东西。")}</div>` : ""}
    ${r.raw ? `<details style="margin-top:8px"><summary style="cursor:pointer;
      color:var(--dim2);font-size:11.5px">${t("ai.rawReply","模型原始回复")}</summary>
      <pre style="white-space:pre-wrap;font-size:11px;color:var(--dim2)">${esc(r.raw)}</pre></details>` : ""}`;
}

function renderDisk(d) {
  d = d || STATE.disk;
  if (!d || d.error) {
    $("diskInfo").innerHTML = `<div class="errline">${esc(d?.error || t("disk.unknownErr","未知错误"))}</div>`;
    return;
  }
  const usedRatio = 100 - (d.free / d.total * 100);
  const color = usedRatio > 85 ? "linear-gradient(90deg,var(--warn),var(--danger))"
                               : "linear-gradient(90deg,var(--accent),var(--accent2))";
  $("diskInfo").innerHTML = `
    <div style="display:flex;align-items:flex-start;gap:8px">
      <div style="flex:1">
        <div class="stat"><span>${t("disk.total","总容量")}</span><b>${esc(d.total_h)}</b></div>
        <div class="stat"><span>${t("disk.used","已使用")}</span><b>${esc(d.used_h)}（${esc(d.percent)}%）</b></div>
        <div class="stat"><span>${t("disk.free","可用")}</span><b class="freed">${esc(d.free_h)}</b></div>
      </div>
      <button id="btnDiskFull" class="tiny ghost" style="flex:none;margin-top:2px"
              title="${t("disk.fullTitle","全盘扫描 {d}: 盘，看占用大头在哪").replace("{d}", esc(STATE.current_drive || drive))}">
        🔍 ${t("disk.fullBtn","全盘扫描")}</button>
    </div>
    <div style="margin-top:9px">
      <div style="height:6px;border-radius:3px;background:var(--track);overflow:hidden">
        <i style="display:block;height:100%;width:${usedRatio.toFixed(1)}%;background:${color}"></i>
      </div>
    </div>
    <div id="dwHome">
      <div class="segbtns" id="dwTabs" style="margin-top:20px;flex-wrap:wrap"></div>
      <div id="dwBody" style="margin-top:12px"></div>
    </div>`;
  // 磁盘概览直连扫描（#41）：概览卡上一步直达全盘扫描，不用回工具栏找按钮
  const bf = $("btnDiskFull");
  if (bf) bf.addEventListener("click", () => startFullScan());
  drawDiskTrend();
}

/* ---- 磁盘卡组件槽（2026-11-03）：磁盘卡下部（进度条下）放可切换的小组件 ----
   候选：①剩余空间趋势（类型分布同款竖向柱，默认）②清理记录（当前盘最近
   5 次）③类型分布（全盘扫描的扩展名柱状图）。用户点页签自选，localStorage
   （oc-diskwid）记住选择。趋势数据来自 /__oc__/disk-trend（record_disk_
   snapshot 每盘每日一条，同日空间变化才更新）。 */
let DISK_TREND = null;
let _dwWid = (() => {
  try {
    const v = localStorage.getItem("oc-diskwid");
    return ["trend", "clean", "ext"].includes(v) ? v : "trend";
  } catch (_) { return "trend"; }
})();
let _CLEAN_CACHE = null, _CLEAN_AT = 0;

async function loadDiskTrend() {
  try {
    const d = await apiJSON(`${API}/__oc__/disk-trend`);
    DISK_TREND = Array.isArray(d) ? d : [];
  } catch { DISK_TREND = []; }
  drawDiskTrend();
}

function drawDiskTrend() {
  // 组件槽双宿主：扫描后 fsOverview 的占比环一行
  // 有空档（本次扫到已收紧到标签旁），图表搬去环右侧的 #dwDock；
  // 没做过全盘扫描时 fsOverview 还没渲染，图表留在磁盘卡内 #dwHome。
  // 只写其中一个并把另一个清空，保证 #dwTabs/#dwBody 全页仅一份。
  const dock = $("dwDock"), home = $("dwHome");
  const host = dock || home;
  if (!host) return;                    // 磁盘卡未渲染（STATE 未就绪）
  if (dock && home && home.contains($("dwTabs"))) home.innerHTML = "";
  host.innerHTML =
    `<div class="segbtns" id="dwTabs" style="margin-top:20px;flex-wrap:wrap"></div>` +
    `<div id="dwBody" style="margin-top:12px"></div>`;
  const tabsEl = $("dwTabs"), body = $("dwBody");
  const tabs = [
    ["trend", t("dw.trend", "剩余空间趋势")],
    ["clean", t("dw.clean", "清理记录")],
    ["ext", t("dw.ext", "类型分布")],
  ];
  if (tabsEl) {
    tabsEl.innerHTML = tabs.map(([k, lab]) =>
      `<span class="seg${_dwWid === k ? " on" : ""}" data-dw="${k}">${esc(lab)}</span>`).join("");
    tabsEl.querySelectorAll("[data-dw]").forEach(x =>
      x.addEventListener("click", () => {
        _dwWid = x.dataset.dw;
        try { localStorage.setItem("oc-diskwid", _dwWid); } catch (_) {}
        drawDiskTrend();
      }));
  }
  const dk = STATE.disk || {};
  if (!dk || !dk.total) {
    body.innerHTML = `<div class="tvlbl">${t("dw.pending",
      "等待扫描数据——扫描完成后这里会显示图表")}</div>`;
    return;
  }
  if (_dwWid === "ext") { _dwRenderExt(body); return; }
  if (_dwWid === "clean") { _dwRenderCleanups(body); return; }
  _dwRenderTrend(body, dk);
}

/* 剩余空间趋势：类型分布同款竖向柱（DOM 渲染，无 canvas —— 设计约束
   「做成类型分布那样的图」）。柱高在 [min−18%, max+18%] 的局部区间映射
   —— 从 0 起画会把几十 GB 的日常波动压成一条平线。悬停每根柱显示日期
   与剩余容量；信息行给日期范围 + 首末对比 + 最低/最高。 */
function _dwRenderTrend(body, dk) {
  const drv = String(dk.letter || STATE.current_drive || "").trim().toUpperCase()[0];
  const now = Date.now(), CUT = 90 * 86400e3;
  const pts = (DISK_TREND || [])
    .map(day => {
      const u = (day && day.u) || {};
      const k = Object.keys(u).find(k => String(k).trim().toUpperCase()[0] === drv);
      return { t: Date.parse(`${(day && day.d) || ""}T00:00:00`),
               free: +((k && u[k]) || {}).free || 0 };
    })
    .filter(p => p.free > 0 && isFinite(p.t) && now - p.t <= CUT)
    .sort((a, b) => a.t - b.t);
  const md = tt => { const d = new Date(tt); return `${d.getMonth() + 1}/${d.getDate()}`; };
  if (pts.length < 2) {
    body.innerHTML = `<div class="tvlbl">${esc(t("trend.freePending",
      "剩余空间趋势从今天开始记录，明天起这里会画出柱状图"))}</div>`;
    return;
  }
  const maxBars = (body.clientWidth || 500) < 460 ? 7 : 10;
  const showPts = pts.slice(-maxBars);
  const lo0 = Math.min(...showPts.map(p => p.free)), hi0 = Math.max(...showPts.map(p => p.free));
  const loAll = Math.min(...pts.map(p => p.free)), hiAll = Math.max(...pts.map(p => p.free));
  const span = hi0 - lo0;
  let lo = lo0, hi = hi0;
  if (span > 0) { lo -= span * 0.18; hi += span * 0.18; }
  else { const zpad = Math.max((dk.total || 0) * 0.01, 2 * 1024 ** 3); lo -= zpad; hi += zpad; }
  const tipFree = t("trend.tipFree", "剩余");
  // 数值带常显（三段定高，同一基线对齐）+ 悬停 title；最多展示近 10 天防日期挤压截断
  body.innerHTML =
    `<div class="sdchart">${showPts.map((p, i) => {
      const h = Math.max(6, Math.round((p.free - lo) / (hi - lo) * 100));
      return `<span class="extcol" title="${md(p.t)} · ${tipFree} ${fmt(p.free)}"` +
        `${i === showPts.length - 1 ? ' data-last="1"' : ""}>
        <span class="extvval">${fmt(p.free)}</span>
        <span class="extvbar"><i style="height:${h}%${i === showPts.length - 1 ? ";opacity:1" : ""}"></i></span>
        <span class="extvlab">${md(p.t)}</span></span>`;
    }).join("")}</div>` +
    `<div class="tvlbl">${esc(t("trend.freeLbl",
        "剩余空间趋势（{d1} ~ {d2}）：{a} → {b} · 最低 {min} · 最高 {max}")
      .replace("{d1}", md(pts[0].t)).replace("{d2}", md(pts[pts.length - 1].t))
      .replace("{a}", fmt(pts[0].free)).replace("{b}", fmt(pts[pts.length - 1].free))
      .replace("{min}", fmt(loAll)).replace("{max}", fmt(hiAll)))}</div>`;
}

/* 清理记录（当前盘）：/__oc__/history 竖向柱状图，点击柱子直达清理明细弹窗 */
async function _dwRenderCleanups(body) {
  const now = Date.now();
  if (!_CLEAN_CACHE || now - _CLEAN_AT > 60000) {
    body.innerHTML = `<div class="tvlbl">${t("dw.loading", "读取中…")}</div>`;
    try {
      const d = await apiJSON(`${API}/__oc__/history`);
      _CLEAN_CACHE = Array.isArray(d) ? d : [];
    } catch { _CLEAN_CACHE = []; }
    _CLEAN_AT = Date.now();
  }
  if (_dwWid !== "clean") return;       // 等待期间用户已切走：不覆盖别的组件
  const dk = STATE.disk || {};
  const drv = String(dk.letter || STATE.current_drive || "").trim().toUpperCase();
  const CUT = 30 * 86400e3;
  const evs = _CLEAN_CACHE
    .map(e => {
      let dv = e.drive || "";
      if (!dv) {
        const m = (e.trigger || "").match(/（([A-Z]):）\s*$/);
        dv = m ? m[1] : "";             // 早期记录没有 drive 字段，从 trigger 补
      }
      const names = (e.results || []).filter(r => r.freed > 0)
        .map(r => String(r.label || "").replace(/^游戏[：:]\s*/, "")).filter(Boolean);
      return { rawTime: e.time || "",
               t: Date.parse((e.time || "").replace(" ", "T")),
               freed: +e.freed || 0, drive: dv,
               trigger: e.trigger || "",
               summary: names.slice(0, 3).join("、") + (names.length > 3 ? ` 等 ${names.length} 项` : "") };
    })
    .filter(e => e.freed > 0 && isFinite(e.t) && now - e.t <= CUT
                 && e.drive.split(",").includes(drv))
    .sort((a, b) => a.t - b.t);
  if (!evs.length) {
    body.innerHTML = `<div class="tvlbl">${esc(t("dw.noClean", "近 30 天本盘暂无清理记录"))}</div>`;
    return;
  }
  const maxBars = (body.clientWidth || 500) < 460 ? 7 : 8;
  const showEvs = evs.slice(-maxBars);
  const hi = Math.max(...showEvs.map(e => e.freed), 1);
  const total30 = evs.reduce((s, e) => s + e.freed, 0);
  const max30 = Math.max(...evs.map(e => e.freed), 0);
  const dayCounts = {};
  showEvs.forEach(e => {
    const d = new Date(e.t);
    const k = `${d.getMonth() + 1}/${d.getDate()}`;
    dayCounts[k] = (dayCounts[k] || 0) + 1;
  });
  body.innerHTML =
    `<div class="sdchart sdclean">${showEvs.map((e, i) => {
      const h = Math.max(8, Math.round(e.freed / hi * 100));
      const d = new Date(e.t);
      const md = `${d.getMonth() + 1}/${d.getDate()}`;
      const hm = `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
      const lab = dayCounts[md] > 1 ? hm : md;
      const tip = `${e.rawTime}${e.trigger ? " · " + e.trigger : ""} · -${fmt(e.freed)}${e.summary ? "\n" + e.summary : ""}`;
      return `<span class="extcol" data-time="${esc(e.rawTime)}" title="${esc(tip)}"` +
        `${i === showEvs.length - 1 ? ' data-last="1"' : ""}>
        <span class="extvval">${fmt(e.freed)}</span>
        <span class="extvbar"><i style="height:${h}%${i === showEvs.length - 1 ? ";opacity:1" : ""}"></i></span>
        <span class="extvlab">${esc(lab)}</span></span>`;
    }).join("")}</div>` +
    `<div class="tvlbl">${esc(t("dw.cleanSummary",
        "近 30 天本盘清理 {n} 次 · 累计释放 {total} · 单次最高 {max}")
      .replace("{n}", evs.length)
      .replace("{total}", fmt(total30))
      .replace("{max}", fmt(max30)))}</div>`;
  body.querySelectorAll(".extcol[data-time]").forEach(col => {
    col.addEventListener("click", () => openHistoryDetail(col.dataset.time));
  });
}

/* 类型分布（当前盘）：全盘扫描后用 FS.by_ext 画竖向柱状图（与扫描概览
   旧 extBox 同款 .extcol 三段定高结构 —— 2026-11-03 从扫描概览的展开器
   迁移为组件页签）。没扫过当前盘或 PS 递归路径没有全量清单时如实提示。 */
async function _dwRenderExt(body) {
  const dk = STATE.disk || {};
  const drv = String(dk.letter || STATE.current_drive || "").trim().toUpperCase()[0] || "";
  const fsDrv = String((FS && FS.drive) || "").trim().toUpperCase()[0] || "";
  let list = (drv && fsDrv && drv === fsDrv && FS.by_ext && Array.isArray(FS.by_ext))
    ? FS.by_ext : [];
  let stale = false;
  if (!list.length && drv) {
    // 服务重启后内存缓存清空——回退读上次扫描的持久化分布（带提示）
    try {
      const c = await apiJSON(`${API}/__oc__/ext-cache?drive=${drv}`);
      if (Array.isArray(c.by_ext) && c.by_ext.length) {
        list = c.by_ext;
        stale = true;
      }
    } catch (_) { /* 无缓存就走原有的「先扫描」提示 */ }
  }
  if (!list.length) {
    body.innerHTML = `<div class="tvlbl">${esc(t("dw.extHint",
      "对 {d}: 盘做一次全盘扫描后，这里显示文件类型分布").replace("{d}", esc(drv || "?")))}</div>`;
    return;
  }
  const sorted = [...list].sort((a, b) => (b.size || 0) - (a.size || 0));
  const TOP_N = 12;
  let showAllExt = false;
  const paintExt = () => {
    const viewList = showAllExt ? sorted : sorted.slice(0, TOP_N);
    const maxv = Math.max(1, ...viewList.map(e => e.size || 0));
    body.innerHTML = `${stale ? `<div class="hint" style="margin-bottom:6px">${esc(t("dw.extStale",
      "显示的是上次全盘扫描的分布（重启后仍可查看）；重新全盘扫描即更新"))}</div>` : ""}
      <div class="extv">${viewList.map(e => {
      const h = Math.max(4, Math.round((e.size || 0) / maxv * 100));
      const label = e.ext === "__other__" ? t("fs.extOther","其他类型")
        : e.ext === "" ? t("fs.extNone","无扩展名") : "." + esc(e.ext);
      const tipc = `${label} · ${fmt(e.size || 0)} · ${Number(e.count || 0).toLocaleString()} ${t("fs.extFilesShort","个")}`;
      return `<div class="extcol" title="${tipc}">
        <span class="extvval">${fmt(e.size || 0)}</span>
        <span class="extvbar"><i style="height:${h}%"></i></span>
        <span class="extvlab">${label}</span></div>`;
    }).join("")}</div>` +
    (sorted.length > TOP_N
      ? `<div style="display:flex;justify-content:flex-end;margin-top:4px"><button type="button" class="tiny ghost" id="btnExtMore">${esc(showAllExt
          ? t("dw.extTop", "只看前 12 类")
          : t("dw.extAll", "展开全部 {n} 类（可横向滚动）").replace("{n}", sorted.length))}</button></div>`
      : "");
    const btn = $("btnExtMore");
    if (btn) btn.addEventListener("click", () => { showAllExt = !showAllExt; paintExt(); });
  };
  paintExt();
}

// 窗口尺寸变化（拖小浏览器窗口、分屏、收起侧栏）时重绘趋势画布：
// 画布宽度来自 clientWidth，不重绘会拉伸模糊或留白。
let _rzTimer = null;
window.addEventListener("resize", () => {
  clearTimeout(_rzTimer);
  _rzTimer = setTimeout(() => {
    try { drawDiskTrend(); } catch (_) {}
    try { pinPanelSizing(); } catch (_) {}   // zoom 分档变了，面板最小高度跟着算
  }, 150);
});

/* ---- 游戏占用趋势（2026-10-29 新增）----
   数据来自 /__oc__/game-history：每天最多一条 {d,total,count}，后端在
   Steam 清单读取成功时记录。两次以上记录才画折线；卸载/删除游戏当天
   就能看到下降（同日体积变化会覆盖当天的点）。 */
let GAME_TREND = null;
/* 移除游戏库总体积趋势图表——数据拉取与
   「异常增长提醒」横幅保留（一周涨 >15% 且 >10GB 仍会提示）。 */
async function checkGameGrowth() {
  try {
    const d = await apiJSON(`${API}/__oc__/game-history`);
    GAME_TREND = Array.isArray(d) ? d : [];
  } catch (_) { GAME_TREND = []; return; }
  const pts = (GAME_TREND || []).filter(p => p && p.d && +p.total > 0);
  const host = $("stOverview");
  if (!host || pts.length < 2) return;
  let growEl = $("gameTrendGrow");
  if (!growEl) {
    growEl = document.createElement("div");
    growEl.id = "gameTrendGrow";
    growEl.className = "errline";
    host.after(growEl);
  }
  const last = pts[pts.length - 1];
  const cutoff = Date.parse(last.d + "T00:00:00") - 7 * 864e5;
  const base = [...pts].reverse().find(p => Date.parse(p.d + "T00:00:00") <= cutoff);
  const spanOk = base && Date.parse(last.d + "T00:00:00")
                       - Date.parse(base.d + "T00:00:00") >= 2 * 864e5;
  const grow = spanOk ? (+last.total - +base.total) : 0;
  const gpct = spanOk && +base.total ? grow / +base.total * 100 : 0;
  if (spanOk && gpct > 15 && grow > 10 * 1024 ** 3) {
    growEl.style.display = "";
    growEl.textContent = t("st.growWarn",
      "注意：最近一周游戏库增长约 {v}（+{pct}%）—— 检查是不是新装了大作，或者某款游戏的存档 / Mod 在失控膨胀。")
      .replace("{v}", fmt(grow)).replace("{pct}", Math.round(gpct));
  } else growEl.style.display = "none";
}

/* 卡片（常规清理列表）已移除：可清理项直接在占用排行行内勾选，
   按 id（行上有 target_id 时）或按路径（服务端重校验）接入清理。 */
/* ==================== 预设 ==================== */
/** 某预设按当前扫描结果会选中多少项、合计多大 —— 显示在按钮上，
 *  让用户点击前就有预期（此前「点了常常没多少可清项」，用户觉得无用）。
 *  没扫过（SCAN 空）时不显示数字，避免误导。 */
function presetYield(p) {
  if (!SCAN || !Object.keys(SCAN).length) return null;
  const sel = p.select || {};
  let ids;
  if (Array.isArray(sel.ids)) {
    ids = STATE.targets.filter(t => sel.ids.includes(t.base_id)).map(t => t.id);
  } else {
    const risks = sel.risk || [];
    ids = STATE.targets.filter(t =>
      risks.includes(t.risk) && (!t.needs_admin || sel.allow_admin)).map(t => t.id);
  }
  if (scope === "drive") {
    const userIds = new Set(STATE.targets.filter(t => t.scope === "user").map(t => t.id));
    ids = ids.filter(i => !userIds.has(i));
  }
  let n = 0, sum = 0;
  for (const id of ids) {
    const s = SCAN[id];
    if (!s || s.missing || s.error) continue;
    n += 1; sum += s.size || 0;
  }
  return { n, sum };
}

function renderPresets() {
  const _actId = $("presets").querySelector(".preset.act")?.dataset.id || "";
  $("presets").innerHTML = STATE.presets.map(p => {
    // 「全部取消」这类空选择没有统计意义，不显示数字（否则像在报「没得清」）
    const sel0 = p.select || {};
    const isEmptyPreset = Array.isArray(sel0.ids) && sel0.ids.length === 0;
    const y = isEmptyPreset ? null : presetYield(p);
    const stat = y && y.n
      ? `<span style="color:var(--accent-soft-fg);font-weight:600">${
          t("pre.yield", "预计可清 {n} 项 · {v}").replace("{n}", y.n).replace("{v}", fmt(y.sum))}</span>`
      : (y && !y.n ? `<span>${t("pre.yield0", "本机没有匹配的可清项")}</span>` : "");
    return `<button class="preset" data-id="${esc(p.id)}">
       <strong>${esc(presetLabel(p))}</strong><span>${esc(presetDesc(p))}</span>${stat}
     </button>`;
  }).join("");
  if (_actId) {
    const _b = $("presets").querySelector(`.preset[data-id="${CSS.escape(_actId)}"]`);
    if (_b) _b.classList.add("act");
  }
  $("presets").querySelectorAll(".preset").forEach(b =>
    b.addEventListener("click", () =>
      applyPreset(STATE.presets.find(p => p.id === b.dataset.id))));
  $("schPreset").innerHTML = STATE.presets.filter(p => p.id !== "none")
    .map(p => `<option value="${esc(p.id)}">${esc(presetLabel(p))}</option>`).join("");
  $("schDrive").innerHTML = (STATE.drives || [])
    .map(d => `<option value="${d.letter}">${d.letter}:</option>`).join("");
  if (STATE.schedule?.drive) $("schDrive").value = STATE.schedule.drive;
}

function applyPreset(p) {
  if (!p) return;
  selected.clear();
  const sel = p.select || {};
  let ids;
  if (Array.isArray(sel.ids)) {
    ids = STATE.targets.filter(t => sel.ids.includes(t.base_id)).map(t => t.id);
  } else {
    const risks = sel.risk || [];
    ids = STATE.targets.filter(t =>
      risks.includes(t.risk) && (!t.needs_admin || sel.allow_admin)).map(t => t.id);
  }
  // 范围 = 仅当前盘时，排除用户级缓存项（它们在别的盘上）
  if (scope === "drive") {
    const userIds = new Set(STATE.targets.filter(t => t.scope === "user").map(t => t.id));
    ids = ids.filter(i => !userIds.has(i));
  }
  ids.forEach(id => {
    const s = SCAN[id];
    // 只有**确认不可用**（目标不存在 / 量体积出错）才排除。
    // 此前反过来「没测过就不选」—— 扫描还没跑完就点预设，一个都选不中，
    // 用户看到「0 项可清」自然觉得预设没用。
    if (s && (s.missing || s.error)) return;
    selected.add(id);
  });
  $("presets").querySelectorAll(".preset").forEach(b =>
    b.classList.toggle("act", b.dataset.id === p.id));
  document.querySelectorAll("#fsChart .rowsel").forEach(cb => {
    const tid = cb.dataset.tid;
    if (tid) cb.checked = selected.has(tid);
  });
  updateFooter();
  renderRules();
}

/* ==================== 选择与统计 ==================== */
let _rrPending = false;
function scheduleRulesSync() {
  // 连续勾选时规则面板重绘合并到帧——每次 toggle 都同步重绘会拖慢跟手性
  if (_rrPending) return;
  _rrPending = true;
  requestAnimationFrame(() => { _rrPending = false; renderRules(); });
}
function setSel(id, on) {
  if (on) selected.add(id); else selected.delete(id);
  $("presets").querySelectorAll(".preset").forEach(b => b.classList.remove("act"));
  updateFooter();
  scheduleRulesSync();      // 同步「保存当前勾选为规则」按钮的可用状态（rAF 合并）
}
function selTotal() {
  // 汇总每条选中项的 (真实路径, 体积)，随后做包含关系去重：
  // 大项与其子项体积近似时只计最小项，与服务端「只清最小项」同一口径。
  const entries = [];
  for (const id of selected) {
    const info = SCAN[id]; if (!info) continue;
    const subs = subSel[id];
    if (info.items?.length && subs) {
      const chosen = info.items.filter(i => subs[i.path]);
      if (chosen.length) {
        chosen.forEach(i => entries.push([i.path, i.size || 0]));
        continue;
      }
    }
    const t = (STATE.targets || []).find(x => x.id === id);
    entries.push([t && t.path ? t.path : "", info.size || 0]);
  }
  const nodes = FS?.nodes || [];
  for (const p of selPaths) {
    const n = nodes.find(x => x.path === p);
    entries.push([p, n ? (n.size || 0)
      : (_dupSizes.get(p) || _bfSizes.get(p) || 0)]);
  }
  const real = entries.map(e => normKey(e[0])).filter(Boolean);
  // kind=files 的目标只清本层匹配文件、不覆盖子目录，不能当「外层容器」。
  // 反例（2026-10-21）：盘根分片目标路径是 "C:\"，normKey 后成了全盘前缀，
  // 于是任何 C 盘勾选项都被当成它的「内层」，它的体积被从预估里抹掉 ——
  // 服务端已按同一口径修正，这里必须跟着改，否则前后端账对不上。
  const kindByPath = new Map((STATE?.targets || []).map(t => [normKey(t.path), t.kind]));
  // 游戏本体判定：树节点带 steam_game / game_platform 标记（与后端同一口径）
  const nodeByPath = new Map((FS?.nodes || []).map(n => [normKey(n.path), n]));
  const isGameBody = p => {
    const n = nodeByPath.get(p);
    return !!(n && (n.steam_game || n.game_platform));
  };
  let sum = 0;
  for (const [p, size] of entries) {
    const np = normKey(p);
    if (!np) { sum += size; continue; }
    const isFilesKind = kindByPath.get(np) === "files";
    const hasInner = !isFilesKind && real.some(q => q && q !== np && q.startsWith(np + "\\"));
    if (isGameBody(np) && hasInner) {
      // 游戏本体整删不拆：本体体积已覆盖内部勾选项，只计本体
      sum += size;
      continue;
    }
    // 外层被跳过：存在另一条真实勾选路径位于它内部（保留更小的那条）
    if (hasInner) continue;
    sum += size;
  }
  return sum;
}
function updateFooter() {
  // recycleSel：回收建议面板的勾选项，与常规勾选共用同一个清理出口
  const rec = [...recycleSel.values()];
  const n = selected.size + selPaths.size + recycleSel.size;
  $("selN").textContent = n;
  const total = selTotal() + rec.reduce((a, o) => a + (o.size || 0), 0);
  $("selSize").textContent = fmt(total);
  const d = STATE?.disk;
  $("selFree").innerHTML = (d && total > 0)
    ? ` · ${t("foot.afterClean","清理后 {drive}: 可用约").replace("{drive}", d.letter)} <span class="free">${fmt(d.free + total)}</span>` : "";
  $("btnClean").disabled = n === 0 || busy;
  document.querySelector("footer")?.classList.toggle("has-sel", n > 0);
  const mv = $("btnMoveSel");
  if (mv) {
    mv.style.display = selPaths.size ? "" : "none";
    mv.disabled = busy;
  }
}

/* ============ 累积清理 + 换算（合并为一个面板） ============ */
function renderCumulative() {
  const s = STATE.stats || {};
  const total = s.total_freed || 0;
  $("statRange").textContent = s.first_time ? t("stat.runs","{n} 次记录").replace("{n}", s.run_count) : "";

  if (!s.run_count || !total) {
    $("cumulative").innerHTML =
      `<div class="empty" style="margin:0">${t("stat.empty","还没有清理记录。执行一次清理后，这里会显示累计释放量，并换算成日常单位。")}</div>`;
    renderConvToggle();
    return;
  }

  // 换算卡片
  const list = (s.conversions || []).filter(c => !convOnly || c.id === convOnly);
  const convHtml = list.length ? list.map(c => `
      <div class="convitem">
        <div class="cnum">≈ ${esc(c.count_h)}</div>
        <div><div class="ctxt">${esc(uEn(c, "plural"))}</div>
          ${c.note ? `<div class="cnote">${esc(uEn(c, "note"))}</div>` : ""}
          <div class="cnote">1 ${esc(uEn(c, "plural"))} ≈ ${esc(c.bytes_per_unit_h)}</div></div>
      </div>`).join("")
    : `<div class="empty" style="margin:0">${t("stat.tooSmall","当前累计量对这些单位来说都太小了（不足 0.01 个单位）。")}</div>`;

  // 可视化明细
  // 近 30 天按日趋势（#33）：日期轴均匀补零，全空柱=没跑；今天一柱描边。
  const days = s.by_day || [];
  const dayMax = Math.max(...days.map(d => d.freed), 1);
  const _now = new Date();
  const todayKey = `${_now.getFullYear()}-${String(_now.getMonth() + 1).padStart(2, "0")}-${String(_now.getDate()).padStart(2, "0")}`;
  const dayBars = days.map(d => {
    const h = d.freed > 0 ? Math.max(3, Math.round(d.freed / dayMax * 52)) : 2;
    const label = t("stat.dayTitle","{day}  释放 {v}（{n} 次）")
      .replace("{day}", d.day).replace("{v}", d.freed_h).replace("{n}", d.runs);
    return `<div class="bar${d.freed > 0 ? "" : " zero"}${d.day === todayKey ? " today" : ""}"
                 style="height:${h}px" title="${esc(label)}"></div>`;
  }).join("");
  const tl = (s.timeline || []).slice(0, 24).reverse();
  const max = Math.max(...tl.map(x => x.freed), 1);
  const bars = tl.map(x => {
    const h = x.freed > 0 ? Math.max(3, Math.round(x.freed / max * 68)) : 2;
    const label = t("stat.barTitle","{time}  {trigger}  释放 {v}")
      .replace("{time}", x.time).replace("{trigger}", x.trigger).replace("{v}", fmt(x.freed));
    return `<div class="bar${x.freed > 0 ? "" : " zero"}" style="height:${h}px"
                 title="${esc(label)}"></div>`;
  }).join("");
  const catRows = (s.by_category || []).filter(c => c.freed > 0).slice(0, 6);
  const catMax = Math.max(...catRows.map(c => c.freed), 1);
  const drvRows = (s.by_drive || []).filter(c => c.freed > 0);
  const topRows = (s.top_targets || []).filter(t => t.freed > 0);
  const topMax = topRows.length ? topRows[0].freed : 1;

  const subEl = $("cumulative").querySelector("details.sub");
  const subOpen = subEl ? subEl.open : CUM_SUB_OPEN;
  CUM_SUB_OPEN = subOpen;
  $("cumulative").innerHTML = `
    <div class="cumhead">
      <div>
        <div class="cl">${t("stat.cumFreed","累计释放")}</div>
        <div class="cv">${esc(s.total_freed_h)}</div>
      </div>
      <div class="cm">
        ${t("stat.runN","清理 {n} 次").replace("{n}", s.run_count)}<br>
        ${s.first_time ? t("stat.since","自 {v} 起").replace("{v}", esc(s.first_time.slice(0, 10))) : ""}
      </div>
    </div>
    <div class="conv">${convHtml}</div>
    <details class="sub"${CUM_SUB_OPEN ? " open" : ""}>
      <summary>${t("stat.detail","查看明细图表（趋势 / 分类 / 各盘 / 项目）")}</summary>
      <div style="margin-top:12px">
        ${days.some(d => d.freed > 0) ? `<div style="color:var(--dim2);font-size:11.5px">
          ${t("stat.dayTrend","近 30 天每日释放（灰柱为未清理）")}</div>
          <div class="chart day">${dayBars}</div>
          <div class="chart-x">
            <span>${esc((days[0]?.day || "").slice(5))}</span>
            <span>${esc((days[days.length - 1]?.day || "").slice(5))}</span></div>` : ""}
        ${drvRows.length ? `<div style="color:var(--dim2);font-size:11.5px">${t("stat.byDrive","各盘分布")}</div>
          ${drvRows.map(d => `<div class="brow drv">
            <div class="bl"><span class="n">${esc(d.drive)}: ${t("st.driveSuffix","盘")}</span>
              <span class="v">${esc(d.freed_h)}</span></div>
            <div class="bt"><i style="width:${(d.freed / Math.max(total, 1) * 100).toFixed(1)}%"></i></div>
          </div>`).join("")}` : ""}
        <div style="color:var(--dim2);font-size:11.5px;margin-top:${drvRows.length ? "12px" : "0"}">
          ${t("stat.timeline","每次释放量（左旧右新，共 {n} 次）").replace("{n}", tl.length)}</div>
        <div class="chart">${bars}</div>
        <div class="chart-x">
          <span>${esc((tl[0]?.time || "").slice(5, 16))}</span>
          <span>${esc((tl[tl.length - 1]?.time || "").slice(5, 16))}</span></div>
        ${catRows.length ? `<div style="margin-top:14px;color:var(--dim2);font-size:11.5px">${t("stat.byCat","按类别累计")}</div>
          ${catRows.map(c => `<div class="brow cat">
            <div class="bl"><span class="n">${esc(catLabel(c.name))}</span>
              <span class="v">${esc(c.freed_h)}</span></div>
            <div class="bt"><i style="width:${(c.freed / catMax * 100).toFixed(1)}%"></i></div>
          </div>`).join("")}` : ""}
        ${topRows.length ? `<div style="margin-top:14px;color:var(--dim2);font-size:11.5px">${t("stat.topItems","贡献最多的项目")}</div>
          ${topRows.slice(0, 5).map(t => `<div class="brow drv">
            <div class="bl"><span class="n">${esc(t.label)}</span>
              <span class="v">${esc(t.freed_h)}</span></div>
            <div class="bt"><i style="width:${(t.freed / topMax * 100).toFixed(1)}%"></i></div>
          </div>`).join("")}` : ""}
      </div>
    </details>`;
  const _sub = $("cumulative").querySelector("details.sub");
  if (_sub) {
    _sub.open = CUM_SUB_OPEN;
    _sub.addEventListener("toggle", () => { CUM_SUB_OPEN = _sub.open; });
  }
  renderConvToggle();
}

function renderConvToggle() {
  const s = STATE.stats || {};
  const units = (s.units || []).filter(u => !u.unlimited);
  $("convToggle").innerHTML =
    `<span class="tgl${convOnly === null ? " on" : ""}" data-id="">${t("stat.all","看全部")}</span>` +
    units.map(u => `<span class="tgl${convOnly === u.id ? " on" : ""}"
                          data-id="${esc(u.id)}">${esc(uEn(u, "label"))}</span>`).join("");
  $("convToggle").querySelectorAll(".tgl").forEach(t =>
    t.addEventListener("click", () => {
      convOnly = t.dataset.id || null;
      try { localStorage.setItem("oc-conv-only", convOnly || ""); } catch (e) {}
      renderCumulative();
    }));
}

function renderUnits() {
  const units = STATE.units || [];
  $("unitList").innerHTML = units.length ? units.map(u => `
    <div class="unitrow">
      <div class="un">${esc(uEn(u, "label"))}${u.unlimited
          ? ` <span style="color:var(--dim2)">${t("unit.basis","（基准）")}</span>` : ""}
        ${typeof u.raw === "string"
          ? `<span style="color:var(--dim2)"> ${t("unit.expr","表达式：")}${esc(u.raw)}</span>` : ""}</div>
      <div><span class="uv">${esc(u.bytes_h)}</span>
        <button class="tiny ghost" data-del="${esc(u.id)}">${t("unit.del","删")}</button></div>
    </div>`).join("") : `<div class="empty">${t("unit.none","暂无自定义单位。")}</div>`;
  $("unitList").querySelectorAll("[data-del]").forEach(b =>
    b.addEventListener("click", async () => {
      const r = await apiJSON(`${API}/__oc__/units/delete`, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id: b.dataset.del })
      });
      STATE.units = r.units; STATE.stats = r.stats;
      renderUnits(); renderCumulative(); toast(t("unit.deleted","已删除该单位"));
    }));
}

/* ============ 自定义规则：勾选固定项 → 命名保存 → 一键套用/立即清理 ============ */
function ruleTargets(rule) {
  const seen = new Set(), out = [];
  for (const id of rule.ids || []) {
    const t = STATE.targets.find(x => x.id === id);
    if (t && !seen.has(t.label)) { seen.add(t.label); out.push(t); }
  }
  return out;
}
function ruleFreed(rule) {
  let sum = 0;
  for (const t of ruleTargets(rule)) {
    const s = SCAN[t.id];
    if (s && !s.missing && !s.error) sum += s.size || 0;
  }
  return sum;
}

function renderFsGroups() {
  const box = $("fsGroupList");
  if (!box) return;
  const groups = STATE.fs_groups || [];
  if (!groups.length) { box.innerHTML = ""; return; }
  box.innerHTML =
    `<div style="font-size:12px;font-weight:600;color:var(--dim);margin:8px 0 6px">` +
      `${esc(t("grp.listHead", "自定义归档分组"))} (${groups.length})</div>` +
    groups.map(g => {
      const ps = g.paths || [];
      return `<div class="rule" data-gid="${esc(g.id)}">
        <div class="rh"><span class="rn">${esc(g.name)}</span>
          <span class="badge b-mid">${esc(t("grp.pathCount", "{n} 个路径").replace("{n}", ps.length))}</span></div>
        <div class="chips">${ps.slice(0, 4).map(p => `<span class="chip" title="${esc(p)}">${esc(p)}</span>`).join("")}${
          ps.length > 4 ? `<span class="chip">${esc(t("rule.andMore", "…另 {n} 项").replace("{n}", ps.length - 4))}</span>` : ""}</div>
        <div class="racts">
          <button class="tiny ghost" data-grename="${esc(g.id)}">${esc(t("grp.rename", "改名"))}</button>
          <button class="tiny ghost" data-gdel="${esc(g.id)}">${esc(t("unit.del", "删"))}</button>
        </div>
      </div>`;
    }).join("");
  box.querySelectorAll("[data-grename]").forEach(b => b.addEventListener("click", async () => {
    const g = groups.find(x => x.id === b.dataset.grename);
    if (!g) return;
    const nn = await uiPrompt(t("grp.renamePrompt", "输入新的分组名称："), g.name);
    if (!nn || !nn.trim() || nn.trim() === g.name) return;
    try {
      await fsGroupOp("rename", { id: g.id, name: nn.trim() });
      renderFsGroups();
      _syncGroupState(g.id, { rename: nn.trim() });
      toast(t("grp.renamed", "聚合组已重命名"));
    } catch (e) { toast(t("grp.fail", "操作失败：") + (e && e.message || String(e))); }
  }));
  box.querySelectorAll("[data-gdel]").forEach(b => b.addEventListener("click", async () => {
    const g = groups.find(x => x.id === b.dataset.gdel);
    if (!g) return;
    if (!(await uiConfirm(t("grp.delConfirm", "确定删除聚合组「{n}」？（仅解散分组，不删除磁盘文件）").replace("{n}", g.name), { danger: true }))) return;
    try {
      await fsGroupOp("delete", { id: g.id });
      renderFsGroups();
      _syncGroupState(g.id, { del: true });
      toast(t("grp.deleted", "已删除聚合组"));
    } catch (e) { toast(t("grp.fail", "操作失败：") + (e && e.message || String(e))); }
  }));
}

let savingRule = false;
function renderRules() {
  const rules = STATE.custom_rules || [];
  $("ruleSelInfo").textContent = selected.size
    ? t("rule.selectedN","当前已勾选 {n} 项").replace("{n}", selected.size) : t("rule.selectedNone","当前未勾选任何项");
  $("btnRuleSave").disabled = savingRule || selected.size === 0;

  if (!rules.length) {
    $("ruleList").innerHTML =
      `<div class="empty" style="margin:0">${t("rule.none","还没有规则。勾选上面的清理项，起个名字保存即可。")}</div>`;
    renderFsGroups();
    return;
  }
  $("ruleList").innerHTML = rules.map(r => {
    const ts = ruleTargets(r);
    const freed = ruleFreed(r);
    const missing = (r.ids || []).length - ts.length;
    const here = r.drive === drive;
    return `<div class="rule" data-rid="${esc(r.id)}">
      <div class="rh">
        <span class="rn">${esc(r.name)}</span>
        <span class="badge ${here ? "b-cat" : "b-mid"}">${esc(r.drive)}: ${t("st.driveSuffix","盘")}</span>
        ${r.auto ? `<span class="badge b-mid">${t("rule.cleanedOnSave","保存时已清理")}</span>` : ""}
      </div>
      <div class="rd">${t("rule.stat","{n} 个清理项 · 当前可释放 {v}").replace("{n}", ts.length).replace("{v}", fmt(freed))}${
        missing > 0 ? t("rule.missing"," · {n} 项不适用于当前盘").replace("{n}", missing) : ""}</div>
      <div class="chips">${ts.slice(0, 6).map(t =>
        `<span class="chip" title="${esc(t.path)}">${esc(t.label)}</span>`).join("")}${
        ts.length > 6 ? `<span class="chip">${t("rule.andMore","…另 {n} 项").replace("{n}", ts.length - 6)}</span>` : ""}</div>
      <div class="racts">
        <button class="tiny" data-apply="${esc(r.id)}"
          ${here ? "" : "disabled"}>${t("rule.apply","套用到勾选")}</button>
        <button class="tiny go" data-run="${esc(r.id)}"
          ${here && freed > 0 ? "" : "disabled"}>${t("rule.run","立即清理")}</button>
        <button class="tiny ghost" data-rename="${esc(r.id)}">${t("rule.rename","改名")}</button>
        <button class="tiny ghost" data-rdel="${esc(r.id)}">${t("unit.del","删")}</button>
      </div>
    </div>`;
  }).join("");

  const box = $("ruleList");
  box.querySelectorAll("[data-apply]").forEach(b => b.addEventListener("click", e => {
    e.stopPropagation();
    const r = rules.find(x => x.id === b.dataset.apply);
    if (!r) return;
    selected.clear();
    for (const t of ruleTargets(r)) {
      const s = SCAN[t.id];
      if (s && !s.missing && !s.error) selected.add(t.id);
    }
    $("presets").querySelectorAll(".preset").forEach(x => x.classList.remove("act"));
    updateFooter(); renderRules();
    toast(t("toast.ruleApplied","已套用规则「{n}」，点底部「清理选中项」执行").replace("{n}", r.name));
  }));
  box.querySelectorAll("[data-run]").forEach(b => b.addEventListener("click", async e => {
    e.stopPropagation();
    const r = rules.find(x => x.id === b.dataset.run);
    if (!r) return;
    await runRule(r);
  }));
  box.querySelectorAll("[data-rename]").forEach(b => b.addEventListener("click", async e => {
    e.stopPropagation();
    const r = rules.find(x => x.id === b.dataset.rename);
    const name = await uiPrompt(t("rule.newNamePrompt","新的规则名："), r ? r.name : "");
    if (!name || !name.trim()) return;
    const res = await apiJSON(`${API}/__oc__/custom-rules`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "rename", id: b.dataset.rename, name: name.trim() })
    });
    if (res.error) { toast(res.error); return; }
    STATE.custom_rules = res.rules; renderRules(); toast(t("toast.renamed","已改名"));
  }));
  box.querySelectorAll("[data-rdel]").forEach(b => b.addEventListener("click", async e => {
    e.stopPropagation();
    const r = rules.find(x => x.id === b.dataset.rdel);
    if (!(await uiConfirm(t("confirm.delRule","确定删除规则「{n}」？").replace("{n}", r ? r.name : ""), { danger: true }))) return;
    const res = await apiJSON(`${API}/__oc__/custom-rules`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "delete", id: b.dataset.rdel })
    });
    STATE.custom_rules = res.rules; renderRules(); toast(t("toast.ruleDeleted","已删除规则"));
  }));
  renderFsGroups();
}

async function saveRule() {
  if (savingRule) return;
  const name = $("ruleName").value.trim();
  if (!name) { toast(t("rule.needName","请先给规则起个名字")); $("ruleName").focus(); return; }
  if (!selected.size) { toast(t("rule.needPick","请先勾选要保存的清理项")); return; }
  const auto = $("ruleAuto").checked;
  const ids = [...selected], sourceDrive = drive, sourcePath = customPath;
  const button = $("btnRuleSave");
  savingRule = true;
  button.disabled = true;
  try {
    if (auto && !(await uiConfirm(
        t("rule.auto1","规则「{n}」将保存，并立即清理这 {m} 项，预计释放 ").replace("{n}", name).replace("{m}", ids.length) +
        t("rule.auto2","{v}。\n\n直接删除、不经过回收站，确认继续？").replace("{v}", fmt(selTotal())), { danger: true }))) return;

    button.textContent = t("rules.saving","保存中…");
    const res = await apiJSON(`${API}/__oc__/custom-rules`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "add", name, ids,
                             drive: sourceDrive, auto, custom_path: sourcePath })
    });
    if (res.error) { toast(res.error); return; }
    STATE.custom_rules = res.rules;
    if ($("ruleName").value.trim() === name) $("ruleName").value = "";
    $("ruleAuto").checked = false;
    toast(t("toast.ruleSaved","已保存规则「{n}」（{m} 项）").replace("{n}", name).replace("{m}", ids.length));
    if (auto) await runRule(res.saved, true);
  } catch (e) {
    toast(t("rules.saveError","规则保存失败：") + e.message);
  } finally {
    savingRule = false;
    button.textContent = t("rules.saveBtn","保存当前勾选为规则");
    renderRules();
  }
}

async function runRule(rule, silent) {
  if (busy) { toast(t("clean.busy", "已有清理任务在执行，请稍候")); return; }
  const t0 = Date.now();
  if (!silent) {
    const freed = ruleFreed(rule);
    if (!(await uiConfirm(t("rule.run1","立即按规则「{n}」清理 {m} 项，").replace("{n}", rule.name).replace("{m}", ruleTargets(rule).length) +
                 t("rule.run2","预计释放 {v}。\n\n直接删除、不经过回收站，确认继续？").replace("{v}", fmt(freed)), { danger: true }))) return;
  }
  busy = true;
  try {
    const data = await apiJSON(`${API}/__oc__/run-rule?lang=${langParam()}`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id: rule.id, custom_path: customPath })
    });
    if (data.error) { toast(data.error); return; }
    showCleanResult(data.entry, data.stats, t0, t("rule.cleanTitle","规则「{n}」").replace("{n}", rule.name));
  } catch (e) {
    toast(t("rule.runFail","执行规则失败：") + e.message);
  } finally {
    busy = false;
  }
}

/* ============ Steam 游戏库（独立子页面） ============ */
let STEAM = null, steamSort = "size", steamFilter = "";
// 排序方向：1 = 该维度的默认方向（体积/最久没玩：大到小；名称：A→Z），
// 再次点击同一排序项时翻转为 -1。seg 上的 ▼/▲ 跟着它走。
let steamSortDir = 1;
// 游戏占用概览展示形态：C/D/E 盘的游戏清单合并成
// 一条流展示，不按盘分页签、也不分区块堆叠 —— 每行自带的「位于 …」路径
// 已表明游戏在哪块盘，库分区（Steam/Epic/GOG/自定义）全部纵向排列。
// 回收建议面板的折叠态记忆：刷新/重开不再回到默认折叠（oc-orphan-open）
const ORPHAN_OPEN_KEY = "oc-orphan-open";
let stOrphanOpen = (() => {
  try { return localStorage.getItem(ORPHAN_OPEN_KEY) === "1"; }
  catch (_) { return false; }
})();
let GAMES = null;   // 全平台游戏库（/​__oc__/games）：Epic/GOG 从这里取
// 回收建议面板里勾选的项（key → item）：并入主工具栏「清理选中项」的
// 计数与流程，面板内不再有独立的删除按钮 —— 全页只有一个清理出口。
const recycleSel = new Map();
// confirmDialog 当前弹窗的行清单：doClean 逐个删回收项时按行号打勾反馈
let cleanRows = [];

async function loadSteam(force) {
  if (STEAM && !force) return STEAM;
  try {
    // force（删除游戏后强制刷新）必须绕过后端 60s 缓存：fresh=1
    STEAM = await apiJSON(`${API}/__oc__/steam?lang=${langParam()}${force ? "&fresh=1" : ""}`);
  } catch (e) {
    STEAM = { found: false, error: String(e) };
  }
  // Epic/GOG 清单是独立接口，失败不影响 Steam 主面板
  try {
    GAMES = await apiJSON(`${API}/__oc__/games?lang=${langParam()}`);
  } catch (e) {
    GAMES = null;
  }
  if (view === "steam") renderSteamPage();
  return STEAM;
}

/** 距今天数（用于「半年没玩」这类判断） */
function daysSince(d) {
  if (!d) return null;
  const t = Date.parse(d + "T00:00:00");
  if (isNaN(t)) return null;
  return Math.floor((Date.now() - t) / 86400000);
}

/** （2026-11-03）按盘分组工具 steamDriveGroups/steamGidOf 已随页签方案一起
    移除：设计约束为「C/D/E 盘放一起，不用页签区分」——游戏清单合并成
    一条流，库分区（Steam/Epic/GOG/自定义）全部纵向排列。今后若要按盘
    聚合展示，从 s.by_drive 与 g.library 首字母重建分组即可。 */
/** 独立页面：吸顶模块头 + 残留清理（折叠勾选）+ Steam 游戏库（按盘分组）
 *  + Epic / GOG / 自定义游戏库（2026-10-29 起：一个面板承载全部） */
function renderSteamPage() {
  loadCustomLibs();          // 自定义游戏库：进页面就刷新（有 10 分钟缓存，不贵）
  const s = STEAM;
  if (!s) {
    _steamPageKey = "";
    $("stOverview").innerHTML = `<div class="empty"><span class="spin"></span>${t("st.loading","正在读取 Steam 清单…")}</div>`;
    return;
  }
  if (!s.found) {
    _steamPageKey = "";
    $("stHint").textContent = "";
    $("stOverview").innerHTML = '<div class="errline">' +
      esc(s.error || t("st.notFound","未检测到 Steam 安装或库中没有已安装游戏。")) + '</div>' +
      '<div style="color:var(--dim2);font-size:12px;margin-top:8px">' +
      t("st.notFoundNote","本工具从注册表与常见路径查找 Steam，并读取 libraryfolders.vdf。如果你的 Steam 装在非常规位置，可以把库目录告诉我，我加一条识别规则。") +
      '</div>';
    $("stGames").innerHTML = ""; $("stSort").innerHTML = "";
    $("stExportBar").style.display = "none";
    $("stOrphanPanel").style.display = "none";
    // 空态引导：Steam 没找到时不给死胡同 —— 直达「自定义游戏库」入口
    const cta = document.createElement("button");
    cta.className = "tiny primary"; cta.style.marginTop = "8px";
    cta.textContent = t("st.goCustom","手动添加游戏库");
    cta.addEventListener("click", () => {
      $("secCustom").scrollIntoView({ behavior: "smooth", block: "start" });
      const nm = $("cgName"); if (nm) nm.focus();
    });
    $("stOverview").appendChild(cta);
    renderOtherPlatforms();   // Steam 没有不等于 Epic/GOG 也没有
    $("steamView").querySelectorAll("[data-reveal]").forEach(b =>
      b.addEventListener("click", async e => {
        e.stopPropagation();
        await revealPath(b.dataset.reveal);
      }));
    return;
  }

  $("stHint").textContent = `${s.game_count} ${t("st.gamesSuffix","个游戏")} · ${s.total_size_h}`;
  $("stExportBar").style.display = "flex";

  // 渲染缓存：数据、排序、筛选、语言、Epic/GOG 数量都没变就整体跳过重建。
  // 视图来回切换是最频繁的路径，反复 innerHTML 重挂既慢又让页面闪白。
  const key = [s.game_count, s.total_size_h, s.orphan_count,
               (s.by_drive || []).map(d => `${d.drive}:${d.apps}`).join(","),
               steamSort, steamSortDir, steamFilter, langParam(),
               (GAMES && GAMES.games ? GAMES.games.length : 0)].join("|");
  checkGameGrowth();          // 异常增长提醒横幅（图表已按设计约束移除）
  if (key === _steamPageKey) return;
  _steamPageKey = key;

  // ---- 顶部统计 ----
  $("stOverview").innerHTML = `
    <div class="ovrow">
      <div class="ovstats" style="flex:1">
        <div class="stat"><span>${t("st.installedGames","已安装游戏")}</span><b>${s.game_count} ${t("st.countSuffix","个")}</b></div>
        <div class="stat"><span>${t("st.totalSize","Steam 记录总体积")}</span><b class="freed">${esc(s.total_size_h)}</b></div>
        <div class="stat"><span>${t("st.libCount","Steam 库数量")}</span><b>${(s.libraries || []).length} ${t("st.countSuffix","个")}</b></div>
      </div>
    </div>`;

  // ---- 排序（方向可切换：默认方向显示 ▼/▲，再点同一项翻转） ----
  const SORT_BASE = { size: "desc", stale: "desc", name: "asc" };
  $("stSort").innerHTML = [
    ["size", t("stSort.size","按体积")], ["stale", t("stSort.stale","最久没玩")], ["name", t("sort.name","按名称")],
  ].map(([k, label]) =>
    `<span class="seg${steamSort === k ? " on" : ""}" data-so="${k}">${esc(label)}${
      steamSort === k
        ? (SORT_BASE[k] === "desc" ? (steamSortDir > 0 ? " ▼" : " ▲")
                                   : (steamSortDir > 0 ? " ▲" : " ▼"))
        : ""}</span>`).join("");
  $("stSort").querySelectorAll("[data-so]").forEach(x => x.addEventListener("click", () => {
    if (steamSort === x.dataset.so) steamSortDir = -steamSortDir;   // 同项再点：反向
    else { steamSort = x.dataset.so; steamSortDir = 1; }            // 换项：回默认方向
    renderSteamPage();
  }));

  let games = [...s.games];
  const q = steamFilter.trim().toLowerCase();
  // 筛选同时匹配中文名与原名：用户可能按「巫师」或「witcher」任一种输入
  if (q) games = games.filter(g =>
    (g.name || "").toLowerCase().includes(q)
    || (g.zh_name || "").toLowerCase().includes(q));
  if (steamSort === "size") games.sort((a, b) => (b.size - a.size) * steamSortDir);
  // 排序与筛选都用「中文名优先」的显示名，否则中文用户按中文排列时
  // 会看到英文名乱序（中文名排在英文名之后）
  else if (steamSort === "name") games.sort((a, b) =>
    (a.zh_name || a.name).localeCompare(b.zh_name || b.name, "zh") * steamSortDir);
  else {
    games.sort((a, b) => {
      const da = daysSince(a.last_played), db = daysSince(b.last_played);
      let c;
      if (da === null && db === null) c = b.size - a.size;
      else if (da === null) c = -1;
      else if (db === null) c = 1;
      else c = db - da;
      return c * steamSortDir;
    });
  }
  $("stListHint").textContent = q ? t("st.filtered","筛选出 {n} 个").replace("{n}", games.length)
                                  : t("st.totalN","共 {n} 个").replace("{n}", games.length);

  // ---- 游戏清单：全部盘合在一条流里展示----
  // C/D/E 盘的游戏不再分页签、也不再按盘分区堆叠：排序/筛选后的完整清单
  // 一次渲染，每行自带的「位于 …」路径已标明游戏在哪块盘。Epic/GOG/自定义
  // 库分区紧随其后纵向排列（不再藏进页签）。
  const staleOf = g => {
    const d = daysSince(g.last_played);
    return d === null ? t("st.neverPlayed","从没玩过") : (d > 180 ? t("st.staleDays","{n} 天没玩").replace("{n}", d) : "");
  };
  const gameRow = g => {
    const stale = staleOf(g);
    // 游戏本体是可清理项：没在玩的大作就是最值得回收的空间。
    // 徽标跟着后端的 cleanable 走，不在前端写死。
    const badge = !g.installed ? `<span class="vbadge unk">${esc(g.state)}</span>`
      : (g.cleanable ? `<span class="vbadge clean">${t("st.gameBodyClean","游戏本体 · 可清理")}</span>`
                     : `<span class="vbadge keep">${t("st.gameBodyKeep","游戏本体 · 建议保留")}</span>`);
    const deletable = g.installed && g.exists && g.cleanable;
    return `<div class="vrow ${g.installed ? "" : "c-keep"}" data-appid="${esc(g.appid)}">
        <div class="vtop">
          <img class="gcover" alt="" loading="lazy"
               src="${API}/__oc__/game-cover?appid=${encodeURIComponent(g.appid || "")}"
               onerror="this.onerror=null;this.src='${API}/__oc__/cover-placeholder'">
          <span class="fname">${esc(g.display_name || g.name)}${badge}${
            stale ? `<span class="vbadge keep">${esc(stale)}</span>` : ""}</span>
          <span class="fsize">${esc(g.size_h)}${
            (deletable || g.exists) ? `<span class="ract">${
              deletable ? `<button class="tiny" data-delrow="${esc(g.appid)}">${t("st.delete","删除")}</button>` : ""
            }${g.exists ? `<button class="tiny ghost" data-reveal="${esc(g.path || "")}">${t("st.openDir","打开目录")}</button>` : ""}</span>` : ""}</span>
        </div>
        <div class="vtop" style="margin:4px 0 0">
          <span class="vcat">${t("st.recSizeAt","Steam 记录体积 · 位于 {v}").replace("{v}", esc(g.library))}${
            g.exists ? "" : ` · <span class="stale">${t("st.missing","目录不存在")}</span>`}</span>
        </div>
      </div>`;
  };

  if (!games.length) {
    $("stGames").innerHTML = `<div class="empty" style="margin:0">${t("st.noMatch","没有匹配的游戏。")}</div>`;
  } else {
    $("stGames").innerHTML = games.map(gameRow).join("");
    $("stGames").querySelectorAll(".vrow").forEach(el => el.addEventListener("click", () => {
      const g = games.find(x => x.appid === el.dataset.appid);
      if (!g) return;
      const stale = staleOf(g);
      showDetail({
        ...g, type: "dir", title: t("st.detailTitle","Steam 游戏（读自 Steam 清单）"),
        confidence_label: t("st.confidence","高（Steam 自己的记录）"),
        // 已安装且目录还在的游戏才给「删除」入口；其余只是记录，没有可删的东西
        game_body: (g.installed && g.exists && g.cleanable) ? "steam" : "",
        impact: t("st.impact","Steam 记录体积 {size}；最后更新 {updated}；最后游玩 {played}（{stale}）。")
          .replace("{size}", g.size_h).replace("{updated}", g.last_updated || t("st.noRecord","无记录"))
          .replace("{played}", g.last_played || t("st.noRecord","无记录"))
          .replace("{stale}", stale || t("st.playedRecently","近期有玩")),
      });
    }));
    // 行内删除按钮（预设与游戏页打通）：不用先开详情弹窗，一键直达
    // 删游戏的确认流程 —— 与详情弹窗里的删除入口同一条链路。
    $("stGames").querySelectorAll("[data-delrow]").forEach(b =>
      b.addEventListener("click", ev => {
        ev.stopPropagation();
        const g = games.find(x => x.appid === b.dataset.delrow);
        if (g) confirmDeleteGame(g, "steam");
      }));
  }

  // ---- 回收建议（残留目录 + 智能建议，同一个折叠面板）----
  // 两个来源聚合：① Steam/Epic/GOG 残留目录（卸载没删干净）② 智能建议
  // （最久没玩 + 体积 >= 10 GB 的已安装大作，取前 3 款）。统一勾选批量删
  // （一次确认、逐个 clean-game，后端二次校验路径）；建议游戏默认不勾，
  // 只是「值得考虑」的提示，删不删由用户决定。
  {
    const platName = { steam: "Steam", epic: "Epic", gog: "GOG" };
    const allOrphans = (s.orphans || []).map(o => ({ ...o, plat: "steam" }));
    const gp = (GAMES && GAMES.platforms) || {};
    ["epic", "gog"].forEach(k => {
      ((gp[k] || {}).orphans || []).forEach(o =>
        allOrphans.push({ ...o, plat: k }));
    });
    const sugg = (s.games || [])
      .filter(g => g.installed && g.exists && g.cleanable && g.size >= 10 * 1024 ** 3)
      .filter(g => { const d = daysSince(g.last_played); return d === null || d > 180; })
      .sort((a, b) => b.size - a.size).slice(0, 3);
    // 统一勾选模型：残留按 path 定位、建议游戏按 appid，key 前缀区分两类
    const allItems = [
      ...allOrphans.map(o => ({ ...o, key: "p:" + o.path })),
      ...sugg.map(g => ({ ...g, key: "g:" + (g.appid || g.name) })),
    ];
    if (allItems.length) {
      const totalSum = allItems.reduce((a, o) => a + (o.size || 0), 0);
      const anyMeasured = allItems.some(o => o.size > 0);
      const parts = [];
      if (allOrphans.length)
        parts.push(t("st.orphanFoundAny","发现 {n} 个残留目录").replace("{n}", allOrphans.length));
      if (sugg.length)
        parts.push(t("st.suggCount","建议回收 {n} 款").replace("{n}", sugg.length));
      // 封面取不到（无图标游戏）时回退默认占位图端点，恒有图不破相
      const coverTag = g => `
        <img class="gcover" alt="" loading="lazy"
             src="${API}/__oc__/game-cover?appid=${encodeURIComponent(g.appid || "")}"
             onerror="this.onerror=null;this.src='${API}/__oc__/cover-placeholder'">`;
      $("stOrphanPanel").style.display = "";
      $("stOrphanToggle").innerHTML = `
        <span class="ochev">${stOrphanOpen ? "▾" : "▸"}</span>
        <b>${t("pane.orphans","回收建议")}</b>
        <span class="osum">${parts.join(" · ")}${
          anyMeasured ? ` · ${t("st.orphanTotal","（合计 {v}）").replace("{v}", fmt(totalSum))}` : ""}</span>
        <span class="ohint">${t("st.orphanExpand","点击展开 · 勾选后可批量删除")}</span>`;
      $("stOrphanBody").innerHTML = `
      <div class="orowbar">
        <button class="tiny ghost" id="stOrphanAll">${t("btn.all","全选")}</button>
        <button class="tiny ghost" id="stOrphanNone">${t("btn.none","全不选")}</button>
        <span class="ospace"></span>
        <span style="color:var(--dim2);font-size:11.5px">${t("st.recHint","勾选后用底部「清理选中项」一起删除")}</span>
      </div>
      ${sugg.length ? `<div class="ogroup">${t("st.suggGroup","建议回收的游戏（很久没玩的大作）")}</div>${sugg.map(g => `
        <label class="orow">
          <input type="checkbox" class="ock" data-key="g:${esc(g.appid || g.name)}">
          ${coverTag(g)}
          <span class="oname">${esc(g.display_name || g.name)}</span>
          <span class="osize mono">${esc(staleOf(g))}</span>
          <span class="fsize">${esc(g.size_h || "")}</span>
        </label>`).join("")}` : ""}
      ${allOrphans.length ? `<div class="ogroup">${t("st.orphanGroup","残留目录")}</div>${allOrphans.map(o => `
        <label class="orow">
          <input type="checkbox" class="ock" data-key="p:${esc(o.path)}" checked>
          <span class="vbadge plat">${esc(platName[o.plat] || "")}</span>
          <span class="oname">${esc(o.name)}</span>
          <span class="osize mono">${esc(o.path)}</span>
          <span class="fsize">${esc(o.size_h || "")}</span>
          <button class="tiny ghost" data-reveal="${esc(o.path)}" type="button">${t("st.openDir","打开目录")}</button>
        </label>`).join("")}` : ""}`;
      $("stOrphanBody").style.display = stOrphanOpen ? "" : "none";
      // 勾选状态同步进全局 recycleSel：主工具栏「清理选中项」的计数、
      // 预计释放与确认弹窗都会把回收建议项算进去（唯一清理出口）。
      const syncRecycle = () => {
        const boxes = [...$("stOrphanBody").querySelectorAll(".ock")];
        recycleSel.clear();
        boxes.filter(b => b.checked)
          .forEach(b => {
            const it = allItems.find(x => x.key === b.dataset.key);
            if (it) recycleSel.set(it.key, it);
          });
        updateFooter();
      };
      $("stOrphanBody").querySelectorAll(".ock").forEach(b =>
        b.addEventListener("change", syncRecycle));
      $("stOrphanAll").addEventListener("click", () => {
        $("stOrphanBody").querySelectorAll(".ock").forEach(b => { b.checked = true; });
        syncRecycle();
      });
      $("stOrphanNone").addEventListener("click", () => {
        $("stOrphanBody").querySelectorAll(".ock").forEach(b => { b.checked = false; });
        syncRecycle();
      });
      syncRecycle();   // 残留行默认勾选：直接反映到主清理按钮
    } else {
      $("stOrphanPanel").style.display = "none";
      if (recycleSel.size) { recycleSel.clear(); updateFooter(); }
      stOrphanOpen = false;   // 回收建议清空后复位折叠态，下次出现仍从折叠开始
      try { localStorage.setItem(ORPHAN_OPEN_KEY, "0"); } catch (_) {}
    }
  }

  // ---- Epic / GOG 游戏库（有才显示，与 Steam 库纵向排列）----
  renderOtherPlatforms();

  // 统一挂「打开目录」事件
  $("steamView").querySelectorAll("[data-reveal]").forEach(b =>
    b.addEventListener("click", async e => {
      e.stopPropagation();
      await revealPath(b.dataset.reveal);
    }));
}

{
  const toggleOrphanPanel = () => {
    stOrphanOpen = !stOrphanOpen;
    $("stOrphanBody").style.display = stOrphanOpen ? "" : "none";
    const chev = $("stOrphanToggle").querySelector(".ochev");
    if (chev) chev.textContent = stOrphanOpen ? "▾" : "▸";
    try { localStorage.setItem(ORPHAN_OPEN_KEY, stOrphanOpen ? "1" : "0"); }
    catch (_) {}
  };
  $("stOrphanToggle").addEventListener("click", toggleOrphanPanel);
  $("stOrphanToggle").addEventListener("keydown", e => {
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      toggleOrphanPanel();
    }
  });
}

/** Epic / GOG 区块：有游戏才显示对应面板；每行给平台徽章、体积与详情弹窗。 */
function renderOtherPlatforms() {
  const plats = [
    ["epic", "epicPanel", "epicGames", "epicHint", t("st.epicTitle","Epic 游戏"), t("st.epicSource","Epic 启动器的 .item 清单")],
    ["gog", "gogPanel", "gogGames", "gogHint", t("st.gogTitle","GOG 游戏"), t("st.gogSource","GOG 注册表")],
  ];
  for (const [key, panelId, listId, hintId, label, source] of plats) {
    const panel = $(panelId);
    if (!panel) continue;
    const games = ((GAMES && GAMES.games) || []).filter(g => g.platform === key);
    const meta = (GAMES && GAMES.platforms && GAMES.platforms[key]) || {};
    if (!games.length && !(meta.orphan_count > 0)) { panel.style.display = "none"; continue; }
    panel.style.display = "";
    if (!games.length) { $(hintId).textContent = t("st.zeroGames","0 个游戏"); $(listId).innerHTML = ""; }
    else {
      const total = games.reduce((acc, g) => acc + (g.size || 0), 0);
      $(hintId).textContent = `${games.length} ${t("st.gamesSuffix","个游戏")} · ${fmt(total)}`;
      $(listId).innerHTML = games.map(g => `
        <div class="vrow" data-gpath="${esc(g.path)}">
          <div class="vtop">
            <img class="gcover" alt="" loading="lazy" style="opacity:.9"
                 src="${API}/__oc__/cover-placeholder">
            <span class="fname">${esc(g.display_name || g.name)}<span class="vbadge ${g.cleanable ? "clean" : "keep"}">${t("st.gameBody","游戏本体")} · ${g.cleanable ? t("badge.clean","可清理") : t("badge.keep","建议保留")}</span></span>
            <span class="fsize">${esc(g.size_h)}${g.exists ? `<span class="ract"><button class="tiny ghost" data-reveal="${esc(g.path)}">${t("part.open","打开")}</button></span>` : ""}</span>
          </div>
          <div class="vtop" style="margin:4px 0 0">
            <span class="vcat">${t("st.platRecSizeAt","{label} · 位于 {v}").replace("{label}", esc(label)).replace("{v}", esc(g.library || ""))}${
              g.exists ? "" : ` · <span class="stale">${t("st.missing","目录不存在")}</span>`}</span>
          </div>
        </div>`).join("");
      $(listId).querySelectorAll(".vrow").forEach(el => el.addEventListener("click", ev => {
        if (ev.target.closest("[data-reveal]")) return;
        const g = games.find(x => x.path === el.dataset.gpath);
        if (!g) return;
        showDetail({
          ...g, type: "dir", title: t("st.platDetailTitle","{label}（读自{src}）").replace("{label}", label).replace("{src}", source),
          confidence_label: t("st.platConfidence","高（{label}自己的记录）").replace("{label}", label),
          game_body: (g.exists && g.cleanable) ? g.platform : "",
          impact: t("st.platImpact","清单/注册表记录体积 {v}。").replace("{v}", g.size_h),
        });
      }));
    }
    // Epic/GOG 的残留目录不再在此渲染：2026-10-29 起统一聚合到模块顶部
    // 的「残留与清理建议」折叠面板（残留中心），跨平台勾选批量删。
  }
}

/* ============ 自定义游戏库（游戏占用概览）：名称 + 目录，只读展示 ============ */
let CGLIBS = null;

async function loadCustomLibs(force) {
  if (CGLIBS && CGLIBS.libs && !force) return CGLIBS;
  try {
    CGLIBS = await apiJSON(`${API}/__oc__/game-libs`);
  } catch (e) {
    CGLIBS = { libs: [], error: String(e) };
  }
  renderCustomLibs();
  return CGLIBS;
}

function renderCustomLibs() {
  const box = $("cgList");
  if (!box) return;
  const libs = (CGLIBS && CGLIBS.libs) || [];
  if (!libs.length) {
    box.innerHTML = `<div class="empty" style="margin:0">${
      t("cg.empty", "还没有自定义条目。把 Steam / Epic 之外的库（网盘盘符、移动硬盘、自制合集）加进来，占用一并看。")}</div>`;
    return;
  }
  box.innerHTML = libs.map((g, i) => `
    <div class="cgrow" data-i="${i}" style="padding:8px 0;border-bottom:1px solid var(--line)">
      <div class="vtop">
        <span class="fname">${esc(g.name)}${g.partial
          ? ` <span class="vbadge unk" title="${t("cg.approxTitle","目录太大没数完，这是下限")}">${t("cg.approx","约")}</span>` : ""}</span>
        ${g.error ? `<span class="vbadge unk">${t("cg.readFail","读取失败")}</span>` : ""}
        ${(g.children || []).length ? `<button class="tiny ghost cgkids" data-i="${i}">${t("cg.kids","子项")} ▾</button>` : ""}
        <button class="tiny ghost cgdel" data-i="${i}">${t("cg.del","移除")}</button>
        <span class="fsize">${esc(g.size_h || "0 B")}</span>
      </div>
      <div style="color:var(--dim2);font-size:11.5px;overflow-wrap:anywhere">${esc(g.path)}</div>
      <div class="cgkids" data-box="${i}" style="display:none;margin-top:6px"></div>
    </div>`).join("");
  box.querySelectorAll(".cgdel").forEach(b => b.addEventListener("click", async () => {
    const g = libs[parseInt(b.dataset.i, 10)];
    if (!g) return;
    if (!(await uiConfirm(t("cg.delConfirm", "从概览移除「{n}」？磁盘内容不受影响。").replace("{n}", g.name)))) return;
    const r = await apiJSON(`${API}/__oc__/game-libs`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ op: "remove", path: g.path }),
    });
    if (r.error) { toast(t("cg.fail", "操作失败：") + r.error); return; }
    CGLIBS = r; renderCustomLibs();
  }));
  box.querySelectorAll("button.cgkids").forEach(b => b.addEventListener("click", () => {
    const i = parseInt(b.dataset.i, 10);
    const g = libs[i];
    const b2 = box.querySelector(`.cgkids[data-box="${i}"]`);
    if (!g || !b2) return;
    const open = b2.style.display !== "none";
    b2.style.display = open ? "none" : "";
    b.textContent = t("cg.kids", "子项") + (open ? " ▾" : " ▴");
    if (open) return;
    b2.innerHTML = (g.children || []).map(c => `
      <div style="display:flex;justify-content:space-between;gap:10px;
                  padding:3px 0 3px 14px;font-size:12px">
        <span style="overflow-wrap:anywhere">${esc(c.name)}${c.approx
          ? ` <span style="color:var(--dim2)">${t("cg.sizeUnknown","未测")}</span>` : ""}</span>
        <span style="white-space:nowrap;color:var(--dim2)">${c.approx ? "" : esc(fmt(c.size))}</span>
      </div>`).join("") || `<div class="empty" style="margin:0">${t("cg.noKids","没有扫到子项")}</div>`;
  }));
}

async function addCustomLib() {
  const nameEl = $("cgName"), pathEl = $("cgPath");
  const name = (nameEl.value || "").trim(), path = (pathEl.value || "").trim();
  if (!name || !path) {
    toast(t("cg.needBoth", "名称和目录都要填"));
    return;
  }
  const btn = $("cgAdd");
  btn.disabled = true;
  try {
    const r = await apiJSON(`${API}/__oc__/game-libs`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ op: "add", name, path }),
    });
    if (r.error) { toast(t("cg.fail", "操作失败：") + r.error); return; }
    CGLIBS = r; renderCustomLibs();
    nameEl.value = ""; pathEl.value = "";
    toast(t("cg.added", "已添加：") + name);
  } finally {
    btn.disabled = false;
  }
}

/* ==================== 定时与历史 ==================== */
function renderSchedule() {
  const s = STATE.schedule || {};
  $("schEnabled").checked = !!s.enabled;
  $("schHours").value = s.interval_hours || 24;
  if (s.preset) $("schPreset").value = s.preset;
  if (s.drive) $("schDrive").value = s.drive;
  const info = $("schInfo");
  if (!s.enabled) { info.textContent = t("sch.off","未启用。启用后需保持本服务窗口开启才会执行。"); return; }
  const next = s.next_run ? new Date(s.next_run * 1000).toLocaleString() : "—";
  const last = s.last_run ? new Date(s.last_run * 1000).toLocaleString() : t("sch.never","从未");
  info.innerHTML = `${t("sch.next","下次：")}${esc(next)}<br>${t("sch.last","上次：")}${esc(last)}`;
}

let _histFilter = "";
$("histSearch").addEventListener("input", e => {
  _histFilter = e.target.value.trim().toLowerCase();
  renderHistory();
});
$("btnReceipts").addEventListener("click", openReceiptsArchive);
async function openReceiptsArchive() {
  $("modal").innerHTML = `<h2>${t("rcp.title", "清理回执档案")}</h2>
    <div class="mbody">
      <div style="display:flex;gap:6px;margin-bottom:10px">
        <input type="text" id="rcpQ" placeholder="${esc(t("rcp.ph", "按路径 / 目录名 / 触发方式搜索回执…"))}" style="flex:1;min-width:0">
        <button class="tiny" id="rcpGo">${t("rcp.search", "搜索")}</button>
      </div>
      <div style="display:flex;gap:8px;flex-wrap:wrap;margin-bottom:12px">
        <button class="tiny" id="rcpMove">${t("rcp.move", "查看搬家记录与迁回")}</button>
        <button class="tiny" id="rcpUndo">${t("rcp.undo", "查看下载整理与撤销")}</button>
      </div>
      <div id="rcpList"><div class="empty"><span class="spin"></span> ${t("rcp.loading", "正在加载回执档案…")}</div></div>
      <div style="text-align:right;padding-top:10px">
        <button class="tiny" id="rcpClose">${t("cc.close", "关闭")}</button>
      </div>
    </div>`;
  $("mask").classList.add("on");
  $("rcpClose").addEventListener("click", closeModal);
  for (const [id, tool] of [["rcpMove", "jm"], ["rcpUndo", "dl"]]) {
    $(id).addEventListener("click", () => {
      closeModal();
      openAnalysis(tool);
    });
  }
  const loadList = async () => {
    const q = ($("rcpQ") ? $("rcpQ").value : "").trim();
    const box = $("rcpList");
    if (!box) return;
    const r = await apiJSON(`${API}/__oc__/receipts?q=${encodeURIComponent(q)}&limit=60`)
      .catch(e => ({ error: String(e) }));
    if (!box.isConnected) return;
    if (r.error) { box.innerHTML = `<div class="empty">${esc(r.error)}</div>`; return; }
    const rows = r.receipts || [];
    if (!rows.length) {
      box.innerHTML = `<div class="empty">${t("rcp.empty", "没有找到匹配的清理回执")}</div>`;
      return;
    }
    box.innerHTML = rows.map(x => `
      <div class="logrow">
        <div class="t" style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
          <b>${esc(x.time || x.name)}</b>
          <span>${esc(x.trigger || "")}</span>
          <span class="freed">${esc(x.freed_h || "0 B")}</span>
          <span class="hint">${t("rcp.items", "{n} 项").replace("{n}", x.targets || 0)}</span>
          <button class="tiny ghost rcpView" data-n="${esc(x.name)}" style="margin-left:auto">${t("rcp.detail", "查看明细")}</button>
        </div>
        <div class="d rcpDet" style="display:none"></div>
      </div>`).join("");
    box.querySelectorAll(".rcpView").forEach(btn => {
      btn.addEventListener("click", async () => {
        const det = btn.closest(".logrow").querySelector(".rcpDet");
        if (!det) return;
        if (det.dataset.loaded === "1") {
          det.style.display = det.style.display === "none" ? "" : "none";
          return;
        }
        det.style.display = "";
        det.innerHTML = `<span class="hint">${t("rcp.loading", "正在加载回执档案…")}</span>`;
        const rr = await apiJSON(`${API}/__oc__/receipt?name=${encodeURIComponent(btn.dataset.n)}`)
          .catch(e => ({ error: String(e) }));
        if (rr.error || !rr.receipt) {
          det.innerHTML = `<span style="color:var(--danger-fg)">${esc(rr.error || t("up.fail", "检查失败"))}</span>`;
          return;
        }
        det.dataset.loaded = "1";
        const items = rr.receipt.results || [];
        det.innerHTML = items.length ? items.map(it => `
          <div style="padding:3px 0;border-top:1px solid var(--line);word-break:break-all">
            <b>${esc(it.label || it.id || "")}</b>
            <span class="hint"> · ${esc(it.path || "")}</span>
            <span class="freed" style="margin-left:6px">${it.trashed ? t("rcp.trashed", "→ 回收站") : esc(fmt(it.freed || 0))}</span>
            ${it.error ? `<span style="color:var(--danger-fg);margin-left:6px">${esc(it.error)}</span>` : ""}
          </div>`).join("") : `<span class="hint">${t("rcp.noItems", "无明细记录")}</span>`;
      });
    });
  };
  $("rcpGo").addEventListener("click", loadList);
  $("rcpQ").addEventListener("keydown", e => { if (e.key === "Enter") loadList(); });
  loadList();
}
function renderHistory() {
  _CLEAN_CACHE = null;
  const hist = STATE.history || [];
  if (!hist.length) { $("history").innerHTML = `<div class="empty">${t("hist.none","暂无记录")}</div>`; return; }
  // 二轮审计方向 1：按目录名 / 时间 / 触发方式过滤（回答「上周删没删过某文件夹」）
  const kw = _histFilter;
  const shown = kw ? hist.filter(h =>
    (h.time || "").toLowerCase().includes(kw)
    || (h.trigger || "").toLowerCase().includes(kw)
    || (h.results || []).some(r =>
        (r.label || "").toLowerCase().includes(kw)
        || (r.path || "").toLowerCase().includes(kw))) : hist;
  if (!shown.length) {
    $("history").innerHTML = `<div class="empty">${t("hist.searchNone", "没有匹配「{kw}」的清理记录").replace("{kw}", esc(kw))}</div>`;
    return;
  }
  $("history").innerHTML = shown.map(h => {
    const names = (h.results || []).filter(r => r.freed > 0)
      .map(r => String(r.label || "").replace(/^游戏[：:]\s*/, "")).filter(Boolean);
    const fails = (h.results || []).filter(r => r.failed > 0)
      .map(r => t("hist.lockedN","{label}（{n} 项被占用）").replace("{label}", r.label).replace("{n}", r.failed));
    const titleMain = names.length ? names.join("、") : (h.trigger || t("hist.nothing","没有可清理的内容"));
    const shortTime = String(h.time || "").slice(5, 16); // MM-DD HH:MM
    const fullTip = `${h.time || ""}${h.trigger ? " · " + h.trigger : ""}\n${titleMain}`
      + (fails.length ? `\n${t("hist.skipped","跳过：")}${fails.join("、")}` : "");
    return `<div class="logrow logrow-one" title="${esc(fullTip)}">
      <span class="lr-main" data-d="${esc(h.time)}">
        <span class="lr-name">${esc(titleMain)}</span>
        <span class="lr-time">${esc(shortTime)}</span>
      </span>
      <span class="lr-freed">${esc(h.freed_h || fmt(h.freed))}</span>
      <span class="lr-acts">
        <button type="button" class="rcpt-btn rcpt" data-d="${esc(h.time)}"
           title="${t("hist.detailTitle","逐项查看这次清理删了什么")}">${t("hist.detailBtn","明细")}</button>
        <button type="button" class="rcpt-btn rcpt" data-t="${esc(h.time)}"
           title="${t("hist.receipt","导出本次清理的逐项回执（JSON）")}">${t("hist.receiptBtn","回执")}</button>
      </span>
    </div>`;
  }).join("");
  [...document.querySelectorAll("#history .lr-main, #history .rcpt")].forEach(el =>
    el.addEventListener("click", () =>
      el.dataset.d ? openHistoryDetail(el.dataset.d) : exportReceipt(el.dataset.t)));
}

/* 二轮审计方向 1：清理记录明细弹窗 —— 逐项可读表格，回答「到底删没删某个文件夹」 */
let _modalSeq = 0;
async function openHistoryDetail(timeStr) {
  const mSeq = ++_modalSeq;
  $("modal").innerHTML = `<h2>${t("hist.detailTitle2", "清理明细")}</h2>
    <div class="mbody"><div class="empty"><span class="spin"></span>${t("hist.loading","正在加载清理明细…")}</div></div>`;
  $("mask").classList.add("on");
  let e;
  try {
    const hist = await apiJSON(`${API}/__oc__/history`);
    e = (Array.isArray(hist) ? hist : []).find(x => x.time === timeStr);
  } catch (err) { e = { error: String(err) }; }
  if (mSeq !== _modalSeq || !$("mask").classList.contains("on")) return;
  const rows = (e && e.results || []);
  const tr = v => v ? `<span style="color:var(--ok-fg)">${t("hist.toTrash", "回收站")}</span>` : "";
  $("modal").innerHTML = `<h2>${t("hist.detailTitle2", "清理明细")}
      <span class="hint">${esc(timeStr)} · ${t("hist.freed","释放 {v}").replace("{v}", esc(e && e.freed_h || ""))}</span></h2>
    <div class="mbody">${rows.length ? rows.map(r => `
      <div class="logrow">
        <div class="t"><b>${esc(r.label || "")}</b>
          <span class="freed">${r.freed > 0 ? fmt(r.freed) : ""}</span>
          ${r.trashed ? tr(1) : ""}
          ${r.trashed && r.path ? `<button type="button" class="rcpt-btn rcpt hd-rest"
             data-p="${esc(r.path)}">${t("hist.restore", "↩ 从回收站还原")}</button>` : ""}</div>
        <div class="d" style="word-break:break-all">${esc(r.path || "")}</div>
        ${r.error ? `<div class="d failed">${esc(r.error)}</div>` : ""}
        ${(r.skipped || []).length ? `<div class="d failed">${t("hist.skipped","跳过：")}${esc((r.skipped || []).join("、"))}</div>` : ""}
      </div>`).join("")
      : `<div class="empty">${t("hist.receiptNone", "找不到这条记录的完整数据")}</div>`}
    <div style="display:flex;justify-content:flex-end;gap:8px;padding-top:10px">
      ${e && !e.error ? `<button class="tiny ghost" id="hdExport">${t("hist.receiptBtn", "回执")}</button>` : ""}
      <button class="tiny" id="hdClose">${t("cc.close", "关闭")}</button></div></div>`;
  $("hdClose").addEventListener("click", closeModal);
  const expBtn = $("hdExport");
  if (expBtn) expBtn.addEventListener("click", () => exportReceipt(timeStr));
  [...document.querySelectorAll("#modal .hd-rest")].forEach(a =>
    a.addEventListener("click", async () => {
      a.disabled = true;
      try {
        const rr = await apiJSON(`${API}/__oc__/recycle-restore`, {
          method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ paths: [a.dataset.p] }) });
        const r0 = (rr.results || [])[0] || {};
        toast(r0.ok ? t("hist.restored", "已还原到原位")
                    : (r0.error || t("hist.restoreFail", "还原失败")));
        if (r0.ok) openHistoryDetail(timeStr);
        else a.disabled = false;
      } catch (err) {
        a.disabled = false;
        toast(t("hist.restoreFail", "还原失败") + "：" + err.message);
      }
    }));
}

/* 导出清理回执：从服务端取完整记录（界面只带最近 10 条），前端生成 JSON 文件 */
async function exportReceipt(timeStr) {
  try {
    const hist = await apiJSON(`${API}/__oc__/history`);
    const e = (Array.isArray(hist) ? hist : []).find(x => x.time === timeStr);
    if (!e) { toast(t("hist.receiptNone", "找不到这条记录的完整数据")); return; }
    const blob = new Blob([JSON.stringify(e, null, 2)], { type: "application/json" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = "O-Cleaner-receipt-" + timeStr.replace(/[^0-9]/g, "").slice(0, 14) + ".json";
    a.click();
    URL.revokeObjectURL(a.href);
  } catch (e) {
    toast(t("hist.receiptNone", "找不到这条记录的完整数据"));
  }
}

/* ==================== 确认与执行 ==================== */
function confirmDialog() {
  // 只处理 SCAN 里有体积信息的 id；不在 SCAN 的 id（如自动发现项）应早已
  // 走按路径勾选，这里兜底跳过，绝不让 i.size 抛异常把整个弹窗炸掉。
  const rows = [...selected].filter(id => SCAN[id]).map(id => {
    const tg = STATE.targets.find(x => x.id === id), i = SCAN[id];
    const subs = subSel[id];
    let size = i.size, files = i.files, note = "";
    if (i.items?.length) {
      const chosen = i.items.filter(x => subs && subs[x.path]);
      if (chosen.length) {
        size = chosen.reduce((a, x) => a + x.size, 0);
        files = chosen.length; note = t("cc.selectedOnly","仅删勾选的 {n} 项").replace("{n}", chosen.length);
      } else note = t("cc.emptyAll","清空整个回收站");
    }
    return { id, label: (tg && tg.label) || id, risk: (tg && tg.risk) || "中",
             size, files, note,
             path: (tg && tg.path) || "", admin: !!(tg && tg.needs_admin) };
  });
  // 占用排行里按路径勾选的行：体积取树节点，最终以服务端重新识别为准。
  // 建议保留 / 未识别行也可勾选（2026-10-13），如实标注并集中警告。
  const nodes = FS?.nodes || [];
  for (const p of selPaths) {
    const n = nodes.find(x => x.path === p);
    const isDup = _dupSelPaths.has(p);
    const isBf = _bfSelPaths.has(p);
    rows.push({ id: "path:" + p,
                label: (isDup || isBf) ? (p.split(/[\\/]/).pop() || p) : (n && n.name) || p,
                risk: (n && n.risk) || "中",
                size: isDup ? (_dupSizes.get(p) || 0)
                  : isBf ? (_bfSizes.get(p) || 0) : ((n && n.size) || 0),
                files: 0,
                note: isDup
                  ? t("cc.dupNote", "重复文件副本（全量 SHA-256 已证实与保留基准一致）")
                  : isBf
                    ? t("cc.bfNote", "大文件排行勾选：文件级清理，走回收站可还原")
                  : (n && !n.cleanable)
                    ? t("cc.nonCleanNote","非工具推荐项（建议保留/未识别）：你已明确勾选，服务端将按系统目录保护执行")
                    : t("cc.pathNote","清空目录内容（服务端会重新识别校验）"),
                path: p, admin: false,
                nonClean: isDup || isBf || !!(n && !n.cleanable) });
  }
  // 回收建议面板的勾选项：与常规清理同一个确认弹窗、同一次执行。
  // 整目录删除（逐个走 clean-game 的服务端二次校验），不进回收站。
  for (const o of recycleSel.values()) {
    rows.push({ id: "recycle:" + o.key,
                label: o.display_name || o.name || o.path || "",
                risk: "高", size: o.size || 0, files: 0,
                note: o.key.startsWith("g:")
                  ? t("cc.recycleSugg","回收建议：很久没玩的游戏本体，整目录删除")
                  : t("cc.recycleOrphan","卸载残留目录，整目录删除"),
                path: o.path || "", admin: false });
  }
  rows.sort((a, b) => b.size - a.size);
  cleanRows = rows;

  const total = rows.reduce((a, r) => a + r.size, 0);
  const isHighRisk = r => r === "高" || r === "High";
  // recycle:（游戏回收项）整目录删除、不支持进回收站，与 recycle-bin 一样排除
  const trashable = rows.some(r => isHighRisk(r.risk)
    && !r.id.startsWith("recycle-bin") && !r.id.startsWith("recycle:"));
  const admin = rows.filter(r => r.admin);
  const nonClean = rows.filter(r => r.nonClean);
  hasNonCleanSel = nonClean.length > 0;

  $("modal").innerHTML = `
    <h2>${t("cc.title","确认清理 —— {drive}: 盘 · 执行后无法恢复").replace("{drive}", esc(drive))}</h2>
    <div class="mbody">
      ${trashable ? `<label style="display:flex;gap:8px;align-items:center;margin:10px 0;font-size:13.5px;cursor:pointer">
        <input type="checkbox" id="mTrash" checked>
        ${t("cc.trashOpt","删进回收站（可恢复；清空回收站后才真正释放空间，本次统计不含这部分）")}
      </label>` : ""}
      ${admin.length && !STATE.is_admin ? `<div class="hint" style="margin:6px 0 10px">${t("cc.adminNote","以下项需要管理员权限，当前普通权限会失败：")}
        ${esc(admin.map(r => r.label).join("、"))}</div>` : ""}
      <table>
        <thead><tr><th>${t("cc.thItem","清理项")}</th><th>${t("cc.thPath","路径")}</th><th class="n">${t("cc.thSize","大小")}</th><th class="n">${t("cc.thFiles","文件数")}</th></tr></thead>
        <tbody>${rows.map((r, ri) => `<tr data-ri="${ri}">
          <td>${esc(r.label)}
            ${r.note ? `<div style="color:var(--dim2);font-size:11.5px">${esc(r.note)}</div>` : ""}</td>
          <td class="mono" style="color:var(--dim2);font-size:11.5px">${esc(r.path)}</td>
          <td class="n">${fmt(r.size)}</td><td class="n">${r.files.toLocaleString()}</td>
        </tr>`).join("")}</tbody>
      </table>
      <div class="bar2" id="pbar"><i></i></div>
      <div id="plog" style="color:var(--dim);font-size:12px;margin-top:8px">
        ${t("cc.progressing","正在按清单执行删除，被占用的文件会自动跳过。")}</div>
    </div>
    <div class="mfoot">
      <div class="left">${t("cc.total","共 {n} 项，预计释放").replace("{n}", rows.length)}
        <b style="color:var(--ok)">${fmt(total)}</b></div>
      <button id="mCancel" class="ghost">${t("cc.cancel","取消")}</button>
      <button id="mGo" class="go">${t("cc.go","确认删除")}</button>
    </div>`;
  $("mask").classList.add("on");
  $("mCancel").addEventListener("click", closeModal);
  $("mGo").addEventListener("click", doClean);
}

// P3-3 焦点管理 v2（二轮审计 3.1：修三处边界问题）：
// ① 开窗自动聚焦「安全按钮」（取消/关闭类优先），杜绝回车误触删除；
// ② 弹窗内二次切换视图（详情→确认清理等）时 mask 的 class 不变、
//    class 观察器不触发 → 追加 #modal childList 观察器补触发；
// ③ 关闭时把焦点还给打开弹窗前的触发元素（键盘用户 Esc 关窗不丢焦点）；
// ④ Tab 循环只在边界拦截，弹窗内部的原生移动不干预。
let _lastModalTrigger = null;
function _focusSafeModalControl() {
  if (!$("mask").classList.contains("on")) return;
  const modal = $("modal");
  const safe = modal.querySelector(
    "#mCancel, #dgCancel, #dClose, #dClose2, #mDone, #ovCancel, "
    + "#grpClose, #bfClose, #dupClose, #dlClose");
  if (safe && !safe.disabled) {
    if (safe.id === "mDone" && $("chkPurgeBin")?.checked) {
      $("chkPurgeBin").focus();
      return;
    }
    safe.focus();
    return;
  }
  const f = modal.querySelector(
    "input[type=text], textarea, select, button:not(.go):not(.res-err)");
  if (f) f.focus();
}
function closeModal() {
  ++_modalSeq;
  $("mask").classList.remove("on");
  if (_lastModalTrigger && typeof _lastModalTrigger.focus === "function") {
    try { _lastModalTrigger.focus(); } catch (_) {}
  }
  _lastModalTrigger = null;
}
new MutationObserver(() => {
  if ($("mask").classList.contains("on")) {
    if (!_lastModalTrigger || $("modal").contains(_lastModalTrigger)) {
      _lastModalTrigger = document.activeElement;
    }
    _focusSafeModalControl();
  }
}).observe($("mask"), { attributes: true, attributeFilter: ["class"] });
// 弹窗已开时就地替换内容（mask class 不变）：靠这个观察器补聚焦
new MutationObserver(() => {
  if ($("mask").classList.contains("on")) _focusSafeModalControl();
}).observe($("modal"), { childList: true });
document.addEventListener("keydown", e => {
  if (e.key !== "Tab" || !$("mask").classList.contains("on") || $("dlgMask")?.classList.contains("on")) return;
  const f = [...$("modal").querySelectorAll("button, [href], input, select, textarea")]
    .filter(x => !x.disabled && x.offsetParent !== null);
  if (!f.length) return;
  const first = f[0], last = f[f.length - 1];
  const cur = document.activeElement;
  // 只在「边界」拦截：首元素 shift+Tab → 跳到末元素；末元素 Tab → 跳回首
  // 元素；焦点逃出弹窗 → 拉回。弹窗内部的原生 Tab 移动不干预。
  if (e.shiftKey && (cur === first || !$("modal").contains(cur))) {
    last.focus();
    e.preventDefault();
  } else if (!e.shiftKey
             && (cur === last || !$("modal").contains(cur))) {
    first.focus();
    e.preventDefault();
  }
});

/* ==================== 自定义聚合组 ==================== */
async function fsGroupOp(op, body) {
  const r = await apiJSON(`${API}/__oc__/fsgroups`, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ op, ...body }),
  });
  // 后端的 400/404 也是 200 JSON 体：不在这里抛错的话，调用方会把失败
  // 当成功处理（比如把列表项删掉、关掉弹窗），界面与落盘数据脱节。
  if (r && r.error) throw new Error(r.error);
  if (r.groups) STATE.fs_groups = r.groups;
  return r;
}
function _syncGroupState(gid, opts = {}) {
  const suf = "\\__cgrp_" + String(gid || "").toLowerCase();
  if (FS && FS.hiddenKids) {
    for (const k of Object.keys(FS.hiddenKids)) {
      if (!k.endsWith(suf)) continue;
      if (opts.del) {
        delete FS.hiddenKids[k];
      } else if (opts.removePath) {
        const rk = normKey(opts.removePath);
        FS.hiddenKids[k] = (FS.hiddenKids[k] || []).filter(m => normKey(m.path) !== rk);
        if (!FS.hiddenKids[k].length) delete FS.hiddenKids[k];
      }
    }
  }
  for (let i = fsStack.length - 1; i >= 0; i--) {
    if (!normKey(fsStack[i].path).endsWith(suf)) continue;
    if (opts.del || (opts.removePath && !(FS && FS.hiddenKids && FS.hiddenKids[normKey(fsStack[i].path)]))) {
      fsStack = fsStack.slice(0, i);
    } else if (opts.rename) {
      fsStack[i].name = opts.rename;
    }
  }
  if (FS && view === "full") {
    renderOverview();
    renderChart();
  }
}
function openGroupDialog(node) {
  if (node.custom_group) return openGroupMgrDialog(node);
  const nk = normKey(node.path);
  const inG = (STATE.fs_groups || []).filter(g => g.paths.includes(nk));
  const other = (STATE.fs_groups || []).filter(g => !g.paths.includes(nk));
  $("modal").innerHTML = `
    <h2>${t("grp.dlgTitle","把「{v}」归入聚合组").replace("{v}", esc(node.name))}</h2>
    <div class="mbody">
      ${inG.length ? `<p class="hint">${t("grp.alreadyIn","已在以下聚合组：")}</p><ul class="grouplist">${
        inG.map(g => `<li>${esc(g.name)} <button class="tiny ghost" data-out="${esc(g.id)}">${t("grp.remove","移出")}</button></li>`).join("")}</ul>` : ""}
      ${other.length ? `<p class="hint">${t("grp.canJoin","可加入：")}</p><ul class="grouplist">${
        other.map(g => `<li>${esc(g.name)} <button class="tiny ghost" data-in="${esc(g.id)}">${t("grp.join","加入")}</button></li>`).join("")}</ul>` : ""}
      <div class="field" style="margin-top:12px">
        <input id="grpNewName" placeholder="${t("grp.newNamePh","新聚合组名称，如：游戏")}" style="flex:1">
        <button id="grpNewGo" class="go">${t("grp.create","新建并归入")}</button>
      </div>
    </div>
    <div class="mfoot">
      <button id="grpClose" class="ghost">${t("grp.close","关闭")}</button>
    </div>`;
  $("mask").classList.add("on");
  $("grpClose").addEventListener("click", () => { closeModal(); if (FS && view === "full") { renderOverview(); renderChart(); } });
  $("modal").querySelectorAll("[data-in]").forEach(b => b.addEventListener("click", async () => {
    try {
      await fsGroupOp("add", { id: b.dataset.in, paths: [node.path] });
      renderFsGroups(); _syncGroupState(b.dataset.in); openGroupDialog(node);
    } catch (e) { toast(t("grp.fail","操作失败：") + (e && e.message || String(e))); }
  }));
  $("modal").querySelectorAll("[data-out]").forEach(b => b.addEventListener("click", async () => {
    try {
      await fsGroupOp("remove", { id: b.dataset.out, paths: [node.path] });
      renderFsGroups(); _syncGroupState(b.dataset.out, { removePath: node.path }); openGroupDialog(node);
    } catch (e) { toast(t("grp.fail","操作失败：") + (e && e.message || String(e))); }
  }));
  $("grpNewGo").addEventListener("click", async () => {
    const name = $("grpNewName").value.trim();
    if (!name) return;
    try {
      await fsGroupOp("add", { name, paths: [node.path] });
      renderFsGroups(); closeModal();
      if (FS && view === "full") { renderOverview(); renderChart(); }
    } catch (e) { toast(t("grp.fail","操作失败：") + (e && e.message || String(e))); }
  });
}
function openGroupMgrDialog(node) {
  const members = (FS.hiddenKids || {})[normKey(node.path)] || [];
  const g = (STATE.fs_groups || []).find(x => x.id === node.gid) || {};
  $("modal").innerHTML = `
    <h2>${t("grp.mgrTitle","管理聚合组「{v}」").replace("{v}", esc(g.name || node.name))}</h2>
    <div class="mbody">
      <div class="field" style="margin:8px 0">
        <input id="grpRename" value="${esc(g.name || "")}" style="flex:1">
        <button id="grpRenameGo" class="go">${t("grp.rename","改名")}</button>
      </div>
      <p class="hint">${t("grp.members","成员（{n}）：").replace("{n}", members.length)}</p>
      <ul class="grouplist">${members.map(m =>
        `<li>${esc(m.name)} <button class="tiny ghost" data-out="${esc(m.path)}">${t("grp.remove","移出")}</button></li>`).join("")
        || `<li class="hint">${t("grp.noMembers","（无成员）")}</li>`}</ul>
    </div>
    <div class="mfoot">
      <button id="grpDel" class="ghost res-err left">${t("grp.delete","删除聚合组")}</button>
      <button id="grpClose" class="ghost">${t("grp.close","关闭")}</button>
    </div>`;
  $("mask").classList.add("on");
  $("grpClose").addEventListener("click", () => { closeModal(); if (FS && view === "full") { renderOverview(); renderChart(); } });
  $("grpRenameGo").addEventListener("click", async () => {
    const name = $("grpRename").value.trim();
    if (!name) return;
    try {
      await fsGroupOp("rename", { id: node.gid, name });
      const h2 = $("modal").querySelector("h2");
      if (h2) h2.textContent = t("grp.mgrTitle","管理聚合组「{v}」").replace("{v}", name);
      renderFsGroups(); _syncGroupState(node.gid, { rename: name });
      toast(t("grp.renamed", "聚合组已重命名"));
    }
    catch (e) { toast(t("grp.fail","操作失败：") + (e && e.message || String(e))); }
  });
  $("modal").querySelectorAll("[data-out]").forEach(b => b.addEventListener("click", async () => {
    try {
      await fsGroupOp("remove", { id: node.gid, paths: [b.dataset.out] });
      renderFsGroups(); closeModal(); _syncGroupState(node.gid, { removePath: b.dataset.out });
    } catch (e) { toast(t("grp.fail","操作失败：") + (e && e.message || String(e))); }
  }));
  $("grpDel").addEventListener("click", async () => {
    try {
      await fsGroupOp("delete", { id: node.gid });
      renderFsGroups(); closeModal(); _syncGroupState(node.gid, { del: true });
      toast(t("grp.deleted", "已删除聚合组"));
    } catch (e) { toast(t("grp.fail","操作失败：") + (e && e.message || String(e))); }
  });
}

async function doClean() {
  busy = true;
  if ($("mGo")) { $("mGo").disabled = true; $("mGo").innerHTML = `<span class="spin"></span>${t("cc.cleaning","清理中")}`; }
  if ($("mCancel")) $("mCancel").disabled = true;
  const only = {};
  for (const [id, map] of Object.entries(subSel)) {
    const list = Object.entries(map).filter(([, v]) => v).map(([k]) => k);
    if (list.length) only[id] = list;
  }
  const t0 = Date.now();
  const trashBox = document.getElementById("mTrash");
  const fileOnlySel = [...selPaths].filter(p0 => _bfSelPaths.has(p0) || _dupSelPaths.has(p0));
  const dirSel = [...selPaths].filter(p0 => !_bfSelPaths.has(p0) && !_dupSelPaths.has(p0));
  let fileDelRes = null;
  if (fileOnlySel.length) {
    try {
      const br = await apiJSON(`${API}/__oc__/delete-paths`, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ paths: fileOnlySel }) });
      fileDelRes = br;
      if (br.error) toast(br.error);
      else toast(t("bf.done", "已移入回收站 {n}/{total} 个大文件")
        .replace("{n}", br.done).replace("{total}", br.total));
    } catch (e0) {
      fileDelRes = { error: String(e0), results: [] };
      toast(String(e0));
    }
  }
  _lastCleanReq = { ids: [...selected], paths: dirSel,
    only_paths: only, allow_non_cleanable: !!hasNonCleanSel,
    allow_user_data: dirSel.length > 0 || !!hasNonCleanSel,
    drive, custom_path: customPath,
    trash: !!(trashBox && trashBox.checked) };
  try {
    let data = { entry: { time: new Date().toISOString().slice(0, 19).replace("T", " "), drive, results: [], freed: 0, freed_h: "0 B", targets: 0 }, stats: STATE.stats, merged: [] };
    if (selected.size > 0 || dirSel.length > 0) {
      const res = await fetch(`${API}/__oc__/clean?lang=${langParam()}`, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ids: [...selected],
                               paths: dirSel,
                               estimate: fileOnlySel.length ? null : selTotal(),
                               only_paths: only,
                               allow_non_cleanable: !!hasNonCleanSel,
                               allow_user_data: dirSel.length > 0 || !!hasNonCleanSel,
                               drive, custom_path: customPath,
                               trash: !!(trashBox && trashBox.checked) })
      });
      data = await res.json();
      if (data.error) throw new Error(data.error);
    }
    const e = data.entry;
    if (fileDelRes && Array.isArray(fileDelRes.results)) {
      for (const fr of fileDelRes.results) {
        e.results.push({
          id: "path:" + (fr.path || ""),
          label: (fr.path || "").split(/[\\/]/).pop() || fr.path || "",
          path: fr.path || "", drive,
          freed: 0, deleted: fr.ok ? 1 : 0, failed: fr.ok ? 0 : 1,
          skipped: [], renews: false, error: fr.error || "",
          trash_paths: fr.ok ? [fr.path] : [],
        });
      }
      if (fileDelRes.stats) data.stats = fileDelRes.stats;
    }
    STATE.stats = data.stats;
    loadDiskTrend();           // 清理后空间变了，趋势里的「今天」要更新
    selected.clear();
    subSel = {};
    selPaths.clear();        // 已清理的路径勾选作废；树数字已过期，界面会提示
    _bfSelPaths.clear();
    _dupSelPaths.clear();
    if (fsScanDrive === drive) fsAbort?.abort();
    dirtyScanDrives.add(drive);
    FS_CACHE.delete(drive);  // 清理后磁盘内容变了，缓存的扫描结果一并作废
    updateFooter();
    renderRules();
    // 包含关系去重的如实提示：外层项被跳过、只清了最小项
    if (Array.isArray(data.merged) && data.merged.length)
      toast(t("toast.merged","已合并 {n} 个包含外层的勾选项（只清理最小项）").replace("{n}", data.merged.length));
    // ---- 回收建议项：逐个整目录删除（clean-game 服务端二次校验）----
    // 与常规项在同一个确认弹窗里确认过；这里行级反馈——删完一项就把
    // 弹窗里对应的那一行打勾变暗，几十 GB 的大目录也不像在干等。
    const recItems = [...recycleSel.values()];
    for (let i = 0; i < recItems.length; i++) {
      const o = recItems[i];
      const log = $("plog");
      if (log) log.textContent = t("cc.recycleProgress","正在删除回收建议项 {i}/{n}：{name}")
        .replace("{i}", i + 1).replace("{n}", recItems.length)
        .replace("{name}", o.display_name || o.name || o.path || "");
      let r;
      try {
        r = await apiJSON(`${API}/__oc__/clean-game`, {
          method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ path: o.path }),
        });
      } catch (err) { r = { ok: false, error: String(err) }; }
      e.results.push({ id: "recycle:" + o.key,
                       label: o.display_name || o.name || o.path || "",
                       path: o.path || "", drive: "", freed: r.freed || 0,
                       deleted: r.ok ? 1 : 0, failed: r.ok ? 0 : 1,
                       skipped: [], renews: false, error: r.error || "" });
      e.freed += (r.freed || 0);
      e.freed_h = fmt(e.freed);
      const ri = cleanRows.findIndex(x => x.id === "recycle:" + o.key);
      const tr = ri >= 0 ? document.querySelector(`tr[data-ri="${ri}"]`) : null;
      if (tr) { tr.classList.add("crow-done");
        if (!r.ok) tr.classList.add("crow-fail"); }
    }
    if (recItems.length) {
      recycleSel.clear();
      updateFooter();
      STEAM = null;            // 游戏库数据已变，下次进页面强制重拉
      try { loadSteam(true); } catch (_) {}
    }
    showCleanResult(e, data.stats, t0, t("clean.done","清理完成"));
  } catch (e) {
    const log = $("plog");
    if (log) log.innerHTML = '<span class="res-err">' + t("clean.fail","清理失败：") + esc(e.message) + "</span>";
    const go = $("mGo");
    if (go) { go.disabled = false; go.textContent = t("btn.retry","重试"); }
    const cancel = $("mCancel");
    if (cancel) cancel.disabled = false;
    toast(t("clean.fail","清理失败：") + e.message);
  } finally { busy = false; }
}

/** 统一的清理结果弹窗 —— 手动清理与规则清理共用同一套展示。 */
function showCleanResult(e, stats, t0, title) {
  if (stats) STATE.stats = stats;
  busy = false;
  const bad = e.results.filter(r => r.failed > 0 || r.error);
  const pbar = $("pbar");
  if (pbar) pbar.querySelector("i").style.width = "100%";
  const trashPaths = [...new Set(e.results.flatMap(r => r.trash_paths || []).filter(Boolean))];
  // 成果卡头部（#40）：释放量大字居中，三个统计格一眼看完本次概况；
  // 再给「贡献前三」—— 空间回收大头通常就是一两项，不必扫全表。
  const secs = ((Date.now() - t0) / 1000).toFixed(1);
  const top3 = [...e.results].sort((a, b) => b.freed - a.freed)
    .filter(r => r.freed > 0).slice(0, 3);
  const top3Html = top3.length ? `<div style="margin:10px 0 4px;font-size:12px;color:var(--dim2)">
    ${t("cr.top3", "贡献前三")}:${top3.map(r =>
      ` <span style="color:var(--fg)">${esc(r.label)}</span>` +
      ` <b class="res-ok">${fmt(r.freed)}</b>`).join(" ·")}</div>` : "";
  const nFail = e.results.reduce((s, r) => s + (r.failed || 0), 0);
  $("modal").innerHTML = `
    <h2>${esc(title)}</h2>
    <div class="mbody">
      <div class="rescard">
        <div class="resnum">${esc(e.freed_h)}</div>
        <div class="ressub">${Number.isFinite(e.disk_delta) ? t("cr.logical","清理项统计量") : t("cr.freed","本次释放")}</div>
        ${Number.isFinite(e.disk_delta) ? `<div class="d">
          ${Number.isFinite(e.estimate) ? t("cr.estimate","预计处理") + " " + fmt(e.estimate) + " · " : ""}
          ${esc(e.drive)}: ${t("sd.freeChange","整盘可用空间变化")} ${e.disk_delta < 0 ? "−" : "+"}${fmt(Math.abs(e.disk_delta))}
          <div class="hint">${t("cr.net","仅测量常规清理期间的净变化，受回收站和其他程序写入影响。")}</div></div>` : ""}
        <div class="resgrid">
          <div><b>${e.results.length}</b><span>${t("part.items","项")}</span></div>
          <div><b>${secs}</b><span>${t("cr.secsShort","秒")}</span></div>
          <div><b class="${nFail ? "res-warn" : ""}">${nFail}</b><span>${t("cr.failedShort","跳过/失败")}</span></div>
        </div>
        ${top3Html}
      </div>
      ${e.results.some(r => r.trashed > 0) ? `<div style="color:var(--dim2);font-size:12.5px;margin:-6px 0 10px">
        ${t("cr.trashedNote","部分高风险项已移入回收站（可恢复）：这部分空间会在清空回收站后释放，未计入上面的数字。")}</div>` : ""}
      ${trashPaths.length ? (() => {
        let defPurge = false;
        try { defPurge = localStorage.getItem("oc_purge_bin_default") === "1"; } catch (_) {}
        return `
      <div class="dconf" style="margin:-2px 0 10px;display:flex;flex-direction:column;gap:8px">
        <div style="display:flex;align-items:center;gap:14px;flex-wrap:wrap">
          <label style="display:flex;align-items:center;gap:7px;cursor:pointer;font-size:12.5px;font-weight:600;color:var(--fg)">
            <input type="checkbox" id="chkPurgeBin" ${defPurge ? "checked" : ""}>
            <span>${t("eb.chkPurge","彻底清理本次移入回收站的 {n} 项（勾选即确认，不可恢复）").replace("{n}", trashPaths.length)}</span>
          </label>
          <label style="display:flex;align-items:center;gap:6px;cursor:pointer;font-size:12px;color:var(--dim)">
            <input type="checkbox" id="chkPurgeBinDefault" ${defPurge ? "checked" : ""}>
            <span>${t("eb.chkDefault","此后默认勾选此选项")}</span>
          </label>
        </div>
        <div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap">
          <button id="btnEmptyBin" class="primary" style="font-size:12.5px">
            ${t("eb.armLabel","清空这些项的回收站")}</button>
          <span style="font-size:11.5px;color:var(--dim2)">
            ${t("eb.scopeNote","只移除本次清理移入回收站的 {n} 项并彻底释放空间；回收站里其它内容不受影响。不可恢复。").replace("{n}", trashPaths.length)}</span>
        </div>
        <div id="binPane" style="width:100%"></div>
      </div>`;
      })() : ""}
      <table>
        <thead><tr><th>${t("cc.thItem","清理项")}</th><th class="n">${t("cr.thFreed","释放")}</th><th class="n">${t("cr.thDeleted","已删")}</th><th class="n">${t("cr.thSkipped","跳过")}</th></tr></thead>
        <tbody>${(() => {
          // 按「会不会再生」分组（2026-10-15）：一次性文件排在最前（删了
          // 就没有，最值得核对），缓存类排最后（删了会自动回来，不用惦记）；
          // 不确定（自动发现/自定义目录）居中。只有一种类别时不出小标题。
          const rowHtml = r => `<tr>
          <td>${esc(r.label)}${r.error ? ` <span class="res-err">${esc(r.error)}</span>` : ""}${r.trashed > 0 ? `
            <div style="color:var(--dim2);font-size:11.5px">${t("cr.inBin","已移入回收站 {n} 项，清空回收站后释放").replace("{n}", r.trashed)}</div>` : ""}</td>
          <td class="n ${r.freed > 0 ? "res-ok" : ""}">${r.trashed > 0 ? `<span style="color:var(--dim2)">${t("cr.toBin","→ 回收站")}</span>` : fmt(r.freed)}</td>
          <td class="n">${r.deleted}</td>
          <td class="n ${r.failed > 0 ? "res-warn" : ""}">${r.failed}</td>
        </tr>`;
          const once = e.results.filter(r => r.renews === false);
          const regen = e.results.filter(r => r.renews === true);
          const unk = e.results.filter(r => r.renews == null);
          const head = (k, zh) => `<tr><td colspan="4" style="padding:7px 8px 5px;color:var(--dim2);
            font-size:11.5px;border-bottom:1px solid var(--line);background:var(--panel2)">
            ${t(k, zh)}</td></tr>`;
          const mixed = [once.length, unk.length, regen.length].filter(n => n > 0).length > 1;
          if (!mixed) return e.results.map(rowHtml).join("");
          return (once.length ? head("cr.onceHead", "一次性文件 —— 已彻底删除，不会再生") + once.map(rowHtml).join("") : "")
               + (unk.length ? head("cr.unkHead", "其它项（无重建信息）") + unk.map(rowHtml).join("") : "")
               + (regen.length ? head("cr.regenHead", "缓存类 —— 会自动重建，不用惦记") + regen.map(rowHtml).join("") : "");
        })()}</tbody>
      </table>
      ${bad.length ? `<div class="warnpane warm" style="margin-top:14px">
        <b>${t("cr.skippedHead","以下项被占用、无权限或路径不存在，已跳过（不是错误）：")}</b>
        <ul>${bad.slice(0, 8).map(r => `<li>${esc(r.label)}：${
          esc((r.skipped || []).slice(0, 4).join("、") || r.error || t("cr.locked","占用中"))}${
          r.failed > 4 ? ` ${t("cr.andNMore","等 {n} 项").replace("{n}", r.failed)}` : ""}</li>`).join("")}</ul>
        ${bad.filter(r => r.lock_hint).slice(0, 2).map(r => `
          <div style="margin-top:8px;font-size:12.5px;line-height:1.6">
            <b>${t("cr.lockHint","提示")}：</b>${esc(r.lock_hint)}</div>`).join("")}
        ${bad.some(r => (r.skipped || []).length || (r.locked_files || []).length) ? `
          <div style="margin-top:9px;display:flex;align-items:center;gap:9px;flex-wrap:wrap">
            <button id="btnFindLock" class="primary" style="font-size:12.5px">
              ${t("lk.open","一键查找占用进程")}</button>
            <span style="font-size:11.5px;color:var(--dim2)">
              ${t("lk.scopeNote","只列出候选程序，关不关由你决定")}</span>
          </div>` : ""}
        ${(e.results || []).some(r => ((r.error || "") + (r.skipped || []).join("、")).includes("容量上限")) ? `
          <div style="margin-top:9px;display:flex;align-items:center;gap:9px;flex-wrap:wrap">
            <button id="btnPermRetry" class="danger" style="font-size:12.5px">
              ${t("cr.permRetry", "永久删除这些超限项（不可恢复）")}</button>
            <span style="font-size:11.5px;color:var(--dim2)">
              ${t("cr.permNote", "跳过回收站直接删除；删除后无法从回收站还原，请确认里面没有要保留的文件")}</span>
          </div>` : ""}
        <div id="lockPane"></div></div>` : ""}
      <div style="color:var(--dim2);font-size:12px;margin-top:12px">
        ${t("cr.cumulative","累计已释放 {v}，换算结果已更新到右侧面板。").replace("{v}", esc(STATE.stats?.total_freed_h || "0 B"))}
      </div>
    </div>
    <div class="mfoot"><div class="left"></div>
      <button id="mDone" class="primary">${t("cr.done","完成")}</button></div>`;
  $("mask").classList.add("on");
  const fl = $("btnFindLock");
  if (fl) fl.addEventListener("click", () => findLockHolders(bad, fl));
  const pr = document.getElementById("btnPermRetry");
  if (pr) pr.addEventListener("click", async () => {
    if (!_lastCleanReq) { toast(t("cr.permNoReq", "找不到原始清理请求——请重新勾选后再试")); return; }
    if (!(await uiConfirm(t("cr.permConfirm",
        "确定永久删除吗？将跳过回收站直接删除，无法从回收站还原！"), { danger: true }))) return;
    pr.disabled = true; pr.innerHTML = `<span class="spin"></span>${t("cc.cleaning", "清理中")}`;
    try {
      const rr = await apiJSON(`${API}/__oc__/clean?lang=${langParam()}`, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ..._lastCleanReq, trash: false }) });
      if (!rr || rr.error) throw new Error(rr?.error || t("clean.fail", "清理失败"));
      showCleanResult(rr.entry || rr, rr.stats || {}, Date.now(),
        t("clean.done", "清理完成"));
    } catch (e0) { toast(String(e0)); pr.disabled = false;
      pr.textContent = t("cr.permRetry", "永久删除这些超限项（不可恢复）"); }
  });
  // 一键清空「所选项」的回收站：仅当本次清理确实有项进了回收站才出现。
  // 两段式确认（第一次点变成「确认清空」，第二次才执行）。后端按本次
  // 确切移入回收站的原始路径精确匹配，只删配对的 $I/$R 文件——用户
  // 自己删的其它文件原样保留。仍是不可恢复操作，边界要足够显眼。
  const eb = $("btnEmptyBin");
  const chkPurge = $("chkPurgeBin");
  const chkPurgeDef = $("chkPurgeBinDefault");
  const doneBtn = $("mDone");
  let binPurged = false;
  let purging = false;
  const syncDoneText = () => {
    if (!doneBtn || !chkPurge) return;
    doneBtn.textContent = (!binPurged && chkPurge.checked)
      ? t("eb.donePurge", "完成并彻底清理")
      : t("cr.done", "完成");
  };
  if (chkPurge) {
    chkPurge.addEventListener("change", syncDoneText);
    syncDoneText();
  }
  if (chkPurgeDef) {
    chkPurgeDef.addEventListener("change", () => {
      try { localStorage.setItem("oc_purge_bin_default", chkPurgeDef.checked ? "1" : "0"); } catch (_) {}
      if (chkPurgeDef.checked && chkPurge && !chkPurge.checked) {
        chkPurge.checked = true;
        syncDoneText();
      }
    });
  }
  const runPurgeBin = async () => {
    if (!eb || binPurged || purging) return true;
    purging = true;
    eb.disabled = true;
    eb.innerHTML = `<span class="spin"></span>${t("eb.emptying","清空中")}`;
    const pane = $("binPane");
    try {
      const data = await apiJSON(`${API}/__oc__/recycle-purge`, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ paths: trashPaths })
      });
      if (data.error) throw new Error(data.error);
      const matchedN = data.matched || 0;
      if (matchedN > 0) binPurged = true;
      if (data.stats) STATE.stats = data.stats;
      loadDiskTrend();
      const missed = (data.results || []).filter(x => !x.matched && x.note);
      if (pane) pane.innerHTML = `<div style="margin-top:8px;font-size:12.5px${
        missed.length || !matchedN ? ';color:var(--warn, #e0a040)' : ';color:var(--dim2)'}">${
        t("eb.removed","已从回收站移除 {n} 项，额外释放 {v}。").replace("{n}", matchedN).replace("{v}", fmt(data.freed || 0)) +
        t("eb.total","累计已释放 {n}。").replace("{n}", esc(STATE.stats?.total_freed_h || "0 B"))}${
        missed.length ? `<br>${esc(missed.map(x => x.note).slice(0, 3).join("；"))}` : ""}</div>`;
      if (matchedN > 0) {
        eb.style.display = "none";
        if (chkPurge) chkPurge.disabled = true;
        syncDoneText();
        toast(t("eb.removedToast","所选项已从回收站移除"));
      } else {
        eb.disabled = false;
        eb.textContent = t("eb.armLabel","清空这些项的回收站");
      }
      return true;
    } catch (err) {
      eb.disabled = false;
      eb.textContent = t("eb.armLabel","清空这些项的回收站");
      if (pane) pane.innerHTML = `<div style="margin-top:8px;font-size:12.5px;color:var(--warn, #e0a040)">${t("eb.fail","清空失败：{n}（可稍后重试）").replace("{n}", esc(err.message))}</div>`;
      toast(t("eb.failToast","回收站清空失败，详见弹窗说明"));
      return false;
    } finally {
      purging = false;
    }
  };
  if (eb) {
    let armed = false;
    eb.addEventListener("click", async () => {
      if (!(chkPurge && chkPurge.checked) && !armed) {
        armed = true;
        eb.textContent = t("eb.armConfirm","确认清空（不可恢复）");
        eb.classList.add("go");
        return;
      }
      const ok = await runPurgeBin();
      if (!ok) armed = false;
    });
  }
  doneBtn.addEventListener("click", async () => {
    if (!binPurged && chkPurge && chkPurge.checked) {
      doneBtn.disabled = true;
      const ok = await runPurgeBin();
      doneBtn.disabled = false;
      if (!ok) return;
    }
    closeModal(); subSel = {};
    await loadState(); await scan();
  });
}

/** 一键查找「可能占着这些文件」的程序。
 *
 *  诚实的边界：**「文件被占用」这个判定是可靠的**（后端以「不共享」方式试开句柄，
 *  拿到共享冲突就是真的被占）；但**「是哪个进程占的」只是启发式猜测** ——
 *  Windows 没有公开 API 能把句柄反查成进程。所以这里只列候选、按可能性排序，
 *  由使用者自己确认后**手动**关闭，工具不代关进程。 */
async function findLockHolders(bad, btn) {
  // 把「目标目录 + 被跳过的文件名」还原成完整路径；
  // 整体中止的目标（占用预检拦截）手里本来就有 locked_files 完整路径，直接用。
  const paths = [];
  (bad || []).forEach(r => {
    (r.locked_files || []).forEach(p => { if (p) paths.push(String(p)); });
    (r.skipped || []).forEach(n => {
      if (r.path && n) paths.push(r.path.replace(/[\\/]+$/, "") + "\\" + n);
    });
  });
  const _seen = new Set();
  const uniq = paths.filter(p => {
    const k = p.toLowerCase();
    if (_seen.has(k)) return false;
    _seen.add(k); return true;
  });
  const pane = $("lockPane");
  if (!pane) return;
  if (!uniq.length) {
    pane.innerHTML = `<div style="margin-top:10px;font-size:12.5px">
      ${t("lk.notLocked","这些项不是「被占用」，而是路径不存在或权限不足，没有可查的进程。")}</div>`;
    return;
  }
  const old = btn ? btn.textContent : "";
  if (btn) { btn.disabled = true; btn.textContent = t("lk.searching","正在查找…"); }
  pane.innerHTML = `<div style="margin-top:10px;font-size:12.5px;color:var(--dim2)">
    ${t("lk.checking","正在检查 {n} 个文件并枚举系统进程，请稍候…").replace("{n}", uniq.length)}</div>`;
  try {
    const r = await fetch(`${API}/__oc__/locks`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ paths: uniq })
    });
    const d = await r.json();
    if (d.error) throw new Error(d.error);
    const locked = (d.results || []).filter(x => x.locked === true);
    const unknown = (d.results || []).filter(x => x.locked === null);
    const cs = d.candidates || [];
    const strong = cs.filter(c => c.strong), weak = cs.filter(c => !c.strong);
    const _protProcs = new Set(["system","idle","smss.exe","csrss.exe","wininit.exe","winlogon.exe","services.exe","lsass.exe","svchost.exe","dwm.exe","explorer.exe","conhost.exe"]);
    const row = c => {
      const pidNum = parseInt(c.pid, 10) || 0;
      const nmLow = String(c.name || "").toLowerCase();
      const prot = pidNum <= 4 || _protProcs.has(nmLow);
      return `<tr>
      <td><input type="checkbox" class="lkPidChk" value="${pidNum}" data-name="${esc(c.name || "?")}" ${prot ? "disabled" : (c.strong ? "checked" : "")}></td>
      <td class="n">${c.pid}</td>
      <td>${esc(c.name || "?")}</td>
      <td style="font-size:11.5px;color:var(--dim2)">${esc(c.why || "")}${
        c.hits > 1 ? `${t("lk.hitFiles","（命中 {n} 个文件）").replace("{n}", c.hits)}` : ""}${
        c.exe ? `<br><span style="color:var(--dim2)">${esc(c.exe)}</span>` : ""}</td>
    </tr>`;
    };
    const table = (title, arr) => arr.length ? `
      <div style="font-size:12.5px;margin:11px 0 5px"><b>${title}</b>（${arr.length}）</div>
      <table><thead><tr><th></th><th class="n">PID</th><th>${t("lk.thProc","进程")}</th><th>${t("lk.thWhy","判断依据")}</th></tr></thead>
        <tbody>${arr.map(row).join("")}</tbody></table>` : "";
    pane.innerHTML = `
      <div style="margin-top:11px;font-size:12.5px">
        <b>${t("lk.checkHead","占用检查")}</b>：${t("lk.lockedN","{n} 个文件确实被别的进程打开着").replace("{n}", locked.length)}${
          unknown.length ? t("lk.unknownN","；另有 {n} 个无法判定（权限不足，以管理员身份运行能读到更多）").replace("{n}", unknown.length) : ""}${
          d.truncated ? t("lk.truncated","；文件太多，只检查了前 80 个") : ""}。
        ${locked.length === 0 ? t("lk.noneNow","若它们现在都已不占用，直接重新清理即可。") : ""}
      </div>
      ${table(t("lk.strong","可能性高（程序本体在该目录下，或命令行里出现了完整路径）"), strong)}
      ${table(t("lk.weak","也值得一看（命令行里出现了同名文件）"), weak)}
      ${(strong.length || weak.length) ? `
        <div style="margin-top:10px;display:flex;gap:8px;align-items:center;flex-wrap:wrap">
          <button class="tiny go" id="btnStopRetry">${t("lk.stopRetry","停止选中进程并重试清理")}</button>
          ${locked.length ? `<button class="tiny ghost" id="btnRebootDel">${t("lk.rebootDel","标记为重启时删除")}</button>` : ""}
        </div>` : (locked.length ? `
        <div style="margin-top:10px;display:flex;gap:8px;align-items:center;flex-wrap:wrap">
          <button class="tiny ghost" id="btnRebootDel">${t("lk.rebootDel","标记为重启时删除")}</button>
        </div>` : "")}
      ${(!strong.length && !weak.length) ? `
        <div style="margin-top:9px;font-size:12.5px">
          ${t("lk.noCandidate","没能从进程列表里定位到可疑项 —— 这很正常，Windows 不允许直接把「文件句柄」反查成进程。可以打开「任务管理器 → 性能 → 资源监视器 → CPU → 关联的句柄」，在里面搜索这个文件名，就能看到真正持有它的进程。")}</div>` : ""}
      ${d.ps_error ? `<div style="margin-top:8px;font-size:11.5px;color:var(--warn)">
        ${t("lk.psError","进程枚举未完成：")}${esc(d.ps_error)}</div>` : ""}
      <div style="color:var(--dim2);font-size:11.5px;margin-top:10px">
        ${t("lk.disclaimer","※ 以上是<b>候选</b>，不是确证；<b>不要结束 System、explorer.exe 等系统进程</b>。多数程序一退出就自动解锁 —— 先在它们里面保存并退出，再回来重新清理即可。")}</div>`;
    const rbBtn = $("btnRebootDel");
    if (rbBtn) rbBtn.addEventListener("click", async () => {
      const files = locked.map(x => String((x && x.path) || "").trim()).filter(Boolean);
      if (!files.length) return;
      if (!(await uiConfirm(t("lk.rebootConfirm", "确定将以下 {n} 个占用文件登记为「下次重启 Windows 时自动删除」？（需管理员权限）").replace("{n}", files.length), { danger: true }))) return;
      rbBtn.disabled = true;
      try {
        const rr = await apiJSON(`${API}/__oc__/delete-on-reboot`, {
          method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ paths: files }),
        });
        if (!rr.ok) { toast(rr.error || t("lk.rebootFail", "登记重启删除失败")); return; }
        toast(t("lk.rebootDone", "已登记 {s} 个文件在下次重启时删除（跳过 {k} 个）")
          .replace("{s}", (rr.scheduled || []).length)
          .replace("{k}", (rr.skipped || []).length));
      } catch (e) {
        toast(t("lk.rebootFail", "登记重启删除失败：") + (e.message || String(e)));
      } finally {
        rbBtn.disabled = false;
      }
    });
    const stopBtn = $("btnStopRetry");
    if (stopBtn) stopBtn.addEventListener("click", async () => {
      const chks = [...pane.querySelectorAll(".lkPidChk:checked")];
      if (!chks.length) { toast(t("lk.stopNone","请先勾选要停止的进程")); return; }
      const desc = chks.map(c => `${c.dataset.name} (PID ${c.value})`).join("、");
      if (!(await uiConfirm(t("lk.stopConfirm","确定停止以下进程并重试清理？未保存的工作可能会丢失：\n") + desc, { danger: true }))) return;
      stopBtn.disabled = true;
      try {
        const sr = await apiJSON(`${API}/__oc__/process/stop`, {
          method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ pids: chks.map(c => Number(c.value)) }),
        });
        const sn = (sr.stopped || []).length;
        const fn = (sr.failed || []).length;
        toast(t("lk.stopDone","已停止 {s} 个进程（失败 {f} 个）").replace("{s}", sn).replace("{f}", fn));
        if (sn > 0 && _lastCleanReq) {
          const req = _lastCleanReq;
          const res = await apiJSON(`${API}/__oc__/clean?lang=${langParam()}`, {
            method: "POST", headers: { "Content-Type": "application/json" },
            body: JSON.stringify(req)
          });
          if (res.error) throw new Error(res.error);
          showCleanResult(res.entry, res.stats, Date.now(), t("clean.done","清理完成"));
        }
      } catch (e) {
        toast(t("lk.stopFail","停止进程失败：") + (e.message || String(e)));
      } finally {
        stopBtn.disabled = false;
      }
    });
  } catch (ex) {
    pane.innerHTML = `<div style="margin-top:10px;font-size:12.5px;color:var(--warn)">
      ${t("lk.fail","查找失败：")}${esc(ex.message || String(ex))}</div>`;
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = old || t("lk.open","一键查找占用进程"); }
  }
}

/* ============ 磁盘概览：可逐层下钻的占用树 ============ */
let FS = null, fsMode = "dirs", view = "full";
// 排行排序方式：size（占用降序，默认）| name（名称升序）。记住上次选择。
let FS_SORT = (() => {
  try { return localStorage.getItem("oc_fs_sort") === "name" ? "name" : "size"; }
  catch (_) { return "size"; }
})();
// 下钻路径栈：元素 { path, name, size }
let fsStack = [];
// 隐藏项合并行的就地展开状态（2026-10-30）：只有一个合成行，全局一个开关
// 就够。切视图/下钻/重扫时复位（见各处 hiddenAggOpen = false）。
let hiddenAggOpen = false;
// 「全盘最大项目」视图剔除的中间容器名（steamapps/common 等）：
// 容器名对用户没有意义，它的子项才是实体。视图本体与「顶层 vs 全盘最大
// 重合检测」共用这份名单。
const BIG_CONTAINERS = new Set([
  "common", "steamapps", "steamlibrary", "downloads", "download",
  "appdata", "programdata", "cache", "caches", "temp", "tmp",
  "binaries", "content", "data", "models", "files",
]);
// 在途全盘扫描属于哪个盘、用什么作废。换盘时旧盘的扫描必须作废重开：
// 否则「扫描中」守卫会把新盘的扫描吞掉，用户点 E 盘却一直看 C 盘的扫描面板。
let fsScanDrive = null, fsAbort = null, fsScanDepth = null, fsScanMin = null;
/* 换盘提速：每个盘最近一次全盘扫描结果缓存 10 分钟。来回切盘时不再
   重新扫描（系统盘一扫几分钟），过期或点了「全盘扫描本盘」才真扫。
   缓存只存树本身；勾选状态不缓存（selPaths 在恢复时照常清空）。 */
const FS_CACHE = new Map();
const dirtyScanDrives = new Set();
const FS_CACHE_TTL = 10 * 60 * 1000;

function setToolbars(visible, mode) {
  // mode: 'normal' 两个工具栏都显示；'compact' 只显示第一个
  // 第二栏用 .t2 标记类定位，不依赖「第二栏恰好是 DOM 顺序第二个」
  const first = document.querySelector("#leftcol > .toolbar");
  const second = document.querySelector("#leftcol > .toolbar.t2");
  if (first) first.style.display = visible ? "flex" : "none";
  if (second) second.style.display = visible && mode !== "compact" ? "flex" : "none";
}

/** 视图导航高亮当前页。view 变化的所有路径（switchView / startFullScan 手动置值）
    都要走到这里，否则会出现「页面在扫描概览、导航却亮着 Steam 库」的错位。 */
function renderViewNav() {
  document.querySelectorAll("#viewNav button").forEach(b =>
    b.classList.toggle("on", b.dataset.v === view));
}

/** 统一切换两个子页面：扫描概览（含可清理项）/ Steam 游戏库。
    常规清理已并入扫描概览页（可清理项面板），不再有第三个视图。
    流畅性：切换只对「进入的页面」做一次方向性滑入动画（无退出动画），
    Steam 页内容没变就不重建 DOM —— 反复 innerHTML 重挂是切换发白卡顿的主因。 */
let _steamPageKey = "";
function switchView(name) {
  view = name;
  document.body.dataset.view = name;   // CSS 据此压掉游戏页的盘符卡选中高亮
  if (name !== "analysis") {
    ++_anSeq;
    JM_BATCH = null;
    $("analysisStage").replaceChildren();
    if ($("mask").classList.contains("on")) closeModal();
  }
  $("fullView").style.display = name === "full" ? "flex" : "none";
  $("steamView").style.display = name === "steam" ? "flex" : "none";
  $("analysisView").style.display = name === "analysis" ? "flex" : "none";
  if (name === "full" || name === "steam") {
    const inc = $(name === "full" ? "fullView" : "steamView");
    inc.classList.remove("slide-l", "slide-r");
    void inc.offsetWidth;             // 强制回流，让动画类每次都能重新触发
    inc.classList.add(name === "steam" ? "slide-l" : "slide-r");
  }
  setToolbars(true, name === "steam" ? "compact" : "normal");
  // 2026-11-02：工具栏的「游戏占用概览」按钮删去 —— 与顶部 viewNav 的同名
  // 按钮完全重复（同一功能两个入口，用户指出导航重复），顶部导航保留。
  renderViewNav();
  if (name === "steam") renderSteamPage();
}

function showFullView() {
  switchView("full");
  if (FS) { renderOverview(); renderChart(); }
}

/** 全盘扫描：点一次就自动开扫，不需要再点第二次。
 *
 * 三种情形：
 *   * 已经在扫且是同一盘同一深度（手动点了又点）→ 不重复发请求；
 *   * 已经在扫但是别的盘或换了深度档位（快速↔深扫）→ 作废旧扫描，
 *     立刻按新参数开扫；
 *   * 其余情况（没扫过 / 扫完了想重扫）→ **直接发起扫描**。常规清理并入
 *     本页后这个按钮不再承担切页职责，就是纯粹的「（重新）扫描本盘」。
 */
const _PREWARM_INFLIGHT = new Map();
let _prewarmTimer = null;
function schedulePrewarmDrives(depth, minMb) {
  if (_prewarmTimer) clearTimeout(_prewarmTimer);
  _prewarmTimer = setTimeout(async () => {
    const drives = (STATE?.drives || []).map(d => d.letter).filter(Boolean);
    for (const ltr of drives) {
      if (busy || ltr === drive) continue;
      const hit = FS_CACHE.get(ltr);
      if (hit && hit.depth === depth && hit.minMb === minMb && Date.now() - hit.at < FS_CACHE_TTL) continue;
      if (_PREWARM_INFLIGHT.has(ltr)) {
        try { await _PREWARM_INFLIGHT.get(ltr); } catch {}
        continue;
      }
      const p = apiJSON(`${API}/__oc__/overview?drive=${ltr}&depth=${depth}&min_mb=${minMb}&prewarm=1&lang=${langParam()}`)
        .then(r => {
          if (r && !r.error) FS_CACHE.set(ltr, { fs: r, depth, minMb, at: Date.now() });
          return r;
        })
        .catch(() => null)
        .finally(() => _PREWARM_INFLIGHT.delete(ltr));
      _PREWARM_INFLIGHT.set(ltr, p);
      await p;
    }
  }, 1200);
}

async function startFullScan(forceRescan = false) {
  // 常规清理并入本页后，这个按钮就是纯粹的「（重新）扫描本盘」；
  // 正在扫：同一盘且同一深度就只切到概览，别重复发请求；换了盘或换了扫描
  // 层数换了则作废旧扫描、立即按新参数开扫。
  const depth = Math.min(5, Math.max(1, parseInt($("fsDepthSel").value, 10) || 1));
  const minMb = Math.max(0, Math.min(10240, parseInt($("fsMinSel")?.value, 10) || 0));
  // 结果缓存命中：同一个盘、同一层数与过滤门槛、10 分钟内 → 直接展示，不重扫
  const scanLetter = drive;
  forceRescan = forceRescan || dirtyScanDrives.has(scanLetter);
  const hit = FS_CACHE.get(drive);
  if (!forceRescan && hit && hit.depth === depth && hit.minMb === minMb && Date.now() - hit.at < FS_CACHE_TTL) {
    fsAbort?.abort();
    FS = hit.fs;
    fsStack = [];
    selPaths.clear();          // 新树新路径：按路径勾选作废
    buildKidsIndex();
    fsMode = "biggest";
    // 同上：缓存命中也不抢视图，用户在游戏占用页就别踢回扫描概览
    if (view !== "steam" && view !== "analysis") switchView("full");
    renderOverview(); renderChart();
    requestAnimationFrame(() => drawDiskTrend());
    const mins = Math.max(1, Math.round((Date.now() - hit.at) / 60000));
    $("fsHint").textContent =
      t("fs.cachedResult","{drive}: 盘 · {mins} 分钟前扫描，点「全盘扫描本盘」刷新")
        .replace("{drive}", drive).replace("{mins}", mins);
    return;
  }
  if ($("fsScanning")) {
    if (!fsAbort?.signal.aborted && fsScanDrive === drive && fsScanDepth === depth && fsScanMin === minMb) { showFullView(); return; }
    fsAbort?.abort();
  }
  const ac = fsAbort = new AbortController();
  fsScanDrive = drive;
  fsScanDepth = depth;
  fsScanMin = minMb;
  const b = $("btnFullScan");
  b.disabled = true; b.textContent = t("fs.scanningFull","全盘扫描中…");
  switchView("full");
  fsStack = [];
  $("fsHint").textContent = t("fs.driveHint","{drive}: 盘").replace("{drive}", drive);
  $("fsNav").innerHTML = "";
  // 排行区先给占位：扫描期间这里一片空白会让用户以为面板坏了；
  // 扫描完成后 renderChart() 会整体覆盖掉这段 HTML
  $("fsChart").innerHTML = `<div class="empty" style="margin:0"><span class="spin" style="width:13px;height:13px;border-width:2px;display:inline-block;vertical-align:-2px;margin-right:7px"></span>${t("fs.chartPending","正在统计目录大小…")}</div>`;
  const preview = $("fsChart").firstElementChild;
  apiJSON(API + "/__oc__/overview-preview?drive=" + encodeURIComponent(drive), {signal: ac.signal})
    .then(data => {
      if (!preview.isConnected || ac.signal.aborted || fsAbort !== ac || !data?.dirs?.length) return;
      preview.textContent = t("fs.preview","{date} 的部分目录 · 正在更新").replace("{date}", data.date);
      for (const item of data.dirs) {
        const row = document.createElement("div");
        row.style.cssText = "display:flex;justify-content:space-between;gap:12px;margin-top:6px;overflow-wrap:anywhere";
        row.innerHTML = "<span>" + esc(item.path) + "</span><b>" + fmt(item.size) + "</b>";
        preview.appendChild(row);
      }
    }).catch(() => {});

  $("fsModes").innerHTML = "";

  // 系统盘（小文件极多）可能要几分钟。进度必须反映真实阶段：
  //   * 能算出分母的阶段（解析行数、已建节点、已用预算）给精确百分比；
  //   * 算不出分母的阶段（读 MFT、PS 递归）显示流动条纹 + 当前阶段文案。
  //   * 纯按时间推算的假百分比会让用户无法判断要不要继续等。
  // 结构只渲染一次，之后只改文字与宽度，避免每次重绘把 CSS 动画打断。
  const t0 = Date.now();
  $("fsOverview").innerHTML = `
    <div class="scanning" id="fsScanning">
      <div class="scantop">
        <span class="spin big" style="width:20px;height:20px;border-width:3px;margin:0"></span>
        <b class="scant">${t("scan.doing","正在扫描 {n}: 盘").replace("{n}", esc(drive))}</b>
        <span class="scansec">${t("scan.elapsed","已用时")} <b id="scanSec">0</b> ${t("scan.sec","秒")}</span>
      </div>
      <div class="scanbar" id="scanBar"><i></i></div>
      <div class="scanstage">
        <span class="dot"></span><span id="scanStage">${t("scan.prep","正在准备…")}</span>
        <span class="scanhint" id="scanHint"></span>
      </div>
      <div class="scanfacts">
        ${t("scan.facts","显示 {n} 层目录，点击目录查看下一级。").replace("{n}", depth)}
        <b>${t("scan.keepOpen","扫描期间请勿关闭窗口。")}</b>
        <span id="scanEngHint">${(() => {
          const ep = ($("engPref") && $("engPref").value) || "auto";
          const wiz = !!STATE?.wiztree?.found;
          const adm = !!STATE?.is_admin;
          if (ep === "mft") {
            return adm ? t("scan.mftOn","（已选内置 MFT 直读）")
                       : t("scan.mftNeedAdmin","（MFT 需管理员权限，将回退可用引擎）");
          }
          if (ep === "wiztree") {
            return wiz ? t("scan.wizOn","（WizTree）")
                       : t("scan.wizOff","（逐目录扫描）");
          }
          if (!adm || wiz) return t("scan.autoBoth","（自动选择扫描方式）");
          if (wiz) return t("scan.wizOn","（WizTree）");
          if (adm) return t("scan.mftOn","（已启用内置 MFT 直读）");
          return t("scan.wizOff","（逐目录扫描）");
        })()}</span>
      </div>
    </div>`;

  const paint = p => {
    const sec = $("scanSec"), bar = $("scanBar"),
          st = $("scanStage"), hint = $("scanHint"), eh = $("scanEngHint");
    if (!bar) return;                                     // 已被别的视图替换掉
    if (sec) sec.textContent = String(Math.round((Date.now() - t0) / 1000));
    const ind = !p || !p.active || p.indeterminate;
    bar.classList.toggle("ind", ind);
    bar.firstElementChild.style.width =
      ind ? "" : Math.max(3, Math.min(100, Number(p.pct) || 0)) + "%";
    if (st && p && p.text) st.textContent = p.text;
    const stage = p?.phase || p?.stage;
    if (eh && stage) {
      if (stage === "parallel") eh.textContent = t("fs.parallel","并行扫描");
      else if (stage === "mft") eh.textContent = t("scan.mftOn","（已启用内置 MFT 直读）");
      else if (stage === "export" || stage === "parse") eh.textContent = t("scan.wizOn","（WizTree）");
      else if (stage === "walk" || stage === "ps") eh.textContent = t("scan.wizOff","（逐目录扫描）");
    }
    if (hint && stage === "parallel" && p.items_read) {
      hint.textContent = t("fs.itemsRead","已读取 {n} 项").replace("{n}", Number(p.items_read).toLocaleString());
    } else if (hint) hint.textContent = ind
      ? t("fs.progressInd","正在统计，请稍候…")
      : t("fs.progressPct","整体进度 {n}%").replace("{n}", Math.round(p.pct));
  };
  // P3-3：轮询防重叠 —— 慢速机器上单次 /progress 响应超过 500ms 时，
  // setInterval 会并发堆积请求；改为递归 setTimeout（上次响应结束后再排下一次）。
  let pollStopped = false, pollTimer = null;
  const poll = async () => {
    try {
      const progress = await apiJSON(`${API}/__oc__/progress`, { signal: ac.signal });
      if (pollStopped || ac.signal.aborted || fsAbort !== ac) return;
      if (progress?.drive === scanLetter) paint(progress);
    } catch (e) { /* 进度接口失败不影响扫描本身，忽略即可 */ }
    if (!pollStopped && !ac.signal.aborted) pollTimer = setTimeout(poll, 500);
  };
  paint(null);
  poll();
  try {
    const inflight = !forceRescan && _PREWARM_INFLIGHT.get(drive);
    let r = inflight ? await inflight : null;
    if (ac.signal.aborted || fsAbort !== ac || drive !== scanLetter) return;
    if (!r || r.max_depth !== depth || r.min_child_mb !== minMb) r = await apiJSON(`${API}/__oc__/overview?drive=${drive}`
                                 + `&depth=${depth}&min_mb=${minMb}`
                                 + `${forceRescan ? "&force=1" : ""}&lang=${langParam()}`,
                                 { signal: ac.signal });
    if (ac.signal.aborted || fsAbort !== ac || drive !== scanLetter) return;
    if (!r || r.error) throw new Error((r && r.error) || "scan failed");
    FS = r;
    dirtyScanDrives.delete(scanLetter);
    FS_CACHE.set(scanLetter, { fs: r, depth, minMb, at: Date.now() });
    if (r.engine === "wiztree" || r.engine === "mft") {
      schedulePrewarmDrives(depth, minMb);
    }
    selPaths.clear();     // 新树新路径：上一棵树的按路径勾选全部作废
    buildKidsIndex();     // 预先按父路径归拢，下钻与「本层」视图都靠它
    fsMode = "biggest";
    // 扫描完成不抢视图：启动时自动开扫，用户若在扫描期间切去了游戏占用页，
    // 不能在 1 秒后把他硬踢回扫描概览 —— 数据已更新，回来时自然看到结果。
    if (view !== "steam" && view !== "analysis") switchView("full");
    renderOverview();
    renderChart();     // 概览与排行必须一起渲染，否则只有统计没有列表
    requestAnimationFrame(() =>
      drawDiskTrend());  // 组件槽图表延一帧：扫描完成的长任务分两帧，不卡滚动
  } catch (e) {
    if (ac.signal.aborted) {
      // 若无新扫描接管（如清理主动中止了当前扫描），复位扫描占位动画防止卡死与 Esc 误拦
      if (fsAbort === ac) {
        $("fsOverview").innerHTML =
          '<div class="empty" style="margin:0">' + t("fs.stale1","刚删除了内容，占用树已作废。") +
          t("fs.stale2","点工具栏「全盘扫描本盘」重新扫描。") + '</div>';
        $("fsChart").innerHTML = "";
        $("fsModes").innerHTML = "";
      }
      return;
    }
    $("fsOverview").innerHTML =
      `<div class="errline">${t("fs.scanFail","磁盘概览扫描失败：")}${esc(e.message)}</div>` +
      '<div style="color:var(--dim2);font-size:12px;margin-top:8px">' +
      t("fs.scanFailHint","可先用命令行确认服务端是否正常：") +
      `<code>python -X utf8 app.py --fullscan-only --drive ${esc(drive)}</code></div>`;
  } finally {
    pollStopped = true;
    clearTimeout(pollTimer);
    // 只有当自己仍是「当前扫描」时才清理状态与解禁按钮 —— 被换盘作废的旧扫描
    // 绝不能碰新扫描的面板、进度定时器与按钮状态。
    // 文案必须一并恢复：
    // 旧代码只在 catch 里改成「重试全盘扫描」、成功路径从不恢复文案，
    // 按钮解禁了字还卡在「全盘扫描中…」。
    if (fsAbort === ac) {
      fsAbort = null;
      fsScanDrive = null;
      fsScanDepth = null;
      b.disabled = false;
      b.textContent = t("btn.fullScan","全盘扫描本盘");
    }
  }
}

/** 当前所在目录的子项，拆成「可见」与「默认隐藏」两组。
    隐藏项不再只是收进页签 —— 主列表里把它们**合并成
    一行**（点击就地展开成员），任何视图都不出现单独的系统隐藏项行。
    自定义聚合组仍是显式归组优先：下钻进组后成员原样显示（含隐藏项），
    组内不再出合成隐藏行。groupCustom 有副作用（注册 hiddenKids），
    所以一次调用同时产出两组，调用方不得重复调用。 */
function fsLayerParts() {
  if (!FS) return { vis: [], hid: [] };
  const key = fsStack.length
    ? normKey(fsStack[fsStack.length - 1].path)
    : fsRootKey();
  if (FS.hiddenKids && FS.hiddenKids[key]) {
    return { vis: FS.hiddenKids[key], hid: [] };
  }
  const raw = (FS.kids && FS.kids[key]) || FS.nodes.filter(n => n.parent === key);
  const g = groupCustom(raw, key);
  return { vis: g.filter(n => !n.hidden_sys), hid: g.filter(n => n.hidden_sys) };
}
function fsChildren() {
  return fsLayerParts().vis;
}

/** 用户自定义聚合组：STATE.fs_groups 里命中当前层的路径 → 合成组节点。
    自定义归组优先于「默认隐藏的系统项」执行（用户显式的归组意图更强，
    例如把 $Recycle.Bin 挂进自己建的组，此时它不再进隐藏组）。
    组员从本层消失，进组的下钻列表（复用 hiddenKids 的纯前端合成下钻，
    不发请求）。同一组的成员可跨多次归组累积，也可随时移出。 */
function groupCustom(raw, key) {
  const groups = STATE.fs_groups || [];
  if (!groups.length || !raw.length) return raw;
  let rest = raw;
  groups.forEach(g => {
    const members = rest.filter(n => !n.hidden_group && g.paths.includes(normKey(n.path)));
    if (!members.length) return;
    const gpath = key + "\\__cgrp_" + g.id;
    FS.hiddenKids = FS.hiddenKids || {};
    FS.hiddenKids[normKey(gpath)] = members;
    rest = rest.filter(n => !members.includes(n));
    rest.push({
      name: g.name, path: gpath,
      size: members.reduce((a, n) => a + (n.size || 0), 0),
      type: "dir", depth: members[0].depth || 1,
      hidden_group: true, custom_group: true, gid: g.id,
      recognized: false, cleanable: false, can_drill: true,
      modified: "", size_h: "", category: "",
    });
  });
  rest.sort((a, b) => (b.size || 0) - (a.size || 0));
  return rest;
}

/* 路径归一化唯一实现：统一斜杠方向 → 去掉结尾分隔符 → 小写。
   此前有三份逐字符等价的实现（normKey / normOvKey / selTotal 内联），
   合并成一个，避免口径漂移。normOvKey 的结果会作为键写入后端
   overrides 存储，必须与后端 _override_key 保持同一口径。 */
function normKey(p) {
  return String(p || "").replace(/\//g, "\\").replace(/\\+$/, "").toLowerCase();
}
function normOvKey(p) {
  return normKey(p);
}
function fsRootKey() {
  const n = (FS.nodes || []).find(x => x.depth === 1);
  return n ? n.parent : "";
}

/** 把节点按父路径归拢成 FS.kids，作为「这一层有什么」的唯一索引。
    比每次都对全量节点 filter 一遍快得多，也让下钻逻辑只有一处判断。 */
function buildKidsIndex() {
  const m = {};
  (FS.nodes || []).forEach(n => {
    const k = String(n.parent || "").toLowerCase();
    if (!m[k]) m[k] = [];
    m[k].push(n);
  });
  Object.keys(m).forEach(k => m[k].sort((a, b) => b.size - a.size));
  FS.kids = m;
}

/** 三色汇总的「每字节只算一次」节点集：扫描树是父目录与其下探出的子项
    并存的（为了支持下钻），父目录体积已经包含子项，扁平求和会把同一段
    空间父、子各算一遍 —— 曾实测三项加总 1.9 TB，远超盘的实际已用量。
    口径：路径沿「\」逐段向上查，任一祖先节点在清单里就只按最浅一层归类
    （O(节点数×路径深度)，不做两两比对）。 */
function fsUniqueNodes() {
  const ns = FS?.nodes || [];
  const pset = new Set(ns.map(n => normKey(n.path)));
  const hasAncestorNode = p => {
    let i;
    while ((i = p.lastIndexOf("\\")) > 2) {   // 砍到「d:」这一段之前收手：盘根不是节点
      p = p.slice(0, i);
      if (pset.has(p)) return true;
    }
    return false;
  };
  return ns.filter(n => !hasAncestorNode(normKey(n.path)));
}


function renderOverview() {
  if (!FS) return;
  // 所有导航路径（下钻/返回/换盘/重扫）都会经过这里 —— 隐藏项合并行的
  // 展开状态在这里复位；agg 行自己的展开/收起只调 renderChart，不受影响。
  hiddenAggOpen = false;
  const d = FS.disk || {};
  const usedPct = d.percent || 0;
  const color = usedPct > 85 ? "var(--danger)" : usedPct > 65 ? "var(--warn)" : "var(--accent)";
  const cur = fsStack.length ? fsStack[fsStack.length - 1] : null;
  const here = fsChildren();
  const uniqueNodes = fsUniqueNodes();
  const cleanSum = uniqueNodes.filter(n => n.cleanable).reduce((a, n) => a + n.size, 0);
  const keepSum = uniqueNodes.filter(n => !n.cleanable && n.recognized).reduce((a, n) => a + n.size, 0);
  const unkSum = uniqueNodes.filter(n => !n.recognized).reduce((a, n) => a + n.size, 0);
  const mix = Math.max(cleanSum + keepSum + unkSum, 1);

  // 面板头部行不再带「N 个节点」（2026-11-03）：设计约束该数字显得繁杂，
  // 体量信息「本次扫到」一格已足够。
  $("fsHint").textContent =
    t("fs.tagline","{drive}: 盘 · 已识别 {explained} 个 · {depth} 层{engine}")
      .replace("{drive}", FS.drive)
      .replace("{explained}", FS.explained).replace("{depth}", FS.max_depth)
      .replace("{engine}", FS.engine === "wiztree" ? t("fs.mftFast"," · WizTree MFT 加速")
        : FS.engine === "mft" ? t("fs.mftOwnFast"," · MFT 直读加速") : "");

  // 磁盘概览面板已吸收本块（原「扫描概览」小板块）：总容量/已使用/可用
  // 由 renderDisk() 的 #diskInfo 独家呈现，这里只补「本次扫到」这个
  // 全盘扫描特有的信息，占比环保留原位。
  $("fsOverview").innerHTML = `
    <div class="ovrow">
      <div class="ring" style="background:conic-gradient(${color} 0turn ${(usedPct/100).toFixed(3)}turn, var(--track) ${(usedPct/100).toFixed(3)}turn 1turn)">
        <div class="rt"><div class="p">${usedPct}%</div><div class="l">${t("disk.used","已使用")}</div></div>
      </div>
      <div class="ovstats">
        <div class="stat"><span>${t("fs.scannedNow","本次扫到")}</span><b>${FS.scanned_total_h}</b></div>
      </div>
      <div class="dwdock" id="dwDock"></div>
    </div>
    ${FS.engine ? `<div class="enginebar ${FS.engine === "wiztree" || FS.engine === "mft" ? "fast" : ""}">
      <b>${FS.engine === "wiztree" ? t("fs.mftFast2","WizTree MFT 加速")
          : FS.engine === "mft" ? t("fs.mftOwn2","MFT 直读加速")
          : FS.engine === "parallel" ? t("fs.parallel","并行扫描")
          : t("fs.psWalk","PowerShell 递归扫描")}</b>
      <span>${FS.engine_rows != null
        ? (FS.engine === "parallel" ? t("fs.parallelStat","{n} 项 · {s} 秒 · 跳过 {k} 个链接或无法读取的项目").replace("{k}", FS.skipped)
            : FS.engine === "mft"
            ? t("fs.mftOwnStat","MFT 直读 {n} 条记录，解析 {s} 秒")
            : t("fs.mftStat","WizTree · {n} 项 · 读取及解析 {s} 秒"))
            .replace("{n}", Number(FS.engine_rows).toLocaleString())
            .replace("{s}", String(FS.engine_secs))
        : esc(FS.engine_note || "")}</span>
      ${FS.engine === "powershell"
        ? t("fs.psHint","<span>未提权且未安装 WizTree</span>")
        : ""}
    </div>` : ""}
    <div style="margin-top:15px;padding-top:13px;border-top:1px solid var(--line)">
      <div class="clbar">
        <i class="c" style="width:${(cleanSum/mix*100).toFixed(1)}%"></i>
        <i class="k" style="width:${((keepSum+unkSum)/mix*100).toFixed(1)}%"></i>
      </div>
      <div class="cllegend">
        <span><em style="background:var(--ok)"></em>${t("badge.clean","可清理")} ${fmt(cleanSum)}</span>
        <span><em style="background:var(--danger)"></em>${t("badge.keep","建议保留")} ${fmt(keepSum)}</span>
        <span><em style="background:var(--dim2)"></em>${t("badge.unk","未识别")} ${fmt(unkSum)}</span>
      </div>
    </div>`;

  // fsOverview 重建后 #dwDock 是空的：立刻重画组件槽，图表搬进环右侧
  // （drawDiskTrend 自己会选主并清掉卡内 #dwHome 的空壳，防止 ID 重影）
  drawDiskTrend();

  // 面包屑 + 返回上一级
  const crumbs = [`<span class="cb${fsStack.length ? "" : " cur"}" data-i="-1">${esc(FS.drive)}: ${t("st.driveSuffix","盘")}</span>`];
  fsStack.forEach((s, i) => {
    crumbs.push('<span class="sep">›</span>');
    crumbs.push(`<span class="cb${i === fsStack.length - 1 ? " cur" : ""}" data-i="${i}">${esc(s.name)}</span>`);
  });
  $("fsNav").innerHTML = `
    ${cur ? `<div class="upcard" id="fsUp">
        <span class="ua">↑</span>
        <span class="ut"><span class="un">${t("fs.upLevel","返回上一级")}</span>
          <span class="us">${esc(fsStack.length > 1 ? fsStack[fsStack.length - 2].name : FS.drive + ": " + t("st.driveSuffix","盘"))}</span></span>
      </div>` : ""}
    <div class="crumbs">${crumbs.join("")}</div>
    <div class="drillhint">${t("fs.curDir","当前目录：")}<b>${esc(cur ? cur.path : FS.drive + ":\\")}</b>
      · ${t("fs.levelStat","本层 {n} 项，合计 {v}").replace("{n}", here.length).replace("{v}", fmt(here.reduce((a, n) => a + n.size, 0)))}</div>`;

  $("fsNav").querySelectorAll(".cb").forEach(el => el.addEventListener("click", () => {
    const i = parseInt(el.dataset.i, 10);
    fsStack = i < 0 ? [] : fsStack.slice(0, i + 1);
    fsMode = "dirs";
    renderOverview();
    renderChart();
  }));
  const up = $("fsUp");
  if (up) up.addEventListener("click", () => {
    fsStack.pop(); fsMode = "dirs"; renderOverview(); renderChart();
  });
}

/** 下钻进入某个目录。
 *
 * 子项来源分两种：
 *   * 树里已经有这一层的节点 → 直接切视图（不请求服务端）；
 *   * 树里没有（受深度/体积门槛限制挡在外面）→ 向 /__oc__/subdirs 要一层。
 *     有 WizTree 加速时这一请求是查内存表，1 毫秒级；没有 WizTree 时
 *     后端退化为原生现扫，要等几百毫秒到数秒 —— 慢，但远比
 *     「点不动就只弹详情」有用，所以两条路都放开，只是给出不同提示。
 */
function _fsStackForNode(node) {
  const p = String(node.path || "").replace(/\//g, "\\").replace(/\\+$/, "");
  const parts = p.split("\\").filter(Boolean);
  if (parts.length <= 1) return [];
  const byPath = new Map((FS?.nodes || []).map(n => [normKey(n.path), n]));
  const out = [];
  for (let i = 1; i < parts.length; i++) {
    const curPath = parts.slice(0, i + 1).join("\\");
    const hit = byPath.get(normKey(curPath));
    const isLast = i === parts.length - 1;
    out.push({
      path: isLast ? node.path : (hit ? hit.path : curPath),
      name: isLast ? node.name : (hit ? hit.name : parts[i]),
      size: isLast ? node.size : (hit ? hit.size : 0),
    });
  }
  return out;
}

async function fsDrill(node) {
  if (!node) return;
  if (node.type !== "dir") { showDetail(node); return; }
  // 聚合组的子项是纯前端合成（FS.hiddenKids），不请求服务端
  if (node.hidden_group) {
    fsStack.push({ path: node.path, name: node.name, size: node.size });
    fsMode = "dirs";
    renderOverview();
    renderChart();
    return;
  }
  const key = normKey(node.path);
  const hasKids = !!(FS.kids && FS.kids[key] && FS.kids[key].length);
  const prevStack = fsStack;
  fsStack = _fsStackForNode(node);
  fsMode = "dirs";
  renderOverview();
  if (!hasKids) {
    if (!FS.subdir_ready) {
      $("fsChart").innerHTML = '<div class="loading" style="margin:0">' +
        `<span class="spin"></span>${t("fs.noWiztreeOnTheFly","未启用 WizTree 加速，正在现场扫描该目录（可能需要几秒）…")}</div>`;
    }
    const targetFs = FS;
    await loadSubLevel(node);
    if (FS !== targetFs) return;
    const got = !!(FS && FS.kids && FS.kids[key] && FS.kids[key].length);
    if (!got) {
      // 拉不到子项（空目录/无权限）：恢复原层级栈并弹详情，别让用户面对空层发愣
      fsStack = prevStack;
      renderOverview();
      renderChart();
      showDetail(node);
      return;
    }
  }
  renderChart();
}

/** 按需拉取某一层的子项，合并进 FS.nodes/FS.kids，使下钻不受树深限制。 */
async function loadSubLevel(node) {
  const targetFs = FS;
  if (!targetFs) return;
  const key = normKey(node.path);
  if (targetFs.kids && targetFs.kids[key] && targetFs.kids[key].length) return;
  try {
    const res = await fetch(`${API}/__oc__/subdirs?drive=${
      encodeURIComponent(targetFs.drive || "")}&path=${
      encodeURIComponent(node.path)}&limit=400&lang=${langParam()}`);
    const r = await res.json();
    if (FS !== targetFs || r.error || !(r.children || []).length) return;
    const added = r.children.map(c => ({
      ...c, id: targetFs.nodes.length + Math.random(),
      parent: key, depth: node.depth + 1,
      size_h: c.size_h,
      has_children: !!c.can_drill,
    }));
    targetFs.nodes = targetFs.nodes.concat(added);
    added.forEach(n => {
      const k = String(n.parent || "").toLowerCase();
      if (!targetFs.kids[k]) targetFs.kids[k] = [];
      targetFs.kids[k].push(n);
    });
  } catch (e) { /* 拉不到就保持空层，界面会说明 */ }
}

function renderChart() {
  if (!FS) return;
  const parts = fsLayerParts();
  const here = parts.vis;
  // 顶层 vs 全盘最大重合检测：盘根层级上，
  // 「全盘最大项目」（剔除容器目录后的目录实体，按体积降序前 30）若与
  // 「顶层」的目录列表逐项相同（同路径同体积），两份列表就是同一信息的
  // 两种说法 —— 隐藏「全盘最大项目」页签、选中它时按顶层渲染。
  // 下钻带入深层节点、或扫出顶层之外的大项后，两份列表自然分化，页签恢复。
  let biggestMerged = false;
  if (fsStack.length === 0 && FS) {
    const sig = l => l.map(n => normKey(n.path) + ":" + n.size).join("|");
    const bigRows = FS.nodes.filter(n => n.type === "dir" && n.depth >= 1
      && n.size > 0 && !BIG_CONTAINERS.has(n.name.toLowerCase())
      && !n.in_game_body && !n.hidden_sys)
      .sort((a, b) => b.size - a.size).slice(0, 30);
    const topDirs = here.filter(n => n.type === "dir" && n.size > 0)
      .sort((a, b) => b.size - a.size).slice(0, 30);
    biggestMerged = sig(bigRows) === sig(topDirs);
  }
  if (fsMode === "biggest" && biggestMerged) fsMode = "dirs";
  let rows;
  if (fsMode === "clean") rows = FS.nodes.filter(n => n.cleanable && !n.in_game_body && !n.hidden_sys);
  else if (fsMode === "files") rows = here.filter(n => n.type === "file");
  else if (fsMode === "hidden") {
    // 隐藏项：Explorer 默认看不见的那些（带 Hidden 属性，或 NTFS 元文件）。
    // 跨全部层级取，带上所在位置，方便直接判断「这是哪个盘/目录的」。
    // 按路径去重：下钻时 /subdirs 会把已经出现在树里的同一目录再补一份，
    // 不过滤就会在页签里看到重复行。
    const seen = new Set();
    rows = FS.nodes.filter(n => {
      if (!n.hidden_sys) return false;
      const k = normKey(n.path);
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    });
    // 隐藏项合并展示——不再逐行平铺，合成一行汇总
    // （可展开成员），成员按体积降序、可清理优先。
    rows.sort((a, b) => ((b.cleanable ? 1 : 0) - (a.cleanable ? 1 : 0))
      || ((b.size || 0) - (a.size || 0)));
    // 合并展示：一行汇总 + 可展开成员（成员行复用主列表 vrow 渲染）
    const hSize = rows.reduce((a, n0) => a + (n0.size || 0), 0);
    const hAgg = {
      name: t("fs.hiddenAggName", "系统隐藏项"), hidden_agg: true,
      agg_count: rows.length, agg_members: rows.slice(0, 40),
      path: "__oc_hidden_tab__", type: "dir", depth: 1,
      size: hSize, size_h: fmt(hSize), modified: "", recognized: false,
      cleanable: false, category: "", hidden_sys: true,
    };
    rows.splice(0, rows.length, hAgg);
    // 2026-11-17 修复：隐藏页签的汇总行此前无法展开——hidden 分支每次
    // 重渲染都会覆盖 rows，hiddenAggOpen 的成员注入从未生效。补上注入。
    if (hiddenAggOpen) {
      rows.splice(1, 0, ...hAgg.agg_members.map(m => ({ ...m, hid_member: true })));
    }
  }
  else if (fsMode === "biggest") {
    // 全盘最大项目：纯按体积降序，把中间容器（steamapps/common 等）剔掉，
    // 因为容器名对用户没有意义，它的子项才是实体。
    // 默认扫描 1 层（2026-10-15 起）时只有首层节点，这里从 depth>=1 起取，
    // 否则该视图在默认档位下会是空的；容器过滤照常生效。
    // 隐藏项不单独出现，由下面的合并行承接。
    rows = FS.nodes.filter(n => n.type === "dir" && n.depth >= 1 && n.size > 0
      && !BIG_CONTAINERS.has(n.name.toLowerCase()) && !n.in_game_body && !n.hidden_sys);
  }
  else rows = here;
  // 排序方式可选：默认按占用降序；「按名称」用中文locale排序（2026-10-13
  // 设计约束下钻后支持其他排序方式）。全部视图取前 30。
  // 聚合组（hidden_group）不受 size>0 门槛约束：组员的体积可能全是 0
  // （快速扫描量不出隐藏系统文件），但组本身必须可见，否则归组形同虚设。
  // 「隐藏项」页签同理：NTFS 元文件与未量出体积的隐藏目录也要列出来，
  // 否则用户会觉得「明明有隐藏项却没显示」。
  const keepZero = n => n.hidden_group || fsMode === "hidden" || fsMode === "dirs" || fsMode === "files";
  const rowCap = (fsMode === "dirs" || fsMode === "files") ? 100 : 30;
  rows = rows.filter(n => n.size > 0 || keepZero(n))
    .sort(FS_SORT === "name"
      ? (a, b) => String(a.name).localeCompare(String(b.name), "zh-Hans-CN")
      : (a, b) => b.size - a.size)
    .slice(0, rowCap);

  // 隐藏项合并行：主列表（本层/全盘最大/全部可清理）
  // 不再出现单独的系统隐藏项 —— 合成一行「隐藏项（n 项）」，点击就地展开
  // 成员、再点收起，不需要跳页也没有「返回上一层」的负担。
  // 「隐藏项」页签保留（跨层级全量视图，点页签随时看全部）。
  if (fsMode === "dirs" || fsMode === "biggest" || fsMode === "clean") {
    let hid;
    if (fsMode === "dirs") hid = parts.hid;   // 本层的隐藏项（自定义组已优先收编自己的成员）
    else {
      const seen = new Set(); hid = [];
      FS.nodes.forEach(n => {
        if (!n.hidden_sys) return;
        const k = normKey(n.path);
        if (!seen.has(k)) { seen.add(k); hid.push(n); }
      });
    }
    if (hid.length) {
      const aggSize = hid.reduce((a, n) => a + (n.size || 0), 0);
      const aggRow = {
        name: t("fs.hiddenAggName", "系统隐藏项"), hidden_agg: true,
        badge_label: t("fs.hiddenAggBadge", "系统隐藏"),
        agg_count: hid.length,
        agg_members: hid.sort((a, b) => (b.size || 0) - (a.size || 0)).slice(0, 30),
        path: "__oc_hidden_agg__", type: "dir", depth: 1,
        size: aggSize, modified: "", recognized: false, cleanable: false,
        category: "", size_h: "",
      };
      // 按当前排序插到应有位置；展开状态下成员行在重渲染里紧跟其后
      let at = FS_SORT === "name"
        ? rows.findIndex(r => String(r.name).localeCompare(aggRow.name, "zh-Hans-CN") > 0)
        : rows.findIndex(r => r.size < aggRow.size);
      if (at < 0) at = rows.length;
      rows.splice(at, 0, aggRow);
      if (hiddenAggOpen) {
        rows.splice(at + 1, 0,
          ...aggRow.agg_members.map(m => ({ ...m, hid_member: true })));
      }
    }
  }

  const modes = [
    ["dirs", fsStack.length ? t("fs.this","本层（{n}）").replace("{n}", here.length) : t("fs.top","顶层（{n}）").replace("{n}", here.length)],
    ["biggest", t("fs.biggest","全盘最大项目")],
    ["files", t("fs.filesOnly","只看文件")],
    ["clean", t("fs.allClean","全部可清理（{n}）").replace("{n}", FS.nodes.filter(n => n.cleanable).length)],
    // 隐藏项页签：与「全部可清理」同一形态（跨层级），但内容是本盘所有
    // Explorer 默认不显示的项。0 项时仍显示页签（带 0），避免用户以为功能没了。
    // 计数按路径去重：下钻时 /subdirs 会把树里已有的同一目录再补一份，
    // 不去重就会出现「页签写 14 项、实际只列出 12 行」的自相矛盾。
    ["hidden", t("fs.hiddenTab","系统隐藏项（{n}）").replace("{n}",
      new Set(FS.nodes.filter(n => n.hidden_sys).map(n => normKey(n.path))).size)],
  // 顶层与全盘最大显示结果相同（biggestMerged）时隐藏「全盘最大项目」页签，
  // 两份列表合并为一份 —— 与上面 renderChart 的回落逻辑配套。
  ].filter(([k]) => !(k === "biggest" && biggestMerged));
  $("fsModes").innerHTML = modes.map(([k, label]) =>
    `<span class="seg${fsMode === k ? " on" : ""}" data-m="${k}">${esc(label)}</span>`).join("");
  $("fsModes").querySelectorAll(".seg").forEach(s =>
    s.addEventListener("click", () => {
      fsMode = s.dataset.m;
      hiddenAggOpen = false;
      if (fsMode === "biggest" && fsStack.length) {
        fsStack = [];
        renderOverview();
      }
      renderChart();
    }));
  // 排序方式切换（持久到 localStorage，跨会话记住偏好）
  $("fsSort").innerHTML = [
    ["size", t("sort.size","按占用")], ["name", t("sort.name","按名称")],
  ].map(([k, label]) =>
    `<span class="seg${FS_SORT === k ? " on" : ""}" data-s="${k}">${esc(label)}↓</span>`).join("");
  $("fsSort").querySelectorAll(".seg").forEach(s =>
    s.addEventListener("click", () => {
      FS_SORT = s.dataset.s;
      try { localStorage.setItem("oc_fs_sort", FS_SORT); } catch (_) {}
      renderChart();
    }));

  if (!rows.length) {
    // 本层真的没有可显示的项。注：2026-10-30 起本层隐藏项会合成一行显示，
    // 「剩下的全是隐藏项」的场景已经由合并行承接，不会再走到空态。
    $("fsChart").innerHTML = '<div class="empty" style="margin:0">' +
      (fsMode === "hidden"
        ? t("fs.emptyHidden","本盘没有扫到默认隐藏的项。若确认存在（例如 $RECYCLE.BIN），可能是当前扫描档位较浅：换个更大的扫描深度或全盘扫描再看。")
        : t("fs.emptyLayer","本层没有超过 {h} 的子项。").replace("{h}", esc(FS.min_child_h)) +
          (fsStack.length ? "" : t("fs.emptyLayerTail","可切换上面的视图，或点返回上一级。"))) + '</div>';
    return;
  }

  // 基准必须取本视图的最大项，而不是首行 —— 「按名称」排序时首行是字母序
  // 最前的，往往是个小项：所有比它大的行全部被钳到 100%，整列柱条一样长
  // 。
  const maxSize = Math.max(1, ...rows.map(r => r.size || 0));
  $("fsChart").innerHTML = rows.map((it, idx) => {
    // 徽章与柱条共用同一个「有效类别」（rowKind）：显式标签样式 > 徽章文字
    // 是三档标准文案时按文字推断 > 识别结果。用户改标签（如改成「可清理」）
    // 后，徽章底色与柱条颜色一起跟着走（2026-10-14 用户确认：柱条要跟随
    // 标签改变）。注意两套类名不同：徽章用 clean/keep/unk，行（柱条）用
    // c-clean/c-keep/c-unknown —— 直接把 kind 当行类会让柱条失去配色，
    // 全部回落成默认蓝渐变（356b995 踩过的坑）。
    const kind = rowKind(it);
    const cls = "c-" + (kind === "unk" ? "unknown" : kind);
    const badgeText = it.badge_label
      || (!it.recognized ? t("badge.unk","未识别") : (it.cleanable ? t("badge.clean","可清理") : t("badge.keep","建议保留")));
    const safeColor = (typeof it.custom_color === "string" && /^#[0-9a-fA-F]{6}$/.test(it.custom_color)) ? it.custom_color : "";
    const badge = `<span class="vbadge ${kind}"${safeColor
      ? ` style="background:${safeColor};border-color:${safeColor};color:#fff"`
      : ""}>${esc(badgeText)}</span>`;
    const pinBadge = it.pinned
      ? `<span class="vbadge clean" title="${t("fs.pinnedTitle","已提级：固定显示在排行顶层，右键可取消")}">${t("fs.pinned","已提级")}</span>` : "";
    // 整目录永久排除（#36）：仍占行显示（用户要看它占多少），但徽章换掉、禁勾选
    const exBadge = it.excluded
      ? `<span class="vbadge keep" title="${t("fs.excludedTitle","已永久排除：不进清理清单。右键 → 自定义释义可取消。")}">${t("fs.excluded","已排除")}</span>` : "";
    const w = Math.max(2, (it.size / maxSize * 100)).toFixed(1);
    const drillable = !!it.can_drill;
    // 2026-10-13：**所有行都可勾选** —— 「建议保留 / 未识别」不再是勾选禁区。
    // 用户看过内容、明确要删的目录不该被工具拦死；对应的安全约束转移到
    // 确认弹窗（明确提示包含非推荐项）与服务端（系统目录保护、占用预检照常）。
    const canCheck = !it.hidden_group && !it.hidden_agg && !it.excluded;   // 纯前端合成项与已排除项，勾选没有服务端对应物
    const rowChecked = canCheck &&
      (it.target_id ? selected.has(it.target_id) : selPaths.has(it.path));
    // 全盘视图里必须显示它在哪里，否则只看到一个名字不知道归属
    const loc = (fsMode === "biggest" || fsMode === "hidden") && !it.hidden_agg
      ? it.path.replace(/\\[^\\]+$/, "") + "\\" : "";
    // data-can-drill：点它会下钻而不是弹详情。渲染断言要靠它挑出「会弹详情」
    // 的叶子目录 —— 否则随手取一行可能触发下钻，测出来的结论就是错的。
    // 每行都留一个「详情」按钮：以前目录点不动才会弹详情，开了 WizTree 之后
    // 几乎所有目录都能下钻，于是**详情入口消失了**（细分查看就藏在详情里）。
    // 所以详情必须是显式按钮，不能只靠「点不动」这个副作用。
    // 每一行都支持：如果点击「就地展开」小按钮（或带有可展开能力），
    // 就在本行下方无感内联展示子项树，无需生硬跳转切页，也可以无限层级层层往下就地展开！
    // 行名完全忠实于磁盘上的原始目录名；识别出的中文名（若有）放到下方说明行
    // 2026-10-14 去重升级：一行只给一个可读名 —— display_name 优先，没有再用
    // title，两者不再并排出现。此前的精确相等判重（display_name === title）
    // 追不完「文明 6」vs「文明 VI」这类同义但字面不等的重复，从结构上消除：
    // 有 display_name 时 title 不显示（「Steam 游戏库」等归属信息由行尾的
    // 「· Steam 库 / · 游戏库」后缀承担，不丢信息）。
    const midName = (it.display_name && it.display_name !== it.name)
      ? it.display_name
      : (it.title && it.title !== it.name ? it.title : "");
    return `
    <div class="vrow-wrap${it.hidden_agg ? " hagg" : ""}${it.hid_member ? " hidm" : ""}" data-path="${esc(it.path)}"${(it.hidden_group || it.hidden_agg) ? ' data-synth="1"' : ""}>
      <div class="vrow ${cls}" data-i="${idx}" data-can-drill="${drillable ? 1 : 0}">
        <div class="vtop">
          ${canCheck ? `<input type="checkbox" class="rowsel" data-path="${esc(it.path)}" data-clean="${it.cleanable ? 1 : 0}"${it.target_id ? ` data-tid="${esc(it.target_id)}"` : ""}${rowChecked ? " checked" : ""} title="${t("fs.tickTitle","勾选这项参与清理")}">` : ""}
          ${drillable && !it.hidden_group && !it.hidden_agg ? `<button class="tiny ghost expinline" data-tree="${idx}" title="${t("sub.expandTitle","就地展开查看子目录")}">${t("sub.expand","展开 ▾")}</button>` : ""}
          <span class="fname">${esc(it.name)}${it.hidden_agg ? t("fs.hiddenAggCount","（{n} 项）").replace("{n}", it.agg_count) : ""}${badge}${pinBadge}${exBadge}${
            it.hidden_agg ? `<span class="vagg">${hiddenAggOpen ? t("sub.collapse","收起 ▴") : t("sub.expand","展开 ▾")}</span>`
            : drillable ? `<span class="vgo">${t("fs.drillHint","点开看子项 ›")}</span>` : ""}</span>
          ${!it.hidden_group && !it.hidden_agg ? `<button class="tiny ghost rowgrp" data-grp="${idx}" title="${t("fs.grpTitle","把这项归进自定义聚合组")}">${t("fs.grp","归档")}</button>` : ""}
          ${it.custom_group ? `<button class="tiny ghost rowgrp" data-grp="${idx}" title="${t("fs.grpMgrTitle","管理这个聚合组的成员与名称")}">${t("fs.grpMgr","管理")}</button>` : ""}
          ${!it.hidden_agg ? `<button class="tiny ghost rowinfo" data-info="${idx}">${t("fs.detailBtn","详情")}</button>` : ""}
          <span class="fsize">${fmt(it.size)}</span>
        </div>
        <div class="vtrack"><i class="vfill" style="width:${w}%${safeColor ? `;background:${safeColor}` : ""}"></i></div>
        <div class="vtop vdesc" style="margin:5px 0 0">
          <span class="vcat">${it.hidden_agg ? esc(t("fs.hiddenAggDesc","资源管理器默认不显示的项，点击展开逐项查看"))
            : `${midName ? esc(midName) + " · " : ""}${it.category ? esc(catLabel(it.category)) : ""}${
            it.steam_game ? ` · ${t("sf.steamGame","Steam 游戏")}` : ""}${
            it.steam_library ? ` · ${t("sf.steamLib","Steam 库")}` : ""}${
            it.game_platform === "epic" ? ` · ${t("sf.epicGame","Epic 游戏")}` : ""}${
            it.game_platform === "gog" ? ` · ${t("sf.gogGame","GOG 游戏")}` : ""}${
            it.game_library ? ` · ${t("sf.gameLib","游戏库")}` : ""}${
            it.type === "file" ? ` · ${t("sf.file","文件")}` : ` · ${t("sf.dir","目录")}`}`}${
            loc ? ` · ${t("sf.locatedAt","位于 {v}").replace("{v}", esc(loc))}` : ""}</span>
        </div>
      </div>
      <div class="vrow-kids" id="vk_${idx}"></div>
    </div>`;
  }).join("");
  $("fsChart").querySelectorAll(".vrow").forEach(el =>
    el.addEventListener("click", ev => {
      if (ev.target.closest("[data-info]") || ev.target.closest(".expinline")
          || ev.target.closest(".rowsel") || ev.target.closest(".rowgrp")) return;
      const node = rows[+el.dataset.i];
      // 隐藏项合并行：点击就地展开/收起成员（不发请求，成员都在内存里）
      if (node && node.hidden_agg) { hiddenAggOpen = !hiddenAggOpen; renderChart(); return; }
      fsDrill(node);
    }));
  $("fsChart").querySelectorAll(".rowgrp").forEach(b =>
    b.addEventListener("click", ev => {
      ev.stopPropagation();
      openGroupDialog(rows[+b.dataset.grp]);
    }));
  // 勾选与展开互不影响：勾选框只改选择集，绝不触发行的下钻；
  // 行点击/下钻重绘时勾选状态从集合回填，不随渲染丢失。
  $("fsChart").querySelectorAll(".rowsel").forEach(cb =>
    cb.addEventListener("change", () => {
      const tid = cb.dataset.tid;
      // 树行的 target_id 未必在 SCAN 里（如自动发现项 auto-*：/state 的
      // targets 不含它们、扫描也不产 SCAN 条目）——此时回退按路径清理，
      // 服务端照常重新识别校验。否则 selTotal 计 0 B、confirmDialog 读
      // SCAN[id].size 直接抛 TypeError，按钮看起来「点了没反应」。
      if (tid && SCAN[tid]) setSel(tid, cb.checked);
      else if (cb.checked) selPaths.add(cb.dataset.path);
      else selPaths.delete(cb.dataset.path);
      updateFooter();
    }));
  $("fsChart").querySelectorAll(".expinline").forEach(b =>
    b.addEventListener("click", ev => {
      ev.stopPropagation();
      const wrap = b.closest(".vrow-wrap");
      const idx = +b.dataset.tree;
      toggleInlineKids(wrap, rows[idx], b);
    }));
  $("fsChart").querySelectorAll("[data-info]").forEach(b =>
    b.addEventListener("click", ev => {
      ev.stopPropagation();
      showDetail(rows[+b.dataset.info]);
    }));
  // 右键行：自定义徽章文字与下方说明（保存为用户覆盖，跨会话生效）
  $("fsChart").querySelectorAll(".vrow-wrap").forEach(wrap =>
    wrap.addEventListener("contextmenu", ev => {
      ev.preventDefault();
      const vrow = wrap.querySelector(".vrow");
      if (!vrow) return;
      const it = rows[+vrow.dataset.i];
      if (!it || it.hidden_agg) return;   // 合成行没有磁盘对应物，谈不上覆盖
      openRowOverride(it);
    }));
  pinPanelSizing();
}

/** 吸顶头「钉住后不再随内容走」：把占用排行面板的
 *  最小高度撑到与左栏可视高度一致。内容不足时（本层 0 项、空目录）底部
 *  **留白填充** —— 展开子项数量变化也不会让面板高度跌破一屏，吸顶头因此
 *  不会中途脱落跳变，UI 保持线性；向上滚回模块顶之前它始终钉着。
 *  用 JS 写实际像素而不是 calc(100vh)：界面按窗口宽度分档 zoom，
 *  calc 在缩放上下文里换算不可靠（100vh 会被 zoom 再乘一次）。 */
function pinPanelSizing() {
  try {
    const col = $("leftcol"), chart = $("fsChart");
    const panel = chart && chart.closest(".panel");
    if (panel) panel.style.minHeight = Math.max(col.clientHeight, 400) + "px";
  } catch (_) {}
}

/* ============ 行右键：自定义徽章文字与下方说明（用户覆盖，持久化） ============
   2026-10-13 用户需求：「建议保留和未识别以及下方的说明要可自定义更改
   （可以右键更改），且要保存自定义更改」。
   覆盖键用归一化小写路径 —— 扫描行的「身份」就是那个目录本身；
   徽章文字进 badge_label、说明进 note，后端 mk() 用同一套键在扫描时套用，
   本地同步改节点对象让显示立即生效（不必重扫）。这只是你自己看的显示文字：
   不改变工具的风险判定，更不会把「建议保留」变成「可清理」。 */
/* normOvKey 曾在此处有一份独立实现，与 normKey 契约漂移（少做 /→\ 全量
   替换）。2026-10-20 审计后删除：路径归一化契约全站只此 normKey 一份。 */
/* 行的「有效显示类别」：徽章文字、徽章底色、柱条颜色三者都由它决定。
   优先级：用户显式选的标签样式（label_kind）> 徽章文字恰好是三档标准文案
   （中文或英文，中英都收 —— 用户在中文界面填的字不会因切到英文界面失效）
   > 识别结果（未识别/可清理/建议保留）。文字、底色与柱条永远一致。 */
function rowKind(it) {
  if (it && it.label_kind) return it.label_kind;
  const lbl = String((it && it.badge_label) || "").trim();
  const std = {
    clean: [t("badge.clean", "可清理"), "可清理"],
    keep: [t("badge.keep", "建议保留"), "建议保留"],
    unk: [t("badge.unk", "未识别"), "未识别"],
  };
  for (const k of Object.keys(std)) if (std[k].includes(lbl)) return k;
  return !(it && it.recognized) ? "unk" : (it.cleanable ? "clean" : "keep");
}
/* 分类短词显示映射（i18n L3）：数据里的 category 是中文短词，英文界面
   显示时换成英文；映射表没有的键原样显示。纯显示，不影响分组与判定。 */
const CAT_EN = {
  "AI 模型": "AI models", "下载": "Downloads", "个人数据": "Personal data",
  "个人文件": "Personal files", "临时文件": "Temp files", "云盘": "Cloud drives",
  "创作": "Creative", "创作数据": "Creative data", "创作软件": "Creative apps",
  "办公": "Office", "包管理器": "Package managers", "压缩包": "Archives",
  "回收站": "Recycle Bin", "备份": "Backups", "安装包": "Installers",
  "开发": "Development", "文档": "Documents", "显卡缓存": "GPU caches",
  "模拟器": "Emulators", "浏览器": "Browsers", "游戏": "Games",
  "系统": "System", "缓存": "Caches", "缩略图": "Thumbnails",
  "未识别": "Unrecognized", "其它": "Other",
  "聊天软件": "Chat apps", "自定义目录": "Custom folders", "虚拟机": "Virtual machines",
  "视频": "Video", "诊断": "Diagnostics", "软件": "Software",
  "通用": "General", "镜像": "Disk images", "音乐": "Music", "音频": "Audio",
};
function catLabel(c) {
  if (!c) return c;
  return i18nLocale() === "en" ? (CAT_EN[c] || c) : c;
}

/* 预设名称与描述的英文映射（i18n L3）：presets 的 label/desc 存在
   targets.json 里是中文；英文界面按 id 换英文显示，映射没有的 id 原样。
   纯显示，不影响预设的勾选逻辑。 */
const PRESET_EN = {
  "safe": {
    label: "Safe cleanup",
    desc: "Only caches and temp files that rebuild automatically; skips the Recycle Bin and anything needing admin rights."
  },
  "deep": {
    label: "Deep clean",
    desc: "Safe cleanup plus shader caches, thumbnail caches, crash dumps and system logs. First run is a bit slower — everything rebuilds automatically."
  },
  "dev": {
    label: "Developer cleanup",
    desc: "Only package manager caches (uv / pip) — for tight disks when you don't want to lose browser caches. Reinstalling dependencies afterwards re-downloads."
  },
  "recycle": {
    label: "Recycle Bin only",
    desc: "Selects only the Recycle Bin and empties it drive by drive. Expand it to pick single large files to delete."
  },
  "none": {
    label: "Deselect all",
    desc: "Clears every checkmark."
  },
};
function presetLabel(p) {
  const en = i18nLocale() === "en" && PRESET_EN[p.id];
  return (en && en.label) || p.label || p.id;
}
function presetDesc(p) {
  const en = i18nLocale() === "en" && PRESET_EN[p.id];
  return (en && en.desc) || p.desc || "";
}

/* 资源包名称/描述与类型标签的英文映射（i18n L3）：元数据存在各包 JSON
   里是中文；英文界面按包 id / type 换英文显示，映射没有的原样。
   纯显示，不影响包的加载与启用。 */
const PACK_EN = {
  "apps-common": {
    name: "Common app caches",
    desc: "Cache and data folders of common software — dev tools, chat apps, creative suites, GPU drivers. Separates \"cache, safe to clean\" from \"data, don't touch\" so chat history, model files and project assets are never mistaken for junk."
  },
  "explanations": {
    name: "General explanations",
    desc: "Deeper explanations for the built-in general categories (caches, logs, download folders, installers and so on): what it is, what happens if deleted, when to keep it. Only covers explanatory text — the cleanable verdict always stays with the built-in knowledge base."
  },
  "games-platform": {
    name: "Steam / Epic / GOG folders",
    desc: "Entry-by-entry explanations of the three game platforms' library folders, download caches, shader caches, Workshop content, saves and more. Answers \"what is this tens-of-GB folder and can it be deleted\"."
  },
  "games-titles": {
    name: "Game names & explanations",
    desc: "Well-known games' display names and per-game explanations. When matched, the disk tree and detail dialogs show the localized name directly. Matches are restricted to Steam library (steamapps\\common) or platform install paths to avoid false positives."
  },
  "windows-system": {
    name: "Windows system items",
    desc: "Entry-by-entry explanations of Windows' own folders and system files: what it is, whether it rebuilds, the impact of deleting, when to keep it. Fills in the built-in rules whose notes are brief."
  },
};
const PACK_TYPE_EN = { "apps": "Apps", "games": "Games", "system": "System", "custom": "Custom" };
function packName(p) {
  const en = i18nLocale() === "en" && PACK_EN[p.id];
  return (en && en.name) || p.name || p.id;
}
function packDesc(p) {
  const en = i18nLocale() === "en" && PACK_EN[p.id];
  return (en && en.desc) || p.description || "";
}
function packTypeLabel(p) {
  if (i18nLocale() !== "en") return p.type_label;
  return PACK_TYPE_EN[p.type] || p.type_label;
}
async function openRowOverride(node) {
  if (!node || !node.path) return;
  const key = normOvKey(node.path);
  let cur = {};
  try {
    const res = await fetch(`${API}/__oc__/overrides`);
    const data = await res.json();
    cur = (data.targets || {})[key] || {};
  } catch (_) { /* 读不到就当没有覆盖 */ }
  $("modal").innerHTML = `
    <h2>${t("ov.title","自定义显示 —— {n}").replace("{n}", esc(node.name))}</h2>
    <div class="mbody">
      <div style="color:var(--dim2);font-size:12px;margin-bottom:10px;overflow-wrap:anywhere">${esc(node.path)}</div>
      <label style="display:block;font-size:13px;margin:8px 0 4px">${t("ov.badgeLabel","徽章文字（留空恢复默认「可清理 / 建议保留 / 未识别」，最多 16 字）")}</label>
      <input id="ovLabel" style="width:100%" maxlength="16" value="${esc(cur.label || "")}"
             placeholder="${t("ov.badgePh","例如：我的下载，先留着")}">
      <label style="display:block;font-size:13px;margin:12px 0 6px">${t("ov.kindLabel","标签样式（点选；徽章底色与柱条颜色一起跟随）")}</label>
      <div class="segbtns" id="ovKindChips">
        <button type="button" class="seg" data-k="">${t("ov.follow","跟随识别结果")}</button>
        <button type="button" class="seg" data-k="clean">${t("badge.clean","可清理")}</button>
        <button type="button" class="seg" data-k="unk">${t("badge.unk","未识别")}</button>
        <button type="button" class="seg" data-k="keep">${t("badge.keep","建议保留")}</button>
        <button type="button" class="seg" data-k="color">${t("ov.kColor","自定义颜色")}</button>
      </div>
      <div id="ovColorRow" style="display:none;margin-top:8px">
        <input type="color" id="ovColor" value="${esc(cur.color || "#60a5fa")}"
               style="width:52px;height:28px;padding:0;border:1px solid var(--line);border-radius:6px;background:none;cursor:pointer">
        <span style="font-size:12px;color:var(--dim2);margin-left:6px">${t("ov.colorNote","徽章与柱条都用这个颜色")}</span>
      </div>
      <label style="display:block;font-size:13px;margin:12px 0 4px">${t("ov.noteLabel","下方说明（已填入当前说明，直接编辑即可；清空恢复识别结果，最多 120 字）")}</label>
      <textarea id="ovNote" rows="3" style="width:100%" maxlength="120"
                placeholder="${t("ov.notePh","写在这里会替换行下方的说明文字")}">${esc(cur.note || node.title || "")}</textarea>
      <label style="display:flex;align-items:flex-start;gap:8px;margin:14px 0 4px;font-size:13px;cursor:pointer">
        <input type="checkbox" id="ovPin" style="margin-top:2px"${cur.pin ? " checked" : ""}>
        <span><b>${t("ov.pinLabel","提级到排行顶层")}</b><span style="color:var(--dim2);font-size:12px">
          ${t("ov.pinDesc","（把这个深层目录固定显示在占用排行第一层，不用一层层点下去找；取消勾选即恢复。标记保存在本机自定义数据里，随迁移数据一起走）")}</span></span>
      </label>
      <div style="color:var(--dim2);font-size:12px;margin-top:8px">
        ${t("ov.warn","注意：标签样式与颜色只是你给自己看的显示偏好，不改变工具对这个目录的风险判定，也不会把「建议保留」变成「可清理」的自动勾选行为。")}</div>
    </div>
    <div class="mfoot">
      <button id="ovDel" class="ghost">${t("ov.resetBtn","恢复默认")}</button>
      <button id="ovCancel" class="ghost">${t("ov.cancel","取消")}</button>
      <button id="ovSave" class="primary">${t("ov.save","保存")}</button>
    </div>`;
  $("mask").classList.add("on");
  // 标签样式 chip：点选即生效预览（保存才持久化）；选「自定义颜色」才出现色板。
  // 文字与样式保持一致：徽章文字为空或原本就是三档标准文案时，跟着所选
  // 样式填入对应的默认文案，避免「文字可清理、底色建议保留」的错位。
  const chips = [...$("ovKindChips").querySelectorAll(".seg")];
  const STD_KIND_TEXT = {
    clean: t("badge.clean","可清理"),
    unk: t("badge.unk","未识别"),
    keep: t("badge.keep","建议保留"),
  };
  const setChip = k => {
    chips.forEach(c => c.classList.toggle("on", c.dataset.k === k));
    $("ovColorRow").style.display = k === "color" ? "" : "none";
  };
  setChip(cur.label_kind || (cur.color ? "color" : ""));
  chips.forEach(c => c.addEventListener("click", () => {
    setChip(c.dataset.k);
    const lbl = $("ovLabel");
    if (STD_KIND_TEXT[c.dataset.k]
        && (!lbl.value.trim() || Object.values(STD_KIND_TEXT).includes(lbl.value.trim()))) {
      lbl.value = STD_KIND_TEXT[c.dataset.k];
    }
  }));
  $("ovCancel").addEventListener("click", closeModal);
  $("ovDel").addEventListener("click", async () => {
    try {
      await fetch(`${API}/__oc__/overrides/delete`, { method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id: key }) });
    } catch (_) {}
    delete node.badge_label;
    if (node.note_override) { delete node.note_override; }
    delete node.label_kind;
    delete node.custom_color;
    if (node.pinned) {
      delete node.pinned;
      if (typeof FS !== "undefined" && FS && FS.nodes) {
        FS.nodes = FS.nodes.filter(n =>
          !(n.pinned && normKey(n.path) === key && n.depth === 1));
        buildKidsIndex(); renderOverview(); renderChart();
      }
    }
    closeModal(); renderChart(); toast(t("ov.resetDone","已恢复默认显示"));
  });
  $("ovSave").addEventListener("click", async () => {
    const label = $("ovLabel").value.trim();
    const note = $("ovNote").value.trim();
    const pin = $("ovPin").checked;
    const kindOn = document.querySelector("#ovKindChips .seg.on");
    const kindSel = kindOn ? kindOn.dataset.k : "";
    const label_kind = ["clean", "unk", "keep"].includes(kindSel) ? kindSel : "";
    const color = kindSel === "color" ? $("ovColor").value : "";
    try {
      const res = await fetch(`${API}/__oc__/overrides/set`, { method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id: key, label, note, pin, label_kind, color }) });
      const data = await res.json();
      if (data.error) throw new Error(data.error);
      if (label) node.badge_label = label; else delete node.badge_label;
      if (label_kind) node.label_kind = label_kind; else delete node.label_kind;
      if (color) node.custom_color = color; else delete node.custom_color;
      if (note) { node.title = note; node.note_override = true; }
      else if (node.note_override) { delete node.note_override; }
      // 提级本地即时生效，不必重扫：
      //   勾上 → 若树里还没有这个目录（浅层扫描没展开到），复制当前行
      //          的展示字段造一个顶层节点挂到盘根下；取消 → 从顶层移除。
      //   下次全盘扫描时后端会按 pin 标记自己注入，两边一致。
      const wasPinned = !!node.pinned;
      node.pinned = pin;
      if (typeof FS !== "undefined" && FS && FS.nodes && node.type === "dir") {
        if (pin && !wasPinned) {
          const exists = FS.nodes.some(n => normKey(n.path) === key);
          if (!exists) {
            const top = Object.assign({}, node, {
              parent: FS.root || "", depth: 1, pinned: true, can_drill: true,
            });
            FS.nodes.push(top);
          }
        } else if (!pin && wasPinned) {
          FS.nodes = FS.nodes.filter(n =>
            !(n.pinned && normKey(n.path) === key && n.depth === 1));
        }
        buildKidsIndex();
        renderOverview(); renderChart();
      }
      closeModal(); toast(pin ? t("ov.pinnedDone","已提级到排行顶层") : t("ov.savedDone","自定义显示已保存"));
    } catch (e) { toast(t("toast.saveFail","保存失败：") + e.message); }
  });
}

/** 树形无限就地懒加载展开：点击某一项即在当前行正下方按需扫描并展开子项，完全不必跳出上下文 */
async function toggleInlineKids(wrap, item, btn) {
  const container = wrap.querySelector(".vrow-kids");
  if (!container) return;
  if (container.classList.contains("open")) {
    container.classList.remove("open");
    btn.textContent = t("sub.expand","展开 ▾");
    return;
  }
  container.classList.add("open");
  btn.textContent = t("sub.collapse","收起 ▴");
  if (container.dataset.loaded) return;

  container.innerHTML = `<div class="loading"><span class="spin"></span>${t("sub.scanning","正在按需扫描子项…")}</div>`;
  try {
    const res = await fetch(`${API}/__oc__/subdirs?drive=${encodeURIComponent(FS?.drive || drive)}&path=${encodeURIComponent(item.path)}&limit=100&lang=${langParam()}`);
    const r = await res.json();
    if (r.error || !(r.children || []).length) {
      container.innerHTML = `<div class="empty" style="margin:4px 0">${t("sub.none","此项暂无可见子目录或为空。")}</div>`;
      container.dataset.loaded = "1";
      return;
    }
    container.dataset.loaded = "1";
    // 单层可能有上千个子项：不能一口气全塞进 DOM。追加式分页——
    // 先渲染 50 条，点「显示更多」每次追加 50 条（已展开的孙层不会被销毁）；
    // 服务端截断（total > 返回数）时如实说明「只列出了前 N 个」。
    container._kids = r.children;
    container._total = r.total || r.children.length;
    container._shown = 0;
    container.innerHTML = "";
    appendKidsPage(container);
  } catch (err) {
    container.innerHTML = `<div class="errline">${t("sub.loadFail","加载失败：")}${esc(err.message)}</div>`;
  }
}

const KID_PAGE = 50;   // 子项树每次渲染的条数

/** 把子项树的下一页追加进容器（只新建新行，不动已展开的孙层）。 */
function appendKidsPage(container) {
  const kids = container._kids || [];
  const from = container._shown || 0;
  const to = Math.min(from + KID_PAGE, kids.length);
  const frag = document.createElement("div");
  frag.innerHTML = kids.slice(from, to).map(subTreeRowHTML).join("");
  const moreRow = container.querySelector(".kidmore");
  if (moreRow) container.insertBefore(frag, moreRow);
  else container.appendChild(frag);
  container._shown = to;
  bindSubTreeEvents(frag);
  updateKidsMoreRow(container);
}

/** 维护「显示更多」按钮与服务端截断提示（有剩余就显示，点完即刷新数字）。 */
function updateKidsMoreRow(container) {
  const kids = container._kids || [];
  const total = container._total || kids.length;
  const rest = kids.length - (container._shown || 0);
  let moreRow = container.querySelector(".kidmore");
  if (rest > 0) {
    if (!moreRow) {
      moreRow = document.createElement("div");
      moreRow.className = "kidmore";
      moreRow.style.cssText = "padding:4px 8px";
      container.appendChild(moreRow);
    }
    moreRow.innerHTML = `<button class="tiny ghost" data-kidmore="1">${t("sub.showMore","显示更多（还有 {n} 项）").replace("{n}", rest)}</button>`;
    moreRow.querySelector("button").addEventListener("click", ev => {
      ev.stopPropagation();
      appendKidsPage(container);
    });
  } else if (moreRow) moreRow.remove();
  if (total > kids.length && !container.querySelector(".kidtotal")) {
    const d = document.createElement("div");
    d.className = "kidtotal empty";
    d.style.cssText = "margin:2px 0 6px;font-size:11.5px";
    d.textContent = t("sub.truncated","该层共有 {total} 个子项，按体积只列出前 {listed} 个。")
      .replace("{total}", total).replace("{listed}", kids.length);
    container.appendChild(d);
  }
}

function subTreeRowHTML(c) {
  // 与主排行一致：徽章与柱条都跟随有效类别（rowKind）；行类要带 c- 前缀
  const kind = c.game_platform ? "keep" : rowKind(c);
  const cls = "c-" + (kind === "unk" ? "unknown" : kind);
  const badge = c.game_platform
    ? `<span class="vbadge keep">${c.game_platform === "epic" ? "Epic" : "GOG"} ${t("sub.gameBody","游戏本体")}</span>`
    : c.game_library ? `<span class="vbadge keep">${t("sub.gameLib","游戏库")}</span>`
    : !c.recognized ? "" : (c.cleanable ? `<span class="vbadge clean">${t("badge.clean","可清理")}</span>` : `<span class="vbadge keep">${t("badge.keep","建议保留")}</span>`);
  const canExpand = c.can_drill || c.type === "dir";
  return `
    <div class="vrow-wrap" data-path="${esc(c.path)}">
      <div class="vrow ${cls}" style="padding:4px 8px;font-size:12px;background:var(--panel2)">
        <div class="vtop" style="margin-bottom:0">
          ${canExpand ? `<button class="tiny ghost expinline" title="${t("sub.expandTitle","就地展开查看子目录")}">${t("sub.expand","展开 ▾")}</button>` : ""}
          <span class="fname" style="font-size:12.5px">${esc(c.display_name && c.display_name !== c.name ? c.display_name : c.name)}${badge}</span>
          <button class="tiny ghost" data-open="${esc(c.path)}" style="margin-left:auto">${t("part.open","打开")}</button>
          <span class="fsize">${esc(c.size_h)}</span>
        </div>
      </div>
      <div class="vrow-kids"></div>
    </div>
  `;
}

function bindSubTreeEvents(container) {
  container.querySelectorAll("[data-open]").forEach(b => {
    b.addEventListener("click", ev => {
      ev.stopPropagation();
      revealPath(b.dataset.open);
    });
  });
  container.querySelectorAll(".expinline").forEach(b => {
    b.addEventListener("click", ev => {
      ev.stopPropagation();
      const wrap = b.closest(".vrow-wrap");
      const path = wrap.dataset.path;
      toggleInlineKids(wrap, { path, name: path.split("\\").pop() }, b);
    });
  });
}


/* 自定义释义 / 结论编辑器：三条优先级（内置 → 资源包 → 用户）的最上一条。
   保存后按 ovkey 生效（普通项跨盘符通用，自动发现项按路径），文本与
   「可清理」结论立即反映到卡片说明、徽章与「全选可清理」。
   全部留空保存 = 恢复该项目的默认释义。 */
async function editOverride(node) {
  // 参数不能叫 t —— 会遮蔽翻译函数 t()，模板里的词条调用全部炸（CDP 抓过）
  const key = node.ovkey || node.base_id || node.id;
  let cur = {};
  try {
    const r = await apiJSON(`${API}/__oc__/overrides`);
    cur = (r.targets || {})[key] || {};
  } catch { /* 读不到就当没有覆盖 */ }
  const cl = typeof cur.cleanable === "boolean" ? String(cur.cleanable) : "default";
  $("modal").innerHTML = `
    <h2>${t("ov2.title","自定义释义 —— {n}").replace("{n}", esc(node.label))}</h2>
    <div class="mbody">
      <div class="dconf" style="margin-bottom:10px">
        ${t("ov2.intro","改过的说明会显示在卡片与详情里；「结论」决定它算不算可清理项（影响「全选可清理」与徽章）。改动优先于内置说明与资源包。")}
      </div>
      <div class="field"><label style="width:64px">${t("ov2.what","是什么")}</label>
        <textarea id="ovWhat" rows="2" style="flex:1">${esc(cur.what ?? node.what ?? "")}</textarea></div>
      <div class="field"><label style="width:64px">${t("ov2.rebuild","能否重建")}</label>
        <textarea id="ovRebuild" rows="2" style="flex:1">${esc(cur.rebuild ?? node.rebuild ?? "")}</textarea></div>
      <div class="field"><label style="width:64px">${t("ov2.impact","删除影响")}</label>
        <textarea id="ovImpact" rows="2" style="flex:1">${esc(cur.impact ?? node.impact ?? "")}</textarea></div>
      <div class="field"><label style="width:64px">${t("ov2.keepIf","建议保留")}</label>
        <textarea id="ovKeep" rows="2" style="flex:1">${esc(cur.keep_if ?? node.keep_if ?? "")}</textarea></div>
      <div class="field"><label style="width:64px">${t("ov2.verdict","结论")}</label>
        <select id="ovClean" style="flex:1">
          <option value="default">${t("ov2.followDefault","跟随默认判定")}</option>
          <option value="true" ${cl === "true" ? "selected" : ""}>${t("ov2.cleanable","可清理")}</option>
          <option value="false" ${cl === "false" ? "selected" : ""}>${t("ov2.notCleanable","不可清理（建议保留）")}</option>
        </select></div>
      <div class="field" style="align-items:center">
        <label style="width:64px">${t("ov2.exclude","永久排除")}</label>
        <label style="display:flex;align-items:center;gap:8px;flex:1;cursor:pointer">
          <input type="checkbox" id="ovExclude" class="switch"
                 ${cur.excluded === true ? "checked" : ""}>
          <span style="font-size:12.5px;color:var(--dim)">${t("ov2.excludeHint","从清理清单里移除此目录（占用排行里仍可见，带「已排除」标记）。随时可回到这里取消。")}</span>
        </label></div>
    </div>
    <div class="mfoot">
      <button id="ovReset" class="ghost">${t("ov.resetBtn","恢复默认")}</button>
      <div class="grow"></div>
      <button id="ovCancel" class="ghost">${t("ov.cancel","取消")}</button>
      <button id="ovSave" class="primary">${t("ov.save","保存")}</button>
    </div>`;
  $("mask").classList.add("on");
  $("ovCancel").addEventListener("click", closeModal);
  $("ovSave").addEventListener("click", async () => {
    const payload = {
      id: key,
      what: $("ovWhat").value.trim(),
      rebuild: $("ovRebuild").value.trim(),
      impact: $("ovImpact").value.trim(),
      keep_if: $("ovKeep").value.trim(),
      cleanable: $("ovClean").value === "default"
        ? null : $("ovClean").value === "true",
      excluded: $("ovExclude").checked === true,
    };
    try {
      const r = await apiJSON(`${API}/__oc__/overrides/set`, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload)
      });
      if (r.error) { toast(r.error); return; }
      closeModal(); toast(t("ov.saved","已保存自定义释义"));
      await loadState();
    } catch { toast(t("toast.saveRetry","保存失败，请重试")); }
  });
  $("ovReset").addEventListener("click", async () => {
    try {
      await fetch(`${API}/__oc__/overrides/delete`, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id: key })
      });
      closeModal(); toast(t("ov.resetDescDone","已恢复默认释义"));
      await loadState();
    } catch { toast(t("toast.opRetry","操作失败，请重试")); }
  });
}

function showDetail(it) {
  const clean = it.cleanable;
  const adviceCls = clean ? "yes" : "no";
  const adviceHead = clean ? t("det.cleanHead","可以清理")
                           : t("det.keepHead","建议保留 / 不要直接删");
  // 游戏本体走专门的删除通道：树节点带 steam_game / game_platform 标记，
  // Steam 页的行带 game_body。三者都指回后端能二次确认的那条安全边界。
  const gamePlat = it.steam_game ? "steam" : (it.game_platform || it.game_body || "");
  $("modal").innerHTML = `
    <h2>${t("det.title","这一项是什么")}</h2>
    <div class="mbody">
      <div class="dhead">
        <div class="dname">${esc(it.display_name || it.name)}
          ${!it.recognized ? `<span class="vbadge unk">${t("badge.unk","未识别")}</span>`
            : (clean ? `<span class="vbadge clean">${t("badge.clean","可清理")}</span>`
                     : `<span class="vbadge keep">${t("badge.keep","建议保留")}</span>`)}</div>
        <div class="dsize">${fmt(it.size)}</div>
      </div>
      <dl class="dfacts">
        <dt>${t("det.recognizedAs","识别为")}</dt><dd><b>${esc(it.title)}</b></dd>
        <dt>${t("det.category","分类")}</dt><dd>${esc(catLabel(it.category))}</dd>
        <dt>${t("det.risk","风险等级")}</dt>
          <dd><span class="badge ${riskCls(it.risk)}">${esc(it.risk)}</span></dd>
        <dt>${t("det.basis","识别依据")}</dt><dd>${esc(it.confidence_label || "")}</dd>
        <dt>${t("det.usage","占用")}</dt><dd>${fmt(it.size)}${
          it.files > 1 ? ` · ${it.files.toLocaleString()} ${t("det.filesSuffix","个文件")}` : ""}</dd>
        ${it.modified ? `<dt>${t("det.modified","最后修改")}</dt><dd>${esc(it.modified)}</dd>` : ""}
      </dl>
      <div class="dsec"><div class="dh">${t("det.what","是什么")}</div>${esc(it.what)}</div>
      <div class="dadv ${adviceCls}"><b>${adviceHead}</b><br>${esc(it.advice)}</div>
      ${it.tip ? `<div class="dtip">${t("det.tip","提示：")}${esc(it.tip)}</div>` : ""}
      <div class="dpath">${t("det.path","路径：")}${esc(it.path)}</div>
      ${!it.recognized ? `<div class="dconf">${t("det.noRule",
        "知识库里没有这个名称的规则，所以本工具不对它做任何清理建议。你可以在 config\\filetypes.json 里补一条规则，或装一个覆盖它的资源包。")}</div>` : ""}
      <div id="dAiOut" class="dsec" style="display:none"></div>
    </div>
    <div class="mfoot">
      <div class="left">${clean ? t("det.howClean","勾选占用排行里这一行即可清理")
                                : t("det.noDel","本工具不会删除此项")}</div>
      ${STATE?.ai?.ready ? `<button id="dAi" class="ghost">${t("det.aiAsk","让 AI 解释")}</button>` : ""}
      ${it.target_id ? `<button id="dOv" class="ghost">${t("det.custom","自定义释义")}</button>` : ""}
      ${it.path && it.type !== "file"
        ? `<button id="dPart" class="ghost">${t("det.parts","细分查看：哪些能删")}</button>` : ""}
      ${gamePlat ? `<button id="dDelGame" class="go">${t("det.delGame","删除这个游戏")}</button>` : ""}
      <button id="dReveal" class="ghost">${t("det.reveal","在资源管理器中打开")}</button>
      ${it.path && it.type !== "file" ? `<button id="dLocate" class="ghost">${t("det.locate","定位到这个目录")}</button>` : ""}
      <button id="dCopy" class="ghost">${t("det.copy","复制路径")}</button>
      <button id="dClose" class="primary">${t("det.ok","知道了")}</button>
    </div>`;
  $("mask").classList.add("on");
  $("dClose").addEventListener("click", closeModal);
  const ovBtn = $("dOv");
  if (ovBtn) {
    // 卡片移除后「自定义释义」改从详情进：行上有 target_id 才显示，
    // 用对应目标的 ovkey（普通项 = base_id），与原卡片入口完全同键。
    // 自动发现项（id 形如 auto-*）不在 STATE.targets 里：后端 _override_key
    // 对 base_id=auto 的目标用归一化路径做覆盖键，这里构造同口径的伪目标，
    // 否则按钮是死的（点了没反应，这正是详情弹窗 silent 失效的形态）。
    const ovT = STATE?.targets?.find(t => t.id === it.target_id)
      || (it.target_id && it.path
        ? { id: it.target_id, base_id: "auto",
            // 必须走 normKey：这里原来只做了「去尾分隔符 + 小写」，
            // 没有把 / 统一成 \，于是 "C:/Users/x" 存进去的键与后端
            // _override_key 的口径不一致，保存后详情里读不到自己的释义。
            ovkey: normKey(it.path),
            label: it.display_name || it.name,
            what: it.title || "" }
        : null);
    if (ovT) ovBtn.addEventListener("click", () => editOverride(ovT));
  }
  $("dReveal").addEventListener("click", () => revealPath(it.path));
  const bl = $("dLocate");
  if (bl) bl.addEventListener("click", () => revealPath(it.path, true));
  $("dCopy").addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(it.path || "");
      toast(t("toast.copied","路径已复制"));
    } catch {
      // 剪贴板 API 被拒（非安全上下文等）时退回选中文本的经典做法
      const ta = document.createElement("textarea");
      ta.value = it.path || "";
      document.body.appendChild(ta);
      ta.select();
      try { document.execCommand("copy"); toast(t("toast.copied","路径已复制")); }
      catch { toast(t("toast.copyFail","复制失败，请手动选择路径文本")); }
      ta.remove();
    }
  });
  const bd = $("dDelGame");
  if (bd) bd.addEventListener("click", () => confirmDeleteGame(it, gamePlat));
  const bp = $("dPart");
  if (bp) bp.addEventListener("click", () => showPartition(it));
  const ba = $("dAi");
  if (ba) ba.addEventListener("click", () => aiExplainInto(it, ba));
}

/* 删除单个游戏本体 —— 「游戏是可清理项」的落地动作。
   与常规清理不同，这里删的是整个目录（动辄几十 GB），所以：
   * 确认弹窗把名称、体积、路径和存档风险全部写明，按钮用红色；
   * 真正的删除由后端二次校验（路径必须是后端自己识别出的游戏安装目录），
     前端这段只负责把后果讲清楚，不承担安全判断。
   （卸载残留目录不再走这里：已并入回收建议 → 主清理按钮的统一出口。） */
function confirmDeleteGame(it, plat) {
  const platName = plat === "steam" ? "Steam"
                 : (plat === "epic" ? "Epic Games" : "GOG");
  const head = t("dg.head","删除游戏");
  $("modal").innerHTML = `
    <h2>${head} —— ${esc(platName)}</h2>
    <div class="mbody">
      <dl class="dfacts">
        <dt>${t("dg.itemGame","游戏")}</dt><dd><b>${esc(it.display_name || it.name)}</b></dd>
        <dt>${t("det.usage","占用")}</dt><dd>${fmt(it.size)}</dd>
        <dt>${t("dg.location","位置")}</dt><dd class="mono" style="word-break:break-all">${esc(it.path)}</dd>
      </dl>
      <div id="saveScan" style="margin-top:10px;color:var(--dim);font-size:12px"></div>
      <div id="delGameMsg" style="color:var(--dim);font-size:12px;margin-top:9px"></div>
    </div>
    <div class="mfoot">
      <div class="left">${t("dg.willFree","预计释放")} <b style="color:var(--ok)">${fmt(it.size)}</b></div>
      <button id="dgCancel" class="ghost">${t("dg.cancel","取消")}</button>
      <button id="dgGo" class="go">${t("dg.confirm","确认删除")}</button>
    </div>`;
  $("mask").classList.add("on");
  $("dgCancel").addEventListener("click", closeModal);
  fetch(`${API}/__oc__/game-saves`, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ path: it.path, appid: it.appid || "" })
  }).then(r => r.json()).then(d => {
    const box = $("saveScan");
    if (!box || d.error || !d.count) return;
    box.innerHTML = `<div class="hint" style="margin-top:6px"><b>${t("dg.savesFound",
      "检测到 {n} 处疑似本地存档（删除游戏不会移除）：").replace("{n}", d.count)}</b><ul>${
      d.saves.map(s => `<li><span class="mono" style="word-break:break-all">${esc(s.path)}</span>
        <span style="color:var(--dim2)">（${esc(s.where)} · ${t("dg.savesApprox","约")} ${esc(s.size_h)}）</span></li>`).join("")
    }</ul></div>`;
  }).catch(() => {});
  $("dgGo").addEventListener("click", async () => {
    const btn = $("dgGo"), msg = $("delGameMsg");
    if (!btn || !msg) return;
    btn.disabled = true; btn.textContent = t("dg.deleting","正在删除…");
    msg.textContent = t("dg.deletingLong","正在删除目录…");
    try {
      const r = await apiJSON(`${API}/__oc__/clean-game`, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ path: it.path }),
      });
      // 部分删除（目录还在但已腾出空间）也要如实展示，不能只报错误行
      $("modal").innerHTML = `
        <h2>${r.ok ? t("dg.done","已删除") : (r.freed > 0 ? t("dg.partial","部分删除") : t("dg.failed","删除失败"))}</h2>
        <div class="mbody">
          ${r.error ? `<div class="dadv no"><b>${t("dg.notFully","未完全删除")}</b><br>${esc(r.error)}</div>` : ""}
          <div class="dadv ${r.ok ? "yes" : "no"}"><b>${r.ok ? t("dg.done","已删除") : (r.freed > 0 ? t("dg.freedSome","已腾出部分空间") : t("dg.freedNone","空间未变化"))}</b><br>
            ${esc(r.name)} ${r.freed > 0 ? `${t("dg.freed","释放")} <b style="color:var(--ok)">${esc(r.freed_h)}</b>` : t("dg.freedNothing","没有释放空间")}。
            ${r.disk && r.disk.free_h
              ? `${t("dg.diskFree","{letter}: 盘当前可用 {v}。").replace("{letter}", esc(r.disk.letter)).replace("{v}", esc(r.disk.free_h))}` : ""}</div>
          ${r.ok ? `<div style="color:var(--dim2);font-size:12px;margin-top:9px">
            ${t("dg.diskStale","磁盘概览是删除之前扫的，数字已经过期；需要最新数据时再点「全盘扫描本盘」。")}</div>` : ""}
        </div>
        <div class="mfoot">
          <button id="dgClose" class="primary">${t("det.ok","知道了")}</button>
        </div>`;
      $("dgClose").addEventListener("click", () => {
        closeModal();
        if (r.ok) {
          FS = null;                 // 树是删除前扫的，作废
          if (view === "steam") { STEAM = null; GAMES = null; loadSteam(true); }
          else {
            // 扫描概览常驻：清掉旧树并如实告知数字已过期
            // （HTML 标签在拼接处闭合，不混进词条 —— 词条只装纯文本）
            fsStack = [];
            $("fsOverview").innerHTML =
              '<div class="empty" style="margin:0">' + t("fs.stale1","刚删除了内容，占用树已作废。") +
              t("fs.stale2","点工具栏「全盘扫描本盘」重新扫描。") + '</div>';
            $("fsChart").innerHTML = ""; $("fsModes").innerHTML = "";
          }
          toast(t("toast.deleted","已删除 {n}，释放 {v}").replace("{n}", r.name).replace("{v}", r.freed_h));
        } else if (r.freed > 0 && view === "steam") {
          STEAM = null; GAMES = null; loadSteam(true);  // 残留目录部分删除后体积变了，刷新列表
        }
      });
    } catch (e) {
      btn.disabled = false; btn.textContent = t("dg.confirm","确认删除");
      msg.innerHTML =
        `<span style="color:var(--danger)">${t("dg.requestFail","请求失败：")}${esc(e.message || String(e))}</span>`;
    }
  });
}

/* 让自有 AI 解释当前这一项。结果只追加在弹窗里，不写入任何配置文件，
   也不参与任何清理判断 —— AI 的输出在这里纯粹是参考信息。 */
async function aiExplainInto(it, btn) {
  const out = $("dAiOut");
  if (!out) return;
  btn.disabled = true;
  const old = btn.textContent; btn.textContent = t("ai.requesting","正在请求…");
  out.style.display = "block";
  out.innerHTML = `<div class="dh">${t("ai.explain","AI 解释")}</div><div class="loading">` +
    `<span class="spin"></span>${t("ai.requestingSvc","正在请求你配置的 AI 服务…")}</div>`;
  try {
    const r = await apiJSON(`${API}/__oc__/ai/explain`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: it.display_name || it.name, path: it.path, kind: it.type || "dir",
        size_h: fmt(it.size),
        info: { title: it.title, category: it.category, what: it.what },
      })
    });
    out.innerHTML = r.ok
      ? `<div class="dh">${t("ai.explain","AI 解释")}<span class="hint">${t("ai.disclaimer","由你自己配置的模型生成，仅供参考")}</span></div>` +
        String(r.text || "").split(/\n+/).filter(Boolean)
          .map(p => `<div class="dpar">${esc(p)}</div>`).join("")
      : `<div class="dh">${t("ai.explain","AI 解释")}</div><div class="errline">${esc(r.error || t("ai.requestFail","请求失败"))}</div>`;
  } catch (e) {
    out.innerHTML = `<div class="dh">${t("ai.explain","AI 解释")}</div><div class="errline">${esc(String(e))}</div>`;
  } finally {
    btn.disabled = false; btn.textContent = old;
  }
}

/* ==================== 细分查看：目录里的可清理 / 不可清理 ==================== */
/* 为什么需要它：一个与浏览器同名、却有上百 GB 的目录，整体绝不能被标成「可清理」
   （里面有书签、密码、登录状态），但直接把整目录标成「建议保留」又等于什么都没说
   —— 用户根本不知道这上百 GB 里哪一块动了没事。
   所以这里把目录拆成「缓存子目录（删了会自动重建）/ 其它内容（别动）」两部分，
   并且**再次明确不可删**，避免用户看完就去资源管理器里手删。 */
function partRow(x) {
  return `<div class="prow">
    <span class="pnm">${esc(x.name)}${
      x.why ? `<div class="pwhy">${esc(x.why)}</div>` : ""}</span>
    <span class="psz">${esc(x.size_h || fmt(x.size || 0))}</span>
    <button class="tiny ghost" data-prev="${esc(x.path)}">${t("part.open","打开")}</button>
  </div>`;
}

function partList(arr) {
  if (!arr || !arr.length) return `<div class="empty">${t("part.emptyGroup","这一类里没有内容")}</div>`;
  return `<div class="plist">${arr.map(partRow).join("")}</div>`;
}

/* WizTree 路径的渲染：列出当前层的全部子项（目录 + 文件），按体积降序。
   和「可清缓存 / 不要删」两分法不同 —— 用户要看的是「这几十 GB 都被谁占了」，
   所以这里按体积排全量，并保留每一行的识别结论与下钻入口。 */
function renderSubdirList(it, r) {
  const kids = r.children || [];
  const top = kids.length ? kids[0].size : 0;
  const dirs = kids.filter(x => x.type === "dir");
  const files = kids.filter(x => x.type !== "dir");
  const row = c => {
    const cls = !c.recognized ? "c-unknown" : (c.cleanable ? "c-clean" : "c-keep");
    const w = top ? Math.max(1.5, c.size / top * 100).toFixed(1) : 2;
    const badge = !c.recognized
      ? `<span class="vbadge unk">${t("badge.unk","未识别")}</span>`
      : (c.cleanable ? `<span class="vbadge clean">${t("badge.clean","可清理")}</span>`
                     : `<span class="vbadge keep">${t("badge.keep","建议保留")}</span>`);
    return `<div class="prow ${cls}" data-path="${esc(c.path)}"
                 data-drill="${c.can_drill ? 1 : 0}">
      <span class="pnm">
        <span style="display:flex;align-items:baseline;gap:8px;flex-wrap:wrap">
          <b>${esc(c.name)}</b>${badge}
          <span class="psz">${esc(c.size_h || fmt(c.size))}</span>
          ${c.steam_game ? '<span class="vbadge clean">Steam</span>' : ""}
          ${c.can_drill ? `<span class="vgo">${t("part.canExpand","▸ 可继续展开")}</span>` : ""}
        </span>
        <span class="vtrack" style="margin-top:4px"><i class="vfill" style="width:${w}%"></i></span>
        ${c.what ? `<div class="pwhy">${esc(c.what)}</div>` : ""}
      </span>
      <button class="tiny ghost" data-prev="${esc(c.path)}">${t("part.open","打开")}</button>
    </div>`;
  };
  $("pBody").innerHTML = `
    <div class="dh">${t("part.whoTakes","这一层被谁占着（按体积排序）")}</div>
    <div class="psum">
      <div class="pbox"><div class="pl">${t("part.dirs","子目录")}</div>
        <div class="pv">${dirs.length} ${t("part.count","个")}</div>
        <div class="pwhy">${fmt(dirs.reduce((a, x) => a + x.size, 0))}</div></div>
      <div class="pbox"><div class="pl">${t("part.files","文件")}</div>
        <div class="pv">${files.length} ${t("part.count","个")}</div>
        <div class="pwhy">${fmt(files.reduce((a, x) => a + x.size, 0))}</div></div>
    </div>
    <div class="dsec">
      <div class="dh">${t("part.allKids","全部子项 · 共 {v}").replace("{v}", esc(r.listed_total_h || fmt(r.listed_total || 0)))}</div>
      <div class="plist">${kids.map(row).join("")}</div>
      <div class="dtip">${t("part.treeTip",
        "点击 ▸ 查看子目录。绿色表示可清理，橙红色建议保留，灰色表示暂无建议。")}</div>
    </div>
    ${r.engine === "wiztree" || r.engine === "mft"
      ? `<div class="enginebar fast"><b>${r.engine === "mft"
          ? t("fs.mftOwn2","MFT 直读加速")
          : t("part.mftFast","WizTree MFT 加速")}</b>
         <span>${t("part.mftNote","子项清单直接取自全盘 MFT 快照，未再次扫描磁盘。")}</span></div>`
      : ""}`;
  // 点「可继续展开」的行继续下钻，形成真正的多级目录浏览
  $("pBody").querySelectorAll(".prow[data-drill='1']").forEach(el =>
    el.addEventListener("click", ev => {
      if (ev.target.closest("button")) return;
      const c = kids.find(x => x.path === el.dataset.path);
      if (!c) return;
      showPartition(c);
    }));
}

function bindPartReveal() {
  $("modal").querySelectorAll("[data-prev]").forEach(b =>
    b.addEventListener("click", () => revealPath(b.dataset.prev)));
}

async function showPartition(it) {
  const mSeq = ++_modalSeq;
  const foot = `<button id="dBack" class="ghost">${t("part.back","返回")}</button>
    <button id="dClose2" class="primary">${t("det.ok","知道了")}</button>`;
  $("modal").innerHTML = `
    <h2>${t("part.title","细分查看")}</h2>
    <div class="mbody">
      <div class="dhead">
        <div class="dname">${esc(it.name)}</div>
        <div class="dsize">${fmt(it.size)}</div>
      </div>
      <div class="dpath">${esc(it.path)}</div>
      <div class="dsec" id="pBody">${t("part.analyzing","正在分析目录子项…")}</div>
    </div>
    <div class="mfoot"><div class="left">${t("det.noDel","本工具不会删除此项")}</div>${foot}</div>`;
  $("mask").classList.add("on");
  $("dClose2").addEventListener("click", closeModal);
  $("dBack").addEventListener("click", () => showDetail(it));

  // 有 WizTree 常驻表时优先走它：一次把**当前层所有子项**（目录 + 文件）列全，
  // 不受 80 项上限约束，也不用再扫盘。这是「大清理项二级目录拆分」的主力路径。
  let r = null;
  try {
    const res = await fetch(`${API}/__oc__/subdirs?drive=${
      encodeURIComponent(FS?.drive || drive || "")}&path=${encodeURIComponent(it.path)}&limit=400&lang=${langParam()}`);
    r = await res.json();
  } catch (e) { /* 落到下面的 partition 兜底 */ }
  if (mSeq !== _modalSeq || !$("mask").classList.contains("on")) return;
  if (r && !r.error && ["wiztree", "mft", "parallel"].includes(r.engine) && (r.children || []).length) {
    renderSubdirList(it, r);
    bindPartReveal();
    return;
  }

  try {
    const res = await fetch(`${API}/__oc__/partition?path=${
      encodeURIComponent(it.path)}&lang=${langParam()}`);
    r = await res.json();
  } catch (e) {
    if (mSeq !== _modalSeq || !$("pBody")) return;
    $("pBody").innerHTML = `<div class="dadv no"><b>${t("part.fail","分析失败")}</b><br>${
      esc(String(e))}</div>`;
    return;
  }
  if (mSeq !== _modalSeq || !$("pBody")) return;
  if (r.error) {
    $("pBody").innerHTML = `<div class="dadv no"><b>${t("part.cantAnalyze","没法分析这个目录")}</b><br>${
      esc(r.error)}</div>`;
    return;
  }
  const cl = r.cleanable || [], kp = r.keep || [];
  const kind = r.kind || "unknown";
  const tot = (r.cleanable_size || 0) + (r.keep_size || 0);
  const ratio = tot > 0 ? Math.round((r.cleanable_size || 0) * 100 / tot) : 0;
  const kindBadge = kind === "browser"
    ? `<span class="vbadge keep">${t("part.browserData","浏览器资料")}</span>`
    : kind === "game" ? `<span class="vbadge unk">${t("part.gameInstall","游戏安装")}</span>`
    : `<span class="vbadge unk">${t("badge.unk","未识别")}</span>`;
  // 保留区的说明必须跟着身份走，不能一律说「浏览器用户数据」
  const keepTip = kind === "browser"
    ? t("part.keepBrowser","书签、密码、Cookie、登录状态、扩展、历史记录等用户数据，以及浏览器自身的文件都在这一部分。删掉无法恢复，即使「看起来很大」也请原样保留。")
    : kind === "game"
      ? t("part.keepGame","这些是游戏本体的一部分（资源包、主程序、着色器缓存）。手工删任何一个都可能导致游戏崩溃或需要重新下载几十 GB。想回收这块空间，请用 Steam / 对应启动器卸载。")
      : t("part.keepUnknown","这里不是缓存，也不是工具能替你判断的内容。工具只把体积分布摊开给你看，不做任何结论 —— 请自行确认用途后再决定。");
  const cacheTip = kind === "game"
    ? t("part.cacheGame","极少数游戏会有独立的缓存目录。这些目录删掉后游戏会自动重建，但可能因此重新编译着色器、首次进图变慢。")
    : t("part.cacheGeneric","这些是 Cache / Code Cache / GPUCache 一类的派生数据，程序下次运行会重新生成，删掉最多是首次打开某个站点慢一点。想清它们请用主列表里对应的清理项，不要手工去资源管理器里删。");

  $("pBody").innerHTML = `
    <div class="dh">${t("part.whatIs","这个目录是什么")} ${kindBadge}</div>
    <div class="dsec" style="margin-top:9px">${esc(r.title || "")} —— ${esc(r.note || "")}</div>
    <div class="psum">
      <div class="pbox good"><div class="pl">${t("part.cacheBox","可清理的缓存子目录")}</div>
        <div class="pv">${esc(r.cleanable_size_h || "0 B")}</div>
        <div class="pwhy">${cl.length} ${t("part.items","项")} · ${t("part.ofTotal","占 {n}%").replace("{n}", ratio)}</div></div>
      <div class="pbox bad"><div class="pl">${t("badge.keep","建议保留")}</div>
        <div class="pv">${esc(r.keep_size_h || "0 B")}</div>
        <div class="pwhy">${kp.length} ${t("part.items","项")} · ${
          kind === "game" ? t("part.gameBody","游戏本体") : kind === "browser"
            ? t("part.userData","用户数据 / 程序文件") : t("part.noJudge","工具不做判断")}</div></div>
    </div>
    ${r.denied ? `<div class="dadv no"><b>${t("part.denied","权限不足")}</b><br>
      ${t("part.deniedNote","这个目录需要管理员权限才能完整读取，下面的体积可能偏小。以管理员身份重开本工具可拿到完整数据。")}</div>` : ""}
    ${cl.length ? `<div class="dsec">
      <div class="dh">${t("part.sec1","① 缓存子目录 —— 删掉会自动重建")}</div>
      ${partList(cl)}
      <div class="dtip">${esc(cacheTip)}</div>
    </div>` : `<div class="dsec"><div class="dh">${t("part.sec1","① 缓存子目录")}</div>
      <div class="empty">${t("part.sec1Empty","这个目录里没有识别到可清理的缓存子目录，所以它整体都不建议动。")}</div></div>`}
    <div class="dsec">
      <div class="dh">${t("part.sec2","② 这些不要删除")}</div>
      ${partList(kp)}
      <div class="dtip">${esc(keepTip)}</div>
    </div>`;
  bindPartReveal();
}

/* ==================== 事件 ==================== */
$("btnScan").addEventListener("click", () => scan());
$("btnFullScan").addEventListener("click", () => startFullScan(true));
/* 扫描层数（2026-10-14 起可自定义 1~5，默认 2 层）：
   记住上次选择；旧版本的 "quick"/"deep" 值按 1/2 层换算。 */
try {
  const saved = localStorage.getItem("oc-fs-depth");
  const n = saved === "quick" ? 1 : saved === "deep" ? 2 : parseInt(saved, 10);
  if (n >= 1 && n <= 5) $("fsDepthSel").value = String(n);
} catch (e) { /* 存储不可用就算了 */ }
$("fsDepthSel").addEventListener("change", () => {
  try { localStorage.setItem("oc-fs-depth", $("fsDepthSel").value); } catch (e) {}
  if (view === "full") startFullScan();
});
function applyFsMinValue(val) {
  const sel = $("fsMinSel");
  if (!sel) return;
  const n = Math.max(0, Math.min(10240, parseInt(val, 10)));
  if (!Number.isFinite(n)) return;
  const s = String(n);
  if (![...sel.options].some(o => o.value === s)) {
    const opt = document.createElement("option");
    opt.value = s;
    opt.dataset.customMin = s;
    opt.textContent = i18nLocale() === "en" ? `Filter: <${s} MB` : `过滤：<${s} MB`;
    const customOpt = [...sel.options].find(o => o.value === "custom");
    sel.insertBefore(opt, customOpt || null);
  }
  sel.value = s;
}
let _lastMinMb = "50";
try {
  const savedMin = localStorage.getItem("oc-fs-minmb");
  if (savedMin !== null && /^\d+$/.test(savedMin)) {
    applyFsMinValue(savedMin);
    _lastMinMb = String(Math.max(0, Math.min(10240, parseInt(savedMin, 10))));
  }
} catch (e) {}
if ($("fsMinSel")) $("fsMinSel").addEventListener("change", async () => {
  const sel = $("fsMinSel");
  if (sel.value === "custom") {
    const raw = await uiPrompt(
      t("filter.prompt", "输入全盘扫描最小体积门槛（MB，0 表示不过滤，上限 10240）"),
      _lastMinMb
    );
    if (raw === null || !/^\d+$/.test(raw.trim())) {
      sel.value = _lastMinMb;
      return;
    }
    applyFsMinValue(raw.trim());
  }
  _lastMinMb = sel.value;
  try { localStorage.setItem("oc-fs-minmb", _lastMinMb); } catch (e) {}
  FS_CACHE.delete(drive);
  startFullScan();
});
/* 扫描引擎偏好（2026-11-03）：auto=谁快用谁（缺省 WizTree 在先）；
   wiztree/mft 强制固定。选择存后端 config/engine_speed.json（跨会话），
   初始化时从 /__oc__/engine/pref 读回。 */
$("engPref").addEventListener("change", async () => {
  FS_CACHE.clear();
  try {
    const r = await apiJSON(`${API}/__oc__/engine/pref`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ pref: $("engPref").value }) });
    FS_CACHE.clear();
    const eh = $("scanEngHint");
    if (eh) {
      const ep = r.pref || $("engPref").value;
      const wiz = !!STATE?.wiztree?.found, adm = !!STATE?.is_admin;
      eh.textContent = ep === "mft"
        ? (adm ? t("scan.mftOn","（已选内置 MFT 直读）") : t("scan.mftNeedAdmin","（MFT 需管理员权限，将回退可用引擎）"))
        : ep === "wiztree"
        ? (wiz ? t("scan.wizOn","（WizTree）") : t("scan.wizOff","（逐目录扫描）"))
        : (!adm || wiz ? t("scan.autoBoth","（自动选择扫描方式）")
           : wiz ? t("scan.wizOn","（WizTree）")
           : adm ? t("scan.mftOn","（已启用内置 MFT 直读）")
           : t("scan.wizOff","（逐目录扫描）"));
    }
    toast(t("eng.saved","扫描引擎偏好已保存：{p}").replace("{p}", r.pref || "?"));
  } catch (e) { toast(String(e && e.message || e)); }
});
(async () => {
  try {
    const r = await apiJSON(`${API}/__oc__/engine/pref`);
    if (r && r.pref) $("engPref").value = r.pref;
  } catch (e) { /* 后端不可用就留在默认项 */ }
})();
/* 视图导航：两个页常驻可达。扫描概览没扫过时与工具栏按钮同一行为 ——
   点一下就自动开扫，不需要再点第二次。 */
document.querySelectorAll("#viewNav button").forEach(b => b.addEventListener("click", async () => {
  const v = b.dataset.v;
  if (v === view) return;
  if (v === "full") {
    if (FS) { fsStack = []; showFullView(); renderOverview(); renderChart(); }
    else await startFullScan();
    return;
  }
  if (v === "analysis") { openAnalysis("big"); return; }
  switchView("steam");
  loadSteam();
}));
/* 大文件排行：单独一次全盘遍历，列出「占空间的最大单个文件」。
   目录树沿最粗分支展开偏向目录聚合，视频 / 镜像 / 安装包这类
   真正的大头往往就是一个文件，这里直接把它们排出来。只读不删。 */
/* 大文件排行：三条引擎路径统一带回 mtime（'YYYY-MM-DD HH:MM'，可为空）。
   「只看近期大文件」过滤器在前端做 —— 服务端只把 mtime 带回来，
   切换过滤不重扫（重扫一次是秒级到分钟级的差别）。 */
let _bfFiles = [];

function _bfCutoff(days) {
  if (!days) return "";
  const d = new Date(Date.now() - days * 86400000);
  const p = n => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

function _bfExtOf(name) {
  const nm = (name || "").toLowerCase();
  const dot = nm.lastIndexOf(".");
  return (dot > 0 && dot < nm.length - 1) ? nm.slice(dot) : "";
}

let _bfCap = 40;

function renderBfRows() {
  const rowsEl = $("bfRows");
  if (!rowsEl) return;               // 弹窗未开（语言切换也会调这里）
  const sel = $("bfAge");
  const days = sel ? parseInt(sel.value || "0", 10) : 0;
  const cut = _bfCutoff(days);
  // 自定义体积门槛（MB）与扩展名下拉（v2.18 Task 4）：纯前端过滤，
  // 不重新扫盘；选择集（selPaths）不受过滤影响，只影响展示
  const floorEl = $("bfFloor");
  const floorBytes = floorEl ? (parseFloat(floorEl.value || "0") || 0) * 1048576 : 0;
  const extEl = $("bfExt");
  const extSel = extEl ? (extEl.value || "") : "";
  let list = _bfFiles;
  if (cut) list = list.filter(f0 => (f0.mtime || "") >= cut);
  if (floorBytes > 0) list = list.filter(f0 => (f0.size || 0) >= floorBytes);
  if (extSel) list = list.filter(f0 => _bfExtOf(f0.name) === extSel);
  const hasFilter = !!cut || floorBytes > 0 || !!extSel;
  // 只显示顶层目录（聚合），可展开查看目录内的大文件
  const gmap = new Map();
  for (const f0 of list) {
    const nm0 = f0.dir.replace(/^.:\\/, "").split(/[\\/]/)[0] || "系统隐藏项";
    const g0 = gmap.get(nm0) || { name: nm0, size: 0, count: 0, files: [] };
    g0.size += f0.size || 0; g0.count += 1;
    if (g0.files.length < 40) g0.files.push(f0);
    gmap.set(nm0, g0);
  }
  const garr = [...gmap.values()].sort((a, b) => b.size - a.size);
  const maxBf = Math.max(1, ...garr.map(g0 => g0.size));
  const visG = garr.slice(0, _bfCap);
  const rows = visG.map((g0, i) => {
    const w0 = Math.max(2, (g0.size / maxBf * 100)).toFixed(1);
    return `
    <div class="logrow vrow-wrap" data-bfg="${i}"><div class="vrow" data-bf="${i}">
      <div class="vtop">
        <input type="checkbox" class="bfGChk" data-i="${i}"
          title="${t("bf.gChkTitle", "勾选=选中本目录全部大文件")}">
        <button class="tiny ghost bfexp" data-i="${i}">${t("sub.expand", "展开 ▾")}</button>
        <b class="fname" title="${esc(g0.name)}">${esc(g0.name)}</b>
        <span class="vbadge clean">${g0.count} ${t("fs.extFilesShort", "个")}</span>
        <span class="fsize">${fmt(g0.size)}</span>
      </div>
      <div class="vtrack"><i class="vfill" style="width:${w0}%"></i></div>
      <div class="vdesc">${i + 1} · ${t("bf.gDesc", "大文件聚合 · 点击「展开」查看目录内的大文件")}</div>
    </div>
    <div class="vrow-kids" id="bfk${i}" style="display:none">
      ${g0.files.map(f0 => `
      <div class="logrow">
        <div class="t"><label style="cursor:pointer;display:flex;align-items:center;gap:8px">
        <input type="checkbox" class="bfChk" data-p="${esc(f0.path)}"
          ${_bfSelPaths.has(f0.path) ? "checked" : ""}>
        <span style="min-width:0;flex:1;word-break:break-all" title="${esc(f0.path)}">${esc(f0.name)}</span></label>
        ${f0.cleanable ? `<span class="vbadge clean">${t("badge.clean", "可清理")}</span>`
                       : `<span class="vbadge keep">${t("badge.keep", "建议保留")}</span>`}
        <a href="javascript:void(0)" class="rcpt" data-p="${esc(f0.path)}"
           style="margin-left:6px">${t("bf.reveal", "打开位置")}</a>
        <span class="freed" style="margin-left:10px">${fmt(f0.size)}</span></div>
        <div class="d" style="word-break:break-all">${esc(f0.dir)}
          ${f0.mtime ? ` · <span style="color:var(--dim2)">${esc(f0.mtime)}</span>` : ""}</div>
      </div>`).join("")}
      ${g0.count > g0.files.length ? `<div class="hint" style="padding:4px 8px">
        ${t("sd.nfTrunc", "仅展示前 {n} 个，其余略").replace("{n}", g0.files.length)}</div>` : ""}
    </div></div>`;
  }).join("");
  const moreBtn = garr.length > visG.length
    ? `<div style="text-align:center;padding:8px 0"><button class="tiny ghost" id="bfMore">${
        t("bf.more", "显示全部（还有 {n} 个目录）").replace("{n}", garr.length - visG.length)}</button></div>`
    : "";
  $("bfRows").innerHTML = (rows + moreBtn) ||
    `<div class="empty">${hasFilter ? t("bf.filterEmpty", "没有符合过滤条件的大文件")
      : (cut ? t("bf.age.empty", "该时间段内没有大文件")
             : t("bf.empty", "没有超过门槛的大文件"))}</div>`;
  // 同步分组复选框（全选/半选）与过滤命中数提示
  $("bfRows").querySelectorAll(".vrow-wrap[data-bfg]").forEach(w0 => {
    const gChk = w0.querySelector(".bfGChk");
    const kids = [...w0.querySelectorAll(".bfChk")];
    if (!gChk || !kids.length) return;
    const cn = kids.filter(k => k.checked).length;
    gChk.checked = cn === kids.length;
    gChk.indeterminate = cn > 0 && cn < kids.length;
  });
  const mh = $("bfMatchHint");
  if (mh) mh.textContent = hasFilter
    ? t("bf.matched", "筛选 {m}/{n}").replace("{m}", list.length).replace("{n}", _bfFiles.length)
    : "";
  const rb = $("bfReset");
  if (rb) rb.style.display = hasFilter ? "" : "none";
}
async function openBigFiles() {
  const anSeq = ++_anSeq;
  $("analysisStage").innerHTML = `<h2>${t("bf.title", "全盘大文件排行")}</h2>
    <div class="mbody"><div class="empty"><span class="spin"></span>
      ${t("bf.loading","正在查找大文件…")}</div></div>`;
  let r;
  try {
    r = await apiJSON(`${API}/__oc__/bigfiles`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ drive }),
    });
  } catch (e) {
    r = { error: String(e) };
  }
  if (_anSeq !== anSeq) return;  // 用户已切走：旧结果作废，不覆盖新页签
  if (!r || r.error) {
    $("analysisStage").innerHTML = `<h2>${t("bf.title", "全盘大文件排行")}</h2>
      <div class="mbody"><div class="empty">${esc((r && r.error) || t("up.fail", "检查失败"))}</div>
      <div style="text-align:right;padding-top:10px">
        <button class="tiny" id="bfClose">${t("cc.close", "关闭")}</button></div></div>`;
    $("bfClose").addEventListener("click", showFullView);
    return;
  }
  _bfFiles = r.files || [];
  _bfAllPaths = new Set(_bfFiles.map(f0 => f0.path));
  _bfSizes = new Map(_bfFiles.map(f0 => [f0.path, f0.size || 0]));
  _bfSelPaths = new Set([...selPaths].filter(p0 => _bfAllPaths.has(p0)));
  for (const p0 of [...selPaths])
    if (_bfAllPaths.has(p0) && !_bfSelPaths.has(p0)) selPaths.delete(p0);
  // 扩展名下拉：从本次结果聚合（按个数降序），纯前端过滤不重扫（Task 4）
  const _bfExtMap = new Map();
  for (const f0 of _bfFiles) {
    const e0 = _bfExtOf(f0.name);
    if (e0) _bfExtMap.set(e0, (_bfExtMap.get(e0) || 0) + 1);
  }
  const _bfExtOpts = [..._bfExtMap.entries()].sort((a, b) => b[1] - a[1]);
  $("analysisStage").innerHTML = `<h2>${t("bf.title", "全盘大文件排行")}
      <span class="hint">${t("bf.n", "前 {n} 名").replace("{n}", _bfFiles.length)}
        · ${r.engine === "wiztree" ? "WizTree MFT"
          : r.engine === "mft" ? "内置 MFT" : "PowerShell"}</span></h2>
    <div class="mbody">
      <div style="margin-bottom:8px;display:flex;gap:6px;justify-content:flex-end;
                  align-items:center;flex-wrap:wrap">
        <span class="hint">${t("bf.floorLbl", "体积 ≥")}</span>
        <input id="bfFloor" type="number" min="0" step="any" inputmode="decimal"
               class="tiny" style="width:76px" placeholder="MB">
        <span class="hint">MB</span>
        ${_bfExtOpts.length > 1 ? `<select id="bfExt" class="tiny" style="width:auto">
          <option value="">${t("bf.extAll", "全部扩展名")}</option>
          ${_bfExtOpts.map(([ex, n0]) =>
            `<option value="${esc(ex)}">${esc(ex)} · ${n0}</option>`).join("")}
        </select>` : ""}
        <select id="bfAge" class="tiny">
          <option value="0">${t("bf.age.all", "全部时间")}</option>
          <option value="7">${t("bf.age.7", "近 7 天")}</option>
          <option value="30">${t("bf.age.30", "近 30 天")}</option>
          <option value="90">${t("bf.age.90", "近 90 天")}</option>
        </select>
        <span id="bfMatchHint" class="hint"></span>
        <button id="bfReset" class="tiny ghost" style="display:none">${t("bf.reset", "重置过滤")}</button></div>
      <div id="bfRows"></div>
    <div style="text-align:right;padding-top:10px">
      <button class="tiny" id="bfClose">${t("cc.close", "关闭")}</button></div></div>`;
  _bfCap = 40;
  const resetAndRender = () => { _bfCap = 40; renderBfRows(); };
  renderBfRows();
  $("bfAge").addEventListener("change", resetAndRender);
  if ($("bfFloor")) $("bfFloor").addEventListener("input", resetAndRender);
  if ($("bfExt")) $("bfExt").addEventListener("change", resetAndRender);
  if ($("bfReset")) $("bfReset").addEventListener("click", () => {
    if ($("bfFloor")) $("bfFloor").value = "";
    if ($("bfExt")) $("bfExt").value = "";
    if ($("bfAge")) $("bfAge").value = "0";
    resetAndRender();
  });
  // 事件委托挂在 #bfRows 上：过滤重绘后复选框与「打开位置」依然可用
  $("bfRows").addEventListener("change", ev => {
    const t0 = ev.target;
    if (t0.classList.contains("bfChk")) {
      if (t0.checked) { selPaths.add(t0.dataset.p); _bfSelPaths.add(t0.dataset.p); }
      else { selPaths.delete(t0.dataset.p); _bfSelPaths.delete(t0.dataset.p); }
      const w0 = t0.closest(".vrow-wrap");
      if (w0) {
        const gChk = w0.querySelector(".bfGChk");
        const kids = [...w0.querySelectorAll(".bfChk")];
        const cn = kids.filter(k => k.checked).length;
        if (gChk) { gChk.checked = cn === kids.length; gChk.indeterminate = cn > 0 && cn < kids.length; }
      }
      updateFooter();
    } else if (t0.classList.contains("bfGChk")) {
      const w0 = t0.closest(".vrow-wrap");
      if (!w0) return;
      w0.querySelectorAll(".bfChk").forEach(c0 => {
        c0.checked = t0.checked;
        if (t0.checked) { selPaths.add(c0.dataset.p); _bfSelPaths.add(c0.dataset.p); }
        else { selPaths.delete(c0.dataset.p); _bfSelPaths.delete(c0.dataset.p); }
      });
      t0.indeterminate = false;
      updateFooter();
    }
  });
  $("bfRows").addEventListener("click", ev => {
    if (ev.target.closest("#bfMore")) {
      _bfCap = Infinity;
      renderBfRows();
      return;
    }
    const a = ev.target.closest(".rcpt");
    if (!a) return;
    apiJSON(`${API}/__oc__/reveal`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ path: a.dataset.p, select: true }),
    });
  });
  $("bfClose").addEventListener("click", showFullView);
}

/* 重复大文件（#34）：基于全盘扫描明细缓存，同体积分组 + 首尾 1MB 采样
   哈希证实。只报哈希一致的组（同体积内容不同不算），杜绝误导删除。
   只读不删 —— 删哪个由用户拿着路径自己决定。 */
async function openDupFiles() {
  const anSeq = ++_anSeq;
  $("analysisStage").innerHTML = `<h2>${t("dup.title", "重复大文件")}</h2>
    <div class="mbody"><div class="empty"><span class="spin"></span>
      ${t("dup.loading","正在检查重复文件…")}</div>
      <div id="dupProg" class="hint" style="margin-top:8px"></div></div>`;
  let polling = false, finished = false;
  const progTimer = setInterval(async () => {
    if (_anSeq !== anSeq) { clearInterval(progTimer); return; }
    if (polling) return;
    polling = true;
    try {
      const pr = await apiJSON(`${API}/__oc__/dupfiles/progress`);
      if (finished || _anSeq !== anSeq) return;
      const el = $("dupProg");
      if (el && pr.phase === "hashing" && pr.total > 0)
        el.textContent = t("dup.prog", "全量哈希核验中：{done}/{total} 个文件")
          .replace("{done}", pr.done).replace("{total}", pr.total);
    } catch (_) { /* 轮询失败不打扰 */ } finally { polling = false; }
  }, 600);
  let r;
  try {
    r = await apiJSON(`${API}/__oc__/dupfiles`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ drive }),
    });
  } catch (e) {
    r = { error: String(e) };
  } finally {
    finished = true;
    clearInterval(progTimer);
  }
  if (_anSeq !== anSeq) return;  // 用户已切走：旧结果作废，不覆盖新页签
  if (!r || r.error) {
    $("analysisStage").innerHTML = `<h2>${t("dup.title", "重复大文件")}</h2>
      <div class="mbody"><div class="empty">${esc((r && r.error) || t("up.fail", "检查失败"))}</div>
      <div style="text-align:right;padding-top:10px">
        <button class="tiny" id="dupClose">${t("cc.close", "关闭")}</button></div></div>`;
    $("dupClose").addEventListener("click", showFullView);
    return;
  }
  const g2 = (r.groups || []);
  // dup 勾选与全局 selPaths 联动的簿记：当前全部副本路径 + 各自体积
  // （供底部全局「清理选中项」的确认弹窗标注语义与体积估算）。
  _dupAllPaths = new Set(g2.flatMap(g0 => (g0.files || []).map(f0 => f0.path)));
  _dupSizes = new Map(g2.flatMap(g0 => (g0.files || []).map(f0 => [f0.path, g0.size])));
  _dupSelPaths = new Set([...selPaths].filter(p0 => _dupAllPaths.has(p0)));
  for (const p0 of [...selPaths])
    if (_dupAllPaths.has(p0) && !_dupSelPaths.has(p0)) selPaths.delete(p0);
  // 二轮审计方向 2：每组标一个「保留基准」（路径最短的一份，加锁不可勾），
  // 其余副本提供勾选框；勾选后走 /__oc__/delete-paths 批量移入回收站
  // （逐个过 check_deletable 护栏链，默认回收站，绝不静默永久删除）。
  const baseline = g => (g.files || []).reduce((a, b) =>
    (b.path || "").length < (a.path || "").length ? b : a);
  const maxWasted = Math.max(1, ...g2.map(g0 => g0.wasted || 0));
  const exts = [...new Set(g2.map(g0 => {
    const nm = ((g0.files && g0.files[0] && g0.files[0].name) || "").toLowerCase();
    const dot = nm.lastIndexOf(".");
    return dot > 0 ? nm.slice(dot) : "";
  }).filter(Boolean))].sort();
  $("analysisStage").innerHTML = `<h2>${t("dup.title", "重复大文件")}
      <span class="hint">${t("dup.n", "{n} 组 · 门槛 {v}")
        .replace("{n}", g2.length)
        .replace("{v}", fmt((r.floor_mb || 100) * 1024 * 1024))}</span></h2>
    <div class="mbody">
    <div class="hint">${t("dup.space", "按分配空间保守估算，至少保留一份。多硬链接文件已排除，— 表示无法测量。移入回收站不会立即释放空间。")}</div>
    ${g2.length ? `<div class="d" style="display:flex;gap:6px;align-items:center;flex-wrap:wrap">
      <button class="tiny" id="dupAll">${t("dup.all", "一键全选所有副本")}</button>
      <button class="tiny" id="dupKeepNew">${t("dup.keepNew", "保留最新")}</button>
      <button class="tiny" id="dupKeepOld">${t("dup.keepOld", "保留最早")}</button>
      <button class="tiny" id="dupNone">${t("dup.none2", "清空勾选")}</button>
      <select id="dupPreset" style="width:auto">
        <option value="0">${t("dup.p0", "预设：全部大小")}</option>
        <option value="1073741824">${t("dup.p1", "预设：仅 ≥1GB 的组")}</option>
        <option value="5368709120">${t("dup.p5", "预设：仅 ≥5GB 的组")}</option>
      </select>
      ${exts.length > 1 ? `<select id="dupExt" style="width:auto">
        <option value="">${t("dup.extAll", "全部扩展名")}</option>
        ${exts.map(ex => `<option value="${esc(ex)}">${esc(ex)}</option>`).join("")}
      </select>` : ""}
      <span class="hint" id="dupPickedN"></span></div>` : ""}
    ${g2.length ? g2.map((g, i) => {
      const base = baseline(g);
      const gname = (base.path || "").split(/[\\/]/).pop() || base.path;
      const gdot = gname.lastIndexOf(".");
      const gext = gdot > 0 ? gname.slice(gdot).toLowerCase() : "";
      const w0 = Math.max(2, ((g.wasted || 0) / maxWasted * 100)).toFixed(1);
      return `
      <div class="vrow-wrap" data-gsize="${g.size || 0}" data-xdir="${g.xdir ? 1 : 0}" data-ext="${esc(gext)}" data-bmtime="${base.mtime || 0}">
      <div class="vrow ${g.xdir ? "c-keep" : "c-clean"}" data-dup="${i}">
        <div class="vtop">
          <input type="checkbox" class="dupGChk" data-i="${i}"
            ${g.xdir ? "disabled" : ""} title="${t("dup.gChkTitle", "勾选=选中本组全部副本")}">
          <button class="tiny ghost dupexp" data-i="${i}">${t("sub.expand", "展开 ▾")}</button>
          <b class="fname" title="${esc(base.path)}">${esc(gname)}</b>
          <span class="vbadge ${g.xdir ? "unk" : "clean"}">${g.dup_count} ${t("fs.extFilesShort", "个")} · ${g.size_h}</span>
          ${g.xdir ? `<span class="vbadge keep">⚠ ${t("dup.xdirTag", "跨目录")}</span>
          <label style="cursor:pointer;display:inline-flex;align-items:center;gap:5px;color:var(--warn-fg)">
            <input type="checkbox" class="xdirAck" data-i="${i}">${t("dup.xdirAck2", "确认冗余")}</label>`
                   : `<span class="hint">${t("dup.samedir", "同目录副本，请核对用途")}</span>`}
          <span class="fsize">${t("dup.wasted", "预计可释放 {v}").replace("{v}", g.wasted_h)}</span>
        </div>
        <div class="vtrack"><i class="vfill" style="width:${w0}%"></i></div>
        <div class="vdesc">${i + 1} · ${t("dup.sameSize", "{n} 个互为副本，每个 {v}")
          .replace("{n}", g.dup_count).replace("{v}", g.size_h)}
          ${g.xdir ? ` · ${t("dup.xdir", "跨目录副本——可能是程序自带的多份拷贝（删除可能破坏对应程序）")}` : ""}</div>
      </div>
      <div class="vrow-kids" id="dupk${i}" style="display:none">
        ${g.files.map(f => {
          if (f === base || f.path === base.path) {
            return `<div class="logrow">
            <div class="t"><span style="word-break:break-all">🔒 <b>${t("dup.keep", "保留基准")}</b> · ${esc(f.path)} · ${t("dup.allocated", "占用")} ${esc(f.allocated_h)}</span>
            ${f.mtime_h ? `<span class="hint" style="margin-left:6px">${esc(f.mtime_h)}</span>` : ""}</div></div>`;
          }
          return `<div class="logrow">
          <div class="t"><label style="cursor:pointer;display:flex;align-items:center;gap:8px">
          <input type="checkbox" class="dupChk" data-p="${esc(f.path)}" data-mtime="${f.mtime || 0}"
            ${g.xdir ? "disabled" : ""} ${selPaths.has(f.path) ? "checked" : ""}>
          <span style="min-width:0;flex:1;word-break:break-all">${esc(f.path)} · ${t("dup.allocated", "占用")} ${esc(f.allocated_h)}</span>
          ${f.mtime_h ? `<span class="hint" style="flex:none">${esc(f.mtime_h)}</span>` : ""}</label>
          <a href="javascript:void(0)" class="rcpt" data-p="${esc(f.path)}"
             style="margin-left:6px">${t("bf.reveal", "打开位置")}</a></div></div>`;
        }).join("")}
      </div></div>`;
    }).join("")
      : `<div class="empty">${t("dup.empty", "没有发现互为副本的大文件（≥ {v} 且内容一致）")
          .replace("{v}", fmt((r.floor_mb || 100) * 1024 * 1024))}</div>`}
    <div id="dupFilterEmpty" class="empty" style="display:none">${t("dup.filterEmpty", "没有符合该扩展名的重复文件组")}</div>
    <div style="text-align:right;padding-top:10px">
      <span class="hint">${t("dup.useGlobal","选好文件后，点击底部的「清理选中项」。")}</span>
      <button class="tiny" id="dupClose">${t("cc.close", "关闭")}</button></div></div>`;
  $("dupClose").addEventListener("click", showFullView);
  const syncPicked = () => {
    const n = document.querySelectorAll("#analysisStage .dupChk:checked").length;
    const el = $("dupPickedN");
    if (el) el.textContent = t("dup.pickedN", "已勾选 {n} 个副本")
      .replace("{n}", n);
    document.querySelectorAll("#analysisStage .vrow-wrap[data-gsize]").forEach(w0 => {
      const gChk = w0.querySelector(".dupGChk");
      const kids = [...w0.querySelectorAll(".dupChk")].filter(c => !c.disabled);
      if (!gChk || !kids.length) return;
      const cn = kids.filter(c => c.checked).length;
      gChk.checked = cn === kids.length;
      gChk.indeterminate = cn > 0 && cn < kids.length;
    });
  };
  const setDupPath = (p, on) => {
    if (!p) return;
    if (on) { selPaths.add(p); _dupSelPaths.add(p); }
    else { selPaths.delete(p); _dupSelPaths.delete(p); }
  };
  const applyPreset = () => {
    const minv = parseInt(($("dupPreset") || {}).value || "0", 10);
    document.querySelectorAll("#analysisStage .vrow-wrap[data-gsize]").forEach(w0 => {
      if (w0.style.display === "none") return;
      const grp = w0.dataset.gsize;
      w0.querySelectorAll(".dupChk").forEach(c => {
        if (c.disabled) return;
        c.checked = !!grp && Number(grp) >= minv;
        setDupPath(c.dataset.p, c.checked);
      });
    });
    updateFooter();
    syncPicked();
    expandAllDupKids();
  };
  const expandAllDupKids = () => {
    // 勾选结果在收起的明细里看不见——操作后自动展开全部组（2026-11-17）
    document.querySelectorAll("#analysisStage .vrow-wrap[data-gsize] .vrow-kids")
      .forEach(k0 => { k0.style.display = ""; });
    document.querySelectorAll("#analysisStage .dupexp").forEach(b0 => {
      b0.textContent = t("sub.collapse", "收起 ▴");
    });
  };
  const allBtn = $("dupAll"), noneBtn = $("dupNone"), presetEl = $("dupPreset");
  const keepNewBtn = $("dupKeepNew"), keepOldBtn = $("dupKeepOld"), extEl = $("dupExt");
  const pickByTime = keepNewest => {
    document.querySelectorAll("#analysisStage .vrow-wrap[data-gsize]").forEach(w0 => {
      if (w0.style.display === "none" || w0.dataset.xdir === "1") return;
      const chks = [...w0.querySelectorAll(".dupChk")].filter(c => !c.disabled);
      if (!chks.length) return;
      const baseMt = Number(w0.dataset.bmtime || 0);
      let keepChk = null;
      let bestMt = baseMt;
      for (const c of chks) {
        const mt = Number(c.dataset.mtime || 0);
        if ((keepNewest && mt > bestMt) || (!keepNewest && mt > 0 && (bestMt === 0 || mt < bestMt))) {
          bestMt = mt;
          keepChk = c;
        }
      }
      for (const c of chks) {
        c.checked = (c !== keepChk);
        setDupPath(c.dataset.p, c.checked);
      }
    });
    updateFooter();
    syncPicked();
    expandAllDupKids();
  };
  if (keepNewBtn) keepNewBtn.addEventListener("click", () => pickByTime(true));
  if (keepOldBtn) keepOldBtn.addEventListener("click", () => pickByTime(false));
  if (extEl) extEl.addEventListener("change", () => {
    const want = extEl.value;
    let shown = 0;
    document.querySelectorAll("#analysisStage .vrow-wrap[data-gsize]").forEach(w0 => {
      const ok = !want || w0.dataset.ext === want;
      w0.style.display = ok ? "" : "none";
      if (ok) shown++;
    });
    const fe = $("dupFilterEmpty");
    if (fe) fe.style.display = (want && shown === 0) ? "" : "none";
  });
  if (allBtn) allBtn.addEventListener("click", () => {
    // 一键全选跳过跨目录组（data-xdir=1）与当前被扩展名筛选隐藏的组
    document.querySelectorAll("#analysisStage .vrow-wrap[data-gsize]").forEach(w0 => {
      if (w0.style.display === "none" || w0.dataset.xdir === "1") return;
      w0.querySelectorAll(".dupChk").forEach(c => {
        if (c.disabled) return;
        c.checked = true;
        setDupPath(c.dataset.p, true);
      });
    });
    updateFooter();
    syncPicked();
    expandAllDupKids();
  });
  if (noneBtn) noneBtn.addEventListener("click", () => {
    document.querySelectorAll("#analysisStage .dupChk").forEach(c => {
      c.checked = false;
      setDupPath(c.dataset.p, false);
    });
    updateFooter();
    syncPicked();
  });
  if (presetEl) presetEl.addEventListener("change", applyPreset);
  document.querySelectorAll("#analysisStage .xdirAck").forEach(a0 =>
    a0.addEventListener("change", () => {
      const w0 = a0.closest(".vrow-wrap");
      w0.querySelectorAll(".dupChk").forEach(c0 => {
        c0.disabled = !a0.checked;
        if (!a0.checked) { c0.checked = false; setDupPath(c0.dataset.p, false); }
      });
      const g0 = w0.querySelector(".dupGChk");
      if (g0) { g0.disabled = !a0.checked; if (!a0.checked) g0.checked = false; }
      updateFooter();
      syncPicked();
    }));
  // 组勾选 = 本组全部副本（联动全局 selPaths）
  document.querySelectorAll("#analysisStage .dupGChk").forEach(g0 =>
    g0.addEventListener("change", () => {
      const w0 = g0.closest(".vrow-wrap");
      w0.querySelectorAll(".dupChk").forEach(c0 => {
        if (c0.disabled) return;
        c0.checked = g0.checked;
        setDupPath(c0.dataset.p, g0.checked);
      });
      updateFooter();
      syncPicked();
    }));
  document.querySelectorAll("#analysisStage .dupChk").forEach(c =>
    c.addEventListener("change", () => {
      setDupPath(c.dataset.p, c.checked);
      updateFooter();
      syncPicked();
    }));
  syncPicked();
  [...document.querySelectorAll("#analysisStage .rcpt")].forEach(a =>
    a.addEventListener("click", () => {
      apiJSON(`${API}/__oc__/reveal`, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ path: a.dataset.p, select: true }),
      });
    }));
}
/* 分析中心：专项工具统一入口（第三视图页签，弹窗面板化呈现） */
const AN_TOOLS = [
  ["big", () => t("btn.bigFiles", "大文件排行"), openBigFiles],
  ["dup", () => t("btn.dupFiles", "重复大文件"), openDupFiles],
  ["appclean", () => t("btn.ac", "应用专清"), openAppClean],
  ["bloat", () => t("btn.bloat", "毒瘤清除"), openBloatware],
  ["snap", () => t("btn.snapDiff", "磁盘快照"), openSnapDiff],
  ["dl", () => t("btn.dlAdvice", "下载整理"), openDownloadsAdvice],
  ["jm", () => t("btn.jm", "磁盘迁移"), openJunctionMove],
  ["slim", () => t("btn.sysSlim", "系统瘦身"), openSysSlim],
];
let _anObserverBound = false;
let _anTool = "big";
function openAnalysis(tool) {
  _anTool = tool || "big";
  switchView("analysis");
  if (!_anObserverBound) {
    _anObserverBound = true;
    // 整块重渲染（childList 变化）时把分析视图滚回顶部——修复「扫描完成
    // 滚动条跳到最后」；进度文案等 characterData 更新不触发。
    new MutationObserver(() => {
      if (document.body.dataset.view !== "analysis") return;
      // 滚动容器是 #leftcol（overflow-y:auto），window.scrollTo 无效。
      // 微任务期布局未定，scrollIntoView 会被后续布局冲掉——双 rAF
      // 等两帧布局稳定后再归位到面板顶部。
      requestAnimationFrame(() => {
        $("analysisStage").scrollIntoView({ block: "start" });
        requestAnimationFrame(() =>
          $("analysisStage").scrollIntoView({ block: "start" }));
      });
    }).observe($("analysisStage"), { childList: true, subtree: false });
  }
  const tabsEl = $("anTabs");
  if (tool !== "jm") JM_BATCH = null;
  tabsEl.innerHTML = AN_TOOLS.map(([k, lab]) =>
    `<button type="button" class="seg${k === tool ? " on" : ""}" data-an="${k}" aria-pressed="${k === tool}" ${k === tool ? 'id="anCurrent"' : ""}>${esc(lab())}</button>`).join("");
  tabsEl.querySelectorAll("[data-an]").forEach(x =>
    x.addEventListener("click", () => {
      openAnalysis(x.dataset.an);
      $("anCurrent")?.focus({ preventScroll: true });
    }));
  const t0 = AN_TOOLS.find(x => x[0] === tool);
  if (t0) t0[2]();
}

/* Windows 官方组件安全瘦身：调用 DISM / powercfg / 传递优化官方命令 */
async function openSysSlim() {
  const anSeq = ++_anSeq;
  $("analysisStage").innerHTML = `<h2>${esc(t("slim.title", "Windows 官方组件安全瘦身"))}</h2>
    <div class="mbody"><div class="empty"><span class="spin"></span>${esc(t("slim.loading", "正在检测系统组件状态…"))}</div></div>`;
  let st;
  try {
    st = await apiJSON(`${API}/__oc__/sys-slim`);
  } catch (e) { st = { error: String(e) }; }
  if (anSeq !== _anSeq) return;
  if (st.error || !st.supported) {
    $("analysisStage").innerHTML = `<h2>${esc(t("slim.title", "Windows 官方组件安全瘦身"))}</h2>
      <div class="mbody"><div class="empty">${esc(st.error || t("slim.unsupported", "当前环境不支持此功能"))}</div></div>`;
    return;
  }
  const adm = !!st.is_admin;
  $("analysisStage").innerHTML = `<h2>${esc(t("slim.title", "Windows 官方组件安全瘦身"))}</h2>
    <div class="mbody">
      <div style="color:var(--dim);font-size:12.5px;margin-bottom:12px;line-height:1.6">
        ${esc(t("slim.intro","使用 Windows 自带的维护工具，需要管理员权限。"))}
      </div>
      ${!adm ? `<div class="hint" style="margin-bottom:10px">
        ${esc(t("slim.needAdm", "当前为普通权限，请先点击顶部「一键提权重启」后再执行。"))}</div>` : ""}
      <div class="rule" style="margin-bottom:10px">
        <div class="rh"><span class="rn">${esc(t("slim.dismTitle", "WinSxS 组件存储清理（DISM）"))}</span>
          <span class="badge b-cat">StartComponentCleanup</span></div>
        <div class="rd">${esc(t("slim.dismDesc", "调用 Dism.exe 安全清理已被新版本取代的旧系统更新备份，保留当前系统完整性（耗时约 1~3 分钟）。"))}</div>
        <div class="racts"><button class="tiny primary" data-slim="dism_cleanup" ${adm ? "" : "disabled"}>${esc(t("slim.runBtn", "执行清理"))}</button></div>
      </div>
      <div class="rule" style="margin-bottom:10px">
        <div class="rh"><span class="rn">${esc(t("slim.hiberTitle", "休眠文件管理（hiberfil.sys）"))}</span>
          <span class="badge ${st.hiber_on ? "b-mid" : "b-cat"}">${st.hiber_on ? esc(t("slim.hiberOn", "已开启 · 占用 {v}").replace("{v}", st.hiber_h)) : esc(t("slim.hiberOff", "已关闭 · 0 B"))}</span></div>
        <div class="rd">${esc(t("slim.hiberDesc", "调用 powercfg 关闭休眠可立即释放数 GB 系统盘空间；关闭后将无法使用「休眠」与「快速启动」（可随时在此重新开启）。"))}</div>
        <div class="racts">${st.hiber_on
          ? `<button class="tiny go" data-slim="hiber_off" ${adm ? "" : "disabled"}>${esc(t("slim.hiberOffBtn", "关闭休眠并释放"))}</button>`
          : `<button class="tiny ghost" data-slim="hiber_on" ${adm ? "" : "disabled"}>${esc(t("slim.hiberOnBtn", "重新开启休眠"))}</button>`}</div>
      </div>
      <div class="rule">
        <div class="rh"><span class="rn">${esc(t("slim.doTitle", "传递优化下载缓存"))}</span>
          <span class="badge b-cat">DeliveryOptimization</span></div>
        <div class="rd">${esc(t("slim.doDesc", "清理 Windows Update / 应用商店的 P2P 下载缓存文件。"))}</div>
        <div class="racts"><button class="tiny primary" data-slim="do_cache" ${adm ? "" : "disabled"}>${esc(t("slim.runBtn", "执行清理"))}</button></div>
      </div>
      <div id="slimMsg" style="margin-top:10px;font-size:12px;color:var(--dim2);line-height:1.6"></div>
    </div>`;
  const slimBtns = [...$("analysisStage").querySelectorAll("[data-slim]")];
  slimBtns.forEach(b => b.addEventListener("click", async () => {
    const act = b.dataset.slim;
    const msg = $("slimMsg");
    if (!(await uiConfirm(t("slim.confirm", "确认执行该 Windows 官方维护操作？")))) return;
    slimBtns.forEach(x => { x.disabled = true; });
    msg.innerHTML = `<span class="spin"></span>${esc(t("slim.running", "正在执行官方命令，请勿关闭窗口…"))}`;
    try {
      const r = await apiJSON(`${API}/__oc__/sys-slim`, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: act }),
      });
      if (_anSeq !== anSeq) return;
      if (!r.ok) {
        msg.innerHTML = `<span class="res-err">${esc(r.error || "执行失败")}</span>`;
        slimBtns.forEach(x => { x.disabled = false; });
        return;
      }
      const note = r.freed_h
        ? t("slim.doneFreed", "执行完成，已释放 {v}。").replace("{v}", r.freed_h)
        : t("slim.done", "执行完成。");
      toast(note);
      try { await loadState(); } catch (_) {}
      if (_anSeq === anSeq) openSysSlim();
    } catch (e) {
      if (_anSeq !== anSeq) return;
      msg.innerHTML = `<span class="res-err">${esc(e && e.message || String(e))}</span>`;
      slimBtns.forEach(x => { x.disabled = false; });
    }
  }));
}

/* 毒瘤软件完整清除：两段式 —— 先跑官方卸载程序，再由用户点「清扫残留」
   做目录/注册表精准清理。扫描只读不删。 */
async function openBloatware(fresh = false) {
  const anSeq = ++_anSeq;
  $("analysisStage").innerHTML = `<h2>${t("bw.title", "毒瘤软件清除")}</h2>
    <div class="mbody"><div class="empty"><span class="spin"></span>
      ${t("bw.loading", "正在对照签名库扫描（注册表卸载项 + 已知目录）…")}</div></div>`;
  let r;
  try {
    r = await apiJSON(`${API}/__oc__/bloatware/scan`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ fresh: !!fresh }) });
  } catch (e) { r = { error: String(e) }; }
  if (_anSeq !== anSeq) return;  // 用户已切走：旧结果作废，不覆盖新页签
  if (!r || r.error) {
    $("analysisStage").innerHTML = `<h2>${t("bw.title", "毒瘤软件清除")}</h2>
      <div class="mbody"><div class="empty">${esc((r && r.error) || t("up.fail", "检查失败"))}</div>
      <div style="text-align:right;padding-top:10px">
        <button class="tiny" id="bwClose">${t("cc.close", "关闭")}</button></div></div>`;
    $("bwClose").addEventListener("click", showFullView);
    return;
  }
  const found = r.found || [];
  const hit = found.filter(a => a.uninstall || a.quiet || (a.residue_dirs || []).length);
  $("analysisStage").innerHTML = `<h2>${t("bw.title", "毒瘤软件清除")}
      <span class="hint">${t("bw.n", "发现 {n} 项").replace("{n}", hit.length)}</span></h2>
    <div class="mbody">${hit.length ? hit.map((a, i) => `
      <div class="logrow">
        <div class="t"><b>${esc(a.display)}</b>
          ${a.install_location ? `<span class="d">${esc(a.install_location)}</span>` : ""}</div>
        ${(a.uninstall || a.quiet) ? `<div class="d">
          <button class="tiny bw-un" data-i="${i}">${t("bw.uninstall", "① 跑官方卸载程序")}</button>
          <span class="hint">${t("bw.unTip","卸载完成后，点击「② 清扫残留」。")}</span></div>` : ""}
        ${(a.residue_dirs || []).length ? `<div class="d">${t("bw.residue", "已知残留目录：")}${esc(a.residue_dirs.join("、"))}</div>` : ""}
        ${(a.residue_dirs || []).length || a.reg_key ? `<div class="d">
          <button class="tiny bw-sw" data-i="${i}">${t("bw.sweep", "② 清扫残留（目录入回收站 + 注册表键）")}</button></div>` : ""}
      </div>`).join("")
      : `<div class="empty">${t("bw.clean", "签名库内的常见毒瘤软件未在本机发现 ✓")}</div>`}
    <div style="text-align:right;padding-top:10px">
      <button class="tiny" id="bwRescan">${t("bw.rescan", "重新扫描")}</button>
      <button class="tiny" id="bwClose">${t("cc.close", "关闭")}</button></div></div>`;
  $("bwClose").addEventListener("click", showFullView);
  $("bwRescan").addEventListener("click", () => openBloatware(true));
  [...document.querySelectorAll("#analysisStage .bw-un")].forEach(b =>
    b.addEventListener("click", () => {
      const a = hit[+b.dataset.i];
      if (!a.reg_key) { toast(t("bw.noReg", "这项没有注册表卸载入口，请手动卸载")); return; }
      // 安全设计：客户端只传 reg_key，卸载命令由服务端实时从注册表读取
      //（防任意命令注入），reg_key 白名单限定在 Uninstall 子树。
      apiJSON(`${API}/__oc__/bloatware/uninstall`, { method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ reg_key: a.reg_key }) }).then(rr =>
          toast(rr.ok ? t("bw.unLaunched", "官方卸载程序已启动，完成向导后回来点「② 清扫残留」")
                      : (rr.error || t("up.fail", "检查失败"))))
        .catch(e => toast(e && e.message || String(e)));
    }));
  [...document.querySelectorAll("#analysisStage .bw-sw")].forEach(b =>
    b.addEventListener("click", async () => {
      const a = hit[+b.dataset.i];
      b.disabled = true; b.textContent = t("bw.sweeping", "清扫中…");
      const rr = await apiJSON(`${API}/__oc__/bloatware/sweep`, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ reg_key: a.reg_key,
                               dirs: a.residue_dirs || [] }) }).catch(e => ({ ok: false, error: String(e) }));
      if (!rr.ok || rr.error) {
        toast(rr.error || t("up.fail", "检查失败"));
      } else {
        const dirN = (rr.results || []).filter(x => x.ok && x.trashed).length;
        toast(t("bw.sweptDetail", "残留清扫完成：移入回收站 {d} 个目录，删除 {r} 条注册表键")
          .replace("{d}", dirN).replace("{r}", rr.reg_deleted || 0));
      }
      if (_anSeq === anSeq) openBloatware(true);
    }));
}

/* C 盘无损搬家 v2：整目录迁移到目标盘并原位建 Junction；
   每个目标使用新目录，避免混合不同来源的数据。 */
let JM_BATCH = null;   // 勾选搬家：待迁移目录清单（占用排行勾选后进入）
async function openJunctionMove() {
  const anSeq = ++_anSeq;  // 切入迁移页签时作废其它分析工具的在途异步结果
  const others = (STATE.drives || []).filter(d => !d.is_system)
    .map(d => d.letter);
  if (JM_BATCH && JM_BATCH.length) {
    const srcDrives = new Set(JM_BATCH.map(x0 => String(x0.p || "").slice(0, 1).toUpperCase()).filter(Boolean));
    const batchTargets = (STATE.drives || []).map(d => d.letter).filter(l => !srcDrives.has(String(l).toUpperCase()));
    // 批量模式：勾选的多个目录整体迁到目标根目录下（同名子目录）
    $("analysisStage").innerHTML = `<h2>${t("jm.batchTitle", "批量搬家（{n} 个目录）")
        .replace("{n}", JM_BATCH.length)}</h2>
      <div class="mbody">
        <div class="d">${t("jm.batchIntro","依次迁移并校验以下目录。迁移失败或切换工具时，剩余目录将暂停迁移。")}</div>
        <div class="d">${(() => {
          const maxS = Math.max(1, ...JM_BATCH.map(x0 => x0.s || 0));
          return JM_BATCH.map(x0 => {
            const w0 = Math.max(2, ((x0.s || 0) / maxS * 100)).toFixed(1);
            return `<label style="display:flex;align-items:center;gap:8px;margin-bottom:4px">
              <span style="min-width:0;flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;word-break:break-all">📁 ${esc(x0.p)}</span>
              <span class="vtrack" style="flex:0 0 24%"><i class="vfill" style="width:${w0}%"></i></span>
              <span class="hint" style="flex:none">${fmt(x0.s || 0)}</span></label>`;
          }).join("");
        })()}</div>
        <div class="d"><label>${t("jm.drive", "目标盘：")}</label>
          <select id="jmDrive" style="width:100%"${batchTargets.length ? "" : " disabled"}>${batchTargets.length
            ? batchTargets.map(d0 => `<option>${d0}:</option>`).join("")
            : `<option value="">${t("jm.noDrive", "未发现其他本地盘")}</option>`}</select></div>
        <div class="d"><label>${t("jm.sub", "目标子文件夹（可选，自动创建）：")}</label>
          <input type="text" id="jmSub" style="width:100%" placeholder="${t("jm.subPh", "留空 = 迁到目标盘根目录下")}"></div>
        <div class="d hint">${t("jm.warn","请先关闭相关程序。目标目录必须是新目录，复制后会逐个核对文件。")}</div>
        <div style="text-align:right;padding-top:10px">
          <button class="go" id="jmGo"${batchTargets.length ? "" : " disabled"}>${t("jm.go", "开始批量搬家")}</button>
          <button class="tiny" id="jmClose">${t("cc.close", "关闭")}</button></div></div>`;
    $("jmClose").onclick = showFullView;
    $("jmGo").addEventListener("click", async () => {
      const drv = $("jmDrive") && $("jmDrive").value;
      if (!drv) { toast(t("jm.noDrive", "未发现其他本地盘")); return; }
      const btn = $("jmGo");
      btn.disabled = true;
      const results = [];
      const paths = JM_BATCH.map(item => item.p);
      const stop = $("jmClose");
      stop.textContent = t("jm.stop", "完成当前目录后停止");
      let stopping = false;
      stop.onclick = () => { stopping = true; stop.disabled = true; };
      $("jmDrive").disabled = $("jmSub").disabled = true;
      const sub = (($("jmSub") || {}).value || "").trim()
        .replace(/^\\+|\\+$/g, "");
      for (const src of paths) {
        if (stopping || _anSeq !== anSeq) break;
        btn.textContent = (results.length + 1) + "/" + paths.length + " · "
          + t("jm.batching", "搬家中：{src}").replace("{src}", src.split("\\").pop() || src);
        const dst = drv + "\\" + (sub ? sub + "\\" : "") +
          (src.split(":").pop() || "").replace(/^\\/, "");
        const r0 = await apiJSON(`${API}/__oc__/junction-move`, {
          method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ src, dst }) }).catch(e => ({ error: String(e) }));
        const okOne = !r0.error;
        results.push({ src, ok: okOne, err: r0.error || r0.note || "",
                       files: r0.files || 0 });
        if (okOne) {
          selPaths.delete(src);
          const sDrv = String(src || "").slice(0, 1).toUpperCase();
          if (sDrv) { FS_CACHE.delete(sDrv); dirtyScanDrives.add(sDrv); }
          const tDrv = String(drv || "").slice(0, 1).toUpperCase();
          if (tDrv) { FS_CACHE.delete(tDrv); dirtyScanDrives.add(tDrv); }
        }
        if (r0.error) break;
      }
      updateFooter();
      if (_anSeq === anSeq) JM_BATCH = null;
      const okN = results.filter(r0 => r0.ok).length;
      toast(t("jm.batchDone", "迁移成功 {ok}/{total}，未执行 {left}")
        .replace("{ok}", okN).replace("{total}", paths.length).replace("{left}", paths.length - results.length)
        + (results.some(r0 => r0.err) ? " · " + results.filter(r0 => r0.err)
            .map(r0 => r0.src + "：" + r0.err).join("；") : ""));
      if (_anSeq === anSeq) openJunctionMove();
    });
    return;
  }
  $("analysisStage").innerHTML = `<h2>${t("jm.title", "磁盘迁移")}</h2>
    <div class="mbody">
      <div class="d">${t("jm.intro","把目录移到其他盘，原路径仍可使用。需要时可迁回。")}</div>
      <div class="d"><label>${t("jm.src", "源目录：")}</label>
        <input type="text" id="jmSrc" style="width:100%" placeholder="C:\\Users\\xx\\AppData\\Local\\SomeApp"></div>
      <div class="d"><label>${t("jm.mode", "目标：")}</label>
        <select id="jmMode" style="width:100%">
          <option value="same">${t("jm.same", "其他盘同名目录（如 D:\\SomeApp）")}</option>
          <option value="custom">${t("jm.custom", "自定义目标路径")}</option>
        </select></div>
      <div class="d" id="jmSameRow">${others.length
        ? `<label>${t("jm.drive", "目标盘：")}</label><select id="jmDrive" style="width:100%">${others.map(d => `<option>${d}:</option>`).join("")}</select>`
        : `<span class="hint">${t("jm.noDrive", "未发现其他本地盘")}</span>`}</div>
      <div class="d" id="jmCustomRow" style="display:none"><label>${t("jm.path", "目标路径：")}</label>
        <input type="text" id="jmDst" style="width:100%" placeholder="D:\\Moved\\SomeApp"></div>
      <div class="d hint">${t("jm.warn","请先关闭相关程序。目标目录必须是新目录，复制后会逐个核对文件。")}</div>
      <div style="text-align:right;padding-top:10px">
        <button class="go" id="jmGo">${t("jm.go", "开始搬家")}</button>
        <button class="tiny" id="jmClose">${t("cc.close", "关闭")}</button></div></div><div id="jmRecs"></div>`;
  $("jmMode").addEventListener("change", () => {
    $("jmSameRow").style.display = $("jmMode").value === "same" ? "" : "none";
    $("jmCustomRow").style.display = $("jmMode").value === "custom" ? "" : "none";
  });
  $("jmClose").addEventListener("click", showFullView);
  $("jmSrc").addEventListener("input", () => {
    const sDrv = ($("jmSrc").value.trim().match(/^([A-Za-z]):/) || [])[1];
    if (!sDrv) return;
    const sel = $("jmDrive");
    if (!sel) return;
    [...sel.options].forEach(o0 => {
      o0.disabled = o0.value.replace(/:$/, "").toUpperCase() === sDrv.toUpperCase();
    });
    if (sel.selectedOptions[0] && sel.selectedOptions[0].disabled) {
      const first = [...sel.options].find(o0 => !o0.disabled);
      if (first) sel.value = first.value;
    }
  });
  $("jmGo").addEventListener("click", async () => {
    const src = $("jmSrc").value.trim();
    if (!src) { toast(t("jm.needSrc", "请填源目录")); return; }
    const mode = $("jmMode").value;
    let dst;
    if (mode === "same") {
      const drv = $("jmDrive") && $("jmDrive").value;
      if (!drv) { toast(t("jm.noDrive", "未发现其他本地盘")); return; }
      dst = drv + "\\" + src.split(":").pop().replace(/^\\/, "");
    } else {
      dst = $("jmDst").value.trim();
    }
    if (!dst) { toast(t("jm.needDst", "请填目标路径")); return; }
    const btn = $("jmGo");
    btn.disabled = true; btn.textContent = t("jm.working", "搬家中（拷贝→校验→建映射）…");
    try {
      const r = await apiJSON(`${API}/__oc__/junction-move`, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ src, dst }) });
      if (r.error) {
        toast(r.error + (r.locked ? "\n" + r.locked.join("\n") : ""));
        return;
      }
      toast(t("jm.done", "搬家完成：{files} 个文件已迁移，原位置已建 Junction。").replace("{files}", r.files)
        + (r.note ? " " + r.note : ""));
      if (_anSeq === anSeq) openJunctionMove();
    } catch (ex) {
      toast(ex && ex.message || String(ex));
    } finally {
      if ($("jmGo")) { $("jmGo").disabled = false; $("jmGo").textContent = t("jm.go", "开始搬家"); }
    }
  });
  const recs = await apiJSON(`${API}/__oc__/junction/list`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: "{}",
  }).catch(() => null);
  if (_anSeq !== anSeq) return;
  const list = recs && recs.records || [];
  const recBox = $("jmRecs");
  if (list.length && recBox) {
    recBox.innerHTML = `<div class="mbody"><h3>${t("jm.records", "搬家记录（一键迁回）")}</h3>
      ${list.map(r0 => `<div class="logrow"><div class="t">${esc(r0.src)} → ${esc(r0.dst)}
        ${r0.state === "active" && r0.note ? esc(r0.note) : ""}
        ${r0.merged || (r0.state && r0.state !== "active")
          ? esc(r0.note || [t("jm.review", "需人工核对"), r0.state, r0.backup, r0.staging].filter(Boolean).join(" · "))
          : `<a href="javascript:void(0)" class="rcpt jm-rest" data-s="${esc(r0.src)}">${t("jm.restore", "迁回")}</a>`}</div></div>`).join("")}
      </div>`;
    [...recBox.querySelectorAll(".jm-rest")].forEach(a =>
      a.addEventListener("click", async () => {
        try {
          const rr = await apiJSON(`${API}/__oc__/junction-restore`, {
            method: "POST", headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ src: a.dataset.s }) });
          toast(rr.error || rr.note || t("jm.restored", "已迁回原位"));
          if (_anSeq === anSeq) openJunctionMove();
        } catch (ex) {
          toast(ex && ex.message || String(ex));
        }
      }));
  }
}

/* 占用排行跨层级实时搜索（v2.12）：扫描缓存内按名字/路径模糊匹配 */
$("fsSearch").addEventListener("keydown", e => {
  if (e.key !== "Enter") return;
  const q = e.target.value.trim();
  if (!q) return;
  e.preventDefault();
  openFsSearch(q);
});
async function openFsSearch(q) {
  $("modal").innerHTML = `<h2>${t("fs.searchTitle", "全盘搜索")}</h2>
    <div class="mbody"><div class="empty"><span class="spin"></span>
      ${t("fs.searching", "正在检索扫描缓存…")}</div></div>`;
  $("mask").classList.add("on");
  const r = await apiJSON(`${API}/__oc__/fs-search`, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ drive, q }) }).catch(e => ({ error: String(e) }));
  const ms = r.matches || [];
  $("modal").innerHTML = `<h2>${t("fs.searchTitle", "全盘搜索")}
      <span class="hint">「${esc(q)}」· ${ms.length} 条</span></h2>
    <div class="mbody">${ms.length ? ms.map(m0 => `
      <div class="logrow">
        <div class="t"><span style="word-break:break-all">${esc(m0.path)}</span>
          <span class="freed">${m0.size_h}</span></div>
        <div class="d"><a href="javascript:void(0)" class="rcpt" data-p="${esc(m0.path)}">${t("bf.reveal", "在资源管理器中打开位置")}</a></div>
      </div>`).join("")
      : `<div class="empty">${r.error ? esc(r.error) : esc(t("fs.searchNone2", "扫描缓存里没有匹配项"))}</div>`}
    <div style="text-align:right;padding-top:10px">
      <button class="tiny" id="fsSClose">${t("cc.close", "关闭")}</button></div></div>`;
  $("fsSClose").addEventListener("click", closeModal);
  [...document.querySelectorAll("#modal .rcpt")].forEach(a =>
    a.addEventListener("click", () => {
      apiJSON(`${API}/__oc__/reveal`, { method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ path: a.dataset.p, select: true }) });
    }));
}

/* 磁盘快照（v2.12 Snapshot Diff）：对比两次扫描快照，按增量降序揪出回涨元凶 */
async function openSnapDiff(selDrive) {
  const anSeq = ++_anSeq;
  const drives = STATE.drives || [];
  const cur = String(selDrive || drive || "C");
  const drvSel = cur.replace(/:$/, "").toUpperCase();
  const drv0 = drvSel[0] || "C";
  $("analysisStage").innerHTML = `<h2>${t("sd.title", "磁盘快照")}</h2>
    <div class="mbody">
      <div class="sdDrives">${drives.map(d => `<button type="button" class="seg${d.letter === drv0 ? " on" : ""}" data-sd-drive="${esc(d.letter)}" aria-pressed="${d.letter === drv0}">${esc(d.letter)}: · ${t("drv.free", "可用 {v}").replace("{v}", esc(d.free_h))}</button>`).join("")}</div>
      <label>${t("sd.range", "对比间隔")} <select id="sdDays">
        ${[1, 7, 30, 90].map(n => `<option value="${n}" ${n === 7 ? "selected" : ""}>${n} ${t("sd.days", "天")}</option>`).join("")}
      </select></label>
      <div id="sdBody"><div class="empty"><span class="spin"></span>
        ${t("sd.loading", "正在对比扫描快照…")}</div></div>
    </div>`;
  let sdRequest = 0;
  const load0 = async () => {
    const request = ++sdRequest;
    const selected = document.querySelector("#analysisStage [data-sd-drive].on")?.dataset.sdDrive || drv0;
    $("sdBody").textContent = t("sd.loading", "正在对比扫描快照…");
    const r = await apiJSON(`${API}/__oc__/snapshot/diff`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ drive: selected, days: Number($("sdDays").value) }) }).catch(e0 => ({ error: String(e0) }));
    if (_anSeq !== anSeq || request !== sdRequest) return;
    const box = $("sdBody");
    if (!box) return;
    if (!r || r.error) { box.innerHTML = `<div class="empty">${esc((r && r.error) || t("up.fail", "检查失败"))}</div>`; return; }
    const signed = n => (n > 0 ? "+" : n < 0 ? "−" : "") + fmt(Math.abs(n));
    const changes = r.file_changes || [];
    const d0 = r.diff || [];
    const nf = r.new_files || [];
    const spine = d0.slice(0, 14);
    const other = d0.find(x => x.delta * d0[0].delta < 0);
    if (other && !spine.includes(other)) spine[spine.length - 1] = other;
    const maxAbs = Math.max(1, ...spine.map(x => Math.abs(x.delta)));
    const spineChart = spine.length ? `<div class="spinechart">${spine.map(x => {
      const up = x.delta > 0;
      const h0 = Math.max(4, Math.round(Math.abs(x.delta) / maxAbs * 100));
      const tip = `${esc(x.path)} · ${t("sd.was", "当时")} ${fmt(x.then)} → ${t("sd.now2", "现在")} ${fmt(x.now)}`;
      const col = up
        ? `<div class="shalf up"><span class="sval">+${fmt(Math.abs(x.delta))}</span><i style="height:${h0}%"></i></div><div class="shalf down"></div>`
        : `<div class="shalf up"></div><div class="shalf down"><i style="height:${h0}%"></i><span class="sval">−${fmt(Math.abs(x.delta))}</span></div>`;
      return `<div class="scol" title="${tip}">${col}<div class="saxis"></div><b class="slab">${esc(x.path.replace(/^.:\\/, "").slice(0, 18))}</b></div>`;
    }).join("")}</div>` : `<div class="empty">${t("sd.noDiff", "可比较的目录没有体积变化")}</div>`;
    box.innerHTML = `
      <div class="t"><b>${esc(r.past_date)} → ${esc(r.latest_date)}</b></div>
      <div class="d">${t("sd.compared", "可比目录变化")}　+${fmt(r.growth_bytes)}　−${fmt(r.shrink_bytes)}</div>
      <div class="d hint">${t("sd.unknown","仅比较两次扫描都记录的目录。未匹配目录数")} ${r.unmatched_dirs}</div>
      <div class="d">${t("sd.freeChange", "整盘可用空间变化")} · <b>${Number.isFinite(r.free_delta) ? signed(r.free_delta) : t("sd.missing", "缺少可比容量记录")}</b></div>
      ${spineChart}
      ${Object.keys(r.series || {}).length ? `<details class="sdChanges" open>
        <summary>${t("sd.history","重点目录 · 近 90 天已采样记录")}</summary>
        <select id="sdTrack" style="width:100%">${Object.keys(r.series).map(path => `<option value="${esc(path)}">${esc(path)}</option>`).join("")}</select>
        <section id="sdSeries"></section></details>` : ""}
      ${(r.apps || []).length ? `<details class="sdChanges" open><summary>${t("sd.apps","按路径推断的软件变化 · 仅统计两次均在榜的文件")}</summary>
        ${r.apps.map(x => `<div><span>${esc(x.name)}</span><b>${signed(x.delta)}</b></div>`).join("")}</details>` : ""}
      ${(r.possible_moves || []).length ? `<details class="sdChanges"><summary>${t("sd.moves","疑似移动 · 仅按同名同大小匹配")}</summary>
        ${r.possible_moves.map(x => `<div><span>${esc(x.old)} → ${esc(x.path)}</span><b>${fmt(x.size)}</b></div>`).join("")}</details>` : ""}
      ${(r.left_list || []).length ? `<details class="sdChanges"><summary>${t("sd.left","离榜大文件 · 可能缩小、移动或删除")}</summary>
        ${r.left_list.map(x => `<div><span>${esc(x.path)}</span><b>${fmt(x.size)}</b></div>`).join("")}</details>` : ""}
      ${changes.length ? `<details class="sdChanges" open>
        <summary>${t("sd.changes", "两次均在榜的大文件变化")} · ${changes.length}/${r.file_change_count}</summary>
        ${changes.map(x => `<div><span>${esc(x.path)}<small>${fmt(x.then)} → ${fmt(x.now)}</small></span><b>${signed(x.delta)}</b></div>`).join("")}
      </details>` : ""}
      <div class="t" style="margin-top:14px"><b>${t("sd.nfTitle", "新入榜的大文件")}</b>
        ${nf.length ? `<span class="hint">${t("sd.nfN", "{n} 个 · 共 {v}")
          .replace("{n}", r.new_files_total).replace("{v}", esc(r.new_files_size))}</span>` : ""}</div>
      ${nf.length && r.files_available ? (() => {
        // 按顶层目录聚合（扫描概览同款：排行行横条 + 展开▾ 内联子项）
        const gmap = new Map();
        for (const f0 of nf) {
          const seg0 = f0.path.replace(/^.:\\/, "").split(/[\\/]/)[0] || "其他";
          const g0 = gmap.get(seg0) || { name: seg0, size: 0, count: 0, files: [] };
          g0.size += f0.size; g0.count += 1;
          if (g0.files.length < 80) g0.files.push(f0);
          gmap.set(seg0, g0);
        }
        const garr = [...gmap.values()].sort((a, b) => b.size - a.size);
        const top = garr.slice(0, 12);
        const rest = garr.slice(12);
        if (rest.length) top.push({
          name: t("sd.nfOther", "其他目录"), size: rest.reduce((a, g0) => a + g0.size, 0),
          count: rest.reduce((a, g0) => a + g0.count, 0),
          files: rest.flatMap(g0 => g0.files).slice(0, 80), merged: true });
        const maxG = Math.max(1, ...top.map(g0 => g0.size));
        return top.map((g0, gi) => {
          const w0 = Math.max(2, (g0.size / maxG * 100)).toFixed(1);
          return `<div class="vrow-wrap"><div class="vrow" data-nf="${gi}">
          <div class="vtop">
            <b class="fname" title="${esc(g0.name)}">${esc(g0.name)}</b>
            <span class="vbadge clean">${g0.count} ${t("fs.extFilesShort", "个")}</span>
            ${g0.merged ? `<span class="vbadge unk">${t("sd.nfMerged", "多目录合并")}</span>` : ""}
            <button class="tiny ghost nfexp" data-nf="${gi}">${t("sub.expand", "展开 ▾")}</button>
            <span class="fsize">${fmt(g0.size)}</span>
          </div>
          <div class="vtrack"><i class="vfill" style="width:${w0}%;background:linear-gradient(90deg,var(--warn),var(--danger))"></i></div>
          <div class="vdesc">${t("sd.nfDesc","首次上榜的文件可能早已存在，点击查看详情。")}</div>
        </div>
        <div class="vrow-kids" id="nfk${gi}" style="display:none">
          ${g0.files.map(f0 => `
          <div class="logrow">
            <div class="t"><span style="word-break:break-all">${esc(f0.path)}</span>
              <span class="freed" style="color:var(--warn-fg)">${f0.size_h}</span></div>
          </div>`).join("")}
          ${g0.count > g0.files.length ? `<div class="hint" style="padding:4px 8px">
            ${t("sd.nfTrunc", "仅展示前 {n} 个，其余略").replace("{n}", g0.files.length)}</div>` : ""}
        </div></div>`;
        }).join("");
      })()
        : `<div class="empty">${r.files_available
            ? t("sd.nfNone", "没有新入榜的大文件")
            : t("sd.nfOld", "对比基线太老（当时还没有文件清单）——明天再对比即可看到新增文件")}</div>`}`;
    const track = $("sdTrack");
    if (track) {
      const key = "oc-snapshot-track-" + selected;
      try {
        const saved = localStorage.getItem(key);
        if (saved && Array.isArray(r.series[saved])) track.value = saved;
      } catch (_) {}
      const draw = () => {
        const rows = r.series[track.value] || [];
        const peak = Math.max(1, ...rows.map(row => row[1]));
        $("sdSeries").innerHTML = rows.slice().reverse().map(([date, size]) =>
          `<div><time>${esc(date)}</time><i style="width:${100 * size / peak}%"></i><b>${fmt(size)}</b></div>`).join("");
      };
      track.onchange = () => {
        try { localStorage.setItem(key, track.value); } catch (_) {}
        draw();
      };
      draw();
    }
  };
  const buttons = $("analysisStage").querySelectorAll("[data-sd-drive]");
  buttons.forEach(button => button.addEventListener("click", () => {
    buttons.forEach(b => {
      b.classList.toggle("on", b === button);
      b.setAttribute("aria-pressed", String(b === button));
    });
    load0();
  }));
  $("sdDays").addEventListener("change", load0);
  await load0();
}

/* 应用专清（v2.15 方向三）：国民级大软件与开发者缓存结构化拆解。
   cache 项可一键移入回收站；data 项给处理建议；core 项锁定警示。 */
async function openAppClean(fresh = false) {
  const anSeq = ++_anSeq;
  $("analysisStage").innerHTML = `<h2>${t("ac.title", "应用专清")}</h2>
    <div class="mbody"><div class="empty"><span class="spin"></span>
      ${t("ac.loading", "正在测量各应用的数据目录…")}</div></div>`;
  const r = await apiJSON(`${API}/__oc__/appclean/scan`, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ drive, fresh: !!fresh }) }).catch(e => ({ error: String(e) }));
  if (_anSeq !== anSeq) return;  // 用户已切走：旧结果作废，不覆盖新页签
  if (!r || r.error) {
    $("analysisStage").innerHTML = `<h2>${t("ac.title", "应用专清")}</h2>
      <div class="mbody"><div class="empty">${esc((r && r.error) || t("up.fail", "检查失败"))}</div>
      <div style="text-align:right;padding-top:10px">
        <button class="tiny" id="acRescan">${t("ac.rescan", "重新扫描")}</button>
        <button class="tiny" id="acClose">${t("cc.close", "关闭")}</button></div></div>`;
    $("acClose").addEventListener("click", showFullView);
    $("acRescan").addEventListener("click", () => openAppClean(true));
    return;
  }
  const apps = r.apps || [];
  const kindBadge = k => k === "cache"
    ? `<span style="color:var(--ok-fg)">${t("ac.cache", "缓存·可清")}</span>`
    : k === "core"
      ? `<span style="color:var(--danger-fg)">🔒 ${t("ac.core", "核心·勿动")}</span>`
      : `<span style="color:var(--warn-fg)">${t("ac.data", "数据·按需")}</span>`;
  $("analysisStage").innerHTML = `<h2>${t("ac.title", "应用专清")}
      <span class="hint">${t("ac.n", "{n} 个应用").replace("{n}", apps.length)}</span></h2>
    <div class="mbody">${apps.length ? apps.map(a => `
      <div class="logrow">
        <div class="t"><b>${esc(a.name)}</b>
          <span class="freed">${esc(a.total_h)}</span>
          <span class="hint">${esc(a.base)}</span></div>
        ${a.items.map(it => `
        <div class="d" style="word-break:break-all">
          ${kindBadge(it.kind)} <b>${esc(it.label)}</b>
          <span class="freed">${esc(it.size_h)}</span>
          ${it.kind === "cache" ? `<button class="tiny ac-go" data-p='${esc(it.path)}'
             data-label='${esc(it.label)}'>${t("ac.clean", "清入回收站")}</button>` : ""}
        </div>
        ${it.advice ? `<div class="d hint">💡 ${esc(it.advice)}</div>` : ""}
        `).join("")}
      </div>`).join("")
      : `<div class="empty">${t("ac.none", "签名库里的应用数据目录在本机均未发现")}</div>`}
    <div class="d hint">${t("ac.tip","聊天数据库等核心文件不能清理。删除接收的文件前，请确认不再需要。")}</div>
    <div style="text-align:right;padding-top:10px">
      <button class="tiny" id="acRescan">${t("ac.rescan", "重新扫描")}</button>
      <button class="tiny" id="acClose">${t("cc.close", "关闭")}</button></div></div>`;
  $("acClose").addEventListener("click", showFullView);
  $("acRescan").addEventListener("click", () => openAppClean(true));
  [...document.querySelectorAll("#analysisStage .ac-go")].forEach(b =>
    b.addEventListener("click", async () => {
      b.disabled = true; b.textContent = t("ac.working", "清理中…");
      const rr = await apiJSON(`${API}/__oc__/appclean/clean`, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ paths: [b.dataset.p] }) }).catch(e => ({ ok: false, error: String(e) }));
      if (!rr.ok || rr.error) {
        toast(rr.error || t("up.fail", "检查失败"));
      } else {
        toast(t("ac.cleanedH", "已移入回收站（{v}，明细计入清理记录）").replace("{v}", rr.trashed_h || "0 B"));
      }
      if (_anSeq === anSeq) openAppClean(true);
    }));
}


/* 下载目录整理建议（#35）：按知识库归类顶层文件，给可执行建议。
   只读不动文件 —— 删/转移由用户自己决定。 */
async function openDownloadsAdvice() {
  const anSeq = ++_anSeq;
  $("analysisStage").innerHTML = `<h2>${t("dl.title", "下载目录整理建议")}</h2>
    <div class="mbody"><div class="empty"><span class="spin"></span>
      ${t("dl.loading", "正在归类下载目录…")}</div></div>`;
  let r;
  try {
    r = await apiJSON(`${API}/__oc__/downloads-advice`);
  } catch (e) {
    r = { error: String(e) };
  }
  if (_anSeq !== anSeq) return;  // 用户已切走：旧结果作废，不覆盖新页签
  if (!r || r.error) {
    $("analysisStage").innerHTML = `<h2>${t("dl.title", "下载目录整理建议")}</h2>
      <div class="mbody"><div class="empty">${esc((r && r.error) || t("up.fail", "检查失败"))}</div>
      <div style="text-align:right;padding-top:10px">
        <button class="tiny" id="dlClose">${t("cc.close", "关闭")}</button></div></div>`;
    $("dlClose").addEventListener("click", showFullView);
    return;
  }
  $("analysisStage").innerHTML = `<h2>${t("dl.title", "下载目录整理建议")}
      <span class="hint">${t("dl.n", "{n} 个文件 · 共 {v}")
        .replace("{n}", r.total_files).replace("{v}", esc(r.total_size_h || "0 B"))}</span></h2>
    <div class="mbody">
      ${r.headline ? `<div class="empty" style="margin:0 0 10px;text-align:left">
        💡 ${esc(r.headline)}</div>` : ""}
      ${(r.groups || []).map(g => `
      <div class="logrow">
        <div class="t"><label style="cursor:pointer;display:inline-flex;align-items:center;gap:6px">
          <input type="checkbox" class="dlCatChk" data-cat="${esc(g.category)}">
          <b>${esc(g.category)}</b></label>
          <span style="color:var(--dim2)">× ${g.count}</span>
          <span class="hint">${t("dl.catAll", "勾选=整类参与归档")}</span>
          <span class="freed">${esc(g.size_h)}</span></div>
        ${g.hint ? `<div class="d" style="color:var(--ok)">${esc(g.hint)}</div>` : ""}
        ${(g.items || []).length ? `
        <div class="d">${(g.items || []).map(it => `<label style="display:flex;align-items:center;gap:8px;cursor:pointer">
          <input type="checkbox" class="dlChk" data-p="${esc(it.path)}" data-dir="${it.is_dir ? "1" : "0"}">
          <span style="min-width:0;flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap" title="${esc(it.path)}">${it.is_dir ? "📁 " : ""}${esc(it.name)}</span>
          ${it.is_dir ? `<a href="javascript:void(0)" class="dlReveal" data-p="${esc(it.path)}" style="flex:none;font-size:11px">${t("bf.reveal", "在资源管理器中打开位置")}</a>` : ""}
          <span class="hint" style="flex:none">${esc(it.size_h)}</span></label>`).join("")}</div>` : ""}
      </div>`).join("") || `<div class="empty">${t("dl.empty", "下载目录是空的")}</div>`}
    <div style="text-align:right;padding-top:10px">
      <button class="go" id="dlGo" style="display:none">${t("dl.go", "清理选中项（移入回收站）")}</button>
      <button class="go" id="dlArcSel" style="display:none">${t("dl.arcSel", "归档勾选项")}</button>
      <button class="tiny" id="dlArc">${t("dl.archive", "一键按类型归档")}</button>
      <button class="tiny" id="dlUndo">${t("dl.undo", "撤销上次归档")}</button>
      <button class="tiny" id="dlClose">${t("cc.close", "关闭")}</button></div></div>`;
  $("dlClose").addEventListener("click", showFullView);
  [...document.querySelectorAll("#analysisStage .dlReveal")].forEach(a0 =>
    a0.addEventListener("click", ev => {
      ev.preventDefault(); ev.stopPropagation();
      apiJSON(`${API}/__oc__/reveal`, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ path: a0.dataset.p, select: true }),
      });
    }));
  const dlGo = $("dlGo");
  const syncBtns = () => {
    const checked = [...document.querySelectorAll("#analysisStage .dlChk:checked")];
    const nAll = checked.length;
    const nFiles = checked.filter(x => x.dataset.dir !== "1").length;
    const b0 = $("dlArcSel");
    if (b0) {
      b0.style.display = nAll ? "" : "none";
      b0.textContent = t("dl.arcSelN", "归档勾选项（{n} 个）").replace("{n}", nAll);
    }
    if (dlGo) dlGo.style.display = nFiles ? "" : "none";
  };
  document.querySelectorAll("#analysisStage .dlCatChk").forEach(c0 =>
    c0.addEventListener("change", () => {
      const cat = c0.dataset.cat;
      document.querySelectorAll("#analysisStage .dlChk").forEach(k => {
        const row0 = k.closest(".logrow");
        if (row0 && row0.querySelector(".dlCatChk") &&
            row0.querySelector(".dlCatChk").dataset.cat === cat)
          k.checked = c0.checked;
      });
      syncBtns();
    }));
  document.querySelectorAll("#analysisStage .dlChk").forEach(k =>
    k.addEventListener("change", syncBtns));
  $("dlArcSel").addEventListener("click", async () => {
    const picked = [...document.querySelectorAll("#analysisStage .dlChk:checked")]
      .map(x => x.dataset.p);
    if (!picked.length) { toast(t("dl.noneSel", "请先勾选要归档的文件")); return; }
    const b0 = $("dlArcSel");
    b0.disabled = true;
    const rr = await apiJSON(`${API}/__oc__/downloads-archive`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ paths: picked }) }).catch(e => ({ error: String(e) }));
    b0.disabled = false;
    if (rr.error) { toast(rr.error); return; }
    toast(t("dl.arcSelDone", "已归档 {n} 个文件到 {cats}")
      .replace("{n}", rr.moved)
      .replace("{cats}", (rr.by_category || []).join("、")));
    if (_anSeq === anSeq) openDownloadsAdvice();
  });
  const doUndoDownloads = async () => {
    const undoBtn = $("dlUndo");
    if (undoBtn) { undoBtn.disabled = true; undoBtn.textContent = t("dl.undoing", "撤销中…"); }
    const rr = await apiJSON(`${API}/__oc__/downloads-archive/undo`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: "{}",
    }).catch(e => ({ error: String(e) }));
    const undoErr = rr.error || (!rr.ok && (rr.errors || []).join("；"));
    toast(undoErr || t("dl.undone", "已撤销最近一次归档（{n} 个文件移回顶层）")
      .replace("{n}", rr.restored));
    if (view === "analysis" && _anTool === "dl") openDownloadsAdvice();
  };
  $("dlArc").addEventListener("click", async () => {
    if (!(await uiConfirm(t("dl.arcConfirm", "把下载目录顶层的全部文件按类型移入分类子文件夹？（可在弹窗里一键撤销）")))) return;
    $("dlArc").disabled = true; $("dlArc").textContent = t("dl.archiving", "归档中…");
    const rr = await apiJSON(`${API}/__oc__/downloads-archive`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: "{}",
    }).catch(e => ({ error: String(e) }));
    if (rr.error) {
      toast(rr.error);
    } else {
      toast(t("dl.arcDone", "已归档 {n} 个文件到 {cats}")
        .replace("{n}", rr.moved).replace("{cats}", (rr.by_category || []).join("、")),
        rr.moved > 0 ? { label: t("dl.undoBtn", "撤销归档"), onClick: doUndoDownloads } : null);
    }
    if (_anSeq === anSeq) openDownloadsAdvice();
  });
  $("dlUndo").addEventListener("click", doUndoDownloads);
  if (dlGo) dlGo.addEventListener("click", async () => {
    const picked = [...document.querySelectorAll("#analysisStage .dlChk:checked")]
      .filter(x => x.dataset.dir !== "1").map(x => x.dataset.p);
    if (!picked.length) { toast(t("dl.none", "请先勾选要清理的文件")); return; }
    if (!(await uiConfirm(t("dl.confirm", "把选中的 {n} 个文件移入回收站？（可随时还原）")
        .replace("{n}", picked.length), { danger: false }))) return;
    dlGo.disabled = true; dlGo.textContent = t("dl.working", "清理中…");
    const rr = await apiJSON(`${API}/__oc__/delete-paths`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ paths: picked }) }).catch(e => ({ ok: false, error: String(e) }));
    if (rr.error && !rr.done) {
      toast(rr.error);
    } else if (rr.error) {
      toast(`${t("dl.done", "已移入回收站 {n}/{total} 个").replace("{n}", rr.done).replace("{total}", rr.total)}（${rr.error}）`);
    } else {
      toast(t("dl.done", "已移入回收站 {n}/{total} 个")
        .replace("{n}", rr.done).replace("{total}", rr.total));
    }
    if (_anSeq === anSeq) openDownloadsAdvice();
  });
}

/* 行密度两档（#39）：紧凑/舒适，localStorage 记忆。 */
function applyDense() {
  let on = false;
  try { on = localStorage.getItem("oc-dense") === "1"; } catch (e) {}
  document.body.classList.toggle("dense", on);
  const b = $("btnDense");
  if (b) {
    b.textContent = on ? t("btn.denseOff", "舒适模式")
                       : t("btn.dense", "紧凑模式");
    b.classList.toggle("on", on);
  }
}
$("btnDense").addEventListener("click", () => {
  const on = !document.body.classList.contains("dense");
  try { localStorage.setItem("oc-dense", on ? "1" : "0"); } catch (e) {}
  applyDense();
});

// （2026-11-02）工具栏「游戏占用概览」按钮已删：与顶部导航重复，
// 入口统一为 #viewNav 的 [data-v="steam"]。
$("cgAdd").addEventListener("click", () => { addCustomLib(); });

// ---- 游戏清单导出：CSV（带 BOM，Excel 直接打开不乱码）/ Markdown ----
// 数据全在本地（STEAM + GAMES），导出纯前端生成 Blob 下载，不经后端。
function downloadBlob(name, text, mime) {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([text], { type: mime }));
  a.download = name;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 4000);
}
function exportGameList(kind) {
  const rows = [];
  for (const g of ((STEAM && STEAM.games) || []))
    rows.push(["Steam", g.display_name || g.name || "", g.library || "",
               g.path || "", g.size || 0, g.size_h || "",
               g.last_played || "",
               g.installed ? (g.cleanable ? t("badge.clean","可清理")
                                          : t("badge.keep","建议保留"))
                           : (g.state || "")]);
  for (const g of ((GAMES && GAMES.games) || []))
    rows.push([g.platform === "epic" ? "Epic" : "GOG",
               g.display_name || g.name || "", g.library || "",
               g.path || "", g.size || 0, g.size_h || "", "",
               g.cleanable ? t("badge.clean","可清理") : t("badge.keep","建议保留")]);
  const day = new Date().toISOString().slice(0, 10).replace(/-/g, "");
  if (kind === "csv") {
    const head = ["平台","名称","库/盘","路径","体积(字节)","体积","最后游玩","状态"];
    const csv = head.join(",") + "\r\n" + rows.map(r => r.map(v =>
      // 全部字段引号包裹（路径含逗号/反斜杠都安全），内部引号翻倍转义
      `"${String(v).replace(/"/g, '""')}"`).join(",")).join("\r\n");
    downloadBlob(`O-Cleaner-game-list-${day}.csv`,
                 "\uFEFF" + csv, "text/csv;charset=utf-8");
  } else {
    const esc = s => String(s).replace(/\|/g, "\\|").replace(/\n/g, " ");
    const md = ["| 平台 | 名称 | 库/盘 | 体积 | 最后游玩 | 状态 |",
                "|---|---|---|---|---|---|",
                ...rows.map(r => `| ${esc(r[0])} | ${esc(r[1])} | ${esc(r[2])} | ${esc(r[5])} | ${esc(r[6] || "—")} | ${esc(r[7])} |`)].join("\n");
    downloadBlob(`O-Cleaner-game-list-${day}.md`, md, "text/markdown;charset=utf-8");
  }
  toast(t("st.exported","已导出 {n} 条游戏记录").replace("{n}", rows.length));
}
$("stExportCsv").addEventListener("click", () => exportGameList("csv"));
$("stExportMd").addEventListener("click", () => exportGameList("md"));

// ---- 默认占位图：更换 / 恢复（无图标游戏显示的占位图可自定义） ----
// 选图在前端读成 dataURL（≤2MB 限制先挡一道），POST 给后端做 magic bytes
// 校验后落盘 data/cover-placeholder.img；「恢复默认」删掉它回到内置 SVG。
{
  const prev = $("cphPrev");
  const refresh = () => { prev.src = `${API}/__oc__/cover-placeholder?t=${Date.now()}`; };
  refresh();
  $("cphPick").addEventListener("click", () => $("cphFile").click());
  $("cphFile").addEventListener("change", async () => {
    const f = $("cphFile").files && $("cphFile").files[0];
    $("cphFile").value = "";
    if (!f) return;
    if (f.size > 2 * 1024 * 1024) {
      toast(t("cg.phTooBig", "图片过大（上限 2 MB）")); return;
    }
    const dataURL = await new Promise(res => {
      const r = new FileReader();
      r.onload = () => res(r.result); r.onerror = () => res("");
      r.readAsDataURL(f);
    });
    if (!dataURL) { toast(t("cg.phReadFail", "读取图片失败")); return; }
    try {
      const r = await apiJSON(`${API}/__oc__/cover-placeholder`, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ data: dataURL }),
      });
      if (!r.ok) throw new Error(r.error || "error");
      refresh();
      toast(t("cg.phSaved", "占位图已更新"));
    } catch (e) {
      toast(t("cg.phFail", "操作失败：") + e);
    }
  });
  $("cphReset").addEventListener("click", async () => {
    try {
      await apiJSON(`${API}/__oc__/cover-placeholder`, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ reset: true }),
      });
      refresh();
      toast(t("cg.phResetDone", "已恢复默认占位图"));
    } catch (e) {
      toast(t("cg.phFail", "操作失败：") + e);
    }
  });
}
// ---- 卸载残留主动提醒：有残留且本会话没关过提示时，首页横幅冒出来 ----
// 延迟 2.5 秒等首屏渲染完再查（/steam 读的是 Steam 自身记录，开销小）；
// 点「去处理」直接切到游戏占用页并滚到 Steam 库分区。
async function checkOrphanBanner() {
  try {
    if (sessionStorage.getItem("oc-orphanwarn") === "1") return;
    if (view === "steam") return;
    const s = STEAM || await apiJSON(`${API}/__oc__/steam?lang=${langParam()}`);
    const orphans = (s && s.orphans) || [];
    if (!orphans.length || view === "steam") return;
    const total = orphans.reduce((a, o) => a + (o.size || 0), 0);
    $("orphanwarnTxt").textContent = t("ow.head",
      "发现 {n} 个游戏卸载残留目录（合计 {v}）")
      .replace("{n}", orphans.length).replace("{v}", fmt(total));
    $("btnOrphanGo").textContent = t("ow.go", "去处理");
    $("orphanwarn").style.display = "";
  } catch (_) {}
}
setTimeout(checkOrphanBanner, 2500);
$("btnOrphanGo").addEventListener("click", () => {
  $("orphanwarn").style.display = "none";
  if (view !== "steam") { switchView("steam"); loadSteam(); loadCustomLibs(); }
  $("secSteam").scrollIntoView({ behavior: "smooth" });
});
$("btnOrphanDismiss").addEventListener("click", () => {
  $("orphanwarn").style.display = "none";
  try { sessionStorage.setItem("oc-orphanwarn", "1"); } catch (_) {}
});

$("btnElevate").addEventListener("click", async () => {
  const b = $("btnElevate");
  if (b.disabled) return;
  b.disabled = true;
  let r;
  try {
    r = await apiJSON(`${API}/__oc__/elevate`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: "{}",
    });
  } catch (e) {
    toast(t("el.fail", "提权未完成：") + e); b.disabled = false; return;
  }
  if (!r.ok) { toast(t("el.fail", "提权未完成：") + (r.error || "")); b.disabled = false; return; }
  toast(t("el.ok", "正在以管理员身份重启，页面会自动恢复…"));
  // 老实例正在让位；轮询同端口等新实例就绪。中间会有一段连接失败
  // （老实例已退出、新实例还没绑定端口、UAC 还在等用户点确认），
  // 全部静默跳过继续等 —— 收到 is_admin 就整页刷新落到管理员会话。
  // 超时放宽到 180s：UAC 弹窗等多久由用户决定，45s 经常不够。
  const deadline = Date.now() + 180000;
  const tick = async () => {
    try {
      const resp = await fetch(`${API}/__oc__/state?drive=C`);
      if (resp.ok) {
        const st = await resp.json();
        if (st && st.is_admin) { _apiDownSince = 0; location.reload(); return; }
      }
    } catch (_) {}
    if (Date.now() < deadline) setTimeout(tick, 1000);
    else {
      toast(t("el.timeout", "等待管理员实例超时，请手动重新打开 O-Cleaner"));
      b.disabled = false;
    }
  };
  setTimeout(tick, 1500);
});
$("cgPath").addEventListener("keydown", e => {
  if (e.key === "Enter") addCustomLib();
});
$("cgName").addEventListener("keydown", e => {
  if (e.key === "Enter") $("cgPath").focus();
});
$("stFilter").addEventListener("input", () => {
  steamFilter = $("stFilter").value;
  if (view === "steam") renderSteamPage();
});
$("btnAll").addEventListener("click", () => {
  // 全选 = 全部可清理目标（扫描成功且未被改成「建议保留」的）
  //       + 当前占用排行里所有可清理行
  STATE.targets.forEach(t => {
    const s = SCAN[t.id];
    if (s && !s.missing && !s.error && t.cleanable !== false) selected.add(t.id);
  });
  document.querySelectorAll('#fsChart .rowsel[data-clean="1"]').forEach(cb => {
    cb.checked = true;
    const tid = cb.dataset.tid;
    if (tid && SCAN[tid]) selected.add(tid); else selPaths.add(cb.dataset.path);
  });
  updateFooter(); renderRules();
});
$("btnNone").addEventListener("click", () => {
  applyPreset(STATE.presets.find(p => p.id === "none"));
  selPaths.clear();
  _bfSelPaths.clear();
  _dupSelPaths.clear();
  recycleSel.clear();
  document.querySelectorAll("#fsChart .rowsel, #stOrphanBody .ock, #analysisStage .bfChk, #analysisStage .dupChk").forEach(cb => { cb.checked = false; });
  updateFooter();
  renderRules();
});
$("btnClean").addEventListener("click", confirmDialog);
$("btnMoveSel").addEventListener("click", () => {
  const nodes = FS?.nodes || [];
  JM_BATCH = [...selPaths]
    .filter(p0 => !_bfSelPaths.has(p0) && !_dupSelPaths.has(p0))
    .map(p0 => {
      const n0 = nodes.find(x => x.path === p0);
      if (n0 && n0.type === "file") return null;
      return { p: p0, s: (n0 && n0.size) || 0 };
    }).filter(Boolean);
  if (!JM_BATCH.length) { toast(t("jm.noneSel", "请先在占用排行勾选要搬家的目录")); return; }
  openAnalysis("jm");
});
$("mask").addEventListener("click", e => { if (e.target === $("mask") && !busy) closeModal(); });

/* Esc 键：逐级返回。
   优先级 —— 弹窗 > 概览页的下钻层 > Steam 页。
   扫描进行中不响应：那会儿页面正被 tick() 反复重绘，退层会被
   扫描完成回调再拽回扫描视图，看起来像「按了没反应」。 */
document.addEventListener("keydown", e => {
  if (e.key !== "Escape" || busy) return;
  if ($("mask").classList.contains("on")) { closeModal(); return; }
  if (view === "full") {
    if ($("fsScanning")) { toast(t("esc.busy","扫描进行中，完成后再按 Esc 返回")); return; }
    if (fsStack.length) {
      fsStack.pop(); fsMode = "dirs";
      renderOverview(); renderChart();
      const up = fsStack.length ? fsStack[fsStack.length - 1].name
                                : (FS ? FS.drive + ": " + t("st.driveSuffix","盘") : t("fs.parent","上一层"));
      toast(t("toast.upLevel","已返回上一级：") + up);
    } else {
      toast(t("toast.atTop","已在顶层目录"));
    }
    return;
  }
  if (view === "steam" || view === "analysis") {
    switchView("full");
    toast(t("toast.backFull","已返回扫描概览"));
  }
});

/* 键盘导航（#38）：占用排行里 ↑↓ 移动焦点、空格勾选/取消、Enter 下钻。
   只在「扫描概览」视图且焦点不在任何输入框/弹窗里时生效 —— 不抢表单
   与弹窗的键。焦点样式走 .vrow.kbd（细描边），鼠标照常可用，两不耽误。 */
let kbdRow = -1;   // 当前焦点行在 #fsChart 可见行中的序号
function kbdRows() {
  return [...document.querySelectorAll("#fsChart .vrow")]
    .filter(r => r.getBoundingClientRect().height > 0);
}
function kbdFocus(rows, i) {
  if (!rows.length) return;
  kbdRow = (i + rows.length) % rows.length;
  rows.forEach(r => r.classList.remove("kbd"));
  const el = rows[kbdRow];
  el.classList.add("kbd");
  el.scrollIntoView({ block: "nearest" });
}
document.addEventListener("keydown", e => {
  const tag = (document.activeElement?.tagName || "").toLowerCase();
  if (tag === "input" || tag === "textarea" || tag === "select") return;
  if (e.key === "/" && !e.ctrlKey && !e.metaKey && !e.altKey) {
    const target = $("mask").classList.contains("on")
      ? ($("rcpQ") || $("bfFloor") || $("dupExt"))
      : view === "analysis"
        ? ($("bfFloor") || $("dupExt") || $("rcpQ"))
        : (view === "steam" ? $("stFilter") : $("fsSearch"));
    if (target && target.offsetParent !== null) {
      e.preventDefault();
      target.focus();
      if (target.select) target.select();
    }
    return;
  }
  if (view !== "full" || $("mask").classList.contains("on")) return;
  if (e.key !== "ArrowDown" && e.key !== "ArrowUp"
      && e.key !== " " && e.key !== "Enter") return;
  if ($("fsScanning")) return;
  const rows = kbdRows();
  if (!rows.length) return;
  if (e.key === "ArrowDown" || e.key === "ArrowUp") {
    e.preventDefault();
    kbdFocus(rows, kbdRow < 0 ? 0 : kbdRow + (e.key === "ArrowDown" ? 1 : -1));
    return;
  }
  if (kbdRow < 0 || kbdRow >= rows.length) return;
  const row = rows[kbdRow];
  if (e.key === " ") {
    e.preventDefault();
    const cb = row.querySelector(".rowsel");
    if (cb) { cb.checked = !cb.checked; cb.dispatchEvent(new Event("change")); }
    return;
  }
  if (e.key === "Enter") {
    e.preventDefault();
    // 行为与点击完全一致（下钻/展开/详情的分流都在点击处理器里）
    row.click();
  }
});

$("btnCustom").addEventListener("click", async () => {
  const v = $("customPath").value.trim();
  if (!v) { toast(t("custom.needPath","请先填写一个目录路径")); return; }
  customPath = v; selected.clear(); subSel = {}; SCAN = {};
  try {
    if (await loadState() === false || customPath !== v) return;
    if (await scan() && customPath === v) toast(t("toast.customDone","已扫描自定义目录：") + v);
  } catch (e) {
    if (customPath === v) toast(t("scan.fail","扫描失败：") + e.message);
  }
});
$("btnCustomClear").addEventListener("click", async () => {
  if (!customPath) return;
  customPath = ""; $("customPath").value = "";
  selected.clear(); subSel = {}; SCAN = {};
  try {
    if (await loadState() === false) return;
    await scan();
  } catch (e) {
    toast(t("scan.fail","扫描失败：") + e.message);
  }
});
$("customPath").addEventListener("keydown", e => { if (e.key === "Enter") $("btnCustom").click(); });

$("scopeSel").addEventListener("change", async () => {
  const wantScope = $("scopeSel").value;
  scope = wantScope;
  selected.clear(); subSel = {}; SCAN = {};
  try {
    if (await loadState() === false || scope !== wantScope) return;
    await scan();
    if (scope === wantScope) toast(scope === "drive" ? t("toast.scopeDrive","只显示 {n}: 盘专属项").replace("{n}", drive) : t("toast.scopeAll","显示当前盘 + 用户级缓存"));
  } catch (e) {
    if (scope === wantScope) toast(t("scan.fail","扫描失败：") + e.message);
  }
});

$("btnUnitAdd").addEventListener("click", async () => {
  const label = $("uLabel").value.trim();
  const num = parseFloat($("uBytes").value);
  if (!label) { toast(t("unit.needName","请填写单位名称")); return; }
  if (!num || num <= 0) { toast(t("unit.needSize","请填写一个大于 0 的大小")); return; }
  const r = await apiJSON(`${API}/__oc__/units`, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ id: "u" + Date.now().toString(36), label, plural: label,
                           bytes_per_unit: num * parseFloat($("uUnit").value),
                           note: $("uNote").value.trim() || t("unit.defaultNote","自定义单位"),
                           category: "自定义" })
  });
  if (r.error) { toast(r.error); return; }
  STATE.units = r.units; STATE.stats = r.stats;
  $("uLabel").value = ""; $("uBytes").value = ""; $("uNote").value = "";
  renderUnits(); renderCumulative();
  toast(t("toast.unitAdded","已添加换算单位：") + label);
});
$("btnUnitExample").addEventListener("click", () => {
  $("uLabel").value = t("unit.exLabel","部 演唱会录像");
  $("uBytes").value = "8";
  $("uUnit").value = "1073741824";
  $("uNote").value = t("unit.exNote","范例：按 8 GB/部估算");
  toast(t("unit.exampleDone","已填入范例，点「添加单位」即可"));
});

$("btnRuleSave").addEventListener("click", saveRule);

/* ---- 自定义数据包：导出本机三项自定义 / 导入 AI 或别处生成的 JSON ---- */
$("btnBundleExport").addEventListener("click", async () => {
  try {
    const r = await apiJSON(`${API}/__oc__/bundle/export`);
    const blob = new Blob([JSON.stringify(r, null, 2)],
                          { type: "application/json" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = `ocleaner-custom-${new Date().toISOString().slice(0, 10)}.json`;
    a.click();
    URL.revokeObjectURL(a.href);
    toast(t("io.exported","已导出：换算单位 / 释义覆盖 / 固定项规则"));
  } catch { toast(t("io.exportFail","导出失败，请重试")); }
});
$("btnBundleImport").addEventListener("click", () => $("bundleFile").click());
$("bundleFile").addEventListener("change", async e => {
  const f = e.target.files[0];
  e.target.value = "";
  if (!f) return;
  let data;
  try { data = JSON.parse(await f.text()); }
  catch { toast(t("io.badJson","文件不是合法 JSON")); return; }
  try {
    const r = await apiJSON(`${API}/__oc__/bundle/import`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify(data)
    });
    if (r.error) { toast(r.error); return; }
    const parts = [];
    if (r.units_added) parts.push(t("io.unitsAdded","单位 +{n}").replace("{n}", r.units_added));
    if (r.units_updated) parts.push(t("io.unitsUpdated","单位 ~{n}").replace("{n}", r.units_updated));
    if (r.overrides_applied) parts.push(t("io.overrides","释义 {n} 条").replace("{n}", r.overrides_applied));
    if (r.rules_added) parts.push(t("io.rulesAdded","规则 +{n}").replace("{n}", r.rules_added));
    if (r.rules_updated) parts.push(t("io.rulesUpdated","规则 ~{n}").replace("{n}", r.rules_updated));
    const skipped = [].concat(r.units_skipped, r.overrides_skipped,
                              r.rules_skipped).filter(Boolean);
    if (skipped.length)
      console.warn("[O-Cleaner] 导入跳过项：", skipped);
    toast(parts.length ? t("io.imported","已导入：") + parts.join("，")
          + (skipped.length ? t("io.skippedN","（跳过 {n} 项，详情见控制台）").replace("{n}", skipped.length) : "")
          : t("io.nothing","没有可导入的内容"));
    await loadState();
  } catch { toast(t("io.importFail","导入失败，请重试")); }
});
$("ruleName").addEventListener("keydown", e => { if (e.key === "Enter") saveRule(); });

/* ---- 「规则 · 预设 · 资源包」整合面板子页签切换 ---- */
(() => {
  const HUB_KEY = "ocleaner.rulesHubTab.v1";
  const tabs = document.querySelectorAll("#hubTabs .seg");
  const panes = document.querySelectorAll(".hubpane");
  const setTab = name => {
    const valid = ["rules", "presets", "packs"].includes(name) ? name : "rules";
    tabs.forEach(b => b.classList.toggle("on", b.dataset.hub === valid));
    panes.forEach(p => p.classList.toggle("on", p.dataset.hub === valid));
    try { localStorage.setItem(HUB_KEY, valid); } catch {}
  };
  tabs.forEach(b => b.addEventListener("click", () => setTab(b.dataset.hub)));
  try {
    const saved = localStorage.getItem(HUB_KEY);
    if (saved) setTab(saved);
  } catch {}
})();

/* ---- AI 提示词预设生成器 & AI 输出固定格式一键导入 ---- */
(() => {
  const LS_KEY = "ocleaner.aiPresets.v1";
  const _collectFsItems = (limit = 40) => {
    const out = [];
    if (FS && Array.isArray(FS.nodes)) {
      for (const n of FS.nodes) {
        if (!n || !n.path || n.hidden_sys || n.recognized) continue;
        out.push({ path: n.path, size: n.size || 0, size_h: n.size_h || fmt(n.size || 0), kind: n.type || "dir" });
      }
      for (const f of FS.rootfiles || []) {
        if (f && f.path && !f.hidden_sys && !f.recognized) {
          out.push({ path: f.path, size: f.size || 0, size_h: f.size_h || fmt(f.size || 0), kind: "file" });
        }
      }
    }
    out.sort((a, b) => (b.size || 0) - (a.size || 0));
    return out.slice(0, limit);
  };

  const _builtinPresets = () => {
    const drv = (STATE && STATE.current_drive) || "C";
    const items = _collectFsItems(40);
    const itemLines = items.length
      ? items.map(x => `- ${x.path} (${x.size_h}, ${x.kind})`).join("\n")
      : `（当前尚未对 ${drv}: 盘执行全盘扫描，请先扫描或在此手动粘贴路径清单）\n- ${drv}:\\ExampleCache (2.4 GB, dir)\n- ${drv}:\\Temp\\build.log (512 MB, file)`;
    return [
      {
        id: "builtin:fs_clean",
        name: "全盘未识别文件/目录清理判定（自动带入扫描清单）",
        build: () =>
`你是 Windows 磁盘清理与系统安全专家。请逐条评估以下 ${drv}: 盘未识别目录/文件是否可以安全清理，并严格只输出一个符合 O-Cleaner 导入格式的 JSON 代码块（不要额外废话）。

【输出固定格式要求】
\`\`\`json
{
  "kind": "ocleaner-custom",
  "overrides": {
    "路径键(保持原样大小写与反斜杠)": {
      "label": "简短中文名称(<=20字)",
      "label_kind": "clean 或 keep 或 unk",
      "cleanable": true,
      "what": "它是什么（1~2句话）",
      "rebuild": "删后是否会自动重建/影响",
      "impact": "删除后的风险或影响",
      "keep_if": "什么情况下建议保留",
      "note": "一句话操作建议"
    }
  }
}
\`\`\`
判定原则：不确定的目录务必设为 "label_kind": "keep", "cleanable": false；仅缓存/临时/日志等确认可重建项设为 "clean" + true。

【待评估 ${drv}: 盘清单】
${itemLines}`
      },
      {
        id: "builtin:fs_groups",
        name: "全盘目录归类分组 + 清理规则（fs_groups + overrides）",
        build: () =>
`请帮我把以下 ${drv}: 盘目录按用途归纳为几个自定义聚合分组（如「开发编译缓存」「游戏录屏」「安装包归档」），并同步给出每个路径的清理判定，严格输出 O-Cleaner 固定导入 JSON：

\`\`\`json
{
  "kind": "ocleaner-custom",
  "fs_groups": [
    {
      "name": "分组名称",
      "paths": ["${drv}:\\\\Path1", "${drv}:\\\\Path2"]
    }
  ],
  "overrides": {
    "${drv}:\\\\Path1": {
      "label": "简短名称",
      "label_kind": "clean",
      "cleanable": true,
      "what": "用途说明",
      "note": "清理建议"
    }
  }
}
\`\`\`

【当前 ${drv}: 盘待归类清单】
${itemLines}`
      },
      {
        id: "builtin:full_audit",
        name: "全盘文件/规则通用审查模板（手动贴入任意路径）",
        build: () =>
`你是 Windows 磁盘空间审计助手。下面是我导出的磁盘目录/大文件清单，请判断哪些可以清理、哪些必须保留，并严格输出如下 JSON 以便我一键导入 O-Cleaner：

\`\`\`json
{
  "kind": "ocleaner-custom",
  "overrides": {
    "D:\\\\SomeFolder": {
      "label": "简短中文标签",
      "label_kind": "clean",
      "cleanable": true,
      "what": "用途说明",
      "rebuild": "删后能否重建",
      "keep_if": "何时应保留",
      "note": "一句话建议"
    }
  }
}
\`\`\`

【请在此粘贴你的全盘路径清单】
`
      },
      {
        id: "builtin:units",
        name: "自定义空间换算单位生成（units）",
        build: () =>
`请帮我生成 5~8 个有趣且直观的存储空间换算单位（例如：4K 电影、3A 游戏、无损专辑、照片张数等），严格按 O-Cleaner 固定 JSON 格式输出：

\`\`\`json
{
  "kind": "ocleaner-custom",
  "units": [
    {
      "label": "部 4K 电影",
      "plural": "部 4K 电影",
      "size": { "value": 15, "unit": "GB" },
      "note": "按单部 15 GB 估算",
      "category": "影音"
    }
  ]
}
\`\`\``
      }
    ];
  };

  const _loadUserPresets = () => {
    try {
      const raw = JSON.parse(localStorage.getItem(LS_KEY) || "[]");
      return Array.isArray(raw) ? raw.filter(x => x && x.id && x.name && typeof x.prompt === "string") : [];
    } catch { return []; }
  };
  const _saveUserPresets = list => {
    try { localStorage.setItem(LS_KEY, JSON.stringify(list)); } catch {}
  };

  const _refreshSelect = selectId => {
    const sel = $("aiPresetSel");
    if (!sel) return;
    const builtins = _builtinPresets();
    const customs = _loadUserPresets();
    const prev = selectId || sel.value || builtins[0].id;
    sel.innerHTML = "";
    const g1 = document.createElement("optgroup");
    g1.label = t("aiprompt.grpBuiltin", "内置预设");
    for (const p of builtins) {
      const o = document.createElement("option");
      o.value = p.id;
      o.textContent = p.name;
      g1.appendChild(o);
    }
    sel.appendChild(g1);
    if (customs.length) {
      const g2 = document.createElement("optgroup");
      g2.label = t("aiprompt.grpCustom", "我的自定义预设");
      for (const p of customs) {
        const o = document.createElement("option");
        o.value = p.id;
        o.textContent = "★ " + p.name;
        g2.appendChild(o);
      }
      sel.appendChild(g2);
    }
    sel.value = [...sel.options].some(o => o.value === prev) ? prev : builtins[0].id;
    _applySelected(false);
  };

  const _applySelected = (forceRegen) => {
    const sel = $("aiPresetSel");
    if (!sel) return;
    const id = sel.value;
    const builtins = _builtinPresets();
    const customs = _loadUserPresets();
    const u = customs.find(x => x.id === id);
    const delBtn = $("btnAiPresetDel");
    if (u) {
      $("aiPromptText").value = u.prompt;
      $("aiPresetName").value = u.name;
      if (delBtn) delBtn.style.display = "";
      return;
    }
    if (delBtn) delBtn.style.display = "none";
    const b = builtins.find(x => x.id === id) || builtins[0];
    if (forceRegen || !$("aiPromptText").value.trim() || $("aiPromptText").dataset.src === id || !$("aiPromptText").dataset.dirty) {
      $("aiPromptText").value = b.build();
      $("aiPromptText").dataset.src = b.id;
      delete $("aiPromptText").dataset.dirty;
    }
  };

  $("aiPromptText").addEventListener("input", () => {
    $("aiPromptText").dataset.dirty = "1";
  });
  $("aiPresetSel").addEventListener("change", () => {
    delete $("aiPromptText").dataset.dirty;
    _applySelected(true);
  });
  $("btnAiGen").addEventListener("click", () => {
    delete $("aiPromptText").dataset.dirty;
    _applySelected(true);
    toast(t("aiprompt.refreshed", "已按当前扫描结果刷新提示词"));
  });
  $("btnAiCopy").addEventListener("click", async () => {
    const txt = $("aiPromptText").value;
    if (!txt.trim()) { toast(t("aiprompt.emptyPrompt", "提示词为空")); return; }
    try {
      await navigator.clipboard.writeText(txt);
      toast(t("aiprompt.copied", "提示词已复制到剪贴板"));
    } catch {
      $("aiPromptText").select();
      document.execCommand("copy");
      toast(t("aiprompt.copied", "提示词已复制到剪贴板"));
    }
  });
  $("btnAiPresetSave").addEventListener("click", () => {
    const name = $("aiPresetName").value.trim();
    const prompt = $("aiPromptText").value.trim();
    if (!name) { toast(t("aiprompt.needName", "请先输入预设名称")); $("aiPresetName").focus(); return; }
    if (!prompt) { toast(t("aiprompt.emptyPrompt", "提示词为空")); return; }
    const customs = _loadUserPresets();
    const existing = customs.find(x => x.name === name);
    let id;
    if (existing) {
      existing.prompt = prompt;
      id = existing.id;
    } else {
      id = "user:" + Date.now();
      customs.push({ id, name, prompt });
    }
    _saveUserPresets(customs);
    _refreshSelect(id);
    toast(t("aiprompt.saved", "自定义预设已保存：{n}").replace("{n}", name));
  });
  $("btnAiPresetDel").addEventListener("click", () => {
    const id = $("aiPresetSel").value;
    if (!id.startsWith("user:")) return;
    const customs = _loadUserPresets().filter(x => x.id !== id);
    _saveUserPresets(customs);
    $("aiPresetName").value = "";
    _refreshSelect();
    toast(t("aiprompt.deleted", "已删除自定义预设"));
  });

  const _extractJson = raw => {
    const s = String(raw || "").trim();
    if (!s) return null;
    const fence = s.match(/```(?:json)?\s*([\s\S]*?)```/i);
    const cand = fence ? fence[1].trim() : s;
    try { return JSON.parse(cand); } catch {}
    const i0 = cand.indexOf("{"), i1 = cand.lastIndexOf("}");
    if (i0 >= 0 && i1 > i0) {
      try { return JSON.parse(cand.slice(i0, i1 + 1)); } catch {}
    }
    return null;
  };

  $("btnAiImportClear").addEventListener("click", () => {
    $("aiImportText").value = "";
    $("aiImportMsg").textContent = "";
  });
  $("btnAiImport").addEventListener("click", async () => {
    const raw = $("aiImportText").value;
    const msg = $("aiImportMsg");
    const data = _extractJson(raw);
    if (!data || typeof data !== "object" || Array.isArray(data)) {
      msg.innerHTML = `<span class="res-err">${esc(t("aiprompt.badJson", "未能识别合法的 JSON 对象，请检查是否完整复制了 AI 输出"))}</span>`;
      return;
    }
    if (!data.kind && (data.overrides || data.units || data.rules || data.fs_groups)) {
      data.kind = "ocleaner-custom";
    }
    msg.textContent = t("aiprompt.importing", "正在校验并导入…");
    try {
      const r = await apiJSON(`${API}/__oc__/bundle/import`, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify(data)
      });
      if (r.error) {
        msg.innerHTML = `<span class="res-err">${esc(r.error)}</span>`;
        return;
      }
      const parts = [];
      if (r.overrides_applied) parts.push(t("io.overrides", "释义 {n} 条").replace("{n}", r.overrides_applied));
      if (r.units_added) parts.push(t("io.unitsAdded", "单位 +{n}").replace("{n}", r.units_added));
      if (r.units_updated) parts.push(t("io.unitsUpdated", "单位 ~{n}").replace("{n}", r.units_updated));
      if (r.rules_added) parts.push(t("io.rulesAdded", "规则 +{n}").replace("{n}", r.rules_added));
      if (r.rules_updated) parts.push(t("io.rulesUpdated", "规则 ~{n}").replace("{n}", r.rules_updated));
      if (r.groups_added) parts.push(`分组 +${r.groups_added}`);
      if (r.groups_updated) parts.push(`分组 ~${r.groups_updated}`);
      const skipped = [].concat(r.units_skipped, r.overrides_skipped, r.rules_skipped).filter(Boolean);
      const summary = parts.length ? t("io.imported", "已导入：") + parts.join("，") : t("io.nothing", "没有可导入的内容");
      msg.innerHTML = `<span class="res-ok">${esc(summary)}</span>` +
        (skipped.length ? ` <span style="color:var(--warn)">(${esc(skipped.slice(0, 3).join("; "))})</span>` : "");
      toast(summary);
      FS_CACHE.clear();
      await loadState();
      renderFsGroups();
      if (typeof FS !== "undefined" && FS && view === "full") {
        renderOverview();
        renderChart();
      }
    } catch (e) {
      msg.innerHTML = `<span class="res-err">${esc(t("io.importFail", "导入失败，请重试") + " " + (e && e.message || ""))}</span>`;
    }
  });

  _refreshSelect();
})();

/* ---- 云端同步（GitHub Gist 双向）：自定义数据在线存储 ----
   令牌只经「保存」写入本机 config/sync.json；推送/拉取/双向三种动作，
   结果统一汇报到 #syncMsg（成功给计数 + 时间，失败给原因）。 */
function syncReport(label, r) {
  const msg = $("syncMsg");
  if (r.error) { msg.innerHTML = '<span class="res-err">' + esc(r.error) + "</span>"; return; }
  const rep = r.pull || r;                     // 双向时 pull 在 r.pull 里
  const parts = [];
  if (rep.units_added) parts.push(t("io.unitsAdded","单位 +{n}").replace("{n}", rep.units_added));
  if (rep.units_updated) parts.push(t("io.unitsUpdated","单位 ~{n}").replace("{n}", rep.units_updated));
  if (rep.overrides_applied) parts.push(t("io.overrides","释义 {n} 条").replace("{n}", rep.overrides_applied));
  if (rep.rules_added) parts.push(t("io.rulesAdded","规则 +{n}").replace("{n}", rep.rules_added));
  if (rep.rules_updated) parts.push(t("io.rulesUpdated","规则 ~{n}").replace("{n}", rep.rules_updated));
  const skipN = [].concat(rep.units_skipped, rep.overrides_skipped,
                          rep.rules_skipped).filter(Boolean).length;
  if (rep.empty) parts.push(t("sync.emptyRemote","云端暂无数据"));
  if (r.push) parts.push(t("sync.pushed","已推回云端"));
  if (rep.device) parts.push(t("sync.fromDevice","来自 {v}").replace("{v}", rep.device));
  if (skipN) parts.push(t("io.skippedN","（跳过 {n} 项，详情见控制台）").replace("{n}", skipN));
  msg.textContent = `${label}：${parts.join("，") || t("sync.noChange","没有变化")}`;
}
async function syncCall(action, label) {
  $("syncMsg").textContent = t("sync.working","正在同步…");
  try {
    const r = await apiJSON(`${API}/__oc__/sync/${action}`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token: $("syncToken").value.trim() || undefined,
                             gist_id: $("syncGist").value.trim() || undefined }) });
    syncReport(label, r);
    if (r.gist_id) $("syncGist").value = r.gist_id;      // 首推回填自动创建的 id
    if (r.push && r.push.gist_id) $("syncGist").value = r.push.gist_id;
  } catch (e) {
    $("syncMsg").innerHTML = '<span class="res-err">'
      + esc(t("sync.fail","同步失败：") + e.message) + "</span>";
  }
}
$("btnSyncSave").addEventListener("click", async () => {
  try {
    const r = await apiJSON(`${API}/__oc__/sync/save`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token: $("syncToken").value.trim() || undefined,
                             gist_id: $("syncGist").value.trim() }) });
    if (r.error) { $("syncMsg").innerHTML = '<span class="res-err">' + esc(r.error) + "</span>"; return; }
    $("syncToken").value = "";               // 令牌已入库，不留在输入框
    $("syncMsg").textContent = t("sync.saved","已保存（令牌只存本机 config/sync.json）");
  } catch (e) { $("syncMsg").textContent = t("sync.fail","同步失败：") + e.message; }
});
$("btnSyncPush").addEventListener("click", () => syncCall("push", t("sync.push","推送到云端")));
$("btnSyncPull").addEventListener("click", () => syncCall("pull", t("sync.pull","拉取合并")));
$("btnSyncMerge").addEventListener("click", () => syncCall("merge", t("sync.merge","双向同步")));
(async () => {   // 初始化：回填 gist id 与最近同步时间
  try {
    const s = await apiJSON(`${API}/__oc__/sync/status`);
    if (s.gist_id) $("syncGist").value = s.gist_id;
    const times = [s.last_push && (t("sync.lastPush","上次推送") + " " + s.last_push),
                   s.last_pull && (t("sync.lastPull","上次拉取") + " " + s.last_pull)]
                  .filter(Boolean);
    if (times.length && $("syncMsg")) $("syncMsg").textContent = times.join(" · ")
      + (s.token_set ? "" : " · " + t("sync.needToken","尚未配置令牌"));
  } catch (_) {}
})();

$("btnSchSave").addEventListener("click", async () => {
  const s = await apiJSON(`${API}/__oc__/schedule`, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ enabled: $("schEnabled").checked,
                           interval_hours: parseFloat($("schHours").value) || 24,
                           preset: $("schPreset").value, drive: $("schDrive").value })
  });
  STATE.schedule = s; renderSchedule();
  $("btnSchSave").textContent = t("sch.saved","已保存");
  setTimeout(() => $("btnSchSave").textContent = t("sch.saveBtn","保存定时设置"), 1400);
});
(() => {
  const chk = $("chkAutostart");
  if (!chk) return;
  apiJSON(`${API}/__oc__/autostart`).then(r => {
    if (!r || !r.supported) { chk.disabled = true; return; }
    chk.checked = !!r.enabled;
  }).catch(() => {});
  chk.addEventListener("change", async () => {
    const want = chk.checked;
    try {
      const r = await apiJSON(`${API}/__oc__/autostart`, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ enabled: want }),
      });
      if (!r || !r.ok) {
        chk.checked = !want;
        toast((r && r.error) || "设置失败");
        return;
      }
      toast(r.enabled ? t("sch.autostartOn", "已开启开机自启（托盘常驻）")
                      : t("sch.autostartOff", "已关闭开机自启"));
    } catch (e) {
      chk.checked = !want;
      toast(e && e.message || String(e));
    }
  });
})();

/* ---- 「说明与数据迁移」图形化目录迁移与整机备份 ---- */
(() => {
  const msg = $("migMsg");
  if ($("btnMigDir")) $("btnMigDir").addEventListener("click", async () => {
    const target = $("migDir").value.trim();
    if (!target) { toast(t("mig.needDir", "请先输入目标目录路径")); $("migDir").focus(); return; }
    msg.textContent = t("mig.working", "正在迁移数据…");
    try {
      const r = await apiJSON(`${API}/__oc__/data-dir/migrate`, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ target, reset: false }),
      });
      if (r.error) { msg.innerHTML = `<span class="res-err">${esc(r.error)}</span>`; return; }
      const txt = t("mig.moved", "已迁移 {n} 个文件到 {d}，重启 O-Cleaner 后生效。")
        .replace("{n}", r.copied || 0).replace("{d}", r.data_dir || target);
      msg.innerHTML = `<span class="res-ok">${esc(txt)}</span>`;
      toast(txt);
    } catch (e) {
      msg.innerHTML = `<span class="res-err">${esc(e && e.message || String(e))}</span>`;
    }
  });
  if ($("btnMigReset")) $("btnMigReset").addEventListener("click", async () => {
    try {
      const r = await apiJSON(`${API}/__oc__/data-dir/migrate`, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ reset: true }),
      });
      if (r.error) { msg.innerHTML = `<span class="res-err">${esc(r.error)}</span>`; return; }
      const txt = t("mig.resetOk", "已恢复为程序同目录存放，重启 O-Cleaner 后生效。");
      msg.innerHTML = `<span class="res-ok">${esc(txt)}</span>`;
      toast(txt);
    } catch (e) {
      msg.innerHTML = `<span class="res-err">${esc(e && e.message || String(e))}</span>`;
    }
  });
  if ($("btnBakExport")) $("btnBakExport").addEventListener("click", () => {
    const a = document.createElement("a");
    a.href = `${API}/__oc__/backup/export`;
    a.download = `O-Cleaner-backup-${new Date().toISOString().slice(0, 10)}.zip`;
    a.click();
  });
  if ($("btnBakImport")) $("btnBakImport").addEventListener("click", () => $("bakFile").click());
  if ($("bakFile")) $("bakFile").addEventListener("change", async e => {
    const f = e.target.files && e.target.files[0];
    e.target.value = "";
    if (!f) return;
    if (f.size > 24 * 1024 * 1024) {
      msg.innerHTML = `<span class="res-err">${esc("备份文件超过 24 MB 体积上限")}</span>`;
      return;
    }
    if (!(await uiConfirm(t("bak.confirm", "确定从所选备份还原配置？当前自定义规则与分组将被合并/覆盖。"), { danger: true }))) return;
    const impBtn = $("btnBakImport");
    if (impBtn) impBtn.disabled = true;
    msg.textContent = t("bak.working", "正在还原备份…");
    try {
      const buf = new Uint8Array(await f.arrayBuffer());
      let bin = "";
      for (let i = 0; i < buf.length; i += 8192) {
        bin += String.fromCharCode(...buf.subarray(i, i + 8192));
      }
      const r = await apiJSON(`${API}/__oc__/backup/import`, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ data_b64: btoa(bin) }),
      });
      if (r.error) { msg.innerHTML = `<span class="res-err">${esc(r.error)}</span>`; return; }
      const txt = t("mig.restored", "已成功还原 {n} 个备份文件。").replace("{n}", r.files || 0);
      msg.innerHTML = `<span class="res-ok">${esc(txt)}</span>`;
      toast(txt);
      await loadState();
    } catch (ex) {
      msg.innerHTML = `<span class="res-err">${esc(ex && ex.message || String(ex))}</span>`;
    } finally {
      if (impBtn) impBtn.disabled = false;
    }
  });
})();

/* ==================== 资源包 / AI 面板的事件 ==================== */
$("btnPackImport").addEventListener("click", () => $("packFile").click());
$("packFile").addEventListener("change", async e => {
  const f = e.target.files && e.target.files[0];
  if (!f) return;
  const msg = $("packMsg");
  try {
    const text = await f.text();          // 只读文本，浏览器不会执行 JSON 里的任何东西
    let data;
    try { data = JSON.parse(text); }
    catch (err) {
      msg.innerHTML = `<span class="res-err">${t("io.badJson2","不是合法的 JSON：")}${esc(String(err))}</span>`;
      return;
    }
    msg.innerHTML = `<span class="spin"></span>${t("io.validating","正在校验并导入…")}`;
    const r = await apiJSON(`${API}/__oc__/packs/import`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ content: data }),
    });
    if (r.packs) { STATE.packs = r.packs; renderPacks(); }
    msg.innerHTML = r.ok
      ? `<span class="res-ok">${t("io.imported2","已导入：")}${esc(r.message || f.name)}</span>`
      : `<span class="res-err">${t("io.importFail2","导入失败：")}${esc(r.error || t("ai.unknown","未知原因"))}</span>`;
    if (r.ok) await scan();
  } finally {
    e.target.value = "";                  // 允许重复选同一个文件
  }
});
$("btnPackUpdate").addEventListener("click", async () => {
  const msg = $("packMsg");
  msg.innerHTML = `<span class="spin"></span>${t("io.downloading","正在从远端清单下载…")}`;
  await packOp("update", {});
});
if ($("btnPackCatalog")) $("btnPackCatalog").addEventListener("click", async () => {
  const box = $("packsCatalog"), btn = $("btnPackCatalog");
  btn.disabled = true;
  box.innerHTML = `<span class="spin"></span>${esc(t("packs.catLoading","正在匹配本机环境与社区包…"))}`;
  try {
    const r = await apiJSON(`${API}/__oc__/packs/catalog`);
    if (!r || !r.ok || r.error) {
      box.innerHTML = `<div class="empty">${esc((r && r.error) || t("up.fail", "加载失败"))}</div>`;
      return;
    }
    const items = r.items || [];
    const envTxt = (r && r.env || []).join(" · ");
    box.innerHTML = `<div style="font-size:11.5px;color:var(--dim2);margin-bottom:6px">${esc(t("packs.envTag","已识别本机环境：") + (envTxt || "Windows"))}</div>` +
      items.map(it => `<div class="rule" style="margin-bottom:6px">
        <div class="rh"><span class="rn">${esc(it.id)}</span>
          ${it.recommended ? `<span class="badge b-cat">${esc(t("packs.recBadge","本机推荐"))}</span>` : ""}
          ${it.version ? `<span class="badge b-mid">v${esc(it.version)}</span>` : ""}
        </div>
        ${it.reason ? `<div class="rd">${esc(it.reason)}</div>` : ""}
        <div class="racts">
          ${it.installed && it.enabled
            ? `<span style="font-size:11.5px;color:var(--ok-fg)">${esc(t("packs.enabledOk","已启用"))}</span>`
            : it.installed
            ? `<button class="tiny primary" data-cat-en="${esc(it.id)}">${esc(t("packs.enableBtn","立即启用"))}</button>`
            : `<button class="tiny primary" data-cat-dl="1">${esc(t("packs.dlBtn","拉取并启用"))}</button>`}
        </div>
      </div>`).join("");
    box.querySelectorAll("[data-cat-en]").forEach(b => b.addEventListener("click", async () => {
      await packOp("toggle", { id: b.dataset.catEn, enabled: true });
      $("btnPackCatalog").click();
    }));
    box.querySelectorAll("[data-cat-dl]").forEach(b => b.addEventListener("click", async () => {
      await packOp("update", {});
      $("btnPackCatalog").click();
    }));
  } catch (e) {
    box.innerHTML = `<span class="res-err">${esc(e && e.message || String(e))}</span>`;
  } finally {
    btn.disabled = false;
  }
});
$("btnCommUpload").addEventListener("click", async () => {
  const msg = $("commMsg");
  const btn = $("btnCommUpload");
  btn.disabled = true;
  msg.innerHTML = `<span class="spin"></span>${esc(t("comm.working","正在打包并准备上传…"))}`;
  try {
    const r = await apiJSON(`${API}/__oc__/community/upload`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        scope: $("commScope").value,
        title: $("commTitle").value.trim(),
      }),
    });
    if (r.error) {
      msg.innerHTML = `<span class="res-err">${esc(r.error)}</span>`;
      return;
    }
    if (r.json_text) {
      try { await navigator.clipboard.writeText(r.json_text); } catch {}
    }
    if (r.mode === "gist") {
      msg.innerHTML = `<span class="res-ok">${esc(t("comm.gistOk","已发布公开 Gist（共 {n} 项）并复制 JSON：").replace("{n}", r.count))}</span> ` +
        `<a href="${esc(safeHttpUrl(r.gist_url))}" target="_blank" rel="noopener">Gist</a> · ` +
        `<a href="${esc(safeHttpUrl(r.issue_url))}" target="_blank" rel="noopener">${esc(t("comm.openIssue","打开 GitHub 提交页"))}</a>`;
    } else {
      msg.innerHTML = `<span class="res-ok">${esc(t("comm.issueOk","已复制 {n} 项规则 JSON 并打开 GitHub 提交页（若未自动弹出请点击右侧链接）：").replace("{n}", r.count))}</span> ` +
        `<a href="${esc(safeHttpUrl(r.issue_url))}" target="_blank" rel="noopener">${esc(t("comm.openIssue","打开 GitHub 提交页"))}</a>`;
    }
    if (r.issue_url && /^https?:\/\//i.test(r.issue_url)) window.open(r.issue_url, "_blank", "noopener");
  } catch (e) {
    msg.innerHTML = `<span class="res-err">${esc(e && e.message || String(e))}</span>`;
  } finally {
    btn.disabled = false;
  }
});

/* 检查应用更新：只读 GitHub Releases；是否下载/升级永远由用户自己决定 */
$("btnUpCheck").addEventListener("click", async () => {
  const btn = $("btnUpCheck"), msg = $("upMsg");
  btn.disabled = true;
  msg.textContent = t("up.checking", "检查中…");
  try {
    const r = await apiJSON(`${API}/__oc__/app/update_check`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: "{}",
    });
    if (!r.ok) {
      msg.textContent = r.error || t("up.fail", "检查失败");
    } else if (r.newer) {
      const tag = "v" + (r.latest || "?") + (r.published ? " · " + r.published : "");
      msg.innerHTML = `<a href="${esc(safeHttpUrl(r.url || r.download))}" target="_blank" rel="noopener"
        style="color:var(--ok)">${esc(tag)} — ${esc(t("up.newer", "有新版本，点击前往下载页"))}</a> ` +
        `<button type="button" class="tiny primary" id="btnSelfUpdate" style="margin-left:6px">${esc(t("up.autoBtn","一键校验升级"))}</button>`;
      const su = $("btnSelfUpdate");
      if (su) su.addEventListener("click", async () => {
        if (!(await uiConfirm(t("up.confirm", "确认下载并校验更新程序文件？（您的配置与历史记录将被保留）")))) return;
        su.disabled = true;
        btn.disabled = true;
        su.textContent = t("up.updating", "下载校验中…");
        try {
          const ur = await apiJSON(`${API}/__oc__/app/self_update`, {
            method: "POST", headers: { "Content-Type": "application/json" }, body: "{}",
          });
          if (!ur.ok) {
            toast(ur.error || t("up.fail", "升级失败"));
            su.disabled = false;
            su.textContent = t("up.autoBtn", "一键校验升级");
            return;
          }
          msg.innerHTML = `<span class="res-ok">${esc(t("up.done", "已更新 {n} 个文件至 v{v}，请重启 O-Cleaner 生效。").replace("{n}", ur.updated_files || 0).replace("{v}", ur.version || ""))}</span>`;
          toast(t("up.doneToast", "升级包校验并应用成功，请重启 O-Cleaner"));
        } catch (ex) {
          toast(ex && ex.message || String(ex));
          su.disabled = false;
          su.textContent = t("up.autoBtn", "一键校验升级");
        } finally {
          btn.disabled = false;
        }
      });
    } else {
      msg.textContent = t("up.uptodate", "已是最新") + (r.parse_note ? " · " + r.parse_note : "");
    }
  } catch (e) {
    msg.textContent = t("up.fail", "检查失败");
  } finally {
    btn.disabled = false;
  }
});

$("btnAiSave").addEventListener("click", () => aiSave());
$("btnAiTest").addEventListener("click", async () => {
  await aiSave();                          // 先存再测，避免测的还是旧配置
  await aiRun("test", {}, $("btnAiTest"), t("ai.test","测试连接"));
});
$("btnAiPlan").addEventListener("click", () => {
  const req = $("aiAsk").value.trim();
  if (!req) { toast(t("ai.needAsk","请先描述你的清理目标")); return; }
  aiRun("plan", { request: req, candidates: aiCandidates() },
        $("btnAiPlan"), t("ai.planBtn","生成方案"));
});
$("btnAiBatch")?.addEventListener("click", async () => {
  const btn = $("btnAiBatch"), old = btn.textContent;
  const src = (FS && Array.isArray(FS.nodes)) ? FS.nodes : [];
  const unk = src.filter(x => x && !x.recognized && !x.hidden_sys && (x.path || x.name)).slice(0, 25);
  if (!unk.length) { toast(t("ai.batchNone", "当前视图没有未识别项")); return; }
  btn.disabled = true; btn.textContent = t("ai.working", "识别中…");
  try {
    const r = await apiJSON(`${API}/__oc__/ai/explain-batch`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ items: unk.map(x => ({
        path: x.path || "", name: x.name || "",
        kind: x.type || x.kind || "dir", size_h: x.size_h || fmt(x.size || 0)
      })) }),
    });
    if (!r.ok) { toast(r.error || t("ai.batchFail", "批量识别失败")); return; }
    const entries = Object.entries(r.results || {});
    window._aiBatchMap = r.results || {};
    $("aiOut").innerHTML = `<div class="hint" style="margin-bottom:6px">${
      t("ai.batchStat", "识别 {n} 项（缓存命中 {c}，新查询 {f}）")
        .replace("{n}", entries.length).replace("{c}", r.from_cache || 0).replace("{f}", r.fetched || 0)
    }</div>` + entries.map(([k, v]) => `
      <div class="logrow"><div class="t"><b>${esc(v.title || k)}</b>
        <span class="vbadge ${v.cleanable ? "clean" : "keep"}">${esc(v.category || "未知")}</span>
        ${/^[a-zA-Z]:\\/.test(k) ? `<button class="tiny ghost aiSaveOv" data-k="${esc(k)}" style="margin-left:auto">${t("ai.saveOv", "保存释义")}</button>` : ""}</div>
        <div class="d">${esc(v.what || "")} ${v.advice ? "· " + esc(v.advice) : ""}</div>
        <div class="d" style="color:var(--dim2)">${esc(k)}</div></div>`).join("");
  } catch (e) {
    toast(String(e));
  } finally {
    btn.disabled = false; btn.textContent = old;
  }
});
$("aiOut")?.addEventListener("click", async ev => {
  const b = ev.target.closest(".aiSaveOv");
  if (!b || b.disabled) return;
  const k = b.dataset.k || "";
  const v = (window._aiBatchMap || {})[k];
  if (!k || !v) return;
  b.disabled = true;
  try {
    const resOv = await apiJSON(`${API}/__oc__/overrides/set`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        id: k.toLowerCase(),
        label: v.title || "",
        what: v.what || "",
        rebuild: v.rebuild || "",
        impact: v.advice || "",
        cleanable: !!v.cleanable,
        label_kind: v.cleanable ? "clean" : "keep",
      }),
    });
    if (resOv?.error) throw new Error(resOv.error);
    b.textContent = t("ai.savedOv", "已保存");
    toast(t("ai.savedOv", "已保存"));
  } catch (e) {
    b.disabled = false;
    toast(String(e));
  }
});
$("btnAiClear").addEventListener("click", () => { AI_PICKS = []; $("aiOut").innerHTML = ""; });

$("btnClearLog").addEventListener("click", async () => {
  if (!(await uiConfirm(t("confirm.clearHistory","确定清空全部清理历史？累计统计也会归零，此操作不可恢复。"), { danger: true }))) return;
  await fetch(`${API}/__oc__/history`, { method: "DELETE" });
  await loadState();
  toast(t("toast.historyCleared","历史已清空"));
});

/* ==================== 右侧面板折叠 ====================
   右侧栏 12 个面板全部堆叠成条，点标题展开 / 收起，状态记在 localStorage。
   注意有两处细节：
     * 「最近清理记录」的标题里嵌了「清空全部」按钮，点在按钮上不能顺带折叠；
     * 折叠状态要存成带版本号的对象，否则「全部收起」会被当成「没存过」，
       刷新后又按 HTML 上的默认值展开。 */
// v2（2026-11-02）：默认只展开「运行环境自检」，其余面板默认收起。
// 升版本号让旧的 v1 存档（可能记着一堆展开的面板）整体作废，
// 用户手动展开/收起后照常写回 v2。
const ACC_KEY = "oc.acc.v2";
function accSaved() {
  try {
    const o = JSON.parse(localStorage.getItem(ACC_KEY) || "null");
    if (o && o.v === 1 && Array.isArray(o.open)) return new Set(o.open);
  } catch (e) { /* 存储被禁用或内容损坏：按没存过处理 */ }
  return null;
}
function initAccordions() {
  const saved = accSaved();
  const panels = document.querySelectorAll("aside .panel.acc");
  panels.forEach(p => {
    if (saved) p.classList.toggle("open", saved.has(p.dataset.acc));
    const h = p.querySelector(":scope > h3");
    if (!h) return;
    h.setAttribute("role", "button");
    h.setAttribute("tabindex", "0");
    h.setAttribute("aria-expanded", p.classList.contains("open") ? "true" : "false");
    h.title = t("acc.toggle","点击展开 / 收起");
    const flip = () => {
      p.classList.toggle("open");
      const opened = p.classList.contains("open");
      h.setAttribute("aria-expanded", opened ? "true" : "false");
      try {
        localStorage.setItem(ACC_KEY, JSON.stringify({
          v: 1,
          open: [...document.querySelectorAll("aside .panel.acc.open")]
                  .map(x => x.dataset.acc),
        }));
      } catch (e) { /* 存储不可用就算了，不影响功能 */ }
      // 展开后把标题对齐到侧栏顶部：侧栏能装下的面板高度有限（实测 11 个面板自然
      // 高度约 1220px，可视区只有 685px），靠下的面板一展开，正文就落在视野之外，
      // 用户点了标题却看不到内容，会以为「点了没反应」。对齐顶部后正文从头往下读。
      // 只用 classList 恢复初始状态，不走这里，所以首屏加载不会乱滚动。
      if (opened) p.scrollIntoView({ block: "start", behavior: "smooth" });
    };
    h.addEventListener("click", e => {
      // 标题里的按钮/输入框优先（三轮审计 1.3：搜索框点击会冒泡折叠面板）
      if (e.target.closest("button, input, select, a")) return;
      flip();
    });
    h.addEventListener("keydown", e => {
      // 仅当焦点在 h3 本身时才响应 Enter/Space 折叠——输入框里按键不冒泡
      if (e.target !== h) return;
      if (e.key === "Enter" || e.key === " ") { e.preventDefault(); flip(); }
    });
  });
}

/* 侧栏面板导航：把 11 个折叠面板做成一条吸顶目录。
   标签取自各面板标题的**首个文本节点** —— 有的标题里嵌了按钮
   （「最近清理记录」的「清空全部」）或提示词（`<span class="hint">`），
   整段 innerText 会把这些也带进去。点击 = 展开 + 滚到该面板，
   并把展开状态写回 localStorage，与手动点标题的行为完全一致。 */
function initPanelNav() {
  const nav = $("panelNav");
  const ps = [...document.querySelectorAll("aside > .panel.acc")];
  if (!nav || !ps.length) return;
  nav.innerHTML = ps.map(p => {
    const h = p.querySelector(":scope > h3");
    const label = ((h && h.childNodes[0] && h.childNodes[0].textContent) || p.dataset.acc).trim();
    return `<button data-acc="${p.dataset.acc}" title="${t("acc.goto","展开并定位到该面板")}">${esc(label)}</button>`;
  }).join("");
  nav.querySelectorAll("button").forEach(b => b.addEventListener("click", () => {
    const p = document.querySelector(`aside > .panel.acc[data-acc="${CSS.escape(b.dataset.acc)}"]`);
    if (!p) return;
    p.classList.add("open");
    const h = p.querySelector(":scope > h3");
    if (h) h.setAttribute("aria-expanded", "true");
    p.scrollIntoView({ block: "start", behavior: "smooth" });
    try {
      localStorage.setItem(ACC_KEY, JSON.stringify({
        v: 1,
        open: [...document.querySelectorAll("aside .panel.acc.open")]
                .map(x => x.dataset.acc),
      }));
    } catch (e) { /* 存储不可用就算了，不影响功能 */ }
  }));
}

/* ==================== 主题：亮 / 暗 / 跟随系统 ==================== */
/* 深浅两套配色只差一组 CSS 变量：:root 是暗色默认值，
   [data-theme="light"] 整组覆盖。画布趋势图的颜色取自变量，
   切换后要重画一次才跟得上。偏好存 localStorage；跟随系统则监听
   prefers-color-scheme 的变化实时切换。 */
const THEME_KEY = "oc-theme";
function themePref() {
  try {
    const t = localStorage.getItem(THEME_KEY);
    return t === "light" || t === "dark" ? t : "system";
  } catch (e) { return "system"; }
}
function applyTheme() {
  const p = themePref();
  const dark = p === "dark" ||
    (p === "system" && matchMedia("(prefers-color-scheme: dark)").matches);
  document.documentElement.dataset.theme = dark ? "dark" : "light";
  const fav = $("ocFavicon");
  if (fav) {
    const oc = dark ? "%234ea1ff" : "%232563eb";
    fav.href = `data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 64 64'%3E%3Crect x='1' y='1' width='62' height='62' rx='14' fill='%23ffffff'/%3E%3Ccircle cx='16.5' cy='32' r='8.6' fill='none' stroke='${oc}' stroke-width='5.6'/%3E%3Crect x='29.2' y='29.5' width='5.6' height='5' rx='2.5' fill='%231e293b'/%3E%3Cpath d='M53.5 25a8.6 8.6 0 1 0 0 14' fill='none' stroke='%231e293b' stroke-width='5.6' stroke-linecap='round'/%3E%3C/svg%3E`;
  }
  const seg = $("themeSeg");
  if (seg) seg.querySelectorAll("button").forEach(b =>
    b.classList.toggle("on", b.dataset.t === p));
}
function setTheme(p) {
  try { localStorage.setItem(THEME_KEY, p); } catch (e) { /* 存储不可用就算了 */ }
  applyTheme();
  drawDiskTrend();   // 画布颜色取自 CSS 变量，换主题后重画
}
function initTheme() {
  const seg = $("themeSeg");
  if (seg) seg.querySelectorAll("button").forEach(b =>
    b.addEventListener("click", () => setTheme(b.dataset.t)));
  matchMedia("(prefers-color-scheme: dark)").addEventListener("change", () => {
    if (themePref() === "system") { applyTheme(); drawDiskTrend(); }
  });
  applyTheme();
}


/** fetch + JSON 解析的统一入口。网络异常仍由调用方 try/catch 处理 ——
    这里只收拢「取回再 .json()」这段样板，不吞错误。 */
let _anSeq = 0;              // 分析工具时序号：切页签即递增，旧 fetch 结果作废
// 展开▾（大文件排行 / 重复组 / 快照新增文件）事件委托：
// 同时绑定 #analysisStage（分析中心主容器）与 #modal（兼容弹窗），修复 v2.20 容器迁移后展开按钮失效。
function _bindExpanderDelegate(root) {
  if (!root) return;
  root.addEventListener("click", e0 => {
    const btn0 = e0.target.closest(".nfexp,.dupexp,.bfexp");
    if (!btn0) return;
    const kids0 = btn0.classList.contains("nfexp")
      ? document.getElementById("nfk" + btn0.dataset.nf)
      : btn0.classList.contains("bfexp")
        ? document.getElementById("bfk" + btn0.dataset.i)
        : document.getElementById("dupk" + btn0.dataset.i);
    if (!kids0) return;
    const open0 = kids0.style.display !== "none";
    kids0.style.display = open0 ? "none" : "";
    btn0.textContent = open0 ? t("sub.expand", "展开 ▾") : t("sub.collapse", "收起 ▴");
    if (!open0) kids0.scrollIntoView({ block: "nearest" });
  });
}
_bindExpanderDelegate(document.getElementById("analysisStage"));
_bindExpanderDelegate(document.getElementById("modal"));
let _lastCleanReq = null;   // 最近一次清理的请求载荷（结果弹窗「永久删除」重试用）
let _bfAllPaths = new Set();    // 大文件排行当前的全部文件路径
let _bfSelPaths = new Set();    // 其中被勾选的（文件级清理走 delete-paths）
let _bfSizes = new Map();       // 大文件路径 -> 体积（底部预估释放用）
let _dupAllPaths = new Set();   // 重复大文件面板当前的全部副本路径
let _dupSelPaths = new Set();   // 其中被勾选的（确认弹窗标注副本语义用）
let _dupSizes = new Map();      // 副本路径 -> 组体积（底部预估释放用）
let _apiDownSince = 0;
async function apiJSON(url, opts) {
  let r;
  try {
    r = await fetch(url, opts);
  } catch (e) {
    if (!opts?.signal?.aborted && e.name !== "AbortError") _startReconnect();
    throw e;
  }
  _apiDownSince = 0;
  try {
    return await r.json();
  } catch (e) {
    throw new Error(`HTTP ${r.status}`);
  }
}
/* 一键提权/服务重启后：旧页面轮询探测，新服务起来即自动刷新接管
   （彻底放弃旧会话，不残留死页）。 */
function _startReconnect() {
  if (_apiDownSince) return;
  const started = _apiDownSince = Date.now();
  const probe = async () => {
    if (_apiDownSince !== started) return;
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), 4000);
    try {
      const rr = await fetch(`${API}/__oc__/ping`, {signal: ac.signal, cache: "no-store"});
      if (rr.ok && (await rr.json()).app === "O-Cleaner" && _apiDownSince === started) {
        _apiDownSince = 0;
        location.reload();
        return;
      }
    } catch (_) { /* 服务还没起来，继续等 */ }
    finally { clearTimeout(timer); }
    if (_apiDownSince !== started) return;
    if (Date.now() - started > 120000) {
      _apiDownSince = 0;
      toast(t("api.dead", "服务未恢复——请手动重新运行 O-Cleaner 并刷新本页"));
      return;
    }
    setTimeout(probe, 2000);
  };
  setTimeout(probe, 2000);
}

/* ==================== 启动 ==================== */
(async () => {
  initAccordions();          // 先按上次的折叠状态把右侧栏摆好，再拉数据
  initTheme();               // 主题三态：亮 / 暗 / 跟随系统
  initLang();                // 界面语言：跟随系统 / 中文 / English
  initPanelNav();            // 侧栏目录条：只依赖静态 DOM，不依赖任何接口
  loadDiskTrend();           // 磁盘趋势快照：与状态加载并行，晚到再补画
  // 先用默认盘拉一次，拿到盘符列表后决定起始盘，再正式加载。
  // 起始盘优先级：上次用的盘（还在）> 数据盘（非系统盘）> 第一个盘 ——
  // 数据盘的内容才是清理主战场，系统盘小文件极多、扫描慢，不该是默认落点。
  let savedDrive = "";
  try {
    const saved = localStorage.getItem("oc-drive");
    if (saved && /^[A-Z]$/i.test(saved)) savedDrive = saved.toUpperCase();
  } catch (e) {}
  await loadState();
  const prevDrive = drive, prevScope = scope;
  const have = d => (STATE.drives || []).some(x => x.letter === d);
  if (savedDrive && have(savedDrive)) {
    drive = savedDrive;
  } else {
    const data = (STATE.drives || []).find(d => !d.is_system);
    drive = data ? data.letter : ((STATE.drives || [])[0] || {}).letter || drive;
  }
  // 首屏按盘型定默认范围：系统盘看全部，数据盘只看本盘专属项 ——
  // 免得 D/E 盘一上来就混着 C 盘的用户级缓存（pip / 浏览器缓存）。
  applyDefaultScope();
  if (drive !== prevDrive || scope !== prevScope) {
    await loadState();
  }
  // Steam 数据是读本地清单（秒级），与扫描互不依赖，异步加载不阻塞首屏
  loadSteam();
  // 启动后台常规项扫描（供「可清理项」面板即用，不阻塞下面的全盘扫描）
  scan();
  // 心跳与关闭通知：--app 模式下关掉窗口后自动退出后台服务，防止残留僵尸进程
  setInterval(() => {
    fetch(`${API}/__oc__/heartbeat`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
    }).catch(() => {});
  }, 5000);
  window.addEventListener("pagehide", () => {
    try {
      navigator.sendBeacon(`${API}/__oc__/bye`, new Blob(["{}"], { type: "application/json" }));
    } catch {}
  });
  // 用户诉求：默认直接进入全盘扫描，无需手动点击「全盘扫描本盘」按钮
  await startFullScan();
})();
