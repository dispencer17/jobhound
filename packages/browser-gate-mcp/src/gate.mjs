// Policy gate for safe automated job applications — enforced inside the MCP
// proxy layer so EVERY AI provider (Claude, Antigravity/Gemini, Codex) gets the
// exact same code-enforced guarantees without relying on provider-specific
// tool hooks.
//
// The promise: whatever the model decides, before the candidate approves it
// cannot send the application, upload a file that was not chosen, or run its
// own script in the page.
//
// One rule runs through this file: the gate decides from what it can verify,
// never from the model's own words. The model's description of a click is
// free text; the thing that gets clicked is chosen by `target`. So before
// approval a target must be a snapshot ref, and the proxy looks at the element
// behind that ref itself (src/observe.mjs) and passes what it saw in as
// `ctx.observed`. With nothing observed the gate refuses.
import { resolve } from "node:path";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { checkBrowserUrl, landedUrlReason } from "./net.mjs";
import { isTargetFacts, isFocusFacts } from "./observe.mjs";

// Some names here are not in the pinned @playwright/mcp (0.0.83): they are
// kept for a later version only because each is harmless there, under the
// same checks as the tool it resembles. Re-check them on every upgrade.
//   browser_navigate_forward  history, like browser_navigate_back: a page
//                             already visited (Chromium does not re-send a
//                             form for a history step; it asks first).
//   browser_check, _uncheck   approval-gated and refs only before approval;
//                             Playwright's setChecked refuses an element that
//                             is not a checkbox, radio or switch.
//   browser_press_sequentially approval-gated: before approval only into a
//                             text field that has the focus, no line breaks.
//   browser_verify_*          read-only checks of the page.
// browser_reload is left out on purpose: Chromium's reload re-sends a POST
// without asking, so after the approved submit it could send the
// application a second time. browser_navigate to the address is a plain GET.
export const ALLOWED_PLAYWRIGHT_TOOLS = new Set([
  "browser_navigate", "browser_navigate_back", "browser_navigate_forward",
  "browser_snapshot", "browser_find", "browser_click", "browser_type", "browser_press_sequentially",
  "browser_fill_form", "browser_select_option", "browser_check", "browser_uncheck", "browser_press_key",
  "browser_hover", "browser_wait_for", "browser_file_upload", "browser_take_screenshot", "browser_tabs",
  "browser_handle_dialog", "browser_close", "browser_resize",
  "browser_verify_element_visible", "browser_verify_list_visible", "browser_verify_text_visible", "browser_verify_value"
]);

/**
 * Tools whose verdict depends on whether the candidate has approved. The
 * proxy asks the approval source once before each call to one of these, and
 * never for the others (opening a page or taking a snapshot is the same
 * before and after approval).
 */
export const APPROVAL_GATED_TOOLS = new Set([
  "browser_click", "browser_hover", "browser_type", "browser_press_sequentially", "browser_press_key",
  "browser_fill_form", "browser_select_option", "browser_check", "browser_uncheck", "browser_handle_dialog"
]);

// Kept for hosts that imported it. It is the old gate's pattern and is still
// applied to the model's own description of a click, as a second line of
// defence; the real decision is made by the word lists below on the observed
// element.
export const SUBMIT_RE = /\bsubmit\b|\bsend\b|complete (my |your )?application|finish(ed)? (my |your )?application/i;

/** What @playwright/mcp treats as a snapshot ref; anything else is a selector (tab.ts targetLocators). */
export const SNAPSHOT_REF_RE = /^(f\d+)?e\d+$/;

// ---------------------------------------------------------------------------
// Words on buttons.
//
// Text is flattened first (plain()): camelCase and snake_case are split,
// accents are dropped, case is ignored — so "SubmitApplication", "submit_app"
// and "Bewerbung ABSENDEN" all match.

function plain(text) {
  return String(text ?? "")
    .replace(/([\p{Ll}\p{N}])(\p{Lu})/gu, "$1 $2")
    .normalize("NFKD").replace(/\p{M}+/gu, "")
    .replace(/[_\-‐-―.\/\\|:&+]+/g, " ")
    .toLowerCase().replace(/\s+/g, " ").trim();
}
const escapeRe = s => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * Build a matcher from: `stems` (regex pieces, ASCII), `words` (whole words in
 * any alphabet) and `bits` (text with no word breaks, such as Japanese, found
 * anywhere).
 */
