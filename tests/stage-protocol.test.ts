/**
 * stage-protocol 的协议原语测试。
 *
 * 这两条判断决定了"谁的消息可以进到运行时"，改错了不会报错、只会静默放行，
 * 所以用测试把它们钉住。运行方式：pnpm test（node:test，无额外依赖）。
 */

import test from "node:test";
import assert from "node:assert/strict";

import {
  STAGE_BRIDGE_VERSION,
  parseCharacter,
  resolveHostOrigin,
} from "../src/stage-protocol.ts";

const validPayload = {
  character: {
    name: "AIRI",
    personality: "curious",
    backstory: "lives in the browser",
    extra: "keeps answers short",
  },
  displayModel: { type: "live2d", url: "https://cdn.example/model.json" },
  speech: { voiceId: "v1" },
};

test("parseCharacter 接受完整角色配置，缺字段或类型不符则整条拒收", () => {
  const parsed = parseCharacter(validPayload);
  assert.ok(parsed, "合法 payload 应被接受");
  assert.equal(parsed.character.name, "AIRI");
  assert.equal(parsed.character.extra, "keeps answers short");
  assert.deepEqual(parsed.speech, { voiceId: "v1" });

  // 缺 backstory：不做部分降级，整条拒收
  assert.equal(
    parseCharacter({
      ...validPayload,
      character: { name: "AIRI", personality: "curious" },
    }),
    null,
  );

  // 展示模型类型不在白名单
  assert.equal(
    parseCharacter({
      ...validPayload,
      displayModel: { type: "glb", url: "https://cdn.example/x.glb" },
    }),
    null,
  );

  // voiceId 类型不符
  assert.equal(
    parseCharacter({ ...validPayload, speech: { voiceId: 42 } }),
    null,
  );

  // 完全没有 payload
  assert.equal(parseCharacter(undefined), null);
});

test("resolveHostOrigin 只返回合法 origin，非法输入一律 null", () => {
  // 配置值优先，且只保留 origin，去掉路径
  assert.equal(
    resolveHostOrigin("https://foxd.example/companion/airi", "http://other.example"),
    "https://foxd.example",
  );

  // 没有配置时回退到 referrer
  assert.equal(
    resolveHostOrigin(undefined, "http://localhost:3000/companion/airi?embed=1"),
    "http://localhost:3000",
  );

  // 空白配置视为未配置
  assert.equal(
    resolveHostOrigin("   ", "http://localhost:5174/"),
    "http://localhost:5174",
  );

  // 非法 URL 不猜，直接放弃（桥接进入静默状态）
  assert.equal(resolveHostOrigin("not a url", "also not a url"), null);
  assert.equal(resolveHostOrigin(undefined, null), null);

  // 版本号与 channel 是同一个契约，顺带确认常量没被误改
  assert.equal(STAGE_BRIDGE_VERSION, 1);
});
