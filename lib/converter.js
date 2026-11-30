'use strict';

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const crypto = require('crypto');
const { Marked } = require('marked');
const cheerio = require('cheerio');
const hljs = require('highlight.js');
const juice = require('juice');
const matter = require('gray-matter');
const katex = require('katex');

const mermaidSvgCache = new Map();
function renderMermaidSource(source) {
  if (mermaidSvgCache.has(source)) return mermaidSvgCache.get(source);
  const id = `m2a-mermaid-${crypto.createHash('sha1').update(source).digest('hex').slice(0, 10)}`;
  try {
    const { findChromium, launchOptions } = require('./browser');
    const executablePath = findChromium();
    if (!executablePath) throw new Error('Mermaid 需要 Chrome / Chromium，请在插件设置中安装或配置浏览器。');
    const result = JSON.parse(execFileSync(process.execPath, [
      path.join(__dirname, '..', 'scripts', 'render_mermaid.mjs'),
    ], {
      input: JSON.stringify({ source, id, executablePath }),
      encoding: 'utf8',
      maxBuffer: 4 * 1024 * 1024,
      timeout: 30000,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: Object.assign({}, launchOptions().env || process.env, { ELECTRON_RUN_AS_NODE: '1' }),
    }));
    const svg = result.svg;
    if (typeof svg !== 'string' || !/<svg[\s>]/.test(svg)) throw new Error('Mermaid 渲染结果无效');
    if (mermaidSvgCache.size >= 64) mermaidSvgCache.delete(mermaidSvgCache.keys().next().value);
    mermaidSvgCache.set(source, svg);
    return svg;
  } catch (error) {
    let message = 'Mermaid 渲染失败，请检查图表语法与浏览器运行依赖。';
    if (error.message?.startsWith('Mermaid 需要')) message = error.message;
    else if (error.stdout) {
      try { message = JSON.parse(String(error.stdout)).error || message; } catch (_) {}
    }
    return `<p class="mermaid-error" role="status">${escapeHtml(message)}</p><pre class="mermaid-source"><code>${escapeHtml(source)}</code></pre>`;
  }
}

// ─────────────────────────────────────────────
//  模块级缓存（避免重复磁盘读取）
// ─────────────────────────────────────────────

const HL_CSS = fs.readFileSync(require.resolve('highlight.js/styles/github.css'), 'utf8');
const HL_MIN_CSS = fs.readFileSync(require.resolve('highlight.js/styles/github.min.css'), 'utf8');
const KATEX_CSS_RAW = fs.readFileSync(require.resolve('katex/dist/katex.min.css'), 'utf8');
const KATEX_CSS_DIR = path.dirname(require.resolve('katex/dist/katex.min.css'));

// 预计算 KaTeX CSS（去 @font-face）供 buildFullHtml 使用
const KATEX_CSS_NO_FONT = KATEX_CSS_RAW.replace(/@font-face\s*\{[\s\S]*?\}/g, '');

// KaTeX CSS + base64 字体缓存（延迟计算）
let _katexCssBase64 = null;
function getKatexCssBase64() {
  if (_katexCssBase64) return _katexCssBase64;
  _katexCssBase64 = KATEX_CSS_RAW.replace(/url\(["']?([^)"'\s]+)["']?\)/g, (match, url) => {
    if (url.startsWith('data:')) return match;
    const fontPath = path.resolve(KATEX_CSS_DIR, url);
    try {
      if (fs.existsSync(fontPath)) {
        const ext = path.extname(fontPath).toLowerCase();
        const mimeMap = { '.woff2': 'font/woff2', '.woff': 'font/woff', '.ttf': 'font/ttf', '.otf': 'font/otf', '.eot': 'application/vnd.ms-fontobject' };
        const mime = mimeMap[ext] || 'font/woff2';
        return `url(data:${mime};base64,${fs.readFileSync(fontPath).toString('base64')})`;
      }
    } catch (_) {}
    return match;
  });
  return _katexCssBase64;
}

// ─────────────────────────────────────────────
//  juice + NBSP/BR 共用辅助函数
// ─────────────────────────────────────────────

const NBSP_PLACEHOLDER = '\u200B__NBSP__\u200B';
const BR_PLACEHOLDER   = '\u200B__BR__\u200B';
const NBSP_RE = new RegExp(NBSP_PLACEHOLDER.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'g');
const BR_RE   = new RegExp(BR_PLACEHOLDER.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'g');

// juice 内部用 cheerio 重新序列化，会把输入里的 &lt; &amp; 等实体再次编码成
// &amp;lt; &amp;amp;（无论 decodeEntities 真假）。为彻底避免，先把所有 & 换成
// 哨兵字符串，juice 之后再还原 —— 这样 juice 完全看不到任何实体。
const AMP_SENTINEL = '​__AMP__​';
const AMP_SENTINEL_RE = new RegExp(AMP_SENTINEL.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'g');

function juiceWithNbsp(html, juiceOpts) {
  const processed = html
    .replace(/&nbsp;/g, NBSP_PLACEHOLDER)
    .replace(/<br\s*\/?>/gi, BR_PLACEHOLDER)
    .replace(/&/g, AMP_SENTINEL);
  const result = juice(processed, juiceOpts || {
    removeStyleTags: false,
    applyStyleTags: true,
    preserveImportant: true,
    xmlMode: false,
    decodeEntities: false,
  });
  return result
    .replace(AMP_SENTINEL_RE, '&')
    .replace(NBSP_RE, '&nbsp;')
    .replace(BR_RE, '<br>');
}

// ─────────────────────────────────────────────
//  公式转 SVG data URI（微信/小红书共用）
// ─────────────────────────────────────────────

function convertMathToSvgDataUri($) {
  $('[data-math]').each((_, elem) => {
    const $el = $(elem);
    const latex = $el.attr('data-math');
    const isDisplay = $el.attr('data-display') === 'true';

    try {
      const svgStr = mathToSvg(latex, isDisplay);
      // 用 mdnice 格式内联 SVG：微信编辑器识别此结构并原样保留
      // 不依赖外部请求，不会被服务端清洗
      if (isDisplay) {
        $el.replaceWith(
          `<section data-tools="mdnice编辑器" data-id="88" style="text-align:center;margin:1.2em 0;">` +
          `<span class="block-equation" data-formula="${escapeHtml(latex)}" style="display:block;text-align:center;">` +
          svgStr +
          `</span></section>`
        );
      } else {
        // 提取 SVG 的 vertical-align 保持行内对齐
        const vaMatch = svgStr.match(/style="[^"]*vertical-align:\s*(-?[\d.]+\w*)/);
        const va = vaMatch ? vaMatch[1] : '-0.1em';
        $el.replaceWith(
          `<span class="inline-equation" data-formula="${escapeHtml(latex)}" style="display:inline-block;vertical-align:${va};">` +
          svgStr +
          `</span>`
        );
      }
    } catch (_) {
      // 降级：用知乎公式图片服务
      const imgUrl = `https://www.zhihu.com/equation?tex=${encodeURIComponent(latex)}`;
      if (isDisplay) {
        $el.replaceWith(
          `<div style="text-align:center;margin:1.2em 0;"><img src="${imgUrl}" alt="${escapeHtml(latex)}"></div>`
        );
      } else {
        $el.replaceWith(`<img src="${imgUrl}" style="display:inline-block;vertical-align:-0.1em;" alt="${escapeHtml(latex)}">`);
      }
    }
  });
}

// ─────────────────────────────────────────────
//  工具函数
// ─────────────────────────────────────────────

