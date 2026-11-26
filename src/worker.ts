/**
 * worker.ts — Web Worker 线程
 *
 * 【为什么需要 Web Worker？】
 * 模型的下载、加载和推理都是计算密集型操作。如果在主线程执行，会阻塞 UI 渲染，
 * 导致页面卡死、无法响应点击。把耗时任务放到 Worker 线程，主线程只负责收发消息
 * 和渲染 UI，两者通过 postMessage 通信，互不阻塞。
 *
 * 【通信协议】
 * 主线程 → Worker: { type: "check" | "load" | "generate" | "interrupt" | "reset", data?: any }
 * Worker → 主线程: { status: "loading" | "initiate" | "progress" | "done" | "ready" | "start" | "update" | "complete" | "error", ... }
 *
 * 【整体流程】
 * 1. check() — 检测浏览器是否支持 WebGPU
 * 2. load()  — 从 HuggingFace 下载模型 → 编译 GPU 着色器 → 预热 → 通知主线程"就绪"
 * 3. generate() — 接收对话消息，执行推理，逐 token 流式输出结果
 */

import {
  AutoTokenizer,
  AutoModelForCausalLM,
  TextStreamer,
  InterruptableStoppingCriteria,
  env,
  type PreTrainedTokenizer,
  type PreTrainedModel,
} from "@huggingface/transformers";

// 模型权重默认从 huggingface.co 拉取。在中国大陆网络下直连通常不可用，
// 可通过 VITE_HF_HOST 指向镜像（见 .env.example），不影响默认行为。
const hfHost = import.meta.env.VITE_HF_HOST as string | undefined;
if (hfHost) {
  env.remoteHost = hfHost;
}

// ============================================================================
// 〇、性能埋点
// ============================================================================

/**
 * 记录加载与推理的耗时，用于量化「冷启动预热」的效果。
 *
 * 三个数字是这层埋点的目的：
 * — downloadMs  模型权重下载 + 初始化（首次冷启动的主要开销）
 * — warmupMs    1-token 预热（触发 WebGPU 着色器编译）
 * — ttftMs      首 token 延迟（用户真正感知的「卡多久」）
 *
 * 不预热时，着色器编译会挤在第一次真推理里，ttft 会明显变长；
 * 预热后这段时间被前移到加载阶段。
 */
interface BenchSnapshot {
  /** 模型下载 + 初始化耗时 */
  downloadMs?: number;
  /** 预热耗时（触发着色器编译） */
  warmupMs?: number;
  /** 首 token 延迟：从发起生成到第一个 token 产出 */
  ttftMs?: number;
  /** 首 token 之后的稳定生成速度 */
  tps?: number;
  /** 本次生成的 token 总数 */
  tokens?: number;
  /** 首 token 到结束的耗时 */
  genMs?: number;
}

const bench: BenchSnapshot = {};

function reportBench(stage: "load" | "generate") {
  const snapshot = { stage, ...bench };
  // 同时走两条路：UI 侧可订阅，控制台可直接复制
  self.postMessage({ status: "bench", data: snapshot });
  console.log(`[bench] ${JSON.stringify(snapshot)}`);
}

type ErrorPhase = "webgpu" | "model" | "generation" | "worker";

function errorMessage(error: unknown): string {
  if (error instanceof Error && error.message) return error.message;
  if (typeof error === "string" && error) return error;
  try {
    return JSON.stringify(error) || "Unknown worker error";
  } catch {
    return "Unknown worker error";
  }
}

function errorCode(phase: ErrorPhase, explicitCode?: string): string {
  if (explicitCode) return explicitCode;
  switch (phase) {
    case "webgpu": return "WEBGPU_UNAVAILABLE";
    case "model": return "MODEL_LOAD_FAILED";
    case "generation": return "GENERATION_FAILED";
    default: return "WORKER_CRASHED";
  }
}

