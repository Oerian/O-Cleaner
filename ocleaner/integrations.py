# -*- coding: utf-8 -*-
"""外部集成（P2-1 域拆分批次 D1，从 core.py 迁出）。

三个子域：GitHub Gist 云同步（_sync_*）、自有 AI 助手接入
（load/save_ai_config、ai_chat/explain/plan）、GitHub Releases 更新检查
（app_update_check）。core.py 通过 re-import 保持裸名兼容。

对 core 的反向依赖（CONFIG_DIR / urllib 别名 / _import_bundle /
_export_bundle / _as_list 等）经 `_core.` 惰性引用 —— selftest 的
monkeypatch（core.X = stub）对本模块调用点可见。
"""

from __future__ import annotations  # S-01: 3.8/3.9 下 PEP 585/604 注解求值会崩
import json
import os
import re
import socket
from datetime import datetime
from urllib.parse import urlparse

import ocleaner.core as _core
from ocleaner.credentials import _dpapi_protect, _dpapi_unprotect
from ocleaner.store import _atomic_write, _load_json

def _dpapi_migrate_plaintext() -> None:
    """P1-4 收尾（批次 A3）：启动时检测到明文凭据即静默加密回写。

    DPAPI 升级此前依赖「用户下次保存」——但用户可能永不触发保存，
    换机防泄露的迁移目标应尽早生效。只重写「文件里确为明文」的凭据，
    已是 dpapi: 密文的不动（避免每次启动无谓重写文件）。
    凭据读写函数（load/save_ai_config 等）定义在本文件后段，
    所以本函数只由 main() 在全量初始化完成后调用。
    """
    try:
        _ai_raw = {}
        if _core.AI_CONFIG_PATH.exists():
            _ai_raw = json.loads(_core.AI_CONFIG_PATH.read_text(encoding="utf-8"))
        if isinstance(_ai_raw, dict) and str(_ai_raw.get("api_key") or "").strip() \
                and not str(_ai_raw["api_key"]).startswith("dpapi:"):
            save_ai_config(load_ai_config())   # load 解密/明文原样 → save 加密落盘
    except Exception:
        pass
    try:
        _sy_raw = {}
        if _core._SYNC_CFG_PATH.exists():
            _sy_raw = json.loads(_core._SYNC_CFG_PATH.read_text(encoding="utf-8"))
        if isinstance(_sy_raw, dict) and str(_sy_raw.get("token") or "").strip() \
                and not str(_sy_raw["token"]).startswith("dpapi:"):
            _cfg = _sync_cfg()
            _cfg["token"] = _sy_raw["token"]   # 明文原样传入，保存时加密
            _sync_save_cfg(_cfg)
    except Exception:
        pass

_GIST_API = "https://api.github.com/gists"
_GIST_FILE = "oc-cleaner-sync.json"


def _sync_cfg() -> dict:
    try:
        d = json.loads(_core._SYNC_CFG_PATH.read_text(encoding="utf-8"))
    except Exception:
        return {}
    if isinstance(d, dict) and d.get("token"):
        # P1-4：DPAPI 密文透明解密；换机解密失败 → 空 token（需重填）
        d["token"] = _dpapi_unprotect(str(d["token"]))
    return d if isinstance(d, dict) else {}


def _read_resp_limited(resp, limit: int = 16 * 1024 * 1024) -> bytes:
    """带大小上限的 HTTP 响应读取，同时兼容单元测试无参 read() mock。"""
    try:
        raw = resp.read(limit + 1)
    except TypeError:
        raw = resp.read()
    if len(raw) > limit:
        raise RuntimeError(f"远端响应过大（超过 {limit // (1024 * 1024)} MB 上限）")
    return raw


def _sync_save_cfg(cfg: dict) -> None:
    _core.CONFIG_DIR.mkdir(parents=True, exist_ok=True)
    out = dict(cfg)
    if out.get("token"):
        # P1-4：令牌 DPAPI 加密落盘，明文不出现在任何文件里
        out["token"] = _dpapi_protect(str(out["token"]))
    with _core._lock:
        _atomic_write(_core._SYNC_CFG_PATH, out)


def _sync_token(body: dict | None = None) -> str:
    """令牌优先取请求体（前端本次输入），否则回落本机保存的配置。"""
    t = str((body or {}).get("token") or "").strip()
    return t or str(_sync_cfg().get("token") or "").strip()


def _gist_request(method: str, url: str, token: str,
                  payload: dict | None = None,
                  timeout: int = 30) -> tuple[int, dict]:
    """Gist API 薄封装，返回 (status, json)。HTTP 错误抛 RuntimeError
    （带 GitHub 的 message），网络错误原样抛由调用方兜底。"""
    data = json.dumps(payload).encode("utf-8") if payload is not None else None
    req = _core._UrlRequest(url, data=data, method=method, headers={
        "Authorization": f"Bearer {token}",
        "Accept": "application/vnd.github+json",
        "User-Agent": "O-Cleaner",
        "Content-Type": "application/json"})
    try:
        with _core._urlopen(req, timeout=timeout) as resp:
            return resp.status, json.loads(_read_resp_limited(resp, _MAX_GIST_BYTES).decode("utf-8"))
    except _core._HTTPError as e:
        try:
            detail = json.loads(_read_resp_limited(e, 1024 * 1024).decode("utf-8")).get("message", "")
        except Exception:
            detail = ""
        if e.code == 401:
            raise RuntimeError("令牌无效或已过期（GitHub 401）——"
                               "请到 github.com/settings/tokens 重新生成一个带 gist 权限的令牌")
        if e.code == 403 and "rate limit" in detail.lower():
            raise RuntimeError("GitHub API 限流（403），稍后再试")
        raise RuntimeError(f"GitHub API 错误 {e.code}：{detail or e.reason}")


