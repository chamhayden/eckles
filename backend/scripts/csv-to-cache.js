#!/usr/bin/env node
/*
 * Rebuild the Airtable content cache from CSV exports.
 *
 * Usage:
 *   node backend/scripts/csv-to-cache.js <csv-dir> <out.json> [types.json]
 *
 * <csv-dir> holds one CSV per table, exported from that table's "API" view in the
 * Airtable web UI. A file matches a table if its name is "<table>.csv" or starts with
 * "<table>-" (Airtable names exports like "weeks-API.csv").
 *
 * Output has the same shape generateContent() fetches from Airtable:
 *   { [table]: { [recordId]: { [field]: value } } }
 *
 * CSV exports drop record IDs and show linked records by their primary field (the first
 * column), so this script invents stable record IDs and re-resolves links by name, using
 * the joins in frontend/src/config.js.
 *
 * Column types are guessed from the values. Override any guess with an optional types.json:
 *   { "<table>": { "<field>": "string" | "number" | "boolean" | "list" | "attachments" | "link:<table>" } }
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const { joinSchema } = require('../../frontend/src/config');

const [csvDir, outFile, typesFile] = process.argv.slice(2);
if (!csvDir || !outFile) {
  console.error('Usage: node csv-to-cache.js <csv-dir> <out.json> [types.json]');
  process.exit(1);
}
const overrides = typesFile ? JSON.parse(fs.readFileSync(typesFile, 'utf8')) : {};

let warnings = 0;
const warn = (msg) => { warnings++; console.warn(`WARN ${msg}`); };

// RFC 4180 CSV parser: quoted fields, "" escapes, newlines inside quotes, BOM.
const parseCsv = (text) => {
  text = text.replace(/^﻿/, '');
  const rows = [];
  let row = [], field = '', inQuotes = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inQuotes) {
      if (c === '"') {
        if (text[i + 1] === '"') { field += '"'; i++; } else inQuotes = false;
      } else field += c;
    } else if (c === '"') inQuotes = true;
    else if (c === ',') { row.push(field); field = ''; }
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      row.push(field); rows.push(row); row = []; field = '';
    } else field += c;
  }
  if (field !== '' || row.length) { row.push(field); rows.push(row); }
  return rows.filter(r => !(r.length === 1 && r[0] === ''));
};

// A multi-value cell (links, multi-selects, lookups) is itself a comma-separated list
// whose items are quoted when they contain commas.
const splitList = (cell) => (parseCsv(cell)[0] || []).map(s => s.trim()).filter(s => s !== '');

const NUMBER_RE = /^-?\d+(\.\d+)?$/;
const ATTACHMENT_RE = /^(.*) \((https?:\/\/[^)]+)\)$/;

const parseAttachments = (cell) => splitList(cell).map(item => {
  const m = item.match(ATTACHMENT_RE);
  return m ? { filename: m[1], url: m[2] } : { filename: item, url: item };
});

const guessType = (values) => {
  const vals = values.filter(v => v !== '');
  if (vals.length === 0) return 'string';
  if (vals.every(v => v === 'checked')) return 'boolean';
  // Leading zeros (e.g. zIDs, phone numbers) must stay strings.
  if (vals.every(v => NUMBER_RE.test(v) && !/^-?0\d/.test(v))) return 'number';
  if (vals.every(v => splitList(v).every(item => ATTACHMENT_RE.test(item)))) return 'attachments';
  return 'string';
};

// ---- Load CSVs ----
const files = fs.readdirSync(csvDir).filter(f => f.toLowerCase().endsWith('.csv'));
const tables = {};
for (const table of Object.keys(joinSchema)) {
  const matches = files.filter(f => f === `${table}.csv` || f.startsWith(`${table}-`));
  if (matches.length === 0) { warn(`no CSV for table "${table}" - it will be empty`); tables[table] = { header: [], rows: [] }; continue; }
  if (matches.length > 1) warn(`several CSVs match "${table}" (${matches.join(', ')}); using ${matches[0]}`);
  const [header, ...rows] = parseCsv(fs.readFileSync(path.join(csvDir, matches[0]), 'utf8'));
  tables[table] = { header: header.map(h => h.trim()), rows };
  console.log(`${table}: ${rows.length} rows from ${matches[0]}`);
}
for (const f of files) {
  if (!Object.keys(joinSchema).some(t => f === `${t}.csv` || f.startsWith(`${t}-`))) warn(`ignoring ${f} (not a table in joinSchema)`);
}

// ---- Pass 1: assign stable record IDs, index by primary field ----
const recordId = (table, primary, n) =>
  'rec' + crypto.createHash('sha1').update(`${table}\u0000${primary}\u0000${n}`).digest('hex').slice(0, 14);

const ids = {};        // table -> [id per row]
const byPrimary = {}; // table -> Map(primary value -> [{ id, row }])
for (const [table, { rows }] of Object.entries(tables)) {
  ids[table] = [];
  byPrimary[table] = new Map();
  const seen = {};
  rows.forEach(row => {
    const primary = (row[0] || '').trim();
    seen[primary] = (seen[primary] || 0) + 1;
    const id = recordId(table, primary, seen[primary]);
    ids[table].push(id);
    if (!byPrimary[table].has(primary)) byPrimary[table].set(primary, []);
    byPrimary[table].get(primary).push({ id, row });
  });
}

// Does this row in `table` link back to the record named `primary` in `sourceTable`?
// Airtable links are two-way, so this picks the right one among rows sharing a name.
const linksBack = (table, row, sourceTable, primary) => {
  const { header } = tables[table];
  const joins = joinSchema[table].joins || {};
  let cols = header.map((h, i) => i).filter(i => joins[header[i]] && joins[header[i]][0] === sourceTable);
  if (cols.length === 0) cols = header.map((h, i) => i);
  return cols.some(i => {
    const cell = (row[i] || '').trim();
    return cell === primary || splitList(cell).includes(primary);
  });
};

// Resolve a link cell to record IDs.
// - Names containing commas may or may not be quoted in the export, so try the whole cell,
//   then greedily rejoin comma-split pieces into known names.
// - When several rows share a name, prefer ones that link back to the source record.
// - A name missing from the expected table but unique in another table links there
//   (the Airtable field must really point at that table).
const fallbackWarned = new Set();
const resolveLinks = (cell, other, where, sourceTable, sourcePrimary) => {
  const used = new Set();
  const lookup = (name) => {
    let table = other;
    let cands = byPrimary[other].get(name);
    if (!cands) {
      const elsewhere = Object.keys(byPrimary).filter(t => (byPrimary[t].get(name) || []).length === 1);
      if (elsewhere.length !== 1) return undefined;
      table = elsewhere[0];
      cands = byPrimary[table].get(name);
      const key = `${where}->${table}`;
      if (!fallbackWarned.has(key)) { fallbackWarned.add(key); warn(`${where}: names not in ${other}; linking to ${table} instead`); }
    }
    let pick = cands.filter(c => !used.has(c.id));
    if (pick.length > 1) {
      const back = pick.filter(c => linksBack(table, c.row, sourceTable, sourcePrimary));
      if (back.length) pick = back;
      if (pick.length > 1 && back.length === 0) warn(`${where}: "${name}" is ambiguous in ${table} (record "${sourcePrimary}"); using the first`);
    }
    const c = pick[0] || cands[0];
    used.add(c.id);
    return c.id;
  };
  const whole = lookup(cell.trim());
  if (whole) return [whole];
  const parts = splitList(cell);
  const found = [];
  for (let i = 0; i < parts.length;) {
    let j = parts.length, id;
    while (j > i && !(id = lookup(parts.slice(i, j).join(', ')))) j--;
    if (j > i) { found.push(id); i = j; }
    else { warn(`${where}: "${parts[i]}" not found in ${other}`); i++; }
  }
  return found;
};

// ---- Pass 2: build records ----
const out = {};
for (const [table, { header, rows }] of Object.entries(tables)) {
  out[table] = {};
  const joins = joinSchema[table].joins || {};
  const types = header.map((field, col) => {
    const o = overrides[table] && overrides[table][field];
    if (o) return o;
    if (joins[field]) return `link:${joins[field][0]}`;
    return guessType(rows.map(r => r[col] || ''));
  });
  console.log(`  ${table} columns: ${header.map((h, i) => `${h}=${types[i]}`).join(', ')}`);

  rows.forEach((row, r) => {
    const record = {};
    header.forEach((field, col) => {
      const cell = row[col] || '';
      if (cell === '') return; // Airtable omits empty fields
      const type = types[col];
      if (type.startsWith('link:')) {
        const other = type.slice(5);
        if (!byPrimary[other]) { warn(`${table}.${field}: link target table "${other}" unknown`); return; }
        const linked = resolveLinks(cell, other, `${table}.${field}`, table, (row[0] || '').trim());
        if (linked.length) record[field] = linked;
      } else if (type === 'number') {
        record[field] = Number(cell);
      } else if (type === 'boolean') {
        if (cell === 'checked') record[field] = true;
      } else if (type === 'list') {
        record[field] = splitList(cell);
      } else if (type === 'attachments') {
        record[field] = parseAttachments(cell);
      } else {
        record[field] = cell;
      }
    });
    out[table][ids[table][r]] = record;
  });
}

fs.mkdirSync(path.dirname(path.resolve(outFile)), { recursive: true });
fs.writeFileSync(outFile, JSON.stringify(out, null, 2));
console.log(`\nWrote ${outFile} with ${warnings} warning(s).`);
