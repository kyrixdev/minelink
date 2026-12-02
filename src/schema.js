// The action schema: the only thing a brain may return. Anything else is rejected.
export const ACTIONS = ['click', 'type', 'scroll', 'goto', 'wait', 'ask_human', 'done', 'noop'];
export const OUTCOMES = ['sent', 'skipped', 'failed', 'needs_human', 'no_channel'];
export const MAX_WAIT_MS = 10000;

function extractJson(raw) {
  if (raw && typeof raw === 'object') return raw;
  let s = String(raw ?? '').trim();
  s = s.replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '').trim();
  try { return JSON.parse(s); } catch { /* fall through */ }
  const start = s.indexOf('{'), end = s.lastIndexOf('}');
  if (start >= 0 && end > start) {
    try { return JSON.parse(s.slice(start, end + 1)); } catch { /* fall through */ }
  }
  return null;
}

const str = (v, max = 4000) => (typeof v === 'string' ? v.slice(0, max) : '');

export function parseAction(raw, size = { width: 1100, height: 640 }) {
  const W = size.width, H = size.height;
  let obj = extractJson(raw);
  if (Array.isArray(obj)) obj = obj[0];
  if (!obj || typeof obj !== 'object') return { ok: false, error: 'reply is not a JSON object' };
  const kind = String(obj.action || obj.type_ || '').toLowerCase();
  if (!ACTIONS.includes(kind)) return { ok: false, error: `unknown action "${obj.action}"` };
  const a = { action: kind, thought: str(obj.thought, 600) };

  switch (kind) {
    case 'click': {
      if (Number.isFinite(+obj.x) && Number.isFinite(+obj.y) && obj.x !== null && obj.y !== null) {
        a.x = Math.round(+obj.x); a.y = Math.round(+obj.y);
        if (a.x < 0 || a.y < 0 || a.x > W || a.y > H) return { ok: false, error: `click (${a.x},${a.y}) is outside the ${W}x${H} viewport` };
      } else if (str(obj.target)) a.target = str(obj.target, 120);
      else return { ok: false, error: 'click needs x,y or target' };
      break;
    }
    case 'type':
      a.text = str(obj.text, 2000);
      if (!a.text) return { ok: false, error: 'type needs text' };
      a.submit = obj.submit === true;
      break;
    case 'scroll':
      a.direction = obj.direction === 'up' ? 'up' : obj.direction === 'down' ? 'down' : null;
      if (!a.direction) return { ok: false, error: 'scroll direction must be up or down' };
      a.amount = Math.max(50, Math.min(1200, Math.round(+obj.amount || 300)));
      a.area = obj.area === 'messages' ? 'messages' : 'channels';
      break;
    case 'goto':
      a.url = str(obj.url, 300);
      if (!a.url) return { ok: false, error: 'goto needs url' };
      break;
    case 'wait':
      a.ms = Math.max(0, Math.min(MAX_WAIT_MS, Math.round(+obj.ms || 1000)));
      break;
    case 'ask_human':
      a.draft = str(obj.draft, 2000).trim();
      a.reason = str(obj.reason, 400);
      if (!a.draft) return { ok: false, error: 'ask_human needs a draft' };
      // What the model read off the screen; the checker re-verifies what it can.
      a.channel_decision = ['ok_to_post', 'ticket_only', 'forbidden'].includes(obj.channel_decision) ? obj.channel_decision : '';
      a.language = str(obj.language, 10).toLowerCase();
      a.rules_seen = str(obj.rules_seen, 600);
      break;
    case 'done':
      a.outcome = String(obj.outcome || '').toLowerCase();
      if (!OUTCOMES.includes(a.outcome)) return { ok: false, error: `done outcome must be one of ${OUTCOMES.join(', ')}` };
      // A brain can never declare "sent": only the approval path sends.
      if (a.outcome === 'sent') return { ok: false, error: 'done "sent" is reserved for the approval path; use ask_human' };
      a.reason = str(obj.reason, 400);
      break;
    case 'noop':
      a.reason = str(obj.reason, 400) || 'No safe next step';
      break;
  }
  return { ok: true, action: a };
}

export function describeAction(a) {
  switch (a.action) {
    case 'click': return a.target ? `click "${a.target}"` : `click (${a.x}, ${a.y})${a.grid ? ` [grid ${a.grid.x},${a.grid.y}]` : ''}`;
    case 'type': return `type "${a.text.slice(0, 40)}${a.text.length > 40 ? '…' : ''}"${a.submit ? ' + submit' : ''}`;
    case 'scroll': return `scroll ${a.area} ${a.direction} ${a.amount}px`;
    case 'goto': return `goto ${a.url}`;
    case 'wait': return `wait ${a.ms}ms`;
    case 'ask_human': return 'ask_human (draft ready)';
    case 'done': return `done: ${a.outcome}`;
    case 'noop': return `noop: ${a.reason}`;
    default: return a.action;
  }
}