_MAX_GIST_BYTES = 16 * 1024 * 1024


def _validate_gist_id(gist_id: str) -> str:
    gid = str(gist_id or "").strip()
    if gid and not re.fullmatch(r"[0-9A-Za-z_-]{1,64}", gid):
        raise ValueError("gist_id 格式非法")
    return gid


def _redact_user_text(s: str) -> str:
    """脱敏字符串中的本机用户主目录、任意 Users\\<用户名> 段与当前用户名。"""
    if not s:
        return s
    home = os.path.normpath(os.path.expanduser("~"))
    if home and len(home) > 3:
        for pat in (home, home.replace("\\", "/")):
            s = re.sub(re.escape(pat), "%USERPROFILE%", s, flags=re.I)
    # 通用规则：拦截其它用户目录及 8.3 短名形态（C:\Users\OtherUser\...）
    s = re.sub(r"(?i)([a-z]:[\\/]+users[\\/]+)[^\\/]+", r"\1<USER>", s)
    uname = (os.environ.get("USERNAME") or os.environ.get("USER") or "").strip()
    if uname and len(uname) >= 2:
        s = re.sub(rf"(?i)(^|[\\/]){re.escape(uname)}(?=[\\/]|$)", r"\1<USER>", s)
    return s


def _redact_user_obj(obj):
    if isinstance(obj, str):
        return _redact_user_text(obj)
    if isinstance(obj, list):
        return [_redact_user_obj(x) for x in obj]
    if isinstance(obj, dict):
        return {(_redact_user_text(k) if isinstance(k, str) else k): _redact_user_obj(v)
                for k, v in obj.items()}
    return obj


def _sync_push(token: str, gist_id: str = "") -> dict:
    """把本机自定义数据全集推到私密 Gist；gist_id 为空时自动创建。"""
    if not token:
        raise RuntimeError("缺少访问令牌：先在下方填入 GitHub 个人访问令牌并保存")
    gist_id = _validate_gist_id(gist_id)
    bundle = _core._export_bundle()
    payload = {"kind": "ocleaner-sync",
               "device": socket.gethostname(),
               "updated": datetime.now().strftime("%Y-%m-%d %H:%M:%S"),
               "data": bundle}
    body = {"description": "O-Cleaner 自定义数据同步（自动生成，请勿手工编辑）",
            "public": False,
            "files": {_GIST_FILE: {"content": json.dumps(
                payload, ensure_ascii=False, indent=1)}}}
    if gist_id:
        st, r = _gist_request("PATCH", f"{_GIST_API}/{gist_id}", token, body)
    else:
        st, r = _gist_request("POST", _GIST_API, token, body)
    if st not in (200, 201) or not r.get("id"):
        raise RuntimeError(f"Gist 保存失败（{st}）")
    gid = _validate_gist_id(str(r["id"]))
    with _core._lock:
        cfg = _sync_cfg()
        if gid != gist_id:
            cfg["gist_id"] = gid            # 首次推送：记住自动创建的 Gist
        cfg["last_push"] = datetime.now().strftime("%Y-%m-%d %H:%M:%S")
        try:
            _sync_save_cfg(cfg)
        except OSError:
            pass
    return {"gist_id": gid, "html_url": str(r.get("html_url") or "")}


_COMMUNITY_REPO = "Oerian/O-Cleaner"


def community_upload(body: dict | None = None) -> dict:
    """打包本机自定义规则/释义/单位用于社区贡献（脱敏：%USERPROFILE%/用户名，默认跳过 fs_groups）。"""
    from urllib.parse import quote as _url_quote

    b = body or {}
    scope = str(b.get("scope") or "all").strip().lower()
    title = _redact_user_text(str(b.get("title") or "").strip()[:120])
    raw = _core._export_bundle()
    out: dict = {"kind": "ocleaner-custom",
                 "version": getattr(_core, "APP_VERSION", "")}
    if scope in ("all", "overrides"):
        if raw.get("overrides"):
            out["overrides"] = _redact_user_obj(raw["overrides"])
        if bool(b.get("include_fs_groups")) and raw.get("fs_groups"):
            out["fs_groups"] = _redact_user_obj(raw["fs_groups"])
    if scope in ("all", "rules") and raw.get("rules"):
        out["rules"] = _redact_user_obj(raw["rules"])
    if scope in ("all", "units") and raw.get("units"):
        out["units"] = _redact_user_obj(raw["units"])

    n_ov = len(out.get("overrides") or {})
    n_gr = len(out.get("fs_groups") or [])
    n_ru = len(out.get("rules") or [])
    n_un = len(out.get("units") or [])
    total = n_ov + n_gr + n_ru + n_un
    if total == 0:
        raise ValueError("当前所选范围内没有可上传的自定义规则、释义、分组或换算单位")

    json_text = json.dumps(out, ensure_ascii=False, indent=2)
    issue_title = f"[规则贡献] {title or '自定义规则与释义分享'} ({total} 项)"
    summary = (f"- 释义覆盖: {n_ov} 条\n"
               f"- 路径分组: {n_gr} 个\n"
               f"- 固定规则: {n_ru} 条\n"
               f"- 换算单位: {n_un} 个\n")

    token = _sync_token(b)
    if token:
        gist_body = {
            "description": f"O-Cleaner 社区规则贡献: {title or '自定义规则'} ({total} 项)",
            "public": True,
            "files": {"ocleaner-community-rules.json": {"content": json_text}},
        }
        st, r = _gist_request("POST", _GIST_API, token, gist_body)
        if st not in (200, 201) or not r.get("html_url"):
            raise RuntimeError(f"公开 Gist 创建失败（{st}）")
        gist_url = str(r["html_url"])
        fobj = (r.get("files") or {}).get("ocleaner-community-rules.json") or {}
        raw_url = str(fobj.get("raw_url") or gist_url)
        issue_body = (
            f"### 规则说明\n{title or '社区贡献规则包'}\n\n"
            f"### 内容统计\n{summary}\n"
            f"### 公开 Gist 链接\n- Gist: {gist_url}\n- Raw: {raw_url}\n\n"
            "*(由 O-Cleaner 一键上传生成)*\n"
        )
        issue_url = (f"https://github.com/{_COMMUNITY_REPO}/issues/new"
                     f"?labels=rule-contribution&title={_url_quote(issue_title)}"
                     f"&body={_url_quote(issue_body)}")
        return {"ok": True, "mode": "gist", "count": total,
                "gist_url": gist_url, "raw_url": raw_url,
                "issue_url": issue_url, "json_text": json_text}

    def _build_issue_url(block: str) -> str:
        ib = (
            f"### 规则说明\n{title or '社区贡献规则包'}\n\n"
            f"### 内容统计\n{summary}\n"
            f"### 规则数据包 (`ocleaner-custom`)\n{block}\n"
        )
        return (f"https://github.com/{_COMMUNITY_REPO}/issues/new"
                f"?labels=rule-contribution&title={_url_quote(issue_title)}"
                f"&body={_url_quote(ib)}")

    clip_block = "```json\n（规则 JSON 较长，O-Cleaner 已自动复制到剪贴板，请在此处 Ctrl+V 粘贴）\n```"
    clipboard_only = len(json_text) > 4500
    payload_block = clip_block if clipboard_only else f"```json\n{json_text}\n```"
    issue_url = _build_issue_url(payload_block)
    if len(issue_url.encode("utf-8")) > 7000:
        clipboard_only = True
        issue_url = _build_issue_url(clip_block)
    return {"ok": True, "mode": "issue", "count": total,
            "clipboard_only": clipboard_only,
            "issue_url": issue_url, "json_text": json_text}


