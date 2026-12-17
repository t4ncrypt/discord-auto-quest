"use strict";

// Produces dist/build/: a ready-to-load extension copy with JS files obfuscated
// where safe. package.ps1 zips this folder. Source files in the repo stay
// readable; only the shipped build is minified/mangled.
//
// page-hooks.js is copied as-is: its TCQInjected functions are passed through
// chrome.scripting.executeScript({ func }), which serializes their source into
// the page, so obfuscator decoder references would not exist there.

const fs = require("fs");
const path = require("path");
const vm = require("vm");
const JavaScriptObfuscator = require("javascript-obfuscator");

const root = path.resolve(__dirname, "..");
const outRoot = path.join(root, "dist", "build");

const ITEMS = [
  "manifest.json",
  "background.js",
  "page-hooks.js",
  "quest-code.js",
  "quest-home.js",
  "quest-home.css",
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
  "quest-code.js",
  "quest-home.js",
  "popup/popup.js",
  "options/options.js",
]);

// Skip control-flow flattening for large files; it makes parsing very slow on
// discord.com and blows up output size.
const CFF_SIZE_LIMIT = 32000;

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
  const manifest = JSON.parse(fs.readFileSync(path.join(root, "manifest.json"), "utf8"));
  const version = String(manifest.version || "");
  if (!version) throw new Error("manifest.json has no version");

  // Guard against a stale injected version string in the engine.
  const engine = fs.readFileSync(path.join(root, "quest-code.js"), "utf8");
  const versionToken = `window.__QUEST_VERSION = "${version}";`;
  if (!engine.includes(versionToken)) {
    throw new Error(`quest-code.js is missing ${versionToken}; bump the version first.`);
  }

  fs.rmSync(outRoot, { recursive: true, force: true });
  fs.mkdirSync(outRoot, { recursive: true });

  for (const item of ITEMS) {
    const src = path.join(root, item);
    if (!fs.existsSync(src)) throw new Error(`missing item: ${item}`);
    const dest = path.join(outRoot, item);
    if (fs.statSync(src).isDirectory()) {
      copyRecursive(src, dest);
      continue;
    }
    const ext = path.extname(item).toLowerCase();
    const rel = item.replace(/\\/g, "/");
    if ((ext === ".js" || ext === ".css") && JS_FILES.has(rel)) {
      const code = fs.readFileSync(src, "utf8");
      if (ext === ".js") {
        const size = Buffer.byteLength(code, "utf8");
        const options = {
          compact: true,
          controlFlowFlattening: size < CFF_SIZE_LIMIT,
          controlFlowFlatteningThreshold: 0.35,
          deadCodeInjection: size < CFF_SIZE_LIMIT,
          deadCodeInjectionThreshold: 0.15,
          stringArray: true,
          stringArrayThreshold: 0.6,
          stringArrayEncoding: ["base64"],
          stringArrayRotate: true,
          stringArrayShuffle: true,
          splitStrings: true,
          splitStringsChunkLength: 6,
          identifierNamesGenerator: "hexadecimal",
          renameGlobals: false,
          selfDefending: size < CFF_SIZE_LIMIT,
          disableConsoleOutput: false,
          sourceMap: false,
          unicodeEscapeSequence: false,
        };
        const obfuscated = JavaScriptObfuscator.obfuscate(code, options).getObfuscatedCode();
        fs.writeFileSync(dest, obfuscated, "utf8");
      } else {
        fs.copyFileSync(src, dest);
      }
    } else {
      fs.copyFileSync(src, dest);
    }
  }

  console.log(`Built ${outRoot} (v${version})`);
}

main();
