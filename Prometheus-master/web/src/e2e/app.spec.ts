import { expect, test } from "@playwright/test"
import { strFromU8, strToU8, unzipSync, zipSync } from "fflate"
import { readFileSync } from "node:fs"

test("loads under the GitHub Pages base and obfuscates input", async ({ page }) => {
  await page.goto("/")
  await expect(page.getByRole("heading", { name: "Prometheus Playground" })).toBeVisible()

  const input = page.getByLabel("Lua input").locator(".cm-content")
  await input.click()
  await page.keyboard.press(process.platform === "darwin" ? "Meta+A" : "Control+A")
  const source = 'print("Hello from Playwright")'
  await page.keyboard.type(source)

  await page.getByRole("button", { name: "Obfuscate" }).click()
  await expect(page.getByText("Obfuscation complete")).toBeVisible({ timeout: 30000 })
  const obfuscatedOutput = await page.getByLabel("Obfuscated output").locator(".cm-content").innerText()
  expect(obfuscatedOutput.trim().length).toBeGreaterThan(0)
  expect(obfuscatedOutput).not.toBe(source)

  await page.getByRole("button", { name: "Copy output" }).click()
  const downloadPromise = page.waitForEvent("download")
  await page.getByRole("button", { name: "Download output" }).click()
  const download = await downloadPromise
  expect(download.suggestedFilename()).toBe("prometheus.obfuscated.lua")
})

test("runs input script and shows logs", async ({ page }) => {
  await page.goto("/")
  await expect(page.getByRole("heading", { name: "Prometheus Playground" })).toBeVisible()

  const input = page.getByLabel("Lua input").locator(".cm-content")
  await input.click()
  await page.keyboard.press(process.platform === "darwin" ? "Meta+A" : "Control+A")
  await page.keyboard.type('print("Run works")')

  await page.getByLabel("Lua input").getByRole("button", { name: "Run" }).click()
  await expect(page.getByText("Script execution complete")).toBeVisible({ timeout: 30000 })
  await expect(page.getByText("Run works", { exact: true })).toBeVisible()
})

test("shows a strictness warning for the Strong preset", async ({ page }) => {
  await page.goto("/")
  await expect(page.getByRole("heading", { name: "Prometheus Playground" })).toBeVisible()

  const warning = page.getByText("Strong is very strict and only supports Lua 5.1. It will fail in environments such as the web playground runtime (Lua 5.4).")
  await expect(warning).toBeHidden()

  await page.getByRole("combobox").first().click()
  await page.getByRole("option", { name: "Strong" }).click()
  await expect(warning).toBeVisible()

  await page.getByRole("combobox").first().click()
  await page.getByRole("option", { name: "Medium" }).click()
  await expect(warning).toBeHidden()
})

test("share link roundtrip keeps the same obfuscated output", async ({ browser, page, context }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"])
  await page.goto("/")
  await expect(page.getByRole("heading", { name: "Prometheus Playground" })).toBeVisible()

  const input = page.getByLabel("Lua input").locator(".cm-content")
  await input.click()
  await page.keyboard.press(process.platform === "darwin" ? "Meta+A" : "Control+A")
  await page.keyboard.type('local value = 7\nprint(value * 6)')

  await page.getByRole("button", { name: "Obfuscate" }).click()
  await expect(page.getByText("Obfuscation complete")).toBeVisible({ timeout: 30000 })

  const outputEditor = page.getByLabel("Obfuscated output").locator(".cm-content")
  const originalOutput = await outputEditor.innerText()
  expect(originalOutput.trim().length).toBeGreaterThan(0)

  await page.getByRole("button", { name: "Share link" }).click()
  await expect(page.getByText("Share link copied")).toBeVisible()
  const sharedUrl = await page.evaluate(() => navigator.clipboard.readText())
  expect(sharedUrl).toContain("share=")

  const sharedPage = await browser.newPage()
  await sharedPage.goto(sharedUrl)
  await expect(sharedPage.getByText("Shared link loaded")).toBeVisible({ timeout: 30000 })
  const sharedOutput = await sharedPage.getByLabel("Obfuscated output").locator(".cm-content").innerText()
  expect(sharedOutput).toBe(originalOutput)
})

test("share link can be created after obfuscation fails", async ({ browser, page, context }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"])
  await page.goto("/")
  await expect(page.getByRole("heading", { name: "Prometheus Playground" })).toBeVisible()

  const input = page.getByLabel("Lua input").locator(".cm-content")
  await input.click()
  await page.keyboard.press(process.platform === "darwin" ? "Meta+A" : "Control+A")
  await page.keyboard.type("local =")

  await page.getByRole("button", { name: "Obfuscate" }).click()
  await expect(page.getByText("Obfuscation failed")).toBeVisible({ timeout: 30000 })

  await page.getByRole("button", { name: "Share link" }).click()
  await expect(page.getByText("Share link copied")).toBeVisible()
  const sharedUrl = await page.evaluate(() => navigator.clipboard.readText())
  expect(sharedUrl).toContain("share=")

  const sharedPage = await browser.newPage()
  await sharedPage.goto(sharedUrl)
  await expect(sharedPage.getByText("Obfuscation failed")).toBeVisible({ timeout: 30000 })
  await expect(sharedPage.getByLabel("Lua input")).toContainText("local =")
})

test("uploads a ZIP project and obfuscates every Lua file including bootstrap", async ({ page }) => {
  await page.goto("/")
  await expect(page.getByRole("heading", { name: "Prometheus Playground" })).toBeVisible()

  const archive = zipSync({
    "project/main.lua": strToU8('local original = 1 + 2; print(original)'),
    "project/bootstrap.lua": strToU8('local bootstrapMessage = "bootstrap"; print(bootstrapMessage)'),
    "project/assets/readme.txt": strToU8("keep this resource unchanged"),
  })
  await page.getByLabel("Upload Lua or ZIP file").setInputFiles({
    name: "project.zip",
    mimeType: "application/zip",
    buffer: Buffer.from(archive),
  })
  await expect(page.getByRole("status")).toContainText("all 2 Lua files")

  await page.getByRole("button", { name: "Obfuscate" }).click()
  await expect(page.getByText("Obfuscated 2 Lua files", { exact: true })).toBeVisible({ timeout: 30000 })

  const downloadPromise = page.waitForEvent("download")
  await page.getByLabel("Download output").click()
  const download = await downloadPromise
  expect(download.suggestedFilename()).toBe("project.obfuscated.zip")

  const outputPath = await download.path()
  if (!outputPath) {
    throw new Error("The browser did not create the ZIP download.")
  }
  const outputFiles = unzipSync(new Uint8Array(readFileSync(outputPath)))
  expect(strFromU8(outputFiles["project/main.lua"])).not.toBe('local original = 1 + 2; print(original)')
  expect(strFromU8(outputFiles["project/bootstrap.lua"])).not.toBe('local bootstrapMessage = "bootstrap"; print(bootstrapMessage)')
  expect(strFromU8(outputFiles["project/assets/readme.txt"])).toBe("keep this resource unchanged")
})
