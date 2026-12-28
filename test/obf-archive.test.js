const test = require("node:test");
const assert = require("node:assert/strict");
const { strFromU8, strToU8, unzipSync, zipSync } = require("fflate");

const { obfuscateLuaProjectArchive, readLuaProjectArchive } = require("../obf-archive");

function makeArchive(entries) {
  return zipSync(
    Object.fromEntries(
      Object.entries(entries).map(([name, value]) => [name, typeof value === "string" ? strToU8(value) : value]),
    ),
  );
}

test("obfuscates every Lua file including bootstrap and preserves non-Lua assets", () => {
  const archive = readLuaProjectArchive(makeArchive({
    "project/main.lua": 'print("main")',
    "project/bootstrap.lua": 'require("project.main")',
    "project/modules/loader.lua": 'return "loader"',
    "project/modules/client.luau": 'local value: number = 1; return value',
    "project/README.txt": "project notes",
    "project/assets/icon.bin": new Uint8Array([0, 1, 2, 255]),
  }));
  const processed = [];
  const output = obfuscateLuaProjectArchive(archive, (source, filename) => {
    processed.push(filename);
    return `-- obfuscated ${filename}\n${source}`;
  });
  const files = unzipSync(output);

  assert.deepEqual(processed, [
    "project/bootstrap.lua",
    "project/main.lua",
    "project/modules/client.luau",
    "project/modules/loader.lua",
  ]);
  for (const filename of processed) {
    assert.match(strFromU8(files[filename]), new RegExp(`-- obfuscated ${filename.replace(/[.*+?^${}()|[\\]\\\\]/g, "\\\\$&")}`));
  }
  assert.equal(strFromU8(files["project/README.txt"]), "project notes");
  assert.deepEqual(files["project/assets/icon.bin"], new Uint8Array([0, 1, 2, 255]));
});

test("rejects unsafe paths before unpacking", () => {
  assert.throws(() => readLuaProjectArchive(makeArchive({ "../outside.lua": "print('unsafe')" })), /Unsafe path/);
});

test("requires at least one Lua source", () => {
  assert.throws(() => readLuaProjectArchive(makeArchive({ "README.txt": "no Lua here" })), /at least one \.lua or \.luau file/);
});

test("does not return a partial ZIP if any Lua file fails to obfuscate", () => {
  const archive = readLuaProjectArchive(makeArchive({
    "main.lua": "print('main')",
    "bootstrap.lua": "print('bootstrap')",
  }));
  assert.throws(() => obfuscateLuaProjectArchive(archive, (source, filename) => {
    if (filename === "main.lua") throw new Error("test failure");
    return source;
  }), /test failure/);
});
