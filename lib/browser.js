'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

function readVsCodeSetting(key) {
  try {
    const vscode = require('vscode');
    const val = vscode.workspace.getConfiguration('markdown2anything').get(key);
    return typeof val === 'string' ? val.trim() : '';
  } catch (_) {
    return '';
  }
}

function readVsCodeTerminalLinuxEnv() {
  try {
    const vscode = require('vscode');
    const envObj = vscode.workspace.getConfiguration('terminal.integrated.env').get('linux');
    return (envObj && typeof envObj === 'object') ? envObj : {};
  } catch (_) {
    return {};
  }
}

/**
 * 解析当前用户的真实个人 HOME 目录：
 * - 普通个人账号下直接取 $HOME（process.env.HOME / os.homedir()）。
 * - 共享 GPU / 跳板服务器场景下，SSH 可能统一映射为 root（HOME=/root），但用户的
 *   .vscode-server 软链或扩展存储实际指向个人目录（例如 /ssd3/hexin24/.vscode-server），
 *   或在 terminal.integrated.env.linux 中配置了个人路径；此时自动识别为个人目录而非公共 /root。
 */
function resolveUserHome(hintPath = '') {
  if (process.env.M2A_USER_HOME && process.env.M2A_USER_HOME.trim()) {
    return path.resolve(process.env.M2A_USER_HOME.trim());
  }

  const rawHome = (process.env.HOME && process.env.HOME.trim())
    ? path.resolve(process.env.HOME.trim())
    : os.homedir();

  if (rawHome !== '/root') {
    return rawHome;
  }

  // rawHome === '/root'：排查是否为多人共享 root 登录但绑定了个人目录的场景
  const termEnv = readVsCodeTerminalLinuxEnv();
  if (typeof termEnv.HOME === 'string' && termEnv.HOME.trim() && path.resolve(termEnv.HOME.trim()) !== '/root') {
    const candidate = path.resolve(termEnv.HOME.trim());
    if (fs.existsSync(candidate)) return candidate;
  }

  const serverDirRe = /^(\/.+?)\/\.(?:vscode-server|vscode-server-insiders|vscode-remote|cursor-server|windsurf-server|antigravity-server)(?:\/|$)/;
  for (const probe of [hintPath, __dirname]) {
    if (!probe || typeof probe !== 'string') continue;
    try {
      const real = fs.realpathSync(probe);
      const m = real.match(serverDirRe);
      if (m && m[1] && m[1] !== '/root' && fs.existsSync(m[1])) {
        return m[1];
      }
    } catch (_) {}
  }

  for (const envKey of ['PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH', 'EXE', 'M2A_BROWSER']) {
    const val = termEnv[envKey] || process.env[envKey];
    if (typeof val === 'string' && val.includes('/.cache/')) {
      const prefix = val.split('/.cache/')[0];
      if (prefix && prefix.startsWith('/') && prefix !== '/root' && fs.existsSync(prefix)) {
        return prefix;
      }
    }
  }

  return rawHome;
}

function expandUserPath(input, hintPath = '') {
  if (typeof input !== 'string') return '';
  const trimmed = input.trim();
  if (!trimmed) return '';
  const home = resolveUserHome(hintPath);
  if (trimmed === '~' || trimmed === '$HOME' || trimmed === '${HOME}') return home;
  if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
    return path.resolve(home, trimmed.slice(2));
  }
  if (trimmed.startsWith('$HOME/')) {
    return path.resolve(home, trimmed.slice(6));
  }
  if (trimmed.startsWith('${HOME}/')) {
    return path.resolve(home, trimmed.slice(8));
  }
  return path.resolve(trimmed);
}

function existingFile(file) {
  const resolved = expandUserPath(file);
  if (!resolved) return '';
  try {
    return fs.existsSync(resolved) && fs.statSync(resolved).isFile() ? resolved : '';
  } catch (_) { return ''; }
}

function existingDir(dir) {
  const resolved = expandUserPath(dir);
  if (!resolved) return '';
  try {
    return fs.existsSync(resolved) && fs.statSync(resolved).isDirectory() ? resolved : '';
  } catch (_) { return ''; }
}