/** Send a serialisable error envelope. Never let error reporting throw. */
function postError(error: unknown, phase: ErrorPhase, explicitCode?: string) {
  const message = errorMessage(error);
  try {
    self.postMessage({
      status: "error",
      data: message,
      error: message,
      phase,
      code: errorCode(phase, explicitCode),
    });
  } catch {
    // The worker may be shutting down; there is nothing else to report.
  }
}

// ============================================================================
// 一、WebGPU 特性检测
// ============================================================================

/**
 * 检测浏览器是否支持 WebGPU
 *
 * WebGPU 是新一代浏览器图形 API，允许 JS 直接调用 GPU 进行计算。
 * 目前（2024-2025）仅在 Chrome/Edge 的较新版本中支持。
 * navigator.gpu.requestAdapter() 尝试获取 GPU 适配器，
 * 如果返回 null 说明浏览器不支持或显卡驱动有问题。
 */
async function check() {
  try {
    const gpu = typeof navigator !== "undefined" ? navigator.gpu : undefined;
    if (!gpu) throw new Error("WebGPU is not supported by this browser");
    const adapter = await gpu.requestAdapter();
    if (!adapter) throw new Error("WebGPU is not supported (no adapter found)");
    self.postMessage({ status: "checked", data: "WebGPU is available" });
  } catch (error) {
    postError(error, "webgpu");
  }
}

// ============================================================================
// 二、文本生成管线 — 单例模式
// ============================================================================

/**
 * TextGenerationPipeline（文本生成管线）
 *
 * 【为什么用单例模式？】
 * 模型文件非常大（GB 级别），Tokenizer 和 Model 各只需加载一次。
 * 如果每次推理都重新加载，内存会爆炸，而且下载耗时无法接受。
 * 单例保证全局只有一个 tokenizer 实例和一个 model 实例，复用到底。
 *
 * 【单例的关键设计】
 * — static 属性：tokenizer 和 model 存在类上，不随实例变化
 * — 懒加载（Lazy Initialization）：只有第一次调用 getInstance() 时才下载
 * — Promise 复用：tokenizer/model 是 Promise，利用 JS 的 Promise 机制，
 *   多次调用 getInstance() 在加载完成前拿到的是同一个 Promise，加载完成后
 *   直接 resolve，不会重复下载。
 */
class TextGenerationPipeline {
  /** 模型在 HuggingFace 上的标识符，ONNX 格式针对 WebGPU 优化 */
  static model_id = "onnx-community/DeepSeek-R1-Distill-Qwen-1.5B-ONNX";

  /**
   * Tokenizer：将文本切分成 token（模型能理解的最小语义单元）
   * 同时也负责将 token 解码回文本、应用 chat template 等
   */
  static tokenizer: Promise<PreTrainedTokenizer> | null = null;

  /**
   * Model：实际的神经网络模型，在 GPU 上执行推理
   * dtype: "q4f16" 表示使用 4-bit 量化（量化后的权重 + float16 激活值）
   * device: "webgpu" 指定在 GPU 上运行
   */
  static model: Promise<PreTrainedModel> | null = null;

  /**
   * 获取管线实例（懒加载 + 单例）
   * @param progress_callback — 下载进度回调，用于实时更新进度条
   */
  static async getInstance(progress_callback?: (x: unknown) => void) {
    let tokenizer = this.tokenizer;
    let model = this.model;
    try {
      // Keep the in-flight promises for concurrent callers, but never retain a
      // rejected promise: a later retry must start a fresh download/load.
      if (!tokenizer) {
        tokenizer = AutoTokenizer.from_pretrained(this.model_id, {
          progress_callback,
        });
        this.tokenizer = tokenizer;
      }
      if (!model) {
        model = AutoModelForCausalLM.from_pretrained(this.model_id, {
          dtype: "q4f16" as const,
          device: "webgpu",
          progress_callback,
        });
        this.model = model;
      }
      return await Promise.all([tokenizer, model]);
    } catch (error) {
      if (this.tokenizer === tokenizer) this.tokenizer = null;
      if (this.model === model) this.model = null;
      throw error;
    }
  }
}

