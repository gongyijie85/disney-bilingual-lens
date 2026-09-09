const core = require("./src/core.js");
const fs = require("node:fs");

let pass = 0;
let fail = 0;
function check(name, actual, expected) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  if (ok) pass++;
  else fail++;
  console.log((ok ? "PASS" : "FAIL") + " " + name + (ok ? "" : "  actual=" + JSON.stringify(actual) + " expected=" + JSON.stringify(expected)));
}

// ---- master playlist ----
const master =
  '#EXTM3U\n' +
  '#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID=subs,NAME="English [CC]",LANGUAGE=en,DEFAULT=YES,FORCED=NO,URI="https://cdn/sub/en_cc.m3u8"\n' +
  '#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID=subs,NAME="English forced",LANGUAGE=en,FORCED=YES,URI="https://cdn/sub/en_f.m3u8"\n' +
  '#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID=subs,NAME="简体中文",LANGUAGE=zh-Hans,URI="https://cdn/sub/zh_hans.m3u8"\n' +
  '#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID=subs,NAME="繁體中文",LANGUAGE=zh-Hant,URI="https://cdn/sub/zh_hant.m3u8"\n' +
  '#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID=subs,NAME="Español",LANGUAGE=es,URI="https://cdn/sub/es.m3u8"\n';
const tracks = core.parseSubtitleTracks(master, "https://cdn/master.m3u8");
check("track count", tracks.length, 5);
check("english pick", core.pickEnglishTrack(tracks).name, "English [CC]");
check("chinese hans pick", core.pickChineseTrack(tracks, "zh-Hans").language, "zh-Hans");
check("chinese hant pick", core.pickChineseTrack(tracks, "zh-Hant").language, "zh-Hant");

// 无中文轨道（美区内容典型情况）
const usOnly =
  '#EXTM3U\n' +
  '#EXT-X-MEDIA:TYPE=SUBTITLES,NAME="English [CC]",LANGUAGE=en,URI="https://cdn/en.m3u8"\n' +
  '#EXT-X-MEDIA:TYPE=SUBTITLES,NAME="Spanish",LANGUAGE=es,URI="https://cdn/es.m3u8"\n';
const usTracks = core.parseSubtitleTracks(usOnly, "https://cdn/master.m3u8");
check("english pick (us)", core.pickEnglishTrack(usTracks).language, "en");
check("chinese absent (us)", core.pickChineseTrack(usTracks, "zh-Hans"), null);

// ---- media playlist ----
const media =
  "#EXTM3U\n#EXT-X-TARGETDURATION:6\n#EXT-X-MEDIA-SEQUENCE:0\n" +
  "#EXTINF:6.006,\nseg0.vtt\n#EXTINF:6.006,\nseg1.vtt\n#EXTINF:6.006,\nseg2.vtt\n#EXT-X-ENDLIST\n";
const parsed = core.parseMediaSegments(media, "https://cdn/sub/en_cc.m3u8");
check("seg count", parsed.segments.length, 3);
check("seg2 start", Number(parsed.segments[2].start.toFixed(3)), 12.012);
check("seg2 url resolved", parsed.segments[0].url, "https://cdn/sub/seg0.vtt");

// ---- VTT with X-TIMESTAMP-MAP ----
const vtt =
  "WEBVTT\nX-TIMESTAMP-MAP=LOCAL:00:00:00.000,MPEGTS:900000\n\n" +
  "00:00:01.000 --> 00:00:03.500\nHello, <i>world</i>!\n\n" +
  "00:00:04.000 --> 00:00:05.900\nHow are you?\n";
const v = core.parseVttSegment(vtt);
check("vtt cue count", v.cues.length, 2);
check("vtt strip tags", v.cues[0].text, "Hello, world!");
check("vtt mpegts base", v.mpegtsSeconds, 10);
check("vtt localBase", v.localBase, 0);

// 归一化：mpegtsBase = 10 - 0 = 10；anchor = mpegtsBase - segStart(12.012) = -2.012
// cue 全局 = mpegtsBase + cue.start - anchor = 10 + 1 - (-2.012) = 13.012
const segStart = 12.012;
const anchor = v.mpegtsSeconds - v.localBase - segStart;
check("mpegts anchor", Number(anchor.toFixed(4)), -2.012);
check("cue global start", Number((v.mpegtsSeconds - v.localBase + v.cues[0].start - anchor).toFixed(4)), 13.012);

// 无 X-TIMESTAMP-MAP 的 VTT：cue 相对 segment 起点
const v2 = core.parseVttSegment("WEBVTT\n\n00:00:00.500 --> 00:00:02.000\nHi\n");
check("relative cue", v2.cues[0].start, 0.5);

// ---- cue 检索 ----
const cues = core.dedupeCues([
  { start: 1.0, end: 3.5, text: "A" },
  { start: 1.0, end: 3.5, text: "A" },
  { start: 4.0, end: 5.9, text: "B" }
]);
check("dedupe", cues.length, 2);
check("cueAt mid", core.cueAt(cues, 2.0).text, "A");
check("cueAt gap-before", core.cueAt(cues, 4.5).text, "B");
check("cueAt outside", core.cueAt(cues, 9.9), null);