function escapeHtml(text) {
  return String(text)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

// ─────────────────────────────────────────────
//  marked 扩展：Block 公式 $$...$$
// ─────────────────────────────────────────────

const blockMathExt = {
  name: 'blockMath',
  level: 'block',
  start(src) {
    const idx = src.indexOf('$$');
    return idx >= 0 ? idx : undefined;
  },
  tokenizer(src) {
    // 匹配 $$...$$ (greedy 最短)
    const match = src.match(/^\$\$([\s\S]+?)\$\$/);
    if (match) {
      return {
        type: 'blockMath',
        raw: match[0],
        math: match[1].trim(),
      };
    }
  },
  renderer(token) {
    try {
      const html = katex.renderToString(token.math, {
        displayMode: true,
        throwOnError: false,
        output: 'html',
        strict: false,
      });
      return (
        `<div class="math-block" data-math="${escapeHtml(token.math)}" data-display="true" style="text-align:center;overflow-x:auto;` +
        `margin:1.2em 0;padding:0.5em 0;">${html}</div>\n`
      );
    } catch (e) {
      return `<pre><code class="math">${escapeHtml(token.math)}</code></pre>\n`;
    }
  },
};

// ─────────────────────────────────────────────
//  marked 扩展：Inline 公式 $...$ 和 \(...\)
// ─────────────────────────────────────────────

const inlineMathExt = {
  name: 'inlineMath',
  level: 'inline',
  start(src) {
    // 找到下一个单 $ 的位置（跳过 $$）
    let i = src.indexOf('$');
    while (i !== -1 && src[i + 1] === '$') {
      i = src.indexOf('$', i + 2);
    }
    const paren = src.indexOf('\\(');
    const starts = [i, paren].filter(index => index >= 0);
    return starts.length ? Math.min(...starts) : undefined;
  },
  tokenizer(src) {
    // $$ 留给块级公式处理。
    if (src.startsWith('$$')) return undefined;
    const match = src.startsWith('\\(')
      ? src.match(/^\\\(((?:\\[^\r\n]|[^\\\r\n])+?)\\\)/)
      : src.match(/^\$([^\$\n]+?)\$/);
    if (match) {
      return {
        type: 'inlineMath',
        raw: match[0],
        math: match[1],
      };
    }
  },
  renderer(token) {
    try {
      const html = katex.renderToString(token.math, {
        displayMode: false,
        throwOnError: false,
        output: 'html',
        strict: false,
      });
      return `<span class="math-inline" data-math="${escapeHtml(token.math)}">${html}</span>`;
    } catch (e) {
      return `<code class="math">${escapeHtml(token.math)}</code>`;
    }
  },
};

// 块级识别避免改写代码中的 [toc]；在标题全部渲染后填充目录。
const tocExt = {
  name: 'toc',
  level: 'block',
  start(src) {
    // marked 的 start 输入已去掉首字符，必须看到换行才可确认行首。
    const match = src.match(/\n {0,3}\[toc\][ \t]*(?:\r?\n|$)/i);
    return match ? match.index + 1 : undefined;
  },
  tokenizer(src) {
    const match = src.match(/^ {0,3}\[toc\][ \t]*(?:\r?\n|$)/i);
    if (match) return { type: 'toc', raw: match[0] };
  },
  renderer() {
    return '<nav class="m2a-toc" data-m2a-toc aria-label="目录"></nav>\n';
  },
};

const footnoteRefExt = {
  name: 'footnoteRef',
  level: 'inline',
  start(src) {
    const match = src.match(/@@M2A_FOOTNOTE_REF_[\w-]+@@/);
    return match ? match.index : undefined;
  },
  tokenizer(src) {
    const match = src.match(/^@@M2A_FOOTNOTE_REF_([\w-]+)@@/);
    if (!match) return;
    return { type: 'footnoteRef', raw: match[0], label: match[1] };
  },
  renderer(token) {
    const id = `fn-${token.label}`;
    return `<sup class="footnote-ref" id="fnref-${token.label}"><a href="#${id}">[${escapeHtml(token.label)}]</a></sup>`;
  },
};

const calloutExt = {
  name: 'callout',
  level: 'block',
  start(src) {
    const match = src.match(/^:::\s*(?:note|tip|info|warning|danger|success|important)\b/im);
    return match ? match.index : undefined;
  },
  tokenizer(src) {
    const match = src.match(/^:::\s*(note|tip|info|warning|danger|success|important)\s*\n([\s\S]*?)\n:::[ \t]*(?:\n|$)/i);
    if (!match) return;
    return { type: 'callout', raw: match[0], kind: match[1].toLowerCase(), text: match[2] };
  },
  renderer(token) {
    const labels = { note: '注意', tip: '提示', info: '信息', warning: '警告', danger: '危险', success: '成功', important: '重要' };
    return `<aside class="callout callout-${token.kind}" data-callout="${token.kind}"><strong>${labels[token.kind] || token.kind}</strong><div>${markedInstance.parse(token.text)}</div></aside>\n`;
  },
};

const mermaidExt = {
  name: 'mermaid',
  level: 'block',
  start(src) {
    const match = src.match(/^```mermaid[ \t]*$/im);
    return match ? match.index : undefined;
  },
  tokenizer(src) {
    const match = src.match(/^```mermaid[ \t]*\n([\s\S]*?)\n```[ \t]*(?:\n|$)/i);
    if (!match) return;
    return { type: 'mermaid', raw: match[0], source: match[1].trim() };
  },
  renderer(token) {
    return `<div class="mermaid-diagram" data-mermaid-source="${escapeHtml(token.source)}"></div>\n`;
  },
};

// ─────────────────────────────────────────────
//  创建 marked 实例（不污染全局）
// ─────────────────────────────────────────────

const markedInstance = new Marked();

markedInstance.use({
  gfm: true,
  breaks: false,
  extensions: [blockMathExt, inlineMathExt, tocExt, footnoteRefExt, calloutExt, mermaidExt],
  renderer: {
    code(code, infostring) {
      const info = String(infostring || '');
      const language = info.trim().split(/\s+/)[0] || '';
      return `<pre><code class="language-${escapeHtml(language)}" data-code-info="${escapeHtml(info)}">${escapeHtml(code)}</code></pre>\n`;
    },
    // 任务列表（GFM task list）：移除 disabled，使复选框可交互
    listitem(text, task, checked) {
      if (task) {
        // marked 会在 text 里自动插入 <input disabled ...>，先剥离它
        const cleanText = text.replace(/<input\b[^>]*>/i, '').trim();
        return `<li class="task-list-item"><input type="checkbox" class="task-checkbox"${checked ? ' checked' : ''}> ${cleanText}</li>\n`;
      }
      return `<li>${text}</li>\n`;
    },
    // 图片渲染：支持 caption（alt 文本作为说明文字）
    image(href, title, text) {
      const alt = text || '';
      const attrs = parseImageAttributes(title);
      const titleText = String(title || '').replace(/\b(?:width|align)\s*=\s*(?:[0-9.]+%?|[0-9.]+px|left|center|right)\b/gi, '').trim();
      const titleAttr = titleText ? ` title="${escapeHtml(titleText)}"` : '';
      const imgStyle =
        `max-width:100%;display:block;margin:${attrs.align === 'left' ? '0 auto 0 0' : attrs.align === 'right' ? '0 0 0 auto' : '0 auto'};` +
        (attrs.width ? `width:${escapeHtml(attrs.width)};` : '');
      const img = `<img src="${escapeHtml(href)}" alt="${escapeHtml(alt)}"${titleAttr} style="${imgStyle}">`;

      const captionStyle =
        'display:block;text-align:center;color:#999;font-size:14px;' +
        'margin-top:8px;line-height:1.5;font-style:normal;';
      const figStyle = 'margin:1.5em auto;text-align:center;';

      if (alt) {
        return (
          `<figure style="${figStyle}">` +
          img +
          `<figcaption style="${captionStyle}">${escapeHtml(alt)}</figcaption>` +
          `</figure>\n`
        );
      }
      return `<figure style="${figStyle}">${img}</figure>\n`;
    },
  },
});

function parseImageAttributes(title) {
  const text = String(title || '');
  const width = text.match(/(?:^|\s)width\s*=\s*([0-9.]+%?|[0-9.]+px)(?:\s|$)/i)?.[1] || '';
  const align = text.match(/(?:^|\s)align\s*=\s*(left|center|right)(?:\s|$)/i)?.[1]?.toLowerCase() || 'center';
  return { width, align };
}

function prepareFootnotes(markdown) {
  const definitions = new Map();
  const kept = [];
  const lines = String(markdown).split('\n');
  let inFence = false;
  for (const line of lines) {
    if (/^\s*(```|~~~)/.test(line)) inFence = !inFence;
    const match = !inFence && line.match(/^\[\^([\w-]+)\]:\s*(.*)$/);
    if (match) {
      definitions.set(match[1], match[2]);
    } else {
      kept.push(line);
    }
  }
  return {
    markdown: kept.join('\n').replace(/\[\^([\w-]+)\]/g, '@@M2A_FOOTNOTE_REF_$1@@'),
    definitions,
  };
}

function prepareImageAttributes(markdown) {
  return String(markdown).replace(
    /!\[([^\]]*)\]\(([^)\s]+)(?:\s+"([^"]*)")?\)\{([^}]+)\}/g,
    (_, alt, href, title, attrs) => `![${alt}](${href} "${[title, attrs].filter(Boolean).join(' ')}")`
  );
}

