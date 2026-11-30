'use strict';

const assert = require('assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { test } = require('node:test');
const cheerio = require('cheerio');
const { buildWechatCopyHtml } = require('../lib/converter');

const root = path.resolve(__dirname, '..');
const template = path.join(root, 'templates', 'wechat.html');
const body = '<h2>标题</h2><div><div><p>正文 &amp; &lt;tag&gt;&nbsp;<br>下一行</p></div></div>';
const theme = {
  css: '.article-wrapper { padding: 7px; background-color: #eeeeee; } .article-wrapper h2 { color: #112233; }',
};
const customCss = `
  .article-wrapper { padding: 31px; background-color: #abcdef; font-family: serif; }
  .article-wrapper h2 { color: #654321; border-bottom: 3px solid #123456; }
  .article-wrapper p { font-size: 23px; line-height: 2; }
`;
const read = name => fs.readFileSync(path.join(root, name), 'utf8');
const parse = html => cheerio.load(html, { decodeEntities: false });

function assertCustomStyles(html) {
  const $ = parse(html);
  const wrapper = $('body > .article-wrapper');
  assert.equal(wrapper.length, 1);
  assert.match(wrapper.attr('style'), /padding: 31px/);
  assert.match(wrapper.attr('style'), /background-color: #abcdef/);
  assert.match(wrapper.attr('style'), /font-family: serif/);
  assert.match(wrapper.find('h2').attr('style'), /color: #654321/);
  assert.match(wrapper.find('h2').attr('style'), /border-bottom: 3px solid #123456/);
  assert.match(wrapper.find('p').attr('style'), /font-size: 23px/);
  assert.match(wrapper.find('p').attr('style'), /line-height: 2/);
  assert.equal(wrapper.find('div > div > p').length, 1);
  assert.equal(wrapper.find('p').text(), '正文 & <tag>\u00a0下一行');
  assert.doesNotMatch(html, /<\/?(?:html|head|body|style)\b/i);
  assert.match(html, /&amp; &lt;tag&gt;&nbsp;<br>/);
}

test('自定义 CSS 在模板和主题之后内联，保留根容器及嵌套正文', () => {
  assertCustomStyles(buildWechatCopyHtml(body, template, theme, { customCss }));
});

test('旧三参数调用及空 options 兼容，主题根样式仍保留', () => {
  const legacy = buildWechatCopyHtml(body, template, theme);
  for (const options of [undefined, {}, null, { customCss: '' }, { customCss: ' \n ' }, { customCss: 42 }]) {
    assert.equal(buildWechatCopyHtml(body, template, theme, options), legacy);
  }
  const $ = parse(legacy);
  assert.match($('.article-wrapper').attr('style'), /padding: 7px/);
  assert.match($('h2').attr('style'), /color: #112233/);
  assert.equal($('p').length, 1);
  assert.equal(parse(buildWechatCopyHtml('<p>旧调用</p>', null, null))('p').text(), '旧调用');
});

test('自定义 CSS 中的 style 结束标签不会注入 HTML，后续规则仍生效', () => {
  const css = `/* </style><img id="css-injected" src=x><style> */
    .article-wrapper p::before { content: "</StYlE><script>bad()</script>"; }
    ${customCss}`;
  const html = buildWechatCopyHtml(body, template, theme, { customCss: css });
  assertCustomStyles(html);
  const $ = parse(html);
  assert.equal($('#css-injected, script, style').length, 0);
});

for (const panel of ['webview/panel.html', 'electron/panel.html']) {
  test(`${panel} 复制请求读取已应用 style 的 textContent`, () => {
    const source = read(panel);
    const start = source.indexOf("document.getElementById('btn-copy').addEventListener");
    const end = source.indexOf('\n    });', start) + '\n    });'.length;
    assert.ok(start >= 0 && end > start);
    let click;
    const messages = [];
    const appliedStyle = { textContent: customCss };
    const button = {
      querySelector: () => ({ textContent: '' }),
      addEventListener: (_event, handler) => { click = handler; },
    };
    vm.runInNewContext(source.slice(start, end), {
      document: { getElementById: id => {
        if (id === 'btn-copy') return button;
        if (id === 'custom-style') return appliedStyle;
        throw new Error(`Unexpected element: ${id}`);
      } },
      closeAllDropdowns() {},
      vscode: { postMessage: msg => messages.push(msg) },
    });
    click();
    assert.equal(messages[0].type, 'getWechatHtml');
    assert.equal(messages[0].customCss, customCss);
    appliedStyle.textContent = '';
    click();
    assert.equal(messages[1].customCss, undefined, '清空已应用样式后恢复旧请求格式，不发送旧 CSS');
  });
}

test('VS Code getWechatHtml 将请求 CSS 传给真实 builder', async () => {
  const source = read('extension.js');
  const start = source.indexOf("case 'getWechatHtml':");
  const end = source.indexOf("case 'getZhihuHtml':", start);
  assert.ok(start >= 0 && end > start);
  const messages = [];
  const handler = vm.runInNewContext(
    `(async function(msg) { switch (msg.type) { ${source.slice(start, end)} } })`,
    {
      vscode: {
        Uri: { file: fsPath => ({ fsPath }) },
        workspace: {
          getWorkspaceFolder: () => null,
          getConfiguration: () => ({ get: () => 'wechat' }),
        },
      },
      mdPath: path.join(root, 'test.md'), path,
      getTemplatePath: () => template,
      renderMarkdown: () => ({ bodyHtml: body }),
      inlineRemoteImages: async html => html,
      getTheme: () => theme, currentThemeId: 'test',
      buildWechatCopyHtml,
      panel: { webview: { postMessage: msg => messages.push(msg) } },
      log() {},
    },
  );
  await handler({ type: 'getWechatHtml', customCss });
  assert.equal(messages[0].type, 'wechatHtml');
  assertCustomStyles(messages[0].html);
  await handler({ type: 'getWechatHtml' });
  assert.equal(messages[1].html, buildWechatCopyHtml(body, template, theme));
});

test('Electron getWechatHtml 将 IPC 请求 CSS 传给真实 builder，并兼容旧请求', () => {
  const source = read('electron/main.js');
  const start = source.indexOf("ipcMain.on('getWechatHtml',");
  const end = source.indexOf('\n});', start) + '\n});'.length;
  assert.ok(start >= 0 && end > start);
  let handler;
  const messages = [];
  vm.runInNewContext(source.slice(start, end), {
    ipcMain: { on: (_name, callback) => { handler = callback; } },
    lastBodyHtml: body, currentThemeId: 'test',
    getTemplatePath: () => template, getTheme: () => theme,
    buildWechatCopyHtml,
    sendToRenderer: (type, payload) => messages.push({ type, ...payload }),
  });
  handler({}, { customCss });
  assert.equal(messages[0].type, 'wechatHtml');
  assertCustomStyles(messages[0].html);
  handler({});
  assert.equal(messages[1].html, buildWechatCopyHtml(body, template, theme));
});
