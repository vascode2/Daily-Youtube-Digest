/**
 * digest-dates.js — Map Notion page dates to committed output/*.md files.
 *
 * A daily output file is named after the raw-data date, but its heading carries
 * the publication date the Notion page uses ("# 📺 YouTube Digest — 2026.12.17").
 * Newer backfills put the target date in both; older files were published a day
 * after their filename. The heading is authoritative; filename + 1 day is only a
 * fallback for files without a parseable heading.
 */

import fs from 'fs';
import path from 'path';

export const addDays = (iso, n) => {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};

// Page date (YYYY-MM-DD) for one daily output file, or null for weekly/channel files.
export function pageDateForOutput(fileName, content) {
  const m = fileName.match(/^(\d{4}-\d{2}-\d{2})\.md$/);
  if (!m) return null;
  const heading = String(content || '').split('\n', 1)[0].match(/^#\s+📺\s+YouTube Digest\s+—\s+(\d{4})\.(\d{2})\.(\d{2})\s*$/);
  return heading ? `${heading[1]}-${heading[2]}-${heading[3]}` : addDays(m[1], 1);
}

// Map of page date -> { src, file } for every daily file in outputDir.
export function buildPageIndex(outputDir) {
  const index = new Map();
  const names = fs.existsSync(outputDir) ? fs.readdirSync(outputDir).sort() : [];
  for (const name of names) {
    const file = path.join(outputDir, name);
    const page = pageDateForOutput(name, fs.readFileSync(file, 'utf8'));
    if (!page) continue;
    if (index.has(page)) {
      console.warn(`⚠️  ${name} and ${index.get(page).src}.md both map to page ${page}; keeping ${name}`);
    }
    index.set(page, { src: name.replace(/\.md$/, ''), file });
  }
  return index;
}