// ---- 分段定位 ----
check("near idx", core.segmentIndexesNear(parsed.segments, 7), [0, 1, 2]);
check("near idx head", core.segmentIndexesNear(parsed.segments, 1), [0, 1]);
check("near idx tail", core.segmentIndexesNear(parsed.segments, 17.5), [1, 2]);

// ---- 滑动窗口接力 ----
function makeTrack(p) {
  return { segments: p.segments.map((s) => ({ ...s })), baseSequence: p.mediaSequence };
}
function mergeSliding(track, p) {
  const firstSeq = p.segments[0].sequence;
  const known = track.segments.find((s) => s.sequence === firstSeq);
  const prevLast = track.segments[track.segments.length - 1];
  const windowOffset = known ? known.start - p.segments[0].start : prevLast ? prevLast.start + prevLast.duration : 0;
  const map = new Map(track.segments.map((s) => [s.url, s]));
  for (const seg of p.segments) if (!map.has(seg.url)) map.set(seg.url, { ...seg, start: seg.start + windowOffset });
  track.segments = [...map.values()].sort((a, b) => a.start - b.start);
}
const w1 = core.parseMediaSegments("#EXTM3U\n#EXT-X-MEDIA-SEQUENCE:0\n#EXTINF:6,\na.vtt\n#EXTINF:6,\nb.vtt\n", "x");
const t1 = makeTrack(w1);
const w2 = core.parseMediaSegments("#EXTM3U\n#EXT-X-MEDIA-SEQUENCE:1\n#EXTINF:6,\nb.vtt\n#EXTINF:6,\nc.vtt\n", "x");
mergeSliding(t1, w2);
check(
  "sliding window merge",
  t1.segments.map((s) => s.url + "@" + s.start),
  ["a.vtt@0", "b.vtt@6", "c.vtt@12"]
);

// ---- 实体解码 ----
const v3 = core.parseVttSegment("WEBVTT\n\n00:00:00.000 --> 00:00:01.000\nA &amp; B &lt;x&gt; &#23383;\n");
check("entities", v3.cues[0].text, "A & B <x> 字");

// ---- Disney accessible full-episode clock ----
// Disney exposes an exact millisecond clock in a visually hidden live region.
// Its word order is localized, e.g. "Paused at 1400000." or
// "在 1588694 暂停。". This remains global when the video element switches
// to a period-local currentTime after a seek.
check("accessible clock english paused", core.parseAccessibleClockText("Paused at 1400000."), 1400);
check("accessible clock english playing", core.parseAccessibleClockText("Playing at 1588694."), 1588.694);
check("accessible clock chinese paused", core.parseAccessibleClockText("在 1588694 暂停。"), 1588.694);
check("accessible clock chinese playing", core.parseAccessibleClockText("在 1588694 播放。"), 1588.694);
check("accessible clock ignores unrelated number", core.parseAccessibleClockText("第 1588694 集"), null);

// ---- Disney MAIN-world player API projection ----
check(
  "player API clock follows the native sample without extrapolation",
  core.projectPlayerTime({ position: 1000, duration: 1200, receivedAt: 5000 }, 5250, false, 1),
  1000
);
check(
  "player API clock does not advance while paused",
  core.projectPlayerTime({ position: 1000, duration: 1200, receivedAt: 5000 }, 5250, true, 1),
  1000
);
check(
  "player API clock clamps to duration",
  core.projectPlayerTime({ position: 1200.5, duration: 1200, receivedAt: 5000 }, 5500, false, 1),
  1200
);
check(
  "player API sample cannot rewind during playback",
  core.reconcilePlayerSample(
    { position: 100, duration: 1200, receivedAt: 5000 },
    { position: 99.98, duration: 1200 },
    5100,
    false,
    1
  ),
  { position: 100, duration: 1200, receivedAt: 5100, discontinuity: false }
);
check(
  "player API sample accepts a real seek discontinuity",
  core.reconcilePlayerSample(
    { position: 100, duration: 1200, receivedAt: 5000 },
    { position: 500, duration: 1200 },
    5100,
    false,
    1
  ),
  { position: 500, duration: 1200, receivedAt: 5100, discontinuity: true }
);

// ---- render-clock regression guard ----
const contentSource = fs.readFileSync("./src/content.js", "utf8");
const injectedSource = fs.readFileSync("./src/injected.js", "utf8");
check("frame-driven subtitle render", /requestVideoFrameCallback/.test(contentSource), true);
check("250ms render polling removed", /renderTimer\s*=\s*setInterval\([\s\S]{0,80}\},\s*250\)/.test(contentSource), false);
check("direct Disney absolute-clock path", /disney-web-player \.text-to-speech-status/.test(contentSource), true);
check("paused video keeps clock guardian rendering", /video\.paused \|\| video\.seeking\) renderFrame\(\)/.test(contentSource), true);
check("Disney player API bridge is animation-frame driven", /requestAnimationFrame\(playerClockFrame\)/.test(injectedSource), true);
check("player API message renders immediately", /renderFrame\(\{ video, playerTime: reconciled\.position \}\)/.test(contentSource), true);

console.log("\n" + pass + " passed, " + fail + " failed");
process.exit(fail ? 1 : 0);
