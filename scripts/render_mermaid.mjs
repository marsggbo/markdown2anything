import { createRequire } from 'node:module';
import path from 'node:path';
import fs from 'node:fs';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright-core');
const { findChromium, launchOptions } = require('../lib/browser');
let browser;
try {
  const request = JSON.parse(fs.readFileSync(0, 'utf8'));
  const executablePath = request.executablePath || findChromium();
  if (!executablePath) {
    throw new Error('MERMAID_BROWSER_MISSING');
  }
  browser = await chromium.launch(launchOptions({ executablePath, headless: true, timeout: 15000 }));
  const page = await browser.newPage({ viewport: { width: 1200, height: 900 } });
  // User diagrams never fetch network resources or execute embedded HTML.
  await page.route('**/*', route => route.abort());
  await page.setContent('<!doctype html><html><head><meta charset="utf-8"></head><body></body></html>');
  const mermaidPath = path.join(path.dirname(require.resolve('mermaid/package.json')), 'dist', 'mermaid.min.js');
  await page.addScriptTag({ path: mermaidPath });
  const svg = await page.evaluate(async ({ source, id }) => {
    mermaid.initialize({
      startOnLoad: false,
      securityLevel: 'strict',
      theme: 'default',
      flowchart: { htmlLabels: false },
      maxTextSize: 50000,
    });
    const result = await mermaid.render(id, source);
    return result.svg;
  }, request);
  process.stdout.write(JSON.stringify({ svg }));
} catch (error) {
  // Do not forward renderer/browser logs, paths or document contents.
  const message = error?.message === 'MERMAID_BROWSER_MISSING'
    ? 'Mermaid 需要 Chrome / Chromium，请在插件设置中安装或配置浏览器。'
    : 'Mermaid 渲染失败，请检查图表语法与浏览器运行依赖。';
  process.stdout.write(JSON.stringify({ error: message }));
  process.exitCode = 1;
} finally {
  if (browser) await browser.close();
}
