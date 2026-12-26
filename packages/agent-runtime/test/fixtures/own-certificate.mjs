// A certificate for "localhost" that nobody trusts, made anew each time: what
// an antivirus or an office network that inspects https shows for every site.
// Written out by hand (X.509 in DER), because Node can read one but not make one.
import { generateKeyPairSync, randomBytes, sign } from "node:crypto";

const der = (tag, ...parts) => {
  const body = Buffer.concat(parts.map(p => (Buffer.isBuffer(p) ? p : Buffer.from(p))));
  const n = body.length;
  return Buffer.concat([Buffer.from(n < 128 ? [tag, n] : n < 256 ? [tag, 0x81, n] : [tag, 0x82, n >> 8, n & 255]), body]);
};
const sequence = (...parts) => der(0x30, ...parts);
const oid = hex => der(0x06, Buffer.from(hex, "hex"));
const bits = bytes => der(0x03, [0], bytes);
const time = ms => der(0x18, `${new Date(ms).toISOString().replace(/[-:T]/g, "").slice(0, 14)}Z`);
const name = text => sequence(der(0x31, sequence(oid("550403"), der(0x0c, text))));   // commonName

/** → { key, cert } as PEM, good for a day either side of now */
export function ownCertificate() {
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const signedHow = sequence(oid("2a8648ce3d040302"));                                 // ecdsa-with-SHA256
  const day = 24 * 60 * 60 * 1000;
  const alsoFor = sequence(oid("551d11"), der(0x04, sequence(der(0x82, "localhost")))); // subjectAltName
  const isAuthority = sequence(oid("551d13"), der(0x01, [0xff]), der(0x04, sequence(der(0x01, [0xff]))));
  const body = sequence(
    der(0xa0, der(0x02, [2])), der(0x02, [1], randomBytes(8)), signedHow, name("Demo Inspection"),
    sequence(time(Date.now() - day), time(Date.now() + day)), name("Demo Inspection"),
    publicKey.export({ type: "spki", format: "der" }), der(0xa3, sequence(alsoFor, isAuthority))
  );
  const cert = sequence(body, signedHow, bits(sign("sha256", body, privateKey)));
  return {
    key: privateKey.export({ type: "pkcs8", format: "pem" }),
    cert: `-----BEGIN CERTIFICATE-----\n${cert.toString("base64").replace(/.{64}(?=.)/g, "$&\n")}\n-----END CERTIFICATE-----\n`
  };
}
