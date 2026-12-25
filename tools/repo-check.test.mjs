// Run with: npm test   (or: node --test "tools/*.test.mjs")
//
// Every fake key, address and account number below is put together while the
// test runs. That way this file never contains anything that looks like a real
// one, neither for this tool nor for the scanner of the hosting site.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  addressOf, checkAll, checkRepo, details, findPersonal, findSecrets, HEAD, hintFor, historyBlobs, ibanIsValid,
  licenceOf, main, markdownWriter, npmAudit, parseArgs, pictureMetadata, readBlobs, readmeState, rowFor, stackOf, tableWriter, tryBuilds
} from "./repo-check.mjs";

const root = mkdtempSync(path.join(tmpdir(), "repo-check-test-"));
after(() => rmSync(root, { recursive: true, force: true }));

// 67 different-looking characters in a fixed order, without writing them down in one piece
const letters = Array.from({ length: 67 }, (_, i) => String.fromCharCode([65, 97, 48][i % 3] + ((i * 7) % (i % 3 === 2 ? 10 : 26)))).join("");
const run = n => letters.repeat(Math.ceil(n / letters.length)).slice(0, n);
const glue = (...parts) => parts.join("");
const mail = (name, domain) => glue(name, "@", domain);

const fake = {
  aws: glue("AK", "IA", "Q7ZT3MNB5XWV2KLP"),
  github: glue("gh", "p_", run(36)),
  slack: glue("xo", "xb-", "123456789012-", run(24)),
  google: glue("AI", "za", run(35)),
  stripe: glue("sk", "_live_", run(24)),
  provider: glue("sk", "-ant-", run(40)),
  npm: glue("npm", "_", run(36)),
  jwt: ["eyJ" + run(20), "eyJ" + run(30), run(40)].join("."),
  pem: glue("-----BEGIN RSA PRIV", "ATE KEY-----")
};

