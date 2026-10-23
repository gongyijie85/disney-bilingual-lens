"use strict";
// 跨模块回归：真实后台失败语义、content 退避恢复与按当前句查词。
// VM 和 content 桩只使用合成响应，任何请求都不会访问真实网络。
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { create } = require("./assert.js");
const { install } = require("./stubs.js");

const t = create("translation-flow");
const ROOT = path.join(__dirname, "..");
const FIRST_CONTEXT = "I work at a bank.";
const SECOND_CONTEXT = "We sat on the river bank.";

function loadBackground(options) {
  const opts = options || {};
  const local = {};
  const requests = [];
  let online = opts.online !== false;
  let listener;
  const chromeApi = opts.chrome || {
    storage: {
      sync: { get: async () => ({}) },
      local: {
        get: async (key) => ({ [key]: local[key] }),
        set: async (values) => Object.assign(local, values),
        remove: async (keys) => {
          for (const key of [].concat(keys)) delete local[key];
        }
      }
    },
    runtime: { onMessage: { addListener(fn) { listener = fn; } } }
  };
  const sandbox = {
    module: { exports: {} },
    chrome: chromeApi,
    console,
    URL,
    Date,
    fetch: async (url) => {
      const parsed = new URL(url);
      if (parsed.hostname === "api.dictionaryapi.dev") {
        requests.push({ kind: "dictionary", word: parsed.pathname.split("/").pop() });
        return { ok: true, json: async () => [{ phonetic: "/bæŋk/", meanings: [{ partOfSpeech: "noun", definitions: [{ definition: "A bank" }] }] }] };
      }
      if (parsed.hostname !== "translate.googleapis.com") throw new Error("Unexpected synthetic host");
      const query = parsed.searchParams.get("q");
      requests.push({ kind: "translation", text: query });
      if (!online || query === "Temporary outage.") return { ok: false, status: 429 };
      const translation = query === FIRST_CONTEXT ? "我在银行工作。"
        : query === SECOND_CONTEXT ? "我们坐在河岸。" : "译文：" + query;
      return { ok: true, json: async () => [[[translation]]] };
    }
  };
  sandbox.self = sandbox;
  vm.createContext(sandbox);
  for (const file of ["translate-core.js", "background.js"]) {
    vm.runInContext(fs.readFileSync(path.join(ROOT, "src", file), "utf8"), sandbox, { filename: file });
  }
  return {
    background: sandbox.module.exports,
    local,
    requests,
    setOnline(value) { online = value; },
    dispatch(message) { return new Promise((resolve) => listener(message, {}, resolve)); }
  };
}

(async () => {
  // 使用实际消息入口，覆盖后台发送给 content 的数据结构。
  const failure = loadBackground({ online: false });
  const failed = await failure.dispatch({ type: "translate-text", text: "Hello", preference: "zh-Hans" });
  t.ok("HTTP 429 返回可重试失败，不能伪装为成功空串",
    failed.ok === false && failed.retryable === true, failed);
  t.ok("失败带可诊断原因", /429/.test(failed.error || ""), failed);
  t.ok("失败不得写入译文缓存", Object.keys(failure.local).length === 0, Object.keys(failure.local));
  failure.setOnline(true);
  const recovered = await failure.dispatch({ type: "translate-text", text: "Hello", preference: "zh-Hans" });
  t.ok("上游恢复后同句重新请求并成功", recovered.ok && recovered.translation, recovered);
  const count = failure.requests.length;
  const repeated = await failure.dispatch({ type: "translate-text", text: "Hello", preference: "zh-Hans" });
  t.ok("成功结果仍复用按句缓存", repeated.cached === true && failure.requests.length === count, repeated);

  const lookup = loadBackground();
  const first = await lookup.background.handleLookup({ word: "bank", context: FIRST_CONTEXT });
  const second = await lookup.background.handleLookup({ word: "bank", context: SECOND_CONTEXT });
  t.ok("第一句获得银行语境译文", first.result.contextZh === "我在银行工作。", first);
  t.ok("同词换句后获得当前河岸语境译文", second.result.contextZh === "我们坐在河岸。", second);
  t.ok("换句仍复用词典与词翻译结果",
    lookup.requests.filter((r) => r.kind === "dictionary").length === 1 &&
    lookup.requests.filter((r) => r.text === "bank").length === 1, lookup.requests);
  const afterSecond = lookup.requests.length;
  await lookup.background.handleLookup({ word: "bank", context: SECOND_CONTEXT });
  t.ok("相同语境复用按句缓存", lookup.requests.length === afterSecond, lookup.requests);
  const wordEntry = Object.values(lookup.local).find((value) => value && value.identity === "w|zh-Hans|bank");
  t.ok("新词级缓存不保存语境译文", wordEntry && !Object.hasOwn(wordEntry.value, "contextZh"), wordEntry);
  // 模拟历史版本的词级缓存；旧 contextZh 必须被忽略。
  wordEntry.value.contextZh = "过期旧语境";
  const legacy = await lookup.background.handleLookup({ word: "bank", context: FIRST_CONTEXT });
  t.ok("历史缓存中的 contextZh 不覆盖当前句", legacy.result.contextZh === "我在银行工作。", legacy);
  const noContext = await lookup.background.handleLookup({ word: "bank", context: "" });
  t.ok("无语境时不展示历史语境译文", noContext.result.contextZh === "", noContext);
  const contextFailure = await lookup.background.handleLookup({ word: "bank", context: "Temporary outage." });
  t.ok("语境失败不影响缓存的单词和词典结果",
    contextFailure.ok && contextFailure.result.wordZh && contextFailure.result.definition && !contextFailure.result.contextZh,
    contextFailure);
  const hans = await lookup.background.handleLookup({ word: "bank", context: FIRST_CONTEXT });
  const beforeHant = lookup.requests.length;
  const hant = await lookup.background.handleLookup({ word: "bank", context: FIRST_CONTEXT, preference: "zh-Hant" });
  t.ok("简繁偏好仍隔离词与句缓存", hans.ok && hant.ok && lookup.requests.length === beforeHant + 3, lookup.requests);

  // 接入真实 content.js，覆盖 429 后空白永久缓存的跨模块缺陷。
  const h = install({ tracks: "en-only", sync: { mode: "translate" } });
  const flow = loadBackground({ online: false, chrome: global.chrome });
  global.chrome.runtime.sendMessage = (message) => message.type === "translate-text"
    ? flow.background.handleTranslate(message) : Promise.resolve({ ok: true });
  h.fireManifest();
  await h.drive(12);
  await h.flush();
  const initialRequests = flow.requests.length;
  t.ok("真实后台故障时 content 记录翻译错误", /翻译第 \d+ 次失败/.test((await h.status()).lastError || ""), await h.status());
  const duringFailure = flow.requests.length;
  await h.drive(20);
  t.ok("退避期内不重复发送翻译请求", flow.requests.length === duringFailure, flow.requests);
  flow.setOnline(true);
  h.advance(61000);
  await h.drive(20);
  await h.flush();
  t.ok("429 恢复后同句再次请求", flow.requests.length > initialRequests, { initialRequests, now: flow.requests.length });
  t.ok("429 恢复后实际 content 显示中文", /译文：Hello/.test(h.lastCaption().zh || ""), h.lastCaption());
  process.exit(t.report() ? 0 : 1);
})().catch((error) => {
  console.error("translation-flow:", error.message);
  process.exit(1);
});
