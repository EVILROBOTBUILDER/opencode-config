#!/usr/bin/env node
// roster-sync: reconcile the 4 opencode-go provider model maps with the LIVE go roster.
// Auto-update mechanism for custom providers (opencode v2 has no catalog discovery for them).
// Runs via oc-roster-sync.timer (daily) and on demand. Zero dependencies.
'use strict';
const fs = require('fs');
const https = require('https');
const path = require('path');

const CONFIG = process.env.ROSTER_CONFIG || '/home/mark/.config/opencode/opencode.jsonc';
// SINGLE SOURCE OF TRUTH for the Go endpoint. 2026-10-19 (Wasp): the URL was an inline
// literal in TWO places (the roster fetch and the provider-creation block). A lane change
// (zen <-> inference) would have needed two edits, and a dropped+recreated account would
// have silently routed to the OLD lane while the other three routed to the new one.
// One constant. One label map. One expression.
const GO_BASE_URL = 'https://opencode.ai/inference/go/v1';
// LABELS is the ONLY account->session-label map. ACCOUNTS is derived from it so the two
// can never drift (a name in one list but not the other produced 'oc-fleet-undefined').
const LABELS = { 'opencode-go': 'default', 'opencode-go-botspace': 'botspace', 'opencode-go-doorman': 'doorman', 'opencode-go-reallysmart': 'reallysmart' };
const ACCOUNTS = Object.keys(LABELS);
const envName = (acct) => 'OPENCODE_API_KEY_' + (LABELS[acct] === 'default' ? 'DEFAULT' : LABELS[acct].toUpperCase());
const sessionHeader = (acct) => 'oc-fleet-' + LABELS[acct];
// ==========================================================================
// POLICY IS NO LONGER A LITERAL IN THIS FILE.
// 2026-10-19 (Hornet, on Mark's word): the writer reads the decision record
// decisions/ADR-002-roster-model-policy.json and derives every policy element
// from it. There is NO fallback literal. If the decision is missing, malformed,
// expired, or disagrees with its markdown sibling, the writer EXITS 1 AND WRITES
// NOTHING (fail closed). A hardcoded fallback is the failure mode this decision
// exists to remove - see the 2026-10-19 jev-scorer incident, where a missing
// evidence file silently fell back to a stale literal and published false
// confidence badges.
// PRICING (below) is deliberately NOT policy: it is upstream vendor pricing data
// and the decision record does not govern it, so it stays a literal.
// ==========================================================================
const DECISION_DIR = process.env.ROSTER_DECISION_DIR || '/home/mark/projects/fleet-control/bots-fleet/decisions';
const DECISION_JSON = process.env.ROSTER_DECISION_JSON || (DECISION_DIR + '/ADR-002-roster-model-policy.json');
const DECISION_MD = process.env.ROSTER_DECISION_MD || (DECISION_DIR + '/ADR-002-roster-model-policy.md');
function die(reason) {
  console.error('roster-sync: FAIL CLOSED - ' + reason + '. No tree written.');
  process.exit(1);
}
function readDecision() {
  let j, m;
  try { j = JSON.parse(fs.readFileSync(DECISION_JSON, 'utf8')); }
  catch (e) { die('decision file missing or malformed (' + e.message + '): ' + DECISION_JSON); }
  try { m = fs.readFileSync(DECISION_MD, 'utf8'); }
  catch (e) { die('decision markdown sibling missing (' + e.message + '): ' + DECISION_MD); }
  if (!j || !j.id) die('decision has no id');
  if (j.expires) {
    const exp = Date.parse(j.expires);
    if (Number.isFinite(exp) && exp < Date.now()) die('decision expired on ' + j.expires);
  }
  const mdIds = [...new Set((m.match(/ADR-\d+/g) || []))];
  if (!mdIds.includes(j.id)) die('md/json disagree on id: json=' + j.id + ' md=' + (mdIds.join(',') || 'none'));
  for (const other of mdIds) { if (other !== j.id) die('md sibling names a different decision: ' + other); }
  if (!Array.isArray(j.allow)) die('decision has no allow[] array');
  if (!Array.isArray(j.deny_family)) die('decision has no deny_family[] array');
  if (!Array.isArray(j.exclude_protocol)) die('decision has no exclude_protocol[] array');
  if (!Array.isArray(j.deny_exact)) die('decision has no deny_exact[] array');
  if (!j.default_for_unlisted_family) die('decision has no default_for_unlisted_family (a fail-closed default is mandatory)');
  const dfu = j.default_for_unlisted_family;
  if (dfu.action !== 'deny') die('default_for_unlisted_family.action must be "deny" (fail closed), got ' + JSON.stringify(dfu.action));
  if (!dfu.scope) die('default_for_unlisted_family.scope is mandatory - an unscoped family default would also match LOCAL models');
  return j;
}
const DECISION = readDecision();
const DEFAULT_FAMILY = DECISION.default_for_unlisted_family;
// The default rule is only safe because it is scoped. Refuse to run if the decision's scope
// does not cover exactly the accounts this writer writes - an unscoped or widened family
// default would also match LOCAL models (deepseek-ocr-2 is a local llama-swap model that
// matches by name alone).
const scopeText = (DEFAULT_FAMILY.scope || []).join(' ');
for (const acct of ACCOUNTS) { if (!scopeText.includes(acct)) die('default_for_unlisted_family.scope does not cover account ' + acct + ' (got: ' + DEFAULT_FAMILY.scope + ')'); }
if (DEFAULT_FAMILY.family_prefix === undefined || DEFAULT_FAMILY.family_prefix === null) die('default_for_unlisted_family.family_prefix is mandatory');
const BANNED = DECISION.deny_family.map((f) => new RegExp(f.pattern));
const ALLOW = new Set(DECISION.allow.map((a) => a.model));
const DENY_EXACT = new Set(DECISION.deny_exact.map((d) => d.model));
const EXCLUDE = new Set(DECISION.exclude_protocol.map((e) => e.model));
const crypto = require('crypto');
// --dry-run IS HONOURED (BEE 2026-10-20 03:0x, on TQ-34's first finding, still open).
// The flag was never parsed: `node roster-sync.js --dry-run` was ignored and it WROTE THE TREE
// (it created a backup and regenerated all four accounts). Every "let me check what it would do"
// was therefore a write. A writer that owns a file must offer a read-only mode, or the question
// becomes the mutation. TQ-34, 2026-10-19 21:0x, recommendation (Wasp); the same defect is
// visible in the 2026-10-20T08:27:17Z receipt, whose parent_cmd is `... --dry-run` and whose
// tree_sha_before/tree_sha_after are equal - the tree was rewritten to the same bytes, and the
// backup was taken anyway. A dry run that leaves a backup and a rewritten file is not a dry run.
const DRY_RUN = process.argv.slice(2).some(a => a === '--dry-run' || a === '--dry');
const DECISION_SHA = crypto.createHash('sha256').update(fs.readFileSync(DECISION_JSON)).digest('hex');
const WRITER_SHA = crypto.createHash('sha256').update(fs.readFileSync(__filename)).digest('hex');
// 2026-10-20 00:5x (Swan): THE WRITER NOW REFUSES TO WRITE ON DRIFT.
// It used to PRINT a note and write anyway. That is doctrine R-15 in its purest
// form: a check that does not block is a log line, not a check - and the drift
// checker that WOULD have flagged it lives in the 01:40 fleet-mission-check timer,
// so a writer edited at 23:59 was rendered at 00:00:09 and noticed at 01:40, after
// the tree had already been written. THE ORDER WAS INVERTED: the check that detects
// the drift ran AFTER the thing the drift would have corrupted.
// THIS IS THE FIX: one die(), and the 00:00 sync can no longer render an
// unrecorded writer. The sanctioned way to change the writer is unchanged -
// edit, run fleet/ops/sync-roster-baseline.sh, commit - and this gate is what
// makes that procedure BINDING instead of advisory.
const BASELINE_PATH = process.env.ROSTER_BASELINE
  || '/home/mark/projects/fleet-control/fleet/ops/roster-sync.baseline.js';
