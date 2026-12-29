"use strict";
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { createHash } = require("node:crypto");
const root = path.resolve(__dirname, "..");
const read = (file) => fs.readFileSync(path.join(root, file));
const build = read("build.ps1").toString("utf8");
const payload = build.match(/\$payload\s*=\s*@\(([^)]+)\)/)?.[1] || "";
for (const name of ["LICENSE", "THIRD-PARTY-NOTICES.md", "licenses"]) {
  assert.ok(payload.includes('"' + name + '"'), "Both browser bundles must carry " + name);
}
for (const file of ["licenses/marsteel-disney-plus-dual-subtitles-MIT.txt", "licenses/Shik3i-KoalaSync-MIT.txt"]) {
  const text = read(file).toString("utf8");
  assert.match(text, /Permission is hereby granted/);
  assert.match(text, /THE SOFTWARE IS PROVIDED "AS IS"/);
  assert.ok(read("THIRD-PARTY-NOTICES.md").toString("utf8").includes(file), file + " attribution missing");
  // Git blob hash confirms verbatim upstream file, including the original copyright.
  const bytes = read(file);
  const sha = createHash("sha1").update("blob " + bytes.length + "\0").update(bytes).digest("hex");
  const expected = file.includes("marsteel") ? "348cf7d4fda455487a5856d6a62bf5756dbdbdec" : "ba83bcc5348797dd51d7afc313e8016156dbde3e";
  assert.equal(sha, expected, file + " changed since the upstream MIT source was reviewed");
}
console.log("License payload and exact upstream notices verified");
