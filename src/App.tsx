/**
 * App.tsx — 应用主组件
 *
 * 【架构概览】
 * 整个应用采用"主线程 UI + Worker 线程推理"的架构：
 *   ┌─────────────────────┐     postMessage      ┌──────────────────┐
 *   │   主线程 (App.tsx)   │ ◄──────────────────► │  Worker (worker.ts) │
 *   │  — UI 渲染           │                      │  — 模型加载        │
 *   │  — 用户交互处理       │                      │  — 推理执行        │
 *   │  — 状态管理          │                      │  — 进度汇报        │
 *   └─────────────────────┘                      └──────────────────┘
 *
 * 【应用状态流转】
 *   null（初始）→ "loading"（下载中）→ "ready"（就绪，可对话）
 *                                          ↓
 *                                    isRunning=true（推理中）
 *                                          ↓
 *                                    isRunning=false（推理完成）
 *
 * 【关键设计决策】
 * 1. useRef 存 Worker 引用 — 不触发重渲染，且组件卸载时能正确清理
 * 2. useEffect 管理 Worker 生命周期 — 挂载时创建，卸载时解绑
 * 3. 自动滚动 — 推理时如果用户在底部，自动跟随；如果用户上滑查看历史，不打扰
 * 4. 非受控 textarea 高度 — 用 JS 动态计算高度，实现 auto-resize
 */

import { useEffect, useState, useRef, type FormEvent, type KeyboardEvent } from "react";

import Chat from "./components/Chat.tsx";
import ArrowRightIcon from "./components/icons/ArrowRightIcon.tsx";
import StopIcon from "./components/icons/StopIcon.tsx";
import Progress from "./components/Progress.tsx";
import { createStageBridge, type AiriCharacter } from "./airi-bridge.ts";

// ============================================================================
// 常量
// ============================================================================

/**
 * WebGPU 可用性检测
 *
 * !!navigator.gpu 将 undefined 转为 false。
 * 在不支持 WebGPU 的浏览器中，navigator.gpu 为 undefined。
 * 双重取反将其转为布尔值，方便在 JSX 中做条件渲染。
 */
const IS_WEBGPU_AVAILABLE: boolean = typeof navigator !== "undefined" && !!navigator.gpu;

/**
 * 粘性滚动阈值（像素）
 *
 * 当用户距离聊天框底部小于 120px 时，认为用户"在底部"，
 * 自动跟随新消息滚动。如果用户向上翻看历史超过 120px，
 * 则不会自动滚动，避免打断阅读。
 */
const STICKY_SCROLL_THRESHOLD = 120;

/**
 * 示例问题列表
 * 模型加载后、用户还没发消息时，显示在聊天区供用户点击
 */
const EXAMPLES: string[] = [
  "Solve the equation x^2 - 3x + 2 = 0",
  "Lily is three times older than her son. In 15 years, she will be twice as old as him. How old is she now?",
  "Write python code to compute the nth fibonacci number.",
];

// ============================================================================
// 类型定义
// ============================================================================

/**
 * 对话消息结构
 *
 * role: "user" | "assistant" — 发送者角色
 * content: string — 消息文本
 * answerIndex?: number — DeepSeek-R1 特有字段，标记"思考"和"回答"的分界位置
 *   例如：content = "思考内容…最终答案"，answerIndex = 4 表示前4个字符是思考过程
 */
interface Message {
  role: "user" | "assistant";
  content: string;
  answerIndex?: number;
}

/** 下载进度条目 */
interface ProgressItem {
  file: string;    // 文件名（如 "model.onnx"）
  progress: number; // 下载进度百分比
  total: number;    // 文件总大小（字节）
}

/** 应用整体状态 */
type Status = "loading" | "ready" | null;

// ============================================================================
// App 组件
// ============================================================================

