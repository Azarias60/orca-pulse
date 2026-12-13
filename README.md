# Orca Pulse

Orca sidebar dashboard for **Codex**, **DeepSeek Harness (DSH)** and **Antigravity (AGY)** usage and subscription quotas.

Orca 侧栏插件：集中查看 Codex / DSH / AGY 的实时 TPS、今日 token 用量、订阅额度和 DeepSeek 余额。数据全部在本机读取，后端只监听 `127.0.0.1`，不上传任何内容。

## 功能

- **Codex**
  - 5 小时额度 / 周额度（Plus、Pro），Free 显示 30 天额度
  - **Banked Reset（额度重置券）**：显示可用重置次数
  - 计划类型、账号（脱敏邮箱）、实时/快照来源
  - 自动跟随 Orca 的按账号 Codex home（`%APPDATA%\orca\codex-accounts\<id>\home`），不会读错到 `~/.codex` 里的旧账号
- **DSH（DeepSeek Harness）**
  - 实时 TPS、今日 token、缓存命中
  - 本地花费估算（官方 CNY 价目，区分高峰/空闲）与平台余额差
- **AGY（Antigravity）**
  - 5 小时 / 周额度、TPS、请求数
- **Gemini Web（网页端）**
  - 计划、5 小时 / 周额度、重置时间
  - 通过 gemlatch 的调试版 Chrome（CDP 9222）读取 `gemini.google.com/usage`，不消耗 API token
- 额度统一按“5 小时 → 周 → 30 天”排序
- 后端常驻但源码变化会自动退出，由插件拉起新版本，不会一直连旧进程

## 安装

要求：Orca `>= 1.4.246`，Node.js `>= 22.5`（插件用本机 Node 启动采集后端）。

从 GitHub 安装：

```bat
orca plugin install Azarias60/orca-pulse
```

或手动把仓库下载/解压后加载：

```bat
orca plugin dev load "C:\path\to\orca-pulse"
orca plugin open local.orca-pulse --panel pulse
```

这是 `trusted-worker` 插件，首次加载会要求授权，按提示带 `--approve <fingerprint>` 重新执行即可。

安装后在 Orca 右侧栏打开 **Pulse**。

## 配置

插件开箱即用，默认读取本机各工具的默认位置。需要改端口或刷新间隔时：

```bat
copy config.example.json config.json
```

`config.json` 常用项：

```jsonc
{
  "port": 8787,                 // 后端端口，被占用时改这里
  "codex": { "quotaRefreshMs": 60000 },
  "agy": { "quotaRefreshMs": 30000, "orcaSessionsDir": "%APPDATA%\\orca\\agy-sessions" },
  "dsh": { "zstdPath": "zstd" },
  "geminiWeb": { "cdpUrl": "http://127.0.0.1:9222", "refreshMs": 300000 }
}
```

环境变量：`DSH_HOME`、`ZSTD_PATH`、`AGY_COMMAND`、`GEMINI_WEB_CDP`、`ORCA_PULSE_API`。

## 数据来源

| 区域 | 来源 |
| --- | --- |
| Codex 用量 | `~/.codex/sessions/**/rollout-*.jsonl` + Orca 账号 home（junction 自动去重） |
| Codex 额度 | `https://chatgpt.com/backend-api/wham/usage`，用当前账号 `auth.json` 的 token |
| Banked Reset | 用量接口的 `rate_limit_reset_credits` + `/rate-limit-reset-credits` 明细 |
| DSH | `$DSH_HOME`（默认 `~/.dsh`）下的 `sessions/**/session.v4.jsonl.zstd`，需要 PATH 里的 `zstd` |
| AGY | `~/.gemini/antigravity-cli` + Orca 的 `%APPDATA%\orca\agy-sessions\<hash>`（每个会话一个 home，自动合并），额度来自 `agy usage --json` |
| Gemini Web | 调试版 Chrome（CDP 9222）后台打开 `gemini.google.com/usage`，读取套餐与 5 小时/周额度 |
| DeepSeek 余额 | `~/.dsh/.credentials.yaml` 中的 API key |

没装 DSH / AGY 也能用，对应卡片为空或提示读取异常，不影响 Codex。Gemini 网页端额度需要先启动 gemlatch 的 `start-delegate.bat`（它会拉起调试版 Chrome 和固定隧道）。

## 隐私

- 后端只绑定 `127.0.0.1`，不监听外部端口。
- 只读 usage、时间、模型名和额度；不读取对话正文。
- Gemini Web 额度只读取 `gemini.google.com/usage` 页面，不读取聊天内容。
- 不上传任何数据；仅访问 OpenAI / DeepSeek 的官方接口获取额度与余额。

## 开发

```bat
orca plugin check .
orca plugin types .
npm run check
```

目录结构：

```text
src/worker.ts       Orca worker：按需拉起本地后端
src/panel.tsx       Pulse 面板（Orca 原生组件）
server.js           本地采集后端（HTTP 127.0.0.1）
lib/                Codex / DSH / AGY / Gemini Web / DeepSeek 解析与计费
```

## 排查

- **Gemini 网页端未连接**：先运行 gemlatch 的 `start-delegate.bat`，确认 `http://127.0.0.1:9222/json/version` 可访问，并在该调试版 Chrome 里登录 Gemini。
- **AGY 只有旧数据**：确认 `%APPDATA%\orca\agy-sessions` 下有会话目录；插件会自动合并所有会话 home。
- **Codex 显示 30 天 / Free**：检查当前 Orca 账号 home 的 `auth.json`，必要时重新 `codex login`。

## License

MIT