function appendFootnotes($, definitions) {
  if (!definitions.size) return;
  const items = [...definitions.entries()].map(([label, text]) =>
    `<li id="fn-${escapeHtml(label)}"><p>${markedInstance.parse(text).trim()} <a class="footnote-backref" href="#fnref-${escapeHtml(label)}">↩</a></p></li>`
  ).join('');
  $('body').append(`<section class="footnotes"><hr><ol>${items}</ol></section>`);
}

// ─────────────────────────────────────────────
//  图片转 Base64
// ─────────────────────────────────────────────

function convertImagesToBase64($, baseDir) {
  $('img').each((_, elem) => {
    const img = $(elem);
    const src = img.attr('src');
    if (!src || src.startsWith('data:') || /^https?:\/\//.test(src) || src.startsWith('//')) {
      return;
    }
    const imagePath = path.isAbsolute(src)
      ? src
      : path.resolve(baseDir, src);
    try {
      if (!fs.existsSync(imagePath)) return;
      const buf = fs.readFileSync(imagePath);
      const ext = path.extname(imagePath).toLowerCase();
      const mimeMap = {
        '.jpg': 'image/jpeg',
        '.jpeg': 'image/jpeg',
        '.png': 'image/png',
        '.gif': 'image/gif',
        '.webp': 'image/webp',
        '.svg': 'image/svg+xml',
      };
      const mime = mimeMap[ext] || 'image/jpeg';
      img.attr('src', `data:${mime};base64,${buf.toString('base64')}`);
    } catch (_) {
      // 忽略，继续处理
    }
  });
}

/**
 * 下载远程图片并内联为 base64 data URI（用于复制到知乎/微信等拒绝外链的编辑器）。
 * 本地图片在 renderMarkdown 阶段已转 data URI；这里只处理 http(s) 图片。
 * 失败（网络/超时/超限）的图片保留原 URL，不阻塞复制。
 * @param {string} bodyHtml
 * @param {{timeoutMs?:number, maxBytes?:number}} [opts]
 * @returns {Promise<string>}
 */
async function inlineRemoteImages(bodyHtml, opts = {}) {
  const timeoutMs = opts.timeoutMs || 10000;
  const maxBytes = opts.maxBytes || 8 * 1024 * 1024;
  const urls = [...new Set(
    [...bodyHtml.matchAll(/<img[^>]*\ssrc="(https?:\/\/[^"]+)"/gi)].map(m => m[1])
  )];
  if (!urls.length) return bodyHtml;

  const results = {};
  await Promise.all(urls.map(async (url) => {
    try {
      results[url] = await downloadImageToDataUrl(url, timeoutMs, maxBytes);
    } catch (_) { /* 保留原 URL */ }
  }));

  if (!Object.keys(results).length) return bodyHtml;
  return bodyHtml.replace(
    /<img([^>]*)\ssrc="(https?:\/\/[^"]+)"/gi,
    (m, attrs, url) => (results[url] ? `<img${attrs} src="${results[url]}"` : m)
  );
}

/** 下载单个图片并转 data URL（http/https，带超时与大小上限） */
function downloadImageToDataUrl(url, timeoutMs, maxBytes) {
  return new Promise((resolve, reject) => {
    const http = require('http');
    const https = require('https');
    const client = url.startsWith('https:') ? https : http;
    const chunks = [];
    let total = 0;
    let done = false;
    const fail = (e) => { if (!done) { done = true; reject(e); } };
    const req = client.get(url, { timeout: timeoutMs, headers: { 'User-Agent': 'Mozilla/5.0' } }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume();
        // 跟随一次重定向
        const loc = res.headers.location.startsWith('http') ? res.headers.location : new URL(res.headers.location, url).href;
        client.get(loc, { timeout: timeoutMs, headers: { 'User-Agent': 'Mozilla/5.0' } }, (res2) => {
          if (res2.statusCode !== 200) { fail(new Error('HTTP ' + res2.statusCode)); return; }
          res2.on('data', (c) => {
            total += c.length;
            if (total > maxBytes) { fail(new Error('too large')); req.destroy(); return; }
            chunks.push(c);
          });
          res2.on('end', () => resolve(Buffer.concat(chunks)));
          res2.on('error', fail);
        }).on('error', fail);
        return;
      }
      if (res.statusCode !== 200) { fail(new Error('HTTP ' + res.statusCode)); return; }
      res.on('data', (c) => {
        total += c.length;
        if (total > maxBytes) { fail(new Error('too large')); req.destroy(); return; }
        chunks.push(c);
      });
      res.on('end', () => {
        const buf = Buffer.concat(chunks);
        const mime = guessImageMime(buf, url);
        resolve(`data:${mime};base64,${buf.toString('base64')}`);
      });
      res.on('error', fail);
    });
    req.on('error', fail);
    req.on('timeout', () => { req.destroy(); fail(new Error('timeout')); });
  });
}

/** 根据魔数或扩展名猜测图片 MIME */
function guessImageMime(buf, url) {
  if (buf.length > 3 && buf[0] === 0xFF && buf[1] === 0xD8 && buf[2] === 0xFF) return 'image/jpeg';
  if (buf.length > 7 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4E && buf[3] === 0x47) return 'image/png';
  if (buf.length > 5 && buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46) return 'image/gif';
  if (buf.length > 11 && buf[0] === 0x52 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x46 && buf[8] === 0x57 && buf[9] === 0x45 && buf[10] === 0x42 && buf[11] === 0x50) return 'image/webp';
  const ext = (url.split('?')[0].split('.').pop() || '').toLowerCase();
  const mimeMap = { jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif', webp: 'image/webp', svg: 'image/svg+xml' };
  return mimeMap[ext] || 'image/png';
}

// ─────────────────────────────────────────────
//  代码块高亮（macOS 风格）
// ─────────────────────────────────────────────

/**
 * 对 HTML 字符串中的代码块做高亮处理，返回新的 HTML 字符串。
 * 在 juice 之前调用：只注入 CSS 到 <head>，不修改 <pre> DOM，
 * 让 juice 把高亮颜色内联到 span 上。
 *
 * 对于微信场景（forWechat=true）：juice 之后再调用 applyCodeBlocksForWechat，
 * 用正则直接替换 HTML 字符串，完全绕开 cheerio 的二次 escape 问题。
 */
function injectCodeHighlightCss($) {
  if ($('head').length === 0) $('html').prepend('<head></head>');
  $('head').append(`<style>${HL_CSS}</style>`);
  const macStyle = `
    pre.mac-code { font-size:90%;overflow-x:auto;border-radius:8px;padding:0;line-height:1.5;margin:10px 8px;background-color:#f6f8fa;border:1px solid #eaedf0; }
    pre.mac-code code.hljs { display:block;padding:0.5em 1em 1em;overflow-x:auto;text-indent:0;color:inherit;background:none;white-space:pre-wrap;word-break:break-all;margin:0; }
  `;
  $('head').append(`<style>${macStyle}</style>`);
}

const svgDotsHtml =
  `<svg width="52" height="12" viewBox="0 0 52 12" fill="none" xmlns="http://www.w3.org/2000/svg">` +
  `<circle cx="6" cy="6" r="6" fill="#FF5F56"/>` +
  `<circle cx="26" cy="6" r="6" fill="#FFBD2E"/>` +
  `<circle cx="46" cy="6" r="6" fill="#27C93F"/></svg>`;

// highlight.js github 主题的 class → 内联 color 映射。
// 微信复制场景下 juice 已经结束，applyCodeBlocksForWechat 新生成的 hljs span
// 拿不到 CSS 着色，必须在这里手动把颜色内联到 style，否则代码没有高亮。
const HLJS_COLOR_MAP = {
  'hljs-doctag': '#d73a49', 'hljs-keyword': '#d73a49', 'hljs-meta': '#d73a49',
  'hljs-template-tag': '#d73a49', 'hljs-template-variable': '#d73a49',
  'hljs-type': '#d73a49', 'hljs-variable.language_': '#d73a49',
  'hljs-title': '#6f42c1', 'hljs-title.class_': '#6f42c1', 'hljs-title.function_': '#6f42c1',
  'hljs-attr': '#005cc5', 'hljs-attribute': '#005cc5', 'hljs-literal': '#005cc5',
  'hljs-number': '#005cc5', 'hljs-operator': '#005cc5', 'hljs-variable': '#005cc5',
  'hljs-selector-attr': '#005cc5', 'hljs-selector-class': '#005cc5', 'hljs-selector-id': '#005cc5',
  'hljs-regexp': '#032f62', 'hljs-string': '#032f62',
  'hljs-built_in': '#e36209', 'hljs-symbol': '#e36209',
  'hljs-comment': '#6a737d', 'hljs-code': '#6a737d', 'hljs-formula': '#6a737d',
  'hljs-name': '#22863a', 'hljs-quote': '#22863a',
  'hljs-selector-tag': '#22863a', 'hljs-selector-pseudo': '#22863a',
  'hljs-subst': '#24292e',
  'hljs-section': '#005cc5', 'hljs-bullet': '#735c0f',
  'hljs-addition': '#22863a', 'hljs-deletion': '#b31d28',
};

/**
 * 把 hljs 高亮结果里的 <span class="hljs-xxx"> 转成带内联 color 的 span。
 * 处理复合类名（如 "hljs-title function_"）：取首个能命中的颜色。
 */
function inlineHljsColors(highlighted) {
  return highlighted.replace(
    /<span class="([^"]+)">/g,
    (m, classes) => {
      const classList = classes.trim().split(/\s+/);
      // 先试完整复合 key（hljs-title.function_），再退化到单类
      let color = HLJS_COLOR_MAP[classList.join('.')];
      if (!color) {
        for (const c of classList) {
          if (HLJS_COLOR_MAP[c]) { color = HLJS_COLOR_MAP[c]; break; }
        }
      }
      return color ? `<span style="color:${color};">` : `<span>`;
    }
  );
}

