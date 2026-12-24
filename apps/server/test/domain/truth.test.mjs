// Honesty-check tests — run with: node --test apps/server/test/domain/truth.test.mjs
// Each case is a real way a tailoring model overreaches: rounding a metric,
// importing a tool from the job ad, inflating a count, or using a skill the
// candidate explicitly said they don't have. The candidate here is made up:
// a quality engineer at a brewery.
import { buildCorpus, checkText, describeIssues } from "../../src/domain/truth.mjs";
import { chk } from "./helpers.mjs";


const corpus = buildCorpus({
  texts: [
    "Cut bottling-line rejects by 25% across four fillers by redesigning the rinse cycle.",
    "Ran a 12-run Design of Experiments (DOE) on mash temperature; the brewhouse took it up in 2023.",
    "Software: Minitab, SQL, Excel (incl. Power Query), C#. Food safety plans (21 CFR 117.126).",
    "Built CO₂ carbonation fixtures with Initech Corporation partners."
  ],
  facts: [
    { topic: "Ignition SCADA", answer: "some", detail: "set up one HMI screen for the filler" },
    { topic: "Kubernetes", answer: "no" }
  ]
});

const issues = t => checkText(t, corpus, { keywords: ["statistical process control", "SPC", "design of experiments", "Kubernetes"] }).issues;

chk("faithful rephrase passes", () => issues("Reduced bottling-line rejects 25% across four fillers by redesigning the rinse cycle."), []);
chk("digits vs words are the same number", () => issues("Cut rejects across 4 fillers."), []);
chk("rounded metric is caught", () => issues("Cut bottling-line rejects by 30%."), [{ type: "number", value: "30" }]);
chk("inflated count is caught", () => issues("Ran a 24-run DOE."), [{ type: "number", value: "24" }]);
chk("tool from the job ad is caught", () => issues("Automated analysis in Minitab and Tableau."), [{ type: "term", value: "Tableau" }]);
chk("lowercase keyword stuffing is caught", () => issues("Applied statistical process control to the canning line."), [{ type: "keyword", value: "statistical process control" }]);
chk("keyword the candidate has is fine", () => issues("Led a design of experiments study on mash temperature."), []);
chk("confirmed fact counts as evidence", () => issues("Built Ignition SCADA screens for the filler."), []);
chk("denied skill is caught even if the ad wants it", () => issues("Deployed analysis containers on Kubernetes.").map(i => i.type).sort(), ["denied", "keyword", "term"]);
chk("sentence-initial capital is not a term", () => issues("Built carbonation fixtures."), []);
chk("C# and 21 CFR 117.126 recognised", () => issues("Wrote C# test code under 21 CFR 117.126 food safety plans."), []);
chk("unicode subscripts normalise", () => issues("Built CO₂ carbonation fixtures."), []);
chk("skills-list items after ';' are checked", () => issues("Minitab; SQL; Rust"), [{ type: "term", value: "Rust" }]);
// ---- the shapes a resume and a letter take ----
const degreeCorpus = buildCorpus({ texts: ["Master of Science, Food Science — Lakeside State University", "Bachelor of Science, Chemistry — Lakeside State University", "Brewed pilot batches with Initech Corporation."] });
chk("degree abbreviation matches the spelled-out degree", () => checkText("BS Chemistry, then an MS in Food Science", degreeCorpus).issues, []);
chk("an abbreviation for a degree you don't hold is still caught", () => checkText("MBA with an MS in Food Science", degreeCorpus).issues, [{ type: "term", value: "MBA" }]);
chk("possessives match their noun", () => checkText("Worked with Initech Corporation's process team.", degreeCorpus).issues, []);
chk("a letter may name the employer and its products", () => checkText("I'd welcome joining Acme's CIP team.", corpus, { allowTerms: "Acme is bringing canning in-house; CIP lines." }).issues, []);
chk("…but a skill named only in the posting is still the keyword check's", () => checkText("I have run ATP swab audits.", corpus, { keywords: ["ATP"], allowTerms: "ATP swab" }).issues.map(i => i.type), ["keyword"]);
chk("markdown bold markers are ignored", () => checkText("**Software:** Minitab, SQL", corpus).issues, []);

chk("describeIssues reads well", () => describeIssues([{ type: "number", value: "30" }, { type: "term", value: "Tableau" }, { type: "denied", value: "kubernetes" }]),
  "figure 30 not in your documents; Tableau not in your documents; you told the agent you don't have kubernetes");