function canWritePath(targetPath) {
  const resolved = expandUserPath(targetPath);
  if (!resolved) return false;
  let cur = resolved;
  while (cur && !fs.existsSync(cur)) {
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  try {
    fs.accessSync(cur, fs.constants.W_OK);
    return true;
  } catch (_) {
    return false;
  }
}

function formatFreeSpace(targetPath) {
  if (typeof fs.statfsSync !== 'function') return '';
  const resolved = expandUserPath(targetPath);
  if (!resolved) return '';
  let cur = resolved;
  while (cur && !fs.existsSync(cur)) {
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  try {
    const stat = fs.statfsSync(cur);
    const bytes = Number(stat.bavail) * Number(stat.bsize);
    if (!Number.isFinite(bytes) || bytes <= 0) return '';
    const gb = bytes / (1024 ** 3);
    if (gb >= 1) return `可用空间约 ${gb.toFixed(1)} GB`;
    const mb = bytes / (1024 ** 2);
    return `可用空间约 ${Math.round(mb)} MB`;
  } catch (_) {
    return '';
  }
}

function configuredInstallRoot(overrideRoot = '', hintPath = '') {
  if (overrideRoot && String(overrideRoot).trim()) {
    return expandUserPath(overrideRoot, hintPath);
  }
  const fromVscode = readVsCodeSetting('browserInstallDir');
  if (fromVscode) return expandUserPath(fromVscode, hintPath);
  if (process.env.M2A_BROWSER_INSTALL_DIR && process.env.M2A_BROWSER_INSTALL_DIR.trim()) {
    return expandUserPath(process.env.M2A_BROWSER_INSTALL_DIR, hintPath);
  }
  return '';
}

function defaultInstallRoot(hintPath = '') {
  const configured = configuredInstallRoot('', hintPath);
  if (configured) return configured;
  const home = resolveUserHome(hintPath);
  const homeCache = path.join(home, '.cache', 'markdown2anything');
  if (canWritePath(homeCache)) return homeCache;
  if (process.env.XDG_CACHE_HOME && process.env.XDG_CACHE_HOME.trim()) {
    const xdgDir = path.join(expandUserPath(process.env.XDG_CACHE_HOME, hintPath), 'markdown2anything');
    if (canWritePath(xdgDir)) return xdgDir;
  }
  return homeCache;
}

function getRecommendedInstallInfo(globalStoragePath = '') {
  const configured = configuredInstallRoot('', globalStoragePath);
  if (configured && canWritePath(configured)) {
    return {
      dir: configured,
      configured: true,
      freeSpace: formatFreeSpace(configured),
      reason: '来自当前手动配置的浏览器与依赖安装目录（markdown2anything.browserInstallDir）',
    };
  }

  const userHome = resolveUserHome(globalStoragePath);
  const rawHome = (process.env.HOME && process.env.HOME.trim()) ? path.resolve(process.env.HOME.trim()) : os.homedir();
  const homeCacheDir = path.join(userHome, '.cache', 'markdown2anything');

  if (canWritePath(homeCacheDir)) {
    const sharedServerNote = (rawHome === '/root' && userHome !== '/root')
      ? `检测到共享服务器环境，已自动避开公共 /root 目录并定位到你的个人目录（${userHome}/.cache/markdown2anything）`
      : `默认使用你的个人 $HOME/.cache 目录（${homeCacheDir}），无需 root 权限、不污染公共或项目目录，插件升级后可直接复用`;
    return {
      dir: homeCacheDir,
      configured: false,
      freeSpace: formatFreeSpace(homeCacheDir),
      reason: sharedServerNote,
    };
  }

  if (process.env.XDG_CACHE_HOME && process.env.XDG_CACHE_HOME.trim()) {
    const xdgDir = path.join(expandUserPath(process.env.XDG_CACHE_HOME, globalStoragePath), 'markdown2anything');
    if (canWritePath(xdgDir)) {
      return {
        dir: xdgDir,
        configured: false,
        freeSpace: formatFreeSpace(xdgDir),
        reason: '遵循系统 XDG_CACHE_HOME 用户缓存目录，无需 root / sudo 权限',
      };
    }
  }

  if (globalStoragePath && canWritePath(globalStoragePath)) {
    const storageDir = path.join(expandUserPath(globalStoragePath, globalStoragePath), 'browser-runtime');
    return {
      dir: storageDir,
      configured: false,
      freeSpace: formatFreeSpace(storageDir),
      reason: '检测到默认 $HOME/.cache 目录不可写，自动切换到当前用户可写的 VS Code 扩展数据目录（无需 root 权限）',
    };
  }

  const uid = typeof process.getuid === 'function' ? process.getuid() : 'user';
  const tmpFallback = path.join(os.tmpdir(), `markdown2anything-${uid}`);
  return {
    dir: tmpFallback,
    configured: false,
    freeSpace: formatFreeSpace(tmpFallback),
    reason: '检测到默认 $HOME/.cache 目录不可写，自动回退到当前用户可写的临时目录',
  };
}

function walk(dir, depth, found) {
  if (found.length || depth < 0) return;
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); }
  catch (_) { return; }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isFile() && /^(chrome|chromium|chrome-headless-shell|msedge|google-chrome)(\.exe)?$/i.test(entry.name)) {
      found.push(full);
      if (found.length) return;
    } else if (entry.isDirectory() && !entry.isSymbolicLink() && depth > 0) {
      walk(full, depth - 1, found);
      if (found.length) return;
    }
  }
}

