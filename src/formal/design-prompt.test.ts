import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import type { FetchFn } from "../research/net/http.ts";
import { PinnedDownloadError, downloadPinned, isAllowedUrl } from "../research/net/pinned-download.ts";
import type { PinnedFile } from "../research/net/pinned-download.ts";
import { TLA_TS_TARBALL, TLA_TS_VERSION, resolveTlaTsDir, tlaTsEntryPath } from "../research/net/tla-download.ts";
import { applyDesignCheck, chooseWriter, nextCriterionNumber, weakWriterWarning } from "./design-check.ts";
import { buildFixPrompt, buildWriterPrompt, parseReview, parseWriterReply } from "./design-prompt.ts";
import type { FormalSummary } from "./summary.ts";

const docs = { prdMarkdown: "# PRD\nAC1. Two people never hold the same seat.", contextMarkdown: "", specMarkdown: "# Spec\nS1. Book a seat.\nS2. Cancel a seat.\n" };
const manifest = {
  status: "needed",
  reason: "Two people can book at the same time.",
  models: [{ module: "Seat", bounds: "2 people, 1 seat", omits: ["payment"], rules: [{ name: "Safe", text: "One holder per seat.", criterion: "AC1" }], mutants: [{ guard: "re-check", find: "/\\ free", replace: "", breaks: "Safe" }] }],
};
const tla = "---- MODULE Seat ----\nSafe == TRUE\n====";
const reply = (m: unknown, extra = "") => `Here it is.\n\`\`\`json\n${JSON.stringify(m)}\n\`\`\`\n\`\`\`tla\n${tla}\n\`\`\`\n\`\`\`cfg Seat\nINVARIANT Safe\n\`\`\`\n${extra}`;

test("parseWriterReply: reads the manifest, every module and its cfg, and the design change", () => {
  const r = parseWriterReply(reply(manifest, "```design\nRe-check the seat inside the booking step.\n```"));
  assert.ok("written" in r, JSON.stringify(r));
  assert.deepEqual(Object.keys(r.written.files).sort(), ["Seat.cfg", "Seat.tla"]);
  assert.equal(r.written.files["Seat.cfg"], "INVARIANT Safe\n");
  assert.equal(r.written.designChange, "Re-check the seat inside the booking step.");
  assert.deepEqual(r.written.manifest.status === "needed" ? r.written.manifest.models[0]?.describes : null, []);
});

test("parseWriterReply: an unnamed cfg block belongs to the only model", () => {
  const r = parseWriterReply(reply(manifest).replace("```cfg Seat", "```cfg"));
  assert.ok("written" in r);
  assert.ok(r.written.files["Seat.cfg"] !== undefined);
});

test("parseWriterReply: 'not needed' needs only a reason", () => {
  const r = parseWriterReply('```json\n{"status":"not-needed","reason":"No shared state."}\n```');
  assert.ok("written" in r);
  assert.equal(r.written.manifest.status, "not-needed");
  assert.deepEqual(r.written.files, {});
});