def _sync_fetch(token: str, gist_id: str) -> dict:
    """取回 Gist 里的同步载荷；远端为空/未建返回 {}。"""
    if not gist_id:
        return {}
    gist_id = _validate_gist_id(gist_id)
    st, r = _gist_request("GET", f"{_GIST_API}/{gist_id}", token)
    if st != 200:
        raise RuntimeError(f"Gist 读取失败（{st}）")
    f = (r.get("files") or {}).get(_GIST_FILE) or {}
    content = str(f.get("content") or "")
    if f.get("truncated") and f.get("raw_url"):
        raw_u = str(f["raw_url"])
        pu = urlparse(raw_u)
        if pu.scheme.lower() != "https" or (pu.hostname or "").lower() != "gist.githubusercontent.com":
            raise RuntimeError("非法的 Gist 原始文件地址")
        req = _core._UrlRequest(raw_u, headers={
            "Authorization": f"Bearer {token}", "User-Agent": "O-Cleaner"})
        with _core._urlopen(req, timeout=30) as resp:
            raw_bytes = resp.read(_MAX_GIST_BYTES + 1)
            if len(raw_bytes) > _MAX_GIST_BYTES:
                raise RuntimeError("远端同步文件超过 16 MB 体积上限")
            content = raw_bytes.decode("utf-8")
    if not content.strip():
        return {}
    try:
        payload = json.loads(content)
    except ValueError:
        raise RuntimeError("远端内容不是有效 JSON —— Gist 可能被手工改坏，"
                           "推一次「双向同步」即可用本机数据重建")
    if not isinstance(payload, dict):
        raise RuntimeError("远端内容格式不对（应为对象）")
    return payload


def _sync_pull(token: str, gist_id: str) -> dict:
    """拉取远端并按 bundle/import 的逐项校验合并进本地（远端并集进本地）。"""
    payload = _sync_fetch(token, gist_id)
    data = payload.get("data") if isinstance(payload, dict) else None
    if not isinstance(data, dict) or not data:
        return {"empty": True, "device": str(payload.get("device") or "")}
    rep = _core._import_bundle(data)
    cfg = _sync_cfg()
    cfg["last_pull"] = datetime.now().strftime("%Y-%m-%d %H:%M:%S")
    cfg["last_pull_device"] = str(payload.get("device") or "")
    _sync_save_cfg(cfg)
    return {"empty": False, "device": str(payload.get("device") or ""), **rep}


def _sync_two_way(token: str) -> dict:
    """双向同步：拉取合并进本地 → 把合并后的全集推回远端。
    结果是两端并集；本地已有的项不会被远端覆盖，远端独有的项进本地。"""
    cfg = _sync_cfg()
    pull_rep = _sync_pull(token, str(cfg.get("gist_id") or ""))
    push_rep = _sync_push(token, str(_sync_cfg().get("gist_id") or ""))
    return {"pull": pull_rep, "push": push_rep}

_AI_DEFAULTS = {
    "enabled": False, "base_url": "", "api_key": "", "model": "",
    "temperature": 0.2, "timeout": 60, "extra_prompt": "",
}


def load_ai_config() -> dict:
    d = _load_json(_core.AI_CONFIG_PATH, {})
    cfg = dict(_AI_DEFAULTS)
    if isinstance(d, dict):
        for k in _AI_DEFAULTS:
            if d.get(k) is not None:
                cfg[k] = d[k]
    # P1-4：落盘的是 DPAPI 密文，读取时透明解密；明文旧值原样返回
    cfg["api_key"] = _dpapi_unprotect(str(cfg.get("api_key") or ""))
    return cfg


