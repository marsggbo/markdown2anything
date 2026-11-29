'use strict';

const assert = require('assert');
const cheerio = require('cheerio');
const media = require('../lib/publish-images');
const { buildPublishHtml } = require('../lib/zhihu');

const privateUrl = 'https://pic-private.zhihu.com/test.png?expiration=1&auth_key=test%2Bvalue';
const publicUrl = 'https://pic4.zhimg.com/test.png';
const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a2ioAAAAASUVORK5CYII=';

(async () => {
  assert(media.isZhihuImageUrl(privateUrl));
  assert(media.isZhihuImageUrl(publicUrl));
  for (const url of [
    'http://pic-private.zhihu.com/test.png',
    'https://pic-private.zhihu.com.evil.test/test.png',
    'https://evil.test/pic-private.zhihu.com',
    'https://user:password@pic-private.zhihu.com/test.png',
    'https://other.zhihu.com/test.png',
  ]) assert(!media.isZhihuImageUrl(url), url);

  const plan = await media.prepareImages(`<p>Before</p><img src="${png}" alt="first">` +
    `<p>Between</p><img src="${png}" alt="second"><p>After</p>`);
  const key = `verified-v2:${plan.assets[0].id}`;
  assert.strictEqual(plan.assets.length, 1);
  const cache = {};
  let uploads = 0;
  const result = await media.uploadImages(plan, async () => {
    uploads++;
    return privateUrl;
  }, { cache });
  assert.strictEqual(uploads, 1, 'duplicate references share one upload');
  assert.deepStrictEqual(cache, {}, 'private URLs must not enter the persistent cache');
  assert.deepStrictEqual(media.imageSources(result.html), [privateUrl, privateUrl]);
  const $images = cheerio.load(result.html, null, false);
  assert.deepStrictEqual($images.root().children().map((_, el) => el.name).get(),
    ['p', 'img', 'p', 'img', 'p']);
  assert.deepStrictEqual($images('img').map((_, el) => $images(el).attr('alt')).get(), ['first', 'second']);

  for (const temporary of [privateUrl, 'https://pic-private.zhihu.com/test.png',
    ...['expiration', 'auth_key', 'draft_token'].map(param => `${publicUrl}?${param}=test`)]) {
    const staleCache = { [key]: temporary };
    let calls = 0;
    await media.uploadImages(plan, async () => { calls++; return temporary; }, { cache: staleCache });
    assert.strictEqual(calls, 1, 'temporary cached URLs must not bypass upload');
    assert.deepStrictEqual(staleCache, {}, 'remove stale temporary cache entries');
  }
  await media.uploadImages(plan, async () => publicUrl, { cache });
  assert.strictEqual(cache[key], publicUrl);
  const reused = await media.uploadImages(plan, async () => assert.fail('public cache should be reused'), { cache });
  assert.strictEqual(reused.reused, 2);
  console.log('✓ Private draft URLs preserve image positions/signatures without persisting temporary URLs');

  const code = 'a = 1\n\n  b = 2\n';
  const html = buildPublishHtml('\n<p> </p><p><br></p><p>&nbsp;\u200b\ufeff</p>\n' +
    '<p><figure><img src="' + publicUrl + '"></figure></p>\n' +
    '<p>A <strong>B</strong> C<br>D</p>\n' +
    '<ul>\n<li>Query <code>x y</code><ol>\n<li>Key</li>\n<li>Value</li>\n</ol></li>\n<li>Output</li>\n</ul>\n' +
    '<div data-math="x^2" data-display="true"></div>\n' +
    `<pre><code class="language-python">${code}</code></pre>\n`);
  const $ = cheerio.load(html, null, false);
  const whitespace = nodes => nodes.filter((_, node) => node.type === 'text' && !node.data.trim()).length;
  assert.strictEqual(whitespace($.root().contents()), 0);
  assert.strictEqual(whitespace($('ul,ol').contents()), 0);
  assert.strictEqual($('ul > li').length, 2);
  assert.strictEqual($('ul > li > ol > li').length, 2);
  assert.strictEqual($('code').text(), 'x y');
  assert(html.includes('A <strong>B</strong> C<br>D'));
  assert.strictEqual($('pre').text(), code);
  assert.strictEqual($('pre').attr('lang'), 'python');
  assert.strictEqual($('img').length, 2);
  assert.strictEqual($('img[eeimg="2"]').attr('src'), 'https://www.zhihu.com/equation?tex=x%5E2');
  assert.strictEqual($('p').filter((_, el) => !$(el).text().trim() && !$(el).find('img').length).length, 0);
  console.log('✓ Empty paragraphs/list separators removed; text, nested lists, code and equations preserved');
})().catch(error => { console.error(error.stack); process.exitCode = 1; });
