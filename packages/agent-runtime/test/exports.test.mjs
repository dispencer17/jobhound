// What a host can import from the package root. Hosts must not have to reach
// into src/drivers/ for the helpers that explain a driver's decisions.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import * as runtime from "../src/index.mjs";
import * as claude from "../src/drivers/claude.mjs";
import * as acp from "../src/drivers/acp-adapter.mjs";
import * as codex from "../src/drivers/codex.mjs";

describe("package root exports", () => {
  it("the Claude driver's classifier and executable lookup are exported", () => {
    for (const name of ["classifyClaudeTool", "locateClaudeExecutable", "bundledClaudeExecutable", "explainClaudeFailure"]) {
      assert.equal(typeof runtime[name], "function", name);
      assert.equal(runtime[name], claude[name], `${name} is the driver's own function`);
    }
  });

  it("the ACP permission classifier, option picker and mode reader are exported", () => {
    for (const name of ["classifyAcpPermission", "pickPermissionOption", "parseAcpModeState"]) {
      assert.equal(typeof runtime[name], "function", name);
      assert.equal(runtime[name], acp[name], `${name} is the adapter's own function`);
    }
  });

  it("Codex's built-in tool names are exported", () => {
    assert.equal(runtime.CODEX_BUILTIN_TOOLS, codex.CODEX_BUILTIN_TOOLS);
    assert.equal(runtime.CODEX_BUILTIN_TOOLS.shell, "commandExecution");
    assert.ok(Object.isFrozen(runtime.CODEX_BUILTIN_TOOLS));
  });

  it("the actions and reasons of startSetup are exported", () => {
    assert.ok(Object.isFrozen(runtime.SETUP_ACTIONS) && Object.isFrozen(runtime.SETUP_REASONS));
    assert.equal(typeof runtime.AgentRuntime.prototype.startSetup, "function");
  });

  it("the names that were exported before are all still there", () => {
    for (const name of [
      "AgentRuntime", "DEFAULT_STRUCTURED_TIMEOUT_MS", "ProviderRegistry", "BUILT_IN_DRIVERS", "PROVIDER_STATUSES",
      "RuntimeError", "S", "normalizeModel", "normalizeMcpServers", "mcpServerNamesOf", "parseMcpToolName", "normalizeSelection",
      "createDeferred", "PERMISSION_POLICIES", "PERMISSION_KINDS", "decidePermission",
      "extractJSON", "extractJSONCandidates", "extractJSONForSchema", "validateJsonSchema", "assertSchemaSupported",
      "findUnsupportedSchemaKeywords", "structuredPromptEnvelope", "buildRepairPrompt", "REPAIR_OUTPUT_LIMIT",
      "resolveBinary", "locateBinary", "subfoldersNewestFirst", "windowsExecutableExtensions", "defaultCliDirs", "spawnSpec",
      "spawnCli", "killProcessTree", "cleanEnv", "JsonRpcStdioClient", "JsonRpcError",
      "createAcpAdapter", "parseAcpSessionCatalog", "toAcpMcpServers", "AntigravityDriver", "GeminiCliDriver",
      "CodexDriver", "createCodexAdapter", "ClaudeDriver", "createClaudeAdapter"
    ]) {
      assert.notEqual(runtime[name], undefined, name);
    }
  });
});