def save_ai_config(patch: dict) -> dict:
    cfg = load_ai_config()
    for k in _AI_DEFAULTS:
        if k in patch:
            cfg[k] = patch[k]
    cfg["enabled"] = bool(cfg.get("enabled"))
    try:
        cfg["temperature"] = max(0.0, min(2.0, float(cfg.get("temperature") or 0.2)))
    except (TypeError, ValueError):
        cfg["temperature"] = 0.2
    try:
        cfg["timeout"] = max(5, min(300, int(cfg.get("timeout") or 60)))
    except (TypeError, ValueError):
        cfg["timeout"] = 60
    cfg["api_key"] = _dpapi_protect(str(cfg.get("api_key") or ""))
    _atomic_write(_core.AI_CONFIG_PATH, cfg)
    return cfg


def ai_public_config() -> dict:
    """给前端看的配置：密钥只回传「有没有」和尾 4 位，绝不回传全文。"""
    cfg = load_ai_config()
    key = str(cfg.get("api_key") or "")
    return {
        "enabled": bool(cfg.get("enabled")),
        "base_url": cfg.get("base_url") or "",
        "model": cfg.get("model") or "",
        "temperature": cfg.get("temperature"),
        "timeout": cfg.get("timeout"),
        "has_key": bool(key),
        "key_tail": key[-4:] if len(key) >= 4 else "",
        "ready": bool(cfg.get("enabled") and cfg.get("base_url") and cfg.get("model")),
    }


def ai_list_models() -> dict:
    """拉取接口的可用模型列表（OpenAI 兼容 GET /models）。

    DeepSeek（https://api.deepseek.com/v1）等主流兼容服务都提供该端点；
    Ollama 的 /v1/models 也兼容。识别不到标准结构时如实报错，
    绝不编造模型名 —— 用户仍可在输入框手填。
    """
    cfg = load_ai_config()
    base = str(cfg.get("base_url") or "").strip().rstrip("/")
    if not re.match(r"^https?://", base, re.I):
        return {"ok": False,
                "error": "请先填写接口地址（http:// 或 https:// 开头）再获取模型列表"}
    headers = {"User-Agent": _core.APP_UA}
    if cfg.get("api_key"):
        headers["Authorization"] = f"Bearer {cfg['api_key']}"
    try:
        req = _core._UrlRequest(base + "/models", headers=headers)
        with _core._urlopen(req, timeout=min(30, int(cfg.get("timeout") or 60))) as r:
            data = json.loads(r.read().decode("utf-8", "replace"))
    except Exception as e:
        return {"ok": False, "error": f"获取失败：{e}"}
    ids: list[str] = []
    if isinstance(data, dict):
        for m in (data.get("data") or []):
            if isinstance(m, dict) and m.get("id"):
                ids.append(str(m["id"]))
        if not ids and isinstance(data.get("models"), list):
            # 兼容把模型列表放在 models 字段下的服务
            ids = [str(m.get("name") or m.get("model") or m.get("id") or "")
                   for m in data["models"] if isinstance(m, dict)]
    elif isinstance(data, list):
        ids = [str(m) for m in data if isinstance(m, str)]
    ids = sorted(set(i for i in ids if i))
    if not ids:
        return {"ok": False,
                "error": "接口没有返回可识别的模型列表（不是 OpenAI 兼容的 /models？），仍可手动填写模型名"}
    return {"ok": True, "models": ids}


_APP_REPO = "Oerian/O-Cleaner"


def _version_tuple(v: str) -> tuple[int, ...] | None:
    """把 "2.6" / "v2.7.1" 之类的版本串解析成可比较的整数元组；解析不出返回 None。"""
    parts = re.findall(r"\d+", str(v))
    return tuple(int(p) for p in parts) if parts else None


def app_update_check() -> dict:
    """从 GitHub Releases 读取最新版本并与 _core.APP_VERSION 比较。

    只读不改：是否下载、是否升级永远由用户自己点；网络不可达时如实报错，
    绝不静默当作「已是最新」。版本比较按数字逐段比，无法解析时如实说明。
    """
    url = f"https://api.github.com/repos/{_APP_REPO}/releases/latest"
    try:
        req = _core._UrlRequest(url, headers={"User-Agent": _core.APP_UA})
        with _core._urlopen(req, timeout=10) as r:
            data = json.loads(r.read().decode("utf-8", "replace"))
    except Exception as e:
        return {"ok": False, "current": _core.APP_VERSION,
                "error": f"无法连接 GitHub（{e}）；也可以直接到仓库 Releases 页查看"}
    tag = str(data.get("tag_name") or "").lstrip("vV")
    latest = _version_tuple(tag)
    cur = _version_tuple(_core.APP_VERSION)
    assets = [a for a in (data.get("assets") or []) if isinstance(a, dict)]
    download = next((a.get("browser_download_url") for a in assets
                     if str(a.get("name") or "").lower().endswith(".zip")), "")
    return {"ok": True, "current": _core.APP_VERSION, "latest": tag or None,
            "newer": bool(latest and cur and latest > cur),
            "parse_note": None if (latest and cur) else "版本号无法解析，请自行到发布页核对",
            "name": data.get("name") or "",
            "url": data.get("html_url") or "",
            "download": download,
            "published": (data.get("published_at") or "")[:10]}


