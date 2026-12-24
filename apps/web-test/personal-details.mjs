// The personal-details guard's mechanism: a phrase is looked for by its hash,
// so the file that guards against a phrase does not have to carry it.
//
// A needle is a phrase's words' lengths plus the SHA-256 of its lowercased
// words joined by one space. Text is read as words (letters and digits only),
// so capitals, punctuation and line breaks between the words do not hide a
// phrase. This file holds only the mechanism, and its tests
// (shell-content.test.mjs) use made-up phrases. A table of real needles is
// itself personal (a short phrase can be guessed back from its hash), so it
// belongs with the person who uses it, not in this code.
import { createHash } from "node:crypto";

export const sha256 = s => createHash("sha256").update(s).digest("hex");

const wordsOf = text => String(text ?? "").toLowerCase().match(/[a-z0-9]+/g) || [];

/** The needle for a phrase: { lens, sha, what }. */
export function needleFor(phrase, what = "") {
  const words = wordsOf(phrase);
  if (!words.length) throw new TypeError("a needle needs at least one word");
  return { lens: words.map(w => w.length), sha: sha256(words.join(" ")), what };
}

/**
 * The needles found in a text, case-insensitively, as [{ what, line }]: one
 * entry for each place a needle's phrase starts, with that place's line.
 */
export function personalHits(text, needles) {
  const found = [];
  // Words carry their line so a phrase broken across lines is still found.
  const words = [];
  String(text ?? "").toLowerCase().split("\n").forEach((l, i) => {
    for (const m of l.matchAll(/[a-z0-9]+/g)) words.push({ w: m[0], line: i + 1 });
  });
  for (const n of needles || []) {
    for (let i = 0; i + n.lens.length <= words.length; i++) {
      if (!n.lens.every((len, k) => words[i + k].w.length === len)) continue;
      if (sha256(words.slice(i, i + n.lens.length).map(x => x.w).join(" ")) === n.sha) found.push({ what: n.what, line: words[i].line });
    }
  }
  return found;
}
