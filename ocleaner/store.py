# -*- coding: utf-8 -*-
"""配置存取基础设施（P2-1 域拆分批次 B，从 core.py 迁出）。

原子写（_atomic_write）、带 mtime 缓存的 JSON 读取（_load_json）、
进程内可重入锁（_lock）与跨进程文件锁（_cross_process_lock）。
core.py 通过 re-import 取得同一份对象 —— 字典/锁按**对象共享**，
跨模块读写一致；core 内不存在对这些名字的重绑定（已核查）。

对 core 的反向依赖（RUNTIME_DIR / IS_WINDOWS）走 `_core` 惰性引用：
core 在自身初始化早期 import 本模块，本模块在**调用期**才访问 core
属性（此时 core 已全量初始化），且 monkeypatch（core.X = stub）
对 store 内调用点可见。
"""

from __future__ import annotations  # S-01: 3.8/3.9 下 PEP 585/604 注解求值会崩
import copy
import io
import json
import os
import re
import shutil
import threading
import time
import uuid
import zipfile
from contextlib import contextmanager
from datetime import datetime
from pathlib import Path

import ocleaner.core as _core

_cache: dict = {}
_lock = threading.RLock()
# 可重入锁：HTTP 路由层（2026-11-05 P2-3）把 config 读-改-写整段
# 包进 _lock，路由体内嵌套调用的 append_history 等也拿同一把锁 ——
# threading.Lock 不可重入会当场死锁，必须用 RLock。


