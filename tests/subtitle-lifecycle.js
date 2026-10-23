"use strict";
// 生命周期回归：只驱动真实 content.js 的消息、键盘、设置和已注册计时器。
const { install, response, MASTER_URL, MASTER, MEDIA, VTT } = require("./subtitle-transport.js");
const { create } = require("./assert.js");
const t = create("subtitle-lifecycle");
const SECOND_URL = "https://cdn.test/episode-b/master.m3u8";
const SECOND_MASTER = MASTER.replaceAll("https://cdn.test/", "https://cdn.test/episode-b/").replace("English [CC]", "Episode B English");
const NO_ENGLISH = "#EXTM3U\n" + '#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID=subs,NAME="Episode B Chinese",LANGUAGE=zh-Hans,URI="https://cdn.test/episode-b/zh/media.m3u8"\n';
const SECOND_VTT = VTT.replace("Hello there", "Second episode");
const fetchFixture = url => response(url.includes("master.m3u8") ? MASTER : url.includes(".vtt") ? (url.includes("/episode-b/") ? SECOND_VTT : VTT) : MEDIA);
const count = (h, url) => h.requests.filter(request => request.url === url).length;
const evidence = h => ({ status: h.status(), caption: h.caption(), requests: h.requests.map(request => request.url) });

async function tick(h, elapsed, interval = 1000) {
  h.advance(elapsed);
  h.tickIntervals(interval);
  h.tickTimeouts();
  await h.settle();
}