function App() {
  // --------------------------------------------------------------------------
  // Refs（引用）— 不触发重渲染的持久化引用
  // --------------------------------------------------------------------------

  /**
   * Web Worker 引用
   * 使用 useRef 而非 useState 的原因：
   * — Worker 创建后不需要触发 UI 更新
   * — 在 useEffect 清理函数中需要访问同一个 Worker 实例
   */
  const worker = useRef<Worker | null>(null);

  /** 输入框 DOM 引用，用于动态调整高度 */
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);

  /** 聊天容器 DOM 引用，用于自动滚动到底部 */
  const chatContainerRef = useRef<HTMLDivElement | null>(null);
  const characterRef = useRef<AiriCharacter | null>(null);
  const bridgeRef = useRef<ReturnType<typeof createStageBridge> | null>(null);
  const statusRef = useRef<Status>(null);
  const errorRef = useRef<string | null>(null);
  const isRunningRef = useRef(false);
  const generationRequestedRef = useRef(false);
  const activeRequestRef = useRef<number | null>(null);
  const loadRequestedRef = useRef(false);

  // --------------------------------------------------------------------------
  // State（状态）— 变化时触发 UI 重渲染
  // --------------------------------------------------------------------------

  // --- 模型状态 ---
  /** 当前状态：null=初始, "loading"=加载中, "ready"=就绪 */
  const [status, setStatus] = useState<Status>(null);
  /** 错误信息（模型、WebGPU 或 Worker 失败时显示） */
  const [error, setError] = useState<string | null>(null);
  const [errorPhase, setErrorPhase] = useState<"webgpu" | "model" | "generation" | "worker" | null>(null);
  const [workerEpoch, setWorkerEpoch] = useState(0);
  /** 加载阶段的提示文字（如 "正在下载模型..." / "正在编译着色器..."） */
  const [loadingMessage, setLoadingMessage] = useState("");
  /** 文件下载进度列表（可能有多个文件同时下载） */
  const [progressItems, setProgressItems] = useState<ProgressItem[]>([]);
  /** 是否正在推理中 */
  const [isRunning, setIsRunning] = useState(false);

  // --- 对话状态 ---
  /** 用户当前在输入框中键入的文本 */
  const [input, setInput] = useState("");
  /** 完整的对话历史（包含 user 和 assistant 消息） */
  const [messages, setMessages] = useState<Message[]>([]);
  /** 实时 TPS（tokens per second），用于显示生成速度 */
  const [tps, setTps] = useState<number | null>(null);
  /** 已生成的总 token 数 */
  const [numTokens, setNumTokens] = useState<number | null>(null);
  const [characterName, setCharacterName] = useState<string | null>(null);

  useEffect(() => {
    statusRef.current = status;
  }, [status]);

  useEffect(() => {
    errorRef.current = error;
  }, [error]);

  useEffect(() => {
    isRunningRef.current = isRunning;
  }, [isRunning]);

  // ==========================================================================
  // 用户交互处理函数
  // ==========================================================================

  /**
   * 用户发送消息
   *
   * 流程：
   * 1. 将用户消息追加到 messages 数组中
   * 2. 清空 TPS 显示
   * 3. 标记 isRunning=true（进入推理状态）
   * 4. 清空输入框
   *
   * 注意：此时还没有通知 Worker，实际的 generate 消息
   * 由下面的 useEffect 在检测到 messages 变化后自动发送。
   */
  function onEnter(message: string) {
    const trimmed = message.trim();
    if (!trimmed) return;
    if (statusRef.current !== "ready") {
      bridgeRef.current?.emit("chat.error", { code: "MODEL_NOT_READY" });
      return;
    }
    if (isRunningRef.current || activeRequestRef.current !== null) {
      bridgeRef.current?.emit("chat.error", { code: "REQUEST_IN_PROGRESS" });
      return;
    }
    activeRequestRef.current = Date.now();
    generationRequestedRef.current = true;
    setError(null);
    setErrorPhase(null);
    setMessages((prev) => [...prev, { role: "user", content: trimmed }]);
    setTps(null);
    setIsRunning(true);
    setInput("");
  }

  /**
   * 用户点击停止按钮 → 中断推理
   *
   * 注意：这里不设置 isRunning=false，因为 Worker 收到 interrupt 后
   * 还需要一些时间来处理，最终会发 "complete" 消息来结束。
   */
  function onInterrupt() {
    if (!isRunningRef.current) return;
    worker.current?.postMessage({ type: "interrupt" });
  }

  function loadModel() {
    onInterrupt();
    generationRequestedRef.current = false;
    activeRequestRef.current = null;
    isRunningRef.current = false;
    setIsRunning(false);
    setError(null);
    setErrorPhase(null);
    setProgressItems([]);
    setLoadingMessage("正在加载模型...");
    setStatus("loading");

    if (worker.current) {
      worker.current.postMessage({ type: "load" });
    } else {
      loadRequestedRef.current = true;
      setWorkerEpoch((value) => value + 1);
    }
  }

  useEffect(() => {
    const bridge = createStageBridge({
      onCharacterLoad: (character) => {
        characterRef.current = character;
        setCharacterName(character.character.name);
      },
      onChatSend: onEnter,
      onCancel: onInterrupt,
      onDispose: () => {
        onInterrupt();
        generationRequestedRef.current = false;
        activeRequestRef.current = null;
        isRunningRef.current = false;
        setIsRunning(false);
        characterRef.current = null;
      },
      onRuntimeConfigure: () => {
        const currentError = errorRef.current;
        bridgeRef.current?.emit("runtime.status", {
          mode: "browser-worker",
          status: currentError ? "error" : statusRef.current === "ready" ? "ready" : "loading",
          webgpu: IS_WEBGPU_AVAILABLE ? "available" : "unavailable",
          model: currentError ? "error" : statusRef.current === "ready" ? "ready" : "not-loaded",
          ...(currentError ? { detail: currentError } : {}),
        });
      },
    });
    bridgeRef.current = bridge;

    bridge.emit("runtime.status", {
      mode: "browser-worker",
      status: error ? "error" : status === "ready" ? "ready" : "loading",
      webgpu: IS_WEBGPU_AVAILABLE ? "available" : "unavailable",
      model: error ? "error" : status === "ready" ? "ready" : "not-loaded",
      ...(error ? { detail: error } : {}),
    });
    return () => {
      bridge.dispose();
      bridgeRef.current = null;
    };
  // The bridge is an external subscription. The Worker and character state live in refs.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  /**
   * 动态调整输入框高度（auto-resize）
   *
   * 原理：
   * 1. 先将高度重置为 auto，让浏览器计算出内容的实际高度
   * 2. 取计算高度，限制在 [24px, 200px] 范围内
   * 3. 设置新高度
   *
   * 每次 input 状态变化时触发（通过 useEffect）。
   */
  function resizeInput() {
    if (!textareaRef.current) return;

    const target = textareaRef.current;
    target.style.height = "auto";  // 先重置，否则 scrollHeight 不会变小
    const newHeight = Math.min(Math.max(target.scrollHeight, 24), 200);
    target.style.height = `${newHeight}px`;
  }

  // 每当 input 内容变化时，重新调整输入框高度
  useEffect(() => {
    resizeInput();
  }, [input]);

  // ==========================================================================
  // Web Worker 生命周期管理（核心）
  // ==========================================================================

  /**
   * 【最重要的 useEffect — 组件挂载时创建 Worker 并绑定消息监听】
   *
   * 在组件首次渲染时：
   * 1. 创建 Worker 实例（指向 worker.ts）
   * 2. 发送 "check" 消息检测 WebGPU
   * 3. 绑定 message 和 error 事件监听器
   * 4. 返回清理函数，确保组件卸载时移除监听器（防止内存泄漏）
   *
   * 依赖数组为 []，意味着只在组件挂载时执行一次。
   */
  useEffect(() => {
    // Create one Worker per mounted App. A crashed Worker is replaced on the
    // next epoch so the reload action can recover without a full page refresh.
    const instance = worker.current ?? new Worker(new URL("./worker.ts", import.meta.url), {
      type: "module",
    });
    worker.current = instance;
    instance.postMessage({ type: "check" });
    if (loadRequestedRef.current) {
      loadRequestedRef.current = false;
      instance.postMessage({ type: "load" });
    }

    /**
     * Worker 消息处理 — 根据 status 字段分发到不同逻辑
     *
     * Worker 发来的每种消息类型和它在这个应用中的含义：
     *
     * "loading"   → 开始加载（更新状态提示文字）
     * "initiate"  → 某个文件开始下载（在进度列表中添加一项）
     * "progress"  → 某个文件的下载进度更新（更新进度列表中对应项的百分比）
     * "done"      → 某个文件下载完成（从进度列表中移除）
     * "ready"     → 模型就绪（切换到聊天界面）
     * "start"     → 推理开始（在消息列表中添加一个空的 assistant 消息占位）
     * "update"    → 推理输出新内容（追加到最后一个 assistant 消息的 content 中）
     * "complete"  → 推理完成（恢复按钮可点击状态）
     * "error"     → 出错（显示错误信息）
     */
    const onMessageReceived = (e: MessageEvent) => {
      switch (e.data.status) {
        case "loading":
          // 模型开始加载：更新状态为 loading，显示提示文字
          setStatus("loading");
          setLoadingMessage(e.data.data as string);
          break;

        case "initiate":
          // 新文件开始下载：在进度列表末尾添加一项
          setProgressItems((prev) => [...prev, e.data as ProgressItem]);
          break;

        case "progress":
          // 文件下载进度更新：找到同名的文件并更新其进度
          setProgressItems((prev) =>
            prev.map((item) => {
              if (item.file === e.data.file) {
                return { ...item, ...e.data };
              }
              return item;
            }),
          );
          break;

        case "done":
          // 文件下载完成：从进度列表中移除此文件
          setProgressItems((prev) =>
            prev.filter((item) => item.file !== e.data.file),
          );
          break;

        case "ready":
          // 模型就绪！切换到对话模式
          setStatus("ready");
          setError(null);
          setErrorPhase(null);
          bridgeRef.current?.emit("runtime.status", {
            mode: "browser-worker",
            status: "ready",
            webgpu: IS_WEBGPU_AVAILABLE ? "available" : "unavailable",
            model: "ready",
          });
          break;

        case "start":
          // Worker 开始推理：在消息列表中添加一个空的 assistant 占位
          setIsRunning(true);
          isRunningRef.current = true;
          setMessages((prev) => [
            ...prev,
            { role: "assistant", content: "" },
          ]);
          break;

        case "update":
          {
            // Worker 产出新文本片段：追加到当前 assistant 消息的末尾
            const { output, tps, numTokens, state } = e.data as {
              output: string;
              tps: number;
              numTokens: number;
              state: string;
            };
            setTps(tps);
            setNumTokens(numTokens);
            bridgeRef.current?.emit("chat.token", { output, tps, numTokens, state });
            setMessages((prev) => {
              const last = prev.at(-1);
              if (!last || last.role !== "assistant") return prev;
              const cloned = [...prev];
              const data: Message = {
                ...last,
                content: last.content + output,  // 追加新文本
              };
              /**
               * 【DeepSeek-R1 思考链的关键逻辑】
               *
               * 当 Worker 报告 state 从 "thinking" 变为 "answering" 时，
               * 记录 answerIndex = 当前 content 的长度。
               *
               * 这个 answerIndex 标记了思考内容和答案内容的分界点：
               * — content[0..answerIndex) = 思考过程（<think>...</think> 中的内容）
               * — content[answerIndex..] = 最终答案
               *
               * Chat 组件利用 answerIndex 分别渲染思考区和答案区。
               */
              if (data.answerIndex === undefined && state === "answering") {
                data.answerIndex = last.content.length;
              }
              cloned[cloned.length - 1] = data;
              return cloned;
            });
          }
          break;

        case "complete":
          // 推理完成：恢复界面可交互状态
          generationRequestedRef.current = false;
          activeRequestRef.current = null;
          isRunningRef.current = false;
          setIsRunning(false);
          bridgeRef.current?.emit("chat.done", {});
          break;

        case "error": {
          const phase = (e.data.phase ?? (statusRef.current === "loading" ? "model" : "generation")) as
            | "webgpu" | "model" | "generation" | "worker";
          const message = String(e.data.error ?? e.data.data ?? "Unknown worker error");
          generationRequestedRef.current = false;
          activeRequestRef.current = null;
          isRunningRef.current = false;
          setIsRunning(false);
          setError(message);
          setErrorPhase(phase);
          if (phase === "model" || phase === "webgpu" || phase === "worker") setStatus(null);
          const code = typeof e.data.code === "string" ? e.data.code : "MODEL_ERROR";
          bridgeRef.current?.emit("runtime.status", {
            mode: "browser-worker",
            status: phase === "worker" ? "crashed" : "error",
            webgpu: phase === "webgpu" ? "unavailable" : IS_WEBGPU_AVAILABLE ? "available" : "unavailable",
            model: phase === "model" ? "failed" : "error",
            detail: message,
          });
          bridgeRef.current?.emit("chat.error", { code });
          break;
        }
      }
    };

    // Worker 脚本执行出错时触发（如网络错误、脚本语法错误等）
    const onErrorReceived = (e: ErrorEvent) => {
      e.preventDefault();
      const message = e.message || "Worker crashed unexpectedly";
      generationRequestedRef.current = false;
      activeRequestRef.current = null;
      isRunningRef.current = false;
      setIsRunning(false);
      setError(message);
      setErrorPhase("worker");
      setStatus(null);
      bridgeRef.current?.emit("runtime.status", {
        mode: "browser-worker",
        status: "crashed",
        webgpu: IS_WEBGPU_AVAILABLE ? "available" : "unavailable",
        model: "error",
        detail: message,
      });
      bridgeRef.current?.emit("chat.error", { code: "WORKER_CRASHED" });
      instance.removeEventListener("message", onMessageReceived);
      instance.removeEventListener("error", onErrorReceived);
      instance.removeEventListener("messageerror", onMessageError);
      instance.terminate();
      if (worker.current === instance) worker.current = null;
    };

    const onMessageError = () => {
      onErrorReceived(new ErrorEvent("error", { message: "Worker message could not be decoded" }));
    };

    // 绑定事件监听
    instance.addEventListener("message", onMessageReceived);
    instance.addEventListener("error", onErrorReceived);
    instance.addEventListener("messageerror", onMessageError);

    // 【清理函数】— 组件卸载时执行，防止内存泄漏
    return () => {
      instance.removeEventListener("message", onMessageReceived);
      instance.removeEventListener("error", onErrorReceived);
      instance.removeEventListener("messageerror", onMessageError);
      instance.terminate();
      worker.current = null;
      generationRequestedRef.current = false;
      activeRequestRef.current = null;
      isRunningRef.current = false;
    };
  }, [workerEpoch]);

  // ==========================================================================
  // 自动发送推理请求
  // ==========================================================================

  /**
   * 【消息变化 → 自动触发推理】
   *
   * 当 messages 数组变化时：
   * — 如果没有用户消息 → 不触发（初始状态）
   * — 如果最后一条已经是 assistant → 不触发（还在生成中或已完成）
   * — 否则 → 向 Worker 发送 generate 请求
   *
   * 这种设计的好处：上层只需操作 messages 数组，推理自动触发，
   * 不需要在多个地方手动调用 Worker。
   */
  useEffect(() => {
    if (!generationRequestedRef.current) return;
    generationRequestedRef.current = false;
    if (messages.filter((x) => x.role === "user").length === 0) {
      // 还没有用户消息，什么都不做
      return;
    }
    if (messages.at(-1)!.role === "assistant") {
      // 最后一条消息已经是 assistant 的，说明正在生成或已生成完毕
      return;
    }
    setTps(null);
    const character = characterRef.current;
    const systemMessage = character ? {
      role: "system",
      content: `You are ${character.character.name}. Stay consistent with this character. Personality: ${character.character.personality}. Backstory: ${character.character.backstory}${character.character.extra ? ` Additional notes: ${character.character.extra}.` : ""}`,
    } : null;
    try {
      if (!worker.current) throw new Error("Worker is not available");
      worker.current.postMessage({ type: "generate", data: systemMessage ? [systemMessage, ...messages] : messages });
    } catch (postError) {
      const message = postError instanceof Error ? postError.message : "Failed to send request to Worker";
      activeRequestRef.current = null;
      isRunningRef.current = false;
      setIsRunning(false);
      setError(message);
      setErrorPhase("worker");
      bridgeRef.current?.emit("chat.error", { code: "WORKER_UNAVAILABLE" });
    }
  }, [messages]);

  // ==========================================================================
  // 自动滚动
  // ==========================================================================

  /**
   * 【聊天区自动滚动】
   *
   * 只在推理进行中（isRunning）时检查。
   *
   * 粘性滚动逻辑：
   * — 如果用户在底部（距离底部 < STICKY_SCROLL_THRESHOLD），自动滚到底
   * — 如果用户向上翻看了历史，不自动滚动（尊重用户意图）
   *
   * 这样既能让用户看到逐字输出的新内容，又不会打断查看历史记录。
   */
  useEffect(() => {
    if (!chatContainerRef.current || !isRunning) return;
    const element = chatContainerRef.current;
    // 计算用户距离底部有多远
    if (
      element.scrollHeight - element.scrollTop - element.clientHeight <
      STICKY_SCROLL_THRESHOLD
    ) {
      // 用户在底部 → 自动滚到底
      element.scrollTop = element.scrollHeight;
    }
  }, [messages, isRunning]);

  // ==========================================================================
  // UI 渲染 — 根据 status 状态显示不同界面
  // ==========================================================================

  /**
   * 三种界面状态：
   * 1. status === null（初始）→ 显示欢迎页 + "Load model" 按钮
   * 2. status === "loading" → 显示下载进度条
   * 3. status === "ready"   → 显示聊天界面 + 输入框
   *
   * 如果浏览器不支持 WebGPU，显示全屏错误提示。
   */
  return IS_WEBGPU_AVAILABLE ? (
    <div className="flex flex-col h-screen mx-auto items justify-end text-gray-800 dark:text-gray-200 bg-white dark:bg-gray-900">
      {/* ==================================================================== */}
      {/* 状态 1：初始界面 — 还没加载模型 */}
      {/* ==================================================================== */}
      {status === null && messages.length === 0 && (
        <div className="h-full overflow-auto scrollbar-thin flex justify-center items-center flex-col relative">
          {/* Logo + 标题 */}
          <div className="flex flex-col items-center mb-1 max-w-[400px] text-center">
            <img
              src="logo.png"
              width="80%"
              height="auto"
              className="block drop-shadow-lg bg-transparent"
            ></img>
            <h1 className="text-4xl font-bold mb-1">AIRI Local Companion</h1>
            <h2 className="font-semibold">
              A next-generation reasoning model that runs locally in your
              browser with WebGPU acceleration.
            </h2>
          </div>

          {/* 模型说明 + 加载按钮 */}
          <div className="flex flex-col items-center px-4">
            <p className="max-w-[510px] mb-4">
              <br />
              {characterName ? `${characterName}'s local reasoning model is ready to load. ` : "You are about to load "}
              <a
                href="https://huggingface.co/onnx-community/DeepSeek-R1-Distill-Qwen-1.5B-ONNX"
                target="_blank"
                rel="noreferrer"
                className="font-medium underline"
              >
                DeepSeek-R1-Distill-Qwen-1.5B
              </a>
              , a 1.5B parameter reasoning LLM optimized for in-browser
              inference. Everything runs entirely in your browser with{" "}
              <a
                href="https://huggingface.co/docs/transformers.js"
                target="_blank"
                rel="noreferrer"
                className="underline"
              >
                🤗&nbsp;Transformers.js
              </a>{" "}
              and ONNX Runtime Web. Weights are fetched once and cached by the
              browser, so every token after that is generated on this device:
              no data is sent to a server, and the runtime keeps working offline.
            </p>

            <p className="max-w-[510px] mb-4 text-sm text-gray-500 dark:text-gray-400">
              This page is the embeddable stage. Authentication and character
              configuration stay on the host side; the profile arrives over a
              versioned bridge only after a verified handshake.
            </p>

            {/* 错误信息（如有） */}
            {error && (
              <div className="text-red-500 text-center mb-2">
                <p className="mb-1">
                  {errorPhase === "webgpu" ? "WebGPU is unavailable:" : errorPhase === "worker" ? "The model Worker stopped:" : "The model request failed:"}
                </p>
                <p className="text-sm" role="alert">{error}</p>
              </div>
            )}

            {/* 加载按钮 — 点击触发 load() */}
            <button
              className="border px-4 py-2 rounded-lg bg-blue-400 text-white hover:bg-blue-500 disabled:bg-blue-100 cursor-pointer disabled:cursor-not-allowed select-none"
              onClick={loadModel}
              disabled={status !== null}
            >
              {error ? "Reload model" : "Load model"}
            </button>
          </div>
        </div>
      )}

      {/* ==================================================================== */}
      {/* 状态 2：加载中 — 显示下载进度 */}
      {/* ==================================================================== */}
      {status === "loading" && (
        <>
          <div className="w-full max-w-[500px] text-left mx-auto p-4 bottom-0 mt-auto">
            <p className="text-center mb-1">{loadingMessage}</p>
            {/* 每个文件一条进度条 */}
            {progressItems.map(({ file, progress, total }, i) => (
              <Progress
                key={i}
                text={file}
                percentage={progress}
                total={total}
              />
            ))}
          </div>
        </>
      )}

      {/* ==================================================================== */}
      {/* 状态 3：就绪 — 聊天界面 */}
      {/* ==================================================================== */}
      {status === "ready" && (
        <div
          ref={chatContainerRef}
          className="overflow-y-auto scrollbar-thin w-full flex flex-col items-center h-full"
        >
          {error && (
            <div className="m-3 flex max-w-[600px] items-center gap-3 border border-red-300 bg-red-50 p-3 text-sm text-red-700 dark:border-red-700 dark:bg-red-950 dark:text-red-200" role="alert">
              <span className="min-w-0 flex-1">{error}</span>
              <button className="underline" onClick={loadModel}>Reload model</button>
            </div>
          )}
          {/* 对话消息列表 */}
          <Chat messages={messages} />

          {/* 还没发过消息时，显示示例问题供用户点击 */}
          {messages.length === 0 && (
            <div>
              {EXAMPLES.map((msg, i) => (
                <div
                  key={i}
                  className="m-1 border border-gray-300 dark:border-gray-600 rounded-md p-2 bg-gray-100 dark:bg-gray-700 cursor-pointer"
                  onClick={() => onEnter(msg)}
                >
                  {msg}
                </div>
              ))}
            </div>
          )}

          {/* 状态栏 — 显示生成速度和 token 数 */}
          <p className="text-center text-sm min-h-6 text-gray-500 dark:text-gray-300">
            {tps && messages.length > 0 && (
              <>
                {/* 推理完成后显示总结文字 */}
                {!isRunning && (
                  <span>
                    Generated {numTokens} tokens in{" "}
                    {(numTokens! / tps).toFixed(2)} seconds&nbsp;&#40;
                  </span>
                )}
                {/* 实时 TPS 数字 + 单位 */}
                {
                  <>
                    <span className="font-medium text-center mr-1 text-black dark:text-white">
                      {tps.toFixed(2)}
                    </span>
                    <span className="text-gray-500 dark:text-gray-300">
                      tokens/second
                    </span>
                  </>
                }
                {/* 推理完成后显示 Reset 按钮 */}
                {!isRunning && (
                  <>
                    <span className="mr-1">&#41;.</span>
                    <span
                      className="underline cursor-pointer"
                      onClick={() => {
                        worker.current!.postMessage({ type: "reset" });
                        setMessages([]);
                      }}
                    >
                      Reset
                    </span>
                  </>
                )}
              </>
            )}
          </p>
        </div>
      )}

      {/* ==================================================================== */}
      {/* 底部输入区域 — 所有状态下都显示（ready 时可用） */}
      {/* ==================================================================== */}
      <div className="mt-2 border border-gray-300 dark:bg-gray-700 rounded-lg w-[600px] max-w-[80%] max-h-[200px] mx-auto relative mb-3 flex">
        <textarea
          ref={textareaRef}
          className="scrollbar-thin w-[550px] dark:bg-gray-700 px-3 py-4 rounded-lg bg-transparent border-none outline-hidden text-gray-800 disabled:text-gray-400 dark:text-gray-200 placeholder-gray-500 dark:placeholder-gray-400 disabled:placeholder-gray-200 resize-none disabled:cursor-not-allowed"
          placeholder="输入消息..."
          rows={1}
          value={input}
          // 模型未就绪时禁用输入框
          disabled={status !== "ready"}
          title={status === "ready" ? "模型已就绪" : "模型尚未加载"}
          onKeyDown={(e: KeyboardEvent<HTMLTextAreaElement>) => {
            // Enter 发送（Shift+Enter 换行）
            if (
              input.length > 0 &&
              !isRunning &&
              e.key === "Enter" &&
              !e.shiftKey
            ) {
              e.preventDefault();
              onEnter(input);
            }
          }}
          onInput={(e: FormEvent<HTMLTextAreaElement>) =>
            setInput((e.target as HTMLTextAreaElement).value)
          }
        />

        {/* 输入框右侧按钮：三种状态 */}
        {isRunning ? (
          /* 推理中 → 显示停止按钮 */
          <div className="cursor-pointer" onClick={onInterrupt}>
            <StopIcon className="h-8 w-8 p-1 rounded-md text-gray-800 dark:text-gray-100 absolute right-3 bottom-3" />
          </div>
        ) : input.length > 0 ? (
          /* 有输入内容 → 显示发送按钮（深色可点击） */
          <div className="cursor-pointer" onClick={() => onEnter(input)}>
            <ArrowRightIcon
              className={`h-8 w-8 p-1 bg-gray-800 dark:bg-gray-100 text-white dark:text-black rounded-md absolute right-3 bottom-3`}
            />
          </div>
        ) : (
          /* 无输入内容 → 显示发送按钮（灰色不可点击） */
          <div>
            <ArrowRightIcon
              className={`h-8 w-8 p-1 bg-gray-200 dark:bg-gray-600 text-gray-50 dark:text-gray-800 rounded-md absolute right-3 bottom-3`}
            />
          </div>
        )}
      </div>

      <p className="text-xs text-gray-400 text-center mb-3">
        Disclaimer: Generated content may be inaccurate or false.
      </p>
    </div>
  ) : (
    // ========================================================================
    // WebGPU 不可用 — 全屏错误提示
    // ========================================================================
    <div className="fixed w-screen h-screen bg-black z-10 bg-opacity-[92%] text-white text-2xl font-semibold flex flex-col justify-center items-center text-center p-6">
      <p>WebGPU is not supported by this browser :&#40;</p>
      {error && <p className="mt-3 max-w-[640px] text-base font-normal text-red-300" role="alert">{error}</p>}
    </div>
  );
}

export default App;