def _detect_local_env() -> tuple[set[str], list[str]]:
    """轻量探测本机已安装的软件/平台特征（免全盘游戏扫描），用于社区资源包自动匹配推荐。"""
    import os
    tags: set[str] = {"windows"}
    labels: list[str] = ["Windows"]
    try:
        has_games = False
        pf86 = os.environ.get("ProgramFiles(x86)") or r"C:\Program Files (x86)"
        pf = os.environ.get("ProgramFiles") or r"C:\Program Files"
        pd = os.environ.get("PROGRAMDATA") or r"C:\ProgramData"
        for gp in (
            os.path.join(pf86, "Steam", "steamapps"),
            os.path.join(pf, "Epic Games"),
            os.path.join(pd, "Epic", "EpicGamesLauncher", "Data", "Manifests"),
            r"C:\GOG Games",
            os.path.join(pf86, "GOG Galaxy", "Games"),
        ):
            if os.path.isdir(gp):
                has_games = True
                break
        if not has_games and _core.IS_WINDOWS:
            import winreg
            for hive, sub in (
                (winreg.HKEY_CURRENT_USER, r"Software\Valve\Steam"),
                (winreg.HKEY_LOCAL_MACHINE, r"SOFTWARE\WOW6432Node\GOG.com\Games"),
            ):
                try:
                    with winreg.OpenKey(hive, sub):
                        has_games = True
                        break
                except OSError:
                    continue
        if has_games:
            tags.add("games")
            labels.append("游戏平台")
    except Exception:
        pass
    la = os.environ.get("LOCALAPPDATA", "")
    ad = os.environ.get("APPDATA", "")
    app_probes = (
        ("WeChat", os.path.join(ad, "Tencent", "WeChat")),
        ("VSCode", os.path.join(la, "Programs", "Microsoft VS Code")),
        ("JetBrains", os.path.join(la, "JetBrains")),
        ("Docker", os.path.join(la, "Docker")),
        ("npm", os.path.join(ad, "npm-cache")),
    )
    if any(p and os.path.exists(p) for _, p in app_probes):
        tags.add("apps")
        labels.append("常用/开发应用")
    return tags, labels


def packs_catalog() -> dict:
    """拉取社区资源包目录并按本机环境自动标注推荐度。"""
    env_tags, env_labels = _detect_local_env()
    remote = str(_core.load_packs_state().get("remote") or _core.DEFAULT_PACKS_REMOTE).rstrip("/")
    idx_data, _fetch_err = _core.fetch_json(remote + "/index.json", timeout=8)
    source = "remote"
    if not isinstance(idx_data, dict):
        source = "local"
        try:
            idx_data = json.loads((_core.BASE_DIR / "packs" / "index.json").read_text(encoding="utf-8"))
        except Exception:
            idx_data = {"packs": []}

    installed = {p["id"]: p for p in (_core.load_packs(use_cache=False).get("packs") or [])}
    rules_map = {
        "windows-system": ("windows", "本机为 Windows 系统，补全系统目录说明"),
        "explanations": ("windows", "补充常见系统与软件目录释义"),
        "apps-common": ("apps", "本机检测到常用/开发应用"),
        "games-platform": ("games", "本机检测到 Steam/Epic/GOG 游戏平台"),
        "games-titles": ("games", "本机检测到游戏库，补充游戏中文名与说明"),
    }
    items = []
    for entry in (idx_data or {}).get("packs") or []:
        if isinstance(entry, str):
            fname = entry.strip()
            ver = ""
        elif isinstance(entry, dict):
            fname = str(entry.get("file") or "").strip()
            ver = str(entry.get("version") or "")
        else:
            continue
        if not fname:
            continue
        pid = fname[:-5] if fname.endswith(".json") else fname
        cur = installed.get(pid)
        tag, reason = rules_map.get(pid, ("", ""))
        rec = bool(tag and tag in env_tags)
        items.append({
            "id": pid,
            "file": fname,
            "version": ver,
            "installed": cur is not None,
            "enabled": bool(cur and cur.get("enabled")),
            "recommended": rec,
            "reason": reason if rec else "",
        })
    items.sort(key=lambda x: (not x["recommended"], x["installed"], x["id"]))
    return {"ok": True, "source": source, "env": env_labels, "items": items}


def app_self_update() -> dict:
    """从 GitHub Releases 下载最新版并校验 SHA256SUMS.txt，保留 data/ 与 config/ 覆盖代码文件。"""
    import hashlib
    import io
    import os
    import stat as _stat
    import zipfile
    from pathlib import Path
    from urllib.parse import urlsplit

    with _core.try_op_lock() as locked:
        if not locked:
            return {"ok": False, "error": "已有清理或维护任务在执行，请等待完成后再升级"}
        return _app_self_update_locked()


