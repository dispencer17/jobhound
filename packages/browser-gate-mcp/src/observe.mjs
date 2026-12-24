// What the proxy looks at by itself, so the gate never has to take the
// model's word for what a click will hit.
//
// Two small functions run inside the page through the upstream
// browser_evaluate tool (which stays hidden from the agent): one describes
// the element a snapshot ref points at, one says where the keyboard focus is.
// Their text is fixed here; nothing the agent sends ends up in it.
//
// Limits, stated plainly:
//  - The page is asked about itself. A page built to lie (patched DOM methods,
//    a <div> that sends the application from a click handler and calls itself
//    "Next") can fool this. The gate defends an honest job site against a
//    confused or prompt-injected model; it cannot make a hostile site honest.
//  - The look and the click are two calls. A page that swaps the element in
//    between is the same kind of hostile page.
import { landedUrlReason } from "./net.mjs";

// Both functions below are sent to the browser as text (Function.toString),
// so they must stand alone: no imports, no outer variables, and only DOM
// features every browser has. They walk the tree by hand instead of using
// selectors so the logic can be read (and tested) line by line.

/**
 * Runs in the page. Describes the control that a click on `element` activates.
 * @returns {{ v: 1, tag: string, type: string, role: string, labels: string[], ids: string[],
 *   submitter: boolean, wraps: number, widget: boolean, fields: number, formFields: number, fileInputs: number, editable: boolean,
 *   doc: string, href: string }}
 *   submitter: the control sends a form by itself; wraps: how many such
 *   controls sit inside it (a click on a box around a send button); doc: the
 *   address of the element's own document (a frame's, inside a frame); href:
 *   where a link leads ("" for anything that is not a link with an address).
 */
