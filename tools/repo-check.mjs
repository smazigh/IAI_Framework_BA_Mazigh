#!/usr/bin/env node
// Hygiene check for a list of git repositories. It reads the whole history, not
// just today's files, and prints one table. Needs only git and Node.js; npm is
// used for the list of known holes. Run with --help for the options.
//
// It never prints a key, password or full e-mail address it finds, only the
// repository, file, commit, line and kind. It never tries a key out.

import { spawnSync } from "node:child_process";
import { createHmac, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const MAX_BLOB = 20 * 1024 * 1024; // larger files are counted as "not read"
const BATCH = 48 * 1024 * 1024;

// ---------------------------------------------------------------- git helpers

export function git(repo, args, { input, binary = false } = {}) {
  const r = spawnSync("git", ["-C", repo, "-c", "core.quotepath=off", "-c", "log.showRoot=true", ...args], {
    input: input === undefined ? undefined : Buffer.from(input),
    maxBuffer: 1024 * 1024 * 1024,
    encoding: binary ? "buffer" : "utf8"
  });
  if (r.error) throw r.error;
  if (r.status !== 0) throw new Error(`git ${args[0]} failed: ${String(r.stderr).trim().split("\n")[0]}`);
  return r.stdout;
}

const ask = (repo, ...args) => {
  const r = spawnSync("git", ["-C", repo, ...args], { encoding: "utf8" });
  return r.status === 0 ? r.stdout.trim() : null;
};

/** The top folder of the repository, also when a folder inside it was named. Null if there is none. */
export function repoRoot(folder) {
  const bare = ask(folder, "rev-parse", "--is-bare-repository");
  if (bare === null) return null;
  return (bare === "true" ? null : ask(folder, "rev-parse", "--show-toplevel")) ?? ask(folder, "rev-parse", "--absolute-git-dir");
}

/** Every file version ever committed on any ref: blob id -> first commit and all its paths. */
export function historyBlobs(repo) {
  const out = git(repo, ["log", "--all", "--reverse", "-m", "--raw", "-z", "--no-abbrev", "--no-renames", "--format=%x01%H"]);
  const blobs = new Map();
  let commit = "";
  const parts = out.split("\0");
  for (let i = 0; i < parts.length; i++) {
    let p = parts[i];
    const mark = p.lastIndexOf("\x01");
    if (mark >= 0) {
      commit = p.slice(mark + 1, mark + 41);
      p = p.slice(mark + 41);
    }
    const m = /^\s*:\d+ (\d+) [0-9a-f]+ ([0-9a-f]+) ([A-Z])/.exec(p);
    if (!m) continue;
    const file = parts[++i];
    if (m[3] === "D" || m[1] === "160000") continue;
    const seen = blobs.get(m[2]);
    if (seen) seen.paths.add(file);
    else blobs.set(m[2], { id: m[2], commit, paths: new Set([file]) });
  }
  return blobs;
}

/** Reads many blobs through one git process per batch. Calls back with (blob, buffer). */
export function readBlobs(repo, blobs, onBlob, maxBlob = MAX_BLOB) {
  const list = [...blobs];
  if (!list.length) return [];
  const sizes = git(repo, ["cat-file", "--batch-check=%(objectname) %(objecttype) %(objectsize)"], {
    input: list.map(b => b.id).join("\n") + "\n"
  }).trim().split("\n");
  const skipped = [];
  let batch = [];
  let bytes = 0;
  const flush = () => {
    if (!batch.length) return;
    const out = git(repo, ["cat-file", "--batch"], { input: batch.map(b => b.id).join("\n") + "\n", binary: true });
    let at = 0;
    for (const blob of batch) {
      const nl = out.indexOf(10, at);
      const size = Number(out.toString("latin1", at, nl).split(" ")[2]);
      onBlob(blob, out.subarray(nl + 1, nl + 1 + size));
      at = nl + 1 + size + 1;
    }
    batch = [];
    bytes = 0;
  };
  list.forEach((blob, i) => {
    const size = Number(sizes[i].split(" ")[2]);
    if (!(size <= maxBlob)) return skipped.push(blob);
    if (bytes + size > BATCH) flush();
    batch.push(blob);
    bytes += size;
  });
  flush();
  return skipped;
}

// ---------------------------------------------------------------------- rules

// Formats that are a credential by themselves, wherever they appear.
const SECRET_RULES = [
  ["private key", /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----/g],
  ["AWS access key", /(?<![A-Za-z0-9])(?:AKIA|ASIA|ABIA|ACCA)[A-Z0-9]{16}(?![A-Za-z0-9])/g],
  ["GitHub token", /(?<![A-Za-z0-9])(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{60,})/g],
  ["GitLab token", /(?<![A-Za-z0-9])glpat-[A-Za-z0-9_-]{20,}/g],
  ["Slack token", /(?<![A-Za-z0-9])xox[abeoprs]-[A-Za-z0-9-]{10,}/g],
  ["Slack webhook", /hooks\.slack\.com\/(?:services|workflows)\/[A-Za-z0-9_/+-]{20,}/g],
  ["Google API key", /(?<![A-Za-z0-9])AIza[A-Za-z0-9_-]{35}(?![A-Za-z0-9_-])/g],
  ["Google client secret", /(?<![A-Za-z0-9])GOCSPX-[A-Za-z0-9_-]{20,}/g],
  ["Stripe key", /(?<![A-Za-z0-9])(?:sk|rk)_live_[A-Za-z0-9]{20,}/g],
  ["AI provider key", /(?<![A-Za-z0-9])sk-(?:ant-|proj-|svcacct-)[A-Za-z0-9_-]{20,}/g],
  ["AI provider key", /(?<![A-Za-z0-9])sk-[A-Za-z0-9]{48}(?![A-Za-z0-9])/g],
  ["Hugging Face token", /(?<![A-Za-z0-9])hf_[A-Za-z0-9]{34}(?![A-Za-z0-9])/g],
  ["npm token", /(?<![A-Za-z0-9])npm_[A-Za-z0-9]{36}(?![A-Za-z0-9])/g],
  ["npm token", /_authToken\s*=\s*(?!\$\{)[A-Za-z0-9_./+-]{16,}/g],
  ["PyPI token", /(?<![A-Za-z0-9])pypi-[A-Za-z0-9_-]{50,}/g],
  ["SendGrid key", /(?<![A-Za-z0-9])SG\.[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{43}/g],
  ["Telegram bot token", /(?<![A-Za-z0-9])\d{8,10}:AA[A-Za-z0-9_-]{33}(?![A-Za-z0-9_-])/g],
  ["Azure storage key", /AccountKey=[A-Za-z0-9+/]{80,}={0,2}/g],
  ["signed token (JWT)", /(?<![A-Za-z0-9])eyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g]
];

// Only a hint: a value next to a telling name. Filtered for placeholders and code.
const NAMED_VALUE =
  /(?<![A-Za-z0-9_.-])([A-Za-z0-9_.-]{0,40}(?:passwor[dt]|passwd|passwort|passphrase|pwd|secret|api[_-]?key|access[_-]?key|auth[_-]?key|private[_-]?key|token|credentials?))["']?\s{0,8}(?::=|=>|:|=)\s{0,8}(["'`])((?:(?!\2)[^\r\n\\]){6,200})\2/gi;
const ENV_VALUE = /^\s*(?:export\s+)?([A-Z0-9_]*(?:PASSWORD|PASSWD|SECRET|TOKEN|API_?KEY|ACCESS_?KEY)[A-Z0-9_]*)=([^\s"'`$<{][^\s]{5,200})\s*$/gm;
const URL_LOGIN = /\b[a-z][a-z0-9+.-]{1,15}:\/\/[^\s/:@"'<>]{1,64}:([^\s/@"'<>]{3,128})@[^\s/"'<>]+/gi;
const SETTING_FILE = /\.(?:ya?ml|properties|ini|cfg|conf|toml|env)$|(?:^|\/)\.env(?:\.[^/]+)?$|(?:^|\/)\.(?:npmrc|netrc|pgpass)$/i;
const SECRET_NAME = "(?:passwor[dt]|passwd|passwort|passphrase|pwd|secret|api[_-]?key|access[_-]?key|auth[_-]?key|private[_-]?key|token|credentials?)";
const SETTING_VALUE = new RegExp(`^[ \\t-]*([A-Za-z0-9_.-]{0,40}${SECRET_NAME})[ \\t]*[:=][ \\t]*([^\\s"'\`#$<{\\[|>!&*][^\\s#]{5,200})[ \\t]*(?:#.*)?$`, "gim");
const XML_VALUE = new RegExp(`<([A-Za-z0-9_.:-]{0,40}${SECRET_NAME})>([^<\\s]{6,200})</`, "gi");
const CONNECTION = /;\s{0,4}(password|pwd)\s{0,4}=\s{0,4}([^;"'\s]{6,128})/gi;
const AUTH_HEADER = /\b(authorization)["']?\s{0,4}[:=]\s{0,4}["'`]?(?:basic|bearer)\s{1,4}([A-Za-z0-9+/=._~-]{16,})/gi;
const PLACEHOLDER =
  /^(?:x+|\*+|\.+|-+|_+|0+|null|none|nil|undefined|true|false|string|text|password|passwort|secret|token|user(?:name)?|pass|changeme|change[_-]me|example.*|sample.*|dummy.*|fake.*|test.*|foo.*|bar.*|my[_-].*|your[_-]?.*|<.*>|\$\{.*\}|\{\{.*\}\}|%.*%|\[.*\]|.*\.\.\.)$/i;

const PERSONAL_RULES = [
  ["private network address", /(?<![\d.])(?:10(?:\.\d{1,3}){3}|192\.168(?:\.\d{1,3}){2}|172\.(?:1[6-9]|2\d|3[01])(?:\.\d{1,3}){2})(?![\d.])/g],
  ["internal host name", /(?<=:\/\/)(?:[a-z0-9-]+\.)+(?:local|internal|intranet|corp|lan)(?![a-z0-9.-])/gi],
  ["home folder with a user name", /(?:\/Users\/|\/home\/|[A-Z]:\\{1,2}Users\\{1,2})(?!(?:user|username|runner|node|me|you|circleci|travis|vagrant|ubuntu|app|appuser|shared|public|default)\b)[A-Za-z][A-Za-z0-9._-]{1,31}(?=[\\/])/g],
  ["phone number", /(?<![\w+./=-])\+[1-9]\d{0,2}[ (\/-]{1,2}\d{1,5}[ )\/-]{1,2}\d[\d /-]{4,12}\d(?![\w=])/g],
  ["street address", /(?<![A-Za-zÄÖÜäöüß])[A-ZÄÖÜ][a-zäöüß]{2,}(?:straße|strasse|str\.|allee|platz|gasse)\s\d{1,4}[a-z]?(?![\w-])/g]
];
const IBAN = /(?<![A-Z0-9])[A-Z]{2}\d{2}(?: ?[A-Z0-9]{4}){3,7}(?: ?[A-Z0-9]{1,3})?(?![A-Z0-9])/g;
const EMAIL = /(?<![A-Za-z0-9._%+-])([A-Za-z0-9][A-Za-z0-9._%+-]{0,63})@((?:[A-Za-z0-9-]+\.)+[A-Za-z]{2,24})(?![A-Za-z0-9-])/g;

const FREE_MAIL =
  /^(?:gmail|googlemail|outlook|hotmail|live|msn|yahoo|ymail|icloud|me|mac|gmx|web|t-online|freenet|posteo|proton|protonmail|pm|aol|mail)\.[a-z.]{2,6}$/i;
const MACHINE_MAIL = /(?:^|\.)noreply\.github\.com$|^(?:github\.com|example\.(?:com|org|net))$|\.(?:png|jpe?g|gif|svg|webp|css|js|vue|ts|json)$/i;
const BOT = /\[bot\]|dependabot|renovate|greenkeeper|snyk-bot|github-actions/i;

const LOCKFILE = /(?:^|\/)(?:package-lock\.json|npm-shrinkwrap\.json|yarn\.lock|pnpm-lock\.yaml|composer\.lock|Gemfile\.lock|Cargo\.lock|poetry\.lock|uv\.lock|go\.sum)$/;
const LICENCE_FILE = /(?:^|\/)(?:licen[cs]e|copying|notice)(?:[.-][a-z0-9.-]+)?$/i;
const MINIFIED = /\.min\.(?:js|css|mjs)$|\.map$/;
const PICTURE = /\.(?:png|jpe?g|gif|webp|avif|bmp|tiff?|heic|svg|ico|mp4|mov|mp3|wav|ttf|otf|woff2?)$/i;
const PACKED = /\.(?:zip|docx|xlsx|pptx|od[tsp]|jar|war|apk|aab|ipa|pdf|t?gz|7z|rar|bz2|xz|zst|dmg|iso)$/i;
const PACKED_START = /^(?:PK\x03\x04|%PDF|\x1f\x8b|7z\xbc\xaf|Rar!)/;
const KEY_FILE = /(?:^|\/)(?:id_(?:rsa|dsa|ecdsa|ed25519)|[^/]+\.(?:p12|pfx|jks|keystore|kdbx|ppk|ovpn|mobileprovision))$/i;
const BUILD_OUTPUT = /(?:^|\/)(?:node_modules|bower_components|dist|build|out|\.next|\.nuxt|target|coverage|__pycache__|\.cache)\//;

export function maskMail(local, domain) {
  return `${local[0]}***@${domain.toLowerCase()}`;
}

export function entropy(s) {
  const n = {};
  for (const c of s) n[c] = (n[c] || 0) + 1;
  return -Object.values(n).reduce((a, k) => a + (k / s.length) * Math.log2(k / s.length), 0);
}

export function ibanIsValid(raw) {
  const s = raw.replace(/ /g, "");
  if (s.length < 15 || s.length > 34) return false;
  let rest = 0;
  for (const c of s.slice(4) + s.slice(0, 4))
    for (const d of String(parseInt(c, 36))) rest = (rest * 10 + Number(d)) % 97;
  return rest === 1;
}

// Calls, sentences, variables, selectors, paths, addresses and package versions stand next to such names all the time.
const VERSION = /^[\^~<>=v ]*\d+(?:\.(?:\d+|x|\*)){1,3}(?:[-+][\w.]+)?$/;
const looksLikeCode = v =>
  VERSION.test(v) ||
  /[()\s;]|^[<{[%]|^\$\{?\w+\}?$|^[#.@][A-Za-z][\w-]*$|^\.{0,2}\/|^(?:this|self|process|window|document|req|res|config|env|os)\.|^https?:\/\//.test(v);

// Tells whether two findings are the same value without keeping the value. The
// key is new for every run, so a mark is worth nothing outside of it.
const runKey = randomBytes(32);
const markOf = value => createHmac("sha256", runKey).update(value).digest("hex").slice(0, 24);

/** One entry per value and file, however many versions of the file hold it. */
export function merge(findings) {
  const seen = new Map();
  for (const { mark, ...f } of findings) {
    const key = [f.kind, f.file, mark].join("\0");
    const first = seen.get(key);
    if (!first) seen.set(key, { ...f, versions: 1 });
    else {
      first.versions++;
      first.today ||= f.today;
    }
  }
  return [...seen.values()];
}

/** Turns a position in a text into a line number without counting from the top each time. */
function lineFinder(text) {
  let starts;
  return index => {
    if (!starts) {
      starts = [0];
      for (let i = text.indexOf("\n"); i >= 0; i = text.indexOf("\n", i + 1)) starts.push(i + 1);
    }
    let lo = 0;
    let hi = starts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (starts[mid] <= index) lo = mid;
      else hi = mid - 1;
    }
    return lo + 1;
  };
}

/** Finds credentials in a text. Returns kinds and line numbers, never the value. */
export function findSecrets(text, file = "") {
  const found = [];
  const taken = [];
  const lineOf = lineFinder(text);
  // One stretch of text is one finding, even when several rules fit. A line can hold many.
  const add = (kind, index, length, sure, value) => {
    if (taken.some(([from, to]) => index < to && from < index + length)) return;
    taken.push([index, index + length]);
    found.push({ kind, line: lineOf(index), sure, mark: markOf(value) });
  };
  for (const [kind, rule] of SECRET_RULES)
    for (const m of text.matchAll(rule)) add(kind, m.index, m[0].length, true, kind === "private key" ? text.slice(m.index, m.index + 400) : m[0]);
  if (LOCKFILE.test(file) || MINIFIED.test(file)) return found;
  for (const m of text.matchAll(URL_LOGIN)) if (!PLACEHOLDER.test(m[1])) add("password inside a web address", m.index, m[0].length, true, m[0]);
  for (const m of text.matchAll(NAMED_VALUE)) {
    const value = m[3];
    if (PLACEHOLDER.test(value) || looksLikeCode(value)) continue;
    if (value.toLowerCase().replace(/[^a-z]/g, "") === m[1].toLowerCase().replace(/[^a-z]/g, "")) continue;
    if (!/\d/.test(value) && entropy(value) < 3.2) continue;
    add(`value named "${m[1].slice(0, 40)}"`, m.index, m[0].length, false, value);
  }
  const others = [XML_VALUE, CONNECTION, AUTH_HEADER];
  if (SETTING_FILE.test(file)) others.push(SETTING_VALUE);
  if (!/\.(?:md|txt|rst|html?)$/i.test(file)) others.push(ENV_VALUE);
  for (const rule of others)
    for (const m of text.matchAll(rule)) if (!PLACEHOLDER.test(m[2]) && !looksLikeCode(m[2])) add(`value named "${m[1].slice(0, 40)}"`, m.index, m[0].length, false, m[2]);
  return found;
}

/** Finds personal data in a text. Lock files, minified code and licences are left out: they name library authors. */
export function findPersonal(text, file = "") {
  if (LOCKFILE.test(file) || MINIFIED.test(file) || LICENCE_FILE.test(file)) return [];
  const found = [];
  const lineOf = lineFinder(text);
  const add = (kind, index, value, detail) => found.push({ kind, line: lineOf(index), detail, mark: markOf(value) });
  for (const [kind, rule] of PERSONAL_RULES)
    for (const m of text.matchAll(rule)) {
      if (kind === "private network address" && m[0].split(".").some(n => Number(n) > 255)) continue;
      add(kind, m.index, m[0]);
    }
  for (const m of text.matchAll(IBAN)) if (ibanIsValid(m[0])) add("bank account number (IBAN)", m.index, m[0]);
  for (const m of text.matchAll(EMAIL)) if (!MACHINE_MAIL.test(m[2])) add("e-mail address", m.index, m[0].toLowerCase(), maskMail(m[1], m[2]));
  return found;
}

/** Location, author and camera data stored inside a JPEG or PNG picture. */
export function pictureMetadata(buf) {
  const info = { gps: false, author: false, camera: false };
  if (buf.length > 4 && buf[0] === 0xff && buf[1] === 0xd8) {
    let i = 2;
    while (i + 4 <= buf.length && buf[i] === 0xff && buf[i + 1] !== 0xda) {
      const size = buf.readUInt16BE(i + 2);
      const seg = buf.subarray(i + 4, i + 2 + size);
      if (buf[i + 1] === 0xe1 && seg.toString("latin1", 0, 6) === "Exif\0\0") readTiff(seg.subarray(6), info);
      i += 2 + size;
    }
  } else if (buf.length > 24 && buf.toString("latin1", 1, 4) === "PNG") {
    let i = 8;
    while (i + 12 <= buf.length) {
      const size = buf.readUInt32BE(i);
      const type = buf.toString("latin1", i + 4, i + 8);
      if (type === "eXIf") readTiff(buf.subarray(i + 8, i + 8 + size), info);
      if (type === "tEXt" && /^(?:Author|Copyright)\0/.test(buf.toString("latin1", i + 8, i + 8 + Math.min(size, 20)))) info.author = true;
      i += 12 + size;
    }
  }
  return info;
}

function readTiff(t, info) {
  if (t.length < 8) return;
  const little = t.toString("latin1", 0, 2) === "II";
  const u16 = o => (o + 2 <= t.length ? (little ? t.readUInt16LE(o) : t.readUInt16BE(o)) : 0);
  const u32 = o => (o + 4 <= t.length ? (little ? t.readUInt32LE(o) : t.readUInt32BE(o)) : 0);
  const dir = u32(4);
  for (let k = 0, n = Math.min(u16(dir), 200); k < n; k++) {
    const at = dir + 2 + 12 * k;
    const tag = u16(at);
    if (tag === 0x010f || tag === 0x0110) info.camera = true;
    if (tag === 0x013b || tag === 0x8298) info.author = true;
    if (tag === 0x8825) {
      const g = u32(at + 8);
      for (let j = 0, c = Math.min(u16(g), 50); j < c; j++) if ([2, 4].includes(u16(g + 2 + 12 * j))) info.gps = true;
    }
  }
}

// ------------------------------------------------------------ one repository

const isText = buf => !buf.subarray(0, 8000).includes(0);

/** The text of a file, also when Windows wrote it as UTF-16. Null for binary files. */
export function textOf(buf) {
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) return buf.subarray(2).toString("utf16le");
  if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) return Buffer.from(buf.subarray(2, buf.length - (buf.length % 2))).swap16().toString("utf16le");
  return isText(buf) ? buf.toString("utf8") : null;
}
const short = id => id.slice(0, 7);

export function licenceOf(files, read) {
  const file = files.find(f => LICENCE_FILE.test(f) && !f.includes("/"));
  if (file) {
    const t = read(file);
    if (/Permission is hereby granted, free of charge/.test(t)) return "MIT";
    if (/Apache License\s+Version 2\.0/.test(t)) return "Apache-2.0";
    if (/GNU AFFERO GENERAL PUBLIC LICENSE/i.test(t)) return "AGPL";
    if (/GNU LESSER GENERAL PUBLIC LICENSE/i.test(t)) return "LGPL";
    if (/GNU GENERAL PUBLIC LICENSE/i.test(t)) return "GPL";
    if (/Redistribution and use in source and binary forms/.test(t)) return "BSD";
    if (/Mozilla Public License/i.test(t)) return "MPL";
    return `own text (${file})`;
  }
  if (files.includes("package.json")) {
    try {
      const p = JSON.parse(read("package.json"));
      if (typeof p.license === "string") return `${p.license}, only named in package.json`;
    } catch { /* reported as no licence */ }
  }
  return "none";
}

export function readmeState(files, read) {
  const file = files.find(f => /^readme(?:\.[a-z]+)?$/i.test(f));
  if (!file) return "no README";
  const t = read(file);
  if (/^(?:<{7} |={7}$|>{7} )/m.test(t)) return "README has merge conflict marks";
  if (/Compiles and hot-reloads for development|This project was generated with \[Angular CLI\]|Getting Started with Create React App|This template should help get you started/i.test(t))
    return "README is the untouched template";
  if (t.replace(/[#\s]/g, "").length < 60) return "README is nearly empty";
  return "README written";
}

const STACKS = [
  ["@angular/core", "Angular"], ["next", "Next.js"], ["nuxt", "Nuxt"], ["vue", "Vue"], ["svelte", "Svelte"],
  ["react-native", "React Native"], ["react", "React"], ["express", "Express"]
];

const LANGUAGES = [
  [/\.py$/, "Python"], [/\.ipynb$/, "notebooks"], [/\.(?:ba|z)?sh$/, "shell scripts"], [/\.[cm]?tsx?$/, "TypeScript"], [/\.[cm]?jsx?$/, "JavaScript"],
  [/\.java$/, "Java"], [/\.kt$/, "Kotlin"], [/\.swift$/, "Swift"], [/\.(?:c|cc|cpp|h|hpp)$/, "C or C++"], [/\.cs$/, "C#"], [/\.go$/, "Go"], [/\.rs$/, "Rust"],
  [/\.rb$/, "Ruby"], [/\.php$/, "PHP"], [/\.tf$/, "Terraform"], [/\.html?$/, "web page"]
];

export function stackOf(files, read) {
  const found = new Set();
  for (const f of files.filter(f => /(?:^|\/)package\.json$/.test(f) && !BUILD_OUTPUT.test(f))) {
    try {
      const p = JSON.parse(read(f));
      const deps = { ...p.dependencies, ...p.devDependencies };
      const hit = STACKS.find(([d]) => deps[d]);
      found.add(hit ? `${hit[1]} ${deps[hit[0]].replace(/^[^\d]*/, "").split(".")[0]}` : "Node.js");
    } catch { found.add("Node.js (package.json is broken)"); }
  }
  if (files.some(f => /(?:^|\/)(?:pyproject\.toml|requirements[^/]*\.txt|setup\.py)$/.test(f))) found.add("Python");
  if (files.some(f => /(?:^|\/)go\.mod$/.test(f))) found.add("Go");
  if (files.some(f => /(?:^|\/)Cargo\.toml$/.test(f))) found.add("Rust");
  if (files.some(f => /(?:^|\/)(?:pom\.xml|build\.gradle(?:\.kts)?)$/.test(f))) found.add("Java");
  if (!found.size)
    for (const [ending, name] of LANGUAGES) if (files.some(f => ending.test(f) && !BUILD_OUTPUT.test(f))) found.add(name);
  return [...found].join(", ") || (files.some(f => /\.(?:md|txt|rst|tex|adoc)$/i.test(f)) ? "text only" : "no code");
}

function npmFolders(files) {
  return files
    .filter(f => /(?:^|\/)package\.json$/.test(f) && !BUILD_OUTPUT.test(f))
    .map(f => ({ dir: path.posix.dirname(f), lock: files.includes(path.posix.join(path.posix.dirname(f), "package-lock.json")) }));
}

/** Asks the npm registry which locked packages have published holes. Runs no code of the repository. */
export function npmAudit(manifest, lock, run = spawnSync) {
  const dir = mkdtempSync(path.join(tmpdir(), "repo-check-audit-"));
  try {
    writeFileSync(path.join(dir, "package.json"), manifest);
    writeFileSync(path.join(dir, "package-lock.json"), lock);
    const r = run("npm", ["audit", "--package-lock-only", "--json"], { cwd: dir, encoding: "utf8", timeout: 120000, maxBuffer: 256 * 1024 * 1024 });
    const v = JSON.parse(r.stdout).metadata.vulnerabilities;
    return { critical: v.critical, high: v.high, moderate: v.moderate, low: v.low, total: v.total };
  } catch {
    return null;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Installs and builds each npm project in a throwaway copy. This runs the repository's own code. */
export function tryBuilds(repo, folders, read, run = spawnSync) {
  const dir = mkdtempSync(path.join(tmpdir(), "repo-check-build-"));
  try {
    git(repo, ["clone", "-q", "--no-hardlinks", path.resolve(repo), path.join(dir, "copy")]);
    return folders.map(({ dir: folder, lock }) => {
      const cwd = path.join(dir, "copy", folder);
      let scripts = {};
      try { scripts = JSON.parse(read(path.posix.join(folder, "package.json"))).scripts || {}; } catch { /* no build script */ }
      if (!scripts.build) return { folder, result: "no build script" };
      const opt = { cwd, encoding: "utf8", timeout: 600000, maxBuffer: 256 * 1024 * 1024, env: { ...process.env, CI: "1" } };
      const install = run("npm", [lock ? "ci" : "install", "--no-audit", "--no-fund"], opt);
      if (install.status !== 0) return { folder, result: "install fails" };
      const first = run("npm", ["run", "build"], opt);
      if (first.status === 0) return { folder, result: "builds" };
      if (!/ERR_OSSL_EVP_UNSUPPORTED/.test(`${first.stdout}${first.stderr}`)) return { folder, result: "build fails" };
      const again = run("npm", ["run", "build"], { ...opt, env: { ...opt.env, NODE_OPTIONS: "--openssl-legacy-provider" } });
      return { folder, result: again.status === 0 ? "builds only with the old OpenSSL switch" : "build fails" };
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Checks one local clone (normal or bare) and returns plain data. */
export function checkRepo(folder, { name, audit = true, build = false, now = new Date() } = {}) {
  const repo = repoRoot(folder);
  if (!repo) {
    const why = spawnSync("git", ["-C", folder, "rev-parse"], { encoding: "utf8" }).stderr || "";
    const error = /dubious ownership/.test(why) ? "git will not open it: it belongs to another user" : "not a git repository";
    return { name: name || path.basename(path.resolve(folder)), error };
  }
  name ||= path.basename(repo).replace(/\.git$/, "") || path.basename(path.dirname(repo));
  if (ask(repo, "rev-parse", "--verify", "-q", "HEAD") === null) {
    const other = ask(repo, "for-each-ref", "--count=1", "--format=%(refname)");
    return other ? { name, error: "its default branch has no commits, but other branches do" } : { name, empty: true };
  }
  // Ordinary files only: links to other repositories and symbolic links have no text of their own.
  const today = new Map();
  for (const l of git(repo, ["ls-tree", "-r", "-z", "HEAD"]).split("\0").filter(Boolean)) {
    const tab = l.indexOf("\t");
    if (l.startsWith("100")) today.set(l.slice(tab + 1), l.slice(0, tab).split(" ")[2]);
  }
  const files = [...today.keys()];
  const cache = new Map();
  const read = f => {
    if (!cache.has(f)) cache.set(f, git(repo, ["show", `HEAD:${f}`]));
    return cache.get(f);
  };

  const namesToday = new Map();
  for (const [file, id] of today) namesToday.set(id, [...(namesToday.get(id) || []), file]);

  const secrets = [];
  const personal = [];
  const pictures = [];
  const packed = new Set();
  const blobs = historyBlobs(repo);
  const notRead = readBlobs(repo, blobs.values(), (blob, buf) => {
    const file = [...blob.paths][0];
    const place = { file, commit: short(blob.commit), today: [...blob.paths].some(p => today.get(p) === blob.id) };
    if (PICTURE.test(file) && !/\.svg$/i.test(file)) {
      pictures.push({ ...place, ...pictureMetadata(buf) });
      return;
    }
    const words = textOf(buf);
    const text = words ?? buf.toString("latin1"); // keys can be read in programs too
    if (PACKED.test(file) || PACKED_START.test(buf.toString("latin1", 0, 4))) packed.add(file);
    for (const f of namesToday.get(blob.id) || []) cache.set(f, text);
    const keys = findSecrets(text, file);
    if (KEY_FILE.test(file) && !keys.length) keys.push({ kind: "key store, going by its name", line: 1, sure: false, mark: blob.id });
    for (const f of keys) secrets.push({ ...place, ...f });
    if (words !== null) for (const f of findPersonal(words, file)) personal.push({ ...place, ...f });
  });

  // Pull requests of other people are searched for keys, but they say nothing about the owner's work.
  const own = new Set(git(repo, ["rev-list", "--exclude=refs/pull/*", "--all"]).split("\n"));
  const people = new Map();
  let lastWork = null;
  let byPeople = 0;
  const log = git(repo, ["log", "--all", "--format=%H%x00%aI%x00%an%x00%ae%x00%cn%x00%ce%x00%B%x01"]).split("\x01");
  for (const entry of log) {
    const [id, date, an, ae, cn, ce, body] = entry.replace(/^\n/, "").split("\0");
    if (!body && body !== "") continue;
    const bot = !own.has(id) || BOT.test(an) || BOT.test(ae);
    if (!bot) byPeople++;
    if (!bot && (!lastWork || new Date(date) > new Date(lastWork))) lastWork = date;
    const helpers = [...body.matchAll(/^(?:Signed-off-by|Co-authored-by):\s*(.*?)\s*<([^>\s]+@[^>\s]+)>\s*$/gim)].map(m => [m[1], m[2]]);
    for (const [who, mail] of [[an, ae], [cn, ce], ...helpers]) {
      const [local, domain] = [mail.slice(0, mail.lastIndexOf("@")), mail.slice(mail.lastIndexOf("@") + 1)];
      if (!own.has(id) || !local || BOT.test(who) || MACHINE_MAIL.test(domain)) continue;
      const key = mail.toLowerCase();
      const p = people.get(key) || { mail: maskMail(local, domain), work: !FREE_MAIL.test(domain), commits: new Set() };
      p.commits.add(short(id));
      people.set(key, p);
    }
    for (const f of findSecrets(body)) secrets.push({ file: "(commit message)", commit: short(id), today: true, ...f });
    for (const f of findPersonal(body.replace(/^(?:Signed-off-by|Co-authored-by):.*$/gim, "")))
      personal.push({ file: "(commit message)", commit: short(id), today: true, ...f });
  }

  for (const entry of git(repo, ["for-each-ref", "--format=%(objecttype)%00%(objectname)%00%(contents)%01", "refs/tags"]).split("\x01")) {
    const [type, id, text] = entry.replace(/^\n/, "").split("\0");
    if (type === "tag") for (const f of findSecrets(text)) secrets.push({ file: "(tag message)", commit: short(id), today: true, ...f });
  }

  const folders = npmFolders(files);
  const holes = folders.filter(f => f.lock).map(f => ({
    folder: f.dir,
    counts: audit ? npmAudit(read(path.posix.join(f.dir, "package.json")), read(path.posix.join(f.dir, "package-lock.json"))) : null
  }));
  const conflict = files.filter(f => !PICTURE.test(f) && !LOCKFILE.test(f)).filter(f => {
    const t = read(f);
    return /^<{7} /m.test(t) && /^>{7} /m.test(t);
  });
  const copies = files.filter(f => /\.(?:js|css)$/.test(f) && !BUILD_OUTPUT.test(f) && /^\s*\/\*!?[\s\S]{0,400}?\bv\d+\.\d+/.test(read(f).slice(0, 600)));

  // What somebody wrote, without licences, lock files, settings and pictures.
  const written = files
    .filter(f => ![LOCKFILE, LICENCE_FILE, MINIFIED, PICTURE, BUILD_OUTPUT, /(?:^|\/)\.[^/]+$/].some(rule => rule.test(f)))
    .reduce((sum, f) => sum + read(f).trim().length, 0);

  const result = {
    name,
    written,
    what: stackOf(files, read),
    files: files.length,
    commits: { all: log.length - 1, people: byPeople },
    lastWork: lastWork && lastWork.slice(0, 10),
    versions: blobs.size,
    cutOff: ask(repo, "rev-parse", "--is-shallow-repository") === "true",
    notRead: [...new Set(notRead.map(b => [...b.paths][0]))],
    packed: [...packed],
    secrets: merge(secrets),
    personal: merge(personal),
    people: [...people.values()].map(p => ({ ...p, commits: [...p.commits] })),
    holes,
    noLock: folders.filter(f => !f.lock).map(f => f.dir),
    builds: build ? tryBuilds(repo, folders, read) : null,
    licence: licenceOf(files, read),
    readme: readmeState(files, read),
    pictures: pictures.filter(p => p.today && !/favicon/i.test(p.file)),
    picturesWithPlace: pictures.filter(p => p.gps),
    copies,
    conflict,
    buildOutput: files.filter(f => BUILD_OUTPUT.test(f)),
    ignoreFile: files.some(f => /(?:^|\/)\.gitignore$/.test(f))
  };
  result.hint = hintFor(result, now);
  return result;
}

/** A first guess from simple counts. A person decides. */
export function hintFor(r, now = new Date()) {
  if (r.secrets.some(s => s.sure)) return "replace the key first, then clean up";
  if (r.cutOff) return "get the full history first (git fetch --unshallow)";
  const years = r.lastWork ? (now - new Date(r.lastWork)) / 31557600000 : 99;
  if (r.written < 500) return "delete: almost nothing in it";
  if (r.readme !== "README written" && r.commits.people <= 10 && years > 2) return "delete or make private: looks abandoned";
  if (years > 2) return "archive, or polish and keep";
  return "keep";
}

// --------------------------------------------------------------------- output

const plural = (n, one, many = one + "s") => `${n} ${n === 1 ? one : many}`;
const uniq = a => [...new Set(a)];

export function rowFor(r) {
  if (r.error) return [r.name, "not checked", r.error, "", "", "", "", ""];
  if (r.empty) return [r.name, "empty repository", "", "", "", "", "", "delete: nothing in it"];
  const sure = r.secrets.filter(s => s.sure).length;
  const maybe = r.secrets.length - sure;
  const keys = [
    [sure && plural(sure, "key or password", "keys or passwords"), maybe && `${maybe} to look at`].filter(Boolean).join(", ") || "none found",
    r.cutOff && "but the history is cut off",
    r.notRead.length && `${plural(r.notRead.length, "file")} too large to read`,
    r.packed.length && `${plural(r.packed.length, "packed file")} not looked into`
  ].filter(Boolean).join("; ");
  const work = r.people.filter(p => p.work);
  const personal = [
    work.length && plural(work.length, "work or other address", "work or other addresses") + ` in ${plural(uniq(work.flatMap(p => p.commits)).length, "commit")}`,
    r.people.length - work.length && plural(r.people.length - work.length, "private address", "private addresses") + " in commits",
    ...uniq(r.personal.map(p => p.kind)).map(k => `${k} (${r.personal.filter(p => p.kind === k).length})`),
    r.picturesWithPlace.length && plural(r.picturesWithPlace.length, "picture") + " with a location"
  ].filter(Boolean).join("; ") || "none found";
  const known = r.holes.filter(h => h.counts);
  const sum = k => known.reduce((a, h) => a + h.counts[k], 0);
  const holes = [
    known.length && `${sum("total")} (${sum("critical")} critical, ${sum("high")} high)` + (known.length > 1 ? ` in ${known.length} projects` : ""),
    r.holes.length > known.length && "not checked",
    r.noLock.length && "no lock file" + (r.noLock.length > 1 ? ` in ${r.noLock.length} folders` : "")
  ].filter(Boolean).join("; ") || "no packages";
  const builds = r.builds ? uniq(r.builds.map(b => b.result)).map(k => (r.builds.length > 1 ? `${r.builds.filter(b => b.result === k).length}x ` : "") + k).join(", ") || "nothing to build" : "not tried";
  const looks = [
    r.readme,
    `licence: ${r.licence}`,
    r.pictures.length && `${plural(r.pictures.length, "picture")}: check the rights`,
    r.copies.length && `${plural(r.copies.length, "copied library file")}`,
    r.conflict.length && r.readme.indexOf("conflict") < 0 && "merge conflict marks",
    r.buildOutput.length && "build output committed",
    !r.ignoreFile && "no ignore file"
  ].filter(Boolean).join("; ");
  return [r.name, `${r.what}, ${plural(r.files, "file")}`, keys, personal, holes, builds, looks, `${r.lastWork || "never"}; ${r.hint}`];
}

export const HEAD = ["Repo", "What it is", "Keys", "Personal data", "Known holes", "Build", "First look", "Last work; hint"];

/** Writes a table piece by piece: the head first, then every row as soon as it is known. */
export function markdownWriter() {
  const line = r => `| ${r.map(c => String(c).replace(/\|/g, "\\|").replace(/\n/g, " ")).join(" | ")} |`;
  return { head: () => `${line(HEAD)}\n${line(HEAD.map(() => "---"))}`, row: line };
}

export function tableWriter(width = 150) {
  const max = [16, 14, 12, 24, 20, 12, 30, 20];
  const scale = Math.max(1, (width - 3 * (max.length - 1)) / max.reduce((a, b) => a + b));
  const cols = max.map(m => Math.floor(m * scale));
  const wrap = (s, w) => {
    const lines = [""];
    for (let word of String(s).split(" ")) {
      while (word.length > w) {
        if (lines.at(-1)) lines.push("");
        lines[lines.length - 1] = word.slice(0, w);
        word = word.slice(w);
        lines.push("");
      }
      if ((lines.at(-1) + " " + word).trim().length > w) lines.push(word);
      else lines[lines.length - 1] = (lines.at(-1) + " " + word).trim();
    }
    return lines;
  };
  const print = r => {
    const cells = r.map((c, i) => wrap(c, cols[i]));
    return Array.from({ length: Math.max(...cells.map(c => c.length)) }, (_, k) =>
      cells.map((c, i) => (c[k] || "").padEnd(cols[i])).join(" | ").trimEnd()).join("\n");
  };
  const rule = cols.map(c => "-".repeat(c)).join("-+-");
  return { head: () => `${print(HEAD)}\n${rule}`, row: r => `${print(r)}\n${rule}` };
}

/** The places behind the counts, so that each one can be looked up. */
export function details(results) {
  const out = [];
  for (const r of results) {
    if (r.error || r.empty) continue;
    const lines = [];
    const where = f => `${f.file}, line ${f.line}, commit ${f.commit}${f.versions > 1 ? ` and ${plural(f.versions - 1, "later version")}` : ""}${f.today ? "" : ", only in the history"}`;
    for (const s of r.secrets) lines.push(`${s.sure ? "KEY" : "look"}  ${s.kind}: ${where(s)}`);
    for (const p of r.personal) lines.push(`data  ${p.kind}${p.detail ? ` ${p.detail}` : ""}: ${where(p)}`);
    for (const p of r.people) lines.push(`mail  ${p.mail} in ${plural(p.commits.length, "commit")}: ${p.commits.slice(0, 5).join(" ")}${p.commits.length > 5 ? " ..." : ""}`);
    for (const p of r.pictures) lines.push(`image ${p.file}${p.gps ? ", holds a location" : ""}${p.author ? ", names an author" : ""}${p.camera ? ", names a camera" : ""}`);
    for (const c of r.copies) lines.push(`copy  ${c}`);
    for (const b of r.builds || []) lines.push(`build ${b.folder}: ${b.result}`);
    for (const h of r.holes) lines.push(`holes ${h.folder}: ${h.counts ? Object.entries(h.counts).map(([k, v]) => `${k} ${v}`).join(", ") : "not checked"}`);
    for (const f of r.notRead) lines.push(`skip  ${f}: larger than ${MAX_BLOB / 1048576} MB, not read`);
    for (const f of r.packed) lines.push(`skip  ${f}: packed or PDF, look into it by hand`);
    out.push(`${r.name}: ${plural(r.commits.all, "commit")} and ${plural(r.versions, "file version")} read`, ...lines.map(l => "  " + l), "");
  }
  return out.join("\n");
}

// ---------------------------------------------------------------- command line

const HELP = `Usage: node tools/repo-check.mjs [options] <repo> [<repo> ...]

<repo> is a folder with a clone, a git address, or owner/name on GitHub.

  --list <file>     read more repos from a file, one per line, # starts a comment
  --build           also install and build every npm project in a throwaway copy;
                    this runs the code of the repository, so use it on your own only
  --no-audit        do not ask the npm registry about known holes
  --format <kind>   table (default), markdown or json
  --brief           print only the table, not the places behind it
  --strict          end with exit code 1 when a key or password is found, and
                    with 3 when the history is cut off (shallow clone)
  --help            show this text

If a key turns up: replace it at the provider first, then remove it from the
history. Removing it does not help on its own, because copies may exist.`;

export function parseArgs(argv) {
  const o = { repos: [], audit: true, build: false, format: "table", brief: false, strict: false, help: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--help" || a === "-h") o.help = true;
    else if (a === "--build") o.build = true;
    else if (a === "--no-audit") o.audit = false;
    else if (a === "--brief") o.brief = true;
    else if (a === "--strict") o.strict = true;
    else if (a === "--format" || a === "--list") {
      const v = argv[++i];
      if (v === undefined) throw new Error(`${a} needs a value`);
      if (a === "--list") o.repos.push(...readFileSync(v, "utf8").split(/\r?\n/).map(l => l.replace(/\s*#.*$/, "").trim()).filter(Boolean));
      else if (["table", "markdown", "json"].includes(v)) o.format = v;
      else throw new Error(`unknown format: ${v}`);
    } else if (a.startsWith("-")) throw new Error(`unknown option: ${a}`);
    else o.repos.push(a);
  }
  return o;
}

export function addressOf(repo) {
  if (/^[A-Za-z0-9][A-Za-z0-9-]*\/[A-Za-z0-9._-]+$/.test(repo)) return `https://github.com/${repo}.git`;
  if (/^(?:https?|ssh|git|file):\/\/|^[\w.-]+@[\w.-]+:/.test(repo)) return repo;
  return null;
}

/** Checks one repository after the other and hands over each result at once. */
export function checkAll(repos, options = {}, onResult = () => {}) {
  const check = repo => {
    let temp;
    try {
      if (existsSync(repo)) return checkRepo(repo, options);
      const url = addressOf(repo);
      const name = repo.replace(/\/+$/, "").replace(/\.git$/, "").split(/[/:]/).at(-1);
      if (!url) return { name: repo, error: "no such folder or repository" };
      temp = mkdtempSync(path.join(tmpdir(), "repo-check-"));
      const dir = path.join(temp, "clone.git");
      mkdirSync(dir);
      const r = spawnSync("git", ["clone", "--mirror", "--quiet", "--", url, dir], { encoding: "utf8", env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } });
      if (r.status !== 0) return { name, error: "could not be cloned" };
      return checkRepo(dir, { ...options, name });
    } catch (e) {
      return { name: path.basename(repo), error: e.message };
    } finally {
      if (temp) rmSync(temp, { recursive: true, force: true });
    }
  };
  return repos.map(repo => {
    const result = check(repo);
    onResult(result);
    return result;
  });
}

export function main(argv, print = s => process.stdout.write(s + "\n")) {
  let o;
  try {
    o = parseArgs(argv);
  } catch (e) {
    print(`${e.message}\n\n${HELP}`);
    return 2;
  }
  if (o.help || !o.repos.length) {
    print(HELP);
    return o.help ? 0 : 2;
  }
  const writer = o.format === "json" ? null : o.format === "markdown" ? markdownWriter() : tableWriter(process.stdout.columns || 150);
  if (writer) print(writer.head());
  const results = checkAll(o.repos, { audit: o.audit, build: o.build }, r => writer && print(writer.row(rowFor(r))));
  if (!writer) print(JSON.stringify(results, null, 2));
  else if (!o.brief) print("\n" + details(results));
  if (results.some(r => r.error || (o.strict && r.cutOff))) return 3;
  return o.strict && results.some(r => r.secrets?.some(s => s.sure)) ? 1 : 0;
}

if (process.argv[1] && existsSync(process.argv[1]) && fileURLToPath(import.meta.url) === realpathSync(process.argv[1])) process.exitCode = main(process.argv.slice(2));
