// A small page made from the HTML the app really draws, for tests that press
// what is on the page rather than what a test says is there. Not a test file
// itself (no .test.mjs), so node --test skips it.
//
// It does what the tests lean on in a browser and nothing more:
//   · setting innerHTML replaces the controls in it; a control that had the
//     keyboard focus and is gone leaves the focus on the page itself
//   · a disabled control takes neither focus nor clicks
//   · an event travels up from the control; a listener that asked for it is
//     also called on the way down (a <details>' "toggle" is only heard so)
const VOID = new Set(["input", "br", "img", "hr"]);
const unesc = s => String(s).replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
const camel = s => s.replace(/-(\w)/g, (_, c) => c.toUpperCase());

export function miniPage(html = "") {
  const doc = { activeElement: null, hidden: false, listeners: {} };

  class El {
    constructor(tag, attrs = {}) {
      Object.assign(this, { tagName: tag.toUpperCase(), attrs, nodes: [], parentElement: null, listeners: [], html: "" });
      this.id = attrs.id || "";
      this.type = attrs.type || (tag === "button" ? "submit" : tag === "input" ? "text" : "");
      this.className = attrs.class || "";
      this.disabled = "disabled" in attrs;
      this.checked = "checked" in attrs;
      this.open = "open" in attrs;
      this.value = attrs.value ?? "";
      // Where a browser puts the caret in a box that is drawn anew.
      this.selectionStart = this.selectionEnd = 0;
      this.dataset = Object.fromEntries(Object.entries(attrs).filter(([k]) => k.startsWith("data-")).map(([k, v]) => [camel(k.slice(5)), v]));
    }
    get isConnected() { let e = this; while (e.parentElement) e = e.parentElement; return e === doc.body && doc.gone !== true; }
    get children() { return this.nodes.filter(n => typeof n !== "string"); }
    get all() { return this.children.flatMap(c => [c, ...c.all]); }
    get textContent() { return this.nodes.map(n => (typeof n === "string" ? n : n.textContent)).join(""); }
    set textContent(v) { this.innerHTML = ""; this.nodes = [String(v)]; }
    get innerHTML() { return this.html; }
    set innerHTML(v) {
      const had = doc.activeElement;
      const lost = this.all.includes(had);
      for (const c of this.children) c.parentElement = null;
      this.nodes = []; this.html = String(v);
      parse(this.html, this);
      if (lost) doc.activeElement = doc.body;
    }
    getAttribute(k) { return this.attrs[k] ?? null; }
    contains(el) { return el === this || this.all.includes(el); }
    matches(sel) {
      return sel.split(",").some(one => {
        const m = /^(\w+)?(?:#([\w-]+))?((?:\.[\w-]+)*)(?:\[([\w-]+)(?:="([^"]*)")?\])?$/.exec(one.trim());
        if (!m) throw new Error(`mini-dom does not know the selector ${one}`);
        const [, tag, id, cls, attr, val] = m;
        const has = this.className.split(/\s+/);
        return (!tag || this.tagName === tag.toUpperCase()) && (!id || this.id === id) &&
          cls.split(".").filter(Boolean).every(c => has.includes(c)) && (!attr || (attr in this.attrs && (val === undefined || this.attrs[attr] === val)));
      });
    }
    closest(sel) { let e = this; while (e && !e.matches(sel)) e = e.parentElement; return e || null; }
    querySelectorAll(sel) { return this.all.filter(e => e.matches(sel)); }
    querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }
    addEventListener(type, fn, capture) { this.listeners.push({ type, fn, capture: capture === true }); }
    removeEventListener(type, fn) { this.listeners = this.listeners.filter(l => l.type !== type || l.fn !== fn); }
    focus() { if (!this.disabled && this.isConnected) doc.activeElement = this; }
    setSelectionRange(a, b) { this.selectionStart = a; this.selectionEnd = b; }
    fire(type, init = {}, { bubbles = true } = {}) {
      const path = [];
      for (let e = this; e; e = e.parentElement) path.push(e);
      const ev = { type, target: this, preventDefault() { this.defaultPrevented = true; }, stopPropagation() {}, ...init };
      const call = (el, down) => { for (const l of [...el.listeners]) if (l.type === type && (el === this || l.capture === down)) l.fn(ev); };
      for (const e of path.slice(1).reverse()) call(e, true);
      call(this, false);
      if (bubbles) for (const e of path.slice(1)) call(e, false);
      return ev;
    }
    /** A press with the mouse or the keyboard: it takes the focus, then clicks. */
    click() { if (this.disabled) return; this.focus(); this.fire("click"); }
    /** Type at the caret, as a person does. */
    type_(s) {
      this.value = this.value.slice(0, this.selectionStart) + s + this.value.slice(this.selectionEnd);
      this.selectionStart = this.selectionEnd = this.selectionStart + s.length;
      this.fire("input");
    }
    /** Open or close a <details>, as a click on its summary does. */
    toggle() { this.open = !this.open; this.fire("toggle", {}, { bubbles: false }); }
  }

  function parse(src, into) {
    let at = into;
    const re = /<(\/?)(\w+)((?:[^>"]|"[^"]*")*)>|([^<]+)/g;
    for (const [, close, tag, attrText, text] of src.matchAll(re)) {
      if (text !== undefined) { at.nodes.push(unesc(text)); continue; }
      if (close) { let e = at; while (e !== into && e.tagName !== tag.toUpperCase()) e = e.parentElement; if (e !== into) at = e.parentElement; continue; }
      const attrs = {};
      for (const a of attrText.matchAll(/([\w-]+)(?:="([^"]*)")?/g)) attrs[a[1]] = unesc(a[2] ?? "");
      const el = new El(tag, attrs);
      el.parentElement = at;
      at.nodes.push(el);
      if (!VOID.has(tag)) at = el;
    }
  }

  doc.body = new El("body");
  doc.activeElement = doc.body;
  doc.addEventListener = (type, fn) => { (doc.listeners[type] ||= []).push(fn); };
  doc.removeEventListener = (type, fn) => { doc.listeners[type] = (doc.listeners[type] || []).filter(f => f !== fn); };
  doc.body.innerHTML = html;
  return doc;
}
