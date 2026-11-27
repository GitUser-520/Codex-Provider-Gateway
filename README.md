# Codex Provider Gateway

给 **Codex 桌面版**加一层本地反代网关 + 两套管理面板的完整套件。装完之后 Codex 能同时用 30 多家上游厂商的 100 多个模型，界面上随时切换厂商 / 模型 / 思考强度，不用改配置文件；侧栏还会多出两个图标，点开就是账号面板和用量面板。

原先是 DeepSeek Harness（DSH）Jet Hub 的能力，这里把它复刻到 Codex 侧：网关只用 **Python 标准库**，面板通过 CDP 注入，**不改 Codex 本体一个字节**。

---

## 最快的用法（三步）

> 前提：这台机器上已经装好 **Codex 桌面版**。
>
> 本仓库是**完全自包含**的：依赖快照随包分发（`code/_vendor/node_modules`），不需要先装 DeepSeek Harness。如果这台机器上本来就有 DSH 的凭据库（`%USERPROFILE%\.dsh\.credentials.yaml`），本项目会直接复用它；没有的话会现场建一份空骨架，你在账号面板里新建第一个账号即可。

1. **解压**到一个不带空格的路径，比如 `C:\CodexGateway\`。
2. **双击 `启动ChatGPT.cmd`**。它会依次起分流代理（1082）→ 上游宿主（8399）→ 网关（8327）→ Codex → 注入面板，窗口会自己最小化。
   - 第一次跑 Windows 可能弹「已保护你的电脑」，点「更多信息」→「仍要运行」。
3. **看 Codex 侧栏**：最下面一排小图标里会多出 **三层菱形**（账号面板）和 **三根柱子**（用量面板）。点菱形 → 「+ 新建账号」→ 选厂商 → 按提示登录。

装完的状态：Codex 输入框右侧的「选择模型」按钮会被接管，点开是三列面板（厂商 / 模型 / 思考强度）；底部会有一条实时用量（Σ 累计 token、tok/s、缓存命中率）。

---

## 它做什么

Codex 桌面版默认只跟一个固定的 OpenAI 兼容上游说话。把它的 base URL 指向本网关（`http://127.0.0.1:8327/v1`）之后：

1. **任意 model id 都能用** —— 你在官方下拉里点出来的 `gpt-6-luna` 之类会发给网关，网关把 model 重写成你**当前选中**的「厂商/模型」再转发。所以下拉怎么点都不会把配置弄坏。
2. **界面上直接切换** —— 注入的模型面板（392px）列出厂商 → 模型 → 思考强度三列，选择立刻生效、不用重启。
3. **账号池** —— 账号面板列出各厂商账号、余额、是否启用，支持一键签到、一次重登、新建账号。
4. **上下文窗口不再被上游骗** —— 上游常把抽象别名的 `context_window` 报成 300000，本网关按真实模型改写，1M 窗口的模型就是 1M。
5. **不动 Codex 本体** —— 全部逻辑在独立进程里，关掉 Codex 就什么都没了。

```
Codex 桌面版
   │  base_url = http://127.0.0.1:8327/v1
   ▼
jethub_proxy.py  (8327)  ← 注入的面板通过 HTTP 调它
   │  透传 /v1/models、/v1/responses、/v1/chat/completions（含流式），只改写 model
   ▼
standalone_hub.mjs (8399)  ← 用 code/_vendor 自举，不需要 DSH 主进程
   ▼
各厂商 HTTP API
```

---

## 文件

