// Whose word this process takes for it that an https site is the real one.
import tls from "node:tls";

let asked = false;

/**
 * Make this process trust the certificate authorities the computer trusts (the
 * Windows certificate store, the macOS keychain), besides the ones Node comes
 * with. An antivirus or an office network that inspects https shows a
 * certificate of its own for every site and puts its authority in that list:
 * browsers go on working, while Node refuses every download.
 *
 * For the whole process, because Node's fetch cannot be told for one request,
 * and from the next connection on. Done once; every later call does nothing.
 * It takes some 40 ms, so call it just before a download, not at start.
 *
 * Node before 22.19 (or 24.5) has no way to do it, and a computer's list may
 * be unreadable: then Node's own authorities stay the only ones.
 */
export function trustSystemCertificates() {
  if (asked) return;
  asked = true;
  try {
    // "default" is what is trusted now, NODE_EXTRA_CA_CERTS included.
    const all = new Set([...tls.getCACertificates("default"), ...tls.getCACertificates("system")]);
    tls.setDefaultCACertificates([...all]);
  } catch { /* as it was */ }
}
