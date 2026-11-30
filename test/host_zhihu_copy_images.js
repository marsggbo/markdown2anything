'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const vm = require('vm');
const http = require('http');
const https = require('https');
const { PNG } = require('pngjs');
const cheerio = require('cheerio');
const converter = require('../lib/converter');
const media = require('../lib/publish-images');
const zhihu = require('../lib/zhihu');

const root = path.join(__dirname, '..');
const extensionSource = fs.readFileSync(path.join(root, 'extension.js'), 'utf8');
const electronSource = fs.readFileSync(path.join(root, 'electron/main.js'), 'utf8');
// Run the actual host handlers without booting VS Code or Electron.
const extensionCase = extensionSource.slice(
  extensionSource.indexOf("    case 'getZhihuHtml':"),
  extensionSource.indexOf("    case 'getXhsCopyHtml':")
);
const electronHandler = electronSource.slice(
  electronSource.indexOf("ipcMain.on('getZhihuHtml',"),
  electronSource.indexOf('// ── Get XHS Copy HTML')
);
const cleanCode = electronSource.slice(
  electronSource.indexOf('function cleanZhihuCode('),
  electronSource.indexOf("ipcMain.on('getZhihuHtml',")
);

function png(color) {
  const image = new PNG({ width: 1, height: 1 });
  image.data.set([color, 0, 0, 255]);
  return PNG.sync.write(image);
}

async function runHost(host, { html, mdPath, loggedIn = true }) {
  const messages = [];
  const cache = {};
  let handler;
  const context = {
    path, process, zhihu, imageSources: media.imageSources,
    buildZhihuCopyHtml: converter.buildZhihuCopyHtml,
    getTheme: () => null, currentThemeId: 'default',
    getZhihuCookie: () => loggedIn ? 'z_c0=test-account;' : '',
    getTemplatePath: () => null,
    log() {},
    // A preflight downloader must not hide external or local references from the uploader.
    inlineRemoteImages: () => { throw new Error('unexpected preflight download'); },
  };
  if (host === 'extension') {
    Object.assign(context, {
      mdPath, msg: {},
      renderMarkdown: () => ({ bodyHtml: html }),
      vscode: {
        Uri: { file: value => value },
        workspace: {
          getWorkspaceFolder: () => ({ uri: { fsPath: root } }),
          getConfiguration: () => ({ get: (_key, fallback) => fallback }),
        },
      },
      panel: { webview: { postMessage: message => messages.push(message) } },
      extContext: { globalState: {
        get: () => cache,
        update: async (_key, value) => Object.assign(cache, value),
      } },
    });
    handler = vm.runInNewContext(
      `(async () => { switch ('getZhihuHtml') { ${extensionCase} } })`, context
    );
  } else {
    Object.assign(context, {
      lastBodyHtml: html, currentFilePath: mdPath,
      zhihuCopyImageCache: cache,
      sendToRenderer: (type, payload) => messages.push({ type, ...payload }),
      ipcMain: { on: (_channel, fn) => { handler = fn; } },
    });
    vm.runInNewContext(cleanCode + electronHandler, context);
  }
  await handler();
  return messages;
}