export function targetFacts(element) {
  var clean = function (value) {
    return String(value === null || value === undefined ? "" : value).replace(/\s+/g, " ").trim().slice(0, 160);
  };
  var attr = function (node, name) {
    return node && node.getAttribute ? node.getAttribute(name) : null;
  };
  var tagOf = function (node) {
    return String((node && node.tagName) || "").toLowerCase();
  };
  var ACTIVE_ROLES = ["button", "link", "menuitem", "menuitemcheckbox", "menuitemradio", "tab", "option", "checkbox", "radio", "switch", "combobox", "treeitem"];
  var ACTIVE_TAGS = ["button", "input", "select", "textarea", "a", "label", "summary", "option"];

  // The element above `node` on the path a click travels: out of a slot, up
  // the tree, and out of a shadow root to its host (web-component buttons
  // keep the real <button> inside a shadow root).
  var above = function (node) {
    return node.assignedSlot || node.parentElement || (node.parentNode && node.parentNode.host) || null;
  };
  // Does a click on this node send a form by itself? `withForm` is the form.
  var sendsForm = function (node) {
    var t = tagOf(node);
    var kind = t === "input" || t === "button" ? String(node.type || "").toLowerCase() : "";
    if (!((t === "button" && kind === "submit") || (t === "input" && (kind === "submit" || kind === "image")))) return null;
    if (node.form) return node.form;
    // A submit button inside a shadow root has no form of its own; the
    // component around it usually sends the form its host sits in.
    for (var up = above(node), hops = 0; up && hops < 50; up = above(up), hops++) {
      if (tagOf(up) === "form") return up;
    }
    return null;
  };

  // Every element below `root`: its own tree AND the inside of every open
  // shadow root on the way. getElementsByTagName stops at a shadow root (it
  // lists descendants in one tree), and web components keep their real
  // <button> and <input> inside one. A closed shadow root can't be opened
  // from here; that is a page hiding its controls (see the limits above).
  // Returns null when there were more elements than `limit`, so the caller
  // can take the safe answer instead of a partial count.
  var below = function (root, limit) {
    var found = [];
    var stack = [root];
    while (stack.length) {
      var at = stack.pop();
      if (at !== root) {
        if (found.length >= limit) return null;
        found.push(at);
      }
      var groups = [at.children, at.shadowRoot ? at.shadowRoot.children : null];
      for (var g = 0; g < groups.length; g++) {
        var list = groups[g];
        if (list) for (var i = list.length - 1; i >= 0; i--) stack.push(list[i]);
      }
    }
    return found;
  };
  var LIMIT = 20000;

  // A click on text inside a button is a click on the button: walk up to the
  // nearest thing that reacts to a click.
  var control = element;
  for (var node = element, depth = 0; node && depth < 50; node = above(node), depth++) {
    var role = clean(attr(node, "role")).toLowerCase();
    if (ACTIVE_TAGS.indexOf(tagOf(node)) >= 0 || ACTIVE_ROLES.indexOf(role) >= 0) { control = node; break; }
  }
  // A click on a <label> activates the control it labels.
  if (tagOf(control) === "label" && control.control) control = control.control;

  var tag = tagOf(control);
  var type = tag === "input" || tag === "button" ? String(control.type || "").toLowerCase() : "";
  var form = sendsForm(control) || control.form || null;
  var submitter = !!sendsForm(control);

  // The other direction: a ref on a box AROUND a send button. Playwright
  // clicks the middle of the box and accepts whatever lies there as long as it
  // is inside the box (injectedScript.ts expectHitTarget), so the click can
  // land on the button while the box itself looks like plain text.
  // Shadow roots included: a box around a web component whose send button
  // lives inside the component is still a box around a send button.
  var wraps = 0;
  if (["button", "input", "select", "textarea", "option"].indexOf(tag) < 0) {
    var inside = below(control, LIMIT);
    // Too big to look through: count it as holding one, the safe answer.
    if (!inside) wraps = 1;
    else for (var x = 0; x < inside.length; x++) if (sendsForm(inside[x])) wraps++;
  }
  var controlRole = clean(attr(control, "role")).toLowerCase();
  var popup = attr(control, "aria-haspopup");
  var widget = (popup !== null && popup !== "false") || attr(control, "aria-expanded") !== null ||
    ["combobox", "tab", "switch", "checkbox", "radio", "option", "menuitem", "menuitemcheckbox", "menuitemradio", "treeitem"].indexOf(controlRole) >= 0;

  var labels = [];
  var addLabel = function (value) {
    var text = clean(value);
    if (text && labels.indexOf(text) < 0 && labels.length < 12) labels.push(text);
  };
  var describe = function (node) {
    if (!node) return;
    addLabel(node.innerText || node.textContent);
    var t = tagOf(node);
    if (t === "input" || t === "button") {
      var kind = String(node.type || "").toLowerCase();
      if (t === "button" || kind === "submit" || kind === "button" || kind === "reset" || kind === "image") addLabel(node.value);
    }
    addLabel(attr(node, "aria-label"));
    addLabel(attr(node, "title"));
    addLabel(attr(node, "alt"));
    var by = attr(node, "aria-labelledby");
    if (by && node.ownerDocument && node.ownerDocument.getElementById) {
      var parts = String(by).split(/\s+/);
      for (var i = 0; i < parts.length && i < 5; i++) {
        var ref = parts[i] ? node.ownerDocument.getElementById(parts[i]) : null;
        if (ref) addLabel(ref.innerText || ref.textContent);
      }
    }
    // A button whose only content is a picture is named by the picture.
    if (node.getElementsByTagName) {
      var pictures = node.getElementsByTagName("img");
      for (var p = 0; p < pictures.length && p < 5; p++) addLabel(attr(pictures[p], "alt"));
    }
  };
  describe(control);
  if (element !== control) describe(element);

  var ids = [];
  var idAttrs = ["id", "name", "data-testid", "data-test", "data-qa", "data-automation-id"];
  for (var k = 0; k < idAttrs.length; k++) {
    var idValue = clean(idAttrs[k] === "id" ? control.id || attr(control, "id") : attr(control, idAttrs[k]));
    if (idValue && ids.indexOf(idValue) < 0) ids.push(idValue);
  }

  // Fields a person types or picks an answer in. Search boxes, checkboxes and
  // buttons do not make a page an application form.
  var NOT_DATA = ["hidden", "submit", "button", "image", "reset", "search", "checkbox", "radio", "file", "range", "color"];
  var visible = function (n) {
    return !!(n.getClientRects && n.getClientRects().length);
  };
  var isDataField = function (n) {
    var t = tagOf(n);
    if (t === "textarea" || t === "select") return visible(n);
    if (t !== "input") return false;
    return NOT_DATA.indexOf(String(n.type || "").toLowerCase()) < 0 && visible(n);
  };
  var isFileInput = function (n) {
    return tagOf(n) === "input" && String(n.type || "").toLowerCase() === "file";
  };
  var fields = 0, fileInputs = 0, formFields = 0;
  var doc = control.ownerDocument;
  var countField = function (n) {
    if (isDataField(n)) fields++;
    // A hidden file input still counts: upload buttons usually hide the real one.
    if (isFileInput(n)) fileInputs++;
  };
  if (doc && doc.getElementsByTagName) {
    var names = ["input", "textarea", "select"];
    for (var a = 0; a < names.length; a++) {
      var list = doc.getElementsByTagName(names[a]);
      for (var b = 0; b < list.length; b++) countField(list[b]);
    }
    // Fields inside web components (an <x-input> whose <input> sits in its
    // shadow root) are not in those lists. A form built that way must still
    // count as a form, or its final "Apply" would pass as an opening click.
    var everything = doc.getElementsByTagName("*");
    for (var h = 0; h < everything.length; h++) {
      if (!everything[h].shadowRoot) continue;
      var hidden = below(everything[h].shadowRoot, LIMIT);
      if (!hidden) { fields += 100; break; } // too many to count: assume a form, the safe answer
      for (var s = 0; s < hidden.length; s++) {
        var t2 = tagOf(hidden[s]);
        if (t2 === "input" || t2 === "textarea" || t2 === "select") countField(hidden[s]);
      }
    }
  }
  if (form && form.elements) {
    for (var c = 0; c < form.elements.length; c++) {
      if (isDataField(form.elements[c]) || isFileInput(form.elements[c])) formFields++;
    }
  }

  var TEXT_TYPES = ["", "text", "email", "tel", "url", "search", "number", "password", "date", "month", "week", "time", "datetime-local"];
  var editable = tag === "textarea" || (tag === "input" && TEXT_TYPES.indexOf(type) >= 0) || control.isContentEditable === true;

  // The address of the document the element lives in. Inside an <iframe>
  // that is the frame's address, not the tab's: a job page can embed a page
  // from this machine, and no navigation tool would ever see that address.
  var docUrl = "";
  try { docUrl = String((doc && doc.URL) || ""); } catch (err) { docUrl = ""; }

  // Where a link leads, as the browser resolved it (HTMLAnchorElement.href).
  // "" for anything that is not a link with an address; an SVG link's href is
  // an object, not text, and is not read.
  var href = "";
  if (tag === "a" || tag === "area") {
    try { href = typeof control.href === "string" ? control.href : ""; } catch (err) { href = ""; }
  }

  return {
    v: 1, tag: tag, type: type, role: controlRole, labels: labels, ids: ids,
    submitter: submitter, wraps: wraps, widget: widget, fields: fields, formFields: formFields, fileInputs: fileInputs, editable: editable,
    doc: docUrl.slice(0, 2048), href: href.slice(0, 2048)
  };
}

