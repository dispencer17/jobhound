// Checking an update file's signature the way the installed app will, so a
// release never goes out with a signature the app would refuse.
//
// The app (tauri-plugin-updater, with the minisign-verify crate) takes the
// public key built into it and the "signature" of latest.json, both base64
// of minisign's text, and accepts the installer only when:
//   - the signature names the key's id,
//   - its Ed25519 signature is of the file's BLAKE2b-512 hash ("ED", what
//     tauri signs) or of the file itself ("Ed", the legacy kind, which the
//     app still allows),
//   - the global signature covers the signature and its trusted comment, and
//   - (requireSignedVersion) the trusted comment's "version:" field is the
//     version latest.json announces.
// This file does the same with Node's own Ed25519 and BLAKE2b. It reads only
// public keys and signatures; it has no use for a private key.
import crypto from "node:crypto";

/** Text as Tauri writes .pub and .sig files (base64 of minisign's lines) or the lines themselves → the lines. */
function linesOf(text) {
  let s = String(text ?? "").replace(/^\ufeff/, "").trim();
  if (!s.startsWith("untrusted comment:") && /^[A-Za-z0-9+/]+={0,2}$/.test(s)) s = Buffer.from(s, "base64").toString("utf8");
  // As Rust's lines(): split on \n, drop a \r before it.
  return s.split("\n").map(l => l.replace(/\r$/, ""));
}

function base64(line, what) {
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(line ?? "")) throw new Error(`${what} is not base64`);
  return Buffer.from(line, "base64");
}

/** A minisign public key → { keyId, key } (8 and 32 bytes). */
export function readPublicKey(text) {
  const lines = linesOf(text);
  if (!/^untrusted comment: /.test(lines[0] ?? "")) throw new Error("not a minisign public key: its first line is not an untrusted comment");
  const bin = base64(lines[1], "the public key's second line");
  if (bin.length !== 42) throw new Error(`not a minisign public key: ${bin.length} bytes, not 42`);
  if (bin.subarray(0, 2).toString("latin1") !== "Ed") throw new Error("not an Ed25519 minisign public key");
  return { keyId: bin.subarray(2, 10), key: bin.subarray(10, 42) };
}

/** A minisign signature → { prehashed, keyId, signature, trustedComment, globalSignature }. */
export function readSignature(text) {
  const lines = linesOf(text);
  if (!/^untrusted comment: /.test(lines[0] ?? "")) throw new Error("not a minisign signature: its first line is not an untrusted comment");
  const bin = base64(lines[1], "the signature's second line");
  const alg = bin.subarray(0, 2).toString("latin1");
  if ((alg !== "Ed" && alg !== "ED") || bin.length !== 74) throw new Error("not an Ed25519 minisign signature");
  if (!(lines[2] ?? "").startsWith("trusted comment: ")) throw new Error("not a minisign signature: no trusted comment line");
  const global = base64(lines[3], "the global signature");
  if (global.length !== 64) throw new Error("not a minisign signature: the global signature is not 64 bytes");
  return {
    prehashed: alg === "ED",
    keyId: bin.subarray(2, 10),
    signature: bin.subarray(10, 74),
    trustedComment: lines[2].slice("trusted comment: ".length),
    globalSignature: global
  };
}

/** A key id as minisign prints it: the 8 bytes as a little-endian number, in upper-case hex. */
export function keyIdText(id) {
  return Buffer.from(id).reverse().toString("hex").toUpperCase();
}

/** The version a trusted comment names (Tauri writes "timestamp:…\tfile:…\tversion:…"), or null. */
export function signedVersion(trustedComment) {
  for (const field of String(trustedComment).split("\t")) if (field.startsWith("version:")) return field.slice("version:".length);
  return null;
}

/**
 * Check `data` against a signature and a public key, as the app does.
 * → { ok: true, keyId, version, trustedComment, prehashed } or { ok: false, problem }.
 */
export function verifySignature(data, signatureText, publicKeyText) {
  let pk;
  let sig;
  try { pk = readPublicKey(publicKeyText); } catch (e) { return { ok: false, problem: `the public key cannot be read (${e.message})` }; }
  try { sig = readSignature(signatureText); } catch (e) { return { ok: false, problem: `the signature cannot be read (${e.message})` }; }
  if (!pk.keyId.equals(sig.keyId)) {
    return { ok: false, problem: `it was signed with another key (${keyIdText(sig.keyId)}, not ${keyIdText(pk.keyId)})` };
  }
  const key = crypto.createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x: pk.key.toString("base64url") }, format: "jwk" });
  const message = sig.prehashed ? crypto.createHash("blake2b512").update(data).digest() : data;
  if (!crypto.verify(null, message, key, sig.signature)) return { ok: false, problem: "its signature does not match the file" };
  if (!crypto.verify(null, Buffer.concat([sig.signature, Buffer.from(sig.trustedComment, "utf8")]), key, sig.globalSignature)) {
    return { ok: false, problem: "its trusted comment was changed after signing (the global signature does not cover it)" };
  }
  return { ok: true, keyId: keyIdText(pk.keyId), version: signedVersion(sig.trustedComment), trustedComment: sig.trustedComment, prehashed: sig.prehashed };
}
