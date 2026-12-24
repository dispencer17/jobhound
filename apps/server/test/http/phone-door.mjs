// A door for phones, for tests: an HTTP listener on 127.0.0.1 whose requests
// reach the app's handler as if they had come over the network from a phone.
//
// The server tells a program on this computer from a phone by the address the
// connection came from (a caller can write its Host and forwarded headers, but
// not that). A test on one computer can only connect from 127.0.0.1, so this
// door shows the handler the socket a phone's request would have: the phone's
// own address as the remote end, this computer's Tailscale address as the
// local one. Everything else about the socket is the real one.
import { createHttpServer } from "../../src/app.mjs";

/** Where the made-up phone connects from, and the made-up Tailscale address of this computer it reaches. */
export const PHONE_ADDRESS = "100.90.80.70";
export const COMPUTER_TAILNET_ADDRESS = "100.101.102.103";

/** Make `req` look as if it came from a phone on the network. → req */
export function asFromPhone(req, { remoteAddress = PHONE_ADDRESS, localAddress = COMPUTER_TAILNET_ADDRESS } = {}) {
  const real = req.socket;
  const seen = new Proxy(real, {
    get(target, key) {
      if (key === "remoteAddress") return remoteAddress;
      if (key === "localAddress") return localAddress;
      const value = Reflect.get(target, key, target);
      return typeof value === "function" ? value.bind(target) : value;
    }
  });
  Object.defineProperty(req, "socket", { value: seen, configurable: true, writable: true });
  return req;
}

/**
 * Open a door to `handler` on 127.0.0.1 and a free port. → { port, close() }.
 * Every request through it reaches the handler as a phone's (asFromPhone).
 */
export async function phoneDoor(handler, opts) {
  // Made as the real phone listeners are (http/remote.mjs gets createHttpServer).
  const server = createHttpServer((req, res) => handler(asFromPhone(req, opts), res));
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen({ host: "127.0.0.1", port: 0 }, () => { server.off("error", reject); resolve(); });
  });
  // A test that stops the app without closing the door must not be kept running by it.
  server.unref();
  return {
    port: server.address().port,
    close: () => new Promise(resolve => {
      server.close(() => resolve());
      server.closeAllConnections?.();
    })
  };
}