// ============================================================================
// 三、可中断停止条件
// ============================================================================

/**
 * InterruptableStoppingCriteria
 *
 * 推理过程中，模型逐个生成 token。stopping_criteria 在每次生成 token 后
 * 被调用，如果返回 true 就停止生成。
 *
 * 这里用它实现"用户点击停止按钮 → 中断推理"的功能：
 * — interrupt()：设置中断标志
 * — reset()：清除中断标志，为下一次推理做准备
 */
const stopping_criteria = new InterruptableStoppingCriteria();

// ============================================================================
// 四、KV Cache（键值缓存）
// ============================================================================

/**
 * KV Cache（Key-Value Cache）
 *
 * 【什么是 KV Cache？】
 * Transformer 模型在生成每个 token 时都要计算 attention。KV Cache 把之前
 * 所有 token 的 Key 和 Value 矩阵缓存起来，后续步骤只需计算新 token 的
 * attention，避免重复计算。对于多轮对话，缓存可以跨轮复用，显著加速。
 *
 * 当前暂时禁用（库侧有 bug），保留变量为后续版本准备。
 */
let past_key_values_cache: unknown = null;
let activeGeneration = false;

// ============================================================================
// 五、消息类型
// ============================================================================

/** 对话消息结构，兼容 OpenAI 的 Chat Completions 格式 */
interface Message {
  role: string;
  content: string;
}

// ============================================================================
// 六、核心推理函数 generate()
// ============================================================================

/**
 * 执行文本生成（推理）
 *
 * 【整体流程】
 * 1. 把对话消息通过 chat template 转换成模型输入格式
 * 2. 获取 <think> 和 </think> 的 token ID（DeepSeek-R1 用它标记思考过程）
 * 3. 设置流式输出：每生成一个 token 就通知主线程更新 UI
 * 4. 调用 model.generate() 执行推理
 * 5. 推理完成后发送 complete 消息
 *
 * 【DeepSeek-R1 的特殊之处 — 思考链（Chain of Thought）】
 * DeepSeek-R1 是一个"推理模型"，它会在给出最终答案前先输出一段思考过程：
 *   1. "thinking" 阶段 — 模型在 <think>...</think> 标签内输出推理过程
 *   2. "answering" 阶段 — 模型在 </think> 之后输出最终答案
 *
 * 我们通过检测 </think> token 来识别这两个阶段的分界点，
 * 从而在前端把"思考过程"和"最终答案"分开渲染。
 *
 * @param messages — 完整的对话历史（包含所有 user 和 assistant 消息）
 */