| 文件 | 作用 |
|---|---|
| `launch_chatgpt.ps1` / `启动ChatGPT.cmd` | **一键启动器**。按顺序拉起全部进程并注入面板；路径全部自动探测，不需要改。 |
| `code/jethub_proxy.py` | **主网关**。监听 8327，重写 model、透传 `/v1/*`、提供 `/jethub/*` 管理接口。纯标准库，Python 3.9+。 |
| `code/standalone_hub.mjs` | 独立上游宿主，等价于 DSH 内置的 8326 网关，只用 `code/_vendor` 自举 —— 不需要 DSH 主进程。 |
| `code/split_proxy.py` | 按域名分流的本地代理（默认 1082）。只让指定境外域名走代理，其余直连。**可选**，不用它也完全能跑。 |
| `code/add_account.mjs` | 「+ 新建账号」的登录链路。`node add_account.mjs <provider>` |
| `code/claim_fetch.mjs` | 对所有账号执行签到 / 领取，结果写 `<DSH_HOME>/jet-hub/claim-result.json` |
| `code/credits_fetch.mjs` | 抓各账号余额，写 `<DSH_HOME>/jet-hub/credits.json` |
| `code/hub_lib.mjs` | 统一解析 `dsh-providers-hub` 的 lib 目录（优先本仓库 `_vendor`，回退已装的 DSH） |
| `code/refs_lib.mjs` | 从 DSH 的 `.credentials.yaml` 抠 `refs` 段（字符级扫描，不解析 YAML） |
| `code/jethub_daemon.js` | **面板注入守护**。通过 CDP（9333）把 `jethub_panel.js` 注入 Codex 页面，并在页面重建后自动补注入；同时开 8412 本地只读数据口。 |
| `code/inject_jethub.js` | 单次注入（调试用），`node inject_jethub.js --port 9333 --wait 40` |
| `code/jethub_panel.js` | **面板整体**（由 `ui_code/*` 拼装而成）。daemon 注入的就是这个文件。 |
| `ui_code/head.js` | 面板外壳：IIFE、`PANEL_VER`、`API` / `GATEWAY` / 各种 ID 常量。**没有它其余片段全是 ReferenceError。** |
| `ui_code/modelPanel.js` | 模型选择面板 `#jethub-panel`（厂商 / 模型 / 思考强度，宽 392px） |
| `ui_code/accPanel.js` | 账号面板 `#jethub-acc` |
| `ui_code/usageConst.js` / `usageFunc.js` | 用量面板 `#jethub-usage` + 底部用量条 `#jethub-meter` |
| `ui_code/addAccount.js` / `syncModel.js` / `dispName.js` / `fitWidth.js` / `hijack.js` / `domTool.js` | 建号 UI、模型同步、显示名映射、面板自适应宽度、原生下拉劫持、侧栏图标挂载 |
| `ui.css` | 两个面板的全部样式 |
| `code/_vendor/node_modules/` | **自带的依赖快照**（50.95 MB / 3,137 文件），`standalone_hub.mjs` 靠它自举 |
| `manifest.json` | 插件元数据（名字、版本、端口、依赖、changelog） |
| `dist/Codex-Providers-<版本>.zip` | 打包好的发行版，内容与本仓库一致 |

---

## 端口

| 端口 | 进程 | 必须吗 |
|---|---|---|
| **8327** | `jethub_proxy.py` 网关（主要入口） | 必须 |
| 8399 | `standalone_hub.mjs` 独立上游宿主 | 必须（除非你另有上游） |
| 9333 | Codex 的 CDP 调试口，注入面板用 | 必须 |
| 8412 | `jethub_daemon.js` 的本地只读数据口（用量面板读它） | 必须 |
| 1082 | `split_proxy.py` 分流代理 | 可选 |
| 8326 | DSH 自己起的网关；8399 挂了才会回退到它 | 视环境 |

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

- 网关**读取** `<DSH_HOME>/.credentials.yaml`（凭据库）与 `<DSH_HOME>/jet-hub/*.json`，默认 `DSH_HOME=~/.dsh`。想换位置就设环境变量 `DSH_HOME`。
- 本仓库**不含任何凭据、token、用户名或绝对路径**。所有路径都从 `DSH_HOME` / `CODEX_HOME` / `USERPROFILE` / `homedir()` 推导。
- 网关只监听 `127.0.0.1`，不对外开放。**请不要改成 `0.0.0.0`** —— 它背后是你所有厂商的 API key。
- 首次启动会自动生成网关鉴权 key（`<DSH_HOME>/openai-gateway/api-key`），不需要你手工准备。
- 如果这台机器上从来没有 DSH 的凭据库，`add_account.mjs` 会自己建一份 `version: 1 / records: {} / refs: {}` 的空骨架，然后正常写入第一个账号。

