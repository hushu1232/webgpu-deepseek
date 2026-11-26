/**
 * Chat.tsx — 聊天消息渲染组件
 *
 * 【核心职责】
 * 负责将对话消息数组渲染为聊天气泡，支持：
 * 1. Markdown 渲染（代码块、表格、数学公式等）
 * 2. DeepSeek-R1 思考链的展示/折叠（思考过程 + 最终答案）
 * 3. 数学公式渲染（LaTeX → 可视化公式）
 * 4. 加载动画（助手机器人思考时的三个跳动圆点）
 *
 * 【为什么需要这些库？】
 * — marked：Markdown → HTML。模型输出的文本是 Markdown 格式（如代码块、
 *   列表、表格），需要转成 HTML 才能在浏览器中正确显示样式。
 * — DOMPurify：清理 HTML。marked 只负责转换，不负责安全。如果模型输出
 *   <script> 标签等危险内容，需要 DOMPurify 过滤掉，防止 XSS 攻击。
 * — better-react-mathjax：数学公式渲染。模型有时输出 LaTeX 数学公式
 *   （如 $$ x^2 + y^2 = z^2 $$），MathJax 将其渲染为美观的数学符号。
 *
 * 【DeepSeek-R1 思考链的 UI 设计】
 * DeepSeek-R1 的回复分为两个阶段：
 *   1. 思考阶段（thinking）— 模型在 <think> 标签中输出推理过程
 *   2. 回答阶段（answering）— 模型输出最终答案
 *
 * App.tsx 在检测到阶段切换时记录了 answerIndex（分界位置），
 * Chat.tsx 利用它把一条消息拆成思考区和答案区：
 *   — 思考区：默认折叠，点击"View reasoning"展开，脑图标有脉动动画
 *   — 答案区：直接显示
 *   — 思考完成前：脑图标持续脉动，文字显示 "Thinking..."
 *   — 思考完成后：脑图标停止脉动，文字变为 "View reasoning."
 */

import { useState } from "react";
import { marked } from "marked";
import DOMPurify from "dompurify";

import BotIcon from "./icons/BotIcon.tsx";
import BrainIcon from "./icons/BrainIcon.tsx";
import UserIcon from "./icons/UserIcon.tsx";

import { MathJaxContext, MathJax } from "better-react-mathjax";
import "./Chat.css";

// ============================================================================
// Markdown 渲染函数
// ============================================================================

/**
 * 将 Markdown 文本转为安全的 HTML
 *
 * 处理流程：
 * 1. 转义反斜杠 → 防止 marked 把 LaTeX 的 \( 和 \[ 误处理
 * 2. marked.parse() → Markdown 转 HTML
 * 3. DOMPurify.sanitize() → 过滤危险 HTML 标签和属性（防 XSS）
 *
 * @param text — 模型输出的 Markdown 文本
 * @returns 安全的 HTML 字符串
 */
function render(text: string): string {
  // marked 库有一个已知问题：会把 \( 和 \[ 中的反斜杠吃掉
  // 在传给 marked 之前先把单反斜杠转为双反斜杠来绕过这个 bug
  // 详见 https://github.com/markedjs/marked/issues/546
  text = text.replace(/\\([\[\]\(\)])/g, "\\\\$1");

  // 两步处理：转换 → 消毒
  const result = DOMPurify.sanitize(
    marked.parse(text, {
      async: false,  // 同步模式
      breaks: true,  // 把单个换行符转为 <br>（更像自然书写体验）
    }) as string,
  );
  return result;
}

// ============================================================================
// 类型
// ============================================================================

interface MessageType {
  role: "user" | "assistant";
  content: string;
  /** DeepSeek-R1 特有：标记思考内容和答案内容的分界字符位置 */
  answerIndex?: number;
}

// ============================================================================
// Message 组件 — 单条消息的气泡渲染
// ============================================================================

/**
 * 渲染单条对话消息
 *
 * 【渲染逻辑】
 * — assistant 消息：
 *   · 左侧 BotIcon
 *   · 如果有思考内容（thinking 长度 > 0）：
 *     — 思考区（可折叠）
 *     — 答案区（思考完成后显示）
 *   · 如果还没有任何内容：显示三个跳动的加载圆点
 *
 * — user 消息：
 *   · 右侧 UserIcon
 *   · 蓝色气泡，直接显示文本内容
 *
 * @param role — 发送者 "user" 或 "assistant"
 * @param content — 消息全文（思考内容 + 答案内容连在一起）
 * @param answerIndex — 思考内容结束的位置（同时也是答案内容的起始位置）
 */
