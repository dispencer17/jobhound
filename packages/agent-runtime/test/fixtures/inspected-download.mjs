// Downloads an installer from a site on this computer whose certificate Node
// does not trust, with the real fetch, and prints what came of it. A process
// of its own, because whom Node trusts is set for a whole process.
// The argument: what "the certificates the computer trusts" are made to be.
//   trusted    they hold the site's       untrusted  they do not
//   old-node   Node cannot be told        broken     they cannot be read
import https from "node:https";
import tls from "node:tls";
import { downloadInstaller } from "../../src/setup.mjs";
import { ownCertificate } from "./own-certificate.mjs";

const [, , system] = process.argv;
const site = ownCertificate();
const real = tls.getCACertificates;
let looked = 0;
tls.getCACertificates = kind => {
  if (kind !== "system") return real(kind);
  looked++;
  if (system === "broken") throw new Error("the certificate store cannot be read");
  return system === "trusted" ? [site.cert] : [];
};
if (system === "old-node") delete tls.setDefaultCACertificates;

const server = https.createServer(site, (req, res) => { res.end("Write-Output 1"); });
await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
const out = [];
for (let i = 0; i < 2; i++) {
  try { out.push(String(await downloadInstaller(`https://localhost:${server.address().port}/install.ps1`))); }
  catch (err) { out.push({ reason: err.reason, message: err.message.replace(/:\d+/, "") }); }
}
const kept = tls.getCACertificates("default").length;
console.log(JSON.stringify({ out, looked, kept }));
server.closeAllConnections();
server.close();
