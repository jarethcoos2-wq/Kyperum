import { strToU8, unzipSync, zipSync } from "fflate"

const MAX_ARCHIVE_BYTES = 50 * 1024 * 1024
const MAX_FILE_BYTES = 25 * 1024 * 1024
const MAX_TOTAL_UNCOMPRESSED_BYTES = 150 * 1024 * 1024
const MAX_ARCHIVE_ENTRIES = 2500
const EOCD_SIGNATURE = 0x06054b50
const CENTRAL_DIRECTORY_SIGNATURE = 0x02014b50

type ZipEntryInfo = {
  path: string
  directory: boolean
  uncompressedSize: number
}

export type LuaProjectArchive = {
  entries: Record<string, Uint8Array>
  luaPaths: string[]
}

function readU16(view: DataView, offset: number): number {
  if (offset < 0 || offset + 2 > view.byteLength) {
    throw new Error("The ZIP archive is truncated or invalid.")
  }
  return view.getUint16(offset, true)
}

function readU32(view: DataView, offset: number): number {
  if (offset < 0 || offset + 4 > view.byteLength) {
    throw new Error("The ZIP archive is truncated or invalid.")
  }
  return view.getUint32(offset, true)
}

function safeArchivePath(path: string): string {
  if (
    !path ||
    path.includes("\\") ||
    path.includes("\0") ||
    path.startsWith("/") ||
    /^[A-Za-z]:/.test(path) ||
    /[\u0000-\u001f\u007f]/.test(path)
  ) {
    throw new Error(`Unsafe path in ZIP archive: ${path || "<empty>"}`)
  }

  const directory = path.endsWith("/")
  const body = directory ? path.slice(0, -1) : path
  const parts = body.split("/")
  if (
    !body ||
    parts.some((part) => !part || part === "." || part === "..") ||
    parts.some((part) => [".git", "__proto__", "constructor", "prototype"].includes(part.toLowerCase()))
  ) {
    throw new Error(`Unsafe path in ZIP archive: ${path}`)
  }
  return body
}

function inspectZip(bytes: Uint8Array): ZipEntryInfo[] {
  if (bytes.byteLength > MAX_ARCHIVE_BYTES) {
    throw new Error("ZIP files must be 50 MB or smaller.")
  }
  if (bytes.byteLength < 22) {
    throw new Error("The selected file is not a valid ZIP archive.")
  }

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const searchStart = Math.max(0, bytes.byteLength - 22 - 0xffff)
  let eocdOffset = -1
  for (let offset = bytes.byteLength - 22; offset >= searchStart; offset -= 1) {
    if (readU32(view, offset) === EOCD_SIGNATURE) {
      const commentLength = readU16(view, offset + 20)
      if (offset + 22 + commentLength === bytes.byteLength) {
        eocdOffset = offset
        break
      }
    }
  }
  if (eocdOffset < 0) {
    throw new Error("The selected file is not a supported ZIP archive.")
  }

  const diskNumber = readU16(view, eocdOffset + 4)
  const directoryDisk = readU16(view, eocdOffset + 6)
  const entriesOnDisk = readU16(view, eocdOffset + 8)
  const entryCount = readU16(view, eocdOffset + 10)
  const directorySize = readU32(view, eocdOffset + 12)
  const directoryOffset = readU32(view, eocdOffset + 16)

  if (diskNumber !== 0 || directoryDisk !== 0 || entriesOnDisk !== entryCount) {
    throw new Error("Multi-disk ZIP archives are not supported.")
  }
  if (entryCount === 0xffff || directorySize === 0xffffffff || directoryOffset === 0xffffffff) {
    throw new Error("ZIP64 archives are not supported yet.")
  }
  if (entryCount > MAX_ARCHIVE_ENTRIES) {
    throw new Error(`ZIP archives may contain at most ${MAX_ARCHIVE_ENTRIES} entries.`)
  }

  const directoryEnd = directoryOffset + directorySize
  if (directoryEnd > eocdOffset || directoryEnd > bytes.byteLength) {
    throw new Error("The ZIP central directory is invalid.")
  }

  const entries: ZipEntryInfo[] = []
  const kinds = new Map<string, boolean>()
  let totalUncompressed = 0
  let cursor = directoryOffset

  for (let index = 0; index < entryCount; index += 1) {
    if (readU32(view, cursor) !== CENTRAL_DIRECTORY_SIGNATURE) {
      throw new Error("The ZIP central directory is invalid.")
    }

    const creatorPlatform = readU16(view, cursor + 4) >>> 8
    const flags = readU16(view, cursor + 8)
    const compressionMethod = readU16(view, cursor + 10)
    const compressedSize = readU32(view, cursor + 20)
    const uncompressedSize = readU32(view, cursor + 24)
    const nameLength = readU16(view, cursor + 28)
    const extraLength = readU16(view, cursor + 30)
    const commentLength = readU16(view, cursor + 32)
    const externalAttributes = readU32(view, cursor + 38)
    const localHeaderOffset = readU32(view, cursor + 42)
    const recordEnd = cursor + 46 + nameLength + extraLength + commentLength
    if (recordEnd > directoryEnd) {
      throw new Error("The ZIP central directory is truncated.")
    }

    if ((flags & 0x0001) !== 0) {
      throw new Error("Encrypted ZIP entries are not supported.")
    }
    if (compressionMethod !== 0 && compressionMethod !== 8) {
      throw new Error("The ZIP contains an unsupported compression method.")
    }
    if (compressedSize === 0xffffffff || uncompressedSize === 0xffffffff || localHeaderOffset === 0xffffffff) {
      throw new Error("ZIP64 archives are not supported yet.")
    }

    const nameBytes = bytes.subarray(cursor + 46, cursor + 46 + nameLength)
    let path: string
    try {
      if ((flags & 0x0800) !== 0) {
        path = new TextDecoder("utf-8", { fatal: true }).decode(nameBytes)
      } else {
        if (nameBytes.some((byte) => byte > 0x7f)) {
          throw new Error("Non-UTF-8 ZIP filenames must set the UTF-8 flag.")
        }
        path = new TextDecoder("ascii", { fatal: true }).decode(nameBytes)
      }
    } catch (error) {
      if (error instanceof Error && error.message.startsWith("Non-UTF-8")) {
        throw error
      }
      throw new Error("The ZIP contains a filename that is not valid UTF-8.")
    }

    const normalizedPath = safeArchivePath(path)
    const directory = path.endsWith("/")
    if (kinds.has(normalizedPath)) {
      throw new Error(`The ZIP contains a duplicate path: ${path}`)
    }
    kinds.set(normalizedPath, directory)

    if (creatorPlatform === 3) {
      const unixMode = externalAttributes >>> 16
      const fileType = unixMode & 0xf000
      if (fileType === 0xa000 || (fileType !== 0 && fileType !== 0x8000 && fileType !== 0x4000)) {
        throw new Error(`The ZIP contains a symbolic link or special file: ${path}`)
      }
    }

    if (uncompressedSize > MAX_FILE_BYTES) {
      throw new Error(`ZIP entries must be 25 MB or smaller: ${path}`)
    }
    totalUncompressed += uncompressedSize
    if (totalUncompressed > MAX_TOTAL_UNCOMPRESSED_BYTES) {
      throw new Error("The uncompressed ZIP contents exceed the 150 MB safety limit.")
    }

    entries.push({ path, directory, uncompressedSize })
    cursor = recordEnd
  }

  if (cursor !== directoryEnd) {
    throw new Error("The ZIP central directory contains unsupported trailing data.")
  }

  for (const [path, directory] of kinds) {
    const segments = path.split("/")
    for (let index = 1; index < segments.length; index += 1) {
      const parent = segments.slice(0, index).join("/")
      if (kinds.get(parent) === false) {
        throw new Error(`A ZIP file path conflicts with a directory path: ${path}`)
      }
    }
    if (!directory && [...kinds.keys()].some((other) => other.startsWith(`${path}/`))) {
      throw new Error(`A ZIP file path conflicts with a directory path: ${path}`)
    }
  }

  return entries
}

