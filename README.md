# Codex Provider Gateway

给 **Codex 桌面版**加一层本地反代网关 + 两个管理面板的插件集合。它让 Codex 能同时使用 30 多家上游厂商的 100 多个模型，并且在界面上随时切换厂商、模型、思考强度，而不用去改配置文件。

原先是 DeepSeek Harness（DSH）Jet Hub 的能力，这里把它复刻到 Codex 侧，用一个**只依赖 Python 标准库**的网关进程实现，不侵入 Codex 本体。

---

## 它做什么

Codex 桌面版默认只会跟一个固定的 OpenAI 兼容上游说话。把它的 base URL 指向本网关（`http://127.0.0.1:8327/v1`）之后：

1. **任意 model id 都能用** —— 你在官方下拉里点出来的 `gpt-6-luna` 之类会发给网关，网关把 model 重写成你**当前选中**的「厂商/模型」再转发。所以下拉怎么点都不会把配置弄坏。
2. **界面上直接切换** —— 注入到界面里的模型面板（392px）列出厂商 → 模型 → 思考强度三列；选择立刻生效，不重启。
3. **账号池** —— 账号面板列出各厂商账号、余额、是否启用，支持一键签到 / 一次重登。
4. **不动 Codex 本体** —— 全部逻辑在一个独立进程里，关掉 Codex 就什么都没了。

```
Codex 桌面版
   │  base_url = http://127.0.0.1:8327/v1
   ▼
jethub_proxy.py  (8327)  ← 注入的模型面板 / 账号面板通过 HTTP 调它
   │  原样透传 /v1/models、/v1/responses、/v1/chat/completions（含流式）
   ▼
上游 OpenAI 兼容网关 (8326，或 standalone_hub.mjs 起的 8399)
   │
   ▼
各厂商 HTTP API
```

---

## 文件

| 文件 | 作用 |
|---|---|
| `code/jethub_proxy.py` | **主网关**。监听 8327，重写 model、透传 `/v1/*`、提供 `/jethub/*` 管理接口。纯标准库，Python 3.9+。 |
| `code/standalone_hub.mjs` | 独立上游宿主。等价于 DSH 内置的 8326 网关，但只用 `_vendor` 自举 —— 不需要 DSH 主进程。 |
| `code/split_proxy.py` | 按域名分流的本地代理（默认 1082）。只让指定的境外域名走代理，其余直连。 |
| `code/add_account.mjs` | 复刻 DSH Jet Hub 的「+ 新建账号」登录链路。`node add_account.mjs <provider>` |
| `code/claim_fetch.mjs` | 对所有账号执行签到 / 领取，结果写 `<DSH_HOME>/jet-hub/claim-result.json` |
| `code/credits_fetch.mjs` | 抓各账号余额，写 `<DSH_HOME>/jet-hub/credits.json`，供 8327 的 `/jethub/accounts` 读 |
| `code/hub_lib.mjs` | 统一解析 `dsh-providers-hub` 的 lib 目录（优先本地 `_vendor`，回退 DSH 安装） |
| `code/refs_lib.mjs` | 从 DSH 的 `.credentials.yaml` 里抠 `refs` 段（字符级扫描，不解析 YAML） |
| `ui_code/modelPanel.js` | 模型选择面板 `#jethub-panel`（厂商 / 模型 / 思考强度，宽 392px） |
| `ui_code/accPanel.js` | 账号面板 `#jethub-acc` |
| `ui_code/addAccount.js` / `syncModel.js` / `dispName.js` / `fitWidth.js` / `hijack.js` / `domTool.js` | 建号 UI、模型同步、显示名映射、面板自适应宽度、原生下拉劫持、DOM 工具 |
| `ui.css` | 两个面板的全部样式 |
| `manifest.json` | 插件元数据（名字、版本、端口、依赖、changelog） |

> **本仓库不含 `_vendor/`。** `standalone_hub.mjs` 依赖 `@deepseek-ai/*` 与 `dsh-providers-hub` 等包，它们属于 DeepSeek Harness 的发布物，不随本仓库分发。要用独立上游宿主，请自行从已安装的 DSH 里取 `profiles/desktop/node_modules` 放到 `code/_vendor/node_modules`，或直接让网关指向 DSH 自己的 8326。

---

## 安装