(async () => {
  const englishOnly = MASTER.split("\n").filter(line => !line.includes("LANGUAGE=zh-Hans")).join("\n");
  const official = install({ sync: { mode: "official" } });
  await official.settle();
  let officialError;
  try { official.manifest(MASTER_URL, englishOnly); } catch (error) { officialError = error.message; }
  t.ok("仅官方没有中文轨的已捕获 master 不抛异常", !officialError, officialError);
  await official.flush();
  t.ok("仅官方模式没有中文轨仍加载英文并就绪", official.status().phase === "official-ready" && official.status().englishCues > 0 && !official.status().chineseTrack, evidence(official));
  t.ok("仅官方无中文显示英文一行", official.caption().en === "Hello there" && official.caption().zh === "", evidence(official));

  const noEnglish = install();
  noEnglish.manifest(MASTER_URL, MASTER);
  await noEnglish.flush();
  t.ok("换集用例前置：上一集已经显示字幕", noEnglish.caption().en === "Hello there", evidence(noEnglish));
  noEnglish.manifest(SECOND_URL, NO_ENGLISH);
  await noEnglish.flush();
  t.ok("新集没有英文轨时清除旧英中轨和 cue", noEnglish.status().phase === "missing-english" && !noEnglish.status().englishTrack && !noEnglish.status().chineseTrack && noEnglish.status().englishCues === 0 && noEnglish.status().chineseCues === 0, evidence(noEnglish));
  t.ok("新集没有英文轨时清空上一集画面字幕", noEnglish.caption().en === "" && noEnglish.caption().zh === "", evidence(noEnglish));

  const forcedOnly = "#EXTM3U\n" + '#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID=subs,NAME="English forced",LANGUAGE=en,FORCED=YES,URI="https://cdn.test/forced/en/media.m3u8"\n';
  for (const [masterKind, master] of [["仅中文", NO_ENGLISH], ["仅 forced 英文", forcedOnly]]) {
    for (const [mediaKind, segment] of [["video", "bumper.mp4"], ["audio", "audio.aac"]]) {
      const ordinary = install();
      ordinary.manifest(SECOND_URL, master);
      await ordinary.flush();
      const ordinaryMedia = "#EXTM3U\n#EXT-X-TARGETDURATION:3\n#EXTINF:3,\n" + segment + "\n#EXT-X-ENDLIST\n";
      ordinary.manifest("https://cdn.test/" + mediaKind + "/variant.m3u8", ordinaryMedia);
      await ordinary.flush();
      t.ok(masterKind + " master 后普通 " + mediaKind + " media 不冒充英文字幕轨", ordinary.status().phase === "missing-english" && !ordinary.status().englishTrack && ordinary.status().englishCues === 0 && ordinary.caption().en === "", evidence(ordinary));
    }
  }

  for (const [candidateKind, candidate] of [["all-forced 辅助", forcedOnly], ["仅中文非 forced", NO_ENGLISH]]) {
    let finishFeatureMaster;
    const featureDiscovery = install({ fetch: url => url === MASTER_URL
      ? new Promise(resolve => { finishFeatureMaster = resolve; }) : Promise.resolve(fetchFixture(url)) });
    featureDiscovery.manifest();
    await featureDiscovery.settle();
    featureDiscovery.manifest("https://cdn.test/bumper/master.m3u8", candidate);
    finishFeatureMaster(response(MASTER));
    await featureDiscovery.flush();
    t.ok("初始 " + candidateKind + " master 不使在途的有效正片发现失效", featureDiscovery.status().phase === "official-ready" && /English/.test(featureDiscovery.status().englishTrack || "") && featureDiscovery.caption().en === "Hello there", evidence(featureDiscovery));
  }

  const auxiliary = install();
  auxiliary.manifest(MASTER_URL, MASTER);
  await auxiliary.flush();
  auxiliary.manifest("https://cdn.test/bumper/master.m3u8", forcedOnly);
  await auxiliary.flush();
  t.ok("已有正常英中轨时 all-forced 辅助 master 不清空正片字幕", auxiliary.status().phase === "official-ready" && /English/.test(auxiliary.status().englishTrack || "") && /简体中文/.test(auxiliary.status().chineseTrack || "") && auxiliary.caption().en === "Hello there", evidence(auxiliary));

  const DIRECT_ENGLISH_URL = "https://cdn.test/subtitles/composite_en_SDH_11111111-1111-1111-1111-111111111111_22222222-2222-2222-2222-222222222222.m3u8";
  const capturedDirect = install({ fetch: async url => {
    if (url === DIRECT_ENGLISH_URL) throw new TypeError("captured direct media must not be fetched twice");
    return fetchFixture(url);
  } });
  capturedDirect.manifest("https://cdn.test/bumper/master.m3u8", forcedOnly);
  await capturedDirect.settle();
  capturedDirect.manifest(DIRECT_ENGLISH_URL, MEDIA);
  await capturedDirect.flush();
  t.ok("直接英文清单已捕获正文时复用正文加载 VTT，不重复抓取 media", count(capturedDirect, DIRECT_ENGLISH_URL) === 0 && capturedDirect.status().phase === "translate-ready" && capturedDirect.status().englishCues > 0 && capturedDirect.caption().en === "Hello there", evidence(capturedDirect));
  await capturedDirect.setSync({ mode: "official" });
  await capturedDirect.flush();
  t.ok("直接英文切仅官方仍复用已捕获清单，不再次抓取 media", count(capturedDirect, DIRECT_ENGLISH_URL) === 0 && capturedDirect.status().phase === "official-ready" && capturedDirect.status().englishCues > 0 && capturedDirect.caption().en === "Hello there" && capturedDirect.caption().zh === "", evidence(capturedDirect));
  const lateSettings = install({ sync: { mode: "official" } });
  // 故意不等待 storage.get：MAIN 正文先到，用户保存的设置随后完成读取。
  lateSettings.manifest(DIRECT_ENGLISH_URL, MEDIA);
  await lateSettings.flush();
  t.ok("初始 official 设置晚于直接英文正文到达仍按保存模式就绪", lateSettings.status().phase === "official-ready" && lateSettings.status().translateMode === false && lateSettings.caption().en === "Hello there" && lateSettings.caption().zh === "", evidence(lateSettings));
  const direct = install();
  direct.manifest("https://cdn.test/bumper/master.m3u8", forcedOnly);
  await direct.settle();
  direct.manifest(DIRECT_ENGLISH_URL, MEDIA);
  await direct.flush();
  t.ok("明确 composite_en_SDH 且分段全 VTT 的直接 media 可接入英文", direct.status().englishCues > 0 && /\(en\)/.test(direct.status().englishTrack || "") && direct.status().phase === "translate-ready" && direct.caption().en === "Hello there", evidence(direct));
  await direct.setSync({ mode: "official" });
  await direct.flush();
  t.ok("直接发现的英文单轨切仅官方后仍保留可播放英文", direct.status().phase === "official-ready" && direct.status().englishCues > 0 && direct.caption().en === "Hello there" && direct.caption().zh === "", evidence(direct));

  for (const [kind, url] of [["中文", DIRECT_ENGLISH_URL.replace("composite_en_SDH", "composite_zh-Hant_SDH")], ["forced 英文", DIRECT_ENGLISH_URL.replace("composite_en_SDH", "composite_en_FORCED")]]) {
    const forbidden = install();
    forbidden.manifest(SECOND_URL, NO_ENGLISH);
    await forbidden.settle();
    forbidden.manifest(url, MEDIA);
    await forbidden.flush();
    t.ok("明确" + kind + "的直接 VTT media 不冒充普通英文", forbidden.status().phase === "missing-english" && !forbidden.status().englishTrack && forbidden.caption().en === "", evidence(forbidden));
  }
  for (const extension of ["mp4", "aac"]) {
    const invalidSegments = install();
    invalidSegments.manifest(SECOND_URL, NO_ENGLISH);
    await invalidSegments.settle();
    const mixedMedia = MEDIA.replace("seg0.vtt", "seg0.vtt\n#EXTINF:3,\nseg1." + extension);
    invalidSegments.manifest(DIRECT_ENGLISH_URL, mixedMedia);
    await invalidSegments.flush();
    t.ok("英文 SDH 命名的 media 含 " + extension + " 分段也不得兜底", invalidSegments.status().phase === "missing-english" && !invalidSegments.status().englishTrack && invalidSegments.caption().en === "", evidence(invalidSegments));
  }

  let finishObsoleteMedia;
  const noEnglishInflight = install({ fetch: url => url === "https://cdn.test/en/media.m3u8"
    ? new Promise(resolve => { finishObsoleteMedia = resolve; }) : Promise.resolve(fetchFixture(url)) });
  noEnglishInflight.manifest(MASTER_URL, MASTER);
  await noEnglishInflight.settle();
  noEnglishInflight.manifest(SECOND_URL, NO_ENGLISH);
  finishObsoleteMedia(response(MEDIA));
  await noEnglishInflight.flush();
  t.ok("新集无英文时旧媒体清单完成不能重新激活旧一集", noEnglishInflight.status().phase === "missing-english" && !noEnglishInflight.status().englishTrack && noEnglishInflight.caption().en === "", evidence(noEnglishInflight));

  let mediaFailures = 0;
  const retryMedia = install({ fetch: async url => {
    if (url === "https://cdn.test/en/media.m3u8" && mediaFailures++ < 2) throw new TypeError("temporary media failure");
    return fetchFixture(url);
  } });
  retryMedia.manifest(MASTER_URL, MASTER);
  await retryMedia.settle();
  await tick(retryMedia, 1999);
  t.ok("首次媒体清单失败在 2 秒退避前不重打", count(retryMedia, "https://cdn.test/en/media.m3u8") === 1, evidence(retryMedia));
  await tick(retryMedia, 1);
  t.ok("媒体清单首次失败在 2 秒后自动重试", count(retryMedia, "https://cdn.test/en/media.m3u8") === 2, evidence(retryMedia));
  await tick(retryMedia, 3999);
  t.ok("媒体清单再次失败在 4 秒退避前不重打", count(retryMedia, "https://cdn.test/en/media.m3u8") === 2, evidence(retryMedia));
  await tick(retryMedia, 1);
  await retryMedia.flush();
  t.ok("媒体清单自动重试成功后恢复 ready 与字幕", count(retryMedia, "https://cdn.test/en/media.m3u8") === 3 && retryMedia.status().phase === "official-ready" && retryMedia.caption().en === "Hello there" && !retryMedia.status().lastError, evidence(retryMedia));

  let mediaOffline = true;
  const cooldown = install({ fetch: async url => {
    if (url === "https://cdn.test/en/media.m3u8" && mediaOffline) throw new TypeError("media unavailable during cooldown");
    return fetchFixture(url);
  } });
  cooldown.manifest(MASTER_URL, MASTER);
  await cooldown.settle();
  await tick(cooldown, 2000);
  await tick(cooldown, 4000);
  mediaOffline = false;
  await tick(cooldown, 59999);
  t.ok("媒体清单连败三次后在 60 秒冷却期内不刷请求", count(cooldown, "https://cdn.test/en/media.m3u8") === 3, evidence(cooldown));
  await tick(cooldown, 1);
  await cooldown.flush();
  t.ok("媒体清单连败三次不是永久终态，冷却后自动恢复", count(cooldown, "https://cdn.test/en/media.m3u8") === 4 && cooldown.status().phase === "official-ready" && cooldown.caption().en === "Hello there", evidence(cooldown));

  let offline = true;
  const discover = install({ fetch: async url => {
    if (offline) throw new TypeError("temporary offline");
    return fetchFixture(url);
  } });
  discover.manifest();
  await discover.settle();
  await tick(discover, 2000);
  await tick(discover, 4000);
  t.ok("R 恢复用例前置：发现请求已连败三次", count(discover, MASTER_URL) === 3, evidence(discover));
  offline = false;
  discover.pressKey("KeyR");
  await discover.flush();
  t.ok("三次发现失败后按 R 可重新发现并载入字幕", count(discover, MASTER_URL) === 4 && discover.status().phase === "official-ready" && discover.caption().en === "Hello there", evidence(discover));

  let manualFailure = true;
  const manual = install({ fetch: async url => {
    if (url === "https://cdn.test/en/media.m3u8" && manualFailure) throw new TypeError("obsolete manual error");
    return fetchFixture(url);
  } });
  manual.manifest(MASTER_URL, MASTER);
  await manual.flush();
  manualFailure = false;
  manual.pressKey("KeyR");
  await manual.flush();
  t.ok("R 重拉成功后清除过期错误并刷新 ready 详情", manual.status().phase === "official-ready" && !manual.status().lastError && !/obsolete manual error/.test(manual.status().detail || "") && manual.caption().en === "Hello there", evidence(manual));

  let deferResetMedia = false;
  let finishResetMedia;
  const resetPending = install({ fetch: url => {
    if (deferResetMedia && url === "https://cdn.test/en/media.m3u8") {
      return new Promise(resolve => { finishResetMedia = resolve; });
    }
    if (url === "https://cdn.test/en/seg1.vtt") return Promise.resolve(response(VTT.replace("Hello there", "Fresh caption")));
    return Promise.resolve(fetchFixture(url));
  } });
  resetPending.manifest(MASTER_URL, MASTER);
  await resetPending.flush();
  t.ok("R 重新对齐用例前置：旧扩展字幕已显示", resetPending.caption().en === "Hello there", evidence(resetPending));
  deferResetMedia = true;
  resetPending.pressKey("KeyR");
  t.ok("按 R 后立即清空旧扩展字幕", resetPending.caption().en === "" && resetPending.caption().zh === "", evidence(resetPending));
  await resetPending.settle();
  t.ok("R 重拉媒体清单仍在途时旧字幕保持清空", typeof finishResetMedia === "function" && count(resetPending, "https://cdn.test/en/media.m3u8") === 2 && resetPending.status().englishCues === 0 && resetPending.caption().en === "" && resetPending.caption().zh === "", evidence(resetPending));
  finishResetMedia(response(MEDIA.replace("seg0.vtt", "seg1.vtt")));
  await resetPending.flush();
  t.ok("R 重拉媒体清单完成后显示新字幕", resetPending.status().phase === "official-ready" && resetPending.caption().en === "Fresh caption", evidence(resetPending));

  let finishOldMedia;
  const oldMedia = install({ fetch: url => url === "https://cdn.test/en/media.m3u8"
    ? new Promise(resolve => { finishOldMedia = resolve; }) : Promise.resolve(fetchFixture(url)) });
  oldMedia.manifest(MASTER_URL, MASTER);
  await oldMedia.settle();
  oldMedia.manifest(SECOND_URL, SECOND_MASTER);
  await oldMedia.flush();
  finishOldMedia(response(MEDIA));
  await oldMedia.flush();
  t.ok("换集后旧媒体清单异步完成不能覆盖新轨道或字幕", oldMedia.status().phase === "official-ready" && /Episode B/.test(oldMedia.status().englishTrack || "") && oldMedia.caption().en === "Second episode", evidence(oldMedia));

  let finishOldMaster;
  const oldMaster = install({ fetch: url => url === MASTER_URL
    ? new Promise(resolve => { finishOldMaster = resolve; }) : Promise.resolve(fetchFixture(url)) });
  oldMaster.manifest();
  await oldMaster.settle();
  oldMaster.manifest(SECOND_URL, SECOND_MASTER);
  await oldMaster.flush();
  finishOldMaster(response(MASTER));
  await oldMaster.flush();
  await tick(oldMaster, 1000);
  await oldMaster.flush();
  t.ok("新集接管后旧 master 晚到及其重试不能重新激活上一集", oldMaster.status().phase === "official-ready" && /Episode B/.test(oldMaster.status().englishTrack || "") && oldMaster.caption().en === "Second episode" && count(oldMaster, MASTER_URL) === 1, evidence(oldMaster));

  let rejectOldVtt;
  const oldVtt = install({ fetch: url => url === "https://cdn.test/en/seg0.vtt"
    ? new Promise((_resolve, reject) => { rejectOldVtt = reject; }) : Promise.resolve(fetchFixture(url)) });
  oldVtt.manifest(MASTER_URL, MASTER);
  await oldVtt.flush();
  oldVtt.manifest(SECOND_URL, SECOND_MASTER);
  await oldVtt.flush();
  rejectOldVtt(new TypeError("obsolete episode VTT error"));
  await oldVtt.flush();
  t.ok("换集后旧 VTT 失败不能污染新集错误或字幕", oldVtt.status().phase === "official-ready" && !oldVtt.status().lastError && oldVtt.caption().en === "Second episode", evidence(oldVtt));

  let deferReload = false;
  let rejectOldReload;
  const oldReload = install({ fetch: url => deferReload && url === "https://cdn.test/en/media.m3u8"
    ? new Promise((_resolve, reject) => { rejectOldReload = reject; }) : Promise.resolve(fetchFixture(url)) });
  oldReload.manifest(MASTER_URL, MASTER);
  await oldReload.flush();
  deferReload = true;
  await tick(oldReload, 30000, 30000);
  oldReload.manifest(SECOND_URL, SECOND_MASTER);
  await oldReload.flush();
  rejectOldReload(new TypeError("obsolete episode reload error"));
  await oldReload.flush();
  t.ok("换集后旧重拉请求失败不能污染新集状态", oldReload.status().phase === "official-ready" && !oldReload.status().lastError && oldReload.caption().en === "Second episode", evidence(oldReload));

  let reloadFailure = false;
  const recoveredReload = install({ fetch: async url => {
    if (reloadFailure && url === "https://cdn.test/en/media.m3u8") throw new TypeError("temporary reload failure");
    return fetchFixture(url);
  } });
  recoveredReload.manifest(MASTER_URL, MASTER);
  await recoveredReload.flush();
  reloadFailure = true;
  await tick(recoveredReload, 30000, 30000);
  await recoveredReload.flush();
  reloadFailure = false;
  await tick(recoveredReload, 30000, 30000);
  await recoveredReload.flush();
  t.ok("同一轨道重拉成功后清除其已恢复的旧重拉错误", recoveredReload.status().phase === "official-ready" && !recoveredReload.status().lastError, evidence(recoveredReload));

  let ownerPhase = 0;
  const errorOwner = install({ fetch: async url => {
    if (ownerPhase === 1 && url === "https://cdn.test/en/media.m3u8") throw new TypeError("english reload failed");
    if (ownerPhase === 1 && url === "https://cdn.test/zh/media.m3u8") throw new TypeError("chinese reload failed");
    if (ownerPhase === 2 && url === "https://cdn.test/zh/media.m3u8") return new Promise(() => {});
    return fetchFixture(url);
  } });
  errorOwner.manifest(MASTER_URL, MASTER);
  await errorOwner.flush();
  ownerPhase = 1;
  await tick(errorOwner, 30000, 30000);
  await errorOwner.flush();
  ownerPhase = 2;
  await tick(errorOwner, 30000, 30000);
  await errorOwner.flush();
  t.ok("英文重拉恢复不能清除中文轨道较新的重拉错误", /chinese reload failed/.test(errorOwner.status().lastError || ""), evidence(errorOwner));

  let rejectCurrentVtt;
  let vttOwnerReloadFailure = false;
  const vttOwner = install({ fetch: async url => {
    if (url === "https://cdn.test/zh/seg0.vtt") return new Promise((_resolve, reject) => { rejectCurrentVtt = reject; });
    if (vttOwnerReloadFailure && url === "https://cdn.test/en/media.m3u8") throw new TypeError("reload before VTT failed");
    return fetchFixture(url);
  } });
  vttOwner.manifest(MASTER_URL, MASTER);
  await vttOwner.flush();
  vttOwnerReloadFailure = true;
  await tick(vttOwner, 30000, 30000);
  await vttOwner.flush();
  rejectCurrentVtt(new TypeError("current VTT failure"));
  await vttOwner.flush();
  vttOwnerReloadFailure = false;
  await tick(vttOwner, 30000, 30000);
  await vttOwner.flush();
  t.ok("重拉恢复不能清除之后产生的当前 VTT 错误", /current VTT failure/.test(vttOwner.status().lastError || ""), evidence(vttOwner));

  const enabled = install();
  enabled.manifest(MASTER_URL, MASTER);
  await enabled.flush();
  enabled.advance(2100);
  await enabled.setSync({ enabled: false });
  await enabled.flush();
  t.ok("重新启用用例前置：扩展已停用", enabled.status().phase === "disabled", evidence(enabled));
  await enabled.setSync({ enabled: true });
  await enabled.flush();
  t.ok("重新启用已加载轨道后恢复实际 ready 状态", enabled.status().phase === "official-ready" && enabled.caption().en === "Hello there", evidence(enabled));

  const disabledPending = install({ fetch: url => url.includes("/episode-b/")
    ? new Promise(() => {}) : Promise.resolve(fetchFixture(url)) });
  disabledPending.manifest(MASTER_URL, MASTER);
  await disabledPending.flush();
  disabledPending.advance(2100);
  await disabledPending.setSync({ enabled: false });
  await disabledPending.flush();
  disabledPending.manifest(SECOND_URL, SECOND_MASTER);
  await disabledPending.flush();
  t.ok("停用期间新集媒体请求仍在途时保持 disabled 状态", disabledPending.status().phase === "disabled", evidence(disabledPending));

  process.exit(t.report() ? 0 : 1);
})().catch(error => { console.error(error); process.exit(1); });
