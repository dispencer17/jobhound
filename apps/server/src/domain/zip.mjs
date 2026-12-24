// Minimal ZIP reader/writer — just enough for .docx packages.
//
// A .docx is a ZIP of XML parts. Tailoring edits one part (word/document.xml)
// and must hand back every other part byte-identical, in the original order,
// or Word starts reporting "unreadable content". Node has raw DEFLATE built in
// (zlib), so this stays dependency-free like the rest of the server. No ZIP64,
// no encryption, no multi-disk — none of which a resume ever uses.
import { inflateRawSync, deflateRawSync } from "node:zlib";

const SIG_LOCAL = 0x04034b50;
const SIG_CENTRAL = 0x02014b50;
const SIG_END = 0x06054b50;

// CRC-32 (IEEE 802.3). zlib.crc32 only exists on newer Node; a table is 8 lines.
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();
export function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

// How far one archive may unpack. DEFLATE packs a run of zeros a thousand to
// one, so a 1 MB file can be built to unpack to gigabytes and take the server
// down with it — and the script it came from only ever opened its own user's
// resume, where this server opens whatever .docx it is handed. A resume's
// largest part is a photo, a few megabytes; these limits are far past that.
const MAX_ENTRY_BYTES = 64 * 1024 * 1024;
const MAX_TOTAL_BYTES = 256 * 1024 * 1024;
// Why a file could not be opened, in a sentence the person who uploaded it
// can act on. `code` is for callers that want to tell the cases apart; the
// message never names the machinery (a person can do nothing with "corrupt
// ZIP central directory" or a RangeError from a file cut short).
export class UnreadableDocument extends Error {
  constructor(code, message) {
    super(message);
    this.name = "UnreadableDocument";
    this.code = code;
  }
}
const tooBig = () => new UnreadableDocument("TOO_BIG", "This document unpacks to far more than any resume or letter does, so it was not opened.");
export const notADocument = () => new UnreadableDocument("NOT_A_DOCUMENT", "This file isn't a Word document Job Hound can open.");
const damaged = () => new UnreadableDocument("DAMAGED", "This Word document couldn't be opened. It may be damaged: open it in Word, save it again and use that copy.");
const locked = () => new UnreadableDocument("LOCKED", "This Word document is password-protected, so Job Hound can't open it. Save a copy without the password and use that.");

/**
 * Read every entry of a ZIP archive.
 * @param {Buffer} buf
 * @param {{maxEntryBytes?:number, maxTotalBytes?:number}} [limits]  how far it may unpack
 * @returns {Array<{name:string, data:Buffer, time:number, date:number}>} in archive order
 * @throws {UnreadableDocument} with a plain sentence, whatever is wrong with the file
 */
export function readZip(buf, limits = {}) {
  if (!Buffer.isBuffer(buf)) buf = Buffer.from(buf);
  try {
    return readEntries(buf, limits);
  } catch (e) {
    if (e instanceof UnreadableDocument) throw e;
    // Anything else is the file's own fault: an offset past its end (a file
    // cut short), a compressed part that does not decompress.
    throw damaged();
  }
}

