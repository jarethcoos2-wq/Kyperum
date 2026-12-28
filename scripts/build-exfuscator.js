#!/usr/bin/env node
const fs = require("fs");
const path = require("path");
const { execFileSync } = require("child_process");

const root = path.resolve(__dirname, "..");
const sourceRoot = path.join(root, "ExFuscator-main", "ExFuscator");
const output = path.join(sourceRoot, "exfuscator");
const sources = [];
function walk(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const file = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(file);
    else if (entry.name.endsWith(".cpp")) sources.push(file);
  }
}
walk(path.join(sourceRoot, "src"));
sources.sort();
const hasCompiler = (name) => {
  try { execFileSync(name, ["--version"], { stdio: "ignore" }); return true; } catch { return false; }
};
const compiler = process.env.CXX || (hasCompiler("clang++") ? "clang++" : "g++");
const optimization = process.env.EXFUSCATOR_OPT_LEVEL || "0";
const extraFlags = String(process.env.EXFUSCATOR_CXXFLAGS || "").trim().split(/\s+/).filter(Boolean);
const args = ["-std=c++17", `-O${optimization}`, "-g0", "-Wall", "-Wextra", "-Isrc", ...extraFlags, ...sources, "-o", output];
console.log(`Building ExFuscator with ${compiler} (${sources.length} sources)`);
execFileSync(compiler, args, { cwd: sourceRoot, stdio: "inherit" });
fs.chmodSync(output, 0o755);
console.log(`Built ${output}`);