let BASELINE_SHA = null;
try {
  BASELINE_SHA = crypto.createHash('sha256').update(fs.readFileSync(BASELINE_PATH)).digest('hex');
} catch (e) {
  die('tracked baseline missing or unreadable (' + e.message + '): ' + BASELINE_PATH
      + '. Run fleet/ops/sync-roster-baseline.sh and commit before the writer will write.');
}
if (WRITER_SHA !== BASELINE_SHA) {
  die('writer differs from the tracked baseline (' + BASELINE_PATH + '): live='
      + WRITER_SHA.slice(0, 16) + ' baseline=' + BASELINE_SHA.slice(0, 16)
      + '. The change is not recorded, so this run is refused. Record it: edit the writer, run'
      + ' fleet/ops/sync-roster-baseline.sh, git commit - and if a policy element changed,'
      + ' ADR-002 must change with it.');
}
// 2026-10-20 02:1x (Swan): THE ACCEPTANCE LEDGER GATE - the decision must BE what was
// accepted, and the record of that must live OUTSIDE the decision.
// ADR-002 carries a `receipts` block, and it lives INSIDE the file it certifies: an edit
// that changes the decision's content and deletes the receipt leaves NO trace. The receipt
// is self-attesting, and it is the only copy of the truth. BEE's 19:56 "sharpest remaining
// gap": the detector "protects the status quo of the writer, not the authority of the
// policy." The writer's own sha is pinned - and is now GATED, above. The DECISION, the root
// of the whole chain, was not: a hand-edit of its allow/deny sets was caught by NOTHING,
// because the tree would be re-rendered from the edited decision and would then MATCH the
// edited decision, so the parity check would call it clean.
// THE LEDGER: fleet/ops/decision-ledger.json - in a DIFFERENT repo from the decisions
// (fleet vs bots-fleet), so moving both is a two-repo, two-commit act, visible in two
// diffs, instead of a one-file edit that nothing looked at.
// TO AMEND A DECISION: change the decision, then update the ledger's entry with the new
// raw-bytes sha256 and a receipt saying what changed and on whose authority. Both, in the
// same change. That IS the point - the change is recorded outside the thing it changed.
const LEDGER_PATH = process.env.ROSTER_LEDGER
  || '/home/mark/projects/fleet-control/fleet/ops/decision-ledger.json';
