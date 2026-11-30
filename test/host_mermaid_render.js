'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const cheerio = require('cheerio');
const { renderMarkdown } = require('../lib/converter');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'm2a-mermaid-'));
const file = path.join(dir, 'article.md');
function render(source) {
  fs.writeFileSync(file, '```mermaid\n' + source + '\n```\n');
  return cheerio.load(renderMarkdown(file).bodyHtml);
}
try {
  const $ = render([
    'flowchart TD',
    '  A[读取 Markdown] --> B{解析成功?}',
    '  B -->|是| C[生成预览]',
    '  B -->|否| D[保留源码并提示错误]',
  ].join('\n'));
  assert.equal($('.mermaid-diagram svg .node').length, 4);
  assert.equal($('.mermaid-diagram svg .flowchart-link').length, 3);
  assert.match($('.mermaid-diagram svg text').text(), /读取 Markdown/);
  assert.equal($('.mermaid-error, .mermaid-diagram pre, .mermaid-diagram .mac-dots').length, 0);
  assert.equal($('.mermaid-diagram foreignObject, .mermaid-diagram script').length, 0);

  const sequence = render('sequenceDiagram\n  participant A as 用户\n  participant B as 插件\n  A->>B: 渲染图表\n  B-->>A: 显示结果');
  assert.equal(sequence('.mermaid-diagram svg').length, 1);
  assert.equal(sequence('.mermaid-error').length, 0);
  assert.match(sequence('.mermaid-diagram svg text').text(), /渲染图表/);

  const invalid = render('flowchart TD\n A[');
  assert.equal(invalid('.mermaid-diagram svg').length, 0);
  assert.equal(invalid('.mermaid-error').length, 1);
  assert.equal(invalid('.mermaid-source code').text(), 'flowchart TD\n A[');
  assert.equal(invalid('.mac-dots, .mac-code').length, 0);
  console.log('Mermaid: actual flowchart, sequence, Chinese labels and error fallback passed');
} finally {
  fs.rmSync(dir, { recursive: true, force: true });
}