export function readLuaProjectArchive(bytes: Uint8Array): LuaProjectArchive {
  const expectedEntries = inspectZip(bytes)
  let unzipped: Record<string, Uint8Array>
  try {
    unzipped = unzipSync(bytes)
  } catch {
    throw new Error("The ZIP archive is damaged or uses unsupported compression.")
  }

  const entries: Record<string, Uint8Array> = Object.create(null) as Record<string, Uint8Array>
  for (const entry of expectedEntries) {
    const path = entry.directory ? `${entry.path}/` : entry.path
    const contents = unzipped[path]
    if (contents) {
      entries[path] = contents
    } else if (entry.directory) {
      entries[path] = new Uint8Array()
    } else {
      throw new Error(`Could not read ZIP entry: ${path}`)
    }
  }

  const luaPaths = expectedEntries
    .filter((entry) => !entry.directory && /\.lua$/i.test(entry.path))
    .map((entry) => entry.path)
    .sort((left, right) => left.localeCompare(right))

  if (luaPaths.length === 0) {
    throw new Error("The ZIP must contain at least one .lua file to obfuscate.")
  }

  return { entries, luaPaths }
}

export async function obfuscateLuaProjectArchive(
  archive: LuaProjectArchive,
  obfuscate: (source: string, filename: string) => Promise<string>,
  onProgress?: (completed: number, total: number, filename: string) => void,
): Promise<Uint8Array> {
  const transformed = Object.create(null) as Record<string, Uint8Array>
  for (const [path, bytes] of Object.entries(archive.entries)) {
    transformed[path] = bytes
  }

  const decoder = new TextDecoder("utf-8", { fatal: true })
  for (let index = 0; index < archive.luaPaths.length; index += 1) {
    const filename = archive.luaPaths[index]
    const original = archive.entries[filename]
    if (!original) {
      throw new Error(`Missing Lua source in ZIP: ${filename}`)
    }

    let source: string
    try {
      source = decoder.decode(original)
    } catch {
      throw new Error(`Lua source is not valid UTF-8: ${filename}`)
    }

    const output = await obfuscate(source, filename)
    transformed[filename] = strToU8(output)
    onProgress?.(index + 1, archive.luaPaths.length, filename)
  }

  return zipSync(transformed, { level: 6 })
}
