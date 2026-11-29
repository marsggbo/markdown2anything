'use strict';

const assert = require('assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const {
  resolveUserHome,
  expandUserPath,
  canWritePath,
  getRecommendedInstallInfo,
  findChromium,
  launchOptions,
  browserEnv,
  userLibraryDirs,
  missingBrowserMessage,
  browserErrorMessage,
  isBrowserInstallError,
} = require('../lib/browser');
const { ensureBrowserInteractive } = require('../lib/browser-setup');

const tests = [];
function test(name, fn) { tests.push({ name, fn }); }

test('finds chrome-linux64 under XDG_CACHE_HOME before the old chrome-linux path', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'm2a-browser-'));
  const cache = path.join(root, 'ms-playwright');
  const modern = path.join(cache, 'chromium-1217', 'chrome-linux64', 'chrome');
  const legacy = path.join(cache, 'chromium-1000', 'chrome-linux', 'chrome');
  fs.mkdirSync(path.dirname(modern), { recursive: true });
  fs.mkdirSync(path.dirname(legacy), { recursive: true });
  fs.writeFileSync(modern, '');
  fs.writeFileSync(legacy, '');
  const previous = process.env.XDG_CACHE_HOME;
  const previousHome = process.env.HOME;
  const previousExe = process.env.EXE;
  const previousPw = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH;
  const previousM2a = process.env.M2A_BROWSER;
  const previousInstallDir = process.env.M2A_BROWSER_INSTALL_DIR;
  try {
    delete process.env.EXE;
    delete process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH;
    delete process.env.M2A_BROWSER;
    delete process.env.M2A_BROWSER_INSTALL_DIR;
    process.env.XDG_CACHE_HOME = root;
    process.env.HOME = path.join(root, 'unused-home');
    assert.equal(findChromium(), modern);
  } finally {
    if (previous === undefined) delete process.env.XDG_CACHE_HOME;
    else process.env.XDG_CACHE_HOME = previous;
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    if (previousExe === undefined) delete process.env.EXE;
    else process.env.EXE = previousExe;
    if (previousPw === undefined) delete process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH;
    else process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH = previousPw;
    if (previousM2a === undefined) delete process.env.M2A_BROWSER;
    else process.env.M2A_BROWSER = previousM2a;
    if (previousInstallDir === undefined) delete process.env.M2A_BROWSER_INSTALL_DIR;
    else process.env.M2A_BROWSER_INSTALL_DIR = previousInstallDir;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('supports M2A_BROWSER_INSTALL_DIR for both Chromium binary and chrome-libs discovery', () => {
  const customRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'm2a-install-root-'));
  const binRel = process.platform === 'darwin'
    ? ['chromium-1217', 'chrome-mac-arm64', 'Google Chrome for Testing.app', 'Contents', 'MacOS', 'Google Chrome for Testing']
    : process.platform === 'win32'
      ? ['chromium-1217', 'chrome-win64', 'chrome.exe']
      : ['chromium-1217', 'chrome-linux64', 'chrome'];
  const fakeChrome = path.join(customRoot, 'ms-playwright', ...binRel);
  const fakeLib64 = path.join(customRoot, 'chrome-libs', 'usr', 'lib64');
  fs.mkdirSync(path.dirname(fakeChrome), { recursive: true });
  fs.mkdirSync(fakeLib64, { recursive: true });
  fs.writeFileSync(fakeChrome, '');

  const prevInstall = process.env.M2A_BROWSER_INSTALL_DIR;
  const prevM2a = process.env.M2A_BROWSER;
  const prevExe = process.env.EXE;
  try {
    delete process.env.M2A_BROWSER;
    delete process.env.EXE;
    process.env.M2A_BROWSER_INSTALL_DIR = customRoot;
    assert.equal(findChromium(), fakeChrome);
    const env = browserEnv({}, { asNode: true });
    assert.equal(env.ELECTRON_RUN_AS_NODE, '1');
    assert.equal(env.M2A_BROWSER_INSTALL_DIR, customRoot);
    assert.equal(env.PLAYWRIGHT_BROWSERS_PATH, path.join(customRoot, 'ms-playwright'));
    if (process.platform === 'linux') {
      assert.ok(userLibraryDirs().includes(fakeLib64));
      assert.ok((env.LD_LIBRARY_PATH || '').includes(fakeLib64));
    }
  } finally {
    if (prevInstall === undefined) delete process.env.M2A_BROWSER_INSTALL_DIR;
    else process.env.M2A_BROWSER_INSTALL_DIR = prevInstall;
    if (prevM2a === undefined) delete process.env.M2A_BROWSER;
    else process.env.M2A_BROWSER = prevM2a;
    if (prevExe === undefined) delete process.env.EXE;
    else process.env.EXE = prevExe;
    fs.rmSync(customRoot, { recursive: true, force: true });
  }
});

