#!/usr/bin/env node
// Concatenates src/ into a single index.html. Usage: node build.js [outFile]
'use strict';
const fs = require('fs');
const path = require('path');

const SRC = path.join(__dirname, 'src');
const out = process.argv[2] || path.join(__dirname, 'index.html');

const jsFiles = fs.readdirSync(SRC).filter((f) => /^\d\d_.*\.js$/.test(f)).sort();
const css = fs.readFileSync(path.join(SRC, 'style.css'), 'utf8');
const markup = fs.readFileSync(path.join(SRC, 'markup.html'), 'utf8');

let js = '';
for (const f of jsFiles) {
  const code = fs.readFileSync(path.join(SRC, f), 'utf8');
  // Scoping rule (PLAN R19): exactly one top-level statement `S.<name> = (() => { ... })();`
  if (!/^S\.[A-Za-z_]+ = \(\(\) => \{[\s\S]*\}\)\(\);\s*$/.test(code)) {
    throw new Error(`${f}: must consist of exactly one 'S.name = (() => { ... })();' statement`);
  }
  // DOM-free rule for simulation modules
  if (/^[0-3]\d_/.test(f) && /\b(document|window|navigator|localStorage)\s*[.[(]/.test(code)) {
    throw new Error(`${f}: simulation modules must not reference document/window/navigator/localStorage`);
  }
  js += `// ---- ${f}\n${code}\n`;
}

const html = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover,user-scalable=no">
<meta name="theme-color" content="#0b0d12">
<meta name="apple-mobile-web-app-capable" content="yes">
<meta name="mobile-web-app-capable" content="yes">
<meta name="apple-mobile-web-app-status-bar-style" content="black-translucent">
<meta name="description" content="Falling sand playground: sand, water, fire, lava, TNT and more. Works on desktop and touch.">
<title>Sandbox</title>
<style>
${css.trim()}
</style>
</head>
<body>
${markup.trim()}
<script>
(() => {
const S = {};
window.S = S;
${js}
})();
</script>
</body>
</html>
`;
fs.writeFileSync(out, html);
console.log(`wrote ${out} (${(html.length / 1024).toFixed(1)} KB) from ${jsFiles.length} js files`);