function matcher({ stems = [], words = [], bits = [] }) {
  const alternatives = [...stems, ...words.map(w => escapeRe(plain(w)))];
  const re = alternatives.length ? new RegExp(`(?<![\\p{L}\\p{N}])(?:${alternatives.join("|")})(?![\\p{L}\\p{N}])`, "u") : null;
  const parts = bits.map(plain);
  return text => {
    const t = plain(text);
    return (!!re && re.test(t)) || parts.some(p => t.includes(p));
  };
}

// Always the final step: sending. "1-Click Apply" and its kin send the
// profile a signed-in candidate saved on a job board, with no form at all;
// the browser profile persists between tasks, so that sign-in is often there.
const SENDS = matcher({
  stems: ["(?:re)?submit\\p{L}*", "send(?:s|ing)?", "complet\\p{L}* (?:my |your |the )?application", "finish\\p{L}* (?:my |your |the )?application",
    "(?:1|one) ?click", "instant(?:ly)? appl\\p{L}*"],
  words: ["absenden", "abschicken", "senden", "einreichen", "enviar", "envoyer", "soumettre", "invia", "inviare",
    "verzenden", "versturen", "indienen", "skicka", "indsend", "wyślij", "отправить"],
  bits: ["送信", "提出", "提交", "发送", "發送", "제출", "보내기"]
});
// "Apply": opens the form on most sites, sends it on some.
const APPLY = {
  stems: ["appl(?:y|ies|ying)"],
  words: ["bewerben", "bewirb", "postular", "postularme", "postúlate", "aplicar", "solicitar", "postuler", "candidatar",
    "candidati", "candidarsi", "solliciteren", "solliciteer", "ansök", "ansøg", "søk", "aplikuj", "откликнуться"],
  bits: ["応募", "申请", "申請", "지원"]
};
const APPLIES = matcher(APPLY);
// "Quick Apply": on Seek a link that opens the application form, on other
// boards (ZipRecruiter) a button that sends the saved profile at once. The
// gate can't tell which until it is too late, so it is final unless it is
// plainly a link to the form on another page (see leadsToAnotherPage).
const QUICK = matcher({ stems: ["quick ?appl\\p{L}*"] });
// Other words that usually end something.
const ENDS = matcher({
  stems: ["confirm\\p{L}*", "finish\\p{L}*", "done", "complet(?:e|es|ed|ing)"],
  words: ["bestätigen", "fertig", "abschließen", "abschliessen", "confirmar", "finalizar", "terminar", "confirmer", "terminer",
    "valider", "concluir", "conferma", "termina", "bevestigen", "voltooien", "bekräfta", "bekræft", "zatwierdź",
    "подать", "подтвердить", "завершить"],
  bits: ["確認", "确认", "完了", "完成", "확인", "완료"]
});
// Labels of buttons that move between the pages of a form without sending it.
const STEPS = matcher({
  stems: ["next", "continue", "back", "previous", "prev", "save\\p{L}*", "add", "upload", "attach", "remove", "delete", "edit",
    "change", "search", "review", "preview", "skip", "cancel", "close", "sign in", "log in", "login", "sign up", "register",
    "select", "choose", "browse", "autofill", "import", "more"],
  words: ["weiter", "zurück", "speichern", "hinzufügen", "hochladen", "suchen", "siguiente", "continuar", "atrás", "anterior",
    "guardar", "añadir", "agregar", "subir", "buscar", "suivant", "continuer", "retour", "précédent", "enregistrer", "ajouter",
    "rechercher", "próximo", "seguinte", "voltar", "salvar", "adicionar", "avanti", "indietro", "salva", "aggiungi", "carica",
    "continua", "volgende", "verder", "terug", "vorige", "opslaan", "toevoegen", "nästa", "fortsätt", "tillbaka", "spara",
    "næste", "neste", "fortsæt", "fortsett", "tilbage", "tilbake", "gem", "lagre", "dalej", "wstecz", "zapisz",
    "далее", "назад", "сохранить"],
  bits: ["次へ", "戻る", "保存", "下一步", "上一步", "继续", "繼續", "다음", "이전", "저장"]
});

// A page that shows this many fields, or any file input, is an application
// form rather than a posting with a search box and a newsletter sign-up.
const FORM_FIELD_COUNT = 3;

const NOT_YET = "Not yet: the candidate hasn't approved this application. Take review.png and call request_review first.";

const withoutHash = url => String(url).split("#")[0];