def _app_self_update_locked() -> dict:
    import hashlib
    import io
    import os
    import stat as _stat
    import zipfile
    from pathlib import Path
    from urllib.parse import urlsplit
    if True:
        url = f"https://api.github.com/repos/{_APP_REPO}/releases/latest"
        try:
            req = _core._UrlRequest(url, headers={"User-Agent": _core.APP_UA})
            with _core._urlopen(req, timeout=15) as r:
                rel = json.loads(r.read().decode("utf-8", "replace"))
        except Exception as exc:
            return {"ok": False, "error": f"获取发布清单失败：{exc}"}

        tag = str(rel.get("tag_name") or "").strip()
        latest = _version_tuple(tag.lstrip("vV"))
        cur = _version_tuple(_core.APP_VERSION)
        if not (latest and cur and latest > cur):
            return {"ok": False, "error": "当前已是最新版本，无需升级"}

        def _is_gh_asset(u: str) -> bool:
            sp = urlsplit(str(u or "").strip())
            host = (sp.hostname or "").lower()
            return sp.scheme.lower() == "https" and (
                host == "github.com" or host.endswith(".githubusercontent.com"))

        assets = {str(a.get("name") or ""): str(a.get("browser_download_url") or "")
                  for a in (rel.get("assets") or []) if isinstance(a, dict)}
        is_embed = (_core.BASE_DIR / "python").is_dir()
        target_name = next((n for n in assets if is_embed and n.endswith("-win64-embed.zip")), "")
        if not target_name:
            target_name = next((n for n in assets if n.endswith(".zip") and "embed" not in n), "")
        if not target_name or not assets.get(target_name) or not _is_gh_asset(assets[target_name]):
            return {"ok": False, "error": "未找到匹配的官方发布压缩包"}

        sums_url = assets.get("SHA256SUMS.txt")
        if not sums_url or not _is_gh_asset(sums_url):
            return {"ok": False, "error": "发布页缺少官方 SHA256SUMS.txt 校验文件，已中止升级"}
        max_zip = 128 * 1024 * 1024
        try:
            req_s = _core._UrlRequest(sums_url, headers={"User-Agent": _core.APP_UA})
            with _core._urlopen(req_s, timeout=15) as rs:
                sums_txt = rs.read(256 * 1024).decode("utf-8", "replace")
            expected_hash = ""
            for line in sums_txt.splitlines():
                parts = line.strip().split()
                if len(parts) >= 2 and parts[-1].lstrip("*") == target_name:
                    expected_hash = parts[0].lower()
                    break
            if not re.fullmatch(r"[0-9a-f]{64}", expected_hash):
                return {"ok": False, "error": f"SHA256SUMS.txt 中未找到有效的 {target_name} 校验值"}
            req_z = _core._UrlRequest(assets[target_name], headers={"User-Agent": _core.APP_UA})
            with _core._urlopen(req_z, timeout=120) as rz:
                zip_bytes = rz.read(max_zip + 1)
            if len(zip_bytes) > max_zip:
                return {"ok": False, "error": "升级包体积超过 128 MB 上限，已中止"}
        except Exception as exc:
            return {"ok": False, "error": f"下载升级包失败：{exc}"}

        actual_hash = hashlib.sha256(zip_bytes).hexdigest().lower()
        if actual_hash != expected_hash:
            return {"ok": False, "error": f"SHA-256 校验失败（预期 {expected_hash[:12]}，实际 {actual_hash[:12]}）"}

        exact_files = {"O-Cleaner/app.py", "O-Cleaner/ps_scripts.py",
                       "O-Cleaner/README.md", "O-Cleaner/CHANGELOG.md"}
        dir_prefixes = ("O-Cleaner/ocleaner/", "O-Cleaner/web/", "O-Cleaner/packs/")
        base_resolved = _core.BASE_DIR.resolve()
        staged: list[tuple[Path, bytes]] = []
        try:
            with zipfile.ZipFile(io.BytesIO(zip_bytes), "r") as zf:
                for zi in zf.infolist():
                    if zi.is_dir() or _stat.S_ISLNK((zi.external_attr or 0) >> 16):
                        continue
                    name = zi.filename.replace("\\", "/")
                    if ":" in name:
                        continue
                    if not (name in exact_files or any(name.startswith(p) for p in dir_prefixes)):
                        continue
                    rel_path = name[len("O-Cleaner/"):]
                    parts = rel_path.split("/")
                    if any(p in ("", ".", "..") for p in parts):
                        continue
                    dst = (base_resolved / rel_path).resolve()
                    try:
                        in_base = dst.is_relative_to(base_resolved)
                    except AttributeError:
                        in_base = os.path.commonpath([str(base_resolved), str(dst)]) == str(base_resolved)
                    if not in_base:
                        continue
                    staged.append((dst, zf.read(zi.filename)))
        except (zipfile.BadZipFile, OSError) as exc:
            return {"ok": False, "error": f"解析升级包失败：{exc}"}

        if not staged:
            return {"ok": False, "error": "升级包内未包含可更新的程序文件"}

        updated = 0
        rolled_backups: list[tuple[Path, Path | None]] = []
        tmp_files: list[Path] = []
        try:
            # 阶段 1：先将全部新文件写到同目录 .upd，确保磁盘空间充足且无写入错误
            staged_tmps: list[tuple[Path, Path]] = []
            for dst, content in staged:
                dst.parent.mkdir(parents=True, exist_ok=True)
                tmp = dst.with_name(f".{dst.name}.{os.getpid()}.upd")
                tmp.write_bytes(content)
                tmp_files.append(tmp)
                staged_tmps.append((dst, tmp))
            # 阶段 2：逐个备份旧文件再替换；任一失败则逆序回滚，防程序半新半旧撕裂
            for dst, tmp in staged_tmps:
                bak = dst.with_name(f".{dst.name}.{os.getpid()}.bak") if dst.exists() else None
                if bak is not None:
                    bak.unlink(missing_ok=True)
                    try:
                        os.rename(dst, bak)
                    except OSError:
                        # 已加载 DLL 改名失败时回落尝试 .old
                        bak = dst.with_name(f"{dst.name}.old")
                        bak.unlink(missing_ok=True)
                        os.rename(dst, bak)
                os.replace(tmp, dst)
                rolled_backups.append((dst, bak))
                updated += 1
        except OSError as exc:
            for dst_r, bak_r in reversed(rolled_backups):
                try:
                    if bak_r is not None and bak_r.exists():
                        os.replace(bak_r, dst_r)
                    else:
                        dst_r.unlink(missing_ok=True)
                except OSError:
                    pass
            return {"ok": False, "error": f"写入更新文件失败并已回滚：{exc}"}
        finally:
            for tf in tmp_files:
                try:
                    tf.unlink(missing_ok=True)
                except OSError:
                    pass
            for _dst_r, bak_r in rolled_backups:
                if bak_r is not None and bak_r.suffix == ".bak":
                    try:
                        bak_r.unlink(missing_ok=True)
                    except OSError:
                        pass
        return {"ok": True, "version": tag or None, "updated_files": updated, "need_restart": True}

