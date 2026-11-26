/**
 * airi-bridge.ts — 把协议接到 window 上
 *
 * 协议原语（信封校验、角色解析、origin 推导）都在 stage-protocol.ts，
 * 这里只负责生命周期与副作用：监听 message、按握手顺序放行、向宿主回发事件。
 *
 * 【安全边界】
 * — 只认一个 origin（配置值或 referrer 推导）
 * — 校验 event.source === window.parent，防止同源的其他 frame 冒充宿主
 * — 未收到 host.initialize 之前，除握手消息外一律丢弃
 * — 只接收角色配置与文本，不接收任何凭证；宿主 JWT / provider key 不进入本 frame
 *
 * 【可测性】
 * createStageBridge 的运行环境是可注入的，默认取真实 window；
 * 测试传入假 target / parent 即可验证门禁行为，不需要 jsdom。
 */

import {
  STAGE_BRIDGE_CHANNEL,
  STAGE_BRIDGE_VERSION,
  isHostMessage,
  parseCharacter,
  resolveHostOrigin,
  type AiriCharacter,
} from "./stage-protocol.ts";

export { STAGE_BRIDGE_CHANNEL, STAGE_BRIDGE_VERSION };
export type { AiriCharacter };

type StageBridgeOptions = {
  onCharacterLoad: (character: AiriCharacter) => void;
  onChatSend: (message: string) => void;
  onCancel: () => void;
  onDispose: () => void;
  onRuntimeConfigure: () => void;
};

/** 桥接运行环境。默认从真实 window 派生；测试可整体替换。 */
export type StageBridgeEnv = {
  /** 接收 message 事件的对象（真实环境是 iframe 自己的 window） */
  target: {
    addEventListener(type: "message", listener: (event: MessageEvent) => void): void;
    removeEventListener(type: "message", listener: (event: MessageEvent) => void): void;
  };
  /** window.parent，用于 event.source 校验；与 target 相等表示没有被嵌入 */
  parent: unknown;
  /** 向宿主发消息的实现 */
  postMessage(message: unknown, targetOrigin: string): void;
  /** document.referrer，用于回退推导宿主 origin */
  referrer: string;
  /** VITE_FOXD_HOST_ORIGIN */
  configuredOrigin?: string;
};

function defaultEnv(): StageBridgeEnv {
  return {
    target: window,
    parent: window.parent,
    postMessage: (message, targetOrigin) =>
      window.parent.postMessage(message, targetOrigin),
    referrer: document.referrer,
    configuredOrigin: import.meta.env.VITE_FOXD_HOST_ORIGIN,
  };
}

export function createStageBridge(
  options: StageBridgeOptions,
  env: StageBridgeEnv = defaultEnv(),
) {
  const hostOrigin = resolveHostOrigin(env.configuredOrigin, env.referrer);
  let initialized = false;
  let disposed = false;

  const emit = (type: string, payload?: Record<string, unknown>) => {
    if (!initialized || disposed || !hostOrigin || env.parent === env.target) return;
    env.postMessage(
      {
        version: STAGE_BRIDGE_VERSION,
        channel: STAGE_BRIDGE_CHANNEL,
        type,
        ...(payload ? { payload } : {}),
      },
      hostOrigin,
    );
  };

  const onMessage = (event: MessageEvent<unknown>) => {
    if (disposed || !hostOrigin) return;
    if (event.origin !== hostOrigin || event.source !== env.parent) return;

    const message = event.data;
    if (!isHostMessage(message)) return;
    if (!initialized && message.type !== "host.initialize") return;

    switch (message.type) {
      case "host.initialize":
        if (
          message.payload?.host !== "foxd" ||
          message.payload?.bridgeVersion !== STAGE_BRIDGE_VERSION ||
          !Array.isArray(message.payload?.capabilities)
        ) {
          return;
        }
        initialized = true;
        emit("stage.ready", { stageVersion: "webgpu-bridge-v1" });
        break;
      case "character.load": {
        const character = parseCharacter(message.payload);
        if (!character) return;
        options.onCharacterLoad(character);
        emit("character.loaded", {
          name: character.character.name,
          type: character.displayModel.type,
        });
        break;
      }
      case "chat.send": {
        const messageText = message.payload?.message;
        if (typeof messageText === "string" && messageText.trim()) {
          options.onChatSend(messageText.trim());
        }
        break;
      }
      case "runtime.configure":
        if (message.payload?.mode !== "browser-worker") return;
        options.onRuntimeConfigure();
        break;
      case "runtime.cancel":
        options.onCancel();
        break;
      case "host.dispose":
        disposed = true;
        options.onDispose();
        env.target.removeEventListener("message", onMessage);
        break;
    }
  };

  env.target.addEventListener("message", onMessage);
  return {
    emit,
    dispose: () => env.target.removeEventListener("message", onMessage),
    isEmbedded: Boolean(hostOrigin && env.parent !== env.target),
  };
}
