import { describe, expect, it } from "vitest"
import { strFromU8, strToU8, unzipSync, zipSync } from "fflate"

import { obfuscateLuaProjectArchive, readLuaProjectArchive } from "./luaArchive"

function createArchive(entries: Record<string, Uint8Array | string>) {
  return zipSync(
    Object.fromEntries(
      Object.entries(entries).map(([path, content]) => [path, typeof content === "string" ? strToU8(content) : content]),
    ),
  )
}

describe("Lua project archives", () => {
  it("obfuscates every Lua source including bootstrap files and preserves non-Lua assets", async () => {
    const original = createArchive({
      "project/main.lua": 'print("main")',
      "project/bootstrap.lua": 'require("project.main")',
      "project/lib/module.lua": 'return "module"',
      "project/README.md": "project notes",
      "project/assets/icon.bin": new Uint8Array([0, 1, 2, 255]),
    })
    const archive = readLuaProjectArchive(original)
    const processed: string[] = []

    const output = await obfuscateLuaProjectArchive(archive, async (source, filename) => {
      processed.push(filename)
      return `-- obfuscated ${filename}\n${source}`
    })

    expect(processed).toEqual([
      "project/bootstrap.lua",
      "project/lib/module.lua",
      "project/main.lua",
    ])

    const unzipped = unzipSync(output)
    for (const path of processed) {
      expect(strFromU8(unzipped[path])).toContain(`-- obfuscated ${path}`)
    }
    expect(strFromU8(unzipped["project/README.md"])).toBe("project notes")
    expect(unzipped["project/assets/icon.bin"]).toEqual(new Uint8Array([0, 1, 2, 255]))
  })

  it("rejects paths that could escape the archive directory", () => {
    const archive = createArchive({ "../outside.lua": "print('unsafe')" })
    expect(() => readLuaProjectArchive(archive)).toThrow(/Unsafe path/)
  })

  it("requires at least one Lua file", () => {
    const archive = createArchive({ "project/README.md": "no Lua here" })
    expect(() => readLuaProjectArchive(archive)).toThrow(/at least one \.lua file/)
  })

  it("does not package a partial archive when one Lua source fails", async () => {
    const archive = readLuaProjectArchive(createArchive({
      "main.lua": "print('main')",
      "bootstrap.lua": "print('bootstrap')",
    }))
    const processed: string[] = []

    await expect(
      obfuscateLuaProjectArchive(archive, async (source, filename) => {
        processed.push(filename)
        if (filename === "main.lua") {
          throw new Error("test failure")
        }
        return source
      }),
    ).rejects.toThrow("test failure")
    expect(processed).toEqual(["bootstrap.lua", "main.lua"])
  })
})