async function generate(messages: Message[]) {
  // 获取 tokenizer 和 model 实例（单例，不会重复加载）
  const [tokenizer, model] = await TextGenerationPipeline.getInstance();

  // 【Chat Template】
  // 将对话消息转换成模型训练时使用的格式，包括添加特殊标记
  // （如 <|im_start|>user\n...<|im_end|>），确保模型正确理解对话结构
  const inputs = tokenizer.apply_chat_template(messages, {
    add_generation_prompt: true,  // 末尾添加生成提示，告诉模型"轮到你了"
    return_dict: true,            // 返回字典格式而非 tensor 列表
  });

  // 【关键 Token ID】
  // DeepSeek-R1 使用特殊 token <think> (151648) 和 </think> (151649)
  // 来包裹思考过程。我们通过编码这两个标签获取它们的 token ID，
  // 然后在 token 回调中检测 </think> 的出现来切换状态。
  const [_START_THINKING_TOKEN_ID, END_THINKING_TOKEN_ID] = tokenizer.encode(
    "<think></think>",
    { add_special_tokens: false },
  );

  // 【状态追踪】
  let state: "thinking" | "answering" = "thinking";  // 当前在思考还是回答
  let startTime: number | undefined;                    // 推理开始时间
  let numTokens = 0;                                   // 已生成 token 数
  let tps: number | undefined;                         // Tokens Per Second（生成速度）
  let lastTokenAt: number | undefined;                 // 最近一个 token 的时间戳（用于稳态 TPS）

  /**
   * Token 级别回调 — 每个 token 生成时触发
   *
   * 在这里做两件事：
   * 1. 计算实时 TPS（tokens per second）
   * 2. 检测 </think> token → 切换状态为 "answering"
   *
   * 注意：tokens 参数是 bigint[] 类型，需要用 Number() 转换后比较
   */
  const token_callback_function = (tokens: bigint[]) => {
    // 第一个 token 生成时记录开始时间（使用 ??= 只在第一次赋值）
    const now = performance.now();
    startTime ??= now;
    lastTokenAt = now;

    // 从第二个 token 开始计算 TPS（第一个 token 包含 prompt 处理时间，不准确）
    if (numTokens++ > 0) {
      tps = (numTokens / (performance.now() - startTime!)) * 1000;
    }

    // 检测到 </think> token → 思考结束，开始输出答案
    if (Number(tokens[0]) === END_THINKING_TOKEN_ID) {
      state = "answering";
    }
  };

  /**
   * 文本级别回调 — 每当有新的文本片段可用时触发
   *
   * TextStreamer 会把 token 解码成文本，累积到一定量后调用此回调。
   * 我们通过 postMessage 把新文本 + 实时状态发送给主线程渲染。
   */
  const callback_function = (output: string) => {
    self.postMessage({
      status: "update",
      output,      // 本次新生成出来的文本片段
      tps,         // 当前实时 TPS
      numTokens,   // 已生成总 token 数
      state,       // "thinking" 还是 "answering"
    });
  };

  /**
   * TextStreamer — 流式输出器
   *
   * 包装了 tokenizer，负责将 token 解码为文本并分批输出。
   * skip_prompt: 不输出 prompt 部分，只输出模型生成的新内容
   * skip_special_tokens: 过滤掉特殊 token（如 <|im_end|>）
   */
  const streamer = new TextStreamer(tokenizer, {
    skip_prompt: true,
    skip_special_tokens: true,
    callback_function,       // 文本回调
    token_callback_function, // token 回调
  });

  // 通知主线程：推理已经开始，准备接收输出
  self.postMessage({ status: "start" });

  // TTFT 的起算点：从这里到第一个 token 产出，就是用户感知的「卡多久」
  const generateStart = performance.now();

  // 【执行推理】
  // model.generate() 是核心推理方法，内部会：
  // 1. 将输入 token 送入神经网络
  // 2. 逐层计算（在 GPU 上并行执行）
  // 3. 从输出概率分布中采样下一个 token
  // 4. 重复直到达到 max_new_tokens 或触发停止条件
  //
  // 参数说明：
  // — do_sample: false   使用贪婪解码（每次选概率最高的 token），结果确定
  // — max_new_tokens: 2048  最多生成 2048 个新 token
  // — return_dict_in_generate: true  返回完整结果（含 past_key_values）
  //
  // 注意：使用 as any 绕过库的类型定义不完整问题（运行时完全正常）
  const result: any = await (model as any).generate({
    ...(inputs as Record<string, unknown>),
    // TODO: 等库修复后重新启用 KV Cache
    // past_key_values: past_key_values_cache,

    do_sample: false,

    max_new_tokens: 2048,
    streamer,
    stopping_criteria,
    return_dict_in_generate: true,
  });

  // 保存 KV Cache 供下一轮对话复用（当前暂未启用）
  past_key_values_cache = result.past_key_values;

  // 批量解码最终的完整序列（用于日志或备份）
  const decoded = tokenizer.batch_decode(result.sequences, {
    skip_special_tokens: true,
  });

  // 通知主线程：推理完成
  self.postMessage({
    status: "complete",
    output: decoded,
  });

  // 稳态 TPS：只统计首 token 之后的区间，避免把 prompt 处理算进生成速度
  if (startTime && lastTokenAt && numTokens > 1) {
    const span = lastTokenAt - startTime;
    bench.genMs = Math.round(span);
    bench.tokens = numTokens;
    bench.tps = Number(((numTokens - 1) / (span / 1000)).toFixed(2));
    bench.ttftMs = Math.round(startTime - generateStart);
    reportBench("generate");
  }
}

