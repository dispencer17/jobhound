// Salary tests — run with: node --test apps/server/test/domain/comp.test.mjs
// The display string and comp score are computed in code from a verbatim
// posted quote. Hourly pay used to be read as thousands ("$35/hr" → "$35K").
import { salaryDisplay, compScore, moneyNums, isPrimarySource, salaryFields } from "../../src/domain/comp.mjs";
import { chk } from "./helpers.mjs";

// A made-up band: the comp score is the posted midpoint against its target.
const band = { min: 60000, target: 72000, max: 84000 };

chk("annual range", () => salaryDisplay("$140,000 - $180,000"), "$140K–$180K (posted)");
chk("k-suffixed range", () => salaryDisplay("$120K–$145K"), "$120K–$145K (posted)");
chk("hourly stays hourly", () => salaryDisplay("$35/hr USD"), "$35/hr (posted)");
chk("hourly range", () => salaryDisplay("$40 - $55 per hour"), "$40–$55/hr (posted)");
chk("cents kept", () => salaryDisplay("Pay: $28.50 hourly"), "$28.50/hr (posted)");
chk("no figure → no salary field at all", () => salaryDisplay("Competitive pay"), null);
chk("hourly annualised for the score", () => moneyNums("$35/hr"), [72800]);
chk("comp score: on target", () => compScore("$65,000 - $80,000", band), 7);
chk("comp score: an hourly internship is low, not mid", () => compScore("$18/hr", band), 3);
chk("comp score needs a band", () => compScore("$90K", {}), null);

// Gate C at write time: "posted" only off the employer's own page or ATS.
chk("ATS page is primary", () => isPrimarySource("https://job-boards.greenhouse.io/acme/jobs/1"), true);
chk("employer careers path is primary", () => isPrimarySource("https://www.globex.example/careers/search/job/x-1"), true);
chk("careers subdomain is primary", () => isPrimarySource("https://careers.globex.ai/jobs/1"), true);
chk("job-board copies are not", () => ["https://jobright.ai/jobs/info/1", "https://ev.careers/jobs/1/apply", "https://www.linkedin.com/jobs/view/1", "https://www.indeed.com/viewjob?jk=1"].map(isPrimarySource), [false, false, false, false]);
const fromBoard = salaryFields("$140,000 - $180,000", { url: "https://jobright.ai/jobs/info/1", band });
chk("a job board's range is an estimate, marked (est.)", () => [fromBoard.salarySource, fromBoard.salary], ["estimate", "$140K–$180K (est.)"]);
chk("…with the why.comp note Gate B requires, naming where it came from", () => /jobright\.ai/.test(fromBoard.whyComp?.note || ""), true);
const snippet = salaryFields("$140,000 - $180,000", { url: "https://www.globex.example/careers/search/job/x-1", read: false });
chk("an employer URL whose page wasn't actually read → still an estimate", () => [snippet.salarySource, snippet.whyComp != null], ["estimate", true]);
const posted = salaryFields("$140,000 - $180,000", { url: "https://job-boards.greenhouse.io/acme/jobs/1", band });
chk("read off the ATS → posted", () => [posted.salarySource, posted.salary, posted.comp], ["posted", "$140K–$180K (posted)", 9]);
chk("posted with no band → no comp, no note needed", () => salaryFields("$90K", { url: "https://jobs.lever.co/x/1" }).whyComp, null);
chk("hourly estimate", () => salaryDisplay("$35/hr", false), "$35/hr (est.)");


// ---------- a Greenhouse req on the employer's own site ----------
// Some employers read through Greenhouse's API show their reqs on their own
// site — "…/open-vacancies/x?gh_jid=123" — which matched none of the rules
// above, so every range such an employer POSTS would have been written as an
// estimate "not from the employer's own page". A link that carries a
// Greenhouse req id on a site that is not a job board is the employer's own
// page for that req.
chk("a Greenhouse req shown on the employer's own site (?gh_jid=) is primary", () => isPrimarySource("https://www.vandelay.example/open-vacancies/process-engineer?gh_jid=7654321"), true);
chk("…so a range read from it is posted", () => salaryFields("$140,000 - $180,000", { url: "https://www.vandelay.example/open-vacancies/process-engineer?gh_jid=7654321", band }).salarySource, "posted");
chk("…but a job board's copy is still not, whatever its link carries", () => isPrimarySource("https://www.linkedin.com/jobs/view/1?gh_jid=7654321"), false);
chk("…and a gh_jid that is not a req id proves nothing", () => isPrimarySource("https://example.com/role?gh_jid=abc"), false);