def ai_chat(messages: list[dict], timeout: int | None = None) -> tuple[bool, str]:
    """调用用户自己的 Chat Completions 接口。返回 (成功, 文本或错误)。"""
    cfg = load_ai_config()
    if not cfg.get("enabled"):
        return False, "AI 未启用：在右侧「AI 助手」面板填好接口并勾选「启用」"
    base = str(cfg.get("base_url") or "").strip().rstrip("/")
    if not re.match(r"^https?://", base, re.I):
        return False, "接口地址必须以 http:// 或 https:// 开头"
    if not str(cfg.get("model") or "").strip():
        return False, "未填写模型名"
    body = json.dumps({
        "model": cfg["model"], "messages": messages,
        "temperature": float(0.2 if cfg.get("temperature") is None else cfg.get("temperature")), "stream": False,
    }, ensure_ascii=False).encode("utf-8")
    headers = {"Content-Type": "application/json",
               "User-Agent": _core.APP_UA}
    if cfg.get("api_key"):
        headers["Authorization"] = f"Bearer {cfg['api_key']}"
    try:
        req = _core._UrlRequest(base + "/chat/completions", data=body,
                          method="POST", headers=headers)
        with _core._urlopen(req, timeout=timeout or int(cfg.get("timeout") or 60)) as r:
            data = json.loads(_read_resp_limited(r, 16 * 1024 * 1024).decode("utf-8", "replace"))
    except Exception as e:
        return False, f"调用失败：{e}"
    try:
        return True, str(data["choices"][0]["message"]["content"])
    except Exception:
        return False, "接口返回的结构不是 Chat Completions：" + str(data)[:200]


def ai_test() -> dict:
    ok, txt = ai_chat([{"role": "user",
                        "content": "只回复两个字：可用"}], timeout=30)
    return {"ok": ok, "reply": txt if ok else "", "error": "" if ok else txt,
            "config": ai_public_config()}


AI_EXPLAIN_SYS = (
    "你是磁盘清理工具里的说明撰写者。用户会给你一个磁盘上的目录或文件，"
    "以及本工具已有的识别结果。请用简体中文给出简洁、准确、不夸大的说明，"
    "分成四段，每段一行，以「是什么：」「能否重建：」「删除影响：」「建议保留的情况：」开头。"
    "不要用感叹号，不要用「彻底」「永久」「务必」这类词，不要编造你不知道的事实；"
    "不确定就写「不确定」。全文不超过 200 字。"
)


def _ai_cache_key(path: str, name: str) -> str:
    return (path or name or "").strip().lower()


def _ai_cache_load() -> dict:
    data = _core._load_json(_core.AI_CACHE_PATH, {}, use_cache=False)
    return data if isinstance(data, dict) else {}


def _ai_cache_save(cache: dict) -> None:
    if len(cache) > 500:
        # 保留最近写入的 500 条
        items = sorted(cache.items(), key=lambda kv: float((kv[1] or {}).get("ts") or 0))
        cache = dict(items[-500:])
    _core._atomic_write(_core.AI_CACHE_PATH, cache)


def ai_explain(payload: dict) -> dict:
    name = str(payload.get("name") or "").strip()
    path = str(payload.get("path") or "").strip()
    if not name and not path:
        return {"ok": False, "error": "缺少 name 或 path"}
    key = _ai_cache_key(path, name)
    cache = _ai_cache_load()
    if not payload.get("force") and key in cache and isinstance(cache[key], dict):
        cached_text = str(cache[key].get("text") or "")
        if cached_text:
            return {"ok": True, "text": cached_text, "cached": True}
    kind = str(payload.get("kind") or "dir")
    info = payload.get("info") if isinstance(payload.get("info"), dict) else {}
    local = "\n".join([
        f"名称：{name}", f"完整路径：{path}",
        f"类型：{'目录' if kind == 'dir' else '文件'}",
        f"占用：{payload.get('size_h') or '未知'}",
        f"本工具的内置识别：{info.get('title') or '未识别'}"
        f"（分类 {info.get('category') or '未知'}）",
        f"内置说明：{info.get('what') or '无'}",
    ])
    msgs = [{"role": "system", "content": AI_EXPLAIN_SYS},
            {"role": "user", "content": local}]
    ok, txt = ai_chat(msgs)
    if ok and txt:
        cache[key] = {"text": txt, "name": name, "path": path, "ts": _core.time.time()}
        _ai_cache_save(cache)
    return {"ok": ok, "text": txt if ok else "", "error": "" if ok else txt, "cached": False}


AI_BATCH_SYS = (
    "你是磁盘清理工具里的批量目录/文件识别助手。用户会给你一组未识别的路径列表。"
    "请只输出一个 JSON 对象，格式为："
    '{"items":[{"key":"原样返回输入中的 path 或 name","title":"简短中文名称(<=12字)",'
    '"category":"缓存/日志/软件本体/游戏/媒体/下载/系统/未知","what":"一句话说明它是什么",'
    '"rebuild":"能否重建(可重建/不可重建/不确定)","cleanable":false,'
    '"advice":"一句话清理或保留建议"}]}'
    "。不确定时 cleanable 一律为 false，不要编造事实，不要输出 JSON 以外的文字。"
)


