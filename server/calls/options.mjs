// Turns an agent's question into one-tap answers.
//   "A) Use SQLite  B) Keep JSON"        -> [A) Use SQLite, B) Keep JSON]
//   "**Option 2:** ship it"              -> [2) ship it]
//   "Should I open the PR now?"          -> [Yes, No]
// Plans get Approve / Reject and permission prompts get Allow / Deny.

const LETTERED = /^\s*(?:[-*]\s*)?(?:\*\*)?(?:option\s+)?([A-F])(?:\*\*)?\s*[).:\]]\s*(?:\*\*)?\s*(.+?)\s*$/i;
const NUMBERED_OPTION = /^\s*(?:[-*]\s*)?(?:\*\*)?option\s+([1-9])(?:\*\*)?\s*[).:\]]?\s*(?:\*\*)?\s*(.+?)\s*$/i;
const YES_NO = /\b(should I|shall I|do you want( me)? to|want me to|would you like( me)? to|ok(ay)? to|can I|may I|proceed\??|go ahead\??)\b[^?\n]*\?\s*(\**)?\s*$/i;

const clean = (s) => s.replace(/\*\*/g, '').replace(/\s+/g, ' ').trim();
const clip = (s, n = 120) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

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
  if (found.length >= 2) return found.slice(0, 6).map((o) => ({ ...o, answer: `${o.key}) ${o.label}` }));
  const tail = String(text).trim().split('\n').slice(-3).join(' ');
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

// AskUserQuestion's structured input -> options for its first question.
export function askUserQuestionOptions(input = {}) {
  const q = Array.isArray(input.questions) ? input.questions[0] : null;
  if (!q?.options?.length) return [];
  return q.options.slice(0, 6).map((o, i) => {
    const label = clip(clean(String(o.label ?? o)));
    const key = String.fromCharCode(65 + i);
    return { key, label, answer: `${key}) ${label}` };
  });
}