function Message({ role, content, answerIndex }: MessageType) {
  // 根据 answerIndex 将 content 拆分为思考内容和答案内容
  // 如果还没有 answerIndex（还在思考阶段），thinking = 整个 content，answer = ""
  const thinking = answerIndex ? content.slice(0, answerIndex) : content;
  const answer = answerIndex ? content.slice(answerIndex) : "";

  // 思考区是否展开（默认折叠，因为思考过程通常很长且对用户不重要）
  const [showThinking, setShowThinking] = useState(false);

  // 是否已经完成思考（即答案部分已经有内容了）
  const doneThinking = answer.length > 0;

  return (
    <div className="flex items-start space-x-4">
      {role === "assistant" ? (
        // ====================================================================
        // 助手机器人消息
        // ====================================================================
        <>
          <BotIcon className="h-6 w-6 min-h-6 min-w-6 my-3 text-gray-500 dark:text-gray-300" />
          <div className="bg-gray-200 dark:bg-gray-700 rounded-lg p-4">
            <div className="min-h-6 text-gray-800 dark:text-gray-200 overflow-wrap-anywhere">
              {thinking.length > 0 ? (
                <>
                  {/* ---------------------------------------------------------- */}
                  {/* 思考区 — 可折叠面板 */}
                  {/* ---------------------------------------------------------- */}
                  <div className="bg-white dark:bg-gray-800 rounded-lg flex flex-col">
                    {/* 折叠/展开按钮 */}
                    <button
                      className="flex items-center gap-2 cursor-pointer p-4 hover:bg-gray-50 dark:hover:bg-gray-900 rounded-lg "
                      onClick={() => setShowThinking((prev) => !prev)}
                      style={{ width: showThinking ? "100%" : "auto" }}
                    >
                      {/* 脑图标：思考中脉动，思考完成静止 */}
                      <BrainIcon
                        className={doneThinking ? "" : "animate-pulse"}
                      />
                      {/* 状态文字 */}
                      <span>
                        {doneThinking ? "查看推理过程" : "思考中..."}
                      </span>
                      {/* 展开/折叠箭头 */}
                      <span className="ml-auto text-gray-700">
                        {showThinking ? "▲" : "▼"}
                      </span>
                    </button>

                    {/* 展开后的思考内容 — 用 MathJax 包裹以支持数学公式 */}
                    {showThinking && (
                      <MathJax
                        className="border-t border-gray-200 dark:border-gray-700 px-4 py-2"
                        dynamic
                      >
                        <span
                          className="markdown"
                          dangerouslySetInnerHTML={{
                            __html: render(thinking),
                          }}
                        />
                      </MathJax>
                    )}
                  </div>

                  {/* ---------------------------------------------------------- */}
                  {/* 答案区 — 思考完成后显示 */}
                  {/* ---------------------------------------------------------- */}
                  {doneThinking && (
                    <MathJax className="mt-2" dynamic>
                      <span
                        className="markdown"
                        dangerouslySetInnerHTML={{
                          __html: render(answer),
                        }}
                      />
                    </MathJax>
                  )}
                </>
              ) : (
                // ------------------------------------------------------------
                // 还没有任何内容 — 显示加载动画（三个跳动圆点）
                // animation-delay-200/400 实现错开跳动效果
                // ------------------------------------------------------------
                <span className="h-6 flex items-center gap-1">
                  <span className="w-2.5 h-2.5 bg-gray-600 dark:bg-gray-300 rounded-full animate-pulse"></span>
                  <span className="w-2.5 h-2.5 bg-gray-600 dark:bg-gray-300 rounded-full animate-pulse animation-delay-200"></span>
                  <span className="w-2.5 h-2.5 bg-gray-600 dark:bg-gray-300 rounded-full animate-pulse animation-delay-400"></span>
                </span>
              )}
            </div>
          </div>
        </>
      ) : (
        // ====================================================================
        // 用户消息 — 蓝色气泡，右对齐效果通过 flex + space-x 实现
        // ====================================================================
        <>
          <UserIcon className="h-6 w-6 min-h-6 min-w-6 my-3 text-gray-500 dark:text-gray-300" />
          <div className="bg-blue-500 text-white rounded-lg p-4">
            <p className="min-h-6 overflow-wrap-anywhere">{content}</p>
          </div>
        </>
      )}
    </div>
  );
}

// ============================================================================
// Chat 组件 — 消息列表容器
// ============================================================================

/**
 * 对话消息列表
 *
 * 【为什么需要 MathJaxContext？】
 * MathJaxContext 是 MathJax 的 React Context Provider。
 * 所有 <MathJax> 组件必须被 MathJaxContext 包裹才能正常工作。
 * 放在 Chat 组件而非每个 Message 中，确保整个聊天区共享同一个 MathJax 实例，
 * 避免重复加载 MathJax 资源。
 */
interface ChatProps {
  messages: MessageType[];
}

export default function Chat({ messages }: ChatProps) {
  const empty = messages.length === 0;

  return (
    <div
      className={`flex-1 p-6 max-w-[960px] w-full ${empty ? "flex flex-col items-center justify-end" : "space-y-4"}`}
    >
      <MathJaxContext>
        {empty ? (
          /* 没有消息时显示 "Ready!" */
          <div className="text-xl">就绪!</div>
        ) : (
          /* 遍历消息数组，每条消息渲染为一个 Message 组件 */
          /* key 使用索引 + 前缀确保唯一性 */
          messages.map((msg, i) => <Message key={`message-${i}`} {...msg} />)
        )}
      </MathJaxContext>
    </div>
  );
}