/**
 * Runs in the page. Says what has the keyboard focus, looking through
 * same-origin frames and shadow roots. A frame it cannot read is "not a text
 * field".
 * @returns {{ v: 1, tag: string, type: string, editable: boolean }}
 */
export function focusFacts() {
  var active = document.activeElement;
  for (var depth = 0; active && depth < 20; depth++) {
    if (active.shadowRoot && active.shadowRoot.activeElement) { active = active.shadowRoot.activeElement; continue; }
    var frameTag = String(active.tagName || "").toLowerCase();
    if (frameTag === "iframe" || frameTag === "frame") {
      var inner = null;
      try { inner = active.contentDocument; } catch (err) { inner = null; }
      if (inner && inner.activeElement) { active = inner.activeElement; continue; }
      return { v: 1, tag: frameTag, type: "", editable: false };
    }
    break;
  }
  if (!active) return { v: 1, tag: "", type: "", editable: false };
  var tag = String(active.tagName || "").toLowerCase();
  var type = tag === "input" || tag === "button" ? String(active.type || "").toLowerCase() : "";
  var TEXT_TYPES = ["", "text", "email", "tel", "url", "search", "number", "password", "date", "month", "week", "time", "datetime-local"];
  var editable = tag === "textarea" || (tag === "input" && TEXT_TYPES.indexOf(type) >= 0) || active.isContentEditable === true;
  return { v: 1, tag: tag, type: type, editable: editable };
}

/** The exact text handed to upstream browser_evaluate. */
export const TARGET_FACTS_SOURCE = targetFacts.toString();
export const FOCUS_FACTS_SOURCE = focusFacts.toString();

const isCount = n => Number.isInteger(n) && n >= 0;
const isStrings = a => Array.isArray(a) && a.every(s => typeof s === "string");

