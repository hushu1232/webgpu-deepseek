# webgpu-deepseek · 浏览器端本地推理运行时

在浏览器里跑 1.5B 推理模型的最小可用运行时。模型权重从 HuggingFace 拉取一次、缓存到本地，
之后每次推理都在 GPU 上完成：**不经过服务端、不需要 API Key、断网可用**。

它同时是一个可被宿主页面嵌入的 **stage**。宿主（FOXD）负责登录与角色配置，本应用只负责
加载模型、流式对话、与宿主通信，两边的职责由一套带版本号的 postMessage 协议隔开。

> 本项目基于 Hugging Face 官方 [`deepseek-r1-webgpu`](https://github.com/huggingface/transformers.js-examples/tree/main/deepseek-r1-webgpu)
> 示例二次开发，扩展点见 [与官方示例的差异](#与官方示例的差异)。

---

## 目录

- [它解决什么问题](#它解决什么问题)
- [架构](#架构)
- [快速开始](#快速开始)
- [性能基准](#性能基准)
- [桥接协议](#桥接协议)
- [关键设计](#关键设计)
- [已知限制](#已知限制)
- [目录结构](#目录结构)
- [脚本](#脚本)
- [技术栈](#技术栈)
- [与官方示例的差异](#与官方示例的差异)

## 它解决什么问题

浏览器里跑 LLM 的 demo 很容易做：调一下 `transformers.js` 的 `pipeline()`，几分钟就能出字。
但把 demo 变成"能嵌进别人页面、能连续对话、失败能恢复"的运行时，要处理的是另一批问题：

| 问题 | 不处理的后果 | 本项目的做法 |
|---|---|---|
| 推理阻塞主线程 | 页面卡死，输入框打不动 | 下载、编译、推理全部放进 Worker |
| WebGPU 首次推理要编译着色器 | 用户第一条消息等很久才出字 | 加载完成后主动跑一次预热推理 |
| 模型下载失败后重试 | 永远拿到同一个 rejected Promise | 失败时主动释放 Promise，重试走全新下载 |
| Worker 崩溃 | 白屏，必须刷新页面 | 终止实例并按 epoch 重建，无需刷新 |
| 任意页面都能往 iframe 发消息 | 角色配置被第三方覆盖 | origin + `event.source` + 版本握手三重校验 |
| 模型输出里带 HTML | XSS | `marked` 渲染后交 `DOMPurify` 清洗 |

## 架构

```
┌────────────────────── FOXD 宿主页面（Next.js） ──────────────────────┐
│  登录态 / 角色配置 / 计费      以 iframe 嵌入本应用                  │
└──────────────────────────────┬──────────────────────────────────────┘
                               │ postMessage
                               │ 校验：origin · event.source · version · channel
┌──────────────────────────────▼──────────────────────────────────────┐
│  本应用（iframe 内的独立运行时）                                     │
│                                                                     │
│   App.tsx        主线程：状态机、消息渲染、粘性滚动、桥接收发         │
│      │                                                              │
│      │ postMessage（5 类请求 / 10 类回执）                            │
│      ▼                                                              │
│   worker.ts      Worker：模型下载 → 单例缓存 → 着色器预热 → 逐 token 推理 │
└─────────────────────────────────────────────────────────────────────┘
```

两个线程的分工是硬边界：主线程只做 UI 与状态，任何一次推理、下载、着色器编译都不允许
回到主线程，否则上面那张表第一行的问题就会复现。

## 快速开始

```bash
pnpm install --frozen-lockfile
pnpm dev            # http://localhost:5173
pnpm test           # 协议与桥接门禁测试
```

首次打开需在页面点击 **Load model**，从 HuggingFace 下载 1.5B 量化权重（q4f16 单文件 1.37 GB）。
下载完成后权重进入浏览器缓存，之后即使断网也能继续对话。

若 `huggingface.co` 不可达，在 `.env` 里加一行 `VITE_HF_HOST=https://hf-mirror.com`，其余行为不变。

### 作为宿主页面的嵌入运行时

1. 本应用起在 `http://localhost:5173`；
2. 在宿主的本地 `.env.local` 里设置 `WEBGPU_RUNTIME_URL=http://localhost:5173/`；
3. 宿主以 iframe 嵌入该地址，通过 `/companion/airi` 鉴权后发起握手；
4. 可选：在本应用设置 `VITE_FOXD_HOST_ORIGIN`。省略时从 iframe 的 `referrer` 推导宿主 origin。

本应用不接收、也不存储宿主的 JWT 或 provider key —— 凭证始终留在宿主侧。

## 性能基准

加载与推理的关键耗时由 worker 直接打到控制台，格式固定：

```
[bench] {"stage":"load","downloadMs":…,"warmupMs":…}
[bench] {"stage":"generate","downloadMs":…,"warmupMs":…,"ttftMs":…,"tps":…,"tokens":…,"genMs":…}
```

| 字段 | 含义 |
|---|---|
| `downloadMs` | 权重下载 + 初始化 |
| `warmupMs` | 1-token 预热，即 WebGPU 着色器与算子首次编译的耗时 |
| `ttftMs` | 从发起生成到第一个 token 产出 |
| `tps` | 首 token 之后的稳态速度，分母不含 prompt 处理 |
| `tokens` / `genMs` | 本次生成的 token 数与首 token 到结束的区间 |

复现：打开页面点 **Load model**，就绪后随便问一句，在 DevTools Console 里筛 `[bench]`。
想量化预热的价值，把 `src/worker.ts` 中 `load()` 末尾那次 `max_new_tokens: 1` 的预热调用注释掉，
在新会话里再跑一次，两次的 `ttftMs` 差值就是着色器编译被前移的时间。

## 桥接协议

消息信封固定为 `{ version, channel, type, payload? }`，`version` 与 `channel` 不一致的消息直接丢弃。

**宿主 → iframe**

| type | 作用 |
|---|---|
| `host.initialize` | 握手，携带 `host`、`bridgeVersion`、`capabilities`；握手前其余消息一律丢弃 |
| `character.load` | 下发角色配置，逐字段校验，任一必填字段不合法则整条拒收 |
| `chat.send` | 发送一条用户消息 |
| `runtime.configure` | 查询运行时状态（`mode` 必须为 `browser-worker`） |
| `runtime.cancel` | 中断当前生成 |
| `host.dispose` | 解绑监听并释放 |

**iframe → 宿主**

| type | 作用 |
|---|---|
| `stage.ready` | 握手完成 |
| `character.loaded` | 角色已生效 |
| `runtime.status` | WebGPU 可用性、模型就绪状态、错误详情 |
| `chat.token` | 流式片段，附带 `tps` 与已生成 token 数 |
| `chat.done` | 本次生成结束 |
| `chat.error` | 带错误码的失败通知 |

## 关键设计

**Worker 单例 + 失败释放。** 模型与 tokenizer 以 `Promise` 形式挂在类上，并发调用拿到同一个
Promise，不会重复下载。但失败时会把 Promise 置空 —— 否则一次网络抖动就会让后续重试永远
拿到同一个 rejected 结果。

**预热代替等待。** 模型就绪后立即用极短输入跑一次 `max_new_tokens: 1` 的推理，提前触发
WebGPU 着色器编译。用户真正发第一条消息时，GPU 管线已经热了。

**四相位故障分类。** 错误不是一坨字符串，而是带 `phase`（`webgpu` / `model` / `generation` /
`worker`）与 `code` 的结构化信封。UI 据此区分"浏览器不支持"、"模型没下载下来"和"推理失败"，
宿主也能拿到同一个错误码做上报。

**崩溃可恢复。** Worker 抛错时终止实例并把引用置空，下一次加载通过递增 `workerEpoch`
重建 Worker，不需要刷新整个页面。

**思考链分栏。** DeepSeek-R1 会在 `<think>` 里先输出推理过程。这里通过检测 `</think>`
对应的 token id 确定分界，流式渲染时实时把内容切成"思考区"和"答案区"，思考区默认折叠。

**输出清洗。** 模型输出是 Markdown，先经 `marked` 转 HTML，再经 `DOMPurify` 清洗，最后交给
MathJax 处理公式。顺序不能反，否则清洗后的标签会被重新渲染。

## 已知限制

- **KV Cache 目前关闭。** `transformers.js` 侧存在 bug，多轮对话每轮都会重算历史 attention。
  代码里保留了 `past_key_values_cache` 的位置，库修复后可直接接回。
- **模型 id 硬编码**在 `worker.ts`，没有模型切换与多档量化选择。
- **对话不持久化。** 点 Reset 后上下文清空，刷新页面需重新加载模型。
- **只支持 WebGPU。** 目前 Chrome / Edge 较新版本可用；Safari 与 Firefox 会落到全屏提示页。
- **单请求串行。** 同一时刻只允许一次生成，并发请求返回 `GENERATION_IN_PROGRESS`。
- **首屏成本高。** 权重 GB 级，首次加载耗时受网络影响明显。

## 目录结构

```
src/
├── App.tsx               主线程：状态机、Worker 生命周期、桥接收发
├── airi-bridge.ts        桥接的 window 适配层（监听、握手、回发）
├── stage-protocol.ts     协议原语：信封校验、角色解析、origin 推导（纯函数）
├── worker.ts             Worker：模型加载、预热、推理、流式回调
└── components/           Chat 渲染、进度条、图标
tests/
├── stage-protocol.test.ts  协议原语的单元测试
└── airi-bridge.test.ts     桥接门禁的行为测试（注入假 window，无 jsdom）
```

把协议原语单独拆成 `stage-protocol.ts` 的原因很实际：这几条判断决定了"谁的消息可以进来"，
写错了不会报错、只会静默放行，必须能被测试钉住。

## 脚本

| 命令 | 作用 |
|---|---|
| `pnpm dev` | 开发服务器（`127.0.0.1:5173`，端口固定） |
| `pnpm build` | `tsc -b` 类型检查 + Vite 生产构建 |
| `pnpm preview` | 预览构建产物（`127.0.0.1:4173`） |
| `pnpm test` | 运行 `tests/` 下全部测试（Node 内置 test runner，无需额外依赖） |
| `pnpm lint` | ESLint |

`pnpm test` 依赖 Node 22.18+ 的原生 TypeScript 类型擦除能力，因此没有引入 vitest / jest。

## 技术栈

React 18 · TypeScript 5.6 · Vite 6 · Tailwind CSS 4
Transformers.js 3.7 · ONNX Runtime Web · WebGPU
marked + DOMPurify（Markdown 渲染与清洗）· better-react-mathjax（公式）

## 与官方示例的差异

官方示例演示的是"浏览器里能不能跑通推理"。本项目把它推向"能不能嵌进产品"，主要改动：

| 能力 | 说明 |
|---|---|
| 宿主桥接 | 新增 `airi-bridge.ts` + `stage-protocol.ts`：版本化信封、origin 与 `event.source` 校验、握手门禁、角色配置下发 |
| 故障分类 | 新增四相位错误码（`WEBGPU_UNAVAILABLE` / `MODEL_LOAD_FAILED` / `GENERATION_FAILED` / `WORKER_CRASHED` 等），替代原示例的单一错误字符串 |
| 崩溃恢复 | Worker 异常后按 epoch 重建，不刷新页面 |
| 加载可靠性 | 模型 Promise 失败时主动释放，重试不再复用 rejected Promise |
| 角色化 | 支持宿主下发角色配置并注入 system prompt |
| 输出安全 | Markdown 渲染后统一经 DOMPurify 清洗 |
| 测试 | 协议原语与桥接门禁的行为测试 |

原始示例的版权与许可归 Hugging Face 所有，本仓库仅保留其演示性代码结构作为起点。
