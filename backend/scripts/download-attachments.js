#!/usr/bin/env node
/*
 * Download every Airtable attachment in a content cache file and rewrite its URLs to local
 * copies. Airtable attachment URLs are signed and expire within hours, so run this right
 * after exporting.
 *
 * Usage:
 *   node backend/scripts/download-attachments.js backend/data/content/<term>.json [url-prefix]
 *
 * Files go to backend/data/content/attachments/<term>/ and are served by server.js at
 * /attachments/<term>/<file>. In production the app sits behind /~cs6080/ on
 * cgi.cse.unsw.edu.au, so the URLs written into the cache default to
 * /~cs6080/attachments/<term>/<file>. The cache file is rewritten in place, and re-running
 * it fixes URLs written with an older prefix.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const cacheFile = process.argv[2];
const urlPrefix = (process.argv[3] || '/~cs6080/attachments').replace(/\/$/, '');
if (!cacheFile) {
  console.error('Usage: node download-attachments.js <content/term.json>');
  process.exit(1);
}
const term = path.basename(cacheFile, '.json');
const outDir = path.join(path.dirname(cacheFile), 'attachments', term);
fs.mkdirSync(outDir, { recursive: true });

const content = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));

const MIME_EXT = {
  'image/webp': '.webp', 'image/png': '.png', 'image/jpeg': '.jpg', 'image/gif': '.gif',
  'image/svg+xml': '.svg', 'application/pdf': '.pdf',
};

const safeDecode =(s) => { try { return decodeURIComponent(s); } catch { return s; } };

const localName = (att) => {
  const ext = (path.extname(safeDecode(att.filename || '')) || path.extname(new URL(att.url).pathname) || '').replace(/[^.\w]/g, '').slice(0, 10);
  return crypto.createHash('sha1').update(att.filename + att.url).digest('hex').slice(0, 16) + ext;
};

(async () => {
  const jobs = [];
  for (const table of Object.keys(content)) {
    for (const record of Object.values(content[table])) {
      for (const value of Object.values(record)) {
        if (!Array.isArray(value)) continue;
        for (const att of value) {
          if (!att || typeof att !== 'object' || typeof att.url !== 'string') continue;
          if (/^https?:/.test(att.url)) jobs.push(att);
          // Already downloaded on an earlier run: just make sure the prefix is right.
          else if (att.original_url && att.url.includes(`attachments/${term}/`)) att.url = `${urlPrefix}/${term}/${path.basename(att.url)}`;
        }
      }
    }
  }

  let ok = 0, failed = 0;
  for (const att of jobs) {
    let name = localName(att);
    try {
      if (!fs.existsSync(path.join(outDir, name))) {
        const res = await fetch(att.url);
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        // Give the file a real extension so express serves the right content type.
        const mimeExt = MIME_EXT[(res.headers.get('content-type') || '').split(';')[0].trim()];
        if (mimeExt && !name.endsWith(mimeExt)) name = name.replace(/\.[^.]*$|\.$/, '') + mimeExt;
        fs.writeFileSync(path.join(outDir, name), Buffer.from(await res.arrayBuffer()));
      }
      att.original_url = att.url;
      att.url = `${urlPrefix}/${term}/${name}`;
      ok++;
    } catch (err) {
      failed++;
      console.warn(`FAILED ${att.filename}: ${err.message}`);
    }
  }

  fs.writeFileSync(cacheFile, JSON.stringify(content, null, 2));
  console.log(`Downloaded ${ok}/${jobs.length} attachments to ${outDir} (${failed} failed).`);
})();