/**
 * True only for a plain link to another web page: an <a> the page does not
 * call a button, whose address (as the browser resolved it) is http(s) and is
 * not a spot on the page it sits on. Following it opens that page, as
 * browser_navigate would; anything else may run the page's own script.
 */
function leadsToAnotherPage(seen) {
  if (seen.tag !== "a" || (seen.role !== "" && seen.role !== "link")) return false;
  if (typeof seen.href !== "string" || !/^https?:\/\//i.test(seen.href)) return false;
  return withoutHash(seen.href) !== withoutHash(seen.doc);
}

// ---------------------------------------------------------------------------
// Keys.

const MOVE_KEYS = new Set(["Tab", "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "Escape", "Backspace", "Delete", "Home", "End", "PageUp", "PageDown"]);

/** Split "Shift+Tab" the way Playwright does ("+" alone and "Shift++" are the plus key). */
function splitKeys(text) {
  const keys = [];
  let building = "";
  for (const ch of text) {
    if (ch === "+" && building) { keys.push(building); building = ""; }
    else building += ch;
  }
  keys.push(building);
  return keys;
}

/**
 * Before approval only keys that cannot activate anything are let through.
 * An allowlist, with no trimming: Playwright maps "\n" and "\r" to Enter, a
 * trimmed "\n" is an empty string, Space presses a focused button and
 * Alt+<letter> can fire a button's access key.
 */
function keyIsHarmless(key) {
  if (typeof key !== "string" || !key) return false;
  const parts = splitKeys(key);
  if (parts.length === 2) return parts[0] === "Shift" && parts[1] === "Tab";
  if (parts.length !== 1) return false;
  const k = parts[0];
  if (MOVE_KEYS.has(k)) return true;
  // One printable character with no modifier: type-ahead in a custom
  // dropdown. A bare character does not press a button.
  return [...k].length === 1 && !/[\s\p{C}\p{Z}]/u.test(k);
}

// ---------------------------------------------------------------------------

const isPlainObject = v => v !== null && typeof v === "object" && !Array.isArray(v);

function sha256File(path) {
  const data = readFileSync(path);
  return { size: data.length, sha256: createHash("sha256").update(data).digest("hex") };
}

// Screenshots are the only file the agent may name (review.png,
// confirmation.png): a bare image name, no folders, no drive, no stream.
const SCREENSHOT_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9 ._-]{0,80}\.(png|jpe?g|webp)$/i;

/**
 * Create the decision function for one application's browser calls.
 *
 * @param {{
 *   taskDir: string,
 *   docs?: Array<{ path: string, sha256?: string }>,
 *   isApproved?: () => boolean,
 *   log?: (line: string) => void,
 *   serverName?: string | string[]
 * }} opts
 *   docs       the exact files that may be uploaded. Their content is pinned
 *              when the gate is created (or to `sha256` when the host gives
 *              one) and checked again at every upload.
 *   isApproved must return boolean true, synchronously. Anything else —
 *              "true", 1, a Promise — counts as not approved. A host whose
 *              answer is asynchronous resolves it first and passes it as
 *              `ctx.approved`.
 *   serverName the MCP server name(s) whose `mcp__<name>__` prefix is accepted
 *              in front of a tool name (default "playwright"; "" for bare
 *              names only). Tools of any other server are refused: the host's
 *              own tools are not routed through this gate.
 *
 * The returned function is `(toolName, args, ctx?) => verdict`:
 *   ctx.approved  this call's approval answer (boolean true to unlock)
 *   ctx.observed  { target?, focus? } — what the proxy saw in the page
 *   verdict       { allow: true, args } — forward exactly `args`, or
 *                 { allow: false, reason, needs? } — `needs` says which
 *                 observation would let the gate decide:
 *                 { kind: "target", target } or { kind: "focus" }.
 */
export function createBrowserGate({ taskDir, docs = [], isApproved, log = () => {}, serverName = "playwright" } = {}) {
  const prefixes = (Array.isArray(serverName) ? serverName : [serverName]).filter(n => typeof n === "string" && n).map(n => `mcp__${n}__`);

  // The upload allowlist: path (compared without case, as the old gate did)
  // and the content it had when the task started.
  const uploads = new Map();
  for (const d of Array.isArray(docs) ? docs : []) {
    if (!d || typeof d.path !== "string" || !d.path) continue;
    const path = resolve(d.path);
    let pin = null;
    if (typeof d.sha256 === "string" && /^[0-9a-f]{64}$/i.test(d.sha256)) pin = { sha256: d.sha256.toLowerCase() };
    else {
      try { pin = sha256File(path); } catch { pin = null; }
      if (!pin) log(`! ${path} is on the upload list but could not be read at start-up; it will not be uploadable`);
    }
    uploads.set(path.toLowerCase(), { path, pin });
  }
  const docList = () => [...uploads.values()].map(u => u.path).join(" | ") || "(none)";

  // What the agent has done so far in this session. Only used to tell the
  // opening "Apply" click from a final one; set when a call is allowed, which
  // errs on the strict side.
  let enteredData = false;
  let steppedForm = false;

  function approvedNow(ctx) {
    if (ctx.approved !== undefined) return ctx.approved === true;
    if (typeof isApproved !== "function") return false;
    try { return isApproved() === true; } catch { return false; }
  }

  /**
   * An element that lives in a document on this machine or its private
   * network: a job page that embeds the local Job Hound page (where the
   * candidate approves) in a frame. The navigation checks never see a frame's
   * address, so the proxy reports it with the element. Refusal reason or null.
   */
  function frameRefusal(seen) {
    const why = landedUrlReason(seen.doc);
    if (!why) return null;
    let where = seen.doc;
    try { where = new URL(seen.doc).host || seen.doc; } catch { /* keep the text */ }
    return `this element is inside a frame that shows ${where} (${why}), a page on this computer or its private network, ` +
      "which the agent's browser may not use. Stay on the job site's own fields.";
  }

  /** Verdict for an unapproved click, from the observed element. Returns a refusal reason or null. */
  function clickRefusal(seen, described) {
    const isButtonInput = seen.tag === "input" && ["submit", "image", "button", "reset"].includes(seen.type);
    const isField = (seen.tag === "input" && !isButtonInput) || seen.tag === "textarea" || seen.tag === "select" || seen.tag === "option";
    // Clicking a field focuses or toggles it. Its label is not an action,
    // so "Send me job alerts" on a checkbox is fine.
    if (isField) return null;

    // A box around a send button: the click lands in the middle of the box,
    // which may be the button, and the box's own text says nothing reliable
    // about which button that is.
    if (seen.wraps > 0) {
      return "this ref is a container with a button inside it that sends a form, so the gate can't tell what the click would press. " +
        "Use the ref of the button itself.";
    }

    const label = seen.labels.join(" | ");
    const shown = label.replace(/\s+/g, " ").trim().slice(0, 60) || "(no text)";
    if (SENDS(label) || SENDS(seen.ids.join(" | ")) || SENDS(described) || SUBMIT_RE.test(described)) return NOT_YET;

    const formOnPage = seen.fileInputs > 0 || seen.fields >= FORM_FIELD_COUNT;
    const opening = !enteredData && !steppedForm && !formOnPage && (!seen.submitter || seen.formFields === 0);
    if (ENDS(label)) {
      return `"${shown}" may be the final step, and the candidate hasn't approved this application. Take review.png and call request_review first.`;
    }
    // When in doubt it is final: allowed only as the opening click (nothing
    // filled in, no form on the page) on a plain link to another page.
    if (QUICK(label) || QUICK(seen.ids.join(" | "))) {
      if (opening && leadsToAnotherPage(seen)) return null;
      return `"${shown}" may send the application at once on this job site, and the candidate hasn't approved it. ` +
        "If it is a link that opens the application form, open the link's address with browser_navigate instead; " +
        "if the form is already on the page, fill it in; when the application is complete, take review.png and call request_review.";
    }
    if (APPLIES(label)) {
      if (opening) return null;
      return `"${shown}" is refused: with an application form on the page or data already entered, an Apply button may send the application, ` +
        `and the candidate hasn't approved it. If the form is already on the page, fill it in; when it is complete, take review.png and call request_review.`;
    }
    if (seen.submitter && !seen.widget && !STEPS(label)) {
      return `"${shown}" sends a form and the gate can't tell it from the final submit (only step buttons such as Next, Continue, Back or Save ` +
        `are allowed before approval). If the application is complete, take review.png and call request_review.`;
    }
    return null;
  }

  return function evaluateToolCall(rawName, input = {}, ctx = {}) {
    let name = typeof rawName === "string" ? rawName : "";
    for (const prefix of prefixes) {
      if (name.startsWith(prefix)) { name = name.slice(prefix.length); break; }
    }
    const shownName = typeof rawName === "string" ? name : "(a tool name that is not text)";
    const deny = (reason, needs) => {
      if (!needs) log(`✗ refused ${shownName}: ${reason}`);
      return needs ? { allow: false, reason, needs } : { allow: false, reason };
    };

    if (typeof rawName !== "string" || !ALLOWED_PLAYWRIGHT_TOOLS.has(name)) {
      return deny(`${shownName} isn't allowed while applying — use snapshot/click/type/fill_form/select_option.`);
    }
    if (!isPlainObject(input)) return deny("the tool arguments must be an object");
    if (!isPlainObject(ctx)) ctx = {};

    // The proxy forwards this copy, never the caller's object. `_meta` is
    // dropped because @playwright/mcp reads arguments._meta.cwd as the folder
    // relative file names resolve against — a different folder than the one
    // the upload check below resolved against.
    const args = { ...input };
    delete args._meta;

    // ---- addresses: every tool that takes a url, not just browser_navigate
    if (name === "browser_navigate" || args.url !== undefined) {
      const checked = checkBrowserUrl(args.url);
      if (!checked.ok) return deny(checked.reason);
      args.url = checked.href;
      log(`→ open ${checked.url.hostname}${checked.url.pathname.slice(0, 60)}`);
    }

    // ---- files the browser may write
    if (args.filename !== undefined) {
      if (name !== "browser_take_screenshot") {
        return deny(`${name} may not save to a file — leave out filename and read the result from the answer`);
      }
      const f = args.filename;
      if (typeof f !== "string" || !SCREENSHOT_NAME_RE.test(f)) {
        return deny("a screenshot file name must be a plain image name such as review.png (no folders, ending in .png, .jpg, .jpeg or .webp)");
      }
      if (uploads.has(resolve(taskDir, f).toLowerCase())) return deny("a screenshot may not be saved over one of the documents chosen for upload");
    }

    // ---- uploads: only the exact documents chosen, with the content they had
    let uploading = false;
    if (name === "browser_file_upload") {
      if (args.paths === undefined) {
        // No paths cancels the open file chooser (files.ts: "If omitted, file
        // chooser is cancelled"). Nothing is uploaded, and without this the
        // agent is stuck: every other tool is refused while a chooser is open.
        log("→ cancel the file chooser");
      } else {
        if (!Array.isArray(args.paths) || !args.paths.length || args.paths.some(p => typeof p !== "string" || !p)) {
          return deny(`only these files may be uploaded: ${docList()}`);
        }
        const chosen = [];
        for (const p of args.paths) {
          const entry = uploads.get(resolve(taskDir, p).toLowerCase());
          if (!entry) return deny(`only these files may be uploaded: ${docList()}`);
          if (!entry.pin) return deny(`${entry.path} was not there (or not readable) when this task started, so it can't be uploaded`);
          let now;
          try { now = sha256File(entry.path); } catch { now = null; }
          if (!now || now.sha256 !== entry.pin.sha256 || (entry.pin.size !== undefined && now.size !== entry.pin.size)) {
            return deny(`${entry.path} has changed since the candidate chose it, so it can't be uploaded. Tell the candidate (ask_user) instead of retrying.`);
          }
          chosen.push(entry.path);
        }
        // Absolute paths, so upstream uploads the file that was just checked
        // whatever folder it would resolve a relative name against.
        args.paths = chosen;
        uploading = true;
        log(`→ upload ${chosen.map(p => p.split(/[\\/]/).pop()).join(", ")}`);
      }
    }

    // ---- the submit lock
    let clickedSubmitter = false;
    let clickLabel = "";
    if (APPROVAL_GATED_TOOLS.has(name) && !approvedNow(ctx)) {
      const observed = isPlainObject(ctx.observed) ? ctx.observed : {};
      const refOnly = target => typeof target === "string" && SNAPSHOT_REF_RE.test(target);
      const REF_HINT = "until the application is approved, `target` must be an element ref from the latest browser_snapshot (like e12), not a selector";

      if (name === "browser_handle_dialog") {
        // "Send your application now?" in a confirm() box is sent by
        // accepting the box. The gate can't see which box is open, so before
        // approval a box can only be closed.
        if (args.accept !== false) {
          return deny("before approval a dialog can only be closed (accept: false) — accepting a confirmation can send the application. " +
            "If the dialog must be accepted to go on, take review.png and call request_review first.");
        }
      } else if (name === "browser_fill_form") {
        if (!Array.isArray(args.fields) || args.fields.some(f => !isPlainObject(f) || !refOnly(f.target))) return deny(`${REF_HINT} — for every field`);
      } else if (name !== "browser_press_key" && name !== "browser_press_sequentially") {
        if (!refOnly(args.target)) return deny(REF_HINT);
      }

      if (name === "browser_click") {
        // A double click is two clicks at one point, and Playwright checks only
        // the first of them against the element (injected script,
        // setupHitTargetInterceptor: "check that we hit the right element at
        // the first event, and assume all subsequent events will be fine").
        // On a single-page form the first click on "Next" can draw the last
        // step in its place, so the second click presses "Submit".
        if (args.doubleClick !== undefined && args.doubleClick !== false) {
          return deny("before approval a click must be a single click (leave out doubleClick): the second click of a double click " +
            "lands on whatever the first one put under the pointer, which can be the final submit button.");
        }
        if (!("target" in observed)) {
          return deny("the gate has to look at this element before it can allow the click, and nothing has shown it the element", { kind: "target", target: args.target });
        }
        if (!isTargetFacts(observed.target)) return deny("the gate could not work out what this ref points at — take a fresh browser_snapshot and try again");
        const why = frameRefusal(observed.target) || clickRefusal(observed.target, typeof args.element === "string" ? args.element : "");
        if (why) return deny(why);
        // An empty launcher form (<form action="/apply"><button>Apply</button>)
        // is not a step of the application; a form with fields is.
        clickedSubmitter = observed.target.submitter && observed.target.formFields > 0;
        clickLabel = observed.target.labels.find(l => l) || "";
      }

      if ((name === "browser_type" || name === "browser_press_sequentially") && args.submit) {
        return deny("type without submit:true — pressing Enter can send the form before the candidate approves it");
      }
      if (name === "browser_type" && args.slowly) {
        if (typeof args.text !== "string" || /[\r\n]/.test(args.text)) {
          return deny("typing a line break key-by-key presses Enter — fill the field without slowly:true");
        }
        // Key-by-key typing sends real key presses to whatever the ref is; a
        // space typed onto a button presses it.
        if (!("target" in observed)) {
          return deny("the gate has to look at this element before it can allow key-by-key typing", { kind: "target", target: args.target });
        }
        if (!isTargetFacts(observed.target) || !observed.target.editable) {
          return deny("slowly:true is only allowed on a text field before approval — this ref is not one");
        }
        const framed = frameRefusal(observed.target);
        if (framed) return deny(framed);
      }
      if (name === "browser_press_sequentially") {
        if (typeof args.text !== "string" || /[\r\n]/.test(args.text)) {
          return deny("typing a line break key-by-key presses Enter — use browser_type (it fills without key presses)");
        }
        // No target: the keys go to whatever has the focus.
        if (!("focus" in observed)) {
          return deny("the gate has to see where the keyboard focus is before it can allow key-by-key typing", { kind: "focus" });
        }
        if (!isFocusFacts(observed.focus) || !observed.focus.editable) {
          return deny("key-by-key typing is only allowed while the focus is in a text field — click the field first, or use browser_type");
        }
      }
      if (name === "browser_press_key" && !keyIsHarmless(args.key)) {
        return deny("before approval only Tab, Shift+Tab, the arrow keys, Escape, Backspace, Delete, Home, End, PageUp, PageDown and single " +
          "characters can be pressed — Enter and Space can send the form. Click the option or button instead.");
      }
    }

    // Allowed. Remember what the opening-"Apply" rule needs to know.
    if (uploading || ["browser_type", "browser_press_sequentially", "browser_fill_form", "browser_select_option", "browser_check", "browser_uncheck"].includes(name)) {
      enteredData = true;
    }
    if (clickedSubmitter) steppedForm = true;

    if (name === "browser_click") log(`→ click ${String(clickLabel || args.element || args.target || "").slice(0, 80)}`);
    if (name === "browser_fill_form") log(`→ fill ${(Array.isArray(args.fields) ? args.fields : []).length} field(s)`);
    if (name === "browser_select_option") log(`→ choose ${String(args.element || args.target || "").slice(0, 60)}`);
    return { allow: true, args };
  };
}

/** Filter an MCP `tools/list` response to only allowed Playwright tools. */
export function filterAllowedTools(tools) {
  return (Array.isArray(tools) ? tools : []).filter(t => t && ALLOWED_PLAYWRIGHT_TOOLS.has(t.name));
}
