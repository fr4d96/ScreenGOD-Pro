// Turns ../SETUP.md into setup.html, styled like the Game Master manual, so
// build-pdf.js can print it. SETUP.md stays the one source: edit it, then
// rerun this and the PDF build (see README.md).
//
// It reads only the Markdown SETUP.md actually uses - headings, paragraphs,
// nested lists, "- [ ]" checkboxes, tables, rules, and inline code, bold,
// italics and links - not Markdown in general. The styles are lifted from
// manual.html at build time, so both PDFs restyle together.
//
// Run from anywhere:  node manual/build-setup-html.js
const fs = require('fs');
const path = require('path');

const HERE = __dirname;
const SRC = path.join(HERE, '..', 'SETUP.md');
const OUT = path.join(HERE, 'setup.html');
const VERSION = require(path.join(HERE, '..', 'ScreenGod', 'package.json')).version;

const manual = fs.readFileSync(path.join(HERE, 'manual.html'), 'utf8');
const style = manual.match(/<style>[\s\S]*?<\/style>/)[0];

const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

// GitHub's heading anchors, so "[step 3](#3-bring-the-rooms-across-move)"
// still jumps to the right place in the PDF.
const slug = (s) => s.toLowerCase().replace(/[`*]/g, '').replace(/[^\w\s-]/g, '').trim().replace(/\s+/g, '-');

function inline(text) {
  const codes = [];
  let s = text.replace(/`([^`]+)`/g, (_, c) => { codes.push(c); return `\u0000${codes.length - 1}\u0000`; });
  s = esc(s);
  s = s.replace(/\[([^\]]+)\]\(([^)]+)\)/g, (_, label, href) =>
    // Links to repo files mean nothing on paper: keep the name, drop the link.
    href.startsWith('#') ? `<a href="${href}">${label}</a>` : label);
  s = s.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
  s = s.replace(/(^|[^\w*])\*([^*\s][^*]*)\*/g, '$1<em>$2</em>');
  return s.replace(/\u0000(\d+)\u0000/g, (_, i) => `<code>${esc(codes[i])}</code>`);
}

// Lists: each line is "<indent>- [ ] text", continuation lines are indented
// further. Built as a tree, then rendered; a list whose items are all
// checkboxes gets the manual's ul.check boxes.
function renderList(lines) {
  const root = { children: [], indent: -1 };
  const stack = [root];
  for (const line of lines) {
    const m = line.match(/^(\s*)- (\[ \] )?(.*)$/);
    if (m) {
      const indent = m[1].length;
      while (stack.length > 1 && stack[stack.length - 1].indent >= indent) stack.pop();
      const item = { indent, check: !!m[2], text: m[3], children: [], extra: [] };
      stack[stack.length - 1].children.push(item);
      stack.push(item);
    } else {
      stack[stack.length - 1].extra.push(line.trim());
    }
  }
  const render = (items) => {
    const check = items.every((i) => i.check);
    return `<ul${check ? ' class="check"' : ''}>` + items.map((i) =>
      `<li>${inline([i.text, ...i.extra].join(' '))}${i.children.length ? render(i.children) : ''}</li>`
    ).join('') + '</ul>';
  };
  return render(root.children);
}

function renderTable(lines) {
  const cells = (l) => l.trim().replace(/^\||\|$/g, '').split('|').map((c) => c.trim());
  const [head, , ...rows] = lines;
  return '<table><thead><tr>' + cells(head).map((c) => `<th>${inline(c)}</th>`).join('') +
    '</tr></thead><tbody>' + rows.map((r) =>
      '<tr>' + cells(r).map((c) => `<td>${inline(c)}</td>`).join('') + '</tr>').join('') +
    '</tbody></table>';
}

const md = fs.readFileSync(SRC, 'utf8').replace(/\r\n/g, '\n').split('\n');
let title = '';
const body = [];
let open = false; // inside a <section>
for (let i = 0; i < md.length;) {
  const line = md[i];
  if (!line.trim() || line.trim() === '---') { i++; continue; }
  let m;
  if ((m = line.match(/^# (.*)/))) { title = m[1]; i++; continue; }
  if ((m = line.match(/^## (.*)/))) {
    if (open) body.push('</section>');
    const num = m[1].match(/^(\d+)\.\s+(.*)/);
    body.push(`<section class="step" id="${slug(m[1])}"><h2>` +
      (num ? `<span class="n">${num[1]}</span>${inline(num[2])}` : inline(m[1])) + '</h2>');
    open = true; i++; continue;
  }
  if (/^\s*- /.test(line)) {
    const block = [];
    while (i < md.length && md[i].trim() && (/^\s*- /.test(md[i]) || /^\s+\S/.test(md[i]))) {
      // A table indented under a list item belongs to that item: stop here.
      if (/^\s*\|/.test(md[i])) break;
      block.push(md[i++]);
    }
    body.push(renderList(block)); continue;
  }
  if (/^\s*\|/.test(line)) {
    const block = [];
    while (i < md.length && /^\s*\|/.test(md[i])) block.push(md[i++]);
    body.push(renderTable(block)); continue;
  }
  const para = [];
  while (i < md.length && md[i].trim() && !/^(#|\s*- |\s*\||---)/.test(md[i])) para.push(md[i++].trim());
  body.push(`<p>${inline(para.join(' '))}</p>`);
}
if (open) body.push('</section>');

const month = new Date().toLocaleString('en-NZ', { month: 'long', year: 'numeric' });
const html = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>${esc(title)}</title>
<!-- Generated from ../SETUP.md by build-setup-html.js. Edit SETUP.md, not this file. -->
${style}
<style>
code { font: 8.6pt/1.3 Menlo, Consolas, monospace; background: var(--parchment); padding: 0.2mm 1mm; border-radius: 1mm; }
section.step { break-inside: auto; }
section.step h2 { display: flex; align-items: baseline; gap: 3mm; border-bottom: 1.5px solid var(--rule); padding-bottom: 1.5mm; margin-top: 8mm; }
section.step h2 .n { font: 700 9pt/1 "Helvetica Neue", Arial, sans-serif; color: var(--dark); background: var(--gold); border-radius: 50%; width: 6.5mm; height: 6.5mm; display: inline-flex; align-items: center; justify-content: center; flex: none; transform: translateY(-0.6mm); }
ul.check ul { margin-top: 1.2mm; }
ul.check ul:not(.check) > li { margin-bottom: 0.8mm; }
ul.check table { margin-top: 2mm; }
td:first-child code { white-space: nowrap; }
</style>
</head>
<body>
<div class="cover">
  <img class="logo" src="img/logo.png" alt="Escape Quest">
  <div class="kicker">Setup checklist</div>
  <h1>ScreenGOD</h1>
  <p class="sub">Setting up a new server, or moving to one, and every room PC. Work through it top to bottom and tick as you go.</p>
  <div class="meta">
    <div>For ScreenGOD <b>${VERSION}</b><br>Updated ${month}</div>
    <div style="text-align:right">Steps marked <b>(move)</b> apply only<br>when replacing an existing server.</div>
  </div>
</div>
${body.join('\n')}
</body>
</html>
`;

fs.writeFileSync(OUT, html);
console.log('WROTE ' + OUT);
