/**
 * 桥接门禁的行为测试。
 *
 * 不引 jsdom：createStageBridge 的运行环境是可注入的，这里用一个假 window
 * 记录宿主收到的消息，直接验证"什么消息能进来、什么时候才能回话"。
 */

import test from "node:test";
import assert from "node:assert/strict";

import { createStageBridge, type StageBridgeEnv } from "../src/airi-bridge.ts";
import { STAGE_BRIDGE_CHANNEL, STAGE_BRIDGE_VERSION } from "../src/stage-protocol.ts";

const HOST_ORIGIN = "http://localhost:3000";

function createHarness() {
  const listeners: Array<(event: MessageEvent) => void> = [];
  const outbox: Array<{ message: Record<string, unknown>; targetOrigin: string }> = [];

  const stage = {
    addEventListener(type: "message", listener: (event: MessageEvent) => void) {
      if (type === "message") listeners.push(listener);
    },
    removeEventListener(type: "message", listener: (event: MessageEvent) => void) {
      if (type !== "message") return;
      const index = listeners.indexOf(listener);
      if (index >= 0) listeners.splice(index, 1);
    },
  };

  const parent = {
    postMessage(message: Record<string, unknown>, targetOrigin: string) {
      outbox.push({ message, targetOrigin });
    },
  };

  const env: StageBridgeEnv = {
    target: stage,
    parent,
    postMessage: (message, targetOrigin) =>
      parent.postMessage(message as Record<string, unknown>, targetOrigin),
    referrer: `${HOST_ORIGIN}/companion/airi`,
  };

  const dispatch = (options: {
    origin?: string;
    source?: unknown;
    data: unknown;
  }) => {
    const event = {
      origin: options.origin ?? HOST_ORIGIN,
      source: options.source ?? parent,
      data: options.data,
    } as unknown as MessageEvent<unknown>;
    for (const listener of [...listeners]) listener(event);
  };

  const calls: string[] = [];
  const bridge = createStageBridge(
    {
      onCharacterLoad: (character) => calls.push(`character:${character.character.name}`),
      onChatSend: (message) => calls.push(`chat:${message}`),
      onCancel: () => calls.push("cancel"),
      onDispose: () => calls.push("dispose"),
      onRuntimeConfigure: () => calls.push("configure"),
    },
    env,
  );

  return { bridge, dispatch, outbox, calls, parent, listenerCount: () => listeners.length };
}

const host = (type: string, payload?: Record<string, unknown>) => ({
  version: STAGE_BRIDGE_VERSION,
  channel: STAGE_BRIDGE_CHANNEL,
  type,
  ...(payload ? { payload } : {}),
});

const handshake = host("host.initialize", {
  host: "foxd",
  bridgeVersion: STAGE_BRIDGE_VERSION,
  capabilities: ["chat", "character"],
});

test("桥接只放行正确 origin、正确信封且已完成握手的消息", () => {
  const stage = createHarness();

  // 1. 错误 origin：丢弃
  stage.dispatch({ origin: "https://evil.example", data: handshake });
  assert.equal(stage.outbox.length, 0, "错误 origin 不应触发任何回发");

  // 2. 同 origin 但不是宿主 frame（event.source 不符）：丢弃
  stage.dispatch({ source: { postMessage() {} }, data: handshake });
  assert.equal(stage.outbox.length, 0, "非 window.parent 的消息不应被处理");

  // 3. 信封版本/ channel 不符：丢弃
  stage.dispatch({ data: { ...handshake, channel: "other-channel" } });
  stage.dispatch({ data: { ...handshake, version: 99 } });
  assert.equal(stage.outbox.length, 0, "信封不合法时应静默丢弃");

  // 4. 握手前发 chat.send：丢弃
  stage.dispatch({ data: host("chat.send", { message: "hello" }) });
  assert.deepEqual(stage.calls, [], "握手前的业务消息不应生效");

  // 5. 正常握手 → 只回发一条 stage.ready，且发往宿主 origin
  stage.dispatch({ data: handshake });
  assert.equal(stage.outbox.length, 1);
  assert.equal(stage.outbox[0].targetOrigin, HOST_ORIGIN);
  assert.equal(stage.outbox[0].message.type, "stage.ready");
  assert.equal(stage.outbox[0].message.version, STAGE_BRIDGE_VERSION);
  assert.equal(stage.outbox[0].message.channel, STAGE_BRIDGE_CHANNEL);

  // 6. 握手后的业务消息正常生效，文本做 trim
  stage.dispatch({ data: host("chat.send", { message: "  hello  " }) });
  stage.dispatch({
    data: host("character.load", {
      character: { name: "AIRI", personality: "calm", backstory: "local" },
      displayModel: { type: "vrm", url: "https://cdn.example/a.vrm" },
      speech: {},
    }),
  });
  assert.deepEqual(stage.calls, ["chat:hello", "character:AIRI"]);

  // 7. 非法角色配置：不回调，但也不抛
  stage.dispatch({
    data: host("character.load", {
      character: { name: "AIRI" },
      displayModel: { type: "vrm", url: "https://cdn.example/a.vrm" },
      speech: {},
    }),
  });
  assert.equal(stage.calls.length, 2, "残缺角色配置应被整条拒收");

  // 8. dispose 之后解绑监听，不再回发
  stage.dispatch({ data: host("host.dispose") });
  assert.deepEqual(stage.calls.at(-1), "dispose");
  assert.equal(stage.listenerCount(), 0, "dispose 后应移除 message 监听");
});
