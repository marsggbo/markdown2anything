'use strict';

const assert = require('assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const https = require('https');
const { EventEmitter } = require('events');
const { test } = require('node:test');
const { snapshot } = require('../lib/publishing/document');
const wechat = require('../lib/publishing/wechat');
const { networkFailure } = require('../lib/publishing/http');

const secret = 'PRIVATE_DIAGNOSTIC_SENTINEL';
const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aB1sAAAAASUVORK5CYII=';
const response = (data, status = 200) => ({ status, body: Buffer.from(JSON.stringify(data)) });

function privateError(error) {
  assert.doesNotMatch(error.message, /PRIVATE[_-]DIAGNOSTIC[_-]SENTINEL|https?:\/\/|file:\/\/|C:[\\/]/i);
  assert.equal(error.cause, undefined);
  return true;
}

async function document(text, config = {}) {
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'm2a-diagnostics-'));
  try {
    const source = path.join(dir, 'article.md');
    await fs.promises.writeFile(source, text);
    return await snapshot(source, { targets: [], ...config }, { render: false });
  } finally {
    await fs.promises.rm(dir, { recursive: true, force: true });
  }
}

test('#7 unsafe URL diagnostics identify image/link ordinal, attribute and safe protocol only', async () => {
  for (const [html, expected] of [
    [`<img src="${png}"><img src="java&#10;script:${secret}">`, /第 2 张图片 src.*javascript/],
    [`<a href="https://example.test">ok</a><a href="java&#x73;cript:${secret}">bad</a>`, /第 2 个链接 href.*javascript/],
    [`<img src="data:text/html,${secret}">`, /第 1 张图片 src.*data/],
    [`<a href="data:image/png;base64,${secret}">bad</a>`, /第 1 个链接 href.*data/],
    [`<a href="${secret.replaceAll('_', '-')}:payload">bad</a>`, /第 1 个链接 href.*其他（已脱敏）/],
    [`<img src="ftp://user:${secret}@example.test/${secret}">`, /第 1 张图片 src.*ftp/],
    [`<img src="C:relative-${secret}.png">`, /第 1 张图片 src.*URL 协议/],
    [`<a href="C:\\${secret}\\image.png">bad</a>`, /第 1 个链接 href.*URL 协议/],
  ]) {
    await assert.rejects(() => document(html), error => {
      assert.equal(error.definitive, true);
      assert.match(error.message, expected);
      return privateError(error);
    });
  }
});

test('#7 common/platform source links and cover diagnostics name the field without its value', async () => {
  for (const [config, expected] of [
    [{ sourceUrl: `javascript:${secret}` }, /公共原文链接 sourceUrl.*javascript/],
    [{ targets: ['wechat'], options: { wechat: { sourceUrl: `data:text/html,${secret}` } } }, /wechat 原文链接 sourceUrl.*data/],
    [{ targets: ['wechat'], coverPath: `javascript:${secret}` }, /wechat 封面图片 coverPath.*javascript/],
  ]) {
    await assert.rejects(() => document('正文', config), error => {
      assert.match(error.message, expected);
      return privateError(error);
    });
  }
  await assert.rejects(() => document(`<img src="${png}"><img src="${secret}.png">`), error => {
    assert.match(error.message, /第 2 张图片 src.*本地图片不存在或无法读取/);
    return privateError(error);
  });
});

test('#7 Windows absolute image paths are local; unsupported hosts diagnose without protocol bypass', async () => {
  for (const src of [`C:\\${secret}\\image.png`, `C:/${secret}/image.png`]) {
    await assert.rejects(() => document(`<img src="${src}">`), error => {
      assert.match(error.message, process.platform === 'win32' ?
        /第 1 张图片 src.*本地图片不存在或无法读取/ : /第 1 张图片 src.*Windows 盘符本地图片/);
      assert.doesNotMatch(error.message, /URL 协议/);
      return privateError(error);
    });
    await assert.rejects(() => document('正文', { targets: ['wechat'], coverPath: src }), error => {
      assert.match(error.message, process.platform === 'win32' ? /封面图片不存在或无法读取/ : /wechat 封面图片 coverPath.*Windows/);
      return privateError(error);
    });
  }
  // Drive recognition must not turn whitespace-obfuscated schemes into local paths.
  for (const src of [`java&#9;script:/${secret}`, `data:/${secret}`, `C&#9;:/${secret}`]) {
    await assert.rejects(() => document(`<img src="${src}">`), /不安全内容/);
  }
  await document(`<a href="mailto:a@example.test">mail</a><a href="tel:123">tel</a><img src="${png}">`);
});

function context(failPath, fail) {
  const calls = [];
  const ctx = {
    credentials: { appId: 'test-app', appSecret: secret },
    article: { title: '诊断', html: `<img src="${png}">`, coverPath: png, baseDir: __dirname },
    prepared: { payload: { articles: [{ title: '诊断', content: '<p>正文</p>', thumb_media_id: 'cover' }] } },
    request: async (url, options) => {
      const pathname = new URL(url).pathname;
      calls.push(pathname);
      if (pathname === failPath) return fail(options);
      switch (pathname) {
        case '/cgi-bin/token': return response({ access_token: secret, expires_in: 7200 });
        case '/cgi-bin/media/uploadimg': return response({ url: 'https://mmbiz.qpic.cn/test.png' });
        case '/cgi-bin/material/add_material': return response({ media_id: 'cover' });
        case '/cgi-bin/draft/count': return response({ total_count: 0 });
        case '/cgi-bin/draft/add': return response({ media_id: 'draft' });
        default: throw new Error(secret);
      }
    },
  };
  return { ctx, calls };
}

