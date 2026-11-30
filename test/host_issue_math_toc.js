const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { createRequire } = require('node:module');
const { JSDOM } = require('jsdom');
const { transformSync } = require('esbuild');
const { renderMarkdown: renderHost } = require('../lib/converter');

// Execute the actual Web renderer with a DOM, without generating build artifacts.
// Mermaid is unrelated to these cases; only its startup is stubbed.
const webPath = path.join(__dirname, '../web/src/render.js');
const webRequire = createRequire(webPath);
const webModule = { exports: {} };
const dom = new JSDOM('');
vm.runInNewContext(transformSync(fs.readFileSync(webPath, 'utf8'), {
  format: 'cjs', target: 'node18',
}).code, {
  module: webModule,
  exports: webModule.exports,
  document: dom.window.document,
  require: name => name === 'mermaid' ? { initialize() {} } : webRequire(name),
}, { filename: webPath });

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'm2a-issue-math-toc-'));
const fixture = path.join(tempDir, 'fixture.md');
let passed = 0;
const cases = [
  ['standard and dollar math coexist', String.raw`正文 \(a^2+\frac{1}{2}\)，$b_i$，\(c+d\)。

$$
E=mc^2
$$`, doc => {
    assert.deepEqual([...doc.querySelectorAll('.math-inline')].map(el => el.getAttribute('data-math')),
      [String.raw`a^2+\frac{1}{2}`, 'b_i', 'c+d']);
    assert.equal(doc.querySelectorAll('.math-block[data-display="true"]').length, 1);
    assert.equal(doc.querySelectorAll('.katex').length, 4);
  }],
  ['adjacent delimiters and TeX escapes', String.raw`\(x\)\(y\) $z$ \(a\text{ and }b\) \(a\)tail`, doc => {
    assert.deepEqual([...doc.querySelectorAll('.math-inline')].map(el => el.getAttribute('data-math')),
      ['x', 'y', 'z', String.raw`a\text{ and }b`, 'a']);
    assert.match(doc.body.textContent, /tail\s*$/);
  }],
  ['code and escaped delimiters stay literal', [
    String.raw`行内代码：` + '`' + String.raw`\(x\) $y$ [toc]` + '`',
    '',
    '````text', String.raw`\(x\) $y$ $$z$$`, '[TOC]', '# 围栏伪标题', '```', '````',
    '',
    '~~~text', String.raw`\(z\)`, '[toc]', '~~~',
    '',
    String.raw`\\(literal\\) \$escaped\$`,
    '',
    '    [toc]',
    String.raw`    \(indented\)`,
  ].join('\n'), doc => {
    assert.equal(doc.querySelectorAll('.math-inline,.math-block,nav.m2a-toc,h1').length, 0);
    assert.match(doc.querySelector('p code').textContent, /\\\(x\\\) \$y\$ \[toc\]/);
    const code = [...doc.querySelectorAll('pre code')].map(el => el.textContent).join('\n');
    assert.match(code, /# 围栏伪标题/);
    assert.match(code, /\[TOC\]/);
    assert.match(code, /\\\(indented\\\)/);
  }],
  ['unclosed delimiters do not swallow following math', String.raw`未闭合 \(oops

下一段 $ok$，\(yes\)。`, doc => {
    assert.deepEqual([...doc.querySelectorAll('.math-inline')].map(el => el.getAttribute('data-math')), ['ok', 'yes']);
    assert.match(doc.body.textContent, /oops/);
  }],
  ['multiple case-insensitive TOCs and unique Chinese anchors', [
    '[toc]', '# 中文标题', '## 中文标题', '## 中文标题-1', '## 中文标题',
    '### **格式** 与 `代码`', '# !!!', '# ???', '', ' [ToC] \t', '',
  ].join('\n'), doc => {
    const headings = [...doc.querySelectorAll('h1,h2,h3')];
    const ids = headings.map(el => el.id);
    assert.equal(new Set(ids).size, headings.length);
    assert.ok(ids.every(Boolean));
    assert.equal(ids[0], '中文标题');
    const navs = [...doc.querySelectorAll('nav.m2a-toc')];
    assert.equal(navs.length, 2);
    assert.equal(navs[0].innerHTML, navs[1].innerHTML);
    for (const nav of navs) {
      const links = [...nav.querySelectorAll('a')];
      assert.deepEqual(links.map(a => decodeURIComponent(a.getAttribute('href').slice(1))), ids);
      assert.deepEqual(links.map(a => a.textContent), headings.map(h => h.textContent.trim()));
    }
  }],
  ['TOC is a standalone block, including CRLF and paragraph interruption',
    '前文\r\n[TOC]\r\n后文\r\n\r\n中文标题\r\n===\r\n', doc => {
      assert.equal(doc.querySelectorAll('nav.m2a-toc').length, 1);
      assert.equal(doc.querySelector('nav a').textContent, '中文标题');
      assert.equal(decodeURIComponent(doc.querySelector('nav a').hash.slice(1)), doc.querySelector('h1').id);
      assert.match(doc.querySelector('p').textContent, /前文/);
    }],
  ['inline, escaped and extended TOC text is not a directive',
    '正文 [toc] 内容\n\n`[TOC]`\n\n\\[toc]\n\n[toc] suffix\n\n[toc](https://example.org)\n\n# 正文', doc => {
      assert.equal(doc.querySelectorAll('nav.m2a-toc').length, 0);
      assert.match(doc.body.textContent, /正文 \[toc\] 内容/);
    }],
  ['existing IDs and generated suffixes cannot collide', [
    '<div id="中文"></div>', '<h2 id="fixed">已有</h2>', '<h2 id="fixed">重复</h2>',
    '<h2 id="中文-1">预留</h2>', '', '[toc]', '# 中文', '# fixed', '# 中文', '# fixed-1',
  ].join('\n'), doc => {
    const ids = [...doc.querySelectorAll('[id]')].map(el => el.id);
    assert.equal(new Set(ids).size, ids.length);
    assert.equal(doc.querySelector('h2').id, 'fixed');
    assert.equal([...doc.querySelectorAll('h2')][2].id, '中文-1');
    for (const a of doc.querySelectorAll('nav a')) {
      assert.ok(doc.getElementById(decodeURIComponent(a.hash.slice(1))));
    }
  }],
  ['empty TOC is valid', '[toc]\n\n普通正文', doc => {
    assert.equal(doc.querySelectorAll('nav.m2a-toc').length, 1);
    assert.equal(doc.querySelectorAll('nav a').length, 0);
    assert.match(doc.body.textContent, /普通正文/);
  }],
  ['TOC labels escape markup and do not duplicate heading links',
    '[toc]\n\n# [链接](https://example.org) &amp; `代码` &lt;img src=x&gt;', doc => {
      const nav = doc.querySelector('nav.m2a-toc');
      assert.equal(nav.querySelectorAll('a').length, 1);
      assert.equal(nav.querySelectorAll('img,code').length, 0);
      assert.equal(nav.querySelector('a').textContent, doc.querySelector('h1').textContent);
    }],
  ['heading IDs reset for each render', '[toc]\n\n# 中文标题', doc => {
    assert.equal(doc.querySelector('h1').id, '中文标题');
  }],
];

try {
  for (const [name, render] of [
    ['host', markdown => {
      fs.writeFileSync(fixture, markdown);
      return renderHost(fixture);
    }],
    ['web', webModule.exports.renderMarkdown],
  ]) {
    for (const [label, markdown, verify] of cases) {
      const output = render(markdown);
      const result = new JSDOM(output.bodyHtml);
      try {
        verify(result.window.document);
        console.log(`PASS ${name}: ${label}`);
        passed++;
      } finally {
        result.window.close();
      }
    }
  }
  console.log(`Math/TOC regression: ${passed}/${cases.length * 2} passed`);
} finally {
  dom.window.close();
  fs.rmSync(tempDir, { recursive: true, force: true });
}