---

## 手动启动（不想用 .cmd 时）

```bash
# 1. 上游宿主（用自带 _vendor 自举）
node code/standalone_hub.mjs --port 8399

# 2. 网关，指向上游
python code/jethub_proxy.py --port 8327 --upstream-port 8399

# 3. 让 Codex 指向网关 —— config.toml 与环境变量两处都要改
#    ~/.codex/config.toml:  openai_base_url = "http://127.0.0.1:8327/v1"
#    如果设过 CODEX_APP_SERVER_OPENAI_BASE_URL，那份会覆盖配置文件，必须同步改

# 4. 起 Codex（必须带调试口，否则注入不了）
#    chatgpt-desktop.exe --remote-debugging-port=9333

# 5. 注入面板
node code/jethub_daemon.js --port 9333 --wait 60
```

> `codex.exe` 会用 `-c openai_base_url=...` 的形式把环境变量 `CODEX_APP_SERVER_OPENAI_BASE_URL` 拼进命令行，**优先级高于 `config.toml`**。只改配置文件、不改环境变量，是最常见的「改了没生效」原因。

---

## 依赖

- **Python 3.9+**（`jethub_proxy.py` / `split_proxy.py` 只用标准库，无需 `pip install`）
- **Node.js 22+**（`*.mjs` 用到了顶层 await 与 `node:` 协议导入）
- **Codex 桌面版**（Windows 商店版 / MSIX，已实测 `26.1117.*`）
- 可选：已安装的 DeepSeek Harness —— 只为了复用它的凭据库和 `dsh-providers-hub`；`code/_vendor/` 已经带了后者，所以哪怕 DSH 没装，网关和面板也能跑，只是没有现成账号。

---

## 排错

| 现象 | 原因 / 处理 |
|---|---|
| 侧栏没有菱形图标 | Codex 启动时没带 `--remote-debugging-port=9333`，或 `jethub_daemon.js` 没跑起来。看 `<项目目录>/_jethub_daemon.log`。 |
| 面板在，但数字全是 `—` | 8412 没起来（daemon 挂了），或 `token-ledger.json` 还没有数据（新装必然如此，用一会儿就有）。 |
| 网关报 401 | 缺 `<DSH_HOME>/openai-gateway/api-key`。新版会自动生成；老版本手工建一个 48 位十六进制字符串即可。 |
| `standalone_hub.mjs` 报 `[fatal] 找不到 _vendor` | `code/_vendor` 被删了 —— 从 `dist` 的 zip 里解回来，或从已装的 DSH 里拷 `profiles/desktop/node_modules` 到 `code/_vendor/node_modules`。 |
| `[fatal] 8326 上没有可用的网关` | 8326 / 8399 被别的进程占了。先退出 DSH，或用 `--port` 换端口。 |
| 改了 `config.toml` 但模型没变 | 见上文环境变量那一段；另外 `model_catalog.json` 只在 Codex 启动时读一次，改完要重启 Codex。 |

---

## 说明

- 这是**本地开发者的自用工具**，不是官方产品，与 OpenAI / DeepSeek 都无关。
- 面板注入依赖 Chromium 的 CDP。Codex 版本升级后，注入点（DOM 选择器）可能需要跟着调。
- `split_proxy.py` 的 `--auto` 模式要读一个外部 `fanvpn_proxy.py`，用环境变量 `FANVPN_SCRIPT_DIR` 指定目录；不指定则默认取同级的 `../FanVPN`。不用 `--auto` 就完全不需要它。
- `_vendor` 是依赖快照，不跟随 DSH 升级。厂商协议变更时需要用 DSH 的 `_vendor2.js` / `_copy_hub.js` 重新生成。

---

## License

MIT，见 [LICENSE](LICENSE)。