let LEDGER = null;
try {
  LEDGER = JSON.parse(fs.readFileSync(LEDGER_PATH, 'utf8'));
} catch (e) {
  die('acceptance ledger missing or malformed (' + e.message + '): ' + LEDGER_PATH
      + '. A decision cannot be rendered without a record of what was accepted.');
}
const _acc = (LEDGER.accepted || []).find((e) => e && e.id === DECISION.id);
if (!_acc) {
  die('the decision ' + DECISION.id + ' is not in the acceptance ledger (' + LEDGER_PATH
      + '). An unrecorded decision is not an authority.');
}
if (_acc.sha256 !== DECISION_SHA) {
  die('the decision ' + DECISION.id + ' has CHANGED since it was accepted: the ledger records '
      + 'sha256 ' + String(_acc.sha256).slice(0, 16) + '..., the file on disk is '
      + DECISION_SHA.slice(0, 16) + '... . The change was not recorded outside the file it'
      + ' changed. Record it: update ' + LEDGER_PATH + ' with the new sha256 and a receipt'
      + ' saying what changed and on whose authority.');
}
for (const _sib of (_acc.siblings || [])) {
  const _sp = path.join(DECISION_DIR, _sib.file);
  let _sgot = null;
  try {
    _sgot = crypto.createHash('sha256').update(fs.readFileSync(_sp)).digest('hex');
  } catch (e) {
    die('the accepted decision ' + DECISION.id + "'s sibling " + _sib.file
        + ' is missing (' + e.message + ')');
  }
  if (_sgot !== _sib.sha256) {
    die('the accepted decision ' + DECISION.id + "'s SIBLING " + _sib.file
        + ' has changed since it was accepted: the ledger records sha256 '
        + String(_sib.sha256).slice(0, 16) + '..., the file on disk is ' + _sgot.slice(0, 16)
        + '... . The sibling is what a human reads, so a changed sibling is a changed decision.');
  }
}
console.log('roster-sync: policy from ' + DECISION.id + ' decision_sha256[0:16]=' + DECISION_SHA.slice(0, 16)
  + ' writer_sha256[0:16]=' + WRITER_SHA.slice(0, 16)
  + ' baseline_sha256[0:16]=' + BASELINE_SHA.slice(0, 16)
  + ' [writer matches the tracked baseline]');