const stages = [
  ['/cgi-bin/token', '接口凭据获取', wechat.execute, true],
  ['/cgi-bin/media/uploadimg', '正文图片上传', wechat.prepare, true],
  ['/cgi-bin/material/add_material', '封面素材上传', wechat.prepare, true],
  ['/cgi-bin/draft/count', '草稿数量查询', wechat.check, true],
  ['/cgi-bin/draft/add', '草稿创建', wechat.execute, false],
];

test('#1 network reasons survive raw and HTTP-wrapped failures at each stage without leaking or retrying', async () => {
  for (const [endpoint, label, run, definitive] of stages) {
    for (const code of ['ENOTFOUND', 'EAI_AGAIN', 'ECONNRESET', 'ETIMEDOUT', 'CERT_HAS_EXPIRED',
      'DEPTH_ZERO_SELF_SIGNED_CERT', 'ERR_TLS_CERT_ALTNAME_INVALID', 'M2A_RESPONSE_LIMIT', 'M2A_RESPONSE_ABORTED', secret]) {
      for (const wrapped of [false, true]) {
        const native = Object.assign(new Error(`https://user:${secret}@example.test/${secret}`), { code });
        const { ctx, calls } = context(endpoint, () => {
          throw wrapped ? networkFailure(native) : native;
        });
        await assert.rejects(() => run(ctx), error => {
          assert.equal(error.definitive, definitive);
          assert.match(error.message, new RegExp(`微信${label}连接失败`));
          assert.equal(error.code, code === secret ? undefined : code);
          if (code !== secret) {
            const reason = networkFailure(native).message.split('：')[1].split('，提交结果可能未知')[0];
            assert.ok(error.message.includes(reason));
          }
          if (definitive) assert.doesNotMatch(error.message, /提交结果可能未知/);
          else assert.match(error.message, /提交结果可能未知.*勿重复创建/);
          if (/上传/.test(label)) assert.match(error.message, /上传结果可能未知，尚未提交草稿/);
          return privateError(error);
        });
        assert.equal(calls.filter(item => item === endpoint).length, 1);
        if (endpoint !== '/cgi-bin/draft/add') assert.ok(!calls.includes('/cgi-bin/draft/add'));
      }
    }
  }
});

test('#1 HTTP status, invalid JSON and business errors preserve stage and write certainty', async () => {
  for (const [endpoint, label, run, noWrite] of stages) {
    for (const kind of ['4xx', '5xx', 'json', 'shape', 'errcode', 'business']) {
      const { ctx, calls } = context(endpoint, () => {
        if (kind === 'json') return { status: 200, body: Buffer.from(secret) };
        if (kind === 'shape') return response(null);
        if (kind === 'errcode') return response({ errcode: secret, errmsg: secret });
        if (kind === 'business') return response({ errcode: 48001, errmsg: secret });
        return response({ errmsg: secret }, kind === '4xx' ? 403 : 503);
      });
      await assert.rejects(() => run(ctx), error => {
        assert.match(error.message, new RegExp(`微信${label}`));
        assert.equal(error.definitive, noWrite || ['4xx', 'business'].includes(kind));
        if (kind === 'business') assert.equal(error.errcode, 48001);
        if (['4xx', '5xx'].includes(kind)) assert.equal(error.status, kind === '4xx' ? 403 : 503);
        return privateError(error);
      });
      assert.equal(calls.filter(item => item === endpoint).length, 1);
    }
  }
});

test('#1 actual HTTP transport retains TLS verification and passes safe TLS reason through fetchJson', async () => {
  const original = https.request;
  let requests = 0;
  https.request = (url, options) => {
    requests++;
    assert.equal(url.protocol, 'https:');
    assert.notEqual(options.rejectUnauthorized, false);
    const req = new EventEmitter();
    req.end = () => queueMicrotask(() => {
      req.emit('error', Object.assign(new Error(secret), { code: 'SELF_SIGNED_CERT_IN_CHAIN' }));
      req.emit('close');
    });
    req.destroy = () => req.emit('close');
    return req;
  };
  try {
    await assert.rejects(() => wechat.check({ credentials: { appId: 'test', appSecret: secret } }), error => {
      assert.equal(error.definitive, true);
      assert.equal(error.code, 'SELF_SIGNED_CERT_IN_CHAIN');
      assert.match(error.message, /接口凭据获取.*TLS 证书链不受信任/);
      return privateError(error);
    });
    assert.equal(requests, 1);
  } finally { https.request = original; }
});

test('#1 failed readback keeps created draft ID and never repeats draft creation', async () => {
  const { ctx, calls } = context('/cgi-bin/draft/get', () => {
    throw Object.assign(new Error(secret), { code: 'ETIMEDOUT' });
  });
  const result = await wechat.execute(ctx);
  assert.equal(result.id, 'draft');
  assert.match(result.warnings[0], /草稿已创建.*勿重复创建/);
  assert.ok(!JSON.stringify(result).includes(secret));
  assert.equal(calls.filter(item => item === '/cgi-bin/draft/add').length, 1);
});
