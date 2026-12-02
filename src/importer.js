// Server list import from the Google Sheet (published CSV) or a dropped CSV / XLSX file.
// Rules follow the spec: only real invites become join targets, page order is kept,
// the same invite code is one target (first page wins), and re-import never moves a
// target backward.
import { parseInvite } from './targets.js';
import { newTarget } from './store.js';

export function sheetCsvUrls(sheetUrl) {
  const m = String(sheetUrl).match(/\/spreadsheets\/d\/([A-Za-z0-9_-]+)/);
  if (!m) return [sheetUrl];
  const gid = (String(sheetUrl).match(/[#&?]gid=(\d+)/) || [])[1] || '0';
  return [
    `https://docs.google.com/spreadsheets/d/${m[1]}/export?format=csv&gid=${gid}`,
    `https://docs.google.com/spreadsheets/d/${m[1]}/gviz/tq?tqx=out:csv&gid=${gid}`,
  ];
}

export async function fetchSheet(sheetUrl) {
  let lastErr;
  for (const url of sheetCsvUrls(sheetUrl)) {
    try {
      const res = await fetch(url, { redirect: 'follow' });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const text = await res.text();
      if (/^\s*<!doctype html|<html/i.test(text)) throw new Error('Got a web page, not CSV. Is the sheet shared as "anyone with the link"?');
      return parseCsv(text);
    } catch (e) { lastErr = e; }
  }
  throw new Error(`Could not download the sheet (${lastErr?.message}). Download it as CSV or XLSX and drop the file instead.`);
}

export function parseCsv(text) {
  const rows = []; let row = [], cell = '', q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) {
      if (c === '"') { if (text[i + 1] === '"') { cell += '"'; i++; } else q = false; }
      else cell += c;
    } else if (c === '"') q = true;
    else if (c === ',') { row.push(cell); cell = ''; }
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      row.push(cell); rows.push(row); row = []; cell = '';
    } else cell += c;
  }
  if (cell || row.length) { row.push(cell); rows.push(row); }
  const [head, ...body] = rows.filter((r) => r.some((x) => x.trim()));
  const keys = (head || []).map((h) => h.trim());
  return body.map((r) => Object.fromEntries(keys.map((k, i) => [k, (r[i] ?? '').trim()])));
}

export async function readFile(file) {
  if (/\.xlsx?$/i.test(file.name)) {
    if (!window.XLSX) {
      await new Promise((resolve, reject) => {
        const s = document.createElement('script');
        s.src = 'https://cdn.jsdelivr.net/npm/xlsx@0.18.5/dist/xlsx.full.min.js';
        s.onload = resolve; s.onerror = () => reject(new Error('Could not load the XLSX reader. Save the sheet as CSV instead.'));
        document.head.appendChild(s);
      });
    }
    const wb = window.XLSX.read(await file.arrayBuffer(), { type: 'array' });
    const rows = window.XLSX.utils.sheet_to_json(wb.Sheets[wb.SheetNames[0]], { defval: '', raw: false });
    return rows.map((r) => Object.fromEntries(Object.entries(r).map(([k, v]) => [k.trim(), String(v).trim()])));
  }
  return parseCsv(await file.text());
}

const col = (r, name) => r[name] ?? r[Object.keys(r).find((k) => k.toLowerCase() === name.toLowerCase())] ?? '';

/** Classify one sheet row. */
export function classifyRow(r) {
  const inviteCell = col(r, 'Discord invite');
  const inv = parseInvite(inviteCell);
  const base = {
    page: parseInt(col(r, 'Page'), 10) || 9999,
    server: col(r, 'Server'),
    address: col(r, 'Minecraft address'),
    website: col(r, 'Website'),
    store: col(r, 'Store'),
    lookup: col(r, 'Discord lookup'),
    source: col(r, 'Discord source'),
    listing: col(r, 'Directory listing'),
    inviteCell,
  };
  if (inv) return { ...base, ...inv, status: 'to_join' };
  if (/discord\.com\/servers\//i.test(inviteCell) || /community page/i.test(base.lookup) || (inviteCell && !/^(listed redirect|no invite)/i.test(base.lookup))) {
    return { ...base, status: 'not_an_invite' };
  }
  return { ...base, status: 'no_invite' };
}

/**
 * Merge rows into the board. Returns a summary.
 */
export function mergeRows(state, rows, historyHas) {
  const sum = { rows: rows.length, added: 0, noInvite: 0, notInvite: 0, dupes: 0, known: 0, contacted: 0, updated: 0 };
  const byListing = new Map(), byAddress = new Map(), codes = new Set();
  for (const t of state.targets) {
    if (t.listing) byListing.set(t.listing, t);
    if (t.address) byAddress.set(t.address.toLowerCase(), t);
    if (t.code) codes.add(t.code);
    for (const c of t.pastCodes || []) codes.add(c);
  }
  const parsed = rows.map(classifyRow).filter((x) => x.server || x.inviteCell).sort((a, b) => a.page - b.page);
  for (const p of parsed) {
    const existing = (p.listing && byListing.get(p.listing)) || (p.address && byAddress.get(p.address.toLowerCase()));
    if (existing) {
      sum.known++;
      // Refresh context fields; never move status backward.
      Object.assign(existing, { page: p.page, server: p.server, address: p.address, website: p.website, store: p.store, lookup: p.lookup, source: p.source });
      if (p.code && p.code !== existing.code && !codes.has(p.code)) {
        if (['no_invite', 'not_an_invite'].includes(existing.status)) {
          Object.assign(existing, { kind: 'invite', code: p.code, url: p.url, input: p.url, label: `discord.gg/${p.code}`, status: 'to_join' });
          codes.add(p.code); sum.updated++;
        } else {
          // Invite changed on a row already worked: new target only because the code is new.
          state.targets.push(rowTarget(p)); codes.add(p.code); sum.added++;
        }
      }
      continue;
    }
    if (p.status !== 'to_join') {
      state.targets.push(rowTarget(p));
      if (p.status === 'no_invite') sum.noInvite++; else sum.notInvite++;
      continue;
    }
    if (codes.has(p.code)) { sum.dupes++; continue; }
    codes.add(p.code);
    const prior = historyHas([`invite:${p.code}`]);
    const t = rowTarget(p);
    if (prior) { Object.assign(t, { status: 'skipped', outcome: 'skipped', reason: `Already ${prior.status} (dedup history).` }); sum.contacted++; }
    else sum.added++;
    state.targets.push(t);
    if (p.listing) byListing.set(p.listing, t);
    if (p.address) byAddress.set(p.address.toLowerCase(), t);
  }
  return sum;
}

function rowTarget(p) {
  const t = newTarget(p.kind === 'invite'
    ? { kind: 'invite', code: p.code, url: p.url, input: p.url, label: p.server || `discord.gg/${p.code}`, notes: '' }
    : { kind: 'none', input: p.inviteCell, label: p.server, notes: '' });
  Object.assign(t, {
    status: p.status, page: p.page, server: p.server, address: p.address, website: p.website,
    store: p.store, lookup: p.lookup, source: p.source, listing: p.listing, fromSheet: true,
  });
  if (p.status !== 'to_join') t.reason = p.status === 'no_invite' ? 'No Discord invite in the sheet.' : `Not a join link: ${p.inviteCell || p.lookup}`;
  return t;
}