1. **放文件**：把 `code/` 与 `ui_code/`、`ui.css` 放到你的 Codex 插件目录下（例如 `~/.codex/plugins/Codex-providers/`）。
2. **起网关**：

   ```bash
   python code/jethub_proxy.py --port 8327 --upstream-port 8326
   ```

   `--upstream-port` 指向你真正的 OpenAI 兼容上游。若要用 `standalone_hub.mjs`：

   ```bash
   node code/standalone_hub.mjs --port 8399
   python code/jethub_proxy.py --port 8327 --upstream-port 8399
   ```

3. **指向网关**：把 Codex 的 `openai_base_url` 设为 `http://127.0.0.1:8327/v1`。

   ```toml
   # ~/.codex/config.toml
   openai_base_url = "http://127.0.0.1:8327/v1"
   ```

   如果 Codex 桌面端会用自己的环境变量覆盖配置文件（例如 `CODEX_APP_SERVER_OPENAI_BASE_URL`），记得同步改那一份，否则你改了 `config.toml` 也不生效。

4. **注入面板**：由配套插件 **Codex-dependency** 里的 `jethub_daemon.js` 通过 CDP 注入。单独用网关不注入面板也能工作，只是没有图形界面。

---

## 端口

| 端口 | 进程 |
|---|---|
| **8327** | `jethub_proxy.py` 网关（主要入口） |
| 8326 | 上游 OpenAI 兼容网关（本项目默认目标，通常是 DSH 自己的） |
| 8399 | `standalone_hub.mjs` 独立上游（不依赖 DSH 时用） |
| 1082 | `split_proxy.py` 分流代理（可选） |

---

## HTTP 接口

### 透传

`GET /v1/models`、`GET /v1/reasoning-efforts`、`POST /v1/responses`、`POST /v1/chat/completions` —— 原样转发到上游，含 SSE 流式。唯一改动是把请求体里的 `model` 换成当前选择。

### 管理接口

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/jethub/health` | `{"ok":true,"port":8327}` |
| GET | `/jethub/state` | 当前选择 + 厂商/模型树 + 账号数 |
| POST | `/jethub/select` | `{"provider":"...","model":"...","effort":"high"}` 立即生效 |
| GET | `/jethub/accounts` | 账号列表、余额、启用状态 |
| POST | `/jethub/open` | 打开登录页 / 授权流程 |
| POST | `/jethub/create` | 新建账号 |
| GET | `/jethub/login-poll` | 轮询登录结果 |
| GET | `/jethub/credits` | 读余额缓存 |
| POST | `/jethub/credits/refresh` | 触发余额抓取 |
| POST | `/jethub/claim` | 一键签到 / 领取 |
| GET | `/jethub/usage` | 当前会话用量（上下文占用、tokens、tok/s、缓存命中） |
| GET | `/jethub/daily` | 按天聚合的用量 |

所有响应带 CORS，方便注入到 `app://` 里的面板直接 `fetch`。

---

## 数据与隐私

- 网关**读取** `<DSH_HOME>/.credentials.yaml`（凭据库）与 `<DSH_HOME>/jet-hub/*.json`，默认 `DSH_HOME=~/.dsh`。
- 本仓库**不含任何凭据、token、用户名或绝对路径**。所有路径都从 `DSH_HOME` / `CODEX_HOME` / `USERPROFILE` / `homedir()` 推导。
- 网关只监听 `127.0.0.1`，不对外开放。请不要改成 `0.0.0.0` —— 它背后是你所有厂商的 API key。

---

## 依赖

- **Python 3.9+**（`jethub_proxy.py` / `split_proxy.py` 只用标准库，无需 pip install）
- **Node.js 22+**（`*.mjs` 用到了顶层 await 与 `node:` 协议导入）
- **Codex-dependency 插件**（注入面板与守护进程，本仓库不含）
- 可选：已安装的 DeepSeek Harness（提供 `dsh-providers-hub` 与 `_vendor` 里的包）

---

## 说明

- 这是**本地开发者的自用工具**，不是官方产品，与 OpenAI / DeepSeek 都无关。
- 面板注入依赖 Chromium 的 CDP。Codex 版本升级后，注入点（DOM 选择器）可能需要跟着调。
- `split_proxy.py` 的 `--auto` 模式要读一个外部 `fanvpn_proxy.py`，用环境变量 `FANVPN_SCRIPT_DIR` 指定目录；不指定则默认取同级的 `../FanVPN`。不用 `--auto` 就完全不需要它。

---

## License

MIT，见 [LICENSE](LICENSE)。
