#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
Jethub 别名网关
================
监听 127.0.0.1:8327，夹在 ChatGPT 桌面版和 providers-hub 的 8326 之间。

作用：
1. 把客户端发来的任意 model id（包括官方下拉里点出来的 gpt-6-luna 之类）
   重写成当前选中的 "厂商/模型"，所以下拉怎么点都不会把配置弄坏。
2. 给 UI 面板提供管理接口：
   GET  /jethub/state   -> 当前选择 + 厂商/模型树 + 账号数
   POST /jethub/select  -> {"provider": "...", "model": "..."} 立即生效
3. 透传 /v1/models、/v1/reasoning-efforts、/v1/responses、/v1/chat/completions（含流式）。
4. 所有响应带 CORS，方便注入到 app:// 里的面板直接 fetch。

纯标准库，Python 3.9+。
"""

import base64
import hashlib
import http.client
import io
import json
import re
import struct
import subprocess
import webbrowser

import threading
import os
import sys
import threading
import time

# pythonw 下 spawn 控制台程序会弹出黑窗，必须显式禁止
NO_WINDOW = 0x08000000 if os.name == 'nt' else 0
import urllib.error
import urllib.parse
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

HERE = os.path.dirname(os.path.abspath(__file__))
STATE_PATH = os.path.join(HERE, "jethub-selection.json")
LOG_PATH = os.path.join(HERE, "jethub_proxy.log")

UPSTREAM_HOST = "127.0.0.1"
UPSTREAM_PORT = 8326
LISTEN_PORT = 8327
# Codex 本地重试退避是硬编码的 backoff(n)=200ms*2^(n-1)，第一次只等 200 毫秒，
# 5 次合计不到 7 秒，上游还没醒就耗尽了预算。源码里 retry_delay() 优先用服务器建议：
#   server_retry_delay().unwrap_or_else(|| backoff(retry_count))
# 所以网关在 5xx/429 响应上补一个 Retry-After 头，就能把第一次等待拉到 RETRY_AFTER_SECS 秒。
RETRY_AFTER_SECS = 5


def _hoist_additional_tools(payload):
    """Codex 26.1029 起会在 /v1/responses 的 input 里塞 {"type":"additional_tools", ...}。

    上游 DSH 网关（openai-gateway/responses.js:542）不认这个 type，整条请求直接 400：
        input item type additional_tools is not supported
    而 Codex 把 400 当 UnexpectedStatus → RetryPolicy::Backoff，于是连重试 5 次后
    把同一条错误抛给用户（界面上就是「正在重新连接 5/5」+ 错误气泡）。

    这里把该 item 携带的工具声明摊进顶层 tools，再把 item 本身摘掉：
    对上游是合法请求，对模型是同一批工具，语义不丢。返回摘掉的条目数。
    """
    if not isinstance(payload, dict):
        return 0
    items = payload.get("input")
    if not isinstance(items, list):
        return 0
    extra = []
    kept = []
    shapes = []
    for it in items:
        if isinstance(it, dict) and it.get("type") == "additional_tools":
            shapes.append(sorted(k for k in it.keys()))
            # 字段名未公开（Rust 侧只有 `struct variant AdditionalTools with 3 elements`），
            # 故不赌具体键名：把这一项里**任何**「list of dict」都当工具声明收走。
            for k, v in it.items():
                if k in ("type", "id", "name"):
                    continue
                if isinstance(v, list):
                    for t in v:
                        if isinstance(t, dict):
                            extra.append(t)
            continue
        kept.append(it)
    if len(kept) == len(items) and not extra:
        return 0
    if shapes:
        log("additional_tools 结构: %r" % (shapes[:3],))
    payload["input"] = kept
    if extra:
        tools = payload.get("tools")
        if not isinstance(tools, list):
            tools = []
        seen = set()
        for t in tools:
            try:
                seen.add(json.dumps(t, sort_keys=True, ensure_ascii=False))
            except Exception:
                pass
        for t in extra:
            try:
                key = json.dumps(t, sort_keys=True, ensure_ascii=False)
            except Exception:
                key = None
            if key is not None and key in seen:
                continue
            if key is not None:
                seen.add(key)
            tools.append(t)
        payload["tools"] = tools
    return len(items) - len(kept)


# Codex 26.1106 起在 input 里塞了一批上游定义之外的新 item 类型。
# 上游（DSH openai-gateway/responses.js 的 toMessages）只认 undefined/message/
# function_call/function_call_output/reasoning/item_reference，其余一律
#   throw unsupported(`input item type ${type} is not supported`)
# 表现是整条对话 400，界面上就是「上游报错」，而 Codex 重连也救不回来 ——
# 因为这条 item 在它的历史里，每次重发都带（2026-11-14 22:09:44 实测
# `compaction_trigger is not supported`）。
# 这些类型里，`compaction` / `context_compaction` 是「压缩后的历史」，正文不能丢；
# 其余（触发器、配置更新、各家专有工具调用）对文本模型没有可回放语义，直接摘掉。
_UNSUPPORTED_ITEM_TYPES = (
    "compaction",
    "context_compaction",
    "compaction_trigger",
    "configuration_update",
    "custom_tool_call",
    "custom_tool_call_output",
    "tool_search_call",
    "tool_search_output",
    "web_search_call",
    "image_generation_call",
    "local_shell_call",
)
_COMPACT_ITEM_TYPES = ("compaction", "context_compaction")


def _strip_unknown_items(payload):
    """把上游不认的 input item 类型摘掉；压缩类条目保留正文、包成摘要节点。

    返回摘掉的条目数。为什么单独成函数：`_rewrite_payload` 里已经有压缩、
    additional_tools、指纹改写三件事，再加一件会让那段读不下去。
    """
    if not isinstance(payload, dict):
        return 0
    items = payload.get("input")
    if not isinstance(items, list):
        return 0
    kept = []
    removed = {}
    saved = 0
    for it in items:
        if not isinstance(it, dict):
            kept.append(it)
            continue
        ty = it.get("type")
        if ty not in _UNSUPPORTED_ITEM_TYPES:
            kept.append(it)
            continue
        removed[ty] = removed.get(ty, 0) + 1
        if ty in _COMPACT_ITEM_TYPES:
            # 压缩条目承载的是「之前聊过什么」的正文，扔了等于失忆。
            # 包成 <context_summary> 而不是普通 user 消息：_is_note 认这个前缀，
            # 会把它算进前缀（永不折叠），也不会被误当成一条新的用户指令。
            txt = _item_text(it).strip()
            if not txt:
                # 我们合成的压缩条目把摘要放在 encrypted_content 里（Codex 的
                # CompactionResponseItem 必填字段就是它，见 _schema/ClientRequest.json）。
                # 上游不认这个字段，必须还原成可读正文，否则等于失忆。
                enc = it.get("encrypted_content")
                if isinstance(enc, str):
                    txt = enc.strip()
            if txt:
                kept.append({
                    "type": "message",
                    "role": "user",
                    "content": "<context_summary>\n" + txt + "\n</context_summary>",
                })
                saved += 1
    if not removed:
        return 0
    payload["input"] = kept
    log("剥离上游不认的 input 项: %s%s" % (
        " ".join("%s×%d" % (k, v) for k, v in sorted(removed.items())),
        ("，其中 %d 条压缩正文已转成摘要节点" % saved) if saved else "",
    ))
    return sum(removed.values())

# DSH 的数据目录（凭据、账号池、网关 api-key）与 Codex 的配置目录。
# 两个都允许用环境变量改写，理由：
#   1) 真正的 DSH 也是按 DSH_HOME 找数据的，硬编码 USERPROFILE 时换个账户名/做便携版就断；
#   2) Codex 自己认 CODEX_HOME（它的 Rust 侧读的是这个），我们把 config.toml 写到别处
#      就会出现「网关以为改好了、Codex 根本没读到」这种最难查的错。
# 测试时把 DSH_HOME 指向真实目录、CODEX_HOME 指向临时目录，就不会动到用户的 config.toml。
_DSH_HOME = os.environ.get("DSH_HOME") or os.path.join(
    os.path.expanduser("~"), ".dsh"
)
_CODEX_HOME = os.environ.get("CODEX_HOME") or os.path.join(
    os.environ.get("USERPROFILE", os.path.expanduser("~")), ".codex"
)

KEY_PATH = os.path.join(_DSH_HOME, "openai-gateway", "api-key")
JET_STATE = os.path.join(_DSH_HOME, "jet-hub", "state.json")

CODEX_CONFIG = os.path.join(_CODEX_HOME, "config.toml")


def sync_codex_config(full, effort=None, cw=0):
    """把 codex 的 config.toml 里 model / model_reasoning_effort /
    model_context_window 同步成当前选择，并**删掉** model_auto_compact_token_limit。

    后两个键是 Codex 自己认的（从 codex.exe 的 ConfigToml 字段序列里挖出来的）：
      model_context_window / model_auto_compact_token_limit /
      model_auto_compact_token_limit_scope
    和 catalog 里的 auto_compact_token_limit 不是同一个东西 ——
    catalog 是「按模型」，config 是「全局覆盖」。

    ★★ 2026-11-20 实测结论（用户 m33267「滑块没用，一路涨到500k」）：
      config 的全局键一旦存在，就**完全盖掉** catalog 按模型算的值；
      而且它只在 codex 后端进程**启动那一刻**读一次、之后常驻内存。
      反例证据：滑块写 250k 进 catalog，运行时仍是 auto_compact_scope_limit=895000
      （那是 19:43:33 那次启动时 config 里的值）。
      正例证据：config 里没有该键的时期（19:39 之前），运行时阈值就等于
      catalog 的 auto_compact_token_limit。所以这里只写 cw、并主动清掉该键。

    ★ 重要事实（实测，别再来一遍）：窗口是**会话建立时**解析并写进 rollout 的，
      之后每轮从 rollout 复用，不再重读 catalog。所以本函数只负责把磁盘写到
      正确值，对**已经在跑的老会话无效**，要新建会话（或重启 Codex 后端）才生效。
    """
    # Codex 自己的 model_reasoning_effort 只认 low/medium/high/xhigh/max/ultra；
    # 上游那套 off/on/light/extra_high 写进去会被它判非法甚至拒绝启动（用户 m15737）。
    # 这里先映射成合法枚举，映射不到就不写（保留原值）。
    if effort:
        _e = str(effort).strip().lower()
        if _e not in _LEGAL_LEVELS:
            effort = _LEVEL_ALIAS.get(_e) or ""
    try:
        if not os.path.isfile(CODEX_CONFIG):
            return False
        with open(CODEX_CONFIG, "r", encoding="utf-8") as f:
            lines = f.read().splitlines()
        changed = False
        want_model = 'model = "%s"' % full
        for i, ln in enumerate(lines):
            if ln.strip().startswith("model_reasoning_effort"):
                continue
            if ln.strip().startswith("model "):
                if lines[i] != want_model:
                    lines[i] = want_model
                    changed = True
                break
        if effort:
            want_eff = 'model_reasoning_effort = "%s"' % effort
            found = False
            for i, ln in enumerate(lines):
                if ln.strip().startswith("model_reasoning_effort"):
                    found = True
                    if lines[i] != want_eff:
                        lines[i] = want_eff
                        changed = True
                    break
            if not found:
                idx = 0
                for i, ln in enumerate(lines):
                    if ln.strip().startswith("model "):
                        idx = i + 1
                        break
                lines.insert(idx, want_eff)
                changed = True
        # ---- model_context_window ----
        # ★ 2026-11-20 用户 m33267「滑块没用，一路涨到500k」的最终结论：
        #   model_auto_compact_token_limit 这个**全局键绝不能写**。
        #   它一旦存在，就会盖掉 catalog 里按模型算出来的 auto_compact_token_limit，
        #   而且 codex 后端只在启动那一刻读它一次、之后常驻内存 ⇒ 滑块改了 catalog
        #   也白改（实测：滑块设 250k，运行时 auto_compact_scope_limit 仍是 895000）。
        #   反过来，19:39 之前 config 里没这个键时，运行时阈值就老老实实等于
        #   catalog 的 auto_compact_token_limit（180000 = 0.6 × 300000）。
        #   所以这里不但不写，还要把历史遗留的那一行删掉。
        _cw_v = 0
        try:
            _cw_v = int(cw or 0)
        except Exception:
            _cw_v = 0
        _stale = [ln for ln in lines
                  if ln.strip().startswith("model_auto_compact_token_limit")]
        if _stale:
            lines = [ln for ln in lines
                     if not ln.strip().startswith("model_auto_compact_token_limit")]
            changed = True
            log("已从 config.toml 删除全局键 model_auto_compact_token_limit（改由 catalog 决定）")
        for _key, _val in (("model_context_window", _cw_v),):
            if _val <= 0:
                continue
            _want = "%s = %d" % (_key, _val)
            _found = False
            for i, ln in enumerate(lines):
                if ln.strip().startswith(_key):
                    _found = True
                    if lines[i] != _want:
                        lines[i] = _want
                        changed = True
                    break
            if not _found:
                idx = 0
                for i, ln in enumerate(lines):
                    if ln.strip().startswith("model "):
                        idx = i + 1
                        break
                lines.insert(idx, _want)
                changed = True
        if not changed:
            return False
        os.makedirs(CODEX_DIR, exist_ok=True)
        with open(CODEX_CONFIG, "w", encoding="utf-8", newline="") as f:
            f.write("\n".join(lines) + "\n")
        return True
    except Exception:
        return False


CODEX_DIR = os.path.dirname(CODEX_CONFIG)
CODEX_CATALOG = os.path.join(CODEX_DIR, "model_catalog.json")
BUILTIN_CATALOG = os.path.join(
    os.path.dirname(os.path.abspath(__file__)), "codex_catalog_builtin.json"
)

# 各厂商在 Codex 原生下拉里的排序，越大越靠前
_PROVIDER_RANK = {
    "buddy": 90, "qoder": 80, "qodercn": 78, "trae": 70, "loomy": 60,
    "raccoon": 50, "minimax": 40, "deepseek-account": 30, "glm-53": 20,
}

_catalog_lock = threading.Lock()
_catalog_at = {"t": 0.0}

# Codex 自己那条「到水位就一刀切换新窗口」的压缩线，占上下文窗口的比例。
# 用户 2026-11-14 m20062 定：压到 60% 就让它自动压。
#
# 这个值只写进 catalog 的 `auto_compact_token_limit`（= context_window × 本比例），
# 网关对 input 仍然一个字节都不动（m19676/m19677「只用原版的压缩工具」「不加开关」），
# 压缩动作完全由 Codex 自己执行 —— 我们只告诉它「到哪个 token 数该动手」。
# 不写这个键时 Codex 用自己的默认水位（远高于 60%），所以必须显式写。
COMPACT_RATIO = 0.85

# 客户端新建会话时默认挑的「抽象路由别名」。上游只给 300000，但网关每轮都会把
# model 改写成当前选择（`_rewrite_payload`），真正发往上游的从来不是它们。
# 若 catalog 照抄 300000，Codex 就会按 300k 算窗口、在 180k（60%）自动压缩 ——
# 用户 2026-11-20 m30887/m30889 报的「一百几十 k 就开始压」就是这个。
# 所以这几条一律按 1M 声明，只为让 Codex 的窗口与压缩水位跟上真实模型。
_ALIAS_SLUGS = frozenset([
    "buddy/fast-model",
    "buddy/balanced-model",
    "buddy/deep-model",
    "buddy/default-model",
    "buddy/primary-model",
])
_ALIAS_CONTEXT = 1000000

# 上游 reasoning.efforts 的 id → Codex catalog 的 supported_reasoning_levels[].effort
# 合法枚举（内置 12 条只用到 high/low/max/medium/ultra/xhigh）。映射不上的（on/off/none/light）
# 一律归到 low —— Codex 侧认不认是它的事，至少不会因为枚举非法把整份 catalog 判为损坏。
_LEVEL_ALIAS = {
    "none": "low", "off": "low", "on": "medium", "light": "low",
    "minimal": "low", "default": "medium", "extra_high": "xhigh",
}
_LEVEL_DESC = {
    "low": "Fast responses with lighter reasoning",
    "medium": "Balances speed and reasoning depth for everyday tasks",
    "high": "Greater reasoning depth for complex problems",
    "xhigh": "Extra high reasoning depth for complex problems",
    "max": "Maximum reasoning depth",
    "ultra": "Highest available reasoning depth",
}
_LEGAL_LEVELS = ("low", "medium", "high", "xhigh", "max", "ultra")


def _catalog_levels(m):
    """把上游某个模型的 reasoning.efforts 转成 Codex catalog 的 level 列表。

    没有 reasoning 字段的模型（上游 118 个里有 40 个）返回 []，调用方保留模板值。
    """
    r = m.get("reasoning") or {}
    out = []
    for e in (r.get("efforts") or []):
        if not isinstance(e, dict) or not e.get("id"):
            continue
        raw = str(e["id"]).strip().lower()
        lv = raw if raw in _LEGAL_LEVELS else _LEVEL_ALIAS.get(raw)
        if not lv or lv in [x["effort"] for x in out]:
            continue
        out.append({"effort": lv, "description": _LEVEL_DESC.get(lv, lv)})
    return out


def regen_model_catalog(force=False):
    """按上游 /v1/models 的 context_window 生成 Codex 的模型目录。

    ★ 为什么必须做这件事：
      Codex 不读 /v1/models 的 context_window，它用自己内置的 catalog
      （只有 12 条 gpt-6-* 之类）。buddy/deepseek-v4-pro 这种 slug 不在里面，
      于是落到 fallback 272000，再乘 effective_context_window_percent 0.95
      → composer 里显示「共 258k」。用户 2026-11-13 m13795 问的就是这个。
      config 里的 model_context_window 压不住（实测仍报 fallback）；
      唯一有效途径是 model_catalog_json 指向一份自带 context_window 的目录。

    ★ 坑：model_catalog_json 是「整份替换」而不是「合并」——
      只写上游模型的话，Codex 自带的 gpt-6-*/gpt-5.5 会从原生选择器消失，
      所以最后要把内置的 12 条原样追加回去。

    返回 (条数, >=1M 条数) 或 None。
    """
    now = time.time()
    with _catalog_lock:
        if not force and now - _catalog_at["t"] < 600:
            return None
        try:
            with open(BUILTIN_CATALOG, "r", encoding="utf-8") as f:
                builtin = json.load(f)
        except Exception as e:
            log("读内置模型目录失败: %r" % (e,))
            return None
        tpl = None
        for m in builtin.get("models") or []:
            if m.get("slug") == "gpt-5.5":
                tpl = m
                break
        if not tpl:
            log("内置模型目录里没有 gpt-5.5 模板，跳过生成")
            return None

        data = fetch_models()
        if not data:
            return None
        rows = data.get("data") or data.get("models") or []

        models = []
        seen = set()
        for m in rows:
            if not isinstance(m, dict):
                continue
            slug = m.get("id")
            if not slug or slug in seen:
                continue
            seen.add(slug)
            try:
                cw = int(m.get("context_window") or 0)
            except Exception:
                cw = 0
            if cw <= 0:
                continue
            # 抽象别名（fast/balanced/deep-model）抬到 1M，见 _ALIAS_SLUGS 处的说明。
            if slug in _ALIAS_SLUGS and cw < _ALIAS_CONTEXT:
                cw = _ALIAS_CONTEXT
            prov = slug.split("/", 1)[0] if "/" in slug else ""
            clone = json.loads(json.dumps(tpl))
            clone["slug"] = slug
            nm = (m.get("name") or slug.split("/")[-1] or slug).strip()
            # 上游 name 形如 "GLM-5.3-Flash · x0.1"，倍率尾巴不显示
            nm = re.sub(r"\s*·\s*x[\d.]+\s*$", "", nm)
            clone["display_name"] = nm
            clone["description"] = m.get("description") or ""
            clone["context_window"] = cw
            clone["max_context_window"] = cw
            # 显示满额：Codex 的 composer 指示器 = context_window × 本百分比。
            # 内置条目一律 95（272000→258400，就是用户看到的「共 258k」），
            # 但用户 2026-11-13 m13801 要「1M 上下文的全部都用 1M」，所以写 100。
            clone["effective_context_window_percent"] = 100
            # 自动压缩点 = 窗口 × COMPACT_RATIO（用户 m20062 定 60%；2026-11-24 用户要求推到 85%，让 bili 的 45%/75% 先接手，Codex 这套只做兜底）。
            # Codex 的触发条件就是「当前 token 数 > auto_compact_token_limit」，
            # 不写这个键它会用自己的默认水位。压缩动作仍由 Codex 原生执行，
            # 网关只声明水位、一个字节的 input 都不改（m19676/m19677）。
            clone["auto_compact_token_limit"] = int(cw * COMPACT_RATIO)
            # 上游这 100+ 个模型只用来「提供元数据」，不进 Codex 原生下拉 ——
            # 选模型由我们自己的面板负责；不隐藏的话原生列表会被塞满 117 条。
            clone["visibility"] = "hide"
            clone["priority"] = _PROVIDER_RANK.get(prov, 10) * 100
            # 强度也要按上游来：模板是 gpt-5.5 的 low/medium/high/xhigh，
            # 直接沿用会让 Codex 以为 raccoon 那些只有 off/on 的模型也支持 medium
            # （用户 m15737 看到的「只有 off 和 on 却显示 Medium」）。
            _lvl = _catalog_levels(m)
            if _lvl:
                clone["supported_reasoning_levels"] = _lvl
                _dl = str((m.get("reasoning") or {}).get("default") or "").strip().lower()
                clone["default_reasoning_level"] = (
                    _dl if _dl in [x["effort"] for x in _lvl] else _lvl[0]["effort"]
                )
            models.append(clone)

        models.sort(key=lambda x: -x["priority"])
        for b in builtin.get("models") or []:
            if b.get("slug") in seen:
                continue
            # 内置的 9 条（gpt-6-astra / gpt-5.6-luna 等）原本是 272000×95%=258400，
            # 而 Codex **新建会话时不用 config.toml 里的 model，而是用它自己持久化的
            # 「上次选的模型」**（默认落到 gpt-5.6-luna），于是面板写着 1M、一会儿又
            # 变成 258k（用户 2026-11-14 m17270「大部分是1m，偶尔又成了256k」）。
            # 这些 slug 网关根本不会真的发给上游（_rewrite_payload 一律改写成 selection），
            # 所以把它们也拉到 1M 只是让指示器一致，不产生错误请求。
            b = json.loads(json.dumps(b))
            _bcw = int(b.get("context_window") or 0)
            if _bcw < 1000000:
                b["context_window"] = 1048576
                b["max_context_window"] = 1048576
            b["effective_context_window_percent"] = 100
            # 内置条目同样按 60% 定自动压缩点（用户 m20062）。这几条是 Codex
            # 新建会话时的默认 slug（gpt-5.6-luna 之类），不给它们写就等于
            # 新会话一开始又跑回默认水位去了。
            b["auto_compact_token_limit"] = int(int(b["context_window"]) * COMPACT_RATIO)
            models.append(b)

        tmp = CODEX_CATALOG + ".tmp"
        try:
            os.makedirs(CODEX_DIR, exist_ok=True)
            with open(tmp, "w", encoding="utf-8") as f:
                json.dump({"models": models}, f, ensure_ascii=False)
            os.replace(tmp, CODEX_CATALOG)
        except Exception as e:
            log("写 model_catalog.json 失败: %r" % (e,))
            return None
        _catalog_at["t"] = now
        big = len([m for m in models if int(m.get("context_window") or 0) >= 1000000])
        log("模型目录已生成: %d 条（>=1M %d 条） -> %s" % (len(models), big, CODEX_CATALOG))
        return (len(models), big)


def ensure_catalog_config():
    """确保 config.toml 里有一行 model_catalog_json 指向我们生成的那份。"""
    try:
        if not os.path.isfile(CODEX_CONFIG):
            return False
        with open(CODEX_CONFIG, "r", encoding="utf-8") as f:
            text = f.read()
        want = 'model_catalog_json = "%s"' % CODEX_CATALOG.replace("\\", "\\\\")
        if "model_catalog_json" in text:
            return False
        lines = text.splitlines()
        idx = 0
        for i, ln in enumerate(lines):
            if ln.strip().startswith("model_reasoning_effort") or ln.strip().startswith("model "):
                idx = i + 1
        lines.insert(idx, want)
        os.makedirs(CODEX_DIR, exist_ok=True)
        with open(CODEX_CONFIG, "w", encoding="utf-8", newline="") as f:
            f.write("\n".join(lines) + "\n")
        log("已在 config.toml 写入 model_catalog_json")
        return True
    except Exception as e:
        log("写 model_catalog_json 配置失败: %r" % (e,))
        return False


# 出厂默认模型。必须挑一个上游清单里真实存在的 —— 曾写成 aggregate/auto，
# 而实际清单里只有 jet-hub-auto/auto（2026-11-14 净包实测：全新安装第一次打开
# 面板，contextWindow 是 0、模型名是个死名字，全靠 heal_selection 兜才纠正过来）。
DEFAULT_MODEL = "jet-hub-auto/auto"
JET_HUB_DIR = os.path.join(_DSH_HOME, 'jet-hub')
STATE_JSON = os.path.join(JET_HUB_DIR, 'state.json')
CHECKIN_JSON = os.path.join(JET_HUB_DIR, 'auto-checkin.json')
CREDITS_JSON = os.path.join(JET_HUB_DIR, 'credits.json')
NODE_EXE = 'D:/nodejs/node.exe'
CREDITS_SCRIPT = os.path.join(os.path.dirname(os.path.abspath(__file__)), 'credits_fetch.mjs')
CLAIM_JSON = os.path.join(JET_HUB_DIR, 'claim-result.json')
CLAIM_SCRIPT = os.path.join(os.path.dirname(os.path.abspath(__file__)), 'claim_fetch.mjs')
ADD_SCRIPT = os.path.join(os.path.dirname(os.path.abspath(__file__)), 'add_account.mjs')

# ---------- 新建账号登录作业（复刻 Jet Hub 的 account.create + login.poll） ----------
_login_jobs = {}
_login_lock = threading.Lock()
# 顺序由用户定（2026-11-12 m05347 定 6 家；2026-11-13 m11615 加回 qoder 中国版）
LOGIN_SUPPORTED = ['buddy', 'loomy', 'raccoon', 'minimax', 'qoder', 'qodercn', 'trae']


def _login_reader(provider, proc, job):
    """只做回收：真正的状态在 login-<provider>.json 里。"""
    try:
        for line in proc.stdout:
            line = line.strip()
            if not line:
                continue
            try:
                msg = json.loads(line)
            except Exception:
                continue
            if msg.get('t') == 'loginUrl':
                job['url'] = msg.get('url')
            elif msg.get('t') == 'error':
                job['lastError'] = msg.get('msg')
    except Exception:
        pass
    try:
        job['exitCode'] = proc.wait(timeout=320)
    except Exception:
        pass


def _login_file(provider):
    return os.path.join(JET_HUB_DIR, 'login-%s.json' % provider)


def start_login(provider):
    provider = (provider or '').strip().lower()
    if provider not in LOGIN_SUPPORTED:
        return {'ok': False, 'error': '暂不支持 %s（当前: %s）' % (provider, ', '.join(LOGIN_SUPPORTED))}
    f = _login_file(provider)
    with _login_lock:
        old = _login_jobs.get(provider)
        if old and old.get('proc') and old['proc'].poll() is None:
            st = _load_json(f, {}) or {}
            if st.get('state') in ('starting', 'waiting'):
                return {'ok': True, 'url': st.get('loginUrl'), 'state': st.get('state'), 'reused': True}
        try:
            if os.path.exists(f):
                os.remove(f)
        except Exception:
            pass
        proc = subprocess.Popen(
            [NODE_EXE, ADD_SCRIPT, provider],
            stdout=subprocess.PIPE, stderr=subprocess.PIPE,
            creationflags=NO_WINDOW, text=True, encoding='utf-8', errors='replace', bufsize=1,
        )
        job = {'proc': proc, 'url': None, 'lastError': None, 'startedAt': time.time()}
        _login_jobs[provider] = job
    threading.Thread(target=_login_reader, args=(provider, proc, job), daemon=True).start()
    threading.Thread(target=_open_browser_when_ready, args=(provider, f), daemon=True).start()
    # 不阻塞：前端轮询 /jethub/login-poll 取 loginUrl / done / error
    return {'ok': True, 'url': None, 'state': 'starting', 'error': None}


def _open_browser_when_ready(provider, f):
    """等到状态文件出现 loginUrl，就用系统默认浏览器打开"""
    end = time.time() + 90
    while time.time() < end:
        st = _load_json(f, {}) or {}
        u = st.get('loginUrl')
        if u:
            try:
                webbrowser.open(u)
            except Exception:
                pass
            return
        if st.get('state') in ('error', 'done'):
            return
        time.sleep(0.4)


def reopen_login(provider):
    st = _load_json(_login_file((provider or '').strip().lower()), {}) or {}
    u = st.get('loginUrl')
    if not u:
        return {'ok': False, 'error': '还没有登录地址，请先点 + 申请'}
    try:
        webbrowser.open(u)
        return {'ok': True, 'url': u}
    except Exception as e:
        return {'ok': False, 'error': str(e)}


def login_status(provider):
    provider = (provider or '').strip().lower()
    st = _load_json(_login_file(provider), {}) or {}
    if not st:
        return {'state': 'idle'}
    out = {'state': st.get('state'), 'url': st.get('loginUrl'),
           'error': st.get('msg'), 'account': st.get('account')}
    job = _login_jobs.get(provider)
    if out['state'] in ('starting', 'waiting') and job and job.get('proc') and job['proc'].poll() is not None:
        out['state'] = 'error'
        out['error'] = job.get('lastError') or ('登录进程已退出（code %s）' % job.get('exitCode'))
    return out


_claim_lock = threading.Lock()
_credits_lock = threading.Lock()
_credits_busy = {'v': False}


def _load_json(path, default=None):
    try:
        with open(path, encoding='utf-8') as f:
            return json.load(f)
    except Exception:
        return default


def _read_credits():
    try:
        with open(CREDITS_JSON, 'r', encoding='utf-8') as f:
            return json.load(f)
    except Exception:
        return None


def _credits_stale(data, ttl=90):
    if not data:
        return True
    try:
        import datetime
        t = datetime.datetime.fromisoformat((data.get('fetchedAt') or '').replace('Z', '+00:00'))
        age = (datetime.datetime.now(datetime.timezone.utc) - t).total_seconds()
        return age > ttl
    except Exception:
        return True


def _run_credits_fetch():
    with _credits_lock:
        if _credits_busy['v']:
            return False
        _credits_busy['v'] = True
    try:
        subprocess.run([NODE_EXE, CREDITS_SCRIPT], timeout=90, creationflags=NO_WINDOW,
                       stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        return True
    except Exception:
        return False
    finally:
        _credits_busy['v'] = False


def _kick_credits():
    if _credits_busy['v']:
        return
    t = threading.Thread(target=_run_credits_fetch, daemon=True)
    t.start()


def build_credits(wait=False):
    data = _read_credits()
    if wait:
        _run_credits_fetch()
        data = _read_credits()
    elif _credits_stale(data):
        _kick_credits()
        if not data:
            data = {'fetchedAt': None, 'accounts': [], 'summary': {}, 'pending': True}
    if data is not None:
        data.setdefault('pending', False)
    return data or {'fetchedAt': None, 'accounts': [], 'summary': {}, 'pending': True}


def build_claim(force=False):
    """执行签到（同步，最长约 120 秒）。force=False 时若当天已跑过则直接复用结果。"""
    import datetime as _dt
    data = _load_json(CLAIM_JSON)
    if not force and data:
        try:
            t = _dt.datetime.fromisoformat((data.get('fetchedAt') or '').replace('Z', '+00:00'))
            if (_dt.datetime.now(_dt.timezone.utc) - t).total_seconds() < 300:
                return data
        except Exception:
            pass
    with _claim_lock:
        try:
            subprocess.run([NODE_EXE, CLAIM_SCRIPT], timeout=180, creationflags=NO_WINDOW,
                           stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        except Exception as e:
            return {'error': 'claim failed: %r' % (e,)}
        return _load_json(CLAIM_JSON) or {'error': 'no result'}


def build_accounts():
    st = _load_json(STATE_JSON, {}) or {}
    ck = _load_json(CHECKIN_JSON, {}) or {}
    accs = st.get('accounts') or []
    order = st.get('providerOrder') or []
    out = []
    for a in accs:
        # 账号面板只展示模型面板里有的厂商（用户 2026-11-13 m11541）；
        # DSH 的 state.json 里还留着已下线的渠道，这里只过滤展示，不动原文件
        if a.get('provider') not in LOGIN_SUPPORTED:
            continue
        out.append({
            'id': a.get('id'),
            'provider': a.get('provider'),
            'nickname': a.get('nickname'),
            'enabled': bool(a.get('enabled')),
            'refreshable': bool(a.get('refreshable')),
            'createdAt': a.get('createdAt'),
            'expiresAt': a.get('expiresAt'),
        })
    groups = {}
    for a in out:
        p = a['provider'] or 'unknown'
        g = groups.setdefault(p, {'name': p, 'total': 0, 'enabled': 0})
        g['total'] += 1
        if a['enabled']:
            g['enabled'] += 1
    provs = list(groups.values())
    if order:
        rank = {n: k for k, n in enumerate(order)}
        provs.sort(key=lambda g: (rank.get(g['name'], 999), g['name']))
    else:
        provs.sort(key=lambda g: -g['total'])
    return {
        'accounts': out,
        'providers': provs,
        'total': len(out),
        'enabledCount': sum(1 for a in out if a['enabled']),
        'checkin': {
            'enabled': bool(ck.get('enabled')),
            'times': ck.get('times') or [],
            'lastResult': ck.get('lastResult') or '',
            'lastRunAt': ck.get('lastRunAt') or ck.get('lastCheckedAt') or 0,
        },
        'gateway': {
            'enabled': bool(st.get('gatewayEnabled')),
            'allowLan': bool(st.get('gatewayAllowLan')),
        },
    }


DEFAULT_EFFORT = "medium"

# 官方 gpt 模型：只在面板里展示，排在列表第一位（网关不接受 gpt-* 名字，选了不会真的切换）
GPT_DISPLAY = ["6 Astra", "6 Sol", "6 Luna", "5.6 Sol", "5.6 Terra", "5.6 Luna", "5.5"]

_lock = threading.Lock()


def log(msg):
    line = "%s %s" % (time.strftime("%H:%M:%S"), msg)
    try:
        if sys.stderr is not None:
            sys.stderr.write(line + "\n")
            sys.stderr.flush()
    except Exception:
        pass
    try:
        with open(LOG_PATH, "a", encoding="utf-8") as f:
            f.write(line + "\n")
    except Exception:
        pass


def read_key():
    """读网关鉴权 key；文件不存在就现场生成一份（普通人首启不该被 401 拦住）。"""
    try:
        with open(KEY_PATH, encoding="utf-8") as f:
            k = f.read().strip()
        if k:
            return k
    except Exception:
        pass
    try:
        import secrets
        d = os.path.dirname(KEY_PATH)
        if d and not os.path.isdir(d):
            os.makedirs(d, exist_ok=True)
        k = secrets.token_hex(24)
        tmp = KEY_PATH + ".tmp"
        with open(tmp, "w", encoding="utf-8") as f:
            f.write(k)
        os.replace(tmp, KEY_PATH)
        log("已生成网关鉴权 key: %s" % KEY_PATH)
        return k
    except Exception:
        return ""


def selection_exists(full):
    """选中的模型是否仍在上游清单里。

    上游模型会改名/下线（2026-11-14 实测：`minimax/MiniMax-M3.1-Flash` 消失，
    只剩 `MiniMax-M3.1-Flash-Preview`），而 selection 是持久化的 —— 选中的那个一旦
    不存在，请求就会打到一个上游不认识的 model 名上，界面上表现为「模型不响应」，
    但任何地方都不会报错。拉不到清单时返回 None 表示「未知」，不要拿它做判断。
    """
    data = fetch_models()
    if not data:
        return None
    for m in (data.get("data") or []):
        if isinstance(m, dict) and m.get("id") == full:
            return True
    return False


def _state_read():
    """整个 jethub-selection.json 读出来（读不到就给空 dict）。"""
    try:
        with open(STATE_PATH, encoding="utf-8") as f:
            d = json.load(f)
        if isinstance(d, dict):
            return d
    except Exception:
        pass
    return {}


def _state_write(d):
    """整个文件原子写回。"""
    with _lock:
        tmp = STATE_PATH + ".tmp"
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump(d, f, ensure_ascii=False, indent=2)
        os.replace(tmp, STATE_PATH)


def get_thread_selection(tid):
    """取某个会话自己的模型选择；没单独选过就返回 None。

    ★ 2026-11-15 用户 m20790「会话换模型会导致所有会话都会换模型」：
    以前模型选择只有全局一份，_rewrite_payload 对每个请求都拿它覆盖，
    于是在一个会话里换模型 = 所有会话一起换。现在按会话分槽。
    """
    tid = str(tid or "").strip()
    if not tid:
        return None
    d = _state_read()
    th = d.get("threads")
    v = th.get(tid) if isinstance(th, dict) else None
    if isinstance(v, dict) and v.get("full"):
        return dict(v)
    return None


def remember_thread_selection(tid, provider, model, effort=None):
    """把某个会话的选择写进 threads[tid]，不动别的会话、也不动全局默认。"""
    tid = str(tid or "").strip()
    if not tid:
        return None
    full = "%s/%s" % (provider, model)
    effort = normalize_effort(full, (effort or "").strip() or None)
    entry = {"provider": provider, "model": model, "full": full,
             "effort": effort, "updated": int(time.time() * 1000)}
    d = _state_read()
    th = d.get("threads")
    if not isinstance(th, dict):
        th = {}
    th[tid] = dict(entry)
    # 只留最近 200 个会话，防这个文件无限长（会话 id 一条 36 字符）
    if len(th) > 200:
        drop = sorted(th.items(), key=lambda kv: int((kv[1] or {}).get("updated") or 0))[:-200]
        for k, _ in drop:
            th.pop(k, None)
    d["threads"] = th
    _state_write(d)
    return entry


def heal_selection(d):
    """收敛一个持久化的 selection：模型不存在就换掉，强度不合法就归一化。

    只有在上游清单确实拿到时才动手（selection_exists 返回 None 视为未知，保持原样）。
    """
    if not isinstance(d, dict) or not d.get("full"):
        return d, False
    changed = False
    full = d.get("full") or ""
    exists = None
    try:
        exists = selection_exists(full)
    except Exception:
        exists = None
    if exists is False:
        # 同一个厂商里找一个还在的模型，找不到就全清单第一个 —— 绝不能留一个死名字。
        data = fetch_models() or {}
        cands = [m for m in (data.get("data") or []) if isinstance(m, dict) and m.get("id")]
        prov = d.get("provider") or ""
        same = [m for m in cands if str(m["id"]).split("/", 1)[0] == prov]
        # 本厂商整组消失（minimax 凭据失效后上游不再列出它的模型）时，先退回全局
        # 默认那个模型；再不行才抓清单第一个 —— 免得被丢到一个莫名其妙的名字上。
        _top = ""
        try:
            _top = str(_state_read().get("full") or "")
        except Exception:
            _top = ""
        top_pick = [m for m in cands if str(m["id"]) == _top]
        pick = (same or top_pick or cands or [None])[0]
        if pick:
            new_full = pick["id"]
            d["full"] = new_full
            if "/" in new_full:
                d["provider"], d["model"] = new_full.split("/", 1)
            log("选中的模型已下线: %s -> %s（自动改正）" % (full, new_full))
            changed = True
    try:
        eff = normalize_effort(d.get("full") or "", d.get("effort"))
        if eff != (d.get("effort") or ""):
            d["effort"] = eff
            changed = True
    except Exception:
        pass
    return d, changed


def load_selection(tid=None):
    """取模型选择。

    给了 tid 且这个会话自己选过 → 用它（用户 m20790：会话之间互不影响）；
    否则返回全局默认（新会话的起点，也是面板上「最近一次选择」）。
    """
    try:
        d = _state_read()
        if tid:
            th = d.get("threads")
            v = th.get(str(tid)) if isinstance(th, dict) else None
            if isinstance(v, dict) and v.get("full"):
                v = dict(v)
                v.setdefault("effort", DEFAULT_EFFORT)
                v, changed = heal_selection(v)
                if changed:
                    try:
                        th = d.get("threads") or {}
                        th[str(tid)] = v
                        d["threads"] = th
                        _state_write(d)
                    except Exception:
                        pass
                return v
        if d.get("provider") and d.get("model"):
            d.setdefault("effort", DEFAULT_EFFORT)
            # 老 state 里可能留着别的模型的强度（例如 medium 落到只有 off/on 的模型上），
            # 每次读出来就地收敛一次；拉不到模型清单时 normalize_effort 原样返回。
            # 同时校正「选了已经下线的模型」（见 heal_selection 说明）。
            d, changed = heal_selection(d)
            if changed:
                try:
                    _state_write(d)
                except Exception:
                    pass
            return {k: v for k, v in d.items() if k != "threads"}
    except Exception:
        pass
    # 没选过模型时的初值。provider/model 要和 DEFAULT_MODEL 一致，别一个写 aggregate
    # 一个写 jet-hub-auto，否则第一次打开面板厂商列高亮在「aggregate」这种不存在的位置。
    _dp, _dm = (DEFAULT_MODEL.split("/", 1) + ["auto"])[:2]
    return {"provider": _dp, "model": _dm, "full": DEFAULT_MODEL, "effort": DEFAULT_EFFORT}


def model_effort_ids(full):
    """取某个模型支持的推理强度 id 列表与上游默认值。

    上游 /v1/models 的 reasoning 字段各厂商差异极大：
    40 个模型压根没有 reasoning（buddy/fast-model 等）、raccoon 只有 off/on、
    trae 是 light/high/extra_high、minimax 有 none/on。所以不能拿全局
    DEFAULT_EFFORT 硬套（用户 m15737：选了只有 off/on 的模型，界面却显示 Medium、
    off/on 都不高亮）。返回 (ids, default)，拉不到清单时返回 (None, "") 表示「未知」。
    """
    data = fetch_models()
    if not data:
        return None, ""
    for m in (data.get("data") or []):
        if isinstance(m, dict) and m.get("id") == full:
            r = m.get("reasoning") or {}
            ids = [e.get("id") for e in (r.get("efforts") or [])
                   if isinstance(e, dict) and e.get("id")]
            return ids, (r.get("default") or "")
    return [], ""


def normalize_effort(full, effort):
    """把 effort 收敛成该模型真正支持的值；不支持就落到上游默认，再不行取第一个。

    efforts 为空的模型返回 ""（表示「这个模型没有强度概念」，不要发 reasoning.effort）。
    """
    ids, dflt = model_effort_ids(full)
    if ids is None:          # 拉不到模型清单，保持原样不误伤
        return effort or DEFAULT_EFFORT
    if not ids:
        return ""
    if effort and effort in ids:
        return effort
    if dflt and dflt in ids:
        return dflt
    return ids[0]


def save_selection(provider, model, effort=None, tid=None):
    """记住选择。

    tid 有值 → 只写这个会话的槽（别的会话不受影响，用户 m20790）；
    顶层那份始终同步成「最近一次选择」，作为新会话的起点 + 面板显示用。
    """
    full = "%s/%s" % (provider, model)
    # 强度必须属于该模型（用户 m15737）；normalize_effort 会读 60 秒缓存的模型清单
    effort = normalize_effort(full, (effort or "").strip() or None)
    d = {"provider": provider, "model": model, "full": full,
         "effort": effort, "updated": int(time.time() * 1000)}
    tid = str(tid or "").strip() or None
    merged = _state_read()
    if not tid:
        # 全局默认：只有「没有会话上下文」的切换才动它（= 新会话的起点）。
        merged.update(d)
    else:
        # ★ 2026-11-17 用户 m24537「选什么模型都是随机的」：
        #   以前不管有没有会话都 merged.update(d)，于是「在 A 会话里选一次」
        #   会把全局默认也改掉 —— 而网关当时又只认全局默认，于是所有会话一起变
        #   （老问题 m20790 的复发形态）。现在有会话上下文就只写这个会话的槽。
        th = merged.get("threads")
        if not isinstance(th, dict):
            th = {}
        th[tid] = dict(d)
        if len(th) > 200:
            drop = sorted(th.items(), key=lambda kv: int((kv[1] or {}).get("updated") or 0))[:-200]
            for k, _ in drop:
                th.pop(k, None)
        merged["threads"] = th
    _state_write(merged)
    log("已切换模型 -> %s%s" % (full, ("（会话 %s）" % tid[:8]) if tid else ""))
    return d


def build_model_tree(models):
    """把 ['provider/model', ...] 整理成 {provider: [model, ...]} 两级结构。"""
    tree = {}
    labels = {}
    for m in models:
        mid = m.get("id") if isinstance(m, dict) else str(m)
        if not mid:
            continue
        if "/" in mid:
            prov, name = mid.split("/", 1)
        else:
            prov, name = "其他", mid
        tree.setdefault(prov, []).append(name)
        # 上游给了人类可读名（qoder/qodercn 的 modelId 是 gfmodel 这种内部代号）
        # 只用于显示；请求体里仍然用 modelId，见 save_selection / _rewrite_payload
        if isinstance(m, dict):
            nm = (m.get("name") or "").strip()
            if nm and nm != name:
                labels.setdefault(prov, {})[name] = nm
    for prov in tree:
        tree[prov].sort()
    return dict(sorted(tree.items(), key=lambda kv: kv[0].lower())), labels


def build_model_efforts(models):
    """{provider: {model: {"efforts": [{id,name}], "default": str}}}"""
    out = {}
    for m in models:
        if not isinstance(m, dict):
            continue
        mid = m.get("id")
        if not mid or "/" not in mid:
            continue
        prov, name = mid.split("/", 1)
        r = m.get("reasoning") or {}
        efforts = []
        for e in (r.get("efforts") or []):
            if isinstance(e, dict) and e.get("id"):
                efforts.append({"id": e["id"], "name": e.get("name") or e["id"]})
        out.setdefault(prov, {})[name] = {
            "efforts": efforts,
            "default": r.get("default") or "",
        }
    return out


def count_accounts():
    """统计「账号面板里看得见的那几个供应商」的账号数。

    ★ 必须和 build_accounts() 用同一套白名单（LOGIN_SUPPORTED）过滤：
      模型面板底栏原来显示「15/21 启用」，而账号面板显示「15/15 · 7 个供应商」，
      两个数字对不上（21 里含 qodercn 之外的 opencode/accio/astudio 等已下架厂商）。
      用户 2026-11-13 m12618 报的就是这个不一致。
    """
    try:
        with open(JET_STATE, encoding="utf-8") as f:
            d = json.load(f)
        accs = [a for a in (d.get("accounts") or [])
                if a.get("provider") in LOGIN_SUPPORTED]
        return len([a for a in accs if a.get("enabled", True)]), len(accs)
    except Exception:
        return 0, 0


# ---------- 用量统计 ----------
# 数据来源：每轮流式响应里的 response.completed.response.usage。
# 上游给的字段（实测）：
#   {"input_tokens":35,"input_tokens_details":{"cached_tokens":0},
#    "output_tokens":30,"output_tokens_details":{"reasoning_tokens":28},"total_tokens":65}
# 缓存命中率 = cached_tokens / input_tokens；token/s = output_tokens / 本轮耗时。
# 只保留最近 _USAGE_KEEP 轮，进程重启后从 jethub-usage.json 接着算。
USAGE_PATH = os.path.join(HERE, "jethub-usage.json")
_USAGE_KEEP = 50
_usage_lock = threading.Lock()
# 判定「该厂商到底报不报缓存」的门槛：样本不足时不下结论（宁可显示 0%），
# 够了才敢把界面上的 0% 换成「—」，避免把「不报」误当成「全失效」。
_CACHE_OFF_MIN_TURNS = 3
_CACHE_OFF_MIN_IN = 20000

# ---------- 上游最后一次失败的记录 ----------
# 为什么需要（用户 m16088）：上游返回 402「insufficient balance」时，Codex 界面只会
# 停住/重试，用户看到的是「模型不响应」，完全看不出是额度问题；402/429/5xx 在
# 网关这一层是能拿到原文的，所以要落一份下来，面板指标条才能直接说「余额不足」。
LAST_ERR_PATH = os.path.join(HERE, "jethub-lasterr.json")
_last_err_lock = threading.Lock()
_last_err = {"data": None}


def _err_kind(status, text):
    """把上游错误粗分成几类，面板按类给不同提示。

    balance = 额度/余额问题（用户实际要做的动作是充值或换账号）
    auth    = 凭据失效（动作是重登）
    rate    = 限流（动作是等）
    server  = 上游故障（动作是等或换厂商）
    context = 本次请求超出上游窗口（动作是新建会话，等和重试都没用）

    ★ context 必须排在 server 前面：上游对「内容过长」有时候回 500、有时候把错误
    包在 HTTP 200 的 body 里发回来（2026-11-14 23:31 实测 `200[other]` 那次），
    按状态码分类会把同一条消息判成两种东西。以正文为准才不会自相矛盾。
    """
    s = str(text or "")
    if re.search(r"prompt is too long|内容过长|context.{0,20}(too long|length)|"
                 r"too long|maximum context|exceed.{0,20}(context|length)|"
                 r"超过.{0,10}(上下文|窗口|上限)|上下文.{0,6}(超长|过长)", s, re.I):
        return "context"
    # ★ 2026-11-17：rate 必须排在 balance 前面。Qoder 的限流正文是
    #   `{"code":"QUOTA_EXCEEDED"}` + 「可用账号均在限流中」，含 quota 又被含限流 ——
    #   按旧顺序会被判成 balance（动作=充值），面板就提示错方向了。
    if status == 429 or re.search(r"rate.?limit|too many requests|限流", s, re.I):
        return "rate"
    if status == 402 or re.search(r"insufficient|balance|quota|额度|余额|积分不足", s, re.I):
        return "balance"
    if status in (401, 403) or re.search(r"unauthor|invalid.*(key|token)|NOT_LOGIN|未登录|失效", s, re.I):
        return "auth"
    if status >= 500:
        return "server"
    return "other"


def record_upstream_error(status, text, model=None):
    """记下上游这次失败；面板指标条据此提示「余额不足 / 凭据失效 / 限流」。"""
    kind = _err_kind(status, text)
    msg = re.sub(r"\s+", " ", str(text or ""))[:400]
    # ★ 2026-11-17 用户 m24763「现在啥模型都是显示 qoder 被限流」：
    #   限流 / 凭据失效的模型要记下来直接避让，不然每一轮都先吃一次 500，
    #   表面上就像「选什么模型都报同一个错」。
    try:
        _tgt = str(model or "")
        if " -> " in _tgt:
            _tgt = _tgt.split(" -> ", 1)[1]
        _tgt = _tgt.split("\u300c", 1)[0].split("(", 1)[0].strip()
        if not _tgt or " " in _tgt:
            # 没改写过 ⇒ model 参数里没有干净的名字，用实际发出去的那个
            _tgt = str(_sent_model.get("full") or "")
        _model_mark_bad(_tgt, kind, msg)
    except Exception:
        pass
    with _last_err_lock:
        _last_err["data"] = {
            "status": int(status),
            "kind": kind,
            "message": msg,
            "model": model or "",
            "at": int(time.time()),
        }
        try:
            tmp = LAST_ERR_PATH + ".tmp"
            with open(tmp, "w", encoding="utf-8") as f:
                json.dump(_last_err["data"], f, ensure_ascii=False)
            os.replace(tmp, LAST_ERR_PATH)
        except Exception as exc:
            log("上游错误落盘失败: %r" % (exc,))
    log("上游错误 %s[%s]: %s" % (status, kind, msg[:160]))


def clear_upstream_error():
    """一次成功的对话就把上一次的错误清掉，别让旧的 402 一直挂在面板上。"""
    if not _last_err.get("data"):
        return
    with _last_err_lock:
        if not _last_err.get("data"):
            return
        _last_err["data"] = None
    try:
        os.remove(LAST_ERR_PATH)
    except Exception:
        pass


def build_last_error():
    with _last_err_lock:
        d = _last_err.get("data")
    if not d:
        # 进程刚重启时内存是空的，从盘上捞一份，别让用户刷新页面就看不到原因
        try:
            with open(LAST_ERR_PATH, encoding="utf-8") as f:
                d = json.load(f)
            if not (isinstance(d, dict) and d.get("status")):
                d = None
        except Exception:
            d = None
        if d:
            with _last_err_lock:
                _last_err["data"] = d
    if not d:
        return None
    # 盘上那份可能是旧版本分类规则写的（比如「内容过长」以前算 other）。
    # 每次读出来都按当前规则重算一遍，改完分类不用等下一次真实报错才生效。
    out = dict(d)
    try:
        out["kind"] = _err_kind(out.get("status"), out.get("message"))
    except Exception:
        pass
    return out


def _usage_load():
    try:
        with open(USAGE_PATH, encoding="utf-8") as f:
            d = json.load(f)
        if isinstance(d, dict) and isinstance(d.get("turns"), list):
            return d
    except Exception:
        pass
    return {"turns": []}


def record_usage(usage, started_at, finished_at, model=None, first_token_at=None):
    """把一轮 usage 记进 jethub-usage.json。started_at/finished_at 是 time.time() 浮点秒。

    ★ token/s 只算「出字阶段」，不能把等首字的时间算进去（用户 m15427 质疑的就是这个）。
    first_token_at = 收到第一个 *.delta 事件的时刻：
      ttft = first_token_at - started_at   （等模型开吐的时间）
      gen  = finished_at - first_token_at  （真正的流式出字时间）
    上游思考模型经常 TTFT 几十秒，拿 started_at 当起点会把 tok/s 压得毫无意义。
    """
    if not isinstance(usage, dict):
        return
    it = int(usage.get("input_tokens") or 0)
    ot = int(usage.get("output_tokens") or 0)
    cache = int(((usage.get("input_tokens_details") or {}).get("cached_tokens")) or 0)
    reason = int(((usage.get("output_tokens_details") or {}).get("reasoning_tokens")) or 0)
    dur = max(0.001, float(finished_at) - float(started_at))
    ttft_ms = 0
    gen_ms = 0
    if first_token_at:
        ttft_ms = max(0, int((float(first_token_at) - float(started_at)) * 1000))
        gen_ms = max(0, int((float(finished_at) - float(first_token_at)) * 1000))
    turn = {
        "t": int(finished_at * 1000),
        "model": model or "",
        "in": it,
        "out": ot,
        "cache": cache,
        "reason": reason,
        "total": int(usage.get("total_tokens") or (it + ot)),
        "ms": int(dur * 1000),
        "ttft": ttft_ms,
        "gen": gen_ms,
    }
    with _usage_lock:
        d = _usage_load()
        d["turns"].append(turn)
        if len(d["turns"]) > _USAGE_KEEP:
            d["turns"] = d["turns"][-_USAGE_KEEP:]
        # 按模型累计「输入 / 命中 / 轮数」，用来实测某厂商到底报不报缓存。
        # trae/* 实测：109k 输入连发三次 cached 全是 0，而 buddy/raccoon 第二次就
        # 命中 10.9 万 —— 它不缓存（或缓存了也不报），界面上那个 0% 会误导成
        # 「缓存全失效」。（用户 m25342）
        _mk = str(model or "").split(" -> ")[-1].strip()
        if _mk:
            _ms = d.setdefault("models", {})
            if not isinstance(_ms, dict):
                _ms = {}
                d["models"] = _ms
            _rec = _ms.get(_mk)
            if not isinstance(_rec, dict):
                _rec = {"in": 0, "cached": 0, "turns": 0, "cacheOff": False}
            _rec["in"] = int(_rec.get("in") or 0) + it
            _rec["cached"] = int(_rec.get("cached") or 0) + cache
            _rec["turns"] = int(_rec.get("turns") or 0) + 1
            if cache > 0:
                _rec["cacheOff"] = False   # 明确报过 ⇒ 这个模型会报，永远是「真 0%」
            elif (_rec["turns"] >= _CACHE_OFF_MIN_TURNS
                  and _rec["in"] >= _CACHE_OFF_MIN_IN):
                _rec["cacheOff"] = True
            _ms[_mk] = _rec
        try:
            tmp = USAGE_PATH + ".tmp"
            with open(tmp, "w", encoding="utf-8") as f:
                json.dump(d, f, ensure_ascii=False)
            os.replace(tmp, USAGE_PATH)
        except Exception as e:
            log("用量写入失败: %r" % (e,))


def cache_reported(full=None):
    """这个模型会不会上报缓存命中数。

    True  = 会报，界面上 0% 就是真的 0%。
    False = 不会报（trae/* 这类），界面必须显示「—」，否则等于告诉用户「缓存全废了」。
    None  = 样本还不够，按「会报」处理，别急着改口径。

    判据完全来自实测，不写死厂商名单：某模型累计 ≥3 轮、输入 ≥2 万 token，
    cached 一次都没出现过正值 ⇒ 它不报。只要有一轮报过正值，就永久改回 True。
    """
    try:
        name = str(full or "").strip()
        if not name:
            sel = load_selection(current_thread())
            name = str(sel.get("full") or "")
        if not name:
            return None
        rec = (_usage_load().get("models") or {}).get(name)
        if not isinstance(rec, dict):
            return None
        if int(rec.get("cached") or 0) > 0:
            return True
        if bool(rec.get("cacheOff")):
            return False
        return None
    except Exception:
        return None


def build_daily():
    """把 token-ledger.json 按天汇总成面板能直接画的结构。

    账本原样是 {day: {"direct|provider|account|model": totals, ...}}，每个桶字段见
    dsh-providers-hub/lib/token-ledger.js 的 emptyTotals()。口径（对内不重不漏）：
      total    = inputTokens + cacheWriteTokens + cacheReadTokens + outputTokens
      输入     = inputTokens + cacheWriteTokens
      缓存命中 = cacheReadTokens
      模型回复 = outputTokens - reasoningTokens   （reasoning 是 output 的子集）
      模型思考 = reasoningTokens
    耗时没有直接存 durationMs，只能两段拼：
      模型等待 = ttftSumMs
      模型回复 = outputTokens / (tpsSum/tpsCount) * 1000   （用实测平均解码速度反推）
    拿不到的一律不计，绝不用 0 冒充。
    """
    try:
        with open(LEDGER_PATH, encoding="utf-8") as f:
            raw = json.load(f)
    except FileNotFoundError:
        # 全新机器还没有账本：不是错误，只是还没有任何用量（不补 0 假数据）
        return {"ok": True, "days": [], "path": LEDGER_PATH,
                "generated": int(time.time() * 1000), "empty": True}
    except Exception as e:
        return {"ok": False, "error": "读不到账本：%r" % (e,), "days": [], "path": LEDGER_PATH}
    days = raw.get("days") if isinstance(raw, dict) else None
    if not isinstance(days, dict):
        return {"ok": False, "error": "账本结构异常（没有 days）", "days": [], "path": LEDGER_PATH}

    out = []
    for day in sorted(days.keys()):
        buckets = days.get(day)
        if not isinstance(buckets, dict):
            continue
        acc = {
            "requests": 0, "errors": 0,
            "inputTokens": 0, "cacheReadTokens": 0, "cacheWriteTokens": 0,
            "outputTokens": 0, "reasoningTokens": 0,
            "ttftSumMs": 0, "ttftCount": 0, "tpsSum": 0.0, "tpsCount": 0,
        }
        for _k, b in buckets.items():
            if not isinstance(b, dict):
                continue
            for f in ("requests", "errors", "inputTokens", "cacheReadTokens",
                      "cacheWriteTokens", "outputTokens", "reasoningTokens",
                      "ttftSumMs", "ttftCount", "tpsCount"):
                try:
                    acc[f] += int(b.get(f) or 0)
                except Exception:
                    pass
            try:
                acc["tpsSum"] += float(b.get("tpsSum") or 0)
            except Exception:
                pass

        reason = max(0, min(acc["reasoningTokens"], acc["outputTokens"]))
        reply = max(0, acc["outputTokens"] - reason)
        prompt_in = acc["inputTokens"] + acc["cacheWriteTokens"]
        total = prompt_in + acc["cacheReadTokens"] + acc["outputTokens"]

        gen_ms = 0
        if acc["tpsCount"] > 0 and acc["tpsSum"] > 0:
            avg_tps = acc["tpsSum"] / acc["tpsCount"]
            if avg_tps > 0:
                gen_ms = int(acc["outputTokens"] / avg_tps * 1000)

        out.append({
            "day": day,
            "total": total,
            "input": prompt_in,
            "cacheRead": acc["cacheReadTokens"],
            "reply": reply,
            "reason": reason,
            "requests": acc["requests"],
            "errors": acc["errors"],
            "ttftMs": acc["ttftSumMs"],
            "ttftCount": acc["ttftCount"],
            "genMs": gen_ms,
        })

    return {"ok": True, "days": out, "path": LEDGER_PATH, "generated": int(time.time() * 1000)}


def build_usage():
    """给面板的汇总。总消耗 = 所有轮次 total 之和；token/s 与缓存命中率取最近 8 轮。

    ★ 为什么不用「最后一轮」：单轮波动极大 —— 一个长思考轮 TTFT 二十秒，
    出字时间只有几秒；一次渐进折叠把前缀改写了，缓存全失效（cache 6k/131k = 4.7%）。
    直接显示最后一轮就会出现「70 tok/s → 6.6」「缓存 95% → 100% → 5%」这种跳变
    （用户 m15484 报的现象）。取最近 8 轮加权，既反映当前状态又不会被单轮带偏。
    """
    d = _usage_load()
    turns = d.get("turns") or []
    tot_in = sum(t.get("in", 0) for t in turns)
    tot_out = sum(t.get("out", 0) for t in turns)
    tot_cache = sum(t.get("cache", 0) for t in turns)
    tot_all = sum(t.get("total", 0) for t in turns)
    recent = turns[-8:]
    rin = sum(t.get("in", 0) for t in recent)
    rcache = sum(t.get("cache", 0) for t in recent)
    rout = sum(t.get("out", 0) for t in recent)
    # 只统计「出字阶段」：gen = 完成时刻 - 首字时刻；老记录没有 gen 就按 ms 的 80% 估
    rgen = 0
    for t in recent:
        g = int(t.get("gen") or 0)
        if g <= 0:
            g = max(1, int((t.get("ms", 0)) * 0.8))
        rgen += g
    last = turns[-1] if turns else None
    return {
        "turns": len(turns),
        "totalTokens": tot_all,
        "inputTokens": tot_in,
        "outputTokens": tot_out,
        "cachedTokens": tot_cache,
        # 缓存命中率：最近 8 轮的 cached/input（加权，不是单轮）
        "cacheRate": round(rcache / rin * 100, 1) if rin else 0.0,
        # token/s：最近 8 轮的 output / 出字耗时
        "tokensPerSec": round(rout / (rgen / 1000.0), 2) if rgen else 0.0,
        "window": len(recent),
        "last": last,
    }


# ---------- 会话用量：直接读 Codex 自己的 rollout 日志 ----------
# Codex 每轮都往 ~/.codex/sessions/<YYYY>/<MM>/<DD>/rollout-*.jsonl 写一行
#   {"type":"event_msg","payload":{"type":"token_count","info":{
#      "total_token_usage":{input_tokens,cached_input_tokens,cache_write_input_tokens,
#                           output_tokens,reasoning_output_tokens,total_tokens},
#      "last_token_usage":{...},"last_usage_includes_reasoning":false,
#      "model_context_window":1000000}}}
# 这份数据比在网关里累加 SSE 准：input_tokens 就是「当前整个上下文」的真实大小，
# 缓存命中率也由 Codex 自己算好。面板那个圆圈直接用它。
CODEX_SESSIONS = os.path.join(os.path.expanduser("~"), ".codex", "sessions")
_rollout_cache = {"path": None, "mtime": 0, "size": 0, "info": None}
# ★ 当前正在对话的 thread_id。Codex 每轮请求都带 client_metadata.thread_id
# （prompt_cache_key 也是同一个值），rollout 文件名里就含这个 id。
# 没有它就不知道「当前会话是哪一份 rollout」，新开一个会话时会继续显示上一个
# 会话的 Σ / tok\/s / 缓存 / 圆环（用户 m15551 报的就是这个）。
# 存盘是为了网关重启后还能认出来。
THREAD_PATH = os.path.join(HERE, "jethub-thread.json")
# dsh-providers-hub 的日用量账本（跨会话、按 UTC+8 日聚合、保留 90 天）。
# 面板的「用量」页要画近 14 天柱状图与两个环形图，数据只在这里有。
LEDGER_PATH = os.path.join(_DSH_HOME, "jet-hub", "token-ledger.json")
# ★ 草稿会话标记。Codex 新建对话时侧栏给的是 `local:client-new-thread:<uuid4>`，
# 那个 uuid 是客户端自己造的、只活在内存里（用户 m20348 的「数据没」就是它）：
# 磁盘上永远不会有同名 rollout，服务端真名（如 01a1dab7-…）也不在 DOM 里出现。
# 所以这种 id 不能当「查 rollout 的钥匙」，只能当「这是新对话」的标记，
# 由 _latest_rollout() 按时间认（认到它之后还在被写的那份就是它）。
DRAFT_TAG = "client-new-thread:"
# ★ 「界面停在新会话空态」的哨兵。面板在侧栏没有任何 thread-selected 时
# 显式上报它（用户 m26136「用旧会话干一会后开新会话会显示上一个会话的参数」）：
# 不加这个，网关只能沿用 _thread["ui"]（上一个会话），指标条就挂着旧数字。
NEW_CHAT_TAG = "__new-chat__"
_thread = {"id": None}
_thread_lock = threading.Lock()
# ★ 界面会话 与 请求会话 必须分开存，不能共用一个字段。
# 面板每 3 秒轮询会带 ?thread=<侧栏选中的那个>，而请求头里带的是「正在发请求的那个」。
# 用户切回旧对话不发消息时两者不同：如果共用一个字段，两条来源会每 3 秒互相覆盖，
# 面板 meterData() 里 `live.thread !== s.thread` 永远不相等 ⇒ 指标条判成「没有数据」
# 直接显示「—」（用户 m17451「刚才怎么数据没了」就是这个）。
# 现在：_thread["ui"] 是界面上看到的会话（面板上报，决定指标条读哪份 rollout），
#       _thread["req"] 是最后发请求的会话（仅诊断用）。
_thread = {"id": None, "ui": None, "req": None, "at": 0}


def _thread_load():
    try:
        with open(THREAD_PATH, encoding="utf-8") as f:
            d = json.load(f)
        if isinstance(d, dict) and d.get("id"):
            _thread["id"] = str(d["id"])
            _thread["ui"] = _thread["id"]
            _thread["req"] = _thread["id"]
            try:
                _thread["at"] = int(d.get("at") or 0)
            except Exception:
                _thread["at"] = 0
    except Exception:
        pass


def _thread_set(tid, src="req"):
    """记下当前 thread_id（变了才落盘）。

    src="ui"  面板上报的「界面上正看着的会话」—— 指标条读它
    src="req" 请求头里带的「刚发消息的会话」—— 只做诊断，不覆盖 ui
    """
    tid = str(tid or "").strip()
    if not tid:
        return
    with _thread_lock:
        if src == "req" and _thread.get("req") != tid:
            _thread["req"] = tid
            # ★ 只有「界面还没认到会话」时才用请求头兜底：
            # 界面已经明确指着某个会话，就以界面为准（否则两边互相覆盖）。
            # 界面停在「新会话空态」时 ui 是哨兵，不算认到会话 —— 真发请求
            # 说明这个会话已经诞生，必须让请求头接手（否则永远卡在哨兵上）。
            if not _thread.get("ui") or _thread.get("ui") == NEW_CHAT_TAG:
                _thread["ui"] = tid
        if src == "ui":
            if _thread.get("ui") == tid and _thread["id"] == tid:
                return
            _thread["ui"] = tid
            if tid == NEW_CHAT_TAG:
                # 新会话空态：没有任何 rollout 属于它，把 id 也钉成哨兵并落盘，
                # 这样 _latest_rollout() 匹配不到任何文件 ⇒ 一律「—」。
                _thread["id"] = tid
                _thread["at"] = int(time.time())
                try:
                    tmp = THREAD_PATH + ".tmp"
                    with open(tmp, "w", encoding="utf-8") as f:
                        json.dump({"id": tid, "at": int(time.time())}, f, ensure_ascii=False)
                    os.replace(tmp, THREAD_PATH)
                except Exception as e:
                    log("会话 id 写入失败: %r" % (e,))
                _rollout_cache.update({"path": None, "mtime": 0, "size": 0, "info": None})
                log("当前会话: 新会话空态（来源 ui）")
                return
        eff = _thread.get("ui") or _thread.get("req")
        if not eff or eff == _thread["id"]:
            return
        if eff != _thread["id"]:
            # ★ 换了会话就把「认到它的时刻」记下来。草稿会话（client-new-thread）没真名，
            # 找 rollout 只能靠时间判：这个时刻之后还在被写的那份才是它（见 _latest_rollout）。
            _thread["at"] = int(time.time())
        _thread["id"] = eff
        try:
            tmp = THREAD_PATH + ".tmp"
            with open(tmp, "w", encoding="utf-8") as f:
                json.dump({"id": eff, "at": int(time.time())}, f, ensure_ascii=False)
            os.replace(tmp, THREAD_PATH)
        except Exception as e:
            log("会话 id 写入失败: %r" % (e,))
        log("当前会话: %s（来源 %s）" % (eff, src))
        # 换会话 = 上一份 rollout 的缓存作废
        _rollout_cache.update({"path": None, "mtime": 0, "size": 0, "info": None})


def current_thread():
    return _thread.get("ui") or _thread.get("req") or _thread["id"]


def _scan_rollouts(limit_days=3):
    """列出最近的 rollout 文件 [(path, mtime, size)]，按 mtime 从新到旧。

    ★ 2026-11-27 用户 m36717「为啥仪表盘没了」的真因就在这里。
      旧实现按**目录名**（= 会话创建日期）只取最近 3 个日目录：
          sorted(os.listdir(mpath), reverse=True)[:limit_days]
      但长会话的 rollout 文件永远留在它**创建当天**的目录里，mtime 却天天更新。
      当前会话 `01a1ed9b…` 的文件在 `2026/11/18/`（11-27 18:41 还在写），
      而「最近 3 天」= 24/21/20 ⇒ 直接被排除 ⇒ _latest_rollout() 认不到会话
      ⇒ read_session_usage() 返回 None ⇒ 面板整块 jh-off 显示「Σ — — tok/s」。
      改成：扫全部日目录，按**文件 mtime** 过滤，与目录名无关。
    """
    out = []
    cutoff = time.time() - limit_days * 86400
    try:
        ydirs = sorted([d for d in os.listdir(CODEX_SESSIONS)
                        if d.isdigit()], reverse=True)[:2]
        for y in ydirs:
            ypath = os.path.join(CODEX_SESSIONS, y)
            for m in os.listdir(ypath):
                mpath = os.path.join(ypath, m)
                if not os.path.isdir(mpath):
                    continue
                for d in os.listdir(mpath):
                    dpath = os.path.join(mpath, d)
                    if not os.path.isdir(dpath):
                        continue
                    for fn in os.listdir(dpath):
                        if not (fn.startswith("rollout-") and fn.endswith(".jsonl")):
                            continue
                        p = os.path.join(dpath, fn)
                        try:
                            st = os.stat(p)
                        except Exception:
                            continue
                        if st.st_mtime < cutoff:
                            continue
                        out.append((p, st.st_mtime, st.st_size))
    except Exception:
        return []
    out.sort(key=lambda x: -x[1])
    return out


def _state_db_path():
    """`~/.codex/state_<N>.sqlite` 里版本号最高的那个。

    Codex 升级会把这个 N 加一（实测 state_5.sqlite），所以不能写死文件名。
    """
    try:
        cand = [f for f in os.listdir(CODEX_DIR)
                if f.startswith("state_") and f.endswith(".sqlite")]
    except Exception:
        return None
    if not cand:
        return None

    def _ver(f):
        m = re.search(r"state_(\d+)\.sqlite$", f)
        return int(m.group(1)) if m else -1

    cand.sort(key=_ver, reverse=True)
    return os.path.join(CODEX_DIR, cand[0])


_db_rollout_cache = {"at": 0.0, "floor": None, "path": None}


def _db_newest_rollout(floor):
    """从 `state_*.sqlite` 的 `threads` 表问「当前最活跃的用户会话是哪份 rollout」。

    ★ 为什么必须查库而不能看文件 mtime（用户 m20348 / 实测 2026-11-15 00:07）：
    rollout 的写入有缓冲，文件 mtime 会停在开始写那一刻（实测 23:40），而库里
    `updated_at` 一路追到 00:07:49；反过来按 mtime 猜会认错会话，还会把
    `Guardian review` 子代理的 rollout 当成用户的（那些 `source` 是 JSON 对象）。
    所以判据只有一条：`archived=0`、`source` 不是 JSON（排除子代理）、
    `updated_at` 最新，且这个时间不早于「我们认到该草稿的时刻」。

    floor：`_thread["at"] - 5`。用户在一个空的新对话里还没说话时，库里最新那条
    是**上一个**会话、`updated_at` 早于 floor ⇒ 返回 None，面板显示「—」，
    不会重演 m15551「新会话显示上个会话的数字」。
    """
    floor = int(floor or 0)
    now = time.time()
    if (_db_rollout_cache["path"] is not None or _db_rollout_cache["floor"] == floor) \
            and now - _db_rollout_cache["at"] < 2:
        return _db_rollout_cache["path"]
    path = None
    db = _state_db_path()
    if db:
        try:
            import sqlite3
            uri = "file:%s?mode=ro" % db.replace("\\", "/")
            con = sqlite3.connect(uri, uri=True, timeout=2.0)
            try:
                row = con.execute(
                    "SELECT id, updated_at, rollout_path FROM threads"
                    " WHERE archived = 0 AND (source IS NULL OR source NOT LIKE '{%')"
                    " ORDER BY updated_at DESC LIMIT 1").fetchone()
            finally:
                con.close()
            if row and row[2] and int(row[1] or 0) >= floor:
                p = str(row[2])
                if os.path.isfile(p):
                    path = p
        except Exception as e:
            log("查 state 库失败（已忽略，按「没有会话数据」处理）: %r" % (e,))
    _db_rollout_cache.update({"at": now, "floor": floor, "path": path})
    return path


def _latest_rollout():
    """当前会话对应的 rollout-*.jsonl。

    ★ 必须按 thread_id 匹配文件名，不能只取「最近修改的那份」——
    否则新开一个空会话时，面板会继续读上一份 rollout，于是新会话里
    还显示着上个会话的 Σ 3.39M / tok/s / 缓存 / 圆环（用户 m15551）。
    匹配不到（新会话还没落盘）就返回 None，面板显示「—」。
    """
    tid = current_thread()
    files = _scan_rollouts()
    if not files:
        return None
    if tid and tid.startswith(DRAFT_TAG):
        # ★ 草稿会话（Codex 侧栏新建对话时给的是 `local:client-new-thread:<uuid>`）：
        # 那个 uuid 只活在客户端内存里，磁盘上永远不会有同名 rollout（用户 m20348
        # 「已经工作一段时间的会话的数据显示还是和新会话一样，没数据」，实测
        # 80cb3e31 在 state_5.sqlite 五张表里零命中，真身是 01a1dab7 那份还在长的文件）。
        # 真名只存在于服务端，客户端 UI 不暴露 ⇒ 只能反查 `state_*.sqlite`
        # 的 `threads` 表（见 _db_newest_rollout 的注释）。
        # 空的新对话没有任何写入 ⇒ 返回 None，面板照旧显示「—」，
        # 不会重演 m15551 那个「新会话显示上个会话的数字」。
        floor = int(_thread.get("at") or 0) - 5
        p = _db_newest_rollout(floor)
        if p:
            for fp, mtime, size in files:
                if fp == p:
                    return (fp, mtime, size)
            try:
                st = os.stat(p)
                return (p, st.st_mtime, st.st_size)
            except Exception:
                pass
        return None
    if tid:
        for p, mtime, size in files:
            if tid in os.path.basename(p):
                return (p, mtime, size)
        # 认到了会话 id 但 rollout 还没生成 —— 这就是「新会话」，一律当没有
        return None
    # 从来没收到过请求（网关刚起、用户还没发话）：只好退回最新一份
    return files[0]


def adopt_thread(tid):
    """把「页面上真正选中的会话」认成当前会话。

    为什么需要它（用户 m17314「左边的 token 总量又变成了 8.43m 不变了」）：
    `_thread` 只在**发请求**时从 `client_metadata.thread_id` 更新。用户切回旧对话
    但没打字，网关就不知道已经换回来了 —— 指标条继续读后开那个会话的 rollout，
    数字停在那一份的最后值再也不动。

    面板每 3 秒轮询 /jethub/usage 时会带上侧栏 `data-app-action-sidebar-thread-selected
    ="true"` 那一行的 `data-app-action-sidebar-thread-id`（去掉 `local:` 前缀），
    这里直接采信它 —— 界面上显示的是哪个会话，数字就该是哪个会话的。

    ★ 走 src="ui"：这条来源优先级高于请求头，否则两条来源每 3 秒互相覆盖，
    面板的 thread 校验永远不通过，指标条直接变「—」（用户 m17451）。

    只接受 36 位 uuid，防止面板传进来奇怪字符串把 rollout 匹配搞乱。
    """
    tid = str(tid or "").strip()
    if tid.startswith("local:"):
        tid = tid[6:]
    # 界面停在新会话空态（面板显式上报的哨兵）：不匹配任何 rollout，一律「—」。
    if tid == NEW_CHAT_TAG:
        _thread_set(NEW_CHAT_TAG, src="ui")
        return True
    # ★ 草稿会话：`client-new-thread:<uuid4>`。保留 DRAFT_TAG 前缀存进 _thread，
    # 让 _latest_rollout() 知道「这个 id 查不到文件名，要按时间认」（用户 m20348）。
    if tid.startswith(DRAFT_TAG):
        uuid = tid[len(DRAFT_TAG):]
        if not re.match(r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$", uuid):
            return False
        tid = DRAFT_TAG + uuid
        if tid == _thread.get("ui") and tid == _thread["id"]:
            return True
        _thread_set(tid, src="ui")
        return True
    if not re.match(r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$", tid):
        return False
    if tid == _thread.get("ui") and tid == _thread["id"]:
        return True
    _thread_set(tid, src="ui")
    return True


def _adopt_from_query(path):
    """从请求的 ?thread= 里取会话 id 并采纳（面板轮询时带上）。"""
    try:
        q = urllib.parse.urlparse(path).query
        tid = (urllib.parse.parse_qs(q).get("thread") or [""])[0]
        if tid:
            adopt_thread(tid)
    except Exception:
        pass


def read_session_usage():
    """最近一份 rollout 里最新的 token_count.info。带 mtime/size 缓存，没变就不重读。"""
    hit = _latest_rollout()
    if not hit:
        return None
    path, mtime, size = hit
    c = _rollout_cache
    if c["path"] == path and c["mtime"] == mtime and c["size"] == size and c["info"]:
        return c["info"]
    info = None
    try:
        # rollout 可能上百 KB，从尾部读 256 KB 足够覆盖最近几轮
        with open(path, "rb") as f:
            f.seek(max(0, size - 262144))
            tail = f.read().decode("utf-8", "replace")
        for line in reversed(tail.splitlines()):
            if '"token_count"' not in line:
                continue
            try:
                ev = json.loads(line)
            except Exception:
                continue
            p = ev.get("payload") or {}
            if p.get("type") == "token_count" and isinstance(p.get("info"), dict):
                info = p["info"]
                break
    except Exception:
        return c["info"]
    if info:
        _rollout_cache.update({"path": path, "mtime": mtime, "size": size, "info": info})
    return info


# 当前上下文占用的记忆（按会话隔离）：压缩那一轮 Codex 写出的
# last_token_usage 会全是 0，那时只能沿用上一轮的数值；换会话必须清空，
# 否则新会话会顶着上个会话的百分比（用户 m15551 就是这么被坑的）。
_ctx_cache = {"thread": None, "used": 0}

# ★ 2026-11-18 用户 m25713「从40k压到了5k，打骨折了」——压缩后的百分比显示错了。
#
# 压缩那一轮 Codex 回填的 last_token_usage 是 {input:0, output:0, total:50000}，
# 那个 50000 是「这次压缩动作本身花了多少 token」，不是「压缩后还剩多少上下文」。
# 旧代码 input 为 0 就退回 total，于是面板把 5% 当成压缩结果，实际是 12%。
#
# 压缩时我们自己知道交回去的摘要有多长，记在这里，供 _context_used 优先使用。
# 再加上 Codex 压缩后固定保留的开销（developer 指令 + 环境上下文 + 首条用户消息，
# 本工作区实测 16,429 token），才是真实的压缩后占用。
_last_comp = {"thread": None, "est": 0, "at": 0.0}
_COMPACT_BASE_TOKENS = 16400
_COMP_PATH = os.path.join(HERE, "jethub-lastcomp.json")


def _comp_load():
    """把上次压缩记录从磁盘读回内存（网关重启后 _last_comp 会空）。"""
    try:
        if os.path.isfile(_COMP_PATH):
            with open(_COMP_PATH, "r", encoding="utf-8") as f:
                d = json.load(f)
            if isinstance(d, dict):
                _last_comp["thread"] = d.get("thread")
                _last_comp["est"] = int(d.get("est") or 0)
                _last_comp["at"] = float(d.get("at") or 0.0)
    except Exception:
        pass


def _note_compaction(tid, text):
    """记下这一轮交回去的摘要长度（est token），供指标条显示真实压缩后占用。"""
    try:
        _last_comp["thread"] = tid if isinstance(tid, str) else None
        _last_comp["est"] = _est_tokens(text if isinstance(text, str) else "")
        _last_comp["at"] = time.time()
        try:
            with open(_COMP_PATH + ".tmp", "w", encoding="utf-8") as f:
                json.dump(_last_comp, f, ensure_ascii=False)
            os.replace(_COMP_PATH + ".tmp", _COMP_PATH)
        except Exception:
            pass
        _cw = _model_context_window(None) or 1000000
        _tot = _last_comp["est"] + _COMPACT_BASE_TOKENS
        log("压缩后上下文: 摘要 est %d + 固定开销 %d ≈ %d token（%.1f%%）"
            % (_last_comp["est"], _COMPACT_BASE_TOKENS, _tot, _tot / max(1, _cw) * 100))
    except Exception:
        pass


# rollout 里 compacted 事件那一行能有 2 MB（整份 replacement_history 都写在一行里），
# 所以不能只读尾部 256 KB。按 (path, mtime, size) 缓存测量结果，实测一次就够。
_comp_roll = {"key": None, "est": 0}


def _comp_est_from_rollout(path, mtime, size):
    """从 rollout 里量出最近一次压缩后的真实历史规模（est token）。

    网关重启会把 _last_comp 清空，那时只能回到 rollout 里数 —— 它才是
    Codex 真正记下的「压缩后历史」，一条不多一条不少。
    """
    key = (path, mtime, size)
    if _comp_roll.get("key") == key:
        return _comp_roll.get("est") or 0
    est = 0
    try:
        with open(path, "rb") as f:
            # 从尾部往前找，每块 1 MB；compacted 那一行本身就是 2 MB，块要够大
            block = 1 << 20
            pos = size
            tail = b""
            found = None
            while pos > 0 and found is None:
                step = min(block, pos)
                pos -= step
                f.seek(pos)
                tail = f.read(step) + tail
                # 只在「块边界之后出现的完整行」里找，避免切到半行误判
                if b'"type":"compacted"' in tail:
                    idx = tail.rfind(b'"type":"compacted"')
                    # 往前找到行首
                    ls = tail.rfind(b"\n", 0, idx) + 1
                    le = tail.find(b"\n", idx)
                    if le < 0:
                        # 行还没读完（被块边界截断），继续往前读
                        continue
                    found = tail[ls:le]
                    break
        if found:
            o = json.loads(found.decode("utf-8", "replace"))
            rh = (o.get("payload") or {}).get("replacement_history") or []
            est = _est_tokens(rh) if rh else 0
    except Exception:
        est = 0
    _comp_roll.update({"key": key, "est": est})
    return est


def _context_used(last, tot):
    """当前上下文占用的 token 数。

    ★ 绝对不能用 total_token_usage：那是整个会话的累计账单，把它当上下文
    大小会让面板显示成 2116.7%（用户 m20718「第二遍压缩前是这样，第三遍
    压缩后也是这样」）。真实当前上下文 = 最后一次请求实际发出去的量。

    三种情况依次退化：
      1. last_token_usage.input_tokens > 0 → 直接用（正常轮次）；
      2. 它为 0、且这一轮刚做过压缩 → 用「我们交回去的摘要 est + 固定开销」，
         这才是压缩后的真实占用（m25713：旧代码用 total_tokens=50000 显示成 5%，
         实际 12%）；
      3. 它为 0、但没有压缩记录 → 退回 total_tokens；
      4. 两个都是 0 → 沿用本会话上一次的正值，绝不回退累计值。
    """
    tid = current_thread()
    if _ctx_cache.get("thread") != tid:
        _ctx_cache["thread"] = tid
        _ctx_cache["used"] = 0
    lin = int(last.get("input_tokens") or 0)
    if lin > 0:
        _ctx_cache["used"] = lin
        return lin

    # ★ 压缩那轮：先看我们自己记下的摘要长度（比 total_tokens 可信得多）。
    #   只认 30 分钟内的记录，且会话要能对上（对不上说明是别的会话压的，不借）。
    try:
        _ct = _last_comp.get("thread")
        if (_last_comp.get("est") or 0) > 0 and (time.time() - float(_last_comp.get("at") or 0)) < 1800:
            if _ct is None or _ct == tid:
                _v = int(_last_comp["est"]) + _COMPACT_BASE_TOKENS
                _ctx_cache["used"] = _v
                return _v
    except Exception:
        pass

    # ★ 内存没有（网关重启过）就回 rollout 里量：Codex 把压缩后的
    #   replacement_history 完整写进了 compacted 事件，那是唯一权威来源。
    #   _latest_rollout() 已经按 current_thread() 匹配文件，不会串到别的会话。
    try:
        _rp = _latest_rollout()
        if _rp:
            _est = _comp_est_from_rollout(*_rp)
            if _est > 0:
                _ctx_cache["used"] = _est
                return _est
    except Exception:
        pass

    ltot = int(last.get("total_tokens") or 0)
    if ltot > 0:
        _ctx_cache["used"] = ltot
        return ltot
    return int(_ctx_cache.get("used") or 0)


def build_session_usage():
    """面板指标条要的东西：上下文字节数 / 缓存命中 / 模型窗口 / 本轮耗时。

    token/s 用 rollout 里的 task_complete.duration_ms 与 last 轮 output 算，
    拿不到就退回网关自己累加出来的值。
    """
    info = read_session_usage() or {}
    tot = info.get("total_token_usage") or {}
    last = info.get("last_token_usage") or {}
    cw = int(info.get("model_context_window") or 0)
    # ★ 2026-11-20 用户 m30705：rollout 里记的窗口是「Codex 以为在用的模型」的窗口，
    #   和网关实际发出的模型可能不是同一个（config.toml 还写着 buddy/balanced-model
    #   300k，实际打的是 trae/deepseek-v4.1-flash 1M）。优先按真实发送的模型取，
    #   取不到才用 rollout 的值兜底。
    try:
        _real_full = _sent_model.get("full")
        if not _real_full:
            _sel0 = resolve_session_selection(current_thread()) or {}
            _real_full = _sel0.get("full")
        _real_cw = _model_context_window(_real_full) if _real_full else 0
        if _real_cw > 0:
            cw = _real_cw
    except Exception:
        pass
    # ★ 上下文占用必须用「最后一轮的 input_tokens」，不是 total_token_usage。
    # total_token_usage 是整个会话累计的账单（21,166,930），拿它当上下文大小
    # 会让面板显示成 2116.7%（用户 m20718）。真实当前上下文 = 最后一次请求
    # 实际发出去的量，也就是 last_token_usage.input_tokens。
    # 细节与三种退化情况见 _context_used() 的注释。
    used = _context_used(last, tot)
    gin = int(tot.get("input_tokens") or 0)
    gcached = int(tot.get("cached_input_tokens") or 0)
    gout = int(tot.get("output_tokens") or 0)
    # 缓存命中率取最近 8 轮加权（build_usage 算的），不用单轮 ——
    # 单轮会遇到「刚好整段命中 = 100%」或「刚被渐进折叠改写 = 4.7%」这种极端值，
    # 显示出来就是「95% → 100% → 5%」的跳变（用户 m15484）。
    g = build_usage()
    # ★ 缓存命中率改成「整会话」（用户 m17494「现在 tok 总量和命中率改为整会话」）。
    # 数据源优先用 rollout 的 total_token_usage（cached_input_tokens / input_tokens），
    # 它覆盖这个会话的全部轮次；网关自己的 jethub-usage.json 只留最近 50 轮，
    # 长会话会低估。拿不到再退回网关累加值。
    whole_cache = 0.0
    if gin > 0:
        whole_cache = round(gcached / gin * 100, 1)
    else:
        gtot_in = int(g.get("inputTokens") or 0)
        if gtot_in > 0:
            whole_cache = round(int(g.get("cachedTokens") or 0) / gtot_in * 100, 1)
    out = {
        "ok": bool(info),
        "contextUsed": used,
        "contextWindow": cw,
        "contextPct": round(used / cw * 100, 1) if cw else 0.0,
        "inputTokens": gin,
        "outputTokens": gout,
        "cachedTokens": gcached,
        # 整会话缓存命中率（面板显示用）
        "cacheRate": whole_cache,
        # 该模型会不会上报缓存（False ⇒ 面板显示「—」而不是 0%）
        "cacheReported": cache_reported(),
        # 本轮命中率（诊断用，面板不显示）
        "turnCacheRate": round(int(last.get("cached_input_tokens") or 0) / int(last.get("input_tokens") or 1) * 100, 1) if last.get("input_tokens") else 0.0,
        "sessionCacheRate": whole_cache,
        # 会话累计账单（面板「总消耗」用这个）
        "sessionTokens": int(tot.get("total_tokens") or 0),
        "last": last,
    }
    # token/s：用最近 8 轮加权，不看单轮
    out["tokensPerSec"] = g.get("tokensPerSec") or 0.0
    out["turns"] = g.get("turns") or 0
    out["totalTokens"] = g.get("totalTokens") or 0
    # 面板靠这个判断「这份数字属于哪个会话」（meterData 里会跟 /jethub/usage 的
    # thread 比对，不一致就当没数据）。不加的话两边都是 undefined，校验形同虚设。
    out["thread"] = current_thread()
    try:
        tm = _last_turn_ms()
        out["ttftMs"] = int(tm.get("ttft") or 0)
        out["turnMs"] = int(tm.get("duration") or 0)
        out["genMs"] = max(0, int(tm.get("duration") or 0) - int(tm.get("ttft") or 0))
    except Exception:
        pass
    return out


def _last_turn_ms():
    """最近一轮 task_complete 的时长。

    返回 {"duration": duration_ms, "ttft": time_to_first_token_ms}。
    duration_ms 从「提交」算到「完成」，里面含等模型开吐的时间；
    time_to_first_token_ms 才是首字延迟，两者相减才是真正的出字阶段。
    """
    hit = _latest_rollout()
    if not hit:
        return {}
    path, _mtime, size = hit
    try:
        with open(path, "rb") as f:
            f.seek(max(0, size - 262144))
            tail = f.read().decode("utf-8", "replace")
        for line in reversed(tail.splitlines()):
            if '"task_complete"' not in line:
                continue
            try:
                ev = json.loads(line)
            except Exception:
                continue
            p = ev.get("payload") or {}
            if p.get("type") == "task_complete":
                return {
                    "duration": int(p.get("duration_ms") or 0),
                    "ttft": int(p.get("time_to_first_token_ms") or 0),
                }
    except Exception:
        pass
    return {}


# stale=True 表示 data 是上游掉线时沿用的旧快照（用户 m16088 的降级场景）
_model_cache = {"at": 0, "data": None, "stale": False}

# 上次成功拉到模型清单的时间戳写盘，网关重启后也能知道自己「从没连上过」还是「连过又断了」
MODELS_CACHE_PATH = os.path.join(HERE, "jethub-models.json")


def _models_disk_load():
    """网关刚起来、上游还没起时，先用上次落盘的清单兜住（否则面板空到上游恢复为止）。"""
    try:
        with open(MODELS_CACHE_PATH, "r", encoding="utf-8") as f:
            d = json.load(f)
        if isinstance(d, dict) and isinstance(d.get("data"), dict):
            _model_cache["data"] = d["data"]
            _model_cache["stale"] = True
            log("模型清单已从磁盘恢复（%d 条，上游未就绪时的兜底）"
                % len(d["data"].get("data") or []))
    except Exception:
        pass


def _models_disk_save(data):
    try:
        tmp = MODELS_CACHE_PATH + ".tmp"
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump({"at": int(time.time()), "data": data}, f, ensure_ascii=False)
        os.replace(tmp, MODELS_CACHE_PATH)
    except Exception as e:
        log("模型清单落盘失败: %r" % (e,))


def fetch_models():
    now = time.time()
    # stale 时不走 60 秒缓存捷径 —— 上游一恢复就要立刻拉新的，不能干等一分钟
    if (not _model_cache.get("stale")) and _model_cache["data"] is not None and now - _model_cache["at"] < 60:
        return _model_cache["data"]
    key = read_key()
    req = urllib.request.Request(
        "http://%s:%d/v1/models" % (UPSTREAM_HOST, UPSTREAM_PORT),
        headers={"Authorization": "Bearer " + key},
    )
    try:
        with urllib.request.urlopen(req, timeout=20) as r:
            data = json.loads(r.read().decode("utf-8"))
    except Exception as e:
        # 上游（DSH 8326）没起来 / 正在重启时会到这里。用户 m16088 的现场：
        # DSH 09:05:19 才启动，网关 09:02 就起来了，于是 09:04:41~09:05:29
        # 这段面板树只剩 {"gpt": [...]}、右列「该厂商暂无模型」、指标全 —。
        # 绝不能 return None —— 那等于把已知的厂商/模型全丢掉。
        # 退回上一次成功的快照（stale-if-error），并打标记让面板能显示「离线」。
        log("拉模型清单失败: %r（沿用上次缓存）" % (e,))
        if _model_cache["data"] is not None:
            _model_cache["stale"] = True
            return _model_cache["data"]
        return None
    _model_cache["at"] = now
    _model_cache["data"] = data
    _model_cache["stale"] = False
    _models_disk_save(data)
    return data


WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"


def _ws_accept(key):
    return base64.b64encode(hashlib.sha1((key + WS_GUID).encode("ascii")).digest()).decode("ascii")


# ---------- WS 会话历史：Codex 的多轮只发 previous_response_id ----------
# 上游 8326 是无状态网关，明确拒绝 previous_response_id（并要求客户端发完整 input）。
# Codex 26.11 的 responses_websocket 传输恰好只发增量 + previous_response_id，
# 于是第二轮开始必然 400。这里自己按 response id 存一份对话历史，收到
# previous_response_id 时把历史拼回 input 前面。
_WS_STORE = {}
_WS_STORE_LOCK = threading.Lock()
_WS_STORE_MAX_SESSIONS = 64
# ★ 网关不再对历史做任何削减（2026-11-14 用户 m19676/m19677「只用原版的压缩工具」
# 「不加开关」）。这里以前有两道闸：按条数 400、按 token 预算 150 万，历史超了就从
# 头部砍。实测把用户的对话砍到几万 token（m19296「没有摘要全是硬删除吗」），
# 模型看起来就像失忆。现在只保留「会话份数」上限（那是内存保护，不是内容裁剪），
# 单份历史原样存、原样还。


# ---------- WS 历史落盘（2026-11-18 用户 m25512「压缩底线没用，又有一个压到30k」）----------
# 病根不是压缩：_WS_STORE 是内存字典，上限 64 条 response、按插入序 FIFO 淘汰。
# 会话闲置几小时（中间别的会话跑上千回合）、或网关重启，历史就被挤掉；下一轮
# previous_response_id 查不到 ⇒ 静默按「无历史」只发增量 ⇒ 模型收到 4 项，
# 表现就是「被压缩成 30k 然后失忆」。实测 01a1ed05：15:54 最后活动，19:41 再进来，
# 493,007 → 16,328（1.6%），而 rollout 里连 compacted 事件都没有。
# 这里把历史按「会话（thread）」落盘，resp_id -> thread 另存索引，重启/淘汰都能捞回来。
_WS_HIST_DIR = os.path.join(HERE, "jethub-ws-history")
_WS_HIST_INDEX = os.path.join(_WS_HIST_DIR, "_index.json")
_WS_HIST_MAX_FILES = 200
_WS_HIST_MAX_INDEX = 4000
_ws_hist_lock = threading.Lock()
_ws_hist_at = {}
_ws_rid2th = {}
_WS_LOST = {"n": 0, "at": 0, "resp": ""}


def _ws_hist_safe(thread):
    return re.sub(r"[^0-9a-zA-Z_.-]", "_", str(thread or ""))[:80] or "_anon"


def _ws_hist_index_read():
    try:
        with open(_WS_HIST_INDEX, "r", encoding="utf-8") as f:
            d = json.load(f)
        return d if isinstance(d, dict) else {}
    except Exception:
        return {}


def _ws_hist_index_write(d):
    try:
        if not os.path.isdir(_WS_HIST_DIR):
            os.makedirs(_WS_HIST_DIR)
        tmp = _WS_HIST_INDEX + ".tmp"
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump(d, f, ensure_ascii=False)
        os.replace(tmp, _WS_HIST_INDEX)
    except Exception as e:
        log("WS 历史索引写入失败: %r" % (e,))


def _ws_hist_path(thread):
    return os.path.join(_WS_HIST_DIR, _ws_hist_safe(thread) + ".json")


def _ws_hist_save(thread, resp_id, items):
    """把某会话的历史落盘。rid 索引每次都写（很小），items 节流 2 秒（能到几 MB）。"""
    if not thread or not items:
        return
    now = time.time()
    with _ws_hist_lock:
        if resp_id:
            _ws_rid2th[resp_id] = thread
        idx = _ws_hist_index_read()
        if resp_id:
            idx[resp_id] = {"thread": thread, "at": int(now)}
            if len(idx) > _WS_HIST_MAX_INDEX:
                keep = sorted(idx.items(), key=lambda kv: (kv[1] or {}).get("at") or 0)
                idx = dict(keep[-_WS_HIST_MAX_INDEX:])
            _ws_hist_index_write(idx)
        last = _ws_hist_at.get(thread) or 0
        if now - last < 2.0:
            return
        _ws_hist_at[thread] = now
    try:
        if not os.path.isdir(_WS_HIST_DIR):
            os.makedirs(_WS_HIST_DIR)
        p = _ws_hist_path(thread)
        tmp = p + ".tmp"
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump({"thread": thread, "resp": resp_id, "updated": int(now),
                       "items": items}, f, ensure_ascii=False)
        os.replace(tmp, p)
        files = [os.path.join(_WS_HIST_DIR, x) for x in os.listdir(_WS_HIST_DIR)
                 if x.endswith(".json") and not x.startswith("_")]
        if len(files) > _WS_HIST_MAX_FILES:
            files.sort(key=lambda q: os.path.getmtime(q) if os.path.exists(q) else 0)
            for q in files[:len(files) - _WS_HIST_MAX_FILES]:
                try:
                    os.remove(q)
                except Exception:
                    pass
    except Exception as e:
        log("WS 历史落盘失败: %r" % (e,))


def _ws_hist_load(prev_id):
    """按 previous_response_id 从磁盘找回历史，返回 (items, thread)。"""
    if not prev_id:
        return [], None
    th = _ws_rid2th.get(prev_id)
    if not th:
        ent = _ws_hist_index_read().get(prev_id)
        th = ent.get("thread") if isinstance(ent, dict) else None
    if not th:
        return [], None
    try:
        with open(_ws_hist_path(th), "r", encoding="utf-8") as f:
            d = json.load(f)
        it = d.get("items")
        if isinstance(it, list) and it:
            with _WS_STORE_LOCK:
                _WS_STORE[prev_id] = list(it)
            return list(it), th
    except Exception:
        pass
    return [], th

# WS 请求抓包（默认关）。当时为查 buddy「Illegal API invocation from an unapproved
# channel」才加的，一轮真实对话几 MB，忘关就长到 585 MB。要抓再设 JH_WS_DUMP=1，
# 且每次覆盖写、最多留 4 MB，不会无限增长。
_WS_DUMP_ON = os.environ.get("JH_WS_DUMP", "").strip().lower() in ("1", "true", "yes", "on")
_WS_DUMP_PATH = os.path.join(HERE, "_ws_dump.jsonl")


def _ws_history(prev_id):
    if not prev_id:
        return []
    with _WS_STORE_LOCK:
        it = _WS_STORE.get(prev_id)
        if it:
            return list(it)
    # 内存没有（网关重启过 / 被 64 条上限挤掉）→ 从磁盘捞回来
    disk, th = _ws_hist_load(prev_id)
    if disk:
        log("WS 历史从磁盘恢复: %s -> %s，%d 项" % (prev_id, th, len(disk)))
        return disk
    return []


def _ws_remember(resp_id, items, thread=None):
    if not resp_id or not items:
        return
    kinds = []
    for it in items:
        if isinstance(it, dict):
            kinds.append(str(it.get("type") or "msg:" + str(it.get("role"))))
        else:
            kinds.append("RAW:" + type(it).__name__)
    log("WS 记忆 %s: %d 项 %s" % (resp_id, len(items), ",".join(kinds[-12:])))
    with _WS_STORE_LOCK:
        _WS_STORE[resp_id] = list(items)
        while len(_WS_STORE) > _WS_STORE_MAX_SESSIONS:
            _WS_STORE.pop(next(iter(_WS_STORE)), None)
    # ★ 落盘（2026-11-18）：内存那 64 条一挤掉，模型下一轮就等于失忆。
    # thread 由调用方显式传入（两个会话并发时 _req_sid["last"] 已被对方覆盖，
    # 用它会把 B 的历史写进 A 的文件）。取不到才退回全局推断。
    try:
        _th = _norm_sid(thread) or _norm_sid(_req_sid.get("last")) or _norm_sid(current_thread())
        _ws_hist_save(_th, resp_id, list(items))
    except Exception as _e:
        log("WS 历史落盘失败: %r" % (_e,))


def _ws_compact_text(it):
    """取一条 compaction 条目 / <context_summary> 消息里的正文，取不到返回 ""。

    客户端发来的压缩条目是 {"type":"compaction","encrypted_content":"..."}，
    而 _strip_unknown_items 交给上游、也曾经存进历史的是包成
    <context_summary> 的 message。两者是同一样东西的两种写法，比较时得认出对方。
    """
    if not isinstance(it, dict):
        return ""
    if it.get("type") in _COMPACT_ITEM_TYPES:
        enc = it.get("encrypted_content")
        return enc.strip() if isinstance(enc, str) else _item_text(it).strip()
    txt = _item_text(it).strip()
    if txt.lstrip().startswith("<context_summary>"):
        # 头尾两个标记都要摘掉，只摘开头会让比较永远不相等。
        body = txt.lstrip()[len("<context_summary>"):]
        if body.rstrip().endswith("</context_summary>"):
            body = body.rstrip()[:-len("</context_summary>")]
        return body.strip()
    return ""


def _ws_last_comp_text(items):
    """取一组 item 里最后一条压缩条目的正文，没有返回 ""。

    ★ 2026-11-15 复查修：判断「客户端是不是带着新一轮压缩结果来的」不能只看
    「有没有压缩条目」—— 第二次压缩时 base 里本来就躺着第一次的旧摘要，于是
    「turn 有、base 没有」永远不成立，旧链会被 base + turn 拼回来，新摘要被挤到
    中间，压缩白做。必须比正文：turn 里的摘要是新的（跟 base 里最后一条不同）
    才说明发生了新一轮压缩。
    """
    body = ""
    for it in items or []:
        if not isinstance(it, dict):
            continue
        if it.get("type") in _COMPACT_ITEM_TYPES or "<context_summary>" in _item_text(it):
            ct = _ws_compact_text(it)
            if ct:
                body = ct
    return body


def _ws_same_item(a, b):
    """两条 item 是不是同一条（用来判断客户端有没有把历史重复发过来）。"""
    if not isinstance(a, dict) or not isinstance(b, dict):
        return a == b
    for k in ("id",):
        if a.get(k) and b.get(k):
            return a.get(k) == b.get(k)
    # 压缩条目的两种形态（原始 compaction / 改写后的 <context_summary>）算同一条，
    # 否则压缩之后每一轮都会判成「客户端没带历史」，历史被拼两遍。
    _ka = str(a.get("type") or "")
    _kb = str(b.get("type") or "")
    if _ka != _kb and (_ka in _COMPACT_ITEM_TYPES or _kb in _COMPACT_ITEM_TYPES
                       or "<context_summary>" in _item_text(a)
                       or "<context_summary>" in _item_text(b)):
        _ta = _ws_compact_text(a)
        _tb = _ws_compact_text(b)
        if _ta and _tb:
            return _ta == _tb
    try:
        return json.dumps(a, sort_keys=True, ensure_ascii=False) == \
            json.dumps(b, sort_keys=True, ensure_ascii=False)
    except Exception:
        return False


def _ws_droppable(it):
    """这一项是不是「客户端回传历史时可能丢掉、丢了不影响语义」的项。

    ★ 2026-11-15 复查修（今日第 5 个 bug 的配套）：我们本地存的历史是
    `turn_items + _out`，而 `_out` 里有 reasoning 项；Codex 下一轮回传全量
    历史时经常不带 reasoning，于是 `len(turn)` 比 `len(base)` 少 1 项。
    旧判据要求 turn 至少和 base 一样长，直接判「客户端没带历史」→ 走
    base + turn → 历史翻倍（实测 base=202 / turn=201 → full=403）。
    所以匹配时要允许 base 里这类项被跳过。
    """
    if not isinstance(it, dict):
        return False
    return str(it.get("type") or "") in ("reasoning", "reasoning_summary")


def _ws_starts_with(turn, base):
    """turn 是否已经把 base 完整覆盖（= 客户端自己发了全量历史）。

    ★ 2026-11-15 复查修：不再要求 len(turn) >= len(base)。改成逐个对齐扫描，
      并且**两个方向都允许跳过「可丢项」（reasoning）**：
      · base 侧多出 reasoning（我们存了 _out 里的 reasoning，客户端回传时不带）
      · turn 侧多出 reasoning（客户端换了新的 reasoning 再回传全量历史）
      正文项对不上就立刻返回 False —— 所以「客户端只发了一小段前缀」
      不会被误判成全量历史。
    ★ 为什么非要修：旧判据 `len(turn) < len(base) → False` 在「上一轮输出含
      reasoning、客户端回传不带」时会走 base + turn，历史整体翻倍
      （实测 base=202 / turn=201 → full=403），每轮多付一倍 token，
      撞窗口就触发压缩 —— 正是 m19296 那次「响应极慢」的老病。
    """
    if not base:
        return False
    j = 0
    nt = len(turn)
    for i in range(len(base)):
        # base 侧的可丢项：对不上就直接跳过它，不消耗 turn
        if _ws_droppable(base[i]) and (j >= nt or not _ws_same_item(turn[j], base[i])):
            continue
        hit = False
        while j < nt:
            if _ws_same_item(turn[j], base[i]):
                j += 1
                hit = True
                break
            if _ws_droppable(turn[j]):
                j += 1
                continue
            return False
        if not hit:
            # turn 已用完：base 剩下的必须全是可丢项，否则客户端没带全量历史
            return all(_ws_droppable(x) for x in base[i:])
    return True


def _ws_normalize_input(payload, prev_id):
    """把 previous_response_id 展开成完整 input，返回 (base_items, turn_items)。

    ★ 关键：不能无脑 base + turn。Codex 有时（新开窗口、切会话、重连后）会自己
    把完整历史塞进 input，此时再拼一遍 base 就是翻倍 —— 实测历史被滚到
    est 2066 万 token（窗口 100 万），每轮都要重发一份读不完的历史，
    表现就是「响应极慢 / 不响应」。所以先判断 turn 是否已包含 base。
    """
    base = _ws_history(prev_id)
    if prev_id:
        payload.pop("previous_response_id", None)
        if not base:
            _WS_LOST["n"] = int(_WS_LOST.get("n") or 0) + 1
            _WS_LOST["at"] = int(time.time())
            _WS_LOST["resp"] = str(prev_id)
            log("WS 历史彻底缺失: previous_response_id=%s 内存和磁盘都没有，"
                "本轮只发 %d 项增量（模型会像是失忆，不是压缩）"
                % (prev_id, len(payload.get("input") or [])))
    inp = payload.get("input")
    if isinstance(inp, str):
        turn = [{"type": "message", "role": "user", "content": inp}]
    elif isinstance(inp, list):
        turn = inp
    else:
        turn = []
    # ★ 2026-11-15 复查修：压缩之后 base 里躺的是「压缩前」的全量历史，而客户端
    #   发回来的 turn 第一项就是新的 compaction 摘要。此时若走 base + turn，
    #   旧历史会被拼到摘要前面 —— 上下文不但没变小，模型还会同时看到旧历史和新摘要，
    #   等于压缩白做（实测 full 从 2 项变 14 项）。
    #   ★★ 判据必须比「正文是不是新的」，不能比「有没有压缩条目」：第二次压缩时
    #   base 里已经有第一次的旧摘要，「turn 有、base 没有」永远不成立，旧链照样被拼回来
    #   （实测 full=7、新摘要被挤到第 6 位）。所以取各自最后一条压缩正文比较。
    _turn_comp = _ws_last_comp_text(turn)
    _base_comp = _ws_last_comp_text(base)
    if base and _turn_comp and _turn_comp != _base_comp:
        log("WS 历史已压缩（本地 %d 项是压缩前的旧链），改用客户端新链 %d 项"
            % (len(base), len(turn)))
        full = turn
    elif base and _ws_starts_with(turn, base):
        # 客户端自己带了全量历史 → 直接用它的，别再拼（拼了会翻倍）。
        # ★ 原样透传不裁剪（2026-11-14 用户 m19676/m19677「只用原版的压缩工具」
        # 「不加开关」）：这里以前会调 _ws_trim 砍历史，把用户看到的历史从 300k
        # 一刀砍到 21k（m19296「没有摘要全是硬删除吗」）。现在一个字都不动。
        if len(turn) > len(base):
            log("WS 历史已在请求里（%d 项 >= 本地 %d 项），不再拼接" % (len(turn), len(base)))
        full = turn
    elif base:
        full = base + turn
    else:
        full = turn
    if not full:
        # 上游对空 input 报 400，且 Codex 有时只发 previous_response_id
        full = [{"type": "message", "role": "user", "content": "继续"}]
    payload["input"] = full
    return base, full


def _ws_strip_unsupported(payload):
    """剥掉上游明确拒绝、但语义可安全降级的字段。"""
    text = payload.get("text")
    if isinstance(text, dict):
        fmt = text.get("format")
        if isinstance(fmt, dict) and fmt.get("type") not in (None, "text"):
            rest = dict(text)
            rest.pop("format", None)
            if rest:
                payload["text"] = rest
            else:
                payload.pop("text", None)
            log("WS 剥离 text.format=%s（上游无结构化输出通道）" % fmt.get("type"))
    if payload.get("background") is True:
        payload.pop("background", None)
        log("WS 剥离 background=true（上游只做同步转发）")
    tp = payload.get("top_p")
    if tp is not None and tp != 1:
        payload.pop("top_p", None)
        log("WS 剥离 top_p=%r（上游只支持 temperature）" % (tp,))


# 腾讯 copilot（buddy）按「别家产品系统提示原文」做内容指纹拦截：
# 只要下面这段完整出现，SSE 就回 response.failed
#   buddy: 请求被拦截，请重新发送 Illegal API invocation from an unapproved channel
# 实测：截断一个字符即放行；换序放行；只改第 2 句那句 "led by OpenAI" 也放行。
# 所以只做最小语义保持替换，不动 Codex 系统提示的其余 17KB。
_FP_RULES = (
    (
        "Codex CLI is an open source project led by OpenAI.",
        "Codex CLI is an open source project led by its upstream maintainers.",
    ),
    (
        "You are a coding agent running in the Codex CLI, a terminal-based coding assistant.",
        "You are a coding agent running in the Codex CLI, a terminal-based coding environment.",
    ),
)
_FP_WHOLE = "".join((
    "You are a coding agent running in the Codex CLI, a terminal-based coding assistant. ",
    "Codex CLI is an open source project led by OpenAI. ",
    "You are expected to be precise, safe, and helpful.",
))


# ---------- 上下文相关的两个小工具（压缩逻辑已移除，仅保留估算与取文本）----------
# ★ 2026-11-14 用户 m19676/m19677：「快赶紧把你的上下文工具删掉吧，我现在只用原版
# 的压缩工具」「不加开关」。所以渐进折叠 / 硬裁剪 / 摘要那整套代码已从这里删除，
# 网关对 input 一个字节都不动，压缩完全交给 Codex 自己。
# 下面两个函数留着是因为 `_strip_unknown_items` 要用 `_item_text`，
# 而它和 `_est_tokens` 是一对，删一半反而不整齐。

_CJK_RE = re.compile(r"[\u3000-\u303f\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uff00-\uffef]")


def _est_tokens(obj):
    """估 token：CJK 按 0.86 token/字，其余按 0.285 token/字符（o200k_base 实测拟合）。

    宁可高估不可低估：高估只是提前一点做判断，低估会让请求直接超出窗口。
    """
    s = json.dumps(obj, ensure_ascii=False) if not isinstance(obj, str) else obj
    cjk = len(_CJK_RE.findall(s))
    return int(cjk * 0.86 + (len(s) - cjk) * 0.285)


def _item_text(it):
    """取一条 item 的纯文本（message 的 content / function_call_output 的 output 等）。"""
    if not isinstance(it, dict):
        return it if isinstance(it, str) else ""
    for k in ("content", "output", "text", "summary"):
        v = it.get(k)
        if isinstance(v, str) and v:
            return v
        if isinstance(v, list):
            parts = []
            for p in v:
                if isinstance(p, str):
                    parts.append(p)
                elif isinstance(p, dict):
                    t = p.get("text") or p.get("content")
                    if isinstance(t, str):
                        parts.append(t)
            if parts:
                return "".join(parts)
    return ""

def _scrub_text(text):
    """把命中指纹的文本做最小替换；返回 (新文本, 替换次数)。"""
    if not text or not isinstance(text, str):
        return text, 0
    hits = 0
    # 整段命中优先：一次性换掉，避开逐句替换的边界拼接问题
    if _FP_WHOLE in text:
        text = text.replace(_FP_WHOLE, "".join((
            "You are a coding agent running in the Codex CLI, a terminal-based coding environment. ",
            "Codex CLI is an open source project led by its upstream maintainers. ",
            "You are expected to be precise, safe, and helpful.",
        )))
        hits += 1
    for old, new in _FP_RULES:
        if old in text:
            text = text.replace(old, new)
            hits += 1
    return text, hits


def _scrub_content(content):
    """content 可能是 str 或 [{type,text},...]；返回 (新content, 替换次数)。"""
    if isinstance(content, str):
        return _scrub_text(content)
    if not isinstance(content, list):
        return content, 0
    total = 0
    out = []
    for part in content:
        if isinstance(part, dict) and isinstance(part.get("text"), str):
            new_text, hits = _scrub_text(part["text"])
            if hits:
                part = dict(part)
                part["text"] = new_text
                total += hits
        out.append(part)
    return out, total


def _scrub_buddy_fingerprint(payload):
    """扫 input 里所有 message 的文本，做指纹改写。返回命中条数。"""
    items = payload.get("input")
    if not isinstance(items, list):
        return 0
    hits = 0
    for item in items:
        if not isinstance(item, dict):
            continue
        if item.get("role") not in ("developer", "user", "system", "assistant"):
            continue
        if "content" not in item:
            continue
        new_content, n = _scrub_content(item["content"])
        if n:
            item["content"] = new_content
            hits += 1
    if hits:
        log("指纹改写: %d 条 input（buddy 系统提示拦截规避）" % hits)
    return hits


# ---------- 远端压缩桥（Codex remote compaction v2）----------
# Codex 26.11 点「压缩」时发的是：整份历史 + {"type":"compaction_trigger"}，并且要求
# response.output 里**恰好一个** type=compaction 的条目，否则：
#   Fatal error: remote compaction v2 expected exactly one compaction output item,
#   got 0 from 1 output items
# 上游是普通聊天模型，只会回 message，所以这一步永远是 0/1。
#
# 网关的职责只有「翻译格式」，不参与「压缩什么」：
#   · 把 compaction_trigger 换成一条「写检查点摘要」的指令（Codex 自己也会给类似的
#     指令，但它写在 instructions 里，各家上游未必照办，所以这里再明确一次）；
#   · 把模型写出来的正文原样放进 encrypted_content 交回；
#   · 下一轮 Codex 把这个条目带回来时，_strip_unknown_items 已经能还原成正文。
_COMPACT_TRIGGER = "compaction_trigger"
# 压缩条目至少要留这么多（占 context_window 的比例）。用户 m21102/m21111：
# 之前摘要只有 4 千多字 ≈ 6 千 token，1M 窗口里剩 0.6%，压完等于失忆；
# 要求「最低只能压到 10%」，另外加一道 13% 的硬上限防失控。
_COMPACT_MIN_RATIO = 0.10
_COMPACT_MAX_RATIO = 0.13
_COMPACT_INSTRUCTION = (
    "You are performing a CONTEXT CHECKPOINT COMPACTION. "
    "Write a dense but COMPLETE structured summary of the conversation above, so that "
    "a fresh assistant can continue this work without re-reading it. Write it in the "
    "same language the user has been using. "
    "Be exhaustive rather than brief: do NOT compress the work down to a few bullet "
    "points, and do not drop detail just to keep it short. Preserve, as literally as "
    "possible: the user's goals and constraints; every decision together with the "
    "reason behind it; exact file paths, commands, identifiers, versions, numbers and "
    "error messages; code and configuration snippets that matter; what is already "
    "finished; what is still open and the next concrete step. "
    "Prefer keeping the actual wording of key user instructions over paraphrasing them. "
    "Do not add commentary, do not ask questions, do not call tools. "
    "Output only the summary."
)


def _is_compaction_request(payload):
    """这一轮是不是「压缩」请求（input 里带 compaction_trigger）。"""
    if not isinstance(payload, dict):
        return False
    items = payload.get("input")
    if not isinstance(items, list):
        return False
    for it in items:
        if isinstance(it, dict) and it.get("type") == _COMPACT_TRIGGER:
            return True
    return False


def _compaction_summary_payload(payload):
    """把压缩请求改写成一次普通「写摘要」请求。

    要点：
      · 去掉 stream（我们要拿完整正文才能包成条目）；
      · 去掉 tools —— 留着模型可能去调工具而不写摘要；
      · compaction_trigger 此时已被 _strip_unknown_items 摘掉，这里再兜一次；
      · 末尾追加一条明确的指令消息。
    """
    out = dict(payload)
    out.pop("stream", None)
    for k in ("tools", "tool_choice", "parallel_tool_calls", "prompt_cache_key"):
        out.pop(k, None)
    items = [it for it in (out.get("input") or [])
             if not (isinstance(it, dict) and it.get("type") == _COMPACT_TRIGGER)]
    items.append({"type": "message", "role": "user", "content": _COMPACT_INSTRUCTION})
    out["input"] = items
    return out


def _output_text(resp):
    """从 Responses API 的返回里把助手正文拼出来。"""
    if not isinstance(resp, dict):
        return ""
    parts = []
    for it in (resp.get("output") or []):
        if not isinstance(it, dict):
            continue
        if it.get("type") not in (None, "message"):
            continue
        c = it.get("content")
        if isinstance(c, str):
            parts.append(c)
        elif isinstance(c, list):
            for p in c:
                if isinstance(p, dict) and isinstance(p.get("text"), str):
                    parts.append(p["text"])
    return "".join(parts).strip()


def _compaction_item(text):
    """Codex 要的条目形状（_schema/ClientRequest.json: CompactionResponseItem）。"""
    return {"type": "compaction", "encrypted_content": text}


def _compaction_response(resp_id, text, usage=None, model=None):
    return {
        "id": resp_id,
        "object": "response",
        "created_at": int(time.time()),
        "status": "completed",
        "model": model or "",
        "output": [_compaction_item(text)],
        "usage": usage or {},
    }


def _compaction_events(resp_id, text, usage=None, model=None):
    """把压缩结果渲染成 SSE 事件序列（Codex 的流式解析器只认这几种）。"""
    item = _compaction_item(text)
    head = {"id": resp_id, "object": "response", "created_at": int(time.time()),
            "status": "in_progress", "model": model or "", "output": []}
    return [
        {"type": "response.created", "response": head},
        {"type": "response.output_item.added", "output_index": 0, "item": _compaction_item("")},
        {"type": "response.output_item.done", "output_index": 0, "item": item},
        {"type": "response.completed", "response": _compaction_response(resp_id, text, usage, model)},
    ]


def _catalog_context_window(full):
    """从磁盘 model_catalog.json 里按 slug 取 context_window；取不到返回 0。

    ★ 2026-11-20 用户 m32652「压缩滑块啥用没有，仍到180k就压」：
      Codex 判定压缩阈值读的是 model_catalog.json（不是 /v1/models），
      所以这里也以 catalog 为准，避免两个来源打架。
    """
    if not isinstance(full, str) or not full:
        return 0
    try:
        with io.open(CODEX_CATALOG, "r", encoding="utf-8") as f:
            doc = json.load(f)
        for m in (doc.get("models") or []):
            if not isinstance(m, dict):
                continue
            if m.get("slug") == full or m.get("id") == full:
                return int(m.get("context_window") or 0)
    except Exception:
        pass
    return 0


def _model_context_window(full):
    """按模型 id 取 context_window；取不到返回 0。

    优先级：磁盘 catalog > 上游 /v1/models。
    ★ 2026-11-20 用户 m32652「仍到180k就压」的残余根因：
      _rewrite_payload() 拿这个函数的返回值回写 payload["model_context_window"]，
      而旧实现只查 /v1/models —— 那儿 buddy/fast-model|balanced-model|deep-model
      三个抽象别名恒为 300000，于是每轮又把 1M 改回 300000。
      改成先读 catalog（Codex 自己也是读它），别名再兜底抬到 _ALIAS_CONTEXT。
    """
    if not isinstance(full, str) or not full:
        return 0
    cw = _catalog_context_window(full)
    if cw <= 0:
        try:
            data = fetch_models() or {}
            for m in (data.get("data") or []):
                if isinstance(m, dict) and m.get("id") == full:
                    cw = int(m.get("context_window") or 0)
                    break
        except Exception:
            pass
    # 抽象别名与 catalog 里被抬过的条目保持一致（见 _ALIAS_SLUGS 处的说明）
    if 0 < cw < _ALIAS_CONTEXT and full in _ALIAS_SLUGS:
        cw = _ALIAS_CONTEXT
    return cw


def _compact_fill_floor(payload, text):
    """把压缩条目补到「至少 context_window 的 10%」，硬上限 13%。

    返回 (新正文, 补了几段)。

    ★ 只在压缩那一轮调用。正常对话轮次一个字节都不动（用户 m19676/m19677 的底线）：
      这个函数只改「交回给 Codex 的那条 compaction 条目」的内容，不碰 payload["input"]。
    ★ 失败模式是「留得比预期多」，不是「删掉不该删的」—— 原始历史一条不丢。
    ★ 只摘「原文」：上一轮压缩产生的 <context_summary> 节点会被跳过，否则摘要会
      套娃（2026-11-15 复查发现并修掉）。
    """
    if not isinstance(text, str):
        return text, 0
    # 优先用请求里自带的窗口大小（Codex 有时会带），省掉一次联网查清单；
    # 没带才按模型 id 去 /v1/models 找（fetch_models 有 60 秒缓存，失败返回上次快照）。
    cw = 0
    for k in ("model_context_window", "context_window", "max_context_window"):
        v = payload.get(k)
        if isinstance(v, int) and v > 0:
            cw = v
            break
    if cw <= 0:
        cw = _model_context_window(payload.get("model"))
    if cw <= 0:
        return text, 0
    floor = int(cw * _COMPACT_MIN_RATIO)
    # cap 永远不低于 floor，否则末尾那段「按比例砍尾」会把刚补到 floor 的内容
    # 又削回去 —— 那正是「压完等于失忆」的老毛病。
    cap = max(floor + 2000, int(cw * _COMPACT_MAX_RATIO))
    if floor <= 0:
        return text, 0
    cur = _est_tokens(text)
    if cur >= floor:
        return text, 0
    items = payload.get("input")
    if not isinstance(items, list):
        return text, 0
    picked = []
    for it in reversed(items):
        if cur >= floor:
            break
        # compaction_trigger 到这一步其实已经被 _strip_unknown_items 摘掉了
        # （压缩桥在 _rewrite_payload 之后才跑），这里留着是防御性判断。
        if isinstance(it, dict) and it.get("type") == _COMPACT_TRIGGER:
            continue
        body = _item_text(it)
        if not isinstance(body, str) or not body.strip():
            continue
        # ★ 2026-11-15 复查修：上一轮压缩的结果也被 _strip_unknown_items 改成了
        #   <context_summary> 消息，它就在 input 里。要是把它当「近期原文」再抄一遍，
        #   摘要里就会套一层旧摘要（自我引用膨胀），还白吃 10%–13% 的预算。
        #   旧摘要不是原文，跳过；真正的原文一条都不会少。
        if body.lstrip().startswith("<context_summary>"):
            continue
        role = ""
        if isinstance(it, dict):
            role = str(it.get("role") or it.get("type") or "")
        room = floor - cur
        if room <= 64:
            break
        bt = _est_tokens(body)
        if bt > room:
            # 单条不许无限长：按预算比例截断，至少留 200 字
            keep = max(200, int(len(body) * room / max(1, bt)))
            body = body[:keep] + " …（此处截断）"
        seg = "[原文补录 %s] %s" % (role or "item", body)
        picked.append(seg)
        cur += _est_tokens(seg)
    if not picked:
        return text, 0
    picked.reverse()
    head = ("\n\n---\n"
            "以下是为了避免失忆，从本次会话的原始记录里逐字摘录的近期原文"
            "（按时间从早到晚）。上面是摘要，这里是细节佐证。\n\n")
    out = text + head + "\n\n".join(picked)
    # 兜底：理论上到不了，但真越界就按比例砍尾部（保住开头的摘要）
    if _est_tokens(out) > cap:
        ratio = cap / float(max(1, _est_tokens(out)))
        out = out[:max(1000, int(len(out) * ratio))]
    return out, len(picked)


def _compact_upstream(payload):
    """发一次摘要请求，返回 (正文, usage, 错误描述)。"""
    body = json.dumps(_compaction_summary_payload(payload), ensure_ascii=False).encode("utf-8")
    headers = {"Content-Type": "application/json", "Authorization": "Bearer " + read_key()}
    conn = http.client.HTTPConnection(UPSTREAM_HOST, UPSTREAM_PORT, timeout=600)
    try:
        conn.request("POST", "/v1/responses", body=body, headers=headers)
        resp = conn.getresponse()
        raw = resp.read()
        if resp.status != 200:
            return "", None, "upstream %s: %s" % (
                resp.status, raw[:400].decode("utf-8", "replace"))
        try:
            j = json.loads(raw.decode("utf-8"))
        except Exception:
            return "", None, "upstream 返回非 JSON: %s" % raw[:200].decode("utf-8", "replace")
        txt = _output_text(j)
        try:
            txt, _nfill = _compact_fill_floor(payload, txt)
            if _nfill:
                log("远端压缩桥: 摘要不足下限，已补入 %d 段原文（est %d token）"
                    % (_nfill, _est_tokens(txt)))
        except Exception as _e:
            log("压缩下限补录失败（已忽略，用原摘要）: %r" % (_e,))
        return txt, j.get("usage"), None
    except Exception as e:
        return "", None, "upstream 连接失败: %r" % (e,)
    finally:
        try:
            conn.close()
        except Exception:
            pass


# ★ 2026-11-17 用户 m24537「感觉我选什么模型都是随机的」——根因都在下面这组函数。
#
# 1) 会话 id 归一化。以前用 tid.split(":", 1)[0]，把 `client-new-thread:<uuid>`
#    砍成 "local"，请求侧就永远认不出会话；面板写进 threads[] 的选择一次都没被
#    读出来过，每轮都退回全局默认 —— 谁最后点谁说了算，也就是「随机的」。
# 2) 草稿接力。新建对话时客户端用 `client-new-thread:<uuid4>`，发出第一条消息
#    后换成真 uuid。选择是记在草稿槽位上的，得把它接到真 uuid 上，否则新会话
#    一发消息就丢了自己的选择。
# 3) 避让。限流 / 凭据失效的模型短时间内不再发往上游，换一个备用模型，
#    免得每轮先吃一次 500 再回落。

_SID_RE = re.compile(r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$")
_SID32_RE = re.compile(r"^[0-9a-f]{32}$")

# 上一次请求用的会话 id（用来判断「同一个对话换了 id」）
_req_sid = {"last": None}

# 本次实际发往上游的模型名。record_upstream_error 之前拿的是 rewritten_to
# （"a -> b" 形式），但「没发生改写」时它是 None —— qoder 限流恰好就是这种情形
# （槽位里已经是 qoder/qmodel_latest，original == target），于是记不到模型，
# 避让机制会失效。这里单独记一份实际值。
_sent_model = {"full": None}

# 暂时不可用的模型: full -> (到期时间戳, 类别, 原因)
_BAD_MODEL = {}
_BAD_TTL = {"rate": 1800, "auth": 600, "balance": 1800}

# 备用模型（按顺序试）。实测 2026-11-17 可用：raccoon / buddy / trae /
# loomy / aggregate / jet-hub-auto；不可用：qoder（限流到 11/18 00:00）、
# minimax（凭据未配置）。
_FALLBACK_MODELS = [
    "aggregate/auto",
    "buddy/deepseek-v4.1-flash",
    "raccoon/sn-deepseek-v4-1-flash-1017",
    "trae/deepseek-v4.1-flash",
    "jet-hub-auto/auto",
]


def _norm_sid(s):
    """把各种形态的会话 id 归一成「槽位键」，认不出就返回 None。

    认得的形态：`local:client-new-thread:<uuid4>` / `client-new-thread:<uuid4>` /
    36 位带横线 uuid / 32 位无横线 hex（补横线）。
    """
    s = str(s or "").strip()
    if not s:
        return None
    if s.startswith("local:"):
        s = s[6:]
    if s.startswith(DRAFT_TAG):
        uuid = s[len(DRAFT_TAG):]
        if _SID_RE.match(uuid):
            return DRAFT_TAG + uuid
        return None
    if _SID_RE.match(s):
        return s
    if _SID32_RE.match(s):
        return "%s-%s-%s-%s-%s" % (s[0:8], s[8:12], s[12:16], s[16:20], s[20:32])
    return None


BAD_PATH = os.path.join(HERE, "jethub-badmodels.json")


def _bad_load():
    """启动时把上次记下的坏模型读回来（否则重启后面板又一片空白）。"""
    try:
        with io.open(BAD_PATH, "r", encoding="utf-8") as f:
            d = json.load(f)
    except Exception:
        return
    now = time.time()
    if not isinstance(d, dict):
        return
    for k, v in d.items():
        try:
            until, kind, msg = int(v[0]), str(v[1]), str(v[2])
        except Exception:
            continue
        if until > now:
            _BAD_MODEL[k] = (until, kind, msg)


def _bad_save():
    try:
        tmp = BAD_PATH + ".tmp"
        with io.open(tmp, "w", encoding="utf-8") as f:
            json.dump({k: list(v) for k, v in _BAD_MODEL.items()}, f, ensure_ascii=False)
        os.replace(tmp, BAD_PATH)
    except Exception:
        pass


def _model_mark_bad(full, kind, message):
    """把限流 / 凭据失效的模型标记为「暂时别用」。"""
    ttl = _BAD_TTL.get(kind)
    if not ttl or not full or "/" not in full:
        return
    try:
        _BAD_MODEL[full] = (int(time.time()) + ttl, kind, str(message or "")[:120])
        _bad_save()
        log("模型暂时不可用: %s（%s，%d 分钟内不再自动重试，面板会标出来）"
            % (full, kind, ttl // 60))
    except Exception:
        pass


def _model_is_bad(full):
    e = _BAD_MODEL.get(full)
    if not e:
        return False
    if e[0] < time.time():
        _BAD_MODEL.pop(full, None)
        return False
    return True


def _bridge_draft_slot(tid):
    """草稿会话接力：把草稿槽位上的选择接到真 uuid 上。

    两条判据（都要求草稿槽位上确实有选择）：
      A. 界面上正看着的会话就是那个草稿（面板每 3 秒上报一次）；
      B. 上一个请求用的就是这个草稿 id（新建对话发第一条消息的场景）。
    """
    if not tid:
        return None
    try:
        d = _state_read()
    except Exception:
        return None
    br = d.get("bridges")
    if not isinstance(br, dict):
        br = {}
    src = br.get(tid)
    if src:
        v = get_thread_selection(src)
        if v:
            return v
    cands = []
    ui = _norm_sid(_thread.get("ui"))
    if ui and ui.startswith(DRAFT_TAG):
        cands.append(ui)
    last = _norm_sid(_req_sid.get("last"))
    if last and last.startswith(DRAFT_TAG):
        cands.append(last)
    for c in cands:
        v = get_thread_selection(c)
        if not v:
            continue
        br[tid] = c
        d["bridges"] = br
        try:
            _state_write(d)
        except Exception:
            pass
        try:
            remember_thread_selection(tid, v.get("provider"), v.get("model"), v.get("effort"))
        except Exception:
            pass
        log("会话接力: 草稿 %s -> %s（沿用选择 %s）" % (c, tid, v.get("full")))
        return v
    return None


def bad_models():
    """当前暂时不可用的模型（限流 / 凭据失效），给面板标灰用。"""
    now = time.time()
    out = []
    for k, v in list(_BAD_MODEL.items()):
        if v[0] < now:
            _BAD_MODEL.pop(k, None)
            continue
        out.append({"full": k, "kind": v[1], "reason": v[2], "until": int(v[0])})
    return out


def resolve_session_selection(tid):
    """这个会话实际该用哪个模型。

    顺序：本会话槽位 → 草稿接力 → 全局默认。
    ★ 这是「面板显示」与「实际发给上游的模型」唯一的真相源。
    """
    t = _norm_sid(tid)
    if t:
        v = get_thread_selection(t)
        if v:
            # ★ 槽位也要 heal：上游模型改名/整组消失后，槽里会钉着一个死名字，
            #   面板显示它、请求也发它 —— 用户看到的就是「选了没反应/错得莫名」
            #   （用户 m24915「解决一切模型混乱，状态更改异常」）。
            try:
                v2, changed = heal_selection(dict(v))
                if changed:
                    remember_thread_selection(t, v2.get("provider"), v2.get("model"),
                                              v2.get("effort"))
                return v2
            except Exception:
                return v
        v = _bridge_draft_slot(t)
        if v:
            return v
    return load_selection()


def _rewrite_payload(payload, path):
    """把 model / reasoning.effort 改写成当前选择，并剥离 additional_tools。

    返回 (payload, rewritten_to, dropped)；HTTP 与 WebSocket 两条路径共用。
    """
    rewritten_to = None
    dropped = 0
    if not isinstance(payload, dict):
        return payload, None, 0
    # ★ 记住当前会话 id：Codex 每轮都带 client_metadata.thread_id，
    # 没有它面板就分不清「当前会话」和「上一份 rollout」（用户 m15551）。
    try:
        cm = payload.get("client_metadata")
        tid = None
        if isinstance(cm, dict):
            tid = _norm_sid(cm.get("thread_id") or cm.get("x-codex-window-id"))
        if not tid:
            tid = _norm_sid(payload.get("prompt_cache_key"))
        if tid:
            _thread_set(tid)
    except Exception:
        pass
    _stid = tid
    if "model" in payload:
        original = payload.get("model")
        # ★ 2026-11-17 用户 m24537「感觉我选什么模型都是随机的」。
        # 以前这里有个「基线」逻辑：第一次见到某会话时，把 Codex 自己带的模型
        # （= config.toml 的 model）记成该会话的选择并原样放行。当时 config.toml
        # 正好是限流中的 qoder/qmodel_latest，于是 11 个会话的槽位被写成 qoder，
        # 之后每轮都打 qoder、每轮先吃一次 500 —— 这就是「啥模型都是 qoder 限流」。
        # 现在没有「基线」：面板选了什么就是什么；没选过就用全局默认。
        sel = resolve_session_selection(_stid)
        target = sel.get("full") if sel else None
        if not target:
            target = original
        # ★ 2026-11-17 用户 m24537「感觉我选什么模型都是随机的」：
        #   这里曾经加过「限流/失效就自动换备用模型」，但静默替换本身就是随机感的
        #   来源 —— 用户手动点回 qoder，下一轮又被改走，看着就是模型自己在乱跳。
        #   改成坚定按选择发：坏模型由面板标出来（badModels，带原因），
        #   用户看一眼就知道该换哪个，而不是被偷偷换掉。
        if target and original != target:
            payload["model"] = target
            rewritten_to = "%s -> %s" % (original, target)
        # ★ 2026-11-20 用户 m30705「仪表卡一直显示 /300k」：
        #   Codex 是拿「它自己以为在用的模型」算上下文窗口的。它按 config.toml 的
        #   model（buddy/balanced-model，catalog 里 300000）把 model_context_window
        #   塞进每一轮请求，我们却只改 model 不改窗口 —— 于是上游收到 trae（1M），
        #   rollout 里记下的是 300000，仪表卡就永远显示 118k/300k。
        #   这里跟着目标模型一起改写，让「窗口」和「模型」始终是同一个东西。
        try:
            _cw = _model_context_window(target or payload.get("model"))
            if _cw > 0 and payload.get("model_context_window") != _cw:
                payload["model_context_window"] = _cw
        except Exception:
            pass
        eff = sel.get("effort") if sel else None
        # 只给真正支持该强度的模型发 reasoning.effort（用户 m15737：raccoon 只有 off/on，
        # 发 medium 会被上游忽略或报错）。eff 为空 = 该模型没有强度概念，整块剥掉。
        try:
            _ids, _ = model_effort_ids(target)
            if _ids is not None and eff and eff not in _ids:
                eff = normalize_effort(target, eff)
        except Exception:
            pass
        if eff:
            rsn = payload.get("reasoning")
            if not isinstance(rsn, dict):
                rsn = {}
            if rsn.get("effort") != eff:
                rsn["effort"] = eff
                payload["reasoning"] = rsn
        elif isinstance(payload.get("reasoning"), dict) and "effort" in payload["reasoning"]:
            payload["reasoning"].pop("effort", None)
    if _stid and _req_sid.get("last") != _stid:
        _req_sid["last"] = _stid
        log("请求会话 id: %s" % _stid)
    try:
        if isinstance(payload, dict) and payload.get("model"):
            _sent_model["full"] = str(payload.get("model"))
    except Exception:
        pass
    if path.startswith("/v1/responses"):
        try:
            _strip_unknown_items(payload)
        except Exception as exc:
            log("剥离未知 input 项异常（已忽略）: %r" % (exc,))
        # 渐进压缩已按用户 m19676/m19677 停用：网关不再动 input，
        # 上下文完全交给 Codex 自己的压缩。
        try:
            dropped = _hoist_additional_tools(payload) or 0
        except Exception:
            dropped = 0
        try:
            if _scrub_buddy_fingerprint(payload):
                dropped = dropped  # 命中不影响返回值语义，只为日志
        except Exception as exc:
            log("指纹改写异常（已忽略）: %r" % (exc,))
    return payload, rewritten_to, dropped


class WSConn(object):
    """极简 WebSocket 服务端：只做 text 帧收发 + ping/pong/close。"""

    def __init__(self, rfile, wfile):
        self.r = rfile
        self.w = wfile
        self.closed = False

    # ---- 读 ----
    def _read_exact(self, n):
        buf = b""
        while len(buf) < n:
            chunk = self.r.read(n - len(buf))
            if not chunk:
                raise EOFError("ws eof")
            buf += chunk
        return buf

    def _read_one(self):
        """读一个物理帧，返回 (fin, opcode, payload)。"""
        b1, b2 = self._read_exact(2)
        fin = bool(b1 & 0x80)
        opcode = b1 & 0x0F
        masked = b2 & 0x80
        ln = b2 & 0x7F
        if ln == 126:
            ln = struct.unpack(">H", self._read_exact(2))[0]
        elif ln == 127:
            ln = struct.unpack(">Q", self._read_exact(8))[0]
        mask = self._read_exact(4) if masked else None
        data = self._read_exact(ln) if ln else b""
        if mask:
            data = bytes(data[i] ^ mask[i % 4] for i in range(len(data)))
        return fin, opcode, data

    def read_frame(self):
        """返回 (opcode, payload_bytes)；opcode 0x8/0x9/0xA 由调用方处理。

        ★ 2026-11-15 修（用户 m21727「抖音图文响应太慢」的真凶）：
          旧代码 `more, op2 = self.read_frame()` 把返回值 (opcode, data) 反着解包，
          于是 `data += more` 拿 int 去加 bytes —— 每遇到分片帧就
          `TypeError: can't concat int to bytes`，WS 当场断开，Codex 重连 →
          每轮多几十秒，日志里 `WS 异常` 就是这么来的。
          现在按 fin 位循环拼分片，opcode 取第一片的。
        """
        fin, opcode, data = self._read_one()
        if opcode in (0x1, 0x2) and not fin:
            parts = [data]
            while True:
                fin2, op2, d2 = self._read_one()
                parts.append(d2)
                if fin2:
                    break
                if op2 not in (0x0, 0x1, 0x2):
                    break
            data = b"".join(parts)
        return opcode, data

    def read_text(self):
        """读到一条完整 text 消息为止，自动回 ping。"""
        parts = []
        while True:
            op, data = self.read_frame()
            if op == 0x9:
                self._send(0xA, data)
                continue
            if op == 0x8:
                raise EOFError("ws close")
            if op in (0x1, 0x2):
                parts.append(data)
                return b"".join(parts)
            if op == 0x0:
                parts.append(data)
                continue

    # ---- 写 ----
    def _send(self, opcode, data):
        if self.closed:
            return
        hdr = bytearray([0x80 | opcode])
        n = len(data)
        if n < 126:
            hdr.append(n)
        elif n < 65536:
            hdr.append(126)
            hdr += struct.pack(">H", n)
        else:
            hdr.append(127)
            hdr += struct.pack(">Q", n)
        try:
            self.w.write(bytes(hdr) + data)
            self.w.flush()
        except Exception:
            self.closed = True

    def send_text(self, s):
        if isinstance(s, str):
            s = s.encode("utf-8")
        self._send(0x1, s)

    def send_close(self, code=1000):
        try:
            self._send(0x8, struct.pack(">H", code))
        finally:
            self.closed = True


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, fmt, *args):
        pass

    # ---------- 基础 ----------
    def _cors(self):
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
        self.send_header("Access-Control-Allow-Headers", "authorization, content-type, accept, openai-beta, x-stainless-*")

    def _json(self, code, obj):
        body = json.dumps(obj, ensure_ascii=False).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        if code >= 500 or code == 429:
            self.send_header("Retry-After", str(RETRY_AFTER_SECS))
        self._cors()
        self.end_headers()
        self.wfile.write(body)

    def do_OPTIONS(self):
        self.send_response(204)
        self._cors()
        self.send_header("Content-Length", "0")
        self.end_headers()

    # ---------- 管理接口 ----------
    def do_GET(self):
        if (self.headers.get("Upgrade") or "").lower() == "websocket":
            return self._handle_ws()
        # 用量页：只在面板打开的那一刻拉一次（用户 m26473），不做定时轮询。
        if self.path.startswith("/jethub/daily"):
            return self._json(200, build_daily())
        if self.path.startswith("/jethub/state"):
            # 面板会带 ?thread=<侧栏当前选中的会话 id>：以界面上看到的那份会话为准，
            # 否则切回旧对话（没发消息）后指标条一直读另一份 rollout（用户 m17314）。
            _adopt_from_query(self.path)
            # 面板高亮要跟着「界面上这个会话」的选择走，不是全局那份（用户 m20790）
            sel = resolve_session_selection(current_thread())
            data = fetch_models()
            real, labels = build_model_tree((data or {}).get("data", []))
            # gpt 组只做展示，排在第一位；真实可用的厂商排在后面
            tree = {"gpt": list(GPT_DISPLAY)}
            tree.update(real)
            efforts = build_model_efforts((data or {}).get("data", []))
            enabled, total = count_accounts()
            # 当前模型的上下文窗口：面板那个圆圈要拿它算比例（上游 /v1/models 自带）
            cw = 0
            # 上游 /v1/models 的 id 只有 model 名（不带 "厂商/" 前缀），而 sel["full"]
            # 是 "provider/model" —— 只比 full 永远不成立，于是 cw 恒为 0（2026-11-17 修）。
            _want = {str(sel.get("full") or ""), str(sel.get("model") or "")} - {""}
            for _m in ((data or {}).get("data") or []):
                if isinstance(_m, dict) and str(_m.get("id") or "") in _want:
                    cw = int(_m.get("context_window") or 0)
                    break
            return self._json(200, {
                "selection": sel,
                "tree": tree,
                "labels": labels,
                "badModels": bad_models(),
                "efforts": efforts,
                "displayOnly": {"gpt": True},
                "providerCount": len(tree),
                "modelCount": sum(len(v) for v in tree.values()),
                "accountsEnabled": enabled,
                "accountsTotal": total,
                "contextWindow": cw,
                "usage": build_usage(),
                "sessionUsage": build_session_usage(),
                # 上一次上游失败（余额不足/凭据失效/限流）。成功一轮后会自动清掉，
                # 面板指标条拿它把「模型不响应」翻译成人话（用户 m16088）。
                "lastError": build_last_error(),
            })
        if self.path.startswith("/jethub/usage"):
            _adopt_from_query(self.path)
            base = build_usage()
            base["session"] = build_session_usage()
            base["thread"] = current_thread()
            base["lastError"] = build_last_error()
            return self._json(200, base)
        # /jethub/fold 已随压缩逻辑一并移除（2026-11-14 m19676/m19677）

        if self.path.startswith("/jethub/accounts"):
            return self._json(200, build_accounts())
        if self.path.startswith("/jethub/claim"):
            force = "force=1" in self.path
            return self._json(200, build_claim(force=force))
        if self.path.startswith("/jethub/credits/refresh"):
            return self._json(200, build_credits(wait=True))
        if self.path.startswith("/jethub/credits"):
            return self._json(200, build_credits())
        if self.path.startswith("/jethub/open"):
            q = urllib.parse.urlparse(self.path).query
            prov = (urllib.parse.parse_qs(q).get("provider") or [""])[0]
            return self._json(200, reopen_login(prov))
        if self.path.startswith("/jethub/login-poll"):
            q = urllib.parse.urlparse(self.path).query
            prov = (urllib.parse.parse_qs(q).get("provider") or [""])[0]
            return self._json(200, login_status(prov))
        if self.path.startswith("/jethub/health"):
            return self._json(200, {"ok": True, "port": LISTEN_PORT})
        # 未匹配的 /jethub/* 一律本地 404，绝不转发给上游。
        # 为什么（2026-11-14 实测）：/jethub/fold 随压缩逻辑删掉后，请求就落到
        # `_proxy("GET", None)`，上游回 404 并被 record_upstream_error 记成
        # 「上游报错」—— 面板立刻弹出橙色「上游报错」框，把人往错误方向引。
        # /jethub/* 是本机管理接口，上游根本不可能认识它们。
        if self.path.startswith("/jethub/"):
            return self._json(404, {"error": "unknown jethub endpoint", "path": self.path})
        return self._proxy("GET", None)

    def do_POST(self):
        if self.path.startswith("/jethub/create"):
            q = urllib.parse.urlparse(self.path).query
            prov = (urllib.parse.parse_qs(q).get("provider") or [""])[0]
            return self._json(200, start_login(prov))
        if self.path.startswith("/jethub/select"):
            try:
                n = int(self.headers.get("Content-Length") or 0)
                body = json.loads(self.rfile.read(n).decode("utf-8") or "{}")
            except Exception as e:
                return self._json(400, {"error": "bad json: %r" % (e,)})
            prov = (body.get("provider") or "").strip()
            model = (body.get("model") or "").strip()
            if not prov or not model:
                return self._json(400, {"error": "provider 和 model 都不能为空"})
            effort = (body.get("effort") or "").strip() or None
            _tid = (body.get("thread") or "").strip() or None
            sel = save_selection(prov, model, effort, tid=_tid)
            # 用户明确点了这个模型 = 给它一次全新机会（可能刚重登过账号、
            # 限流也可能已经解了）。不清掉的话面板会一直标它「不可用」。
            try:
                _BAD_MODEL.pop(sel.get("full") or "", None)
            except Exception:
                pass
            # ★ 2026-11-15 用户 m21784「抖音图文一直是 v4.1 啥时候变 hy4 了」：
            #   以前这里无条件把当前选择写进全局 config.toml，于是一个会话里换过
            #   模型，之后新建的所有会话起点都被它污染（config.toml 是 Codex 起
            #   新会话时的 model 来源）。按会话隔离之后，只有「不指定会话」的切换
            #   （= 改全局默认）才允许动 config.toml。
            if not _tid:
                sync_codex_config(sel["full"], sel.get("effort"),
                              _model_context_window(sel.get("full")))
            # 换模型时顺手重算模型目录（上游 context_window 可能变），
            # 并保证 config.toml 指向它 —— 否则 composer 的上下文指示器
            # 会按 Codex 内置 catalog 的 272000×95% 显示成 258k。
            try:
                ensure_catalog_config()
                regen_model_catalog(force=True)
            except Exception as e:
                log("重算模型目录失败: %r" % (e,))
            return self._json(200, {"ok": True, "selection": sel})
        return self._proxy("POST", self._read_body())

    # ---------- WebSocket：Codex 26.11 的 responses_websocket 传输 ----------
    # ---------- 远端压缩桥的两个出口 ----------
    def _compact_async(self, payload, keepalive, gap=8.0):
        """在一个线程里跑摘要请求，主线程每 gap 秒发一次保活，避免 Codex 等不及。

        真实会话摘要要几十秒，Codex 的流读取有空闲超时，不发东西它就断开
        （2026-11-15 07:29 实测 os error 10053 就是这么来的）。
        """
        box = {}

        def _work():
            try:
                box["r"] = _compact_upstream(payload)
            except Exception as e:
                box["r"] = ("", None, "压缩线程异常: %r" % (e,))

        th = threading.Thread(target=_work)
        th.daemon = True
        th.start()
        while th.is_alive():
            th.join(gap)
            if th.is_alive():
                try:
                    keepalive()
                except Exception:
                    break
        return box.get("r") or ("", None, "压缩线程异常退出")

    def _serve_compaction(self, payload):
        """HTTP 路：拿摘要 → 回一个只有 compaction 条目的 Responses 结果。"""
        want_stream = bool(payload.get("stream"))
        t0 = time.time()
        rid = "resp_cmp_" + hashlib.sha1(str(time.time()).encode()).hexdigest()[:20]
        if want_stream:
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream; charset=utf-8")
            self.send_header("Cache-Control", "no-cache")
            self.send_header("Connection", "close")
            self.end_headers()
            self.close_connection = True

            def _ka():
                # SSE 注释行，客户端会忽略，但能让连接不判空闲
                self.wfile.write(b": keep-alive\n\n")
                self.wfile.flush()

            text, usage, err = self._compact_async(payload, _ka)
        else:
            text, usage, err = self._compact_async(payload, lambda: None)
        if err or not text:
            msg = err or "压缩请求没有拿到正文（上游返回为空）"
            log("远端压缩桥失败: %s" % msg)
            record_upstream_error(500, msg, None)
            if not want_stream:
                return self._json(502, {"error": {"message": msg, "type": "compact_error"}})
            ev = {"type": "response.failed", "response": {
                "id": rid, "object": "response", "status": "failed",
                "error": {"message": msg, "type": "compact_error"}, "output": []}}
            try:
                self.wfile.write(("event: response.failed\ndata: " + json.dumps(
                    ev, ensure_ascii=False) + "\n\n").encode("utf-8"))
                self.wfile.flush()
            except Exception:
                pass
            return
        clear_upstream_error()
        model = payload.get("model")
        log("远端压缩桥: 摘要 %d 字，用时 %.1fs" % (len(text), time.time() - t0))
        _note_compaction(current_thread(), text)
        if not want_stream:
            return self._json(200, _compaction_response(rid, text, usage, model))
        try:
            for ev in _compaction_events(rid, text, usage, model):
                self.wfile.write(("event: " + ev["type"] + "\ndata: " + json.dumps(
                    ev, ensure_ascii=False) + "\n\n").encode("utf-8"))
                self.wfile.flush()
        except Exception as e:
            log("远端压缩桥回写失败: %r" % (e,))

    def _ws_serve_compaction(self, ws, payload):
        """WS 路：同一套结果，改成逐帧发 JSON（Codex 的 WS 桥只发 data 部分）。"""
        t0 = time.time()
        rid = "resp_cmp_" + hashlib.sha1(str(time.time()).encode()).hexdigest()[:20]

        def _ka():
            ws.send_text(json.dumps({"type": "response.in_progress", "response": {
                "id": rid, "object": "response", "status": "in_progress", "output": []}},
                ensure_ascii=False))

        text, usage, err = self._compact_async(payload, _ka)
        if err or not text:
            msg = err or "压缩请求没有拿到正文（上游返回为空）"
            log("远端压缩桥失败(WS): %s" % msg)
            record_upstream_error(500, msg, None)
            try:
                ws.send_text(json.dumps({"type": "response.failed", "response": {
                    "id": rid, "object": "response", "status": "failed",
                    "error": {"message": msg, "type": "compact_error"}, "output": []}},
                    ensure_ascii=False))
            except Exception:
                pass
            return
        clear_upstream_error()
        log("远端压缩桥(WS): 摘要 %d 字，用时 %.1fs" % (len(text), time.time() - t0))
        _ct = None
        try:
            _cm = payload.get("client_metadata")
            if isinstance(_cm, dict):
                _ct = _norm_sid(_cm.get("thread_id") or _cm.get("x-codex-window-id"))
            if not _ct:
                _ct = _norm_sid(payload.get("prompt_cache_key"))
        except Exception:
            _ct = None
        _note_compaction(_ct or current_thread(), text)
        for ev in _compaction_events(rid, text, usage, payload.get("model")):
            ws.send_text(json.dumps(ev, ensure_ascii=False))

    def _handle_ws(self):
        key = self.headers.get("Sec-WebSocket-Key") or ""
        if not key:
            return self._json(400, {"error": "missing Sec-WebSocket-Key"})
        self.send_response(101, "Switching Protocols")
        self.send_header("Upgrade", "websocket")
        self.send_header("Connection", "Upgrade")
        self.send_header("Sec-WebSocket-Accept", _ws_accept(key))
        self.end_headers()
        try:
            self.wfile.flush()
        except Exception:
            return
        ws = WSConn(self.rfile, self.wfile)
        log("WS 已连接: %s" % self.path)
        try:
            while True:
                raw = ws.read_text()
                # 抓包留档是当时排查 buddy「请求被拦截」用的，默认关闭：
                # 一轮真实对话的 payload 就有几 MB，长期开着会长到几百 MB
                # （实测 _ws_dump.jsonl 涨到 585 MB）。要抓就设环境变量 JH_WS_DUMP=1，
                # 并且只留最近一次请求，不会无限涨。
                if _WS_DUMP_ON:
                    try:
                        with open(_WS_DUMP_PATH, "wb") as _f:
                            _f.write(b"=====" + b"\n" + raw[:4 << 20] + b"\n")
                    except Exception:
                        pass
                try:
                    msg = json.loads(raw.decode("utf-8"))
                except Exception:
                    ws.send_text(json.dumps({"type": "error", "error": {
                        "message": "ws payload not json", "type": "proxy_error"}}))
                    continue
                payload = msg
                evt_type = ""
                if isinstance(msg, dict):
                    evt_type = msg.get("type") or ""
                    if isinstance(msg.get("response"), dict):
                        payload = msg["response"]
                if not isinstance(payload, dict):
                    payload = {}
                prev_id = payload.get("previous_response_id")
                # ★ 本轮所属会话，必须在 _rewrite_payload 之前取：它会改写
                #   _req_sid["last"]，两个会话并发时那一格已被对方覆盖。
                _turn_tid = None
                try:
                    _cm = payload.get("client_metadata")
                    if isinstance(_cm, dict):
                        _turn_tid = _norm_sid(_cm.get("thread_id") or _cm.get("x-codex-window-id"))
                    if not _turn_tid:
                        _turn_tid = _norm_sid(payload.get("prompt_cache_key"))
                except Exception:
                    _turn_tid = None
                base_items, turn_items = _ws_normalize_input(payload, prev_id)
                _ws_strip_unsupported(payload)
                _is_compact = _is_compaction_request(payload)
                payload, rewritten_to, dropped = _rewrite_payload(payload, self.path)
                if _is_compact:
                    self._ws_serve_compaction(ws, payload)
                    continue
                payload.pop("type", None)
                payload["stream"] = True
                if rewritten_to:
                    log("WS model 改写: " + rewritten_to)
                if dropped:
                    log("WS 剥离 additional_tools: %d 项（已并入 tools）" % dropped)
                body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
                headers = {
                    "Content-Type": "application/json",
                    "Accept": "text/event-stream",
                    "Authorization": "Bearer " + read_key(),
                }
                conn = http.client.HTTPConnection(UPSTREAM_HOST, UPSTREAM_PORT, timeout=600)
                _ws_turn_start = time.time()
                try:
                    conn.request("POST", "/v1/responses", body=body, headers=headers)
                    resp = conn.getresponse()
                except Exception as e:
                    log("WS 上游连接失败: %r" % (e,))
                    record_upstream_error(502, "上游 %s:%d 不可用: %r" % (UPSTREAM_HOST, UPSTREAM_PORT, e), rewritten_to)
                    ws.send_text(json.dumps({"type": "error", "error": {
                        "message": "上游 %s:%d 不可用: %r" % (UPSTREAM_HOST, UPSTREAM_PORT, e),
                        "type": "proxy_error"}}))
                    continue
                if resp.status != 200:
                    detail = resp.read()[:800].decode("utf-8", "replace")
                    log("WS 上游状态 %s: %s" % (resp.status, detail[:200]))
                    record_upstream_error(resp.status, detail, rewritten_to)
                    ws.send_text(json.dumps({"type": "error", "error": {
                        "message": "upstream %s: %s" % (resp.status, detail),
                        "type": "proxy_error"}}))
                    try:
                        conn.close()
                    except Exception:
                        pass
                    continue
                # 把 SSE 事件逐条包成 ws text 帧（按空行聚合，只发 data 的 JSON）
                completed = None
                # 首个 *.delta 的时刻 —— token/s 只除「首字→完成」，不算等待时间
                _ws_first = None
                try:
                    data_lines = []
                    while True:
                        line = resp.readline()
                        if not line:
                            break
                        s = line.decode("utf-8", "replace").rstrip("\r\n")
                        if s == "":
                            if data_lines:
                                payload_txt = "\n".join(data_lines)
                                data_lines = []
                                if payload_txt.strip() and payload_txt.strip() != "[DONE]":
                                    try:
                                        _ev = json.loads(payload_txt)
                                        if isinstance(_ev, dict):
                                            if _ws_first is None and str(_ev.get("type") or "").endswith(".delta"):
                                                _ws_first = time.time()
                                        if isinstance(_ev, dict) and _ev.get("type") == "response.completed":
                                            completed = _ev.get("response")
                                            try:
                                                _u = (completed or {}).get("usage")
                                                if _u:
                                                    record_usage(_u, _ws_turn_start, time.time(), rewritten_to, _ws_first)
                                                    clear_upstream_error()
                                            except Exception as _ue:
                                                log("WS 记用量失败: %r" % (_ue,))
                                        # 上游先回 200、再在 SSE 里报错（余额不足 / 被拦截）的情形：
                                        # 状态码是 200，所以只能从事件类型里认。
                                        if isinstance(_ev, dict) and _ev.get("type") in ("response.failed", "error"):
                                            _er = (_ev.get("response") or {}) if _ev.get("type") == "response.failed" else {}
                                            _em = (_er.get("error") if isinstance(_er, dict) else None) or _ev.get("error") or _ev
                                            _mt = _em.get("message") if isinstance(_em, dict) else str(_em)
                                            record_upstream_error(500, _mt, rewritten_to)
                                    except Exception:
                                        pass
                                    ws.send_text(payload_txt)
                                    if ws.closed:
                                        break
                            continue
                        if s.startswith(":"):
                            continue
                        if s.startswith("event:"):
                            evt_name = s[6:].strip()
                            continue
                        if s.startswith("data:"):
                            data_lines.append(s[5:].lstrip())
                            continue
                        data_lines.append(s)
                    if data_lines:
                        payload_txt = "\n".join(data_lines).strip()
                        if payload_txt and payload_txt != "[DONE]":
                            ws.send_text(payload_txt)
                except Exception as e:
                    log("WS 流转发异常: %r" % (e,))
                try:
                    conn.close()
                except Exception:
                    pass
                if ws.closed:
                    break
                # 记住本轮：input(含历史) + 模型产出的 output，供下一轮 previous_response_id 展开
                try:
                    if isinstance(completed, dict):
                        _rid = completed.get("id")
                        _out = completed.get("output")
                        if _rid:
                            # ★ 2026-11-15 复查修：必须存 _rewrite_payload 之前的原文
                            #   （turn_items 是那时候的列表对象），不能存 payload["input"]。
                            #   因为 _rewrite_payload 里的 _strip_unknown_items 会把
                            #   Codex 发来的 compaction 条目改写成 <context_summary> 消息，
                            #   而客户端下一轮发回来的还是原始 compaction 条目 ——
                            #   两边对不上，_ws_starts_with 就判 false，历史被 base+turn
                            #   拼两遍（正是 m19296 那次「响应极慢」的老病复发）。
                            _ws_remember(_rid, list(turn_items or []) + list(_out or []),
                                         thread=_turn_tid)
                except Exception as _e:
                    log("WS 历史写入失败: %r" % (_e,))
                log("WS 回合结束(%s)" % (evt_type or "response"))
        except EOFError:
            log("WS 已断开: %s" % self.path)
        except Exception as e:
            import traceback as _tb
            log("WS 异常: %r\n%s" % (e, _tb.format_exc()))
        finally:
            try:
                ws.send_close()
            except Exception:
                pass

    def _read_body(self):
        n = int(self.headers.get("Content-Length") or 0)
        return self.rfile.read(n) if n else b""

    # ---------- 透传 ----------
    def _proxy(self, method, body):
        path = self.path
        headers = {}
        for k, v in self.headers.items():
            kl = k.lower()
            if kl in ("host", "connection", "content-length", "accept-encoding"):
                continue
            headers[k] = v
        # 上游 key 固定：一律用真实 key 覆盖，客户端传什么都不影响
        for k in [k for k in headers if k.lower() == "authorization"]:
            headers.pop(k)
        headers["Authorization"] = "Bearer " + read_key()

        # 关键：改写 model
        rewritten_to = None
        if body and path.startswith("/v1/"):
            try:
                payload = json.loads(body.decode("utf-8"))
                # 压缩请求要在改写前认（_strip_unknown_items 会把 compaction_trigger 摘掉）
                _is_compact = _is_compaction_request(payload)
                before = json.dumps(payload, ensure_ascii=False, sort_keys=True)
                payload, rewritten_to, dropped = _rewrite_payload(payload, path)
                if _is_compact:
                    return self._serve_compaction(payload)
                if dropped:
                    log("剥离 additional_tools: %d 项（已并入 tools）" % dropped)
                after = json.dumps(payload, ensure_ascii=False, sort_keys=True)
                if after != before:
                    body = after.encode("utf-8")
            except Exception:
                pass

        if rewritten_to:
            log("model 改写: " + rewritten_to)

        conn = http.client.HTTPConnection(UPSTREAM_HOST, UPSTREAM_PORT, timeout=600)
        # 本轮起点：从真正发出请求那一刻算，包含等首字的时间（ttft 要用它）
        _t_start = time.time()
        try:
            conn.request(method, path, body=body, headers=headers)
            resp = conn.getresponse()
        except Exception as e:
            log("上游连接失败: %r" % (e,))
            # 端口是变量（独立宿主 8399 / DSH 8326 都可能），提示里必须写实际值，
            # 否则用户看到「上游 8326 不可用」会去查一个根本没在用的端口。
            return self._json(502, {"error": {
                "message": "上游 %s:%d 不可用: %r" % (UPSTREAM_HOST, UPSTREAM_PORT, e),
                "type": "proxy_error"}})

        self.send_response(resp.status)
        hop = ("connection", "transfer-encoding", "content-length", "keep-alive", "content-encoding")
        has_retry_after = False
        for k, v in resp.getheaders():
            if k.lower() in hop:
                continue
            if k.lower() == "retry-after":
                has_retry_after = True
            self.send_header(k, v)
        # Codex 收到 5xx/429 时若带 Retry-After，会按它等，而不是用 200ms 的硬编码退避。
        if resp.status >= 500 or resp.status == 429:
            if not has_retry_after:
                self.send_header("Retry-After", str(RETRY_AFTER_SECS))
            log("注入 Retry-After: %ss (status %s)" % (RETRY_AFTER_SECS, resp.status))
        self._cors()
        ctype = (resp.getheader("Content-Type") or "").lower()
        is_stream = "text/event-stream" in ctype
        if is_stream:
            self.send_header("Cache-Control", "no-cache")
            self.send_header("X-Accel-Buffering", "no")
            # 不带 Content-Length 也不带 chunked 时，客户端读到连接关闭才算结束；
            # 显式声明 close 才能让 node/undici 知道边界。
            self.send_header("Connection", "close")
            self.close_connection = True
            self.end_headers()
            try:
                # 必须用 read1：read(n) 会一直阻塞到攒满 n 字节，
                # 上游 SSE 两帧之间可能停很久，一字节一读会整体卡死。
                #
                # 顺路解析 response.completed 里的 usage 记一笔用量（面板的
                # token 总消耗 / token/s / 缓存命中率都靠它）。转发逻辑不变，
                # 只是把收到的字节先过一遍行扫描。
                #
                # ★ _t_start 来自上面发请求那一刻，不在这里重置 —— 否则 ttft 永远是 0。
                # _t_first 记「第一个 *.delta 事件」的时刻，token/s 只除「首字→完成」这段，
                # 不把等模型开吐的时间算进去（用户 m15427 专门问过这一点）。
                _buf = b""
                _usage = None
                _done = False
                _t_first = None
                # 流式里的失败不会走 http 状态码（上游先回 200 再在 SSE 里报 error/
                # response.failed），所以也要在这里拦一份，否则「模型不响应」永远是谜。
                _err_txt = None
                while True:
                    chunk = resp.read1(8192)
                    if not chunk:
                        break
                    self.wfile.write(chunk)
                    self.wfile.flush()
                    if _done or _usage is not None:
                        continue
                    _buf += chunk
                    while b"\n\n" in _buf:
                        _raw, _buf = _buf.split(b"\n\n", 1)
                        for _line in _raw.decode("utf-8", "replace").splitlines():
                            if not _line.startswith("data:"):
                                continue
                            _txt = _line[5:].strip()
                            if not _txt or _txt == "[DONE]":
                                continue
                            try:
                                _ev = json.loads(_txt)
                            except Exception:
                                continue
                            if not isinstance(_ev, dict):
                                continue
                            _ty = str(_ev.get("type") or "")
                            if _t_first is None and _ty.endswith(".delta"):
                                _t_first = time.time()
                            if _ty in ("response.failed", "error"):
                                _er = (_ev.get("response") or {}) if _ty == "response.failed" else {}
                                _em = _er.get("error") if isinstance(_er, dict) else None
                                _em = _em or _ev.get("error") or _ev
                                _err_txt = _em.get("message") if isinstance(_em, dict) else str(_em)
                                _done = True
                                break
                            if _ty == "response.completed":
                                _r = _ev.get("response") or {}
                                _usage = _r.get("usage")
                                _done = True
                                break
                        if _done:
                            break
                if _err_txt:
                    try:
                        record_upstream_error(resp.status or 500, _err_txt, rewritten_to)
                    except Exception as _e:
                        log("记流式错误失败: %r" % (_e,))
                elif _usage:
                    try:
                        record_usage(_usage, _t_start, time.time(), rewritten_to, _t_first)
                        clear_upstream_error()
                    except Exception as _e:
                        log("记用量失败: %r" % (_e,))
            except Exception:
                pass
        else:
            data = resp.read()
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            # 上游的失败原文就在 data 里（402 的 insufficient_balance、401 的
            # token 失效…）。客户端拿到 4xx 只会重试或停住，界面上看不出原因，
            # 所以在这里抠一份落盘，面板指标条才能说「余额不足，去充值/换账号」。
            if resp.status >= 400:
                try:
                    _etxt = data.decode("utf-8", "replace")
                    record_upstream_error(resp.status, _etxt, rewritten_to)
                except Exception as _e:
                    log("记上游错误失败: %r" % (_e,))
            elif resp.status < 300:
                # 一次真的成功就把上一次的错误清掉
                clear_upstream_error()
            try:
                self.wfile.write(data)
            except Exception:
                pass
        try:
            conn.close()
        except Exception:
            pass


def main():
    global LISTEN_PORT, UPSTREAM_PORT, UPSTREAM_HOST
    args = sys.argv[1:]
    if "--port" in args:
        LISTEN_PORT = int(args[args.index("--port") + 1])
    # 上游端口可换：默认打 DSH 的 8326，但独立宿主（standalone_hub.mjs）可能开在别的端口，
    # 并行验证时两个都要能连。--upstream-port 只影响转发目标，不影响自身监听。
    if "--upstream-port" in args:
        UPSTREAM_PORT = int(args[args.index("--upstream-port") + 1])
    if "--upstream-host" in args:
        UPSTREAM_HOST = args[args.index("--upstream-host") + 1]
    log("=" * 50)
    log("Jethub 别名网关启动，监听 127.0.0.1:%d，上游 %s:%d" % (LISTEN_PORT, UPSTREAM_HOST, UPSTREAM_PORT))
    sel = load_selection()
    log("当前选择: %s" % sel.get("full"))
    # ★ 2026-11-20 用户 m30705「仪表卡显示 /300k」：
    #   Codex 拿 config.toml 的 model 去 catalog 查 context_window，据此决定
    #   自动压缩阈值（× COMPACT_RATIO）和界面上的窗口大小。config.toml 若停在
    #   buddy/balanced-model（300k），实际却是 trae/deepseek-v4.1-flash（1M），
    #   用户就只有 300k 能用。启动时按全局选择同步一次 —— 只动全局，不碰会话槽位。
    try:
        if sel.get("full"):
            sync_codex_config(sel.get("full"), sel.get("effort"),
                          _model_context_window(sel.get("full")))
            log("config.toml 已同步到当前选择: %s" % sel.get("full"))
    except Exception as e:
        log("同步 config.toml 失败: %r" % (e,))
    _thread_load()
    _bad_load()
    _comp_load()
    if _thread["id"]:
        log("上次的会话: %s" % _thread["id"])
    # 上游（DSH 8326）比网关起得慢是常态 —— 等它 09:05 启动时，09:02 起的网关
    # 已经拉了十几次失败、面板空过一次。先用磁盘快照顶上。
    _models_disk_load()
    srv = ThreadingHTTPServer(("127.0.0.1", LISTEN_PORT), Handler)
    srv.daemon_threads = True

    def _prep_catalog():
        # 上游可能还没起来，多试几次；失败不影响网关本身。
        for _ in range(12):
            try:
                ensure_catalog_config()
                if regen_model_catalog(force=True):
                    return
            except Exception as e:
                log("启动阶段生成模型目录失败: %r" % (e,))
            time.sleep(5)

    threading.Thread(target=_prep_catalog, daemon=True).start()
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        log("收到中断，退出")


if __name__ == "__main__":
    main()
