// Run with: npx tsx test/inline-feedback-tests.mjs
import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import InlineNoticeModule from '../components/InlineNotice.tsx';
const InlineNotice = typeof InlineNoticeModule === 'function' ? InlineNoticeModule : InlineNoticeModule.default;

async function sourceFiles(dir) {
  const entries = await readdir(dir, { withFileTypes: true });
  const paths = [];
  for (const entry of entries) {
    const path = `${dir}/${entry.name}`;
    if (entry.isDirectory()) paths.push(...await sourceFiles(path));
    else if (/\.[jt]sx?$/.test(entry.name)) paths.push(path);
  }
  return paths;
}
for (const dir of ['app', 'components', 'lib']) {
  for (const file of await sourceFiles(dir)) {
    const source = await readFile(file, 'utf8');
    assert.doesNotMatch(source, /\b(?:window\.)?(?:alert|confirm)\s*\(/, `native browser popup in ${file}`);
  }
}
const error = renderToStaticMarkup(React.createElement(InlineNotice, { message: 'Please check the phone number', onDismiss() {} }));
assert.match(error, /role="alert"/);
assert.match(error, /Please check the phone number/);
assert.match(error, /aria-label="Dismiss message"/);
const success = renderToStaticMarkup(React.createElement(InlineNotice, { message: 'Account created', tone: 'success' }));
assert.match(success, /role="status"/);
assert.match(success, /Account created/);
const admin = await readFile('app/admin/AdminConsole.tsx', 'utf8');
assert.match(admin, /setConfirmJoinRotation\(true\)/);
assert.match(admin, /Keep current link/);
assert.match(admin, /Yes, create new link/);
assert.match(admin, /setConfirmJoinRotation\(false\); void loadJoinCode\('regenerate'\)/);
assert.match(admin, /buyError && <InlineNotice/);
const member = await readFile('app/member/page.tsx', 'utf8');
assert.match(member, /router\.push\('\/auth\?expired=1'\)/);
assert.match(member, /tone: 'success', text: json\.alreadyOpen/);
assert.ok((member.match(/\{noticeView\}/g) || []).length >= 3, 'notices must be visible in activation and action forms');
const auth = await readFile('app/auth/page.tsx', 'utf8');
assert.match(auth, /searchParams\.get\('expired'\)/);
console.log('Inline feedback checks passed');
