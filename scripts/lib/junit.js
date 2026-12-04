'use strict';
// Minimal JUnit XML writer, for test reporters such as dorny/test-reporter or mikepenz/action-junit-report.

const esc = (s) =>
  String(s == null ? '' : s)
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');

/** suites: [{ name, cases: [{ name, classname, time (seconds), status: passed|failed|skipped, message, details }] }] */
function junitXml(name, suites) {
  const count = (list, st) => list.filter((c) => c.status === st).length;
  const all = suites.flatMap((s) => s.cases);
  const time = (list) => list.reduce((n, c) => n + (Number(c.time) || 0), 0).toFixed(3);
  const L = ['<?xml version="1.0" encoding="UTF-8"?>'];
  L.push(`<testsuites name="${esc(name)}" tests="${all.length}" failures="${count(all, 'failed')}" skipped="${count(all, 'skipped')}" time="${time(all)}">`);
  for (const s of suites) {
    L.push(`  <testsuite name="${esc(s.name)}" tests="${s.cases.length}" failures="${count(s.cases, 'failed')}" skipped="${count(s.cases, 'skipped')}" time="${time(s.cases)}">`);
    for (const c of s.cases) {
      const open = `    <testcase name="${esc(c.name)}" classname="${esc(c.classname || s.name)}" time="${(Number(c.time) || 0).toFixed(3)}"`;
      if (c.status === 'failed') {
        L.push(`${open}>`, `      <failure message="${esc(String(c.message || '').split('\n')[0].slice(0, 500))}">${esc(c.details || c.message)}</failure>`, '    </testcase>');
      } else if (c.status === 'skipped') {
        L.push(`${open}>`, '      <skipped/>', '    </testcase>');
      } else L.push(`${open}/>`);
    }
    L.push('  </testsuite>');
  }
  L.push('</testsuites>');
  return L.join('\n') + '\n';
}

module.exports = { junitXml };