function playwrightCaches(overrideRoot = '', hintPath = '') {
  const home = resolveUserHome(hintPath);
  const xdg = process.env.XDG_CACHE_HOME ? expandUserPath(process.env.XDG_CACHE_HOME, hintPath) : '';
  const cfgRoot = configuredInstallRoot(overrideRoot, hintPath);
  return [...new Set([
    cfgRoot ? path.join(cfgRoot, 'ms-playwright') : '',
    cfgRoot || '',
    process.env.PLAYWRIGHT_BROWSERS_PATH ? expandUserPath(process.env.PLAYWRIGHT_BROWSERS_PATH, hintPath) : '',
    xdg ? path.join(xdg, 'ms-playwright') : '',
    xdg ? path.join(xdg, 'markdown2anything', 'ms-playwright') : '',
    path.join(home, '.cache', 'markdown2anything', 'ms-playwright'),
    path.join(home, '.cache', 'ms-playwright'),
    process.platform === 'darwin' ? path.join(home, 'Library', 'Caches', 'ms-playwright') : '',
    process.platform === 'win32' && process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'ms-playwright') : '',
  ].filter(Boolean))];
}

function searchPlaywrightCacheDir(cacheDir) {
  const found = [];
  let entries;
  try { entries = fs.readdirSync(cacheDir); }
  catch (_) { return found; }
  const names = entries.filter(name => name.startsWith('chromium') && !name.includes('headless_shell'))
    .concat(entries.filter(name => name.startsWith('chromium_headless_shell')))
    .sort((a, b) => {
      const num = name => Number((name.match(/(\d+)$/) || [])[1] || 0);
      return num(b) - num(a) || b.localeCompare(a);
    });
  const relatives = process.platform === 'darwin' ? [
    ['chrome-mac-arm64', 'Google Chrome for Testing.app', 'Contents', 'MacOS', 'Google Chrome for Testing'],
    ['chrome-mac-x64', 'Google Chrome for Testing.app', 'Contents', 'MacOS', 'Google Chrome for Testing'],
    ['chrome-mac', 'Chromium.app', 'Contents', 'MacOS', 'Chromium'],
    ['chrome-headless-shell-mac-arm64', 'chrome-headless-shell'],
    ['chrome-headless-shell-mac-x64', 'chrome-headless-shell'],
  ] : process.platform === 'win32' ? [
    ['chrome-win64', 'chrome.exe'],
    ['chrome-win', 'chrome.exe'],
    ['chrome-headless-shell-win64', 'chrome-headless-shell.exe'],
  ] : [
    ['chrome-linux64', 'chrome'],
    ['chrome-linux', 'chrome'],
    ['chrome-headless-shell-linux64', 'chrome-headless-shell'],
    ['chrome-headless-shell-linux', 'chrome-headless-shell'],
  ];
  for (const name of names) {
    const root = path.join(cacheDir, name);
    for (const parts of relatives) {
      const file = existingFile(path.join(root, ...parts));
      if (file) { found.push(file); break; }
    }
    if (!found.some(file => file.startsWith(root + path.sep))) walk(root, 4, found);
  }
  return found;
}

function playwrightBrowsers(overrideRoot = '', hintPath = '') {
  const found = [];
  for (const cacheDir of playwrightCaches(overrideRoot, hintPath)) {
    found.push(...searchPlaywrightCacheDir(cacheDir));
  }
  try {
    const bundled = require('playwright-core').chromium.executablePath();
    if (existingFile(bundled)) found.push(bundled);
  } catch (_) { /* playwright-core may be absent in some hosts */ }
  return found;
}

