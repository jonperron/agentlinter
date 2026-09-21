import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const srcRoot = path.resolve(__dirname, "../..");
const packageRoot = path.resolve(srcRoot, "..");
const binPath = path.join(srcRoot, "bin.ts");
const fixture = path.resolve(__dirname, "fixtures/hermes-v0.20.0");
const temporaryPaths: string[] = [];

afterEach(() => {
  for (const target of temporaryPaths.splice(0)) fs.rmSync(target, { recursive: true, force: true });
});

function sourceFiles(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === "__tests__" || entry.name === "fixtures" ? [] : sourceFiles(full);
    return entry.name.endsWith(".ts") ? [full] : [];
  });
}

// Preload that records (and blocks) any attempt to reach the network.
const poisonScript = `
const fs = require("node:fs");
const log = process.env.NETWORK_CALL_LOG;
const trip = (what) => { fs.appendFileSync(log, what + "\\n"); throw new Error("network call blocked: " + what); };
globalThis.fetch = (...a) => trip("fetch");
globalThis.XMLHttpRequest = function () { trip("XMLHttpRequest"); };
globalThis.WebSocket = function () { trip("WebSocket"); };
for (const m of ["http", "https"]) {
  const mod = require("node:" + m);
  mod.request = () => trip(m + ".request");
  mod.get = () => trip(m + ".get");
}
// Only TCP is blocked: the tsx loader talks to itself over a local IPC pipe.
const net = require("node:net");
const connect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function (...args) {
  // Node passes an already-normalized [options, cb] array when connecting internally.
  const first = Array.isArray(args[0]) ? args[0][0] : args[0];
  const isIpc = typeof first === "string" ? Number.isNaN(Number(first)) : Boolean(first && typeof first === "object" && first.path);
  return isIpc ? connect.apply(this, args) : trip("net.connect");
};
const dns = require("node:dns");
dns.lookup = () => trip("dns.lookup");
dns.resolve = () => trip("dns.resolve");
`;

function runCli(args: string[]) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agentlinter-nonet-"));
  temporaryPaths.push(dir);
  const poison = path.join(dir, "poison.cjs");
  const log = path.join(dir, "network-calls.log");
  fs.writeFileSync(poison, poisonScript);
  fs.writeFileSync(log, "");
  const result = spawnSync(process.execPath, ["--require", poison, "--import", "tsx", binPath, ...args], {
    cwd: packageRoot, // resolves the tsx loader; HOME below is isolated
    encoding: "utf-8",
    env: { ...process.env, HOME: dir, USERPROFILE: dir, NETWORK_CALL_LOG: log },
  });
  return { ...result, networkCalls: fs.readFileSync(log, "utf-8").split("\n").filter(Boolean) };
}

describe("no network access or telemetry", () => {
  it("has no upload module", () => {
    assert.equal(fs.existsSync(path.join(srcRoot, "upload.ts")), false);
  });

  it("uses no network APIs anywhere in the CLI source", () => {
    const forbidden: [string, RegExp][] = [
      ["fetch()", /\bfetch\s*\(/],
      ["XMLHttpRequest", /XMLHttpRequest/],
      ["sendBeacon", /sendBeacon/],
      ["WebSocket/EventSource", /\b(WebSocket|EventSource)\b/],
      ["network module import", /(?:from\s+|require\(\s*)['"](?:node:)?(?:https?|http2|net|tls|dgram|dns)['"]/],
      ["child_process import", /(?:from\s+|require\(\s*)['"](?:node:)?child_process['"]/],
    ];
    const violations: string[] = [];
    for (const file of sourceFiles(srcRoot)) {
      const text = fs.readFileSync(file, "utf-8");
      for (const [label, pattern] of forbidden) {
        if (pattern.test(text)) violations.push(`${path.relative(srcRoot, file)}: ${label}`);
      }
    }
    assert.deepEqual(violations, []);
  });

  it("does not collect a machine identifier", () => {
    const violations = sourceFiles(srcRoot).filter((file) => /machineId|os\.hostname\(|os\.userInfo\(/.test(fs.readFileSync(file, "utf-8")));
    assert.deepEqual(violations.map((f) => path.relative(srcRoot, f)), []);
  });

  it("lints a workspace with default options without touching the network", () => {
    const result = runCli(["--json", fixture]);
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(result.networkCalls, []);
    const report = JSON.parse(result.stdout);
    assert.equal(typeof report.score, "number");
    assert.doesNotMatch(result.stderr, /Link:|upload/i);
  });

  it("prints no report link or upload message in terminal mode", () => {
    const result = runCli([fixture]);
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(result.networkCalls, []);
    assert.doesNotMatch(result.stdout, /agentlinter\.com|Generating report link|upload|x\.com\/intent/i);
  });

  it("still accepts the legacy --no-share/--local flags without effect", () => {
    for (const flag of ["--no-share", "--local"]) {
      const result = runCli(["--json", flag, fixture]);
      assert.equal(result.status, 0, result.stderr);
      assert.deepEqual(result.networkCalls, []);
    }
  });

  it("rejects remote URLs in scan instead of fetching them", () => {
    const result = runCli(["scan", "https://example.com/skill.md"]);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Remote URLs are not supported/);
    assert.deepEqual(result.networkCalls, []);
  });

  it("does not list sharing or telemetry options in --help", () => {
    const result = runCli(["--help"]);
    assert.equal(result.status, 0);
    assert.doesNotMatch(result.stdout, /--no-share|--local|telemetry|share report/i);
  });
});