@contextmanager
def _cross_process_lock(name: str, timeout: float = 3.0):
    """跨进程互斥（同一份数据被两个实例同时改写时用）。

    为什么需要：`_lock` 只在**本进程**内有效。用户双开两个实例（各自端口）
    时，两边的 append_history 都是「读 history.json → 改 → 写回」，
    交错执行就会丢记录 —— 而且丢的是清理凭据，事后无法追溯删了什么。

    Windows 用 msvcrt 的字节区间锁，其他平台用 fcntl.flock。锁文件常驻
    数据目录（只创建不删除，避免触发本项目的安全删除钩子）。

    未获取锁时返回 False，定时清理等排他任务必须退出。历史记录允许降级：宁可极小概率丢一条历史，也不能因为别人
    持锁就把用户的清理卡死。
    """
    path = _core.RUNTIME_DIR / f".oc-{name}.lock"
    fh = None
    locked = False
    try:
        try:
            _core.RUNTIME_DIR.mkdir(parents=True, exist_ok=True)
            fh = open(path, "a+b")
        except OSError:
            yield False    # 连锁文件都建不了（只读目录）：降级为无锁
            return
        deadline = time.time() + timeout
        while True:
            try:
                if _core.IS_WINDOWS:
                    import msvcrt
                    fh.seek(0)
                    msvcrt.locking(fh.fileno(), msvcrt.LK_NBLCK, 1)
                else:
                    import fcntl
                    fcntl.flock(fh.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
                locked = True
                break
            except OSError:
                if time.time() >= deadline:
                    break
                time.sleep(0.02)
        yield locked
    finally:
        if fh is not None:
            if locked:
                try:
                    if _core.IS_WINDOWS:
                        import msvcrt
                        fh.seek(0)
                        msvcrt.locking(fh.fileno(), msvcrt.LK_UNLCK, 1)
                    else:
                        import fcntl
                        fcntl.flock(fh.fileno(), fcntl.LOCK_UN)
                except OSError:
                    pass
            try:
                fh.close()
            except OSError:
                pass


_CACHE_MAX = 128


def _load_json(path: Path, default, use_cache: bool = True):
    """读 JSON。utf-8-sig 容错记事本保存的 BOM；带线程安全的深拷贝 mtime 缓存。"""
    key = str(path)
    try:
        mtime = path.stat().st_mtime
    except OSError:
        return copy.deepcopy(default)
    if use_cache:
        with _lock:
            hit = _cache.get(key)
            if hit is not None and hit[1] == mtime:
                return copy.deepcopy(hit[0])
    try:
        with open(path, "r", encoding="utf-8-sig") as fh:
            data = json.load(fh)
    except Exception:
        return copy.deepcopy(default)
    if use_cache:
        with _lock:
            if len(_cache) >= _CACHE_MAX and key not in _cache:
                _cache.pop(next(iter(_cache)), None)
            _cache[key] = (copy.deepcopy(data), mtime)
    return data


def _atomic_write(path: Path, data) -> None:
    """原子写 JSON：先写临时文件、落盘 flush/fsync 再 os.replace 并清缓存。"""
    tmp = path.with_name(
        f"{path.name}.{os.getpid()}.{threading.get_ident()}."
        f"{uuid.uuid4().hex[:8]}.tmp")
    try:
        try:
            path.parent.mkdir(parents=True, exist_ok=True)
        except OSError:
            pass
        with open(tmp, "w", encoding="utf-8") as fh:
            json.dump(data, fh, ensure_ascii=False, indent=2)
            fh.flush()
            try:
                os.fsync(fh.fileno())
            except OSError:
                pass
        last: Exception | None = None
        for attempt in range(4):
            try:
                os.replace(tmp, path)
                with _lock:
                    _cache.pop(str(path), None)
                return
            except PermissionError as exc:   # WinError 5 / 32：被短暂占用
                last = exc
                time.sleep(0.02 * (attempt + 1))
        raise last if last else RuntimeError("os.replace 失败")
    finally:
        # 成功时 tmp 已被 replace 掉；失败时清理残留，避免在仓库里堆垃圾
        # （本项目的安全删除钩子会把这类残留当删除目标拦下，见 HANDOFF）
        try:
            if tmp.exists():
                tmp.unlink()
        except OSError:
            pass
        except SystemExit:
            pass


_UNIT_MULT = {"b": 1, "kb": 1024, "mb": 1024 ** 2,
              "gb": 1024 ** 3, "tb": 1024 ** 4}


def _bundle_unit_bytes(u: dict) -> int | None:
    """导入单位时算出字节数：接受 bytes_per_unit 或 size:{value,unit}。"""
    bpu = u.get("bytes_per_unit")
    if bpu is not None:
        try:
            bpu = float(bpu)
        except (TypeError, ValueError):
            return None
        if bpu > 0 and bpu != float("inf"):
            return int(bpu)
        return None
    size = u.get("size")
    if isinstance(size, dict):
        try:
            import math
            val = float(size.get("value"))
            mult = _UNIT_MULT.get(str(size.get("unit") or "").lower())
            if math.isfinite(val) and val > 0 and mult:
                return int(val * mult)
        except (TypeError, ValueError, OverflowError):
            return None
    return None


def _export_bundle() -> dict:
    """把本机可迁移的自定义项汇成一个 JSON（bundle/import 的逆操作）。"""
    cfg = _core.load_convert()
    units = [{
        "id": u.get("id"), "label": u.get("label"),
        "plural": u.get("plural") or u.get("label"),
        "bytes_per_unit": u.get("bytes_per_unit"),
        "note": u.get("note", ""), "category": u.get("category", "自定义"),
    } for u in cfg.get("units", []) if isinstance(u, dict)]
    return {
        "kind": "ocleaner-custom",
        "version": 1,
        "exported": datetime.now().strftime("%Y-%m-%d %H:%M:%S"),
        "units": units,
        "overrides": _core.load_overrides().get("targets", {}),
        "rules": _core.load_custom_rules(),
        "fs_groups": _core.load_fs_groups(),
    }


def _import_bundle(body: dict) -> dict:
    """自定义数据包导入的落盘逻辑（供路由与云同步共用）：逐项校验并合并进本地文件。"""
    if str((body or {}).get("kind") or "") != "ocleaner-custom":
        raise ValueError("这不是 O-Cleaner 自定义数据包"
                         "（kind 应为 ocleaner-custom）")
    with _lock:
        return _import_bundle_locked(body)


def _import_bundle_locked(body: dict) -> dict:
    rep = {"units_added": 0, "units_updated": 0, "units_skipped": [],
           "overrides_applied": 0, "overrides_skipped": [],
           "rules_added": 0, "rules_updated": 0, "rules_skipped": [],
           "groups_added": 0, "groups_updated": 0}

    cfg = _core.load_convert()
    units = list(cfg.get("units", []))
    by_id = {str(u.get("id") or ""): u for u in units}
    by_label = {str(u.get("label") or ""): u for u in units}
    for i, u in enumerate(body.get("units") or []):
        if not isinstance(u, dict):
            continue
        label = str(u.get("label") or "").strip()
        nbytes = _bundle_unit_bytes(u)
        if not label:
            rep["units_skipped"].append(f"units[{i}] 缺名称")
            continue
        if nbytes is None:
            rep["units_skipped"].append(
                f"「{label}」缺有效大小（bytes_per_unit 或 size.value/unit）")
            continue
        uid = str(u.get("id") or "").strip()
        entry = {"label": label,
                 "plural": str(u.get("plural") or label).strip() or label,
                 "bytes_per_unit": nbytes,
                 "note": str(u.get("note") or "").strip(),
                 "category": str(u.get("category") or "自定义").strip()}
        if uid and uid in by_id:
            by_id[uid].update(entry)
            rep["units_updated"] += 1
        elif label in by_label:
            rep["units_skipped"].append(f"「{label}」已有同名单位")
        else:
            uid = uid or f"u{int(time.time() * 1000) % 10 ** 10}{i}"
            entry["id"] = uid
            units.append(entry)
            by_id[uid] = entry
            by_label[label] = entry
            rep["units_added"] += 1
    cfg["units"] = units
    _atomic_write(_core.CONVERT_PATH, cfg)
    _cache.pop(str(_core.CONVERT_PATH), None)

    data = _core.load_overrides()
    for k, v in (body.get("overrides") or {}).items():
        k = str(k).strip()
        _is_path_key = bool(re.match(r"^[a-zA-Z]:\\", k)) and len(k) <= 500
        if (not k or len(k) > (500 if _is_path_key else 200)
                or "/" in k or ("\\" in k and not _is_path_key)):
            rep["overrides_skipped"].append(f"「{k[:60]}」键不合法")
            continue
        entry = None
        if isinstance(v, dict):
            entry = {}
            for f in ("what", "rebuild", "impact", "keep_if"):
                t = v.get(f)
                if isinstance(t, str) and t.strip():
                    if len(t) > 2000:
                        entry = None
                        break
                    entry[f] = t.strip()
            for f in ("label", "note"):
                t = v.get(f)
                if isinstance(t, str) and t.strip() and len(t) <= 200:
                    entry[f] = t.strip()
            if isinstance(v.get("cleanable"), bool):
                entry["cleanable"] = v["cleanable"]
            if isinstance(v.get("excluded"), bool):
                entry["excluded"] = v["excluded"]
            if isinstance(v.get("pin"), bool):
                entry["pin"] = v["pin"]
            if v.get("label_kind") in ("clean", "unk", "keep"):
                entry["label_kind"] = v["label_kind"]
            if isinstance(v.get("color"), str) and re.fullmatch(r"#[0-9a-fA-F]{6}", v["color"]):
                entry["color"] = v["color"].lower()
            if not entry:
                entry = None
        if entry is None:
            rep["overrides_skipped"].append(f"「{k}」没有可用的字段")
            continue
        if _is_path_key:
            k = os.path.normpath(k).lower()
        data["targets"][k] = entry
        rep["overrides_applied"] += 1
    _core.save_overrides(data)

    rules = _core.load_custom_rules()
    valid_cache: dict = {}
    for i, r0 in enumerate(body.get("rules") or []):
        if not isinstance(r0, dict):
            continue
        name = str(r0.get("name") or "").strip()
        ids = [str(x).strip() for x in (r0.get("ids") or []) if str(x).strip()]
        drive = (str(r0.get("drive") or "C")).rstrip(":").upper() or "C"
        if not name:
            rep["rules_skipped"].append(f"rules[{i}] 缺规则名")
            continue
        if not ids:
            rep["rules_skipped"].append(f"「{name}」没有勾选任何清理项")
            continue
        if drive not in valid_cache:
            valid_cache[drive] = {t["id"]
                                  for t in _core.build_targets(drive, None)}
        bad = [x for x in ids if x not in valid_cache[drive]]
        if bad:
            rep["rules_skipped"].append(
                f"「{name}」含 {len(bad)} 个当前不存在的清理项"
                f"（如 {bad[0]}）")
            continue
        existing = next((r for r in rules if r["name"] == name), None)
        if existing:
            existing["ids"] = ids
            existing["drive"] = drive
            existing["auto"] = bool(r0.get("auto"))
            rep["rules_updated"] += 1
        else:
            rules.append({
                "id": f"rule-{int(time.time() * 1000) % 10 ** 10}{i}",
                "name": name, "ids": ids, "drive": drive,
                "auto": bool(r0.get("auto")),
                "created": datetime.now().strftime("%Y-%m-%d %H:%M:%S"),
            })
            rep["rules_added"] += 1
    _core.save_custom_rules(rules)

    if isinstance(body.get("fs_groups"), list):
        groups = _core.load_fs_groups()
        by_gname = {str(g.get("name") or ""): g for g in groups if isinstance(g, dict)}
        for g0 in body.get("fs_groups") or []:
            if not isinstance(g0, dict):
                continue
            gname = str(g0.get("name") or "").strip()[:60]
            raw_paths = g0.get("paths")
            if not isinstance(raw_paths, list):
                continue
            gpaths = [str(x).replace("/", "\\").rstrip("\\").strip().lower()
                      for x in raw_paths if str(x).strip()]
            if not gname or not gpaths:
                continue
            if gname in by_gname:
                merged = list(dict.fromkeys((by_gname[gname].get("paths") or []) + gpaths))
                by_gname[gname]["paths"] = merged[:200]
                rep["groups_updated"] += 1
            else:
                groups.append({
                    "id": str(g0.get("id") or f"grp-{int(time.time() * 1000) % 10 ** 10}"),
                    "name": gname,
                    "drive": str(g0.get("drive") or "").rstrip(":").upper(),
                    "paths": list(dict.fromkeys(gpaths))[:200],
                })
                rep["groups_added"] += 1
        _core.save_fs_groups(groups)
    return rep


_BACKUP_CFG_FILES = (
    "custom-rules.json", "custom-overrides.json", "fs-groups.json",
    "convert.json", "game-libs.json", "packs-state.json",
)


def _iter_portable_files(data_dir: Path):
    """列举可安全跨机迁移的 (相对路径, 绝对路径)，跳过敏感凭据与锁文件。"""
    cfg_dir = data_dir / "config"
    for name in _BACKUP_CFG_FILES:
        fp = cfg_dir / name
        if fp.is_file():
            yield f"config/{name}", fp
    upacks = cfg_dir / "packs-user"
    if upacks.is_dir():
        for fp in upacks.rglob("*"):
            if fp.is_file() and not fp.is_symlink():
                rel = fp.relative_to(data_dir).as_posix()
                yield rel, fp
    rt_dir = data_dir / "data"
    if rt_dir.is_dir():
        for fp in rt_dir.rglob("*"):
            if not fp.is_file() or fp.is_symlink():
                continue
            rel = fp.relative_to(data_dir).as_posix()
            rel_low = rel.lower()
            if fp.name.startswith(".oc-") and fp.name.endswith(".lock"):
                continue
            if rel_low == "data/pending-deletes.json" or rel_low == "data/cover-placeholder.img":
                continue
            if rel_low.startswith("data/snapshots/history.sqlite3"):
                continue  # 可移植备份使用同日 JSON 镜像
            if rel_low.startswith("data/app-profile/"):
                continue
            yield rel, fp


def export_full_backup() -> bytes:
    """把本机配置与历史/趋势/快照打包成便携 zip（不含本机 DPAPI 密钥）。"""
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as z:
        for rel, fp in _iter_portable_files(_core.DATA_DIR):
            try:
                z.write(fp, rel)
            except OSError:
                continue
    return buf.getvalue()


def _is_safe_backup_rel(rel: str) -> str | None:
    """校验备份 ZIP 条目相对路径是否属于严格白名单，返回规范路径或 None。"""
    from pathlib import PurePosixPath
    raw = str(rel or "").replace("\\", "/").lstrip("/")
    if not raw or ":" in raw:
        return None
    parts = raw.split("/")
    if any(p in ("", ".", "..") or p.endswith((".", " ")) for p in parts):
        return None
    norm = PurePosixPath(*parts).as_posix()
    low = norm.lower()
    allowed_cfg = {f"config/{f.lower()}" for f in _BACKUP_CFG_FILES}
    if low in allowed_cfg:
        return f"config/{next(f for f in _BACKUP_CFG_FILES if f.lower() == parts[1].lower())}"
    if len(parts) == 3 and parts[0].lower() == "config" and parts[1].lower() == "packs-user":
        if re.fullmatch(r"[A-Za-z0-9._-]{2,64}\.json", parts[2]) and parts[2].lower() != "index.json":
            return f"config/packs-user/{parts[2]}"
        return None
    if low in ("data/history.json", "data/disk-trend.json", "data/game-history.json", "data/schedule.json"):
        return f"data/{parts[1].lower()}"
    if len(parts) == 3 and parts[0].lower() == "data" and parts[1].lower() in ("receipts", "snapshots"):
        if re.fullmatch(r"[A-Za-z0-9._-]{1,80}\.json", parts[2]):
            return f"data/{parts[1].lower()}/{parts[2]}"
    return None


def import_full_backup(raw_bytes: bytes) -> dict:
    """从备份 zip 还原配置与运行数据到当前 DATA_DIR（严格白名单 + 防 Zip Bomb + 防路径穿越）。"""
    import stat as _stat
    if not raw_bytes:
        raise ValueError("备份文件为空")
    try:
        zf = zipfile.ZipFile(io.BytesIO(raw_bytes), "r")
    except zipfile.BadZipFile as exc:
        raise ValueError(f"不是合法的 ZIP 备份文件：{exc}") from exc
    copied = 0
    total_read = 0
    max_file_bytes = 16 * 1024 * 1024
    max_total_bytes = 64 * 1024 * 1024
    max_entries = 500
    base_resolved = _core.DATA_DIR.resolve()
    with zf:
        infos = zf.infolist()
        if len(infos) > 2000:
            raise ValueError("备份文件条目过多，已拒绝导入")
        with _lock, _cross_process_lock("backup"):
            for info in infos:
                if info.is_dir():
                    continue
                if _stat.S_ISLNK((info.external_attr or 0) >> 16):
                    continue
                safe_rel = _is_safe_backup_rel(info.filename)
                if not safe_rel:
                    continue
                if copied >= max_entries:
                    break
                dst = (base_resolved / safe_rel).resolve()
                try:
                    in_base = dst.is_relative_to(base_resolved)
                except AttributeError:
                    in_base = os.path.commonpath([str(base_resolved), str(dst)]) == str(base_resolved)
                if not in_base:
                    continue
                with zf.open(info, "r") as src_f:
                    chunk = src_f.read(max_file_bytes + 1)
                if len(chunk) > max_file_bytes:
                    raise ValueError(f"备份条目 {safe_rel} 超过单文件体积上限")
                total_read += len(chunk)
                if total_read > max_total_bytes:
                    raise ValueError("备份解压总体积超过上限，已中止")
                dst.parent.mkdir(parents=True, exist_ok=True)
                tmp = dst.with_name(f".{dst.name}.{os.getpid()}.tmp")
                try:
                    tmp.write_bytes(chunk)
                    os.replace(tmp, dst)
                except Exception:
                    tmp.unlink(missing_ok=True)
                    raise
                copied += 1
            _cache.clear()
    return {"ok": True, "files": copied}


def migrate_data_dir(target_dir: str, reset: bool = False) -> dict:
    """图形化迁移或恢复数据目录（无需 --data-dir 命令行参数）。"""
    ptr = _core.BASE_DIR / ".ocleaner-data-dir"
    if reset:
        try:
            if ptr.exists():
                ptr.unlink()
        except OSError as exc:
            raise ValueError(f"无法恢复默认目录：{exc}") from exc
        return {"ok": True, "data_dir": str(_core.BASE_DIR),
                "copied": 0, "need_restart": True}

    raw = str(target_dir or "").strip()
    if not raw or not re.match(r"^[A-Za-z]:\\", raw):
        raise ValueError("请输入完整的本地盘符绝对目录路径（例如 D:\\O-Cleaner-Data）")
    dst = Path(raw).resolve()
    if len(dst.parts) <= 1:
        raise ValueError("不能直接使用盘符根目录，请指定子目录（例如 D:\\O-Cleaner-Data）")
    cur_data = _core.DATA_DIR.resolve()
    try:
        in_cur = dst.is_relative_to(cur_data)
    except AttributeError:
        in_cur = os.path.commonpath([str(cur_data), str(dst)]) == str(cur_data)
    if dst != cur_data and in_cur:
        raise ValueError("目标目录不能位于当前数据目录内部")
    try:
        dst.mkdir(parents=True, exist_ok=True)
        probe = dst / f".oc_probe_{os.getpid()}"
        probe.write_text("ok", encoding="utf-8")
        probe.unlink()
    except OSError as exc:
        raise ValueError(f"目标目录不可写：{exc}") from exc

    copied = 0
    if dst != cur_data:
        with _lock:
            files_to_copy = list(_iter_portable_files(_core.DATA_DIR))
            for extra_name in ("moved-junctions.json", "bloatware.json",
                               "ai.json", "sync.json", "engine_speed.json"):
                efp = _core.DATA_DIR / "config" / extra_name
                if efp.is_file() and not efp.is_symlink():
                    files_to_copy.append((f"config/{extra_name}", efp))
            for rel, fp in files_to_copy:
                out = dst / rel
                out.parent.mkdir(parents=True, exist_ok=True)
                try:
                    shutil.copy2(fp, out)
                    copied += 1
                except OSError as exc:
                    raise ValueError(f"迁移文件失败（{rel}）：{exc}") from exc
    tmp_ptr = ptr.with_name(f".ocleaner-data-dir.{os.getpid()}.tmp")
    try:
        tmp_ptr.write_text(str(dst), encoding="utf-8")
        os.replace(tmp_ptr, ptr)
    except Exception:
        tmp_ptr.unlink(missing_ok=True)
        raise
    return {"ok": True, "data_dir": str(dst),
            "copied": copied, "need_restart": True}