function systemBrowsers() {
  const home = resolveUserHome();
  const files = process.platform === 'darwin' ? [
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
    '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
    '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
    path.join(home, 'Applications/Google Chrome.app/Contents/MacOS/Google Chrome'),
  ] : process.platform === 'win32' ? [
    ...['PROGRAMFILES', 'PROGRAMFILES(X86)', 'LOCALAPPDATA'].flatMap(key => process.env[key] ? [
      path.join(process.env[key], 'Google', 'Chrome', 'Application', 'chrome.exe'),
      path.join(process.env[key], 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    ] : []),
  ] : [
    '/usr/bin/google-chrome', '/usr/bin/google-chrome-stable',
    '/usr/bin/chromium-browser', '/usr/bin/chromium', '/snap/bin/chromium',
    '/usr/bin/microsoft-edge', '/usr/bin/microsoft-edge-stable',
  ];
  return files.map(existingFile).filter(Boolean);
}

function resolveCandidateBrowser(candidate) {
  const file = existingFile(candidate);
  if (file) return file;
  const dir = existingDir(candidate);
  if (!dir) return '';
  const fromPw = searchPlaywrightCacheDir(dir)[0] || searchPlaywrightCacheDir(path.join(dir, 'ms-playwright'))[0];
  if (fromPw) return fromPw;
  const walked = [];
  walk(dir, 4, walked);
  return walked[0] || '';
}

function configuredBrowsers() {
  const termEnv = process.platform === 'linux' ? readVsCodeTerminalLinuxEnv() : {};
  const raw = [
    readVsCodeSetting('browserPath'),
    process.env.M2A_BROWSER,
    process.env.EXE,
    process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH,
    termEnv.M2A_BROWSER,
    termEnv.EXE,
    termEnv.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH,
  ];
  return raw.map(resolveCandidateBrowser).filter(Boolean);
}

function findChromium(opts = {}) {
  const overrideRoot = opts && typeof opts === 'object' ? (opts.installRoot || '') : '';
  const hintPath = opts && typeof opts === 'object' ? (opts.globalStoragePath || '') : '';
  if (overrideRoot) {
    const expanded = expandUserPath(overrideRoot, hintPath);
    const inRoot = searchPlaywrightCacheDir(path.join(expanded, 'ms-playwright'))[0]
      || searchPlaywrightCacheDir(expanded)[0];
    if (inRoot) return inRoot;
  }
  return configuredBrowsers()[0] || playwrightBrowsers(overrideRoot, hintPath)[0] || systemBrowsers()[0] || '';
}

function userLibraryRoot(overrideRoot = '', hintPath = '') {
  const root = overrideRoot ? expandUserPath(overrideRoot, hintPath) : defaultInstallRoot(hintPath);
  return path.join(root, 'chrome-libs');
}

function userLibraryRoots(overrideRoot = '', hintPath = '') {
  const home = resolveUserHome(hintPath);
  const cfgRoot = configuredInstallRoot('', hintPath);
  const ovRoot = overrideRoot ? expandUserPath(overrideRoot, hintPath) : '';
  const roots = [
    ovRoot ? path.join(ovRoot, 'chrome-libs') : '',
    ovRoot ? path.join(ovRoot, 'markdown2anything', 'chrome-libs') : '',
    cfgRoot ? path.join(cfgRoot, 'chrome-libs') : '',
    cfgRoot ? path.join(cfgRoot, 'markdown2anything', 'chrome-libs') : '',
    path.join(home, '.cache', 'markdown2anything', 'chrome-libs'),
  ].filter(Boolean);
  return [...new Set(roots)];
}

function userLibraryDirs(overrideRoot = '', hintPath = '') {
  if (process.platform !== 'linux') return [];
  const subdirs = [
    'usr/lib/x86_64-linux-gnu',
    'lib/x86_64-linux-gnu',
    'usr/lib/aarch64-linux-gnu',
    'lib/aarch64-linux-gnu',
    'usr/lib64',
    'lib64',
    'usr/lib',
    'lib',
  ];
  const dirs = [];
  for (const root of userLibraryRoots(overrideRoot, hintPath)) {
    for (const rel of subdirs) {
      const full = path.join(root, rel);
      if (fs.existsSync(full)) dirs.push(full);
    }
  }
  return [...new Set(dirs)];
}

function browserEnv(baseEnv = process.env, opts = {}) {
  const env = Object.assign({}, baseEnv);
  if (opts.asNode) env.ELECTRON_RUN_AS_NODE = '1';
  const hintPath = opts.globalStoragePath || '';
  const userHome = resolveUserHome(hintPath);
  if (userHome && userHome !== '/root' && env.HOME === '/root') {
    env.M2A_USER_HOME = userHome;
  }
  const installRoot = configuredInstallRoot(opts.installRoot || '', hintPath);
  if (installRoot) {
    env.M2A_BROWSER_INSTALL_DIR = installRoot;
    if (!env.PLAYWRIGHT_BROWSERS_PATH) {
      const candidatePw = path.join(installRoot, 'ms-playwright');
      if (fs.existsSync(candidatePw) || !findChromium({ globalStoragePath: hintPath })) {
        env.PLAYWRIGHT_BROWSERS_PATH = candidatePw;
      }
    }
  }
  const configuredExe = readVsCodeSetting('browserPath');
  if (configuredExe && !env.M2A_BROWSER) {
    env.M2A_BROWSER = expandUserPath(configuredExe, hintPath);
  }
  const libDirs = userLibraryDirs(opts.installRoot || '', hintPath);
  if (libDirs.length) {
    const current = env.LD_LIBRARY_PATH ? env.LD_LIBRARY_PATH.split(':').filter(Boolean) : [];
    env.LD_LIBRARY_PATH = [...new Set([...libDirs, ...current])].join(':');
  }
  return env;
}

function launchOptions(extra = {}) {
  const { installRoot, globalStoragePath, ...rest } = extra;
  const executablePath = rest.executablePath || findChromium({ installRoot, globalStoragePath }) || undefined;
  const args = [...(rest.args || [])];
  if (process.platform === 'linux') {
    for (const flag of ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage']) {
      if (!args.includes(flag)) args.push(flag);
    }
  }
  const options = { ...rest, args };
  if (executablePath) options.executablePath = executablePath;
  const libDirs = userLibraryDirs(installRoot || '', globalStoragePath || '');
  if (libDirs.length) {
    const base = Object.assign({}, process.env, rest.env || {});
    const current = base.LD_LIBRARY_PATH ? base.LD_LIBRARY_PATH.split(':').filter(Boolean) : [];
    options.env = { ...base, LD_LIBRARY_PATH: [...new Set([...libDirs, ...current])].join(':') };
  }
  return options;
}

function missingBrowserMessage() {
  const caches = playwrightCaches().join('、') || 'Playwright 缓存目录';
  return '未找到可用的 Chrome / Chromium。可在弹窗中选择「自动安装」（默认安装到 $HOME/.cache/markdown2anything，免 root），或在预览「⋮ 更多 → ⚙️ 设置」中指定安装目录。已检查：' + caches;
}

function isMissingSharedLibraryError(text = '') {
  return /shared librar|cannot open shared object file|libatk|libnss|libnspr|libgbm|libasound|libcups|libpango|libcairo|libxkbcommon|libdrm|libXcomposite|libXdamage|libXrandr|error while loading/i.test(String(text));
}

function isBrowserInstallError(error) {
  const detail = error && typeof error.message === 'string' ? error.message : String(error || '');
  if (/已取消/.test(detail)) return false;
  return (
    isMissingSharedLibraryError(detail) ||
    /未找到可用的 Chrome|Executable doesn't exist|NEED_INSTALL|browserType\.launch/i.test(detail)
  );
}

function browserErrorMessage(error) {
  const detail = error && typeof error.message === 'string' ? error.message.replace(/\s+/g, ' ').slice(0, 220) : '';
  if (/sandbox|SUID|setuid|No usable sandbox/i.test(detail)) {
    return '浏览器因 Linux 沙箱限制无法启动。插件已自动附加 --no-sandbox；若仍失败，请检查 chromium 依赖库是否齐全。' + (detail ? `（${detail}）` : '');
  }
  if (isMissingSharedLibraryError(detail)) {
    return '浏览器可执行文件已找到，但缺少系统运行依赖库。插件支持免 root 自动将所需依赖安装到用户目录 $HOME/.cache（也可在预览「更多 → 设置」中指定目录）。' + (detail ? `（${detail}）` : '');
  }
  if (!findChromium()) return missingBrowserMessage();
  return '启动 Chrome / Chromium 失败' + (detail ? `：${detail}` : '');
}

module.exports = {
  resolveUserHome,
  expandUserPath,
  canWritePath,
  formatFreeSpace,
  configuredInstallRoot,
  defaultInstallRoot,
  getRecommendedInstallInfo,
  playwrightCaches,
  findChromium,
  launchOptions,
  browserEnv,
  userLibraryRoot,
  userLibraryDirs,
  missingBrowserMessage,
  browserErrorMessage,
  isMissingSharedLibraryError,
  isBrowserInstallError,
};
