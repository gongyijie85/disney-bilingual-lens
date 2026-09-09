// core.js — Disney 双语字幕学习助手 · 共享解析库
// 标准 HLS (RFC 8216) master/media playlist 与 WebVTT 字幕的解析实现。
// 无副作用；当前由隔离 world（content script）与 Node 自测加载。
(function (root) {
  "use strict";

  // ---------- HLS master playlist ----------

  // 解析 #EXT-X-MEDIA:... 属性行。属性值可能带双引号。
  function parseAttrList(line) {
    const result = {};
    const source = line.indexOf(":") >= 0 ? line.slice(line.indexOf(":") + 1) : line;
    const pattern = /([A-Za-z0-9-]+)=("[^"]*"|[^,]*)/g;
    let m;
    while ((m = pattern.exec(source))) {
      const raw = m[2].trim();
      result[m[1].toUpperCase()] = raw.startsWith('"') ? raw.slice(1, -1) : raw;
    }
    return result;
  }

  function resolveUrl(href, base) {
    try {
      return new URL(href, base).href;
    } catch (_) {
      return href;
    }
  }

  // 从 master playlist 提取全部字幕轨道
  function parseSubtitleTracks(text, manifestUrl) {
    const tracks = [];
    for (const line of String(text || "").split(/\r?\n/)) {
      if (!line.startsWith("#EXT-X-MEDIA:")) continue;
      const a = parseAttrList(line);
      if (String(a.TYPE || "").toUpperCase() !== "SUBTITLES" || !a.URI) continue;
      tracks.push({
        language: a.LANGUAGE || "",
        name: a.NAME || a.LANGUAGE || "Unknown",
        groupId: a["GROUP-ID"] || "",
        forced: String(a.FORCED || "").toUpperCase() === "YES",
        isDefault: String(a.DEFAULT || "").toUpperCase() === "YES",
        url: resolveUrl(a.URI, manifestUrl)
      });
    }
    return tracks;
  }

  // 选择英文轨道（跳过 forced / 仅对白导轨）
  function pickEnglishTrack(tracks) {
    const normal = (tracks || []).filter((t) => !t.forced);
    return (
      normal.find((t) => /^en\b|^en-/i.test(t.language) && /\[cc\]|sdh|cc/i.test(t.name)) ||
      normal.find((t) => /^en\b|^en-/i.test(t.language)) ||
      normal.find((t) => /english|ingl[eé]s/i.test(t.name)) ||
      null
    );
  }

  // 选择中文轨道：按偏好（简体/繁体）逐级匹配，找不到任何中文则返回 null
  function pickChineseTrack(tracks, preference) {
    const normal = (tracks || []).filter((t) => !t.forced);
    const wantHant = preference === "zh-Hant";
    const chains = wantHant
      ? [/^zh[-_]?hant$/i, /^zh[-_]?(tw|hk|mo)$/i, /traditional|繁體|繁体/i, /^zh/i, /chinese|中文/i]
      : [/^zh[-_]?hans$/i, /^zh[-_]?(cn|sg)$/i, /simplified|简体|簡體/i, /^zh/i, /chinese|中文/i];
    for (const re of chains) {
      const hit =
        normal.find((t) => re.test(t.language)) ||
        normal.find((t) => re.test(t.name));
      if (hit) return hit;
    }
    return null;
  }

  // ---------- HLS media playlist ----------

  // 解析字幕 media playlist 的分段列表。
  // 返回 { segments, mediaSequence, playlistDuration, isLiveHint }
  // segments: [{ url, start(playlist 时间轴), duration }]
  function parseMediaSegments(text, playlistUrl) {
    const segments = [];
    let mediaSequence = 0;
    let duration = 0;
    let cursor = 0;
    let targetDuration = 0;
    let ended = false;
    for (const line of String(text || "").split(/\r?\n/)) {
      if (line.startsWith("#EXT-X-MEDIA-SEQUENCE:")) {
        mediaSequence = Number(line.slice(line.indexOf(":") + 1)) || 0;
      } else if (line.startsWith("#EXT-X-TARGETDURATION:")) {
        targetDuration = Number(line.slice(line.indexOf(":") + 1)) || 0;
      } else if (line.startsWith("#EXT-X-ENDLIST")) {
        ended = true;
      } else if (line.startsWith("#EXTINF:")) {
        duration = parseFloat(line.slice(line.indexOf(":") + 1)) || 0;
      } else if (line && !line.startsWith("#") && duration > 0) {
        segments.push({
          url: resolveUrl(line.trim(), playlistUrl),
          start: cursor,
          duration,
          sequence: mediaSequence + segments.length
        });
        cursor += duration;
        duration = 0;
      }
    }
    return { segments, mediaSequence, playlistDuration: cursor, ended, targetDuration };
  }

  // ---------- WebVTT ----------

  function parseTimestamp(value) {
    const parts = String(value || "").trim().split(":").map(Number);
    if (!parts.length || parts.some(Number.isNaN)) return NaN;
    if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
    if (parts.length === 2) return parts[0] * 60 + parts[1];
    return parts[0];
  }

  function decodeEntities(text) {
    return text.replace(/&(#x?[0-9a-fA-F]+|amp|lt|gt|nbsp|quot|apos|lrm|rlm);/g, (ent, code) => {
      if (code[0] === "#") {
        const num = /^#x/i.test(code)
          ? parseInt(code.slice(2), 16)
          : parseInt(code.slice(1), 10);
        return Number.isFinite(num) && num <= 0x10ffff ? String.fromCodePoint(num) : ent;
      }
      const named = { amp: "&", lt: "<", gt: ">", nbsp: "\u00a0", quot: '"', apos: "'", lrm: "\u200e", rlm: "\u200f" };
      return named[code.toLowerCase()] || ent;
    });
  }

  function stripTags(text) {
    return String(text || "")
      .replace(/<br\s*\/?>/gi, "\n")
      .replace(/<[^>]+>/g, "");
  }

  // 解析单个 VTT 分段。
  // 返回 cue 的「文件内相对时间」(start/end) 与可选的 X-TIMESTAMP-MAP 偏移信息。
  function parseVttSegment(text) {
    const source = String(text || "").replace(/^\uFEFF/, "");
    const mapMatch = source.match(/X-TIMESTAMP-MAP\s*=\s*LOCAL:([^,\s]+),MPEGTS:(\d+)/i);
    let mpegtsSeconds = null;
    let localBase = null;
    if (mapMatch) {
      localBase = parseTimestamp(mapMatch[1]);
      mpegtsSeconds = Number(mapMatch[2]) / 90000;
    }
    const cues = [];
    for (const block of source.split(/\r?\n\s*\r?\n/)) {
      const lines = block.split(/\r?\n/).filter(Boolean);
      const ti = lines.findIndex((l) => l.includes("-->"));
      if (ti < 0) continue;
      const t = lines[ti].match(/([^\s]+)\s*-->\s*([^\s]+)/);
      if (!t) continue;
      const start = parseTimestamp(t[1]);
      const end = parseTimestamp(t[2]);
      if (!Number.isFinite(start) || !Number.isFinite(end)) continue;
      const body = decodeEntities(stripTags(lines.slice(ti + 1).join("\n"))).trim();
      if (body) cues.push({ start, end, text: body });
    }
    return { cues, mpegtsSeconds, localBase };
  }

  // ---------- 检索 ----------

  function dedupeCues(cues) {
    const seen = new Set();
    return cues
      .slice()
      .sort((a, b) => a.start - b.start || a.end - b.end)
      .filter((c) => {
        const key = c.start.toFixed(2) + "|" + c.end.toFixed(2) + "|" + c.text;
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      });
  }

  // 二分查找：时间点所在 cue（取 start <= time 的最后一个，校验 end）
  function cueAt(cues, time) {
    if (!cues || !cues.length || !Number.isFinite(time)) return null;
    let lo = 0;
    let hi = cues.length - 1;
    let cand = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (cues[mid].start <= time) { cand = mid; lo = mid + 1; }
      else hi = mid - 1;
    }
    for (let i = cand; i >= 0 && i >= cand - 3; i--) {
      const c = cues[i];
      if (time >= c.start && time <= c.end) return c;
      if (time - c.start > 45) break;
    }
    return null;
  }

  // 在时间轴附近需要加载的分段下标
  function segmentIndexesNear(segments, time, window = 1) {
    if (!segments || !segments.length || !Number.isFinite(time)) return [];
    let lo = 0;
    let hi = segments.length - 1;
    let cur = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (time < segments[mid].start) hi = mid - 1;
      else if (time >= segments[mid].start + segments[mid].duration) lo = mid + 1;
      else { cur = mid; break; }
    }
    if (cur < 0) cur = time < segments[0].start ? 0 : segments.length - 1;
    const out = [];
    for (let i = cur - window; i <= cur + window; i++) {
      if (i >= 0 && i < segments.length) out.push(i);
    }
    return out;
  }

  // ---------- 文本工具 ----------

  function formatClock(seconds) {
    if (!Number.isFinite(seconds)) return "--:--";
    const s = Math.max(0, Math.floor(seconds));
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const ss = s % 60;
    return h > 0
      ? h + ":" + String(m).padStart(2, "0") + ":" + String(ss).padStart(2, "0")
      : m + ":" + String(ss).padStart(2, "0");
  }

  // Disney's player exposes the full-episode position to assistive technology
  // as milliseconds. The sentence is localized and its word order varies:
  // "Paused at 1400000." / "Playing at 1400000." / "在 1400000 暂停。".
  function parseAccessibleClockText(text) {
    const value = String(text || "").trim();
    if (!/(?:paused|playing|pause|play|暂停|播放)/i.test(value)) return null;
    const match = value.match(/(?:^|\D)(\d{1,10})(?:\D|$)/);
    if (!match) return null;
    const milliseconds = Number(match[1]);
    if (!Number.isFinite(milliseconds) || milliseconds < 0) return null;
    return milliseconds / 1000;
  }

  // Use Disney's player-API sample exactly. The native subtitle renderer changes
  // cues on these same discrete playhead updates; extrapolating between samples
  // makes an overlay switch early even when the estimated time is mathematically
  // plausible.
  function projectPlayerTime(sample, nowMs, paused, playbackRate) {
    if (!sample || !Number.isFinite(sample.position) || !Number.isFinite(sample.duration) ||
        !Number.isFinite(sample.receivedAt) || !Number.isFinite(nowMs) || sample.duration <= 0) return null;
    return Math.max(0, Math.min(sample.duration, sample.position));
  }

  // Re-anchor a new page-API sample without allowing normal transport latency
  // to move the projected clock backwards. Large jumps are genuine seeks and
  // must be accepted immediately in either direction.
  function reconcilePlayerSample(previous, next, nowMs, paused, playbackRate) {
    if (!next || !Number.isFinite(next.position) || !Number.isFinite(next.duration) ||
        !Number.isFinite(nowMs) || next.duration <= 0) return null;
    let position = Math.max(0, Math.min(next.duration, next.position));
    let discontinuity = false;
    const projected = projectPlayerTime(previous, nowMs, paused, playbackRate);
    if (Number.isFinite(projected)) {
      const durationChanged = Math.abs(previous.duration - next.duration) > 1;
      discontinuity = durationChanged || Math.abs(position - projected) > 1.5;
      if (!paused && !discontinuity && position < projected) position = projected;
    }
    return { position, duration: next.duration, receivedAt: nowMs, discontinuity };
  }

  const api = {
    parseSubtitleTracks,
    pickEnglishTrack,
    pickChineseTrack,
    parseMediaSegments,
    parseVttSegment,
    dedupeCues,
    cueAt,
    segmentIndexesNear,
    formatClock,
    parseAccessibleClockText,
    projectPlayerTime,
    reconcilePlayerSample
  };

  root.DBLensCore = api;
  if (typeof module === "object" && module.exports) module.exports = api;
})(typeof globalThis !== "undefined" ? globalThis : this);
