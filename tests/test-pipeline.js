#!/usr/bin/env node
/**
 * test-pipeline.js — Validate project setup
 */

import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { execSync } from 'child_process';
import os from 'os';
import { pageDateForOutput, buildPageIndex } from '../scripts/digest-dates.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(__dirname, '..');

let passed = 0;
let failed = 0;

function test(name, fn) {
  try {
    fn();
    console.log(`  ✅ ${name}`);
    passed++;
  } catch (err) {
    console.error(`  ❌ ${name}: ${err.message}`);
    failed++;
  }
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

console.log('🧪 Running setup tests...\n');

console.log('Stage 1: Config files');
test('channels.txt exists', () => {
  assert(fs.existsSync(path.join(ROOT, 'config', 'channels.txt')), 'missing');
});
test('format.md exists', () => {
  assert(fs.existsSync(path.join(ROOT, 'config', 'format.md')), 'missing');
});
test('channels.txt has at least 1 channel', () => {
  const lines = fs.readFileSync(path.join(ROOT, 'config', 'channels.txt'), 'utf8')
    .split('\n').filter(l => l.trim() && !l.startsWith('#'));
  assert(lines.length > 0, 'No channels configured');
});

console.log('\nStage 2: Script files');
for (const script of ['collect.js', 'review.js', 'publish.js']) {
  test(`scripts/${script} exists`, () => {
    assert(fs.existsSync(path.join(ROOT, 'scripts', script)), 'missing');
  });
}

console.log('\nStage 3: Agent guides');
for (const agent of ['collector.md', 'summarizer.md', 'reviewer.md', 'publisher.md']) {
  test(`agents/${agent} exists`, () => {
    assert(fs.existsSync(path.join(ROOT, 'agents', agent)), 'missing');
  });
}

console.log('\nStage 4: External tools');
test('yt-dlp is installed', () => {
  try {
    execSync('yt-dlp --version', { stdio: 'pipe' });
  } catch {
    throw new Error('yt-dlp not found. Install: https://github.com/yt-dlp/yt-dlp/releases');
  }
});

console.log('\nStage 5: Republish date mapping');
test('heading date wins; legacy files fall back to filename + 1 day', () => {
  assert(pageDateForOutput('2026-05-14.md', '# 📺 YouTube Digest — 2026.05.14\n') === '2026-05-14', 'backfill heading');
  assert(pageDateForOutput('2026-12-16.md', '# 📺 YouTube Digest — 2026.12.17\n') === '2026-12-17', 'legacy heading');
  assert(pageDateForOutput('2026-12-16.md', 'no heading') === '2026-12-17', 'fallback');
  assert(pageDateForOutput('channel-x-2026-05-01.md', '# x') === null, 'channel file');
});
test('buildPageIndex maps page date to its file', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'digest-idx-'));
  try {
    fs.writeFileSync(path.join(dir, '2026-05-14.md'), '# 📺 YouTube Digest — 2026.05.14\n');
    fs.writeFileSync(path.join(dir, '2026-12-16.md'), '# 📺 YouTube Digest — 2026.12.17\n');
    const idx = buildPageIndex(dir);
    assert(idx.get('2026-05-14')?.src === '2026-05-14', 'backfill page');
    assert(idx.get('2026-12-17')?.src === '2026-12-16', 'legacy page');
    assert(!idx.has('2026-05-15') && !idx.has('2026-12-16'), 'no phantom pages');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

console.log(`\n${'─'.repeat(40)}`);
console.log(`Tests: ${passed + failed} | ✅ ${passed} passed | ❌ ${failed} failed`);
if (failed > 0) process.exit(1);
else console.log('\n🎉 Setup complete! Try: 어제 거 요약해 줘');