/**
 * juice 之后调用（微信专用）。
 * 直接在 HTML 字符串上做正则替换，完全绕开 cheerio DOM 操作，
 * 避免任何二次 escape 问题。
 */
function applyCodeBlocksForWechat(html) {
  // 匹配 <pre>...</pre>，内部可能有 <span class="mac-dots"> 等结构
  // enhanceCodeBlocks 已将代码块转为：
  //   <pre class="mac-code" ...>
  //     <span class="mac-dots" ...>...</span>
  //     <code class="hljs lang" ...>highlighted content</code>
  //   </pre>
  // 所以不能用 \s*<code 来匹配，需要跳过中间的 span
  return html.replace(
    /<pre[^>]*>([\s\S]*?)<\/pre>/g,
    (fullMatch, preContent) => {
      const codeMatch = preContent.match(/<code([^>]*)>([\s\S]*?)<\/code>/);
      if (!codeMatch) return fullMatch;
      const [, codeAttrs, codeContent] = codeMatch;

      // 提取语言
      const langMatch = codeAttrs.match(/class="[^"]*(?:hljs\s+|language-)([\w-]+)/);
      const language = langMatch ? langMatch[1] : 'plaintext';

      // 获取纯文本（反转 hljs 的 HTML 转义，再重新高亮）
      // 注意：&amp; 必须最先处理，否则 &amp;lt; 会在 &lt; → < 之后变成 &lt; 而非 <
      const rawCode = codeContent
        .replace(/<[^>]+>/g, '')          // 去掉所有 HTML 标签（hljs span）
        .replace(/&amp;/g, '&')
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&quot;/g, '"')
        .replace(/&#39;/g, "'")
        .replace(/&nbsp;/g, ' ')
        .replace(/<br\s*\/?>/gi, '\n');

      let highlighted;
      try {
        highlighted = hljs.highlight(rawCode, { language }).value;
      } catch (_) {
        highlighted = hljs.highlightAuto(rawCode).value;
      }

      // juice 已结束，hljs class 拿不到 CSS 着色，手动把颜色内联到 span
      highlighted = inlineHljsColors(highlighted);

      // 把换行转 <br>，空格转 &nbsp;，只操作文本节点（tag 之间）
      highlighted = highlighted.replace(/(<[^>]*>)|([^<]+)/g, (m, tag, txt) => {
        if (tag) return tag;
        return txt.replace(/\r\n|\r|\n/g, '<br>').replace(/ /g, '&nbsp;');
      });

      return (
        `<pre class="mac-code" style="font-size:90%;overflow-x:auto;border-radius:8px;padding:0;line-height:1.5;margin:10px 8px;background-color:#f6f8fa;border:1px solid #eaedf0;">` +
        `<span class="mac-dots" style="display:block;margin:12px 16px 0;">${svgDotsHtml}</span>` +
        `<code class="hljs ${language}" style="display:block;padding:0.5em 1em 1em;overflow-x:auto;text-indent:0;color:inherit;background:none;white-space:pre-wrap;word-break:break-all;margin:0;">${highlighted}</code>` +
        `</pre>`
      );
    }
  );
}

// 预览/非微信场景保留原有 enhanceCodeBlocks（DOM 操作，不会二次 escape）
function enhanceCodeBlocks($) {
  injectCodeHighlightCss($);

  const svgDots =
    `<svg width="52" height="12" viewBox="0 0 52 12" fill="none" xmlns="http://www.w3.org/2000/svg">` +
    `<circle cx="6" cy="6" r="6" fill="#FF5F56"/>` +
    `<circle cx="26" cy="6" r="6" fill="#FFBD2E"/>` +
    `<circle cx="46" cy="6" r="6" fill="#27C93F"/></svg>`;

  $('pre').each((_, elem) => {
    const pre = $(elem);
    if (pre.closest('.mermaid-diagram').length) return;
    const code = pre.find('code');
    if (code.length === 0 || pre.hasClass('mac-code')) return;

    const rawCode = code.text();
    const meta = parseCodeInfo(code.attr('data-code-info') || '');
    let language = 'plaintext';
    const classes = (pre.attr('class') || '') + ' ' + (code.attr('class') || '');
    const langMatch = classes.match(/language-([\w-]+)/);
    if (langMatch && hljs.getLanguage(langMatch[1])) language = langMatch[1];

    let highlighted;
    try { highlighted = hljs.highlight(rawCode, { language }).value; }
    catch (_) { highlighted = hljs.highlightAuto(rawCode).value; }
    if (meta.lineNumbers) {
      highlighted = highlighted.split(/\r?\n/).map((line, index) =>
        `<span class="code-line"><span class="code-line-number">${index + 1}</span>${line || ' '}</span>`
      ).join('\n');
    }

    const header = meta.filename
      ? `<span class="code-filename" style="display:block;padding:8px 16px 0;font-size:12px;color:#666;">${escapeHtml(meta.filename)}</span>`
      : '';
    pre.replaceWith(
      `<pre class="mac-code" data-code-filename="${escapeHtml(meta.filename)}" data-code-line-numbers="${meta.lineNumbers ? 'true' : 'false'}" style="font-size:90%;overflow-x:auto;border-radius:8px;padding:0;line-height:1.5;margin:10px 8px;background-color:#f6f8fa;border:1px solid #eaedf0;">` +
      `<span class="mac-dots" style="display:block;margin:12px 16px 0;">${svgDots}</span>${header}` +
      `<code class="hljs ${language}" style="display:block;padding:0.5em 1em 1em;overflow-x:auto;text-indent:0;color:inherit;background:none;white-space:pre-wrap;word-break:break-all;margin:0;">${highlighted}</code></pre>`
    );
  });
}

function parseCodeInfo(info) {
  const text = String(info || '');
  return {
    filename: text.match(/filename\s*=\s*["']([^"']+)["']/i)?.[1] ||
      text.match(/(?:^|\s)filename=([^\s]+)/i)?.[1] ||
      text.match(/(?:^|\s)file=([^\s]+)/i)?.[1] || '',
    lineNumbers: /\b(?:line-numbers|linenos|numbers)\b/i.test(text),
  };
}

// ─────────────────────────────────────────────
//  核心渲染函数：Markdown → 文章 body HTML
// ─────────────────────────────────────────────

/**
 * 解析 Markdown 文件，返回文章 body HTML + 元数据。
 * @param {string} mdFilePath 绝对路径
 * @returns {{ bodyHtml: string, title: string, rawMarkdown: string }}
 */