test('resolveUserHome escapes shared /root when .vscode-server symlink points to personal home', () => {
  const fakePersonalHome = fs.mkdtempSync(path.join(os.tmpdir(), 'm2a-userhome-'));
  const fakeStorage = path.join(fakePersonalHome, '.vscode-server', 'data', 'User', 'globalStorage', 'marsggbo.m2a');
  fs.mkdirSync(fakeStorage, { recursive: true });
  const realPersonalHome = fs.realpathSync(fakePersonalHome);

  const prevHome = process.env.HOME;
  const prevUserHome = process.env.M2A_USER_HOME;
  const prevInstallDir = process.env.M2A_BROWSER_INSTALL_DIR;
  try {
    delete process.env.M2A_USER_HOME;
    delete process.env.M2A_BROWSER_INSTALL_DIR;
    process.env.HOME = '/root';
    assert.equal(resolveUserHome(fakeStorage), realPersonalHome);
    const rec = getRecommendedInstallInfo(fakeStorage);
    assert.equal(rec.dir, path.join(realPersonalHome, '.cache', 'markdown2anything'));
    assert.ok(!rec.dir.startsWith('/root/'), 'Must never recommend shared /root when personal home is detected');
  } finally {
    if (prevHome === undefined) delete process.env.HOME;
    else process.env.HOME = prevHome;
    if (prevUserHome === undefined) delete process.env.M2A_USER_HOME;
    else process.env.M2A_USER_HOME = prevUserHome;
    if (prevInstallDir === undefined) delete process.env.M2A_BROWSER_INSTALL_DIR;
    else process.env.M2A_BROWSER_INSTALL_DIR = prevInstallDir;
    fs.rmSync(fakePersonalHome, { recursive: true, force: true });
  }
});

test('expandUserPath and getRecommendedInstallInfo provide writable user-space directory with explanation', () => {
  assert.ok(expandUserPath('~/my-browser').endsWith('my-browser'));
  const storageFallback = fs.mkdtempSync(path.join(os.tmpdir(), 'm2a-storage-'));
  try {
    const rec = getRecommendedInstallInfo(storageFallback);
    assert.ok(rec.dir && path.isAbsolute(rec.dir));
    assert.ok(canWritePath(rec.dir));
    assert.match(rec.reason, /root|缓存|目录/);
  } finally {
    fs.rmSync(storageFallback, { recursive: true, force: true });
  }
});

test('launchOptions add Linux sandbox flags and configured EXE wins', () => {
  const file = path.join(os.tmpdir(), `m2a-chrome-${process.pid}`);
  fs.writeFileSync(file, '');
  const previous = process.env.EXE;
  try {
    process.env.EXE = file;
    const options = launchOptions({ args: ['--disable-web-security'] });
    assert.equal(options.executablePath, path.resolve(file));
    if (process.platform === 'linux') {
      assert.ok(options.args.includes('--no-sandbox'));
      assert.ok(options.args.includes('--disable-dev-shm-usage'));
    }
    assert.ok(options.args.includes('--disable-web-security'));
  } finally {
    if (previous === undefined) delete process.env.EXE;
    else process.env.EXE = previous;
    fs.unlinkSync(file);
  }
});

test('browser errors distinguish sandbox, missing libraries, missing executable and cancellation', () => {
  assert.match(missingBrowserMessage(), /browserPath|npx playwright|自动安装/);
  assert.match(browserErrorMessage({ message: 'No usable sandbox!' }), /沙箱/);
  assert.match(browserErrorMessage({ message: 'error while loading shared libraries: libatk-1.0.so.0' }), /用户目录/);
  assert.equal(isBrowserInstallError(new Error('error while loading shared libraries: libnss3.so')), true);
  assert.equal(isBrowserInstallError(new Error('Executable doesn\'t exist at /foo/chrome')), true);
  assert.equal(isBrowserInstallError(new Error('已取消自动安装浏览器及运行依赖')), false);
});

test('ensureBrowserInteractive prompts with recommended and custom directory options and handles cancel cleanly', async () => {
  let shownTitle = '';
  let shownDetail = '';
  let shownButtons = [];
  const fakeVscode = {
    window: {
      showInformationMessage: async (title, opts, ...buttons) => {
        shownTitle = title;
        shownDetail = opts && opts.detail ? opts.detail : '';
        shownButtons = buttons;
        return undefined; // simulate user cancelling dialog
      },
    },
    workspace: {
      getConfiguration: () => ({ get: () => '', update: async () => {} }),
    },
  };

  await assert.rejects(
    () => ensureBrowserInteractive({
      vscode: fakeVscode,
      featureName: 'PDF 导出',
      forcePrompt: true,
      failureReason: '未找到可用的 Chrome / Chromium',
    }),
    /已取消/
  );
  assert.match(shownTitle, /PDF 导出.*是否需要自动安装/);
  assert.match(shownDetail, /推荐目录（\$HOME\/\.cache）/);
  assert.match(shownDetail, /目录说明/);
  assert.deepEqual(shownButtons, ['自动安装（推荐目录）', '手动指定目录…']);
});

(async () => {
  let failed = 0;
  for (const { name, fn } of tests) {
    try { await fn(); console.log(`PASS ${name}`); }
    catch (error) { failed++; console.error(`FAIL ${name}\n${error.stack}`); }
  }
  console.log(`${tests.length - failed}/${tests.length} browser lookup tests passed`);
  process.exitCode = failed ? 1 : 0;
})();