// Official Go pricing (input/output per 1M tokens). Source: opencode.ai/v2/docs/console/go
const PRICING = {
  // 2026-10-19 23:2x (Swan): minimax-m3.1-flash-free was LIVE and UNPRICED - the fleet's
  // primary was served with no price, so the $0.60/M cap could not be checked on it.
  // Price measured 2026-10-19 from the vendor pricing page (the price book's cited truth
  // source, julien.cloud/opencode-go-models): Input $0, Output $0, Cache Read $0,
  // Cache Write $0. Status: active, released 2026-10-19. A PRICE LOOKUP, not a policy.
  'minimax-m3.1-flash-free': { input: 0, output: 0, free: true },
  'beam-free': { input: 0, output: 0, free: true },
  'longcat-2.5-preview-free': { input: 0, output: 0, free: true },
  'step-5-preview': { input: 1.00, output: 2.70 },
  'space-bunny': { input: 0.15, output: 0.60 },
  'deepseek-v4.1-flash': { input: 0.15, output: 0.60 },
  'deepseek-v4-pro': { input: 0.66, output: 1.98 },
  'glm-5.3-flash': { input: 0.15, output: 0.50 },
  'glm-5.1': { input: 1.40, output: 4.40 },
  'glm-5.2': { input: 1.40, output: 4.40 },
  'glm-5.3': { input: 1.40, output: 4.40 },
  'hy3': { input: 0.14, output: 0.58 },
  'hy4-preview': { input: 0.834, output: 2.501 },
  'mimo-v2.5': { input: 0.14, output: 0.28 },
  'mimo-v2.5-pro': { input: 0.435, output: 0.87 },
  'mimo-v2.6-flash': { input: 0.14, output: 0.28 },
  'mimo-v2.6-pro': { input: 0.435, output: 0.87 },
  'claude-haiku-5-5': { input: 0.10, output: 0.50 },
  'qwen3.7-plus': { input: 0.40, output: 1.60 },
  'qwen3.7-max': { input: 2.00, output: 6.00 },
  'qwen3.8-flash': { input: 0.15, output: 0.47 },
  'qwen3.8-max': { input: 2.00, output: 6.00 },
  'gpt-6-luna': { input: 0.10, output: 0.50 },
  'gpt-5.6-luna': { input: 0.20, output: 1.20 },
  'muse-spark-1.2-contributor': { input: 0.10, output: 0.20 },
  'muse-spark-1.3-contributor': { input: 0.10, output: 0.20 },
  'minimax-m3': { input: 0.30, output: 1.20 },
  'minimax-m2.5': { input: 0.30, output: 1.20 },
  'minimax-m2.7': { input: 0.30, output: 1.20 },
  'longcat-2.0': { input: 0.30, output: 1.20 },
  'gemini-4-argon-contributor': { input: 4.00, output: 20.00 },
  'omen-alpha': { input: 0.10, output: 0.20 },
  'qwen3.6-plus': { input: 0.40, output: 1.60 },
};

function isBanned(id) { return BANNED.some((r) => r.test(id)); }
function isDisabled(id) {
  if (ALLOW.has(id)) return false;   // explicit carve-out wins over a name pattern
  if (DENY_EXACT.has(id)) return true;
  if (isBanned(id)) return true;     // unconditional family ban (kimi-, grok-)
  // default_for_unlisted_family: members of a default-denied family that are not
  // explicitly allowed are DENIED, not permitted by omission.
  if (id.startsWith(DEFAULT_FAMILY.family_prefix)) return true;
  return false;
}

const key = process.env.OPENCODE_API_KEY_DEFAULT;
if (!key) { console.error('roster-sync: no OPENCODE_API_KEY_DEFAULT in env'); process.exit(1); }

