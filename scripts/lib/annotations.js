'use strict';
// GitHub workflow commands that put a message on a file and line of the pull request diff.
const fs = require('fs');
const path = require('path');
const { listFiles } = require('./project');

const escData = (s) => String(s == null ? '' : s).replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');
const escProp = (s) => escData(s).replace(/:/g, '%3A').replace(/,/g, '%2C');

/** `::error file=...,line=...::message`; level is error, warning or notice. */
function annotation(level, { file, line, col, endLine, title, message }) {
  const props = [];
  if (file) props.push(`file=${escProp(file)}`);
  if (line) props.push(`line=${Number(line)}`);
  if (endLine && endLine !== line) props.push(`endLine=${Number(endLine)}`);
  if (col) props.push(`col=${Number(col)}`);
  if (title) props.push(`title=${escProp(title)}`);
  return `::${level}${props.length ? ' ' + props.join(',') : ''}::${escData(message)}`;
}

/** Path relative to the repository root, with forward slashes. */
function repoPath(file, gitTop) {
  const abs = path.resolve(file);
  return path.relative(gitTop || process.cwd(), abs).split(path.sep).join('/');
}

/** Finds source files by the end of their path (such as classes/Foo.cls) under dirs. */
function fileFinder(dirs) {
  let all = null;
  return (suffix) => {
    if (!suffix) return null;
    if (fs.existsSync(suffix)) return path.resolve(suffix);
    all = all || dirs.flatMap((d) => listFiles(d, ['']));
    const want = '/' + String(suffix).replace(/\\/g, '/').replace(/^\/+/, '');
    return all.find((f) => f.split(path.sep).join('/').endsWith(want)) || null;
  };
}

/**
 * Annotations for a `sf project deploy` result: component errors on their source line,
 * and Apex test failures on the line of the test class the stack trace names.
 */
function deployAnnotations(out, { gitTop, dirs = [] } = {}) {
  const result = (out && (out.result || out.data)) || {};
  const details = result.details || {};
  const find = fileFinder(dirs);
  const lines = [];
  const files = Array.isArray(result.files) ? result.files : [];
  const failedFiles = files.filter((f) => f.state === 'Failed' && f.filePath);
  const failures = [].concat(details.componentFailures || []).filter((f) => f.problemType !== 'Warning');
  const seen = new Set();
  for (const f of failedFiles) {
    if (f.problemType === 'Warning') continue;
    const key = `${f.type}:${f.fullName}:${f.lineNumber}:${f.error}`;
    if (seen.has(key)) continue;
    seen.add(key);
    lines.push(
      annotation('error', {
        file: repoPath(f.filePath, gitTop),
        line: f.lineNumber,
        col: f.columnNumber,
        title: `${f.type} ${f.fullName}`,
        message: f.error || 'Deploy error',
      }),
    );
  }
  if (!lines.length) {
    for (const f of failures) {
      const file = find(f.fileName);
      lines.push(
        annotation('error', {
          file: file ? repoPath(file, gitTop) : '',
          line: f.lineNumber,
          col: f.columnNumber,
          title: `${f.componentType || ''} ${f.fullName || ''}`.trim(),
          message: f.problem || 'Deploy error',
        }),
      );
    }
  }
  const rtr = details.runTestResult || {};
  for (const t of [].concat(rtr.failures || [])) {
    lines.push(testAnnotation(t.name, t.methodName, t.message, t.stackTrace, find, gitTop));
  }
  return lines;
}

/** Apex test failure: "Class.FooTest.testIt: line 12, column 1" points at FooTest line 12. */
function testAnnotation(className, methodName, message, stackTrace, find, gitTop) {
  let file = '';
  let line;
  const m = String(stackTrace || '').match(/Class\.([A-Za-z0-9_]+)\.[^\n:]*: line (\d+)/);
  const cls = (m && m[1]) || className;
  if (m) line = Number(m[2]);
  const found = cls ? find(`classes/${cls}.cls`) : null;
  if (found) file = repoPath(found, gitTop);
  return annotation('error', {
    file,
    line: file ? line : undefined,
    title: `Test failed: ${className || ''}${methodName ? `.${methodName}` : ''}`,
    message: `${message || ''}${stackTrace ? `\n${stackTrace}` : ''}`,
  });
}

module.exports = { annotation, repoPath, fileFinder, deployAnnotations, testAnnotation, escData, escProp };