(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'm2a-zhihu-copy-'));
  const a = png(1), b = png(2);
  fs.writeFileSync(path.join(dir, '中文 空格.png'), a);
  const mdPath = path.join(dir, 'article.md');
  let downloads = 0;
  const server = http.createServer((req, res) => {
    downloads++;
    if (req.url === '/ok.png') res.end(b);
    else { res.writeHead(503); res.end(); }
  });
  const originalUpload = media.uploadImages;
  const originalRequest = https.request;
  const originalGet = https.get;
  let plans = [], uploads = [], uploadFailure = false;
  // Keep prepareImages, account scoping, deduplication and HTML replacement real.
  // Replace only the upload transport; any accidental HTTPS call fails the test.
  https.request = https.get = () => { throw new Error('real network disabled'); };
  media.uploadImages = async (plan, _upload, options) => {
    plans.push(plan);
    return originalUpload(plan, async asset => {
      uploads.push(asset);
      if (uploadFailure) throw new Error('mock upload failed');
      return `https://pic4.zhimg.com/${asset.id}.png`;
    }, options);
  };
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const equation = '<img eeimg="1" src="https://www.zhihu.com/equation?tex=x" alt="x">';
  try {
    for (const host of ['extension', 'electron']) {
      plans = []; uploads = [];
      const remoteOnly = `<p>前文 data:image/png; 非图片</p><img src="${origin}/ok.png" alt="一">` +
        `<p>中段</p><img src="${origin}/ok.png" alt="二">${equation}`;
      let messages = await runHost(host, { html: remoteOnly, mdPath });
      let result = messages.find(m => m.type === 'zhihuHtml');
      assert(result, `${host}: remote-only HTML must succeed`);
      assert.strictEqual(result.imgCount, 2, 'count references, not assets or text');
      assert.strictEqual(result.imgUploaded, 2);
      assert.strictEqual(plans.length, 1, 'remote-only HTML must reach the uploader');
      assert.strictEqual(uploads.length, 1, 'duplicate content uploads once');
      assert(messages.some(m => m.type === 'zhihuHtmlProgress'));
      let $ = cheerio.load(result.html);
      assert.strictEqual($('img[eeimg]').attr('src'), 'https://www.zhihu.com/equation?tex=x');
      assert.deepStrictEqual($('img:not([eeimg])').map((_, el) => $(el).attr('alt')).get(), ['一', '二']);

      plans = []; uploads = [];
      const mixed = '<p>起</p><img src="%E4%B8%AD%E6%96%87%20%E7%A9%BA%E6%A0%BC.png" alt="本地">' +
        `<p>承</p><img src="data:image/png;base64,${a.toString('base64')}" alt="内联">` +
        `<p>转</p><img src="${origin}/ok.png" alt="远程">` +
        '<img src="https://pic4.zhimg.com/existing.png" alt="已有">' +
        equation + '<span data-math="y" data-display="false">y</span><p>合</p>';
      messages = await runHost(host, { html: mixed, mdPath });
      result = messages.find(m => m.type === 'zhihuHtml');
      assert(result, `${host}: local paths must resolve against the Markdown directory`);
      assert.strictEqual(result.imgCount, 4);
      assert.strictEqual(result.imgUploaded, 4);
      assert.strictEqual(uploads.length, 2);
      assert.strictEqual(plans[0].references.length, 4);
      assert(media.imageSources(result.html).every(media.isZhihuImageUrl));
      assert.strictEqual(media.imageSources(result.html)[3], 'https://pic4.zhimg.com/existing.png');
      $ = cheerio.load(result.html);
      assert.strictEqual($('img[eeimg]').length, 2, 'both existing and generated equations are skipped');
      assert.strictEqual($('p').map((_, el) => $(el).text()).get().join(''), '起承转合');
      assert.deepStrictEqual($('img:not([eeimg])').map((_, el) => $(el).attr('alt')).get(),
        ['本地', '内联', '远程', '已有']);

      plans = []; uploads = [];
      const before = downloads;
      messages = await runHost(host, { html: remoteOnly, mdPath, loggedIn: false });
      result = messages.find(m => m.type === 'zhihuHtml');
      assert.strictEqual(result.imgCount, 2);
      assert.strictEqual(result.loggedIn, false);
      assert.strictEqual(result.imgUploaded, 0);
      assert.strictEqual(plans.length, 0);
      assert.strictEqual(downloads, before, 'logged-out copy does not download or upload');

      messages = await runHost(host, { html: equation + '<p>data:image/png;文字</p>', mdPath });
      assert.strictEqual(messages.find(m => m.type === 'zhihuHtml').imgCount, 0);
      assert.strictEqual(plans.length, 0, 'equations and data URI text do not trigger upload');

      messages = await runHost(host, { html: `<img src="${origin}/fail.png">`, mdPath });
      assert(messages.some(m => m.type === 'zhihuHtmlError' && /503/.test(m.message)));
      assert(!messages.some(m => m.type === 'zhihuHtml'), 'failed download cannot return external HTML as success');

      uploadFailure = true;
      messages = await runHost(host, { html: remoteOnly, mdPath });
      uploadFailure = false;
      assert(messages.some(m => m.type === 'zhihuHtmlError' && /mock upload failed/.test(m.message)));
      assert(!messages.some(m => m.type === 'zhihuHtml'), 'failed upload cannot return success');
      console.log(`✓ ${host}: remote/local/data/CDN references, equations, deduplication, baseDir, login and failures`);
    }

    const messages = await runHost('electron', { html: '', mdPath });
    assert(messages.some(m => m.type === 'zhihuHtmlError' && /输入内容/.test(m.message)));
  } finally {
    media.uploadImages = originalUpload;
    https.request = originalRequest;
    https.get = originalGet;
    await new Promise(resolve => server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  }
})().catch(err => { console.error(err); process.exitCode = 1; });
