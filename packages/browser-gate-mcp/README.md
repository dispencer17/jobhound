# `@job-hound/browser-gate-mcp`

An MCP server (stdio) that any agent runtime can be given as its browser. Underneath it starts `@playwright/mcp` privately, shows the agent only the allowed tools, and puts every call through one gate. The promise: whatever the model decides, **before the candidate approves** it cannot send the application, upload a file that was not chosen, run its own script in the page, or open a page on this computer or its private network.

The gate decides from what it can verify, never from the model's own words: before approval a click needs a snapshot ref, and the proxy looks at the element behind it itself (through upstream `browser_evaluate`, which the agent never sees). A button that sends a form, a final word on a button ("Submit", "Send", "Confirm", "1-Click Apply", …) and a "Quick Apply" that is not plainly a link to the form on another page are refused until approval. Enter, Space and key chords are refused too; a dialog can only be dismissed.

Run it as `node packages/browser-gate-mcp/src/server.mjs`, configured through its environment.

## Environment

| Variable | Meaning |
| --- | --- |
| `BROWSER_GATE_TASK_DIR` | the task folder: the browser's working folder, where the chosen documents are |
| `BROWSER_GATE_ALLOWED_DOCS` | JSON array of absolute paths (or `{ path, sha256 }`) that may be uploaded. Their content is pinned at start-up and checked at every upload |
| `BROWSER_GATE_PLAYWRIGHT_ARGS` | JSON array of arguments for `@playwright/mcp` (for example `--browser`, `--user-data-dir`, `--output-dir`). `--port` and `--host`, or a `--config` file whose `server` section sets them, stop the proxy: they would serve the browser over HTTP, past the gate |
| `BROWSER_GATE_PLAYWRIGHT_CLI` | path to `@playwright/mcp`'s `cli.js` (default: the installed package) |
| `BROWSER_GATE_APPROVAL_URL` | the approval route, asked before every gated action |
| `BROWSER_GATE_TOKEN` | the bearer token for that route |
| `BROWSER_GATE_PREAPPROVED` | `"1"` only when the user switched review off; anything else is not approval |
| `BROWSER_GATE_CALL_TIMEOUT_MS` | how long one browser call may take (default 120000) |
| `BROWSER_GATE_APPROVAL_FILE`, `BROWSER_GATE_TASK_ID`, `BROWSER_GATE_APPROVAL_NONCE` | a fallback for a host with no server, used only when no URL is set |

The browser process never receives the means to approve (`BROWSER_GATE_TOKEN`, `BROWSER_GATE_APPROVAL_URL`, `BROWSER_GATE_APPROVAL_FILE`, `BROWSER_GATE_APPROVAL_NONCE`), nor any `PLAYWRIGHT_MCP_*` variable: inherited from the shell, those would override the checked arguments (an HTTP port, another browser, an unseen config file).

## The approval route

Before each gated action (click, type, key press, form fill, option select, dialog) the proxy sends `GET <BROWSER_GATE_APPROVAL_URL>` with `Authorization: Bearer <BROWSER_GATE_TOKEN>`. Only HTTP 200 with a JSON object whose `approved` is boolean `true` unlocks, and only for that one call. Any other status, a redirect (never followed), bad JSON, an answer over 64 KB or slower than 5 s, or no server at all keeps the lock on. With no approval source configured, the final step stays locked for the whole session.

In Job Hound the route is the local server's `GET /internal/tasks/<task id>/approved`, and the token is the task's own key.

## Tools

The allowlist (`ALLOWED_PLAYWRIGHT_TOOLS` in `src/gate.mjs`) names a few tools the pinned `@playwright/mcp` 0.0.83 does not have; each is kept only because it is harmless where it exists, under the same checks as the tool it resembles. `browser_reload` is left out on purpose: Chromium re-sends a POST on reload without asking, so after the approved submit it could send the application twice. Re-check the list on every upgrade of `@playwright/mcp`.

## Known limits

- The page is asked about itself. A page built to lie (patched DOM methods, an element swapped between the look and the click, closed shadow roots) can fool the look; the gate defends an honest job site against a confused or prompt-injected model.
- The token sits in this process's environment. An agent that also had a shell tool could read it, so the host must keep the agent's own shell off during an apply run (`@job-hound/agent-runtime` does under `allow-mcp` with no built-ins).
- The real-browser suite (`test/real-browser.test.mjs`) runs only with `BROWSER_GATE_REAL_BROWSER=1` and Chrome installed.