// ============================================================================
// 七、模型加载函数 load()
// ============================================================================

/**
 * 加载模型
 *
 * 【加载流程】
 * 1. 下载 tokenizer 和 model（GB 级别，走 progress_callback 实时汇报进度）
 * 2. 编译 GPU 着色器 + 预热（用 "a" 跑一次推理，触发 GPU 着色器编译）
 * 3. 通知主线程"就绪"
 *
 * 【为什么需要预热？】
 * WebGPU 在首次推理时需要编译着色器（Shader），这是一个耗时操作。
 * 如果不预热，用户发第一条消息时会卡很久才出结果，体验很差。
 * 预热相当于"提前把 GPU 管线准备好"，让用户的第一条消息秒出。
 */
async function load() {
  // 阶段 1：下载模型文件
  self.postMessage({
    status: "loading",
    data: "正在加载模型...",
  });

  const downloadStart = performance.now();

  // 开始下载，传入 progress_callback 用于实时汇报下载进度
  // Transformers.js 的 progress_callback 会发回 { status: "initiate" | "progress" | "done", file, progress, total } 格式
  await TextGenerationPipeline.getInstance((x) => {
    self.postMessage(x);
  });

  bench.downloadMs = Math.round(performance.now() - downloadStart);

  // 阶段 2：编译着色器 + 预热
  self.postMessage({
    status: "loading",
    data: "正在编译着色器和预热模型...",
  });

  const warmupStart = performance.now();

  // 用极短的输入 "a" 跑一次推理，触发 WebGPU 着色器编译
  // 编译完成后 GPU 管线就绪，后续推理会快很多
  const [tokenizer, model] = await TextGenerationPipeline.getInstance();
  const warmupInputs = tokenizer("a");
  await (model as any).generate({ ...warmupInputs, max_new_tokens: 1 });

  bench.warmupMs = Math.round(performance.now() - warmupStart);
  reportBench("load");

  self.postMessage({ status: "ready" });
}

// ============================================================================
// 八、消息路由 — Worker 的"主循环"
// ============================================================================

/**
 * 监听主线程发来的消息，根据 type 分发到不同的处理函数
 *
 * 支持的消息类型：
 * — "check"     → 检测 WebGPU 是否可用
 * — "load"      → 开始下载并加载模型
 * — "generate"  → 执行文本生成推理
 * — "interrupt" → 中断当前正在进行的推理
 * — "reset"     → 清空对话上下文和 KV Cache，开始新对话
 */
self.addEventListener("message", (e: MessageEvent) => {
  const { type, data } = e.data ?? {};

  switch (type) {
    case "check":
      void check();
      break;

    case "load":
      void load().catch((error) => postError(error, "model"));
      break;

    case "generate":
      if (activeGeneration) {
        postError(new Error("A generation is already active"), "generation", "GENERATION_IN_PROGRESS");
        break;
      }
      activeGeneration = true;
      stopping_criteria.reset();
      void generate(data)
        .catch((error) => postError(error, "generation"))
        .finally(() => {
          activeGeneration = false;
        });
      break;

    case "interrupt":
      // 用户点击停止 → 触发中断，model.generate() 在下一次检查时终止
      stopping_criteria.interrupt();
      break;

    case "reset":
      // 清空 KV Cache 和停止条件，开始全新对话
      past_key_values_cache = null;
      stopping_criteria.reset();
      break;
  }
});

// Catch failures that happen outside an explicitly handled request (for
// example a module evaluation error or an unexpected rejected promise).
self.addEventListener("error", (event: ErrorEvent) => {
  event.preventDefault();
  postError(event.error ?? event.message, "worker");
});

self.addEventListener("unhandledrejection", (event: PromiseRejectionEvent) => {
  event.preventDefault();
  postError(event.reason, "worker");
});
