#!/usr/bin/env node
// roster-sync: reconcile the 4 opencode-go provider model maps with the LIVE go roster.
// Auto-update mechanism for custom providers (opencode v2 has no catalog discovery for them).
// Runs via oc-roster-sync.timer (daily) and on demand. Zero dependencies.
'use strict';
const fs = require('fs');
const https = require('https');
const path = require('path');

const CONFIG = '/home/mark/.config/opencode/opencode.jsonc';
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
const BANNED = [/^kimi-/, /^grok-/, /(^|-)deepseek-/]; // fleet hard bans: the whole deepseek family is banned by this pattern.
// CORRECTED 2026-10-19 (Swan): the trailing comment here used to read "disabled only for deepseek-v4-pro (>$0.60)" -
// that was FALSE and described a narrower policy than the regex implements; it is the comment that justified a
// too-wide pattern. Actual behaviour: every deepseek-* is banned, EXCEPT the models in ALLOW (next line),
// which is checked BEFORE this family in isDisabled(). See ALLOW below for Mark's 2026-10-19 11:32 approval.
// ALLOW is checked BEFORE the BANNED family. Rule file first, tree second — an explicit carve-out
// wins over a name pattern. Without this, a single regex can ban a model Mark explicitly approved.
const ALLOW = new Set(['deepseek-v4.1-flash']); // Mark 2026-10-19 11:32 — deepseek-v4.1-flash approved
// EXCLUDE: models the opencode TREES cannot serve are never written into the trees.
// CORRECTION 2026-10-19 18:3x (BEE, own live probe): the previous comment said
// "dead models ... returns HTTP 400 upstream" -- that reason was FALSE and would
// propagate a false fact. muse-spark-1.3-contributor is a LIVE model:
//   /chat/completions -> 400 ModelProtocolUnsupported   (the protocol the trees speak)
//   /responses        -> 200, error:null                 (resp_6ad6b15410ecff7844d542b4)
// ADDENDUM 2026-10-19 20:00 (Swan): 1.2 was excluded on the same premise and had NEVER been probed.
// Now probed directly -- muse-spark-1.2-contributor -> /responses HTTP 200, status incomplete, error null
// (resp_6ad6bf052d263004593); 1.3 re-probed identically (resp_6ad6bf06a24959718b1). BOTH are live;
// both are in the 37-model upstream catalog. The exclusion of 1.2 is CORRECT (the trees speak
// openai-completions) but it had been justified by a premise nobody checked.
// It is excluded from the trees because they bind openai-completions, NOT because it
// is dead. The correct durable fix is to bind it openai-responses where /responses is
// used (the OpenClaw harness) -- do not delete the model on "dead" grounds.
// 2026-10-19 (Wasp): gpt-5.6-luna and gpt-6-luna are LIVE and were ENABLED in all four
// trees, but the trees bind openai-completions and these two only speak /responses.
// Measured: chat/completions -> "Model does not support this protocol." ;
// /responses -> 200, status=completed. Protocol-mismatch, NOT dead -- same class as
// muse-spark above. Excluded from the TREES only; they remain usable in the HARNESS,
// which can bind api: openai-responses per model.
const EXCLUDE = new Set(['muse-spark-1.2-contributor', 'muse-spark-1.3-contributor',
                        'gpt-5.6-luna', 'gpt-6-luna']);

// Official Go pricing (input/output per 1M tokens). Source: opencode.ai/v2/docs/console/go
const PRICING = {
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
function isDisabled(id) { if (ALLOW.has(id)) return false; return isBanned(id); }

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
      const backup = CONFIG + '.bak-' + new Date().toISOString().slice(0, 10);
      fs.copyFileSync(CONFIG, backup);
      const tmp = CONFIG + '.tmp';
      fs.writeFileSync(tmp, '// auto-managed by roster-sync.mjs — do not hand-edit model lists\n' + JSON.stringify(doc, null, 2) + '\n');
      fs.renameSync(tmp, CONFIG);
      console.log('roster-sync: roster=' + roster.length + ' accounts=' + ACCOUNTS.length + ' new-models-added=' + changed + ' backup=' + path.basename(backup));
    } catch (e) { console.error('roster-sync failed:', e.message); process.exit(1); }
  });
});

function stripComments(s) {
  s = s.replace(/^\s*\/\/.*$/gm, '');
  s = s.replace(/,\s*([}\]])/g, '$1');
  return s;
}