function readEntries(buf, { maxEntryBytes = MAX_ENTRY_BYTES, maxTotalBytes = MAX_TOTAL_BYTES } = {}) {
  // The end-of-central-directory record sits in the last 22 bytes + an
  // optional comment of up to 64 KB.
  let end = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 22 - 0xffff); i--) {
    if (buf.readUInt32LE(i) === SIG_END) { end = i; break; }
  }
  if (end < 0) throw notADocument();          // no end-of-central-directory record: not a ZIP at all
  const count = buf.readUInt16LE(end + 10);
  let p = buf.readUInt32LE(end + 16);
  const out = [];
  let total = 0;
  for (let n = 0; n < count; n++) {
    if (buf.readUInt32LE(p) !== SIG_CENTRAL) throw damaged();   // the central directory is corrupt
    const flags = buf.readUInt16LE(p + 8);
    const method = buf.readUInt16LE(p + 10);
    const time = buf.readUInt16LE(p + 12);
    const date = buf.readUInt16LE(p + 14);
    const compSize = buf.readUInt32LE(p + 20);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const local = buf.readUInt32LE(p + 42);
    const name = buf.toString(flags & 0x800 ? "utf8" : "latin1", p + 46, p + 46 + nameLen);
    if (flags & 0x1) throw locked();                          // an encrypted entry
    if (buf.readUInt32LE(local) !== SIG_LOCAL) throw damaged(); // a corrupt local header
    const dataStart = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
    const raw = buf.subarray(dataStart, dataStart + compSize);
    let data;
    // Inflate no further than what is still allowed: the cap stops zlib
    // mid-stream, before the memory is spent, rather than checking after.
    const room = Math.min(maxEntryBytes, maxTotalBytes - total);
    if (method === 0) data = Buffer.from(raw);
    else if (method === 8) {
      try { data = inflateRawSync(raw, { maxOutputLength: Math.max(1, room) }); }
      catch (e) {
        if (e?.code === "ERR_BUFFER_TOO_LARGE" || e instanceof RangeError) throw tooBig();
        throw damaged();                                       // the compressed data is corrupt
      }
    } else throw damaged();                                    // a compression method Word never writes
    if (data.length > room) throw tooBig();
    total += data.length;
    out.push({ name, data, time, date });
    p += 46 + nameLen + extraLen + commentLen;
  }
  return out;
}

function dosStamp(d = new Date()) {
  return {
    time: (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1),
    date: ((d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate()
  };
}

/**
 * Write entries to a ZIP archive. Entries keep their order; `time`/`date`
 * default to now. Everything is DEFLATE-compressed except tiny parts, where
 * compression would only add bytes.
 * @param {Array<{name:string, data:Buffer|string, time?:number, date?:number}>} entries
 * @returns {Buffer}
 */
export function writeZip(entries) {
  const now = dosStamp();
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const e of entries) {
    const data = Buffer.isBuffer(e.data) ? e.data : Buffer.from(String(e.data), "utf8");
    const name = Buffer.from(e.name, "utf8");
    const deflated = data.length > 64 ? deflateRawSync(data) : null;
    const useDeflate = deflated && deflated.length < data.length;
    const body = useDeflate ? deflated : data;
    const crc = crc32(data);
    const time = e.time ?? now.time, date = e.date ?? now.date;

    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(SIG_LOCAL, 0);
    lh.writeUInt16LE(20, 4);              // version needed
    lh.writeUInt16LE(0x800, 6);           // flags: UTF-8 names
    lh.writeUInt16LE(useDeflate ? 8 : 0, 8);
    lh.writeUInt16LE(time, 10);
    lh.writeUInt16LE(date, 12);
    lh.writeUInt32LE(crc, 14);
    lh.writeUInt32LE(body.length, 18);
    lh.writeUInt32LE(data.length, 22);
    lh.writeUInt16LE(name.length, 26);
    lh.writeUInt16LE(0, 28);
    locals.push(lh, name, body);

    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(SIG_CENTRAL, 0);
    ch.writeUInt16LE(20, 4);              // version made by
    ch.writeUInt16LE(20, 6);              // version needed
    ch.writeUInt16LE(0x800, 8);
    ch.writeUInt16LE(useDeflate ? 8 : 0, 10);
    ch.writeUInt16LE(time, 12);
    ch.writeUInt16LE(date, 14);
    ch.writeUInt32LE(crc, 16);
    ch.writeUInt32LE(body.length, 20);
    ch.writeUInt32LE(data.length, 24);
    ch.writeUInt16LE(name.length, 28);
    ch.writeUInt32LE(offset, 42);
    centrals.push(ch, name);

    offset += 30 + name.length + body.length;
  }
  const cd = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(SIG_END, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(cd.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, end]);
}