let count = 0;
function makeRepo() {
  const dir = path.join(root, `r${++count}`);
  mkdirSync(dir);
  const env = {
    ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null",
    GIT_AUTHOR_NAME: "Ann", GIT_AUTHOR_EMAIL: mail("ann.author", "gmail.com"), GIT_COMMITTER_NAME: "Ann", GIT_COMMITTER_EMAIL: mail("ann.author", "gmail.com")
  };
  const git = (args, more = {}) => execFileSync("git", ["-C", dir, ...args], { env: { ...env, ...more }, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  git(["init", "-q", "-b", "main"]);
  const write = (file, text) => {
    mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    writeFileSync(path.join(dir, file), text);
  };
  const commit = (message, { date = "2020-01-02T03:04:05Z", ...more } = {}) => {
    git(["add", "-A"]);
    git(["commit", "-q", "--allow-empty", "-m", message], { GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date, ...more });
    return git(["rev-parse", "--short=7", "HEAD"]).trim();
  };
  return { dir, git, write, commit };
}
const check = (dir, more) => checkRepo(dir, { audit: false, ...more });
const written = (writer, rows) => [writer.head(), ...rows.map(writer.row)].join("\n");
const everything = results => [
  written(tableWriter(), results.map(rowFor)), written(markdownWriter(), results.map(rowFor)), details(results), JSON.stringify(results)
].join("\n");

// ---------------------------------------------------------------- the history

test("a key that was deleted later is still found, with file, line and first commit", () => {
  const r = makeRepo();
  r.write("config.js", `// settings\nconst a = 1;\nconst key = "${fake.aws}";\n`);
  const first = r.commit("add settings");
  r.write("config.js", "// settings\n");
  r.commit("clean up");
  const [hit, ...rest] = check(r.dir).secrets.filter(s => s.sure);
  assert.equal(rest.length, 0);
  assert.deepEqual({ ...hit }, { file: "config.js", commit: first, today: false, kind: "AWS access key", line: 3, sure: true, versions: 1 });
});

test("a key counts once however many versions hold it, two keys count twice", () => {
  const r = makeRepo();
  const other = glue("AK", "IA", "Z2YX3WV4UT5SR6QP");
  const host = glue("10.", "1.2.3");
  for (let i = 0; i < 4; i++) {
    r.write("k.txt", `${fake.aws}\nserver ${host}\n${"more\n".repeat(i)}`);
    r.commit(`version ${i}`);
  }
  r.write("k.txt", `${other}\n`);
  r.commit("another");
  const result = check(r.dir);
  assert.deepEqual(result.secrets.map(s => [s.versions, s.today]), [[4, false], [1, true]]);
  assert.match(rowFor(result).join("|"), /\|2 keys or passwords\|.*private network address \(1\)/);
  assert.match(details([result]), /and 3 later versions, only in the history/);
  assert.ok(!JSON.stringify(result).includes("mark"), "the comparison mark stays inside");
});

test("pull requests of others are searched for keys but are not the owner's work", () => {
  const r = makeRepo();
  r.commit("mine", { date: "2019-10-31T12:00:00Z" });
  r.git(["switch", "-q", "-c", "theirs"]);
  r.write("x.txt", fake.github);
  const by = { GIT_AUTHOR_NAME: "Eve", GIT_AUTHOR_EMAIL: mail("eve", "elsewhere.com"), GIT_COMMITTER_NAME: "Eve", GIT_COMMITTER_EMAIL: mail("eve", "elsewhere.com") };
  r.commit("theirs", { date: "2025-01-01T12:00:00Z", ...by });
  r.git(["update-ref", "refs/pull/1/head", "HEAD"]);
  r.git(["switch", "-q", "main"]);
  r.git(["branch", "-q", "-D", "theirs"]);
  const result = check(r.dir);
  assert.deepEqual(result.secrets.map(s => s.kind), ["GitHub token"]);
  assert.equal(result.lastWork, "2019-10-31");
  assert.deepEqual(result.people.map(p => p.mail), [mail("a***", "gmail.com")]);
  assert.deepEqual(result.commits, { all: 2, people: 1 });
});

test("no output format ever shows the value that was found", () => {
  const r = makeRepo();
  const password = glue("Tr0ub4dor", "&3-horse");
  const all = [...Object.values(fake), password];
  r.write("all.txt", Object.values(fake).join("\n"));
  r.write("app.js", `const password = "${password}";\nconst db = "postgres://admin:${password}@db.example.net/x";\n`);
  r.commit(`oops ${fake.github}`);
  const result = check(r.dir);
  assert.ok(result.secrets.length >= all.length);
  const out = everything([result]);
  for (const value of all) assert.ok(!out.includes(value), "a value was printed");
  assert.ok(!out.includes(mail("ann.author", "gmail.com")), "a full address was printed");
  assert.ok(out.includes(mail("a***", "gmail.com")));
});

test("keys on another branch, in a merge itself and in a commit message are found", () => {
  const r = makeRepo();
  r.write("a.txt", "one\n");
  r.commit("start");
  r.git(["switch", "-q", "-c", "side"]);
  r.write("side.txt", fake.slack);
  r.commit("side work");
  r.git(["switch", "-q", "main"]);
  r.write("b.txt", "two\n");
  r.commit("main work");
  r.git(["merge", "-q", "--no-commit", "--no-ff", "side"]);
  r.write("only-in-merge.txt", fake.stripe);
  r.commit("merge side");
  r.git(["switch", "-q", "-c", "never-merged"]);
  r.write("x.txt", fake.github);
  r.commit(`token was ${fake.npm}`);
  r.git(["switch", "-q", "main"]);
  const kinds = check(r.dir).secrets.map(s => `${s.kind} in ${s.file}`).sort();
  assert.deepEqual(kinds, ["GitHub token in x.txt", "Slack token in side.txt", "Stripe key in only-in-merge.txt", "npm token in (commit message)"]);
});

test("every file version in the object store is read, also with odd file names", () => {
  const r = makeRepo();
  r.write("mit Leerzeichen/größe ü.txt", fake.google);
  r.write("tab\tand\nnewline.txt", fake.jwt);
  r.commit("odd names");
  r.write("mit Leerzeichen/größe ü.txt", "gone");
  r.commit("next");
  const stored = r.git(["cat-file", "--batch-all-objects", "--batch-check"]).split("\n").filter(l => l.includes(" blob ")).length;
  assert.equal(historyBlobs(r.dir).size, stored);
  assert.deepEqual(check(r.dir).secrets.map(s => s.file).sort(), ["mit Leerzeichen/größe ü.txt", "tab\tand\nnewline.txt"]);
});

test("a file that is too large is reported as not read instead of passing silently", () => {
  const r = makeRepo();
  r.write("big.txt", "x".repeat(5000) + fake.aws);
  r.write("small.txt", "ok");
  r.commit("files");
  const seen = [];
  const skipped = readBlobs(r.dir, historyBlobs(r.dir).values(), b => seen.push([...b.paths][0]), 1000);
  assert.deepEqual(seen, ["small.txt"]);
  assert.deepEqual(skipped.map(b => [...b.paths][0]), ["big.txt"]);
});

test("a shallow clone is called cut off and does not pass --strict", () => {
  const r = makeRepo();
  r.write("k.txt", fake.aws);
  r.commit("key");
  r.write("k.txt", "gone");
  r.commit("clean");
  const dir = path.join(root, "shallow");
  execFileSync("git", ["clone", "-q", "--depth", "1", `file://${r.dir}`, dir], { stdio: "ignore" });
  const result = check(dir);
  assert.equal(result.secrets.length, 0);
  assert.match(rowFor(result).join("|"), /none found; but the history is cut off/);
  assert.match(result.hint, /full history first/);
  assert.equal(main([dir, "--no-audit"], () => {}), 0);
  assert.equal(main([dir, "--no-audit", "--strict"], () => {}), 3);
});

test("a folder that is no repository is never called empty", () => {
  const dir = path.join(root, "plain");
  mkdirSync(dir);
  writeFileSync(path.join(dir, "thesis.txt"), "years of work");
  assert.deepEqual(check(dir), { name: "plain", error: "not a git repository" });
});

test("a folder inside a repository stands for the whole repository", () => {
  const r = makeRepo();
  r.write("top.txt", fake.aws);
  r.write("inner/x.txt", "x");
  r.commit("both");
  assert.equal(check(path.join(r.dir, ".git")).secrets.length, 1);
  const result = check(path.join(r.dir, "inner"));
  assert.equal(result.name, path.basename(r.dir));
  assert.equal(result.secrets.length, 1);
});

test("links to other repositories and symbolic links do not stop the check", () => {
  const r = makeRepo();
  r.write("a.txt", "a");
  r.commit("start");
  symlinkSync("a.txt", path.join(r.dir, "link"));
  r.git(["add", "link"]);
  r.git(["update-index", "--add", "--cacheinfo", `160000,${"1".repeat(40)},lib`]);
  r.git(["commit", "-q", "-m", "links"]);
  assert.equal(check(r.dir).files, 1);
});

test("a key in the message of a tag is found", () => {
  const r = makeRepo();
  r.commit("start");
  r.git(["tag", "-a", "v1", "-m", `release ${fake.npm}`]);
  assert.deepEqual(check(r.dir).secrets.map(s => [s.kind, s.file]), [["npm token", "(tag message)"]]);
});

test("a default branch without commits is not mistaken for an empty repository", () => {
  const r = makeRepo();
  r.commit("start");
  r.git(["symbolic-ref", "HEAD", "refs/heads/other"]);
  assert.match(check(r.dir).error, /other branches do/);
  assert.equal(check(makeRepo().dir).empty, true);
});

// ------------------------------------------------------------------ the rules

test("each key format is recognised on its own", () => {
  const kinds = Object.fromEntries(Object.entries(fake).map(([k, v]) => [k, findSecrets(`x = ${v}\n`).filter(f => f.sure).map(f => f.kind).join()]));
  assert.deepEqual(kinds, {
    aws: "AWS access key", github: "GitHub token", slack: "Slack token", google: "Google API key", stripe: "Stripe key",
    provider: "AI provider key", npm: "npm token", jwt: "signed token (JWT)", pem: "private key"
  });
});

test("named values are a hint, placeholders and program code are not", () => {
  const real = glue("k9$", "Lm2#vQ8x");
  assert.deepEqual(findSecrets(`dbPassword: "${real}"`).map(f => [f.kind, f.sure]), [['value named "dbPassword"', false]]);
  assert.equal(findSecrets(`export API_KEY=${run(24)}\n`, "run.sh").length, 1);
  const [pass, key, secret, token] = [glue("pass", "word"), glue("api", "_key"), glue("sec", "ret"), glue("to", "ken")];
  for (const harmless of [
    `${pass}: "changeme"`, `${key} = "your-api-key-here"`, `${token}: "$\{TOKEN}"`, `${secret} = "<paste it here>"`, `${pass}: "${pass}"`,
    `${token} = "process.env.TOKEN"`, `${key}: "xxxxxxxxxxxx"`, `const ${token} = getToken("session")`, `${token}Url: "https://example.com/${token}"`,
    `${pass}: "example-${pass}-1"`, "key = value", `label.${pass} = "Your ${pass} please"`, `https://user:${pass}@example.com/`
  ]) assert.deepEqual(findSecrets(harmless), [], harmless);
});

test("every key on a line is reported, and one value is not reported by two rules", () => {
  const value = glue("k9", "Lm2vQ8x");
  const one = JSON.stringify({ a: fake.aws, b: fake.github, [glue("pass", "word")]: value });
  assert.deepEqual(findSecrets(one).map(f => f.sure), [true, true, false]);
  assert.deepEqual(findSecrets(`${glue("api", "_key")} = "${fake.google}"`).map(f => f.kind), ["Google API key"]);
});

test("a password may start with a symbol, a selector or path is not one", () => {
  const pass = glue("pass", "word");
  assert.equal(findSecrets(`${pass} = "${glue("!Pa", "ss-9x7Q")}"`).length, 1);
  assert.equal(findSecrets(`${pass} = "${glue("$ec", "ret-9x7Q!")}"`).length, 1);
  for (const text of [`"jsonweb${glue("to", "ken")}": "^9.0.2"`, `"pbkdf2-${pass}": ">=1.2.1-beta.3"`, `${pass} = "#${pass}-field"`, `${pass} = "$DB_PASS1"`, `token = "/api/v1/token"`, `token = "../token.js"`, `${pass} = "{0}-{1}-{2}"`])
    assert.deepEqual(findSecrets(text), [], text);
});

test("UTF-16 files are read, key stores are named, packed files are called unread", () => {
  const r = makeRepo();
  const wide = Buffer.from(`key ${fake.aws}\r\nserver ${glue("10.", "1.2.3")}\r\n`, "utf16le");
  r.write("little.txt", Buffer.concat([Buffer.from([0xff, 0xfe]), wide]));
  r.write("big.txt", Buffer.concat([Buffer.from([0xfe, 0xff]), Buffer.from(`k ${fake.npm} `, "utf16le").swap16()]));
  r.write("release.p12", Buffer.from([0x30, 0x82, 0, 1]));
  r.write("backup.zip", Buffer.from("PK\x03\x04...", "latin1"));
  r.write("report", Buffer.from("%PDF-1.7", "latin1"));
  r.commit("files");
  const result = check(r.dir);
  assert.deepEqual(result.secrets.map(s => `${s.file}: ${s.kind}`).sort(), ["big.txt: npm token", "little.txt: AWS access key", "release.p12: key store, going by its name"]);
  assert.deepEqual(result.personal.map(p => p.kind), ["private network address"]);
  assert.deepEqual(result.packed.sort(), ["backup.zip", "report"]);
  assert.match(rowFor(result).join("|"), /2 packed files not looked into/);
});

test("passwords in settings, XML, connection strings and headers are hints too", () => {
  const value = glue("h7Kq", "2vLx9");
  const pass = glue("pass", "word");
  const kinds = (text, file) => findSecrets(text, file).map(f => `${f.kind} ${f.line}`);
  assert.deepEqual(kinds(`db:\n  user: admin\n  ${pass}: ${value}\n`, "app.yml"), [`value named "${pass}" 3`]);
  assert.deepEqual(kinds(`mail.${pass}=${value} # note\n`, "app.properties"), [`value named "mail.${pass}" 1`]);
  assert.deepEqual(kinds(`<s><${pass}>${value}</${pass}></s>`, "s.xml"), [`value named "${pass}" 1`]);
  assert.deepEqual(kinds(`c = "Server=x;User Id=sa;Pwd=${value};"`, "conn.cs"), ['value named "Pwd" 1']);
  assert.deepEqual(kinds(`curl -H "Authorization: Bearer ${run(24)}"`, "call.sh"), ['value named "Authorization" 1']);
  for (const [text, file] of [
    [`${pass}: $\{DB_PASS}`, "a.yml"], [`${pass}: "{{ vault }}"`, "a.yml"], [`${pass}: !vault |`, "a.yml"], [`${pass}: true`, "a.yml"],
    [`token: ${value}`, "notes.md"], [`${pass} = hash(input)`, "a.py"], [`<${pass}>$\{x}</${pass}>`, "a.xml"]
  ]) assert.deepEqual(kinds(text, file), [], text);
});

test("lock files do not raise hints, but a real token inside one still counts", () => {
  const hash = `"token": "${run(40)}"`;
  assert.equal(findSecrets(hash, "web/package-lock.json").length, 0);
  assert.equal(findSecrets(hash, "web/settings.json").length, 1);
  assert.equal(findSecrets(`"resolved": "https://x/${fake.github}"`, "package-lock.json").length, 1);
});

test("a login inside a web address counts, a plain address does not", () => {
  const login = glue("https://bob:", "s3cr3t-Pw9", "@git.example.net/x.git");
  assert.deepEqual(findSecrets(login).map(f => f.kind), ["password inside a web address"]);
  assert.deepEqual(findSecrets("see https://example.net:8080/a@b and mailto:x"), []);
});

test("long lines without a match are read quickly", () => {
  const started = Date.now();
  findSecrets("a1".repeat(400000) + "\n" + "token".repeat(100000) + "\n" + "_-.".repeat(200000));
  findPersonal("a1".repeat(400000) + "\n" + "+49 1".repeat(100000) + "\n" + "Aa".repeat(200000));
  assert.ok(Date.now() - started < 5000, `${Date.now() - started} ms`);
});

test("personal data: networks, home folders, phones, streets, account numbers", () => {
  const kinds = t => findPersonal(t, "notes.txt").map(f => f.kind);
  assert.deepEqual(kinds(glue("host 192.", "168.0.17 up")), ["private network address"]);
  assert.deepEqual(kinds(glue("10.", "20.30.40")), ["private network address"]);
  assert.deepEqual(kinds(glue("172.", "20.1.1")), ["private network address"]);
  assert.deepEqual(kinds("version 1.10.20.30.40, 8.8.8.8, 172.32.0.1, 10.300.1.1, 127.0.0.1"), []);
  assert.deepEqual(kinds(glue("http://build.", "corp/job")), ["internal host name"]);
  assert.deepEqual(kinds(glue("/Us", "ers/annie/code/x.js")), ["home folder with a user name"]);
  assert.deepEqual(kinds(glue("C:\\Us", "ers\\annie\\code")), ["home folder with a user name"]);
  assert.deepEqual(kinds("/home/runner/work and /Users/username/x"), []);
  assert.deepEqual(kinds(glue("call +49 ", "721 1234567 now")), ["phone number"]);
  assert.deepEqual(kinds(glue("Musterst", "raße 12")), ["street address"]);
  assert.deepEqual(kinds("x = y + 49 - 721 * 1234567"), []);
  const iban = ["DE89", "3704", "0044", "0532", "0130", "00"];
  assert.deepEqual(kinds(iban.join(" ")), ["bank account number (IBAN)"]);
  assert.deepEqual(kinds([...iban.slice(0, 5), "01"].join(" ")), []);
  assert.equal(ibanIsValid(iban.join("")), true);
});

test("addresses in files are masked, and authors named in lock files and licences are left out", () => {
  const text = `write to ${mail("bob.builder", "company.example.de")}`;
  assert.deepEqual(findPersonal(text, "a.md").map(f => f.detail), [mail("b***", "company.example.de")]);
  assert.deepEqual(findPersonal(text, "package-lock.json"), []);
  assert.deepEqual(findPersonal(text, "LICENSE"), []);
  assert.deepEqual(findPersonal("logo@2x.png and @babel/core@7.0.0", "a.md"), []);
});

test("a picture that stores a location is reported", () => {
  const tiff = Buffer.alloc(80);
  tiff.write("II", 0, "latin1");
  tiff.writeUInt16LE(42, 2);
  tiff.writeUInt32LE(8, 4);
  tiff.writeUInt16LE(2, 8);
  tiff.writeUInt16LE(0x010f, 10);
  tiff.writeUInt16LE(0x8825, 22);
  tiff.writeUInt32LE(40, 30);
  tiff.writeUInt16LE(1, 40);
  tiff.writeUInt16LE(2, 42);
  const exif = Buffer.concat([Buffer.from("Exif\0\0", "latin1"), tiff]);
  const head = Buffer.from([0xff, 0xd8, 0xff, 0xe1, 0, 0]);
  head.writeUInt16BE(exif.length + 2, 4);
  const jpeg = Buffer.concat([head, exif, Buffer.from([0xff, 0xda, 0, 2])]);
  assert.deepEqual(pictureMetadata(jpeg), { gps: true, author: false, camera: true });
  assert.deepEqual(pictureMetadata(Buffer.from([0xff, 0xd8, 0xff, 0xda])), { gps: false, author: false, camera: false });
  assert.deepEqual(pictureMetadata(jpeg.subarray(0, 40)), { gps: false, author: false, camera: true }, "a cut-off file must not crash");
  const r = makeRepo();
  r.write("me.jpg", jpeg);
  r.commit("photo");
  assert.match(rowFor(check(r.dir)).join("|"), /1 picture with a location/);
});

// --------------------------------------------------------- one repository row

test("work, private, hidden and machine addresses of commits are told apart", () => {
  const r = makeRepo();
  r.commit("private");
  const as = (name, address) => ({ GIT_AUTHOR_NAME: name, GIT_AUTHOR_EMAIL: address, GIT_COMMITTER_NAME: name, GIT_COMMITTER_EMAIL: address });
  r.commit("work", as("Ann", mail("ann", "big-company.com")));
  r.commit("hidden", as("Ann", mail("1+ann", "users.noreply.github.com")));
  r.commit("bot", as("dependabot[bot]", mail("support", "dependabot.example")));
  const people = check(r.dir).people.map(p => [p.mail, p.work, p.commits.length]);
  assert.deepEqual(people.sort(), [[mail("a***", "big-company.com"), true, 1], [mail("a***", "gmail.com"), false, 1]]);
  r.commit(`together\n\nCo-authored-by: Bob <${mail("bob", "other-company.com")}>`);
  assert.ok(check(r.dir).people.some(p => p.mail === mail("b***", "other-company.com") && p.work), "a co-author is a person too");
});

test("the last real work ignores bots", () => {
  const r = makeRepo();
  r.commit("mine", { date: "2019-10-31T12:00:00Z" });
  r.commit("Bump x", { date: "2023-01-04T12:00:00Z", GIT_AUTHOR_NAME: "dependabot[bot]", GIT_AUTHOR_EMAIL: mail("49+dependabot[bot]", "users.noreply.github.com") });
  const result = check(r.dir);
  assert.equal(result.lastWork, "2019-10-31");
  assert.deepEqual(result.commits, { all: 2, people: 1 });
});

test("licence, README and stack are read from the files", () => {
  const from = files => [Object.keys(files), f => files[f]];
  assert.equal(licenceOf(...from({ LICENSE: "Permission is hereby granted, free of charge, to" })), "MIT");
  assert.equal(licenceOf(...from({ "package.json": '{"license":"MIT"}' })), "MIT, only named in package.json");
  assert.equal(licenceOf(...from({ "package.json": "{" })), "none");
  assert.equal(licenceOf(...from({ "vendor/LICENSE": "Permission is hereby granted, free of charge" })), "none");
  assert.equal(readmeState(...from({})), "no README");
  assert.equal(readmeState(...from({ "README.md": "# x" })), "README is nearly empty");
  assert.equal(readmeState(...from({ "README.md": "# charts\n### Compiles and hot-reloads for development\n" })), "README is the untouched template");
  assert.equal(readmeState(...from({ "README.md": "<<<<<<< HEAD\na\n=======\nb\n>>>>>>> x\n" })), "README has merge conflict marks");
  assert.equal(readmeState(...from({ "README.md": "# Tool\n" + "It does something useful. ".repeat(5) })), "README written");
  assert.equal(stackOf(...from({ "a/package.json": '{"dependencies":{"vue":"^2.6.10"}}', "b/package.json": '{"dependencies":{"@angular/core":"~11.2.1"}}' })), "Vue 2, Angular 11");
  assert.equal(stackOf(...from({ "README.md": "" })), "text only");
  assert.equal(stackOf(...from({ Makefile: "" })), "no code");
  assert.equal(stackOf(...from({ "backup.sh": "", "x.py": "", "dist/a.js": "" })), "Python, shell scripts");
  assert.equal(stackOf(...from({ "setup.py": "" })), "Python");
});

test("conflict marks, build output, copied libraries and a missing ignore file show up in the row", () => {
  const r = makeRepo();
  r.write("README.md", "# Tool\n" + "It does something useful. ".repeat(5));
  r.write("src/a.txt", "<<<<<<< HEAD\na\n=======\nb\n>>>>>>> other\n");
  r.write("dist/app.js", "x");
  r.write("lib/thing.js", "/*!\n * Thing v1.2.3 (http://thing.example)\n */\nvar a;");
  r.write("pic.png", "not a real picture");
  r.commit("all");
  const row = rowFor(check(r.dir)).join(" | ");
  for (const text of ["merge conflict marks", "build output committed", "1 copied library file", "no ignore file", "1 picture: check the rights", "licence: none"]) assert.ok(row.includes(text), `${text} missing in ${row}`);
});

test("hints: a found key comes first, empty is delete, old is archive, fresh is keep", () => {
  const base = { secrets: [], what: "Vue 2", files: 20, written: 9000, readme: "README written", commits: { people: 30 }, lastWork: "2026-01-01" };
  const now = new Date("2026-12-25");
  assert.equal(hintFor(base, now), "keep");
  assert.match(hintFor({ ...base, secrets: [{ sure: true }] }, now), /replace the key first/);
  assert.equal(hintFor({ ...base, secrets: [{ sure: false }] }, now), "keep");
  assert.match(hintFor({ ...base, written: 40 }, now), /^delete/);
  assert.equal(hintFor({ ...base, files: 1, what: "no code" }, now), "keep", "one long file is not nothing");
  assert.match(hintFor({ ...base, lastWork: "2019-10-31" }, now), /^archive/);
  assert.match(hintFor({ ...base, lastWork: "2019-10-31", readme: "no README", commits: { people: 3 } }, now), /abandoned/);
});

// ------------------------------------------------------------- npm and builds

test("known holes come from npm, and a failed request never looks like a clean result", () => {
  const good = () => ({ stdout: JSON.stringify({ metadata: { vulnerabilities: { info: 0, critical: 2, high: 3, moderate: 4, low: 5, total: 14 } } }) });
  assert.deepEqual(npmAudit("{}", "{}", good), { critical: 2, high: 3, moderate: 4, low: 5, total: 14 });
  assert.equal(npmAudit("{}", "{}", () => ({ stdout: '{"error":{"code":"ENOTFOUND"}}' })), null);
  assert.equal(npmAudit("{}", "{}", () => ({ stdout: "" })), null);
  const r = makeRepo();
  r.write("package.json", "{}");
  r.write("package-lock.json", "{}");
  r.write("other/package.json", "{}");
  r.commit("npm");
  const row = rowFor(check(r.dir));
  assert.equal(row[HEAD.indexOf("Known holes")], "not checked; no lock file");
});

test("an old webpack project gets a second try with the OpenSSL switch, others do not", () => {
  const r = makeRepo();
  for (const f of ["old", "broken", "other"]) r.write(`${f}/package.json`, '{"scripts":{"build":"x"}}');
  r.commit("three");
  let tries = 0;
  const fakeRun = (cmd, args, { cwd, env }) => {
    if (args[0] !== "run") return { status: 0 };
    tries++;
    const folder = path.basename(cwd);
    if (folder === "other") return { status: 1, stdout: "", stderr: "Module not found" };
    if (env.NODE_OPTIONS !== "--openssl-legacy-provider") return { status: 1, stdout: "", stderr: "code: 'ERR_OSSL_EVP_UNSUPPORTED'" };
    return { status: folder === "old" ? 0 : 1, stdout: "", stderr: "" };
  };
  const results = tryBuilds(r.dir, ["old", "broken", "other"].map(dir => ({ dir, lock: false })), f => r.git(["show", `HEAD:${f}`]), fakeRun);
  assert.deepEqual(results.map(b => b.result), ["builds only with the old OpenSSL switch", "build fails", "build fails"]);
  assert.equal(tries, 5);
});

test("builds run in a throwaway copy and report each folder", () => {
  const r = makeRepo();
  r.write("a/package.json", '{"scripts":{"build":"x"}}');
  r.write("a/package-lock.json", "{}");
  r.write("b/package.json", '{"scripts":{"build":"x"}}');
  r.write("c/package.json", "{}");
  r.write("d/package.json", '{"scripts":{"build":"x"}}');
  r.commit("four");
  const calls = [];
  const fakeRun = (cmd, args, { cwd }) => {
    const folder = path.basename(cwd);
    calls.push(`${folder}: ${args[0]}`);
    assert.ok(!cwd.startsWith(r.dir), "must not run in the original folder");
    return { status: (folder === "b" && args[0] === "run") || (folder === "d" && args[0] === "install") ? 1 : 0 };
  };
  const folders = ["a", "b", "c", "d"].map(dir => ({ dir, lock: dir === "a" }));
  const read = f => r.git(["show", `HEAD:${f}`]);
  assert.deepEqual(tryBuilds(r.dir, folders, read, fakeRun).map(b => b.result), ["builds", "build fails", "no build script", "install fails"]);
  assert.deepEqual(calls, ["a: ci", "a: run", "b: install", "b: run", "d: install"]);
});

// --------------------------------------------------------------- command line

test("options and repo lists are read, wrong ones are refused", () => {
  const list = path.join(root, "repos.txt");
  writeFileSync(list, "# mine\nowner/one\n\n./two   # a clone\r\n");
  const o = parseArgs(["--list", list, "three", "--build", "--no-audit", "--format", "json", "--strict", "--brief"]);
  assert.deepEqual(o, { repos: ["owner/one", "./two", "three"], audit: false, build: true, format: "json", brief: true, strict: true, help: false });
  assert.throws(() => parseArgs(["--fast"]), /unknown option/);
  assert.throws(() => parseArgs(["--format", "xml"]), /unknown format/);
  assert.throws(() => parseArgs(["--list"]), /needs a value/);
});

test("owner/name becomes a GitHub address, options cannot be smuggled in", () => {
  assert.equal(addressOf("someone/some.repo"), "https://github.com/someone/some.repo.git");
  assert.equal(addressOf("https://example.net/x.git"), "https://example.net/x.git");
  assert.equal(addressOf("git@example.net:a/b.git"), "git@example.net:a/b.git");
  assert.equal(addressOf("--upload-pack=x/y"), null);
  assert.equal(addressOf("nothing"), null);
});

test("several repos in one run: a clone address, an empty one and a missing one", () => {
  const r = makeRepo();
  r.write("k.txt", fake.aws);
  r.commit("key");
  r.write("k.txt", "gone");
  r.commit("clean");
  const empty = makeRepo();
  const results = checkAll([`file://${r.dir}`, empty.dir, path.join(root, "missing")], { audit: false });
  assert.equal(results[0].secrets.length, 1);
  assert.equal(results[1].empty, true);
  assert.match(results[2].error, /no such folder/);
  assert.equal(results.map(rowFor).every(row => row.length === HEAD.length), true);
});

test("each row is printed as soon as its repository is done", () => {
  const [a, b] = [makeRepo(), makeRepo()];
  a.commit("one");
  b.commit("two");
  const seen = [];
  const names = [path.basename(a.dir), path.basename(b.dir)];
  main([a.dir, b.dir, "--no-audit", "--format", "markdown", "--brief"], s => seen.push(s));
  assert.equal(seen.length, 3, "head and two rows, one by one");
  assert.ok(seen[1].startsWith(`| ${names[0]} |`) && seen[2].startsWith(`| ${names[1]} |`));
  const json = [];
  main([a.dir, b.dir, "--no-audit", "--format", "json"], s => json.push(s));
  assert.equal(JSON.parse(json.join("")).length, 2);
});

test("exit codes: 0 fine, 1 key found with --strict, 2 wrong use, 3 a repo could not be checked", () => {
  const r = makeRepo();
  r.write("k.txt", fake.aws);
  r.commit("key");
  const quiet = () => {};
  assert.equal(main([r.dir, "--no-audit"], quiet), 0);
  assert.equal(main([r.dir, "--no-audit", "--strict"], quiet), 1);
  assert.equal(main([], quiet), 2);
  assert.equal(main(["--wrong"], quiet), 2);
  assert.equal(main(["--help"], quiet), 0);
  assert.equal(main([path.join(root, "missing"), "--no-audit"], quiet), 3);
});

test("the program also runs when it is started through a link", () => {
  const link = path.join(root, "tools-link");
  symlinkSync(path.dirname(fileURLToPath(import.meta.url)), link);
  assert.match(execFileSync(process.execPath, [path.join(link, "repo-check.mjs"), "--help"], { encoding: "utf8" }), /^Usage:/);
});

test("the table keeps its width and markdown keeps its columns", () => {
  const rows = [["a-very-long-repository-name-without-spaces", "x | y", "none found", "a b c ".repeat(20), "0", "builds", "fine", "2020-01-01; keep"]];
  for (const width of [80, 150, 220]) assert.ok(written(tableWriter(width), rows).split("\n").every(l => l.length <= Math.max(width, 169)), `width ${width}`);
  const lines = written(markdownWriter(), rows).split("\n");
  assert.equal(lines.length, 3);
  assert.ok(lines.every(l => l.replace(/\\\|/g, "").split("|").length === HEAD.length + 2));
});
