/**
 * vite.config.ts — Vite 构建工具配置
 *
 * 【为什么用 Vite？】
 * Vite 是新一代前端构建工具，相比 Webpack 有巨大优势：
 * — 开发服务器秒启动（利用 ES Module 的按需编译，不做整体打包）
 * — HMR（热模块替换）极快（修改代码后浏览器毫秒级更新）
 * — 生产构建使用 Rollup，产物优化好
 *
 * 【两个插件的职责】
 * — @vitejs/plugin-react：让 Vite 支持 React JSX/TSX 编译
 *   内部使用 esbuild 做快速转换，生产构建用 Babel 做完整兼容
 * — @tailwindcss/vite：Tailwind CSS v4 的 Vite 集成
 *   在构建时扫描源码中的 Tailwind 类名，按需生成 CSS
 */

import { defineConfig } from "vite";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";

// Vite 配置文档：https://vite.dev/config/
export default defineConfig({
  plugins: [tailwindcss(), react()],
  server: {
    host: '127.0.0.1',
    port: 5173,
    strictPort: true,
  },
  preview: {
    host: '127.0.0.1',
    port: 4173,
    strictPort: true,
  },
});
