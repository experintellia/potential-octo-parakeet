// A small, strict reader for .xdc (zip) files. Submissions are untrusted, so this reads the central
// directory itself, refuses unsafe paths and stops at size limits instead of trusting an unzip tool.
import zlib from "node:zlib";

export const MAX_FILES = 5000;
export const MAX_UNPACKED = 200 * 1024 * 1024; // all files together

/** List and extract every file. Returns [{name, size, data}] (directories left out). Throws on a broken or unsafe archive. */
export function readZip(buf) {
  // end of central directory: last 22..65557 bytes
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error("not a zip file");
  const count = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  if (count > MAX_FILES) throw new Error(`${count} files, at most ${MAX_FILES}`);
  const out = [];
  const seen = new Set();
  let total = 0;
  for (let n = 0; n < count; n++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) throw new Error("broken central directory");
    const flags = buf.readUInt16LE(p + 8), method = buf.readUInt16LE(p + 10);
    const csize = buf.readUInt32LE(p + 20), usize = buf.readUInt32LE(p + 24);
    const nlen = buf.readUInt16LE(p + 28), xlen = buf.readUInt16LE(p + 30), clen = buf.readUInt16LE(p + 32);
    const local = buf.readUInt32LE(p + 42);
    const name = buf.subarray(p + 46, p + 46 + nlen).toString("utf8");
    p += 46 + nlen + xlen + clen;
    if (name.endsWith("/")) continue;
    if (!safeName(name)) throw new Error(`unsafe path in archive: ${JSON.stringify(name)}`);
    if (seen.has(name)) throw new Error(`file twice in archive: ${name}`);
    seen.add(name);
    if (flags & 1) throw new Error(`encrypted file: ${name}`);
    total += usize;
    if (total > MAX_UNPACKED) throw new Error(`more than ${MAX_UNPACKED / 1024 / 1024} MB unpacked`);
    if (buf.readUInt32LE(local) !== 0x04034b50) throw new Error(`broken entry: ${name}`);
    const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
    const raw = buf.subarray(start, start + csize);
    let data;
    if (method === 0) data = Buffer.from(raw);
    else if (method === 8) data = zlib.inflateRawSync(raw, { maxOutputLength: Math.max(usize, 1) });
    else throw new Error(`unsupported compression ${method} for ${name}`);
    if (data.length !== usize) throw new Error(`size mismatch for ${name}`);
    out.push({ name, size: usize, data });
  }
  return out;
}

export function safeName(name) {
  if (!name || name.length > 300 || name.startsWith("/") || name.includes("\\") || name.includes("\0")) return false;
  return name.split("/").every((seg) => seg && seg !== "." && seg !== "..");
}