function renderMarkdown(mdFilePath) {
  const fullPath = path.isAbsolute(mdFilePath)
    ? mdFilePath
    : path.join(process.cwd(), mdFilePath);

  if (!fs.existsSync(fullPath)) {
    throw new Error(`Markdown 文件不存在: ${fullPath}`);
  }

  const raw = fs.readFileSync(fullPath, 'utf8');
  const { content: mdContent, data: frontmatter } = matter(raw);

  // 提取 front matter 偏移量（matter 解析后 content 是去掉 fm 的部分，
  // 需要知道 fm 占了多少行，才能把 mdContent 的行号映射回 raw 的行号）
  const rawLines = raw.split('\n');
  let fmLineOffset = 0;
  if (rawLines[0] && rawLines[0].trim() === '---') {
    for (let i = 1; i < rawLines.length; i++) {
      if (rawLines[i].trim() === '---' || rawLines[i].trim() === '...') {
        fmLineOffset = i + 1; // fm 结束行之后
        break;
      }
    }
  }

  // 从 mdContent 里提取所有标题及其行号（相对于 mdContent 的行号）
  // 之后加上 fmLineOffset 就是 raw 里的真实行号
  const headingLineMap = new Map(); // "level:text" → rawLineNumber
  const mdLines = mdContent.split('\n');
  for (let i = 0; i < mdLines.length; i++) {
    const m = mdLines[i].match(/^(#{1,6})\s+(.+)/);
    if (m) {
      const level = m[1].length;
      const text = m[2].trim();
      const key = `${level}:${text}`;
      if (!headingLineMap.has(key)) {
        headingLineMap.set(key, fmLineOffset + i);
      }
    }
  }

  // Markdown → HTML
  const prepared = prepareFootnotes(prepareImageAttributes(mdContent));
  const parsedHtml = markedInstance.parse(prepared.markdown);

  // cheerio 处理
  const $ = cheerio.load(parsedHtml, { decodeEntities: false });
  const baseDir = path.dirname(fullPath);

  convertImagesToBase64($, baseDir);
  enhanceCodeBlocks($);
  appendFootnotes($, prepared.definitions);
  $('.mermaid-diagram').each((_, elem) => {
    const source = $(elem).attr('data-mermaid-source');
    if (source) $(elem).html(renderMermaidSource(source));
  });

  // 宽表格保护：把每个 <table> 包进可横向滚动的容器，
  // 避免宽表格把整个预览/导出页面撑宽（正文 100 宽、表格 200 宽时不再需要缩放看全表）
  $('table').each((_, el) => {
    $(el).wrap(
      '<div class="table-wrapper" style="overflow-x:auto;-webkit-overflow-scrolling:touch;"></div>'
    );
  });

  // 标题共享同一锚点空间，保留中文并处理重复文本及后缀碰撞。
  const headings = [];
  const usedIds = new Set($('[id]').not('h1,h2,h3,h4,h5,h6').map((_, el) => $(el).attr('id')).get());
  const reservedIds = new Set($('h1[id],h2[id],h3[id],h4[id],h5[id],h6[id]').map((_, el) => $(el).attr('id')).get());
  // 给每个标题注入 data-source-line，供双向同步使用
  $('h1,h2,h3,h4,h5,h6').each((_, el) => {
    const tag = el.tagName.toLowerCase();
    const level = parseInt(tag.slice(1), 10);
    const text = $(el).text().trim();
    const existingId = $(el).attr('id');
    const base = existingId || text.toLowerCase().replace(/[^\p{L}\p{N}_-]+/gu, '-').replace(/^-+|-+$/g, '') || 'heading';
    let id = base;
    let suffix = 1;
    while (usedIds.has(id) || (id !== existingId && reservedIds.has(id))) id = `${base}-${suffix++}`;
    usedIds.add(id);
    $(el).attr('id', id);
    headings.push({ id, text, level });
    const key = `${level}:${text}`;
    const lineNum = headingLineMap.get(key);
    if (lineNum !== undefined) {
      $(el).attr('data-source-line', lineNum);
    }
  });
  const minLevel = Math.min(...headings.map(heading => heading.level), 6);
  const tocHtml = '<ol>' + headings.map(heading =>
    `<li style="margin-left:${(heading.level - minLevel) * 1.2}em"><a href="#${escapeHtml(encodeURIComponent(heading.id))}">${escapeHtml(heading.text)}</a></li>`
  ).join('') + '</ol>';
  $('nav[data-m2a-toc]').html(tocHtml).removeAttr('data-m2a-toc');

  // 提取 body HTML（去掉 cheerio 自动包裹的 <html><body> 等标签）
  const bodyHtml = $('body').html() || $.html();

  // 从 frontmatter 或第一个 h1 提取标题
  let title = frontmatter.title || '';
  if (!title) {
    const firstH1 = $('h1').first().text();
    title = firstH1 || path.basename(fullPath, '.md');
  }

  return { bodyHtml, title, rawMarkdown: raw };
}

// ─────────────────────────────────────────────
//  构建完整 HTML（供导出/保存用）
// ─────────────────────────────────────────────

/**
 * 将 body HTML 包裹进模板并内联 CSS（for WeChat 粘贴）。
 * @param {string} bodyHtml
 * @param {string} templatePath
 * @returns {string} 完整 HTML
 */
function buildFullHtml(bodyHtml, templatePath) {
  let template = fs.readFileSync(templatePath, 'utf8');
  template = template.replace('{{body}}', bodyHtml);

  const $ = cheerio.load(template, { decodeEntities: false });

  // 公式转内联 SVG（mdnice 格式）：导出的 HTML 在任何浏览器/网页里公式都能显示，
  // 不依赖 KaTeX 字体与 CSS。曾用 KaTeX HTML + 无字体 CSS，公式在外部环境会消失。
  convertMathToSvgDataUri($);

  // 加入 KaTeX CSS（含 base64 内联字体，避免外部字体路径失效）
  $('head').append(`<style>${getKatexCssBase64()}</style>`);

  return juiceWithNbsp($.html());
}

// ─────────────────────────────────────────────
//  高级入口：一步完成转换并写文件
// ─────────────────────────────────────────────

/**
 * @param {string} mdFilePath
 * @param {string} templatePath
 * @param {string} outputPath
 * @returns {string} 输出文件路径
 */
function convertMarkdownToWeChat(mdFilePath, templatePath, outputPath) {
  const { bodyHtml } = renderMarkdown(mdFilePath);
  const finalHtml = buildFullHtml(bodyHtml, templatePath);

  const outputDir = path.dirname(outputPath);
  if (!fs.existsSync(outputDir)) {
    fs.mkdirSync(outputDir, { recursive: true });
  }
  fs.writeFileSync(outputPath, finalHtml, 'utf8');
  return outputPath;
}

// ─────────────────────────────────────────────
//  构建小红书截图用 HTML（供 Playwright 渲染）
// ─────────────────────────────────────────────

/**
 * 生成一个完全独立的 HTML 文件，供 Playwright 截图。
 * - 内嵌 KaTeX CSS（带 base64 字体）
 * - 内嵌 highlight.js CSS
 * - 本地图片转 base64；远程图片保持原 URL（Playwright 可直接加载）
 * - 应用主题 CSS
 * @param {string} bodyHtml - renderMarkdown 返回的 bodyHtml
 * @param {string} baseDir  - MD 文件所在目录（用于解析本地图片路径）
 * @param {object} theme    - THEMES 中的主题对象
 * @returns {string} 完整 HTML 字符串
 */
function buildXhsRenderHtml(bodyHtml, baseDir, theme, options = {}) {
  // 1. KaTeX CSS（带 base64 字体，模块级缓存）
  const katexCss = getKatexCssBase64();

  // 2. highlight.js CSS（模块级缓存）
  const hlCss = HL_MIN_CSS;

  // 3. 本地图片转 base64
  const $ = cheerio.load(bodyHtml, { decodeEntities: false });
  $('img').each((_, el) => {
    const src = $(el).attr('src') || '';
    if (!src || src.startsWith('data:') || /^https?:\/\//.test(src)) return;
    const imgPath = path.isAbsolute(src) ? src : path.join(baseDir, src);
    if (!fs.existsSync(imgPath)) return;
    const ext = path.extname(imgPath).slice(1).toLowerCase();
    const mimeMap = { jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif', webp: 'image/webp', svg: 'image/svg+xml' };
    const mime = mimeMap[ext] || 'image/png';
    const b64 = fs.readFileSync(imgPath).toString('base64');
    $(el).attr('src', `data:${mime};base64,${b64}`);
  });
  const processedBody = $.html();

  // 4. 主题 CSS（wrapperBg 作为背景色）
  const themeCss = theme ? theme.css || '' : '';
  const bgColor  = theme ? (theme.wrapperBg || '#ffffff') : '#ffffff';

  const fontScale = (options.fontScale != null) ? Math.max(40, Math.min(300, Number(options.fontScale))) : 100;
  const zoomRule  = fontScale !== 100 ? `html { zoom: ${fontScale}%; }` : '';

  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <style>
    * { box-sizing: border-box; margin: 0; padding: 0; }
    ${zoomRule}
    html, body {
      background: ${bgColor};
      margin: 0;
      padding: 0;
    }
    .article-wrapper {
      width: 100%;
      padding: 32px 28px;
      background: ${bgColor};
      font-family: system-ui, -apple-system, BlinkMacSystemFont,
        'Helvetica Neue', 'PingFang SC', 'Hiragino Sans GB',
        'Microsoft YaHei UI', 'Microsoft YaHei', Arial, sans-serif;
      font-size: 16px;
      line-height: 1.75;
      color: #3f3f3f;
    }
    /* ── 文章基础样式 ── */
    .article-wrapper p { margin: 1.3em 0; }
    .article-wrapper img { max-width: 100%; display: block; margin: 0 auto; }
    .article-wrapper strong { font-weight: 600; color: rgb(0, 122, 170); }
    .article-wrapper a { color: orange; }
    .article-wrapper h1 { font-size: 140%; color: #de7456; text-align: center; font-weight: normal; margin: 0.8em 0; }
    .article-wrapper h2 { font-size: 120%; font-weight: bold; color: #de7456; text-align: center; line-height: 2; border-bottom: 1px solid #de7456; margin: 1em 0; padding-bottom: 4px; }
    .article-wrapper h3 { font-size: 110%; color: rgb(0, 122, 170); border-left: 3px solid rgb(0, 122, 170); padding-left: 10px; margin: 1em 0; }
    .article-wrapper h4, .article-wrapper h5, .article-wrapper h6 { font-size: 100%; color: #555; margin: 0.8em 0; }
    .article-wrapper blockquote { border-left: 4px solid #ddd; margin: 1em 0; padding: 0.5em 1em; color: #666; background: #fafafa; }
    .article-wrapper table { border-collapse: collapse; width: 100%; margin: 1em 0; }
    .article-wrapper table td, .article-wrapper table th { border: 1px solid #999; padding: 8px; }
    .article-wrapper table th { background: #f2f2f2; font-weight: bold; text-align: center; }
    .article-wrapper ul, .article-wrapper ol { padding-left: 1.5em; }
    .article-wrapper li { margin: 0.3em 0; }
    .article-wrapper figure { margin: 1.5em auto; text-align: center; }
    .article-wrapper figcaption { text-align: center; color: #999; font-size: 14px; margin-top: 8px; }
    .article-wrapper code:not([class]) { background: #f0f0f0; padding: 2px 6px; border-radius: 3px; font-family: monospace; font-size: 14px; }
    .article-wrapper pre.mac-code { border-radius: 8px; background: #f6f8fa; border: 1px solid #eaedf0; overflow-x: auto; margin: 10px 0; }
    .article-wrapper pre.mac-code code.hljs { padding: 10px 16px; display: block; }
    .article-wrapper .math-block { text-align: center; overflow-x: auto; margin: 1.2em 0; }
    .article-wrapper .math-inline { display: inline; }
    ${themeCss}
  </style>
  <style>${katexCss}</style>
  <style>${hlCss}</style>
</head>
<body>
  <div class="article-wrapper">${processedBody}</div>
</body>
</html>`;
}

/**
 * 生成适合小红书 3:4 图片阅读的大字体版本。
 * 保留 Markdown 的内容结构，但使用独立排版，避免桌面网页字号在手机上过小。
 */
// ── 主题色提取（供 adaptive 主题自适应） ───────────────────────
const THEME_ACCENT_MAP = {
  wechat:'#de7456', claude:'#d97706', macos:'#0071e3', dark:'#89b4fa',
  zhihu:'#0f6fec', monochrome:'#111111', spring:'#e86f8c', academic:'#1a1a1a',
  xhs:'#ff2442', notion:'#0f7b6c', 'claude-pro':'#c2410c', medium:'#1a1a1a',
  ryf:'#0079c1', 'clean-blue':'#3182ce',
};
function hexToRgba(hex, alpha){
  let h=String(hex).replace('#','').trim();
  if(h.length===3) h=h.split('').map(c=>c+c).join('');
  if(h.length!==6) return hex;
  const r=parseInt(h.slice(0,2),16), g=parseInt(h.slice(2,4),16), b=parseInt(h.slice(4,6),16);
  return `rgba(${r},${g},${b},${alpha})`;
}
function getThemeAccent(theme){
  if(!theme) return '#ff2442';
  if(THEME_ACCENT_MAP[theme.id]) return THEME_ACCENT_MAP[theme.id];
  // fallback: 从 css 里抓第一个 strong/a 颜色
  const m = String(theme.css||'').match(/strong\s*\{[^}]*color\s*:\s*(#[0-9a-fA-F]{3,6}|rgb\([^)]+\))/i);
  if(m) {
    const c=m[1];
    if(c.startsWith('#')) return c;
    const rgb=c.match(/\d+/g);
    if(rgb&&rgb.length>=3) return '#'+rgb.slice(0,3).map(n=>{const h=parseInt(n).toString(16).padStart(2,'0');return h;}).join('');
  }
  return '#ff2442';
}

function buildXhsAdaptiveRenderHtml(bodyHtml, baseDir, theme, options = {}) {
  const katexCss = getKatexCssBase64();
  const $ = cheerio.load(bodyHtml, { decodeEntities: false });
  $('img').each((_, el) => {
    const src = $(el).attr('src') || '';
    if (!src || src.startsWith('data:') || /^https?:\/\//.test(src)) return;
    const imgPath = path.isAbsolute(src) ? src : path.join(baseDir, src);
    if (!fs.existsSync(imgPath)) return;
    const ext = path.extname(imgPath).slice(1).toLowerCase();
    const mimeMap = { jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif', webp: 'image/webp', svg: 'image/svg+xml' };
    const mime = mimeMap[ext] || 'image/png';
    $(el).attr('src', `data:${mime};base64,${fs.readFileSync(imgPath).toString('base64')}`);
  });
  const bgColor = theme ? (theme.wrapperBg || '#ffffff') : '#ffffff';

  // 主题自适应：默认跟随主题色；options.useThemeAccent===false 时强制小红书红
  const useThemeAccent = options.useThemeAccent !== false;
  const accent = useThemeAccent ? getThemeAccent(theme) : '#ff2442';
  const accentLight = hexToRgba(accent, 0.10); // h1 背景
  const accentBg = hexToRgba(accent, 0.07);    // h2/blockquote 背景
  const accentBorder = hexToRgba(accent, 0.28); // 边框
  const accentBorderLight = hexToRgba(accent, 0.18);

  // 按字体大小等比例缩放所有像素尺寸，默认 36px（比旧版 40px 密度更高）
  const fontSize = Math.max(20, Math.min(60, options.fontSize || 36));
  const sc = fontSize / 40;
  const r = (n) => Math.round(n * sc);

  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <style>
    :root { --xhs-accent: ${accent}; --xhs-accent-light: ${accentLight}; --xhs-accent-bg: ${accentBg}; --xhs-border: ${accentBorder}; --xhs-border-light: ${accentBorderLight}; }
    * { box-sizing: border-box; margin: 0; padding: 0; }
    html, body { background: ${bgColor}; margin: 0; padding: 0; }
    .article-wrapper {
      width: 100%; padding: ${r(56)}px ${r(44)}px; background: ${bgColor}; color: #1a1a1a;
      font-family: 'PingFang SC', 'Hiragino Sans GB', 'Microsoft YaHei UI',
        'Microsoft YaHei', system-ui, -apple-system, sans-serif;
      font-size: ${fontSize}px; line-height: 1.78; -webkit-font-smoothing: antialiased;
    }
    .article-wrapper p { margin: 1.1em 0; }
    .article-wrapper img { max-width: 100%; display: block; margin: 1.4em auto; border-radius: ${r(16)}px; }
    .article-wrapper strong { font-weight: 700; color: var(--xhs-accent); }
    .article-wrapper em { color: #444; }
    .article-wrapper a { color: var(--xhs-accent); text-decoration: none; }
    .article-wrapper h1 {
      margin: .2em 0 1.2em; padding: ${r(28)}px ${r(32)}px; border-radius: ${r(20)}px;
      background: var(--xhs-accent-light); color: #1a1a1a; text-align: center;
      font-size: ${r(56)}px; font-weight: 800; line-height: 1.35;
    }
    .article-wrapper h2 {
      margin: 1.6em 0 .8em; padding: ${r(18)}px ${r(24)}px ${r(18)}px ${r(28)}px;
      border-left: ${r(8)}px solid var(--xhs-accent); border-radius: 0 ${r(14)}px ${r(14)}px 0;
      background: var(--xhs-accent-bg); color: #1a1a1a; font-size: ${r(48)}px; line-height: 1.4;
    }
    .article-wrapper h3 {
      margin: 1.4em 0 .6em; padding-left: ${r(20)}px; border-left: ${r(6)}px solid var(--xhs-border);
      color: var(--xhs-accent); font-size: ${r(42)}px; line-height: 1.45;
    }
    .article-wrapper h4, .article-wrapper h5, .article-wrapper h6 {
      margin: 1.2em 0 .5em; color: #333; font-size: ${r(38)}px;
    }
    .article-wrapper blockquote {
      margin: 1.4em 0; padding: ${r(28)}px ${r(32)}px; border: 2px solid var(--xhs-border);
      border-radius: ${r(16)}px; background: var(--xhs-accent-bg); color: #555;
    }
    .article-wrapper blockquote p { margin: 0; }
    .article-wrapper table { width: 100%; margin: 1.4em 0; border-collapse: collapse; font-size: ${r(34)}px; }
    .article-wrapper td, .article-wrapper th { padding: ${r(16)}px ${r(20)}px; border: 2px solid var(--xhs-border); }
    .article-wrapper th { background: var(--xhs-accent-light); color: #1a1a1a; font-weight: 700; }
    .article-wrapper ul, .article-wrapper ol { padding-left: 1.4em; }
    .article-wrapper li { margin: .55em 0; }
    .article-wrapper figure { margin: 1.6em auto; text-align: center; }
    .article-wrapper figcaption { margin-top: ${r(12)}px; color: #999; font-size: ${r(30)}px; text-align: center; }
    .article-wrapper code:not([class]) {
      padding: ${r(4)}px ${r(12)}px; border: 1px solid var(--xhs-border); border-radius: ${r(8)}px;
      background: var(--xhs-accent-bg); color: var(--xhs-accent); font-size: ${r(34)}px;
    }
    .article-wrapper pre.mac-code {
      margin: 1.2em 0; overflow-x: auto; border: none; border-radius: ${r(16)}px; background: #1e1e2e;
    }
    .article-wrapper pre.mac-code code.hljs { display: block; padding: ${r(28)}px ${r(32)}px; font-size: ${r(30)}px; line-height: 1.65; }
    .article-wrapper hr { height: ${r(4)}px; margin: 2em 0; border: none; background: var(--xhs-border); }
    .article-wrapper .math-block { margin: 1.4em 0; padding: ${r(12)}px 0; overflow-x: auto; text-align: center; }
    .article-wrapper .math-inline { display: inline; }
    .article-wrapper .katex { font-size: 1.35em; }
    .article-wrapper .math-block .katex-display { font-size: 1.45em; margin: .4em 0; }
  </style>
  <style>${katexCss}</style>
  <style>${HL_MIN_CSS}</style>
</head>
<body><div class="article-wrapper">${$.html()}</div></body>
</html>`;
}

function buildXhsRenderHtmlByMode(bodyHtml, baseDir, theme, mode = 'classic', options = {}) {
  return mode === 'adaptive'
    ? buildXhsAdaptiveRenderHtml(bodyHtml, baseDir, theme, options)
    : buildXhsRenderHtml(bodyHtml, baseDir, theme, options);
}

// ─────────────────────────────────────────────
//  MathJax SVG 渲染（微信复制专用，纯路径无字体依赖）
// ─────────────────────────────────────────────

let _mjxState = null;

function getMjxState() {
  if (_mjxState) return _mjxState;
  const { mathjax }         = require('mathjax-full/js/mathjax.js');
  const { TeX }             = require('mathjax-full/js/input/tex.js');
  const { SVG }             = require('mathjax-full/js/output/svg.js');
  const { liteAdaptor }     = require('mathjax-full/js/adaptors/liteAdaptor.js');
  const { RegisterHTMLHandler } = require('mathjax-full/js/handlers/html.js');
  const { AllPackages }     = require('mathjax-full/js/input/tex/AllPackages.js');
  const { BoldsymbolConfiguration } = require('mathjax-full/js/input/tex/boldsymbol/BoldsymbolConfiguration.js');

  // AllPackages 不含 boldsymbol 宏包：\boldsymbol/\pmb 可用，但 \bm 会被当作
  // 未知命令，导致公式里出现红色 "bm" 文字。手动补上宏包 + \bm 宏。
  // 注意：macros 里 '\\boldsymbol' 是无参数宏（\bm 展开为 \boldsymbol），
  // 不能写成 ['boldsymbol', 1]——那会把 'boldsymbol' 当字面文字渲染成斜体 "boldsymbol"。
  const packages = AllPackages.concat(['boldsymbol']);

  const adaptor = liteAdaptor();
  RegisterHTMLHandler(adaptor);

  _mjxState = {
    adaptor,
    doc: mathjax.document('', {
      InputJax: new TeX({
        packages,
        macros: { bm: '\\boldsymbol' },
      }),
      OutputJax: new SVG({ fontCache: 'none' }),
    }),
  };
  return _mjxState;
}

function mathToSvg(latex, displayMode) {
  const { doc, adaptor } = getMjxState();
  const node = doc.convert(latex, { display: displayMode, em: 16, ex: 8, containerWidth: 600 });
  const outerHtml = adaptor.outerHTML(node);
  // 提取 <svg>...</svg>（去掉 mjx-container 包装），保证 data URI 是合法 SVG 文档
  const svgMatch = outerHtml.match(/<svg[\s\S]*<\/svg>/);
  if (!svgMatch) throw new Error('MathJax 未能生成 SVG');
  return svgMatch[0];
}

// ─────────────────────────────────────────────
//  微信复制专用 HTML（公式转 SVG，其余内联 CSS）
// ─────────────────────────────────────────────

/**
 * 清除图片/figure 标签前后连续的多余空段落，每侧最多保留一个。
 * 解决复制到微信公众号/知乎后图片上下有多个空行的问题。
 */
function trimImageBlankParagraphs(html) {
  // 需求：图片（含 figure）上下不要有空行，尤其是移动端阅读时。
  // 原实现只压缩"连续多个"空段落，单个 <p></p>（markdown 空行渲染结果）会残留，
  // 导致粘贴到微信/知乎后图片上下仍有多余空行。
  // 这里改为：图片/figure 前或后的空段落一律删除（一个不留）。
  let result = html.replace(
    /(?:<p[^>]*>(?:&nbsp;|\s|<br\s*\/?>)*<\/p>\s*)+(?=\s*<(?:figure|img))/gi,
    ''
  );
  result = result.replace(
    /(?<=<\/(?:figure|img[^>]*?)>\s*)(?:\s*<p[^>]*>(?:&nbsp;|\s|<br\s*\/?>)*<\/p>)+/gi,
    ''
  );
  // 裸 <img>（自闭合，无 </img>）：删掉紧跟其后的空段落
  result = result.replace(
    /(?<=<img[^>]*>\s*)(?:\s*<p[^>]*>(?:&nbsp;|\s|<br\s*\/?>)*<\/p>)+/gi,
    ''
  );
  // 兜底：非图片区域的连续空段落压缩为一个（保守，不过度删）
  result = result.replace(
    /(<p[^>]*>(?:&nbsp;|\s|<br\s*\/?>)*<\/p>\s*){3,}/gi,
    '<p><br></p>'
  );
  return result;
}

/**
 * 将 bodyHtml 处理成微信编辑器可直接粘贴的 HTML 片段。
 * 关键：把 KaTeX CSS 通过 juice 内联到每个元素的 style 属性，
 * 这样复制到微信时公式布局不依赖外部样式表。
 * 字体文件转为 base64 data URL，避免路径失效。
 * @param {string} bodyHtml
 * @param {string|null} templatePath
 * @param {{ css?: string, wrapperBg?: string }|null} theme
 * @param {{ customCss?: string }} [options]
 * @returns {string} 适合粘贴的 HTML 片段
 */
function buildWechatCopyHtml(bodyHtml, templatePath, theme, options = {}) {
  // 保留预览使用的选择器，根容器样式也需要随片段一起复制。
  const $ = cheerio.load(
    `<html><head></head><body><div id="wechat-body" class="article-wrapper">${bodyHtml}</div></body></html>`,
    { decodeEntities: false },
  );

  // 0. 公式内联 SVG（mdnice 格式，微信原样保留）
  convertMathToSvgDataUri($);

  // 1. juice 前只注入高亮 CSS（让 juice 把颜色内联到 span），不做 DOM 替换
  //    DOM 替换放到 juice 之后用字符串正则处理，彻底避免 cheerio 二次 escape
  injectCodeHighlightCss($);

  // 2. 注入模板里的 <style>
  if (templatePath && fs.existsSync(templatePath)) {
    const $tmpl = cheerio.load(fs.readFileSync(templatePath, 'utf8'), { decodeEntities: false });
    $tmpl('style').each((_, el) => {
      $('head').append($tmpl.html(el));
    });
  }

  // 2b. 注入主题 CSS
  if (theme && theme.css) {
    $('head').append(`<style>${theme.css}</style>`);
  }

  // 2c. 已应用的自定义 CSS 最后参与层叠；作为文本注入，避免 </style>
  //     被 HTML 解析成标签。CSS 转义仍保留字符串中的原始字符含义。
  if (options && typeof options.customCss === 'string' && options.customCss.trim()) {
    const style = $('<style></style>');
    style.text(options.customCss.replace(/</g, '\\3c '));
    $('head').append(style);
  }

  // 3. juice 内联 CSS
  let finalHtml = juiceWithNbsp($.html());

  // 4. juice 之后用纯字符串正则替换代码块，完全绕开 cheerio 二次 escape
  finalHtml = applyCodeBlocksForWechat(finalHtml);

  // 4b. 清除图片上下多余空段落（最多保留各一个）
  finalHtml = trimImageBlankParagraphs(finalHtml);

  // 5. 返回含根容器的片段，保留背景/内边距等根样式。
  //    不依赖 div 属性或嵌套层数，也不再次解析，避免正文实体被二次 escape。
  const bodyMatch = finalHtml.match(/<body[^>]*>([\s\S]*?)<\/body>/);
  return bodyMatch ? bodyMatch[1] : finalHtml;
}

// ─────────────────────────────────────────────
//  知乎复制专用 HTML（保留 KaTeX HTML，内联 CSS）
// ─────────────────────────────────────────────

/**
 * 将 bodyHtml 处理成知乎编辑器可直接粘贴的 HTML 片段。
 * 公式用知乎自带的公式图片服务渲染（https://www.zhihu.com/equation?tex=...），
 * 图片由知乎 CDN 托管，粘贴时不会被拒绝。
 * @param {string} bodyHtml
 * @param {string|null} templatePath
 * @param {{ css?: string }|null} theme
 * @returns {string}
 */
function buildZhihuCopyHtml(bodyHtml, templatePath, theme) {
  const $ = cheerio.load(
    `<html><head></head><body><div id="zhihu-body">${bodyHtml}</div></body></html>`,
    { decodeEntities: false },
  );

  // 0. 将公式替换为知乎公式图片（使用知乎自家的 eeimg="1" 标记，不依赖 CSS）
  //    inline:  <img eeimg="1" alt="..." src="...">
  //    block :  <img eeimg="1" alt="\\..." src="..."> (alt 以 \\ 开头表示 block)
  $('[data-math]').each((_, elem) => {
    const $el = $(elem);
    const latex = $el.attr('data-math');
    const isDisplay = $el.attr('data-display') === 'true';
    if (isDisplay) {
      const encodedTex = encodeURIComponent(latex);
      const imgUrl = `https://www.zhihu.com/equation?tex=${encodedTex}`;
      // alt 以 \\ 开头是知乎块公式约定
      $el.replaceWith(
        `<p><img eeimg="1" src="${imgUrl}" alt="\\\\${escapeHtml(latex)}"></p>`
      );
    } else {
      const encodedTex = encodeURIComponent(latex);
      const imgUrl = `https://www.zhihu.com/equation?tex=${encodedTex}`;
      // 行内：包在 <span> 中（不是 <p>），不加任何样式，只靠 eeimg 标记
      $el.replaceWith(
        `<img eeimg="1" src="${imgUrl}" alt="${escapeHtml(latex)}">`
      );
    }
  });

  // 1. 注入模板样式
  if (templatePath && fs.existsSync(templatePath)) {
    const $tmpl = cheerio.load(fs.readFileSync(templatePath, 'utf8'), { decodeEntities: false });
    $tmpl('style').each((_, el) => $('head').append($tmpl.html(el)));
  }

  // 2. 注入主题 CSS
  if (theme && theme.css) {
    $('head').append(`<style>${theme.css}</style>`);
  }

  // 3. juice 内联 CSS（SVG 内部不需要 KaTeX CSS，路径已内联到路径数据）
  let finalZhihu = juiceWithNbsp($.html());

  // 4. 清除图片上下多余空段落
  finalZhihu = trimImageBlankParagraphs(finalZhihu);

  const $f = cheerio.load(finalZhihu, { decodeEntities: false });
  return $f('#zhihu-body').html() || $f('body').html() || finalZhihu;
}

// ─────────────────────────────────────────────
//  小红书长文复制 HTML
// ─────────────────────────────────────────────

/**
 * 将 bodyHtml 处理成适合粘贴到小红书长文编辑器的 HTML 片段。
 * - 使用简洁、移动端友好的内联样式
 * - 图片保持 data URI（已由 renderMarkdown 转换好）
 * - 公式用 SVG data URI 嵌入（同微信）
 * @param {string} bodyHtml
 * @param {{ css?: string, wrapperBg?: string }|null} theme
 * @returns {string}
 */
function buildXhsCopyHtml(bodyHtml, theme) {
  const $ = cheerio.load(
    `<html><head></head><body><div id="xhs-body">${bodyHtml}</div></body></html>`,
    { decodeEntities: false },
  );

  // 0. 公式转 SVG data URI（同微信，避免依赖 CSS）
  convertMathToSvgDataUri($);

  // 1. 注入主题 CSS（或默认小红书友好样式）
  const xhsDefaultCss = `
    p, li, td, th {
      color: #2c2c2c; line-height: 1.9em;
      font-family: 'PingFang SC', 'Hiragino Sans GB', 'Microsoft YaHei', system-ui, sans-serif;
      font-size: 17px;
    }
    strong { font-weight: 700; color: #ff2442; }
    h1 { font-size: 1.5em; font-weight: 800; text-align: center; margin: 1em 0; }
    h2 { font-size: 1.2em; font-weight: 700; margin: 1.5em 0 0.6em; border-left: 4px solid #ff2442; padding-left: 12px; }
    h3 { font-size: 1.05em; font-weight: 700; margin: 1.2em 0 0.5em; color: #ff2442; }
    blockquote { border-left: 3px solid #ffb3c1; margin: 1em 0; padding: 0.5em 1em; color: #666; background: #fff8f9; }
    blockquote p { margin: 0; }
    code { background: #fff0f2; padding: 2px 6px; border-radius: 4px; font-size: 14px; color: #cc1f3c; }
    table { border-collapse: collapse; width: 100%; margin: 1em 0; }
    table td, table th { border: 1px solid #ffd6dc; padding: 8px 12px; }
    table th { background: #ffe4e8; font-weight: 700; }
    ul, ol { padding-left: 1.6em; }
    img { max-width: 100%; border-radius: 8px; }
    figure { margin: 1.5em auto; text-align: center; }
    figcaption { display: block; text-align: center; color: #aaa; font-size: 13px; margin-top: 6px; }
    p { margin: 0.9em 0; }
    hr { border: none; border-top: 2px solid #ffd6dc; margin: 2em 0; }
  `;

  const cssToUse = (theme && theme.css) ? theme.css : xhsDefaultCss;
  $('head').append(`<style>${cssToUse}</style>`);

  // 2. juice 内联 CSS
  const final = juiceWithNbsp($.html());

  const $f = cheerio.load(final, { decodeEntities: false });
  return $f('#xhs-body').html() || $f('body').html() || final;
}

const { buildPdfRenderHtml, scopeThemeCss } = require('./pdf');

/**
 * 构建与当前预览主题完全一致的 PDF 独立渲染 HTML（自动注入 KaTeX base64 字体与代码高亮 CSS）。
 * @param {string} bodyHtml
 * @param {string} baseDir
 * @param {{ id?: string, name?: string, css?: string, wrapperBg?: string }} theme
 * @param {object} [options]
 * @returns {string}
 */
function buildPdfHtml(bodyHtml, baseDir, theme, options = {}) {
  return buildPdfRenderHtml(bodyHtml, baseDir, theme, {
    katexCss: getKatexCssBase64(),
    hlCss: HL_MIN_CSS,
    ...options,
  });
}

module.exports = {
  renderMarkdown,
  buildFullHtml,
  buildWechatCopyHtml,
  buildZhihuCopyHtml,
  buildXhsCopyHtml,
  convertMarkdownToWeChat,
  buildXhsRenderHtml,
  buildXhsAdaptiveRenderHtml,
  buildXhsRenderHtmlByMode,
  buildPdfHtml,
  scopeThemeCss,
  inlineRemoteImages,
  trimImageBlankParagraphs,
};
