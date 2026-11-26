/**
 * main.tsx — 应用入口文件
 *
 * 【React 18 的挂载方式】
 * React 18 使用 createRoot API 替代旧版的 ReactDOM.render：
 * 1. createRoot(domElement) — 创建一个 React 根节点，绑定到 DOM 元素
 * 2. root.render(<App />)  — 将 React 组件树渲染到这个根节点
 *
 * 【StrictMode】
 * 开发模式下会双重调用某些方法（如 render、useState），帮助发现副作用问题。
 * 生产模式下无影响。这是 React 18 推荐的做法。
 *
 * 【执行顺序】
 * index.html 加载 → 浏览器解析 <script type="module" src="/src/main.tsx">
 * → Vite 编译 TypeScript → 执行 main.tsx → React 渲染 <App /> → 页面出现
 */

import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "./index.css";
import App from "./App.tsx";

// 获取 root div 并挂载 React 应用
// ! 是非空断言：我们确定 index.html 中存在 id="root" 的元素
createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
