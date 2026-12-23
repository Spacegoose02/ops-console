// Turns an agent's question into one-tap answers.
//   "A) Use SQLite  B) Keep JSON"        -> [A) Use SQLite, B) Keep JSON]
//   "**Option 2:** ship it"              -> [2) ship it]
//   "Should I open the PR now?"          -> [Yes, No]
// Plans get Approve / Reject and permission prompts get Allow / Deny.

import { redact } from '../feed/read.mjs';

// Whitespace after the delimiter keeps "C:\\Code" and "e.g." from looking like choices.
const LETTERED = /^\s*(?:[-*]\s*)?(?:\*\*)?(?:option\s+)?([A-F])(?:\*\*)?\s*[).:\]](?:\*\*)?\s+(?:\*\*)?(.+?)\s*$/i;
const NUMBERED_OPTION = /^\s*(?:[-*]\s*)?(?:\*\*)?option\s+([1-9])(?:\*\*)?\s*[).:\]]?\s*(?:\*\*)?\s*(.+?)\s*$/i;
const NUMBERED = /^\s*(?:\*\*)?([1-9])(?:\*\*)?[).](?:\*\*)?\s+(.+?)\s*$/;
const ASKS_TO_PICK = /\b(which|choose|pick|prefer|what would you like|select|your call)\b/i;
// "Should I merge now or wait for review?" is a choice, not a yes/no.
const EITHER_OR = /\b(?:should I|shall I|do you want me to|want me to|would you like me to)\s+([^?\n,;]{2,70}?),?\s+or\s+(?:should I\s+|shall I\s+)?([^?\n,;]{2,70}?)\s*\?\s*(?:\*\*)?\s*$/i;
const YES_NO = /\b(should I|shall I|do you want( me)? to|want me to|would you like( me)? to|ok(ay)? to|can I|may I|proceed\??|go ahead\??)\b[^?\n]*\?\s*(\**)?\s*$/i;

const clean = (s) => s.replace(/\*\*/g, '').replace(/\s+/g, ' ').trim();
const clip = (s, n = 120) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

const cap = (s) => s.charAt(0).toUpperCase() + s.slice(1);

// The last numbered list in the text, when it counts up from 1.
function numberedList(lines) {
  let run = [];
  let last = [];
  for (const line of lines) {
    const m = line.match(NUMBERED);
    if (!m) continue;
    if (m[1] === '1') run = [];
    else if (Number(m[1]) !== run.length + 1) continue;
    run.push({ key: m[1], label: clip(clean(m[2])) });
    last = run;
  }
  return last;
}

export function parseOptions(text = '') {
  const lines = String(text).split('\n');
  const found = [];
  const seen = new Set();
  for (const line of lines) {
    const m = line.match(LETTERED) || line.match(NUMBERED_OPTION);
    if (!m) continue;
    const key = m[1].toUpperCase();
    if (seen.has(key)) continue; // later "A)" in a different list: keep the first
    seen.add(key);
    found.push({ key, label: clip(clean(m[2])) });
  }
  // A lone "A." at the start of a sentence isn't a choice.
  // Choices count up from the first letter; anything else is prose.
  const ordered = found.every((o, i) => o.key === (/\d/.test(o.key) ? String(i + 1) : String.fromCharCode(65 + i)));
  if (found.length >= 2 && ordered) return found.slice(0, 6).map((o) => ({ ...o, answer: `${o.key}) ${o.label}` }));
  const tail = String(text).trim().split('\n').slice(-3).join(' ');
  const numbered = ASKS_TO_PICK.test(tail) || ASKS_TO_PICK.test(lines.find((l) => /\?\s*(\*\*)?\s*$/.test(l)) || '') ? numberedList(lines) : [];
  if (numbered.length >= 2 && numbered.length <= 6) return numbered.map((o) => ({ ...o, answer: `${o.key}) ${o.label}` }));
  const either = tail.match(EITHER_OR);
  if (either && !/^(not|no|leave it)\b/i.test(either[2].trim())) {
    return either.slice(1, 3).map((t, i) => {
      const label = cap(clean(t));
      return { key: String.fromCharCode(65 + i), label, answer: `${label}.` };
    });
  }
  if (YES_NO.test(tail)) return [{ key: 'yes', label: 'Yes', answer: 'Yes, go ahead.' }, { key: 'no', label: 'No', answer: 'No, hold off.' }];
  return [];
}

export const PLAN_OPTIONS = [
  { key: 'approve', label: 'Approve', answer: 'Approved. Go ahead with the plan.', behavior: 'allow' },
  { key: 'reject', label: 'Reject', answer: 'Not approved. Stop and wait for me.', behavior: 'deny' },
];
export const PERMISSION_OPTIONS = [
  { key: 'allow', label: 'Allow', answer: 'Allowed.', behavior: 'allow' },
  { key: 'deny', label: 'Deny', answer: 'Denied from the ops console.', behavior: 'deny' },
];

/** "Bash(npm test:*)" for the rules Claude Code suggests; '' when there are none. */
export function suggestedRules(suggestions) {
  return (Array.isArray(suggestions) ? suggestions : [])
    .filter((s) => s?.type === 'addRules' && s.behavior === 'allow' && Array.isArray(s.rules))
    .flatMap((s) => s.rules)
    .filter((r) => typeof r?.toolName === 'string')
    .map((r) => (r.ruleContent ? `${r.toolName}(${r.ruleContent})` : r.toolName));
}

/** Allow / Deny, plus "Always allow" when Claude Code offers a rule for it. */
export function permissionOptions(suggestions) {
  const rules = suggestedRules(suggestions);
  if (!rules.length) return PERMISSION_OPTIONS;
  return [
    ...PERMISSION_OPTIONS,
    { key: 'always', label: `Always allow ${clip(rules.join(', '), 80)}`, answer: `Always allowed: ${rules.join(', ')}`, behavior: 'allow', always: true },
  ];
}

/** Every question of an AskUserQuestion input, tidied for the console. */
export function askUserQuestions(input = {}) {
  return (Array.isArray(input.questions) ? input.questions : []).slice(0, 6).map((q) => ({
    question: redact(q?.question).slice(0, 2000),
    multiSelect: Boolean(q?.multiSelect),
    options: (Array.isArray(q?.options) ? q.options : []).slice(0, 8).map((o) => ({
      label: redact(o?.label ?? o).slice(0, 300),
      description: redact(o?.description).slice(0, 500),
    })),
  }));
}

// One-tap buttons only fit a single pick-one question. Several questions, or
// a pick-many one, get a small form instead (see public/calls.js).
export function askUserQuestionOptions(input = {}) {
  const qs = askUserQuestions(input);
  if (qs.length !== 1 || qs[0].multiSelect) return [];
  return qs[0].options.slice(0, 6).map((o, i) => {
    const label = clip(clean(o.label));
    const key = String.fromCharCode(65 + i);
    return { key, label, answer: `${key}) ${label}`, value: o.label };
  });
}
