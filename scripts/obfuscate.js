"use strict";

// Produces dist/build/: a ready-to-load extension copy with every JS file
// obfuscated. package.ps1 zips this folder. Source files in the repo stay
// readable; only the shipped build is minified/mangled.

const fs = require("fs");
const path = require("path");
const vm = require("vm");
const JavaScriptObfuscator = require("javascript-obfuscator");

const root = path.resolve(__dirname, "..");
const outRoot = path.join(root, "dist", "build");

const ITEMS = [
  "manifest.json",
  "background.js",
  "collector-core.js",
  "collector.js",
  "injected.js",
  "auth-hook.js",
  "version.js",
  "quest-code-core.js",
  "quest-code-runners.js",
  "quest-code.js",
  "quest-home-core.js",
  "quest-home-widget.js",
  "quest-home.js",
  "quest-home.css",
  "user-agent-override.js",
  "rules.json",
  "popup",
  "options",
  "assets",
  "LICENSE",
  "PRIVACY.md",
  "README.md",
];

const JS_FILES = new Set([
  "background.js",
  "collector-core.js",
  "collector.js",
  "auth-hook.js",
  "version.js",
  "quest-code-core.js",
  "quest-code-runners.js",
  "quest-code.js",
  "quest-home-core.js",
  "quest-home-widget.js",
  "quest-home.js",
  "user-agent-override.js",
  "popup/popup.js",
  "options/options.js",
]);

// Large content scripts skip control-flow flattening: it bloats them several
// times over and slows parse/run on discord.com for little extra secrecy.
const CFF_SIZE_LIMIT = 32000;

function obfuscatorOptions(sourceLength) {
  return {
    compact: true,
    target: "browser",
    identifierNamesGenerator: "hexadecimal",
    renameGlobals: false,
    renameProperties: false,
    stringArray: true,
    stringArrayThreshold: 0.8,
    stringArrayEncoding: ["base64"],
    stringArrayRotate: true,
    stringArrayShuffle: true,
    stringArrayIndexShift: true,
    stringArrayCallsTransform: true,
    stringArrayCallsTransformThreshold: 0.5,
    splitStrings: true,
    splitStringsChunkLength: 8,
    transformObjectKeys: true,
    controlFlowFlattening: sourceLength <= CFF_SIZE_LIMIT,
    controlFlowFlatteningThreshold: 0.45,
    deadCodeInjection: false,
    selfDefending: false,
    debugProtection: false,
    disableConsoleOutput: false,
    simplify: true,
    unicodeEscapeSequence: false,
    sourceMap: false,
  };
}

function copyRecursive(src, dest) {
  const stat = fs.statSync(src);
  if (stat.isDirectory()) {
    fs.mkdirSync(dest, { recursive: true });
    for (const entry of fs.readdirSync(src)) {
      copyRecursive(path.join(src, entry), path.join(dest, entry));
    }
    return;
  }
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.copyFileSync(src, dest);
}

function main() {
  // The page-side version banner is injected from version.js; keep it in
  // sync with the manifest so the engine log never lies about the build.
  const manifestVersion = JSON.parse(
    fs.readFileSync(path.join(root, "manifest.json"), "utf8"),
  ).version;
  const versionScript = fs.readFileSync(path.join(root, "version.js"), "utf8");
  if (!versionScript.includes(`window.__QUEST_VERSION = "${manifestVersion}"`)) {
    throw new Error(
      `version.js must set window.__QUEST_VERSION to manifest version ${manifestVersion}`,
    );
  }

  fs.rmSync(outRoot, { recursive: true, force: true });
  fs.mkdirSync(outRoot, { recursive: true });

  let obfuscatedCount = 0;
  let before = 0;
  let after = 0;

  for (const item of ITEMS) {
    const srcPath = path.join(root, item);
    if (!fs.existsSync(srcPath)) {
      throw new Error(`Missing item: ${item}`);
    }
    const stat = fs.statSync(srcPath);
    const files = stat.isDirectory()
      ? fs.readdirSync(srcPath, { recursive: true }).map((rel) => path.join(item, rel))
      : [item];

    for (const rel of files) {
      const from = path.join(root, rel);
      const to = path.join(outRoot, rel);
      if (!fs.statSync(from).isFile()) continue;
      const normalized = rel.split(path.sep).join("/");

      if (normalized.endsWith(".js") && JS_FILES.has(normalized)) {
        const source = fs.readFileSync(from, "utf8");
        const result = JavaScriptObfuscator.obfuscate(source, obfuscatorOptions(source.length));
        const code = result.getObfuscatedCode();
        // Catch any obfuscator output that would fail to parse before shipping.
        new vm.Script(code, { filename: normalized });
        fs.mkdirSync(path.dirname(to), { recursive: true });
        fs.writeFileSync(to, code, "utf8");
        obfuscatedCount += 1;
        before += Buffer.byteLength(source, "utf8");
        after += Buffer.byteLength(code, "utf8");
        console.log(`  obfuscated ${normalized}: ${source.length} -> ${code.length} chars`);
      } else {
        copyRecursive(from, to);
      }
    }
  }

  console.log(
    `Obfuscated ${obfuscatedCount} JS file(s): ${before} -> ${after} bytes -> ${path.relative(root, outRoot)}`,
  );
}

main();
