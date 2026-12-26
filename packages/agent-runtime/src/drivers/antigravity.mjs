// Google Antigravity (`agy acp`) and Gemini CLI (`gemini --acp`) provider
// drivers. Both speak standard ACP over stdio via acp-adapter.mjs.
import { locateBinary, defaultCliDirs } from "../binary.mjs";
import { createAcpAdapter } from "./acp-adapter.mjs";
import { RuntimeError } from "../contracts.mjs";

// Pay-as-you-go API keys would bill the API instead of the user's Google
// subscription sign-in; both CLIs prefer a key when one is in the environment.
const API_KEY_VARS = Object.freeze(["GEMINI_API_KEY", "GOOGLE_API_KEY"]);

function inspectWith(driver, located, loginArgs = null) {
  return {
    id: driver.id,
    displayName: driver.displayName,
    protocol: driver.protocol,
    installed: !!located.path,
    binaryPath: located.path,
    installHint: driver.installHint,
    loginHint: driver.loginHint,
    loginCommand: located.path && loginArgs ? { command: located.path, args: loginArgs } : null,
    // A configured path that is wrong is said so, rather than "not installed".
    ...(located.error ? { error: located.error } : {})
  };
}

export const AntigravityDriver = {
  id: "antigravity",
  displayName: "Google Antigravity (Gemini / Neon)",
  protocol: "acp",
  description: "Uses your Google Antigravity subscription via `agy acp` (includes Gemini 4 Neon and other Antigravity models).",
  installHint: process.platform === "win32"
    ? "PowerShell: irm https://antigravity.google/cli/install.ps1 | iex"
    : "See https://antigravity.google/docs/getting-started",
  // Both are real: running `agy` with no arguments signs in (agy's own
  // message), and `agy acp --login` is its terminal sign-in for machines
  // without a browser (agy 1.5.26 changelog and `agy acp --help`).
  loginHint: "Run `agy` in a terminal once and sign in with Google (no browser, e.g. over SSH: `agy acp --login`).",
  installer: Object.freeze({
    win32: Object.freeze({ url: "https://antigravity.google/cli/install.ps1", from: "antigravity.google" })
  }),
  pathVariable: "AGY_BINARY",
  apiKeyVars: API_KEY_VARS,
  // `agy login` opens the browser and also reads a code (or the whole address
  // the browser ended up at) for when that does not find its way back.
  signInTakesCode: true,

  locate(config = {}) {
    return locateBinary({
      names: ["agy"],
      customPath: config.binaryPath || process.env.AGY_BINARY || "",
      extraDirs: defaultCliDirs("antigravity")
    });
  },

  resolve(config = {}) {
    return this.locate(config).path;
  },

  inspect(config = {}) {
    return inspectWith(this, this.locate(config), ["login"]);
  },

  create(config = {}) {
    const located = this.locate(config);
    if (!located.path) {
      throw new RuntimeError(
        located.error || `Antigravity CLI (agy) wasn't found. ${this.installHint}`,
        { kind: "not_installed", provider: this.id }
      );
    }
    const args = Array.isArray(config.args) && config.args.length ? config.args : ["acp"];
    return createAcpAdapter({
      providerId: this.id,
      binary: located.path,
      args,
      stripEnv: config.keepApiKeys ? [] : API_KEY_VARS,
      // An update check at start-up can hold up `initialize`; T3 Code starts
      // its agy the same way. A host can still override it through config.env.
      extraEnv: { AGY_CLI_DISABLE_AUTO_UPDATE: "true", ...(config.env || {}) },
      loginHint: this.loginHint
      // fetchKindIsWeb stays false: agy groups browser navigation, URL reads
      // and MCP tools in one permission category, and which of them it sends
      // as kind "fetch" could not be checked without a signed-in agy.
    });
  }
};

// yargs (strict mode in every Gemini CLI release that has ACP) answers an
// unknown flag with "Unknown argument: acp" and its usage text, which lists
// --experimental-acp on releases that only know the old flag.
const refusedAcpFlag = (stderr) => /unknown argument/i.test(stderr) || /--experimental-acp/.test(stderr);

export const GeminiCliDriver = {
  id: "gemini-cli",
  displayName: "Google Gemini CLI",
  protocol: "acp",
  description: "Uses Google Gemini CLI (`gemini --acp`) with your Google account.",
  installHint: "npm install -g @google/gemini-cli",
  loginHint: "Run `gemini` in a terminal once and sign in with your Google account.",
  // Google moved personal plans from Gemini CLI to Antigravity (June 2026), so
  // someone who does not have it already is better off with that one. There is
  // no installer to run (npm only) and no command that only signs in.
  offered: false,
  pathVariable: "GEMINI_CLI_BINARY",
  apiKeyVars: API_KEY_VARS,
  signInTakesCode: false,

  locate(config = {}) {
    return locateBinary({
      names: ["gemini"],
      customPath: config.binaryPath || process.env.GEMINI_CLI_BINARY || "",
      extraDirs: defaultCliDirs("gemini")
    });
  },

  resolve(config = {}) {
    return this.locate(config).path;
  },

  inspect(config = {}) {
    return inspectWith(this, this.locate(config));
  },

  create(config = {}) {
    const located = this.locate(config);
    if (!located.path) {
      throw new RuntimeError(
        located.error || `Gemini CLI (gemini) wasn't found. ${this.installHint}`,
        { kind: "not_installed", provider: this.id }
      );
    }
    const custom = Array.isArray(config.args) && config.args.length ? config.args : null;
    return createAcpAdapter({
      providerId: this.id,
      binary: located.path,
      // --acp is the current flag (Gemini CLI 0.45+); --experimental-acp is
      // deprecated ("use --acp instead") and is tried only when an older
      // release refuses --acp. Arguments the host set are used as given.
      args: custom || ["--acp"],
      fallbackArgs: custom ? null : ["--experimental-acp"],
      useFallback: refusedAcpFlag,
      stripEnv: config.keepApiKeys ? [] : API_KEY_VARS,
      extraEnv: config.env || {},
      loginHint: this.loginHint,
      // In Gemini CLI (0.73.0 bundle) the only tool of kind "fetch" is
      // web_fetch, so "allow-web" may approve that kind here.
      fetchKindIsWeb: true
    });
  }
};