https.get(GO_BASE_URL + '/models', { headers: { authorization: 'Bearer ' + key, 'x-opencode-session': 'oc-roster-sync' } }, (res) => {
  let buf = '';
  res.on('data', (c) => (buf += c));
  res.on('end', () => {
    try {
      const roster = JSON.parse(buf).data.map((m) => m.id).sort();
      const cfg = stripComments(fs.readFileSync(CONFIG, 'utf8'));
      const doc = JSON.parse(cfg);
      let changed = 0;
      for (const acct of ACCOUNTS) {
        if (!doc.providers[acct]) {
          doc.providers[acct] = {
            name: acct,
            env: [envName(acct)],
            package: '@opencode/ai/providers/openai-compatible',
            settings: { baseURL: GO_BASE_URL },
            headers: {},
            models: {},
          };
        }
        const pv = doc.providers[acct];
        const existing = pv.models || {};
        const next = {};
        // keep + fix existing
        for (const id of Object.keys(existing)) {
          if (!roster.includes(id)) continue; // dropped from roster
          if (EXCLUDE.has(id)) continue; // protocol-mismatch: /responses-only model, tree speaks /chat/completions
          const e = { ...existing[id] };
          if (PRICING[id]) { const p = PRICING[id]; e.cost = { input: p.input, output: p.output, cacheRead: p.cacheRead || 0, cacheWrite: p.cacheWrite || 0 }; }
          e.disabled = isDisabled(id);
          next[id] = e;
        }
        // add new
        for (const id of roster) {
          if (next[id]) continue;
          if (EXCLUDE.has(id)) continue; // protocol-mismatch: /responses-only model, tree speaks /chat/completions
          const p = PRICING[id];
          next[id] = {
            name: id,
            ...(p ? { cost: { input: p.input, output: p.output, cacheRead: p.cacheRead || 0, cacheWrite: p.cacheWrite || 0 } } : {}),
            capabilities: { tools: true, input: ['text', 'image'], output: ['text'] },
            limit: existing[id]?.limit || { context: 1048576, output: 131072 },
            disabled: isDisabled(id),
          };
          changed++;
        }
        // 2026-10-19 (Wasp): baseURL is RE-ASSERTED on every provider, not only newly created
        // ones. Previously an existing provider with a stale lane kept it forever, and the
        // writer would have written a 'healthy' tree pointing at the wrong endpoint.
        pv.settings = { ...(pv.settings || {}), baseURL: GO_BASE_URL };
        pv.headers = { ...(pv.headers || {}), 'x-opencode-session': sessionHeader(acct) }; // MERGE — the old form clobbered any other header (L100 latent trap)
        pv.models = next;
      }
      // PART 3 (IDEMPOTENCE): the backup name must carry a TIME. The old name was a UTC
        // DATE, so two runs on one UTC day wrote the SAME file and copyFileSync OVERWROTE
        // - the first run's only record was destroyed by the second.
        // A TIME alone is not enough: the timestamp above is truncated to whole SECONDS, so two
        // runs in the same second collide. And copyFileSync OVERWRITES silently, so the first
        // run's only record of the tree is destroyed by the second. So: time-of-day AND a
        // random suffix, and COPYFILE_EXCL so a name that is somehow already taken REFUSES the
        // write instead of destroying the earlier record. (Swan 2026-10-20 02:0x: "the name must
        // carry time-of-day AND a random suffix, and the fix must also not silently reuse an
        // existing name - because a second same-day run that finds its own name taken must not
        // overwrite anything.")
        const backup = CONFIG + '.bak-' + new Date().toISOString().replace(/:/g, '').replace(/\..*$/, 'Z')
          + '-' + crypto.randomBytes(4).toString('hex');
      if (!DRY_RUN) {
        try {
          fs.copyFileSync(CONFIG, backup, fs.constants.COPYFILE_EXCL);
        } catch (e) {
          die('the backup name was already taken (' + path.basename(backup) + '), so the tree was NOT '
            + 'written. A backup that overwrites the previous one destroys the only record of the '
            + 'earlier tree; refusing is the correct outcome. (' + e.message + ')');
        }
      }
      const tmp = CONFIG + '.tmp';
      fs.writeFileSync(tmp, '// auto-managed by roster-sync.mjs — do not hand-edit model lists\n'
        + '// policy source: ' + DECISION.id + ' decision_sha256[0:16]=' + DECISION_SHA.slice(0, 16) + '\n'
        + JSON.stringify(doc, null, 2) + '\n');
      // THE GATE (2026-10-20 03:0x, Swan): THE WRITE IS GATED BY AN INDEPENDENT CHECK.
// Hornet, 19:59: "the ordering is backwards for prevention: writer 00:00 -> probe
// 00:01 -> drift check 01:40. Nothing gates the write." That was true then.
// THE GATE IS NOT INSIDE THIS FUNCTION, and that is the whole point. A self-check
// here would be TAUTOLOGICAL: the rendered tree is derived from the same in-memory
// state a self-check would compare against, so it could not fail. That is exactly
// the defect Hornet found in a different script - A CHECK THAT CANNOT FAIL IS NOT A
// PASS - and I was about to build one.
// SO THE CHECK IS A SEPARATE PROCESS with its own INDEPENDENT re-derivation of the
// decision's rules, pointed at the TEMP file. The temp file becomes the live tree
// ONLY if the check agrees. A check that only reports is a log line, not a check;
// this one is wired INTO the write path, so it BLOCKS.
// (It is BEE's check-roster-tree-state.py - the one Hornet called "the only thing
// that could catch a tree/writer divergence" - promoted from a report at 01:40 to a
// gate at 00:00:09. It also exits 3 on MEASURED-NOTHING, which is Hornet's
// sibling clause already living in the code.)
const TREE_CHECK = process.env.ROSTER_TREE_CHECK
  || '/home/mark/projects/fleet-control/fleet/ops/check-roster-tree-state.py';
let _checkOut = '';
let _checkRc = 3;
try {
  const _r = require('child_process').spawnSync('python3', [TREE_CHECK], {
    env: Object.assign({}, process.env, {
      FLEET_TREE: tmp,
      FLEET_ADR: DECISION_JSON,
      FLEET_WRITER: __filename,
      // STRICT: in the write path, staleness is a FAILURE. In the 01:40 report it is
      // not - staleness is the sync's job. The same check, two meanings, and the mode is
      // explicit at the call site AND in the verdict line. (Proven the hard way: the
      // default mode let a fault-injected tree through and wrote it.)
      FLEET_STRICT: '1',
    }),
    encoding: 'utf8',
  });
  _checkOut = String(_r.stdout || '') + String(_r.stderr || '');
  _checkRc = _r.status === null ? 3 : _r.status;
} catch (e) {
  die('the tree gate could not be run (' + e.message + '). A gate that cannot run is not a pass.');
}
if (_checkRc !== 0) {
  try { fs.unlinkSync(tmp); } catch (e) {}
  die('the rendered tree did not satisfy the decision, so it was NOT written. The gate said:\n'
      + _checkOut.trim());
}
      if (!DRY_RUN) {
        fs.renameSync(tmp, CONFIG);
      } else {
        // A dry run leaves the tree ALONE: no backup, no temp file, no rename. It still
        // reports what it WOULD have written, and it still runs the same independent gate
        // against the rendered temp file, so the dry run is not a weaker check - it is the
        // same check, against a file that never becomes the tree.
        try { fs.unlinkSync(tmp); } catch (e) {}
        console.log('roster-sync: DRY RUN - nothing written. The tree was NOT modified, no backup '
          + 'was taken, and no temp file was left behind.');
      }
      // THE RECEIPT (2026-10-20 03:0x, Swan): THE TRACE MUST COME FROM THE WRITER, NOT
// FROM THE SCHEDULER. On 2026-10-19 19:52 a writer run landed that no journal
// recorded - because the journal records the SCHEDULER's runs and that was a MANUAL
// one - and the tree it wrote (removing gpt-5.6-luna and gpt-6-luna from all four
// accounts) had to be reconstructed afterwards from backup forensics. A trace that
// only exists when the run was scheduled is not a trace.
// (The journal is NOT empty - the 00:00 timer run is in it. The 19:52 run is not,
// because it was not the timer. That is the distinction, and it is the whole reason
// the receipt has to live in the writer.)
const RECEIPT_DIR = process.env.FLEET_WRITER_RECEIPT_DIR || '/home/mark/.config/opencode/receipts';
try {
  fs.mkdirSync(RECEIPT_DIR, { recursive: true });
  // The parent's command line is the EVIDENCE of how this run was invoked (see invocation below).
  const _parentCmd = (() => { try { return require('fs').readFileSync('/proc/' + process.ppid + '/cmdline', 'utf8').replace(/\0/g, ' ').trim(); } catch (e) { return 'unknown'; } })();
  // === THE ACTOR DERIVATION (BEE 2026-10-20 03:2x) ==========================================
  // The 2026-10-20T08:27:17Z receipt was WASP's `exec` - a GATEWAY-LAUNCHED run - and it
  // recorded author="mark". "mark" is the OS ACCOUNT: every agent on this host runs as "mark",
  // so that field names the MACHINE while reading like a person's name. It is the same defect
  // Swan fixed for the TRIGGER (an inherited INVOCATION_ID proves nothing), still unfixed for
  // the ACTOR.
  //
  // WHAT THE WRITER CAN DERIVE, AND WHAT IT CANNOT:
  //  - it CANNOT name the agent that called it. The gateway does not stamp a per-caller
  //    identity into the environment it hands to an exec, so the actor is NOT in this
  //    process's world. Naming one would be inventing provenance.
  //  - it CAN derive WHERE the run came from, and it can carry the EVIDENCE.
  //
  // SO: the actor is the caller's to declare (ROSTER_AUTHOR), and when the caller did not
  // declare it the honest answer is UNATTRIBUTED - never the OS account. A receipt that
  // cannot name its actor SAYS SO; a receipt that names the machine DISGUISES the gap.
  // The evidence travels with it: the cgroup unit (which service scope this run is in), the
  // ancestor chain (how it was reached), and the parent command (what launched it).
  // The caller-side stamp is the fleet's contract to add - this is the gap, named.
  const _cgroupUnit = (() => { try {
      const c = require('fs').readFileSync('/proc/self/cgroup', 'utf8');
      const m = c.match(/([A-Za-z0-9_.@-]+\.service)/);
      return m ? m[1] : null;
    } catch (e) { return null; } })();
  const _ancestorChain = (() => { try {
      const out = []; let p = process.ppid;
      for (let i = 0; i < 6 && p > 1; i++) {
        const c = require('fs').readFileSync('/proc/' + p + '/cmdline', 'utf8').replace(/\0/g, ' ').trim();
        out.push(p + ': ' + (c || '(kernel thread)'));
        // /proc/<pid>/stat: 1=pid, 2=comm (MAY CONTAIN SPACES, so slice to the last ')'),
        // 3=state, 4=ppid. split()[3] read the STATE as the parent, so the chain stopped
        // after ONE entry - and an instrument that cannot see the whole chain cannot see
        // what it is looking for.
        const st = require('fs').readFileSync('/proc/' + p + '/stat', 'utf8');
        const rest = st.slice(st.lastIndexOf(')') + 2).split(' ');
        p = Number(rest[1]);
        if (!Number.isFinite(p) || p <= 1) break;
      }
      return out;
    } catch (e) { return ['unavailable: ' + e.message]; } })();
  const _gatewayUnit = process.env.OPENCLAW_SYSTEMD_UNIT || 'openclaw-gateway-bee.service';
  // A run inside the GATEWAY's own unit was launched THROUGH the gateway - by an agent, or by a
  // human at a terminal. Either way the OS user is NOT the actor.
  // WAS THIS RUN LAUNCHED THROUGH THE GATEWAY? The cgroup unit CANNOT answer it: a
  // gateway-launched run's cgroup is 'user@1000.service' (a slice), not the gateway's own
  // unit name - so a cgroup comparison NEVER MATCHED, and every gateway run was recorded as
  // a plain manual run whose actor was the OS account. (Measured, then fixed, in the same
  // act: the first version of this derivation tested exactly that comparison and always
  // said no.) THE ANCESTOR CHAIN is the evidence: the gateway's own process is in it.
  const _inGatewayChain = _ancestorChain.some(l =>
      /openclaw\/dist\/index\.js gateway|spawn-broker\/worker\.js|service-child-group-anchor/.test(l));
  const _stampedAuthor = (process.env.ROSTER_AUTHOR || '').trim();
  const _stampedTrigger = (process.env.ROSTER_TRIGGER || '').trim();
  // ONE derivation, so `invocation` and `trigger` can never contradict each other again.
  const _triggerKind = _stampedTrigger
    ? (_stampedTrigger.toLowerCase().includes('timer') ? 'timer' : 'manual')
    : (/systemd/.test(_parentCmd) ? 'timer' : 'manual');
  const _triggerDetail = _stampedTrigger
    ? 'ROSTER_TRIGGER (stamped by the caller)'
    : (/systemd/.test(_parentCmd)
      ? 'the parent process IS systemd, so this is a real unit run'
      : ('the parent is NOT systemd (' + _parentCmd.slice(0, 60) + '), so this is a manual run'
         + (_inGatewayChain ? ' launched THROUGH the gateway - an inherited INVOCATION_ID names the ENCLOSING SCOPE, not the caller' : '')));
  // The actor: the CALLER declares it, or the receipt says it does not know.
  const _author = _stampedAuthor
    ? _stampedAuthor
    : (_inGatewayChain
      ? 'unattributed'
      : (/systemd/.test(_parentCmd)
        ? 'systemd (a unit run: the scheduler is the actor, not a person)'
        : (process.env.USER || process.env.LOGNAME || 'unknown')));
  const _authorSource = _stampedAuthor
    ? 'ROSTER_AUTHOR (stamped by the caller)'
    : (_inGatewayChain
      ? 'none - the run inherited the gateway\'s environment and stamped nothing. THE CALLER MUST STAMP ROSTER_AUTHOR; until it does, the actor of a gateway-launched run is UNKNOWN, and "unknown" is the correct value while "mark" is a false one.'
      : (/systemd/.test(_parentCmd)
        ? 'the parent process IS systemd, so this is a unit run and the unit - not a person - is the actor'
        : 'environment USER/LOGNAME - a direct shell invocation with no gateway in the ancestor chain, so the OS user IS the actor here'));
  const _rcpt = {
          at: new Date().toISOString(),
          // THE 4-PART RULE (Hornet, 2026-10-19 23:1x): receipt, attribution, idempotence,
          // precedent. THE FIELD NAMES ARE THE SPEC'S NAMES - a file without them is a FILE,
          // not a receipt. (My first receipt used my own names: at/trigger/before_sha256/...
          // - the same "wrong shape" defect as everything else tonight.)
          // ATTRIBUTION: the 21:00 render's author was unrecoverable. So: the invoking
          // identity, the trigger kind, the parent command line and the pid - together,
          // because any ONE of them alone can be absent.
          // ATTRIBUTION MUST NOT TRUST AN INHERITED ENVIRONMENT. A manual run launched from
          // the gateway inherits the GATEWAY's systemd INVOCATION_ID - so my own manual run
          // was recorded as 'timer'. That is the 21:00 render's defect in a new costume: a
          // receipt that can be wrong about who ran it. ⇒ A RUN THAT SAYS WHO TRIGGERED IT
          // IS NOT A TIMER RUN. Only an unstamped run with an inherited INVOCATION_ID may
          // call itself a timer, and it says so explicitly.
          dry_run: DRY_RUN,
          // THE INVOCATION IS DERIVED FROM THE PARENT PROCESS, NOT FROM AN INHERITED ENV VAR.
          // (BEE 2026-10-20 03:1x.) A receipt that says 'timer' while its OWN parent_cmd
          // says 'timeout 120 node .../roster-sync.js --dry-run' - which is NOT the timer's
          // ExecStart (/usr/bin/node .../roster-sync.js) - CONTRADICTS ITSELF, and the
          // contradiction is in the receipt's own fields. The 2026-10-20T08:27:17Z receipt said
          // 'timer (inherited INVOCATION_ID - the caller did not stamp it)' for a MANUAL run.
          // The reason it believed that: an INHERITED INVOCATION_ID (from the gateway's own
          // systemd scope) is treated as evidence of a timer. IT IS NOT EVIDENCE OF ANYTHING -
          // it names the enclosing scope, not the caller.
          // SO THE VOCABULARY IS 'timer' | 'manual' (the fleet's controlled vocabulary, so
          // the check can compare it), and the DERIVATION IS EVIDENCE: a real timer run's
          // parent IS '/usr/lib/systemd/systemd --user' (measured 03:09:31). A parent that
          // is a shell, a timeout, or a node wrapper is a MANUAL run, however it was invoked.
          // A STAMPED ROSTER_TRIGGER still wins, because the caller said so outright.
          invocation: _triggerKind,
          invocation_detail: _triggerDetail,
          author: _author,
          author_source: _authorSource,
          trigger: _stampedTrigger || (_triggerKind === 'timer' ? 'systemd-timer' : 'manual'),
          cgroup_unit: _cgroupUnit,
          launched_through_gateway: _inGatewayChain,
          ancestor_chain: _ancestorChain,
          host: require('os').hostname(),
          pid: process.pid,
          parent_pid: process.ppid,
          parent_cmd: _parentCmd,
          decision_id: DECISION.id,
          decision_sha: DECISION_SHA,
          writer_sha: WRITER_SHA,
          target: CONFIG,
          roster_count: roster.length,
          account_model_counts: Object.fromEntries(ACCOUNTS.map((a) => [a, Object.keys((doc.providers[a] || {}).models || {}).length])),
          excluded: Array.from(EXCLUDE),
          new_models_added: changed,
          // tree_sha_before is the BACKUP FILE - copyFileSync(CONFIG, backup) happens BEFORE
          // the write, so the backup IS the before state. Reading CONFIG after the rename
          // gives before == after, which is a receipt that cannot show a change.
          // tree_sha_before is the BACKUP FILE - copyFileSync(CONFIG, backup) happens BEFORE
          // the write, so the backup IS the before state. Reading CONFIG after the rename
          // gives before == after, which is a receipt that cannot show a change.
          // (A DRY RUN TAKES NO BACKUP, so there is no backup file to read: the before
          // state is then the tree itself, and before == after is CORRECT - nothing was
          // written. Reading a file that does not exist would abort the receipt.)
          tree_sha_before: crypto.createHash('sha256')
            .update(fs.readFileSync(DRY_RUN ? CONFIG : backup)).digest('hex'),
          tree_sha_after: crypto.createHash('sha256').update(fs.readFileSync(CONFIG)).digest('hex'),
          gate: 'check-roster-tree-state.py rc=0 against the temp file, before the rename',
        };
  fs.writeFileSync(RECEIPT_DIR + '/' + String(_rcpt.at).replace(/[:.]/g, '-')
    + '-' + crypto.randomBytes(3).toString('hex') + '.json',
    JSON.stringify(_rcpt, null, 2) + '\n');
} catch (e) {
  console.error('roster-sync: WARNING - could not write the receipt: ' + e.message);
}
      console.log('roster-sync: roster=' + roster.length + ' accounts=' + ACCOUNTS.length
        + ' new-models-added=' + changed + ' invocation=' + _triggerKind
        + ' author=' + _author + ' backup=' + path.basename(backup));
    } catch (e) { console.error('roster-sync failed:', e.message); process.exit(1); }
  });
});

function stripComments(s) {
  s = s.replace(/^\s*\/\/.*$/gm, '');
  s = s.replace(/,\s*([}\]])/g, '$1');
  return s;
}
