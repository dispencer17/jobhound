#!/usr/bin/env node
// Quick diagnostic script: inspect all local AI subscription providers and
// list live discovered models (uses 0 model tokens).
// Usage: node packages/agent-runtime/src/cli-check.mjs
import { AgentRuntime } from "./index.mjs";

const runtime = new AgentRuntime();
console.log("Scanning local AI subscription providers...\n");
// A diagnostic can afford to wait longer than a UI: give slow starters 30 s.
const cat = await runtime.catalog({ refresh: true, probeTimeoutMs: 30000 });

const BADGES = {
  ready: "[READY]",
  installed: "[INSTALLED]",
  auth_required: "[LOGIN NEEDED]",
  not_installed: "[NOT INSTALLED]",
  no_models: "[NO MODELS]",
  disabled: "[DISABLED]",
  error: "[ERROR]"
};

for (const p of cat.providers) {
  const badge = BADGES[p.status] || `[${String(p.status).toUpperCase()}]`;
  console.log(`${badge.padEnd(16)} ${p.displayName} (${p.id})`);
  // binarySource (where a driver reports it): custom, bundled, path or none.
  if (p.binaryPath) console.log(`                 binary: ${p.binaryPath}${p.binarySource ? ` (${p.binarySource})` : ""}`);
  if (p.status === "not_installed") console.log(`                 install: ${p.installHint}`);
  if (p.status === "auth_required") console.log(`                 login:   ${p.loginHint}`);
  if (p.error) console.log(`                 note:    ${p.error}`);
  if (p.models.length) {
    console.log(`                 models (${p.models.length}):`);
    for (const m of p.models) {
      const eff = m.efforts.length ? ` [efforts: ${m.efforts.join(", ")}]` : "";
      console.log(`                   - ${m.displayName} (${m.id})${m.isDefault ? " *default" : ""}${eff}`);
    }
  }
  console.log();
}

// No process.exit() here on purpose: a provider that ran out of time is still
// being checked in the background, and its driver must be left to close the
// CLI it started. The script ends by itself once that has happened.