test("parseWriterReply: refuses bad JSON, a wrong shape, a missing module, a mutant that names no rule, and a model with no mutant", () => {
  const problem = (text: string) => {
    const r = parseWriterReply(text);
    assert.ok("problem" in r, text);
    return r.problem;
  };
  assert.match(problem("```json\n{ not json\n```"), /not valid JSON/);
  assert.match(problem('```json\n{"status":"maybe"}\n```'), /expected shape/);
  assert.match(problem(reply({ ...manifest, models: [{ ...manifest.models[0], module: "Other" }] })), /no ```tla block for the module Other/);
  assert.match(problem(reply({ ...manifest, models: [{ ...manifest.models[0], mutants: [{ guard: "g", find: "x", replace: "", breaks: "Nope" }] }] })), /Nope/);
  assert.match(problem(reply({ ...manifest, models: [{ ...manifest.models[0], mutants: [] }] })), /expected shape/);
  assert.match(problem(reply(manifest).replace("---- MODULE Seat ----", "MODULE Seat")), /---- MODULE/);
});

test("parseReview: strict JSON with ok and problems; anything else is no review", () => {
  assert.deepEqual(parseReview('Sure.\n```json\n{"ok": false, "problems": ["Safe is weaker than AC1."]}\n```'), { ok: false, problems: ["Safe is weaker than AC1."] });
  assert.equal(parseReview("Looks fine to me."), null);
  assert.equal(parseReview('{"ok": true, "problems": [], "extra": 1}'), null);
});

test("the prompts: the writer sees the docs and the example; the fix prompt names a failing order as a design bug only when it is one", () => {
  const writer = buildWriterPrompt(docs);
  assert.match(writer, /AC1\. Two people never hold the same seat\./);
  assert.match(writer, /---- MODULE Booking ----/);
  const fixOrder = buildFixPrompt(docs, null, "old reply", ["Safe breaks in this order of events: start -> A -> B"], true);
  assert.match(fixOrder, /bug in the DESIGN, not in the rule/);
  assert.match(fixOrder, /start -> A -> B/);
  assert.doesNotMatch(buildFixPrompt(docs, null, "old reply", ["The manifest is not valid JSON"], false), /bug in the DESIGN/);
});

test("chooseWriter: the stronger model writes and the other reviews; a small writer gets a warning", () => {
  const haiku = { provider: "claude-code", model: "claude-haiku-5-5" } as const;
  const opus = { provider: "claude-code", model: "claude-opus-5-5" } as const;
  assert.deepEqual(chooseWriter([haiku, opus]), { writer: opus, reviewer: haiku });
  assert.deepEqual(chooseWriter([opus, haiku]), { writer: opus, reviewer: haiku });
  assert.deepEqual(chooseWriter([haiku, haiku]).writer, haiku);
  assert.match(weakWriterWarning(haiku) ?? "", /small AI model \(claude-code.*claude-haiku-5-5/);
  assert.equal(weakWriterWarning(opus), null);
});

test("applyDesignCheck: rules and design changes go into the spec; each fixed order of events becomes the next S criterion; a skip adds nothing", () => {
  assert.equal(nextCriterionNumber(docs.specMarkdown), 3);
  const summary: FormalSummary = {
    status: "passed",
    reason: "Two people can book at the same time.",
    writer: "w",
    reviewer: "r",
    rounds: 2,
    models: [{ module: "Seat", bounds: "2 people, 1 seat", omits: [], describes: [], rules: manifest.models[0]?.rules ?? [], distinctStates: 9, ms: 1, mutants: [] }],
    fixedSequences: [{ rule: "Safe", text: "One holder per seat.", sequence: "start -> A -> B" }],
    designChanges: ["Re-check the seat inside the booking step."],
    warnings: [],
  };
  const spec = applyDesignCheck(docs.specMarkdown, summary, "runs/x/spec/formal");
  assert.match(spec, /## Design check[\s\S]*`Safe` \(AC1\): One holder per seat\./);
  assert.match(spec, /### Design changes found by the check\n\nRe-check the seat inside the booking step\./);
  assert.match(spec, /^S3\. A test runs the order of events "start -> A -> B"/m);
  assert.equal(applyDesignCheck(docs.specMarkdown, { ...summary, status: "skipped" }, "x"), docs.specMarkdown);
});

const body = Buffer.from("pretend tarball");
const pinned = (value: string): PinnedFile => ({ url: "https://registry.npmjs.org/x.tgz", hosts: ["registry.npmjs.org"], hostLabel: "the npm registry", digest: { algorithm: "sha512", encoding: "base64", value }, maxBytes: 1000, accept: "application/octet-stream" });
const sha512 = createHash("sha512").update(body).digest("base64");

test("downloadPinned: writes the file only when the sha512 matches; a mismatch, a redirect off the allowlist, or a file too large writes nothing", async () => {
  const dir = await mkdtemp(`${tmpdir()}/osa-pin-`);
  const okFetch: FetchFn = () => Promise.resolve(new Response(body, { status: 200 }));
  assert.deepEqual(await downloadPinned(pinned(sha512), `${dir}/good.tgz`, { fetchFn: okFetch }), { bytes: body.length, digest: sha512 });
  assert.deepEqual(await readFile(`${dir}/good.tgz`), body);
  await assert.rejects(downloadPinned(pinned("AAAA"), `${dir}/bad.tgz`, { fetchFn: okFetch }), (e: unknown) => e instanceof PinnedDownloadError && /pinned checksum/.test(e.message));
  const offList: FetchFn = () => Promise.resolve(new Response(null, { status: 302, headers: { location: "https://evil.example.org/x.tgz" } }));
  await assert.rejects(downloadPinned(pinned(sha512), `${dir}/evil.tgz`, { fetchFn: offList }), PinnedDownloadError);
  await assert.rejects(downloadPinned(pinned(sha512), `${dir}/big.tgz`, { fetchFn: okFetch, maxBytes: 4 }), PinnedDownloadError);
  assert.deepEqual((await readdir(dir)).filter((f) => !f.startsWith(".")), ["good.tgz"]);
});

test("the tla-ts pin: an exact version on the npm registry only, with a sha512 and a size cap", () => {
  assert.equal(TLA_TS_TARBALL.url, `https://registry.npmjs.org/tla-ts/-/tla-ts-${TLA_TS_VERSION}.tgz`);
  assert.equal(isAllowedUrl(TLA_TS_TARBALL.url, TLA_TS_TARBALL.hosts), true);
  for (const bad of ["http://registry.npmjs.org/x", "https://registry.npmjs.org.evil.example.org/x", "https://user@registry.npmjs.org/x", "https://registry.yarnpkg.com/x"]) assert.equal(isAllowedUrl(bad, TLA_TS_TARBALL.hosts), false, bad);
  assert.equal(Buffer.from(TLA_TS_TARBALL.digest.value, "base64").length, 64);
  assert.equal(tlaTsEntryPath("/x"), `/x/${TLA_TS_VERSION}/package/dist/index.js`);
  assert.equal(resolveTlaTsDir("C:\\tools\\tla"), "C:/tools/tla");
});

test("long limits are refused, and a long 'not checked' list is cut in the TL;DR but kept whole in the spec", async () => {
  const long = parseWriterReply(reply({ ...manifest, models: [{ ...manifest.models[0], bounds: "x".repeat(161) }] }));
  assert.ok("problem" in long && /bounds/.test(long.problem));
  const { designCheckTldr } = await import("../domain/formal-summary.ts");
  const omits = ["payment", "refunds", "network failures", "restarts", "clock drift"];
  const summary: FormalSummary = { status: "passed", reason: "r", writer: "w", reviewer: "r", rounds: 1, models: [{ module: "Seat", bounds: "2 people, 1 seat", omits, describes: [], rules: manifest.models[0]?.rules ?? [], distinctStates: 9, ms: 1, mutants: [] }], fixedSequences: [], designChanges: [], warnings: [] };
  assert.ok(designCheckTldr(summary).includes("- Not checked: payment; refunds; network failures; and 2 more things listed in the spec."));
  const spec = applyDesignCheck(docs.specMarkdown, summary, "x");
  for (const o of omits) assert.match(spec, new RegExp(`^- ${o}$`, "m"));
  assert.match(spec, /Checked with 2 people, 1 seat\.\n\n- `Safe` \(AC1\): One holder per seat\.\n\nNot checked by this model:/);
});
