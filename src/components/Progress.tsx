/**
 * Progress.tsx — 模型下载进度条组件
 *
 * 【为什么需要进度条？】
 * 模型文件非常大（通常 1-3 GB），下载需要几分钟时间。
 * 如果没有进度反馈，用户会以为页面卡死了。
 * 进度条让用户知道：
 * — 正在下载什么文件（文件名）
 * — 下载了多少（百分比）
 * — 文件有多大（MB/GB）
 *
 * 【Transformers.js 的下载机制】
 * 模型由多个文件组成（config.json, tokenizer.json, model.onnx 等），
 * 每个文件独立下载。App.tsx 中的 progressItems 数组维护了所有
 * 正在下载的文件的进度，每个文件对应一个 Progress 组件。
 */

// ============================================================================
// 工具函数
// ============================================================================

/**
 * 将字节数格式化为人类可读的大小字符串
 *
 * 使用对数运算确定应该用哪个单位：
 * — 0 字节 → "0B"
 * — 1024 字节 → "1kB"
 * — 1048576 字节 → "1MB"
 * — 依此类推，最高到 TB
 *
 * 原理：Math.floor(Math.log(size) / Math.log(1024)) 计算出 size 是 1024 的几次方，
 * 从而确定使用 ["B", "kB", "MB", "GB", "TB"] 中的哪个单位。
 *
 * @param size — 文件大小（字节）
 * @returns 格式化后的字符串，如 "1.5GB"
 */
function formatBytes(size: number): string {
  const i = size == 0 ? 0 : Math.floor(Math.log(size) / Math.log(1024));
  return (
    +(size / Math.pow(1024, i)).toFixed(2) * 1 +
    ["B", "kB", "MB", "GB", "TB"][i]
  );
}

// ============================================================================
// 类型
// ============================================================================

interface ProgressProps {
  /** 显示在进度条上的文字（通常是文件名） */
  text: string;
  /** 下载百分比（0-100） */
  percentage: number;
  /** 文件总大小（字节），可能为 NaN（某些阶段未知总大小） */
  total: number;
}

// ============================================================================
// Progress 组件
// ============================================================================

/**
 * 进度条组件
 *
 * 渲染效果：
 * ┌──────────────────────────────────────────────┐
 * │ ████████████ model.onnx (45.32% of 1.5GB)    │
 * └──────────────────────────────────────────────┘
 *
 * — 蓝色填充区域宽度 = percentage%
 * — 文字显示文件名、百分比、文件大小
 * — 如果 total 为 NaN，不显示总大小（只有百分比）
 *
 * @param text — 文件名
 * @param percentage — 下载进度 0-100
 * @param total — 文件总字节数
 */
export default function Progress({ text, percentage, total }: ProgressProps) {
  // 如果 percentage 为 undefined/null，默认为 0
  percentage ??= 0;

  return (
    <div className="w-full bg-gray-100 dark:bg-gray-700 text-left rounded-lg overflow-hidden mb-0.5">
      {/* 内层 div 的宽度随进度变化，用 inline style 动态控制 */}
      <div
        className="bg-blue-400 whitespace-nowrap px-1 text-sm"
        style={{ width: `${percentage}%` }}
      >
        {/* 文件名 + 百分比 + 文件大小 */}
        {text} ({percentage.toFixed(2)}%
        {isNaN(total) ? "" : ` / ${formatBytes(total)}`})
      </div>
    </div>
  );
}