/**
 * True only for a complete, well-typed answer of targetFacts(). Anything else must be treated as "not seen".
 * `href` came later and may be missing; the gate then reads it as "not a link to anywhere", the strict answer.
 */
export function isTargetFacts(o) {
  return o !== null && typeof o === "object" && !Array.isArray(o) && o.v === 1 &&
    typeof o.tag === "string" && typeof o.type === "string" && typeof o.role === "string" &&
    isStrings(o.labels) && isStrings(o.ids) &&
    typeof o.submitter === "boolean" && typeof o.widget === "boolean" && typeof o.editable === "boolean" &&
    isCount(o.wraps) && isCount(o.fields) && isCount(o.formFields) && isCount(o.fileInputs) && typeof o.doc === "string" &&
    (o.href === undefined || typeof o.href === "string");
}

/** True only for a complete, well-typed answer of focusFacts(). */
export function isFocusFacts(o) {
  return o !== null && typeof o === "object" && !Array.isArray(o) && o.v === 1 &&
    typeof o.tag === "string" && typeof o.type === "string" && typeof o.editable === "boolean";
}

/** All text parts of an MCP tool result, joined. */
export function resultText(result) {
  if (!result || typeof result !== "object" || !Array.isArray(result.content)) return "";
  return result.content.filter(c => c && c.type === "text" && typeof c.text === "string").map(c => c.text).join("\n");
}

/**
 * Read the value out of an upstream browser_evaluate answer.
 *
 * The real answer (playwright-core tools/backend/response.ts and evaluate.ts)
 * is one text part: "### Result", then JSON.stringify(value, null, 2), then
 * other sections, each starting on a new line with "### ". An error answer
 * has isError set and starts with "### Error". This accepts exactly the
 * success shape. Text from the page cannot forge a section, because inside
 * JSON a line break is always written as \n.
 * @returns {{ ok: true, value: any } | { ok: false, why: string }}
 */
export function readEvaluateResult(result) {
  if (!result || typeof result !== "object") return { ok: false, why: "no answer from the browser" };
  const text = resultText(result);
  if (result.isError) {
    const first = text.replace(/^### Error\n?/, "").split("\n").find(l => l.trim()) || "the browser reported an error";
    return { ok: false, why: first.trim().slice(0, 240) };
  }
  if (!text.startsWith("### Result\n")) return { ok: false, why: "the browser's answer was not in the expected form" };
  const body = text.slice("### Result\n".length);
  const end = body.search(/^### /m);
  try {
    return { ok: true, value: JSON.parse(end >= 0 ? body.slice(0, end) : body) };
  } catch {
    return { ok: false, why: "the browser's answer could not be read" };
  }
}

/**
 * Find tabs that sit on an address the gate would never have opened.
 *
 * Upstream answers name the current page as "- Page URL: <url>" and list tabs
 * as "- <n>: (current) [<title>](<url>)" (response.ts renderTabMarkdown /
 * renderTabsMarkdown). Titles and addresses come from the page, so this errs
 * on the side of finding too much: every "- Page URL:" line counts, and in a
 * tab line every piece that could be the address is checked.
 * @returns {{ current: { url: string, why: string } | null, others: Array<{ index: number, url: string, why: string }> }}
 */
export function privatePagesIn(result, opts = {}) {
  const text = typeof result === "string" ? result : resultText(result);
  let current = null;
  const others = new Map();
  for (const line of text.split(/\r?\n/)) {
    const page = line.match(/^- Page URL: (.*)$/);
    if (page) {
      const url = page[1].trim();
      const why = landedUrlReason(url, opts);
      if (why && !current) current = { url, why };
      continue;
    }
    const tab = line.match(/^- (\d+):( \(current\))? \[(.*)\)(?: \[crashed\])?$/);
    if (!tab) continue;
    const rest = tab[3];
    for (let at = rest.indexOf("]("); at >= 0; at = rest.indexOf("](", at + 1)) {
      const url = rest.slice(at + 2);
      const why = landedUrlReason(url, opts);
      if (!why) continue;
      if (tab[2]) { if (!current) current = { url, why }; }
      else if (!others.has(Number(tab[1]))) others.set(Number(tab[1]), { index: Number(tab[1]), url, why });
      break;
    }
  }
  return { current, others: [...others.values()].sort((a, b) => a.index - b.index) };
}
