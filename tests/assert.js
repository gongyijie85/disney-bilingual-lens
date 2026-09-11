"use strict";
// 极简断言收集器：跑完全部用例再一次性报告，并以退出码反映结果。
// 不用 node:test 是为了保持零依赖与和 test-core.js 一致的风格。

function create(name) {
  const results = { name, pass: [], fail: [] };
  return {
    results,
    ok(what, cond, evidence) {
      (cond ? results.pass : results.fail).push(what + (cond ? "" : "  →  " + JSON.stringify(evidence)));
      return Boolean(cond);
    },
    report() {
      for (const f of results.fail) console.log("  FAIL  " + f);
      for (const p of results.pass) console.log("  ok    " + p);
      console.log(`  ${results.name}: ${results.pass.length} passed, ${results.fail.length} failed`);
      return results.fail.length === 0;
    }
  };
}

module.exports = { create };