def ai_explain_batch(payload: dict) -> dict:
    raw_items = _core._as_list(payload.get("items"))
    items = [it for it in raw_items if isinstance(it, dict) and (it.get("path") or it.get("name"))][:25]
    if not items:
        return {"ok": False, "error": "没有需要识别的未识别项"}
    cache = _ai_cache_load()
    results: dict[str, dict] = {}
    todo: list[dict] = []
    from_cache = 0
    for it in items:
        p = str(it.get("path") or "").strip()
        n = str(it.get("name") or "").strip()
        k = _ai_cache_key(p, n)
        if not payload.get("force") and k in cache and isinstance(cache[k], dict) and cache[k].get("batch"):
            results[p or n] = dict(cache[k]["batch"])
            from_cache += 1
        else:
            todo.append({"key": p or n, "name": n, "path": p,
                         "kind": str(it.get("kind") or "dir"),
                         "size_h": str(it.get("size_h") or "")})
    fetched = 0
    if todo:
        lines = [f"- key={t['key']} | name={t['name']} | {t['kind']} | {t['size_h']}" for t in todo]
        ok, txt = ai_chat([
            {"role": "system", "content": AI_BATCH_SYS},
            {"role": "user", "content": "请识别以下未识别项：\n" + "\n".join(lines)},
        ])
        if not ok:
            if results:
                return {"ok": True, "results": results, "from_cache": from_cache,
                        "fetched": 0, "warn": txt}
            return {"ok": False, "error": txt}
        parsed = _extract_json(txt)
        if not isinstance(parsed, dict):
            return {"ok": False, "error": "模型没有返回可解析的 JSON", "raw": txt[:400]}
        valid_keys = {t["key"] for t in todo}
        now = _core.time.time()
        for row in _core._as_list(parsed.get("items")):
            if not isinstance(row, dict):
                continue
            rk = str(row.get("key") or "").strip()
            if rk not in valid_keys:
                continue
            entry = {
                "title": str(row.get("title") or rk)[:40],
                "category": str(row.get("category") or "未知")[:20],
                "what": str(row.get("what") or "")[:200],
                "rebuild": str(row.get("rebuild") or "不确定")[:20],
                "cleanable": row.get("cleanable") is True,
                "advice": str(row.get("advice") or "")[:200],
                "source": "ai",
            }
            results[rk] = entry
            ck = _ai_cache_key(rk, rk)
            prev = cache.get(ck) if isinstance(cache.get(ck), dict) else {}
            prev["batch"] = entry
            prev["ts"] = now
            cache[ck] = prev
            fetched += 1
        if fetched:
            _ai_cache_save(cache)
    return {"ok": True, "results": results, "from_cache": from_cache, "fetched": fetched}


AI_PLAN_SYS = (
    "你是磁盘清理工具的方案助手。用户会给你一个清理目标和一份候选清单，"
    "清单里的每一项都已经由本工具的规则判定为「可清理」。"
    "你只能从清单里挑选，不得添加清单以外的任何路径或文件。"
    "请只输出一个 JSON 对象，不要输出任何其它文字，格式为："
    '{"summary":"一到两句话的说明","picks":[{"id":"清单里的 id","reason":"为什么选它"}]}'
    "。如果清单为空，picks 就返回空数组，summary 说明原因。"
)


def ai_plan(payload: dict) -> dict:
    request = str(payload.get("request") or "").strip()
    if not request:
        return {"ok": False, "error": "请先描述你的清理目标"}
    raw = payload.get("candidates")
    cands = [c for c in _core._as_list(raw) if isinstance(c, dict) and c.get("id")]
    # 只把「内置判定可清理」的项交给模型，从源头上杜绝模型建议删不该删的东西
    cands = [c for c in cands if c.get("cleanable") is True][:120]
    lines = [f"- id={c['id']} | {c.get('label') or ''} | {c.get('size_h') or ''}"
             f" | {c.get('category') or ''} | 路径 {c.get('path') or ''}"
             for c in cands]
    msg = (f"清理目标：{request}\n\n候选清单（{len(cands)} 项）：\n"
           + ("\n".join(lines) if lines else "（空）"))
    ok, txt = ai_chat([{"role": "system", "content": AI_PLAN_SYS},
                       {"role": "user", "content": msg}])
    if not ok:
        return {"ok": False, "error": txt}
    parsed = _extract_json(txt)
    if not isinstance(parsed, dict):
        return {"ok": False, "error": "模型没有返回可解析的 JSON",
                "raw": txt[:500]}
    known = {c["id"]: c for c in cands}
    picks, dropped = [], []
    for p in _core._as_list(parsed.get("picks")):
        if not isinstance(p, dict):
            continue
        pid = str(p.get("id") or "")
        if pid in known:
            picks.append({"id": pid, "reason": str((p or {}).get("reason") or ""),
                          "label": known[pid].get("label") or pid,
                          "size_h": known[pid].get("size_h") or ""})
        elif pid:
            dropped.append(pid)      # 模型编了清单外的 id：丢掉并如实回报
    return {"ok": True, "summary": str(parsed.get("summary") or ""),
            "picks": picks, "dropped": dropped, "candidate_count": len(cands),
            "raw": txt[:2000] if not picks else ""}


def _extract_json(text: str):
    """从模型回复里抠出第一个 JSON 对象。模型常把 JSON 包在 ```json 里。"""
    s = str(text or "").strip()
    if "```" in s:
        parts = s.split("```")
        for seg in parts:
            seg = seg.strip()
            if seg.lower().startswith("json"):
                seg = seg[4:].strip()
            if seg.startswith("{") or seg.startswith("["):
                s = seg
                break
    for op, cl in (("{", "}"), ("[", "]")):
        i, j = s.find(op), s.rfind(cl)
        if i >= 0 and j > i:
            try:
                return json.loads(s[i:j + 1])
            except Exception:
                continue
    try:
        return json.loads(s)
    except Exception:
        return None
