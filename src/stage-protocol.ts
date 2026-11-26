/**
 * stage-protocol.ts — 宿主 ⇄ 嵌入页桥接协议（纯函数层）
 *
 * 这里只放不依赖 DOM、不依赖 Vite 的协议原语：版本与 channel 常量、消息信封
 * 校验、角色配置解析、宿主 origin 解析。
 *
 * 抽出来的原因有两个：
 * 1. 这几条判断是整条链路的安全边界（谁的消息可以进来），必须能被单测覆盖；
 * 2. airi-bridge.ts 只负责把它们接到 window 上，逻辑与副作用分开。
 */

export const STAGE_BRIDGE_CHANNEL = "foxd-airi-stage";
export const STAGE_BRIDGE_VERSION = 1;

export type AiriCharacter = {
  character: {
    name: string;
    personality: string;
    backstory: string;
    extra?: string;
  };
  displayModel: { type: "live2d" | "vrm"; url: string };
  speech: { voiceId?: string };
};

export type HostMessage = {
  version: number;
  channel: string;
  type: string;
  payload?: Record<string, unknown>;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

/**
 * 推导宿主 origin。
 *
 * 优先取构建期配置的 VITE_FOXD_HOST_ORIGIN，没有则回退到 iframe 的 referrer。
 * 两者都拿不到、或不是合法 URL 时返回 null —— 此时桥接保持静默，
 * 既不发消息，也不接受任何消息。
 */
export function resolveHostOrigin(
  configured: string | undefined,
  referrer: string | null,
): string | null {
  const candidate = configured?.trim() || referrer;
  if (!candidate) return null;
  try {
    return new URL(candidate).origin;
  } catch {
    return null;
  }
}

/**
 * 校验消息信封。
 *
 * 版本号或 channel 不一致直接丢弃：宿主升级协议后，旧 iframe 不会误读新消息，
 * 新 iframe 也不会被旧宿主的消息带偏。
 */
export function isHostMessage(value: unknown): value is HostMessage {
  if (!isRecord(value)) return false;
  if (value.version !== STAGE_BRIDGE_VERSION) return false;
  if (value.channel !== STAGE_BRIDGE_CHANNEL) return false;
  return typeof value.type === "string" && value.type.length > 0;
}

/**
 * 解析角色配置。
 *
 * 任一必填字段类型不符就整条拒收，不做部分降级 —— 半个角色配置比没有更危险：
 * 模型会拿着残缺的人设继续说话，而宿主以为已经生效。
 */
export function parseCharacter(
  payload: Record<string, unknown> | undefined,
): AiriCharacter | null {
  const character = payload?.character;
  const displayModel = payload?.displayModel;
  const speech = payload?.speech;
  if (!isRecord(character) || !isRecord(displayModel) || !isRecord(speech)) {
    return null;
  }
  if (
    typeof character.name !== "string" ||
    typeof character.personality !== "string" ||
    typeof character.backstory !== "string"
  ) {
    return null;
  }
  if (
    (displayModel.type !== "live2d" && displayModel.type !== "vrm") ||
    typeof displayModel.url !== "string"
  ) {
    return null;
  }
  if (speech.voiceId !== undefined && typeof speech.voiceId !== "string") {
    return null;
  }

  return {
    character: {
      name: character.name,
      personality: character.personality,
      backstory: character.backstory,
      ...(typeof character.extra === "string" ? { extra: character.extra } : {}),
    },
    displayModel: { type: displayModel.type, url: displayModel.url },
    speech: typeof speech.voiceId === "string" ? { voiceId: speech.voiceId } : {},
  };
}
