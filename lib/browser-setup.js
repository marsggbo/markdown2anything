'use strict';

const { execFile, spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const { promisify } = require('util');
const {
  expandUserPath,
  canWritePath,
  configuredInstallRoot,
  defaultInstallRoot,
  getRecommendedInstallInfo,
  userLibraryRoot,
  browserEnv,
  findChromium,
  launchOptions,
  browserErrorMessage,
  isMissingSharedLibraryError,
} = require('./browser');

const execFileAsync = promisify(execFile);

const DEB_PACKAGES = [
  'libatk1.0-0t64', 'libatk1.0-0', 'libatk-bridge2.0-0t64', 'libatk-bridge2.0-0',
  'libatspi2.0-0t64', 'libatspi2.0-0', 'libcups2t64', 'libcups2', 'libgbm1',
  'libnss3', 'libnspr4', 'libxkbcommon0', 'libxcomposite1', 'libxdamage1',
  'libxfixes3', 'libxrandr2', 'libpango-1.0-0', 'libpangocairo-1.0-0', 'libcairo2',
  'libasound2t64', 'libasound2', 'libxshmfence1', 'libdrm2', 'libxcb1',
  'libx11-6', 'libxext6', 'libxrender1', 'libxi6', 'libxtst6',
  'libglib2.0-0t64', 'libglib2.0-0', 'libdbus-1-3', 'libexpat1',
];

const RPM_PACKAGES = [
  'nss', 'nspr', 'atk', 'at-spi2-atk', 'at-spi2-core', 'cups-libs',
  'libdrm', 'mesa-libgbm', 'alsa-lib', 'pango', 'cairo', 'libxkbcommon',
  'libXcomposite', 'libXdamage', 'libXfixes', 'libXrandr', 'libXtst',
  'libxshmfence', 'libX11', 'libXext', 'libxcb', 'libXrender', 'libXi',
  'glib2', 'dbus-libs', 'expat',
];

function commandExists(cmd) {
  const dirs = (process.env.PATH || '').split(path.delimiter).filter(Boolean);
  for (const dir of dirs) {
    const full = path.join(dir, cmd);
    try {
      if (fs.existsSync(full) && fs.statSync(full).isFile()) return full;
    } catch (_) {}
  }
  return '';
}

function missingLibraries(executablePath, opts = {}) {
  return new Promise(resolve => {
    if (process.platform !== 'linux' || !executablePath || !fs.existsSync(executablePath)) {
      resolve([]);
      return;
    }
    const env = browserEnv(process.env, { installRoot: opts.installRoot || '' });
    execFile('ldd', [executablePath], { timeout: 15000, env }, (error, stdout) => {
      if (error && !stdout) { resolve([]); return; }
      const missing = [...new Set(
        (stdout || '')
          .split('\n')
          .filter(line => /not found/i.test(line))
          .map(line => (line.trim().split(/\s+/)[0] || '').trim())
          .filter(Boolean)
      )];
      resolve(missing);
    });
  });
}

function resolvePlaywrightCli(extensionRoot = '') {
  const candidates = [];
  if (extensionRoot) {
    candidates.push(path.join(extensionRoot, 'node_modules', 'playwright-core', 'cli.js'));
  }
  candidates.push(path.join(__dirname, '..', 'node_modules', 'playwright-core', 'cli.js'));
  try {
    candidates.push(require.resolve('playwright-core/cli.js'));
  } catch (_) {}
  for (const c of candidates) {
    if (c && fs.existsSync(c)) return c;
  }
  throw new Error('未找到内置 playwright-core/cli.js，请确认插件依赖完整');
}

function runPlaywrightInstallOnce({ cliPath, browsersPath, downloadHost = '', onProgress = () => {} }) {
  return new Promise((resolve) => {
    const env = Object.assign({}, process.env, {
      ELECTRON_RUN_AS_NODE: '1',
      PLAYWRIGHT_BROWSERS_PATH: browsersPath,
    });
    if (downloadHost) env.PLAYWRIGHT_DOWNLOAD_HOST = downloadHost;

    const proc = spawn(process.execPath, [cliPath, 'install', 'chromium'], { env });
    let lastError = '';
    const handleChunk = (chunk) => {
      const lines = chunk.toString().split(/[\r\n]+/).map(s => s.trim()).filter(Boolean);
      for (const line of lines) {
        lastError = line;
        onProgress(`📥 ${line}`);
      }
    };
    if (proc.stdout) proc.stdout.on('data', handleChunk);
    if (proc.stderr) proc.stderr.on('data', handleChunk);
    proc.on('close', (code) => resolve({ ok: code === 0, code, lastError }));
    proc.on('error', (err) => resolve({ ok: false, code: -1, lastError: err.message }));
  });
}

async function installPlaywrightChromium({ extensionRoot = '', installRoot = '', onProgress = () => {} } = {}) {
  const targetRoot = installRoot ? expandUserPath(installRoot) : defaultInstallRoot();
  const browsersPath = path.join(targetRoot, 'ms-playwright');
  await fs.promises.mkdir(browsersPath, { recursive: true });

  const cliPath = resolvePlaywrightCli(extensionRoot);
  onProgress(`📥 正在下载 Chromium 渲染引擎到 ${browsersPath}...`);

  let res = await runPlaywrightInstallOnce({ cliPath, browsersPath, onProgress });
  if (!res.ok && !process.env.PLAYWRIGHT_DOWNLOAD_HOST) {
    onProgress('⚠️ 默认下载源连接失败，正在切换国内镜像源重试...');
    res = await runPlaywrightInstallOnce({
      cliPath,
      browsersPath,
      downloadHost: 'https://npmmirror.com/mirrors/playwright',
      onProgress,
    });
  }

  const executablePath = findChromium({ installRoot: targetRoot });
  if (!res.ok || !executablePath) {
    throw new Error(
      `自动下载 Chromium 失败（目录：${browsersPath}）` +
      (res.lastError ? `：${res.lastError}` : '')
    );
  }
  return { executablePath, browsersPath, installRoot: targetRoot };
}

async function extractDebArchive(debFile, destRoot) {
  if (commandExists('dpkg-deb')) {
    await execFileAsync('dpkg-deb', ['-x', debFile, destRoot], { timeout: 30000 });
    return;
  }
  if (commandExists('ar') && commandExists('tar')) {
    const workDir = await fs.promises.mkdtemp(path.join(destRoot, '.deb-tmp-'));
    try {
      await execFileAsync('ar', ['x', debFile], { cwd: workDir, timeout: 30000 });
      const entries = await fs.promises.readdir(workDir);
      const dataTar = entries.find(f => f.startsWith('data.tar'));
      if (!dataTar) throw new Error(`未在 ${path.basename(debFile)} 中找到 data.tar`);
      await execFileAsync('tar', ['-xf', path.join(workDir, dataTar), '-C', destRoot], { timeout: 30000 });
    } finally {
      await fs.promises.rm(workDir, { recursive: true, force: true }).catch(() => {});
    }
    return;
  }
  throw new Error('缺少 dpkg-deb 或 ar/tar，无法解压 .deb 依赖包');
}

async function installDebianLibraries({ root, onProgress }) {
  const debs = path.join(root, 'debs');
  await fs.promises.mkdir(debs, { recursive: true });
  let aptFlags = [];
  let refreshedUserApt = false;

  const ensureUserAptLists = async () => {
    if (refreshedUserApt) return;
    refreshedUserApt = true;
    const listsDir = path.join(root, '.apt-lists');
    const cacheDir = path.join(root, '.apt-cache');
    await fs.promises.mkdir(path.join(listsDir, 'partial'), { recursive: true });
    await fs.promises.mkdir(path.join(cacheDir, 'archives', 'partial'), { recursive: true });
    aptFlags = [
      '-o', `Dir::State::lists=${listsDir}`,
      '-o', `Dir::Cache=${cacheDir}`,
      '-o', 'Debug::NoLocking=1',
    ];
    onProgress('📦 正在用户目录初始化软件源索引（免 root）...');
    try {
      await execFileAsync('apt-get', [...aptFlags, 'update'], { cwd: debs, timeout: 120000 });
    } catch (_) { /* 部分受限源可能报 warning，继续尝试下载 */ }
  };

  let installed = 0;
  for (const name of DEB_PACKAGES) {
    const archive = path.join(debs, `${name}.deb`);
    if (!fs.existsSync(archive)) {
      onProgress(`📦 正在下载依赖包 ${name}...`);
      try {
        await execFileAsync('apt-get', [...aptFlags, 'download', name], { cwd: debs, timeout: 120000 });
      } catch (_) {
        if (!refreshedUserApt && !installed) {
          await ensureUserAptLists();
          try {
            await execFileAsync('apt-get', [...aptFlags, 'download', name], { cwd: debs, timeout: 120000 });
          } catch (__) { continue; }
        } else {
          continue;
        }
      }
      const downloaded = (await fs.promises.readdir(debs)).find(
        file => file.startsWith(name + '_') && file.endsWith('.deb')
      );
      if (downloaded) await fs.promises.rename(path.join(debs, downloaded), archive);
    }
    if (!fs.existsSync(archive)) continue;
    onProgress(`🔧 正在解压运行库 ${name}...`);
    await extractDebArchive(archive, root);
    installed++;
  }

  await fs.promises.rm(debs, { recursive: true, force: true }).catch(() => {});
  await fs.promises.rm(path.join(root, '.apt-lists'), { recursive: true, force: true }).catch(() => {});
  await fs.promises.rm(path.join(root, '.apt-cache'), { recursive: true, force: true }).catch(() => {});
  return installed;
}

async function extractRpmFiles(rpmsDir, destRoot, onProgress) {
  const files = (await fs.promises.readdir(rpmsDir)).filter(f => f.endsWith('.rpm'));
  let count = 0;
  for (const file of files) {
    const rpmPath = path.join(rpmsDir, file);
    onProgress(`🔧 正在解压运行库 ${file.replace(/\.rpm$/, '')}...`);
    await execFileAsync(
      'sh',
      ['-c', 'rpm2cpio "$1" | cpio -idmu --quiet', 'sh', rpmPath],
      { cwd: destRoot, timeout: 60000 }
    );
    await fs.promises.unlink(rpmPath).catch(() => {});
    count++;
  }
  return count;
}

async function downloadRpmsNonRoot({ specs, rpmsDir, dnfCache, rpmArch, onProgress }) {
  if (!specs.length) return;
  if (commandExists('dnf')) {
    onProgress(`📦 正在从系统仓库下载依赖包（共 ${specs.length} 项，免 root）...`);
    await execFileAsync(
      'dnf',
      [
        'download', '-y', '-q', '--skip-broken',
        `--setopt=cachedir=${dnfCache}`,
        `--destdir=${rpmsDir}`,
        `--arch=${rpmArch},noarch`,
        ...specs,
      ],
      { cwd: rpmsDir, timeout: 240000 }
    );
    return;
  }
  if (commandExists('yumdownloader')) {
    onProgress(`📦 正在通过 yumdownloader 下载依赖包（共 ${specs.length} 项，免 root）...`);
    await execFileAsync(
      'yumdownloader',
      [
        '-y', '-q',
        `--setopt=cachedir=${dnfCache}`,
        `--destdir=${rpmsDir}`,
        `--archlist=${rpmArch},noarch`,
        ...specs,
      ],
      { cwd: rpmsDir, timeout: 240000 }
    );
    return;
  }
  throw new Error('未找到 dnf 或 yumdownloader');
}

async function installRpmLibraries({ root, installRoot, executablePath, extraSonames = [], onProgress }) {
  if (!commandExists('rpm2cpio') || !commandExists('cpio')) {
    throw new Error('缺少 rpm2cpio 或 cpio，无法在用户目录解压 RPM 系统依赖包');
  }
  const rpmsDir = path.join(root, 'rpms');
  const dnfCache = path.join(root, '.dnf-cache');
  await fs.promises.mkdir(rpmsDir, { recursive: true });
  await fs.promises.mkdir(dnfCache, { recursive: true });

  const rpmArch = process.arch === 'arm64' ? 'aarch64' : 'x86_64';
  const toProvide = so => `${so}()(64bit)`;
  let totalInstalled = 0;

  try {
    const initialMissing = executablePath
      ? await missingLibraries(executablePath, { installRoot })
      : [];
    const firstSpecs = [...new Set([
      ...RPM_PACKAGES,
      ...initialMissing.map(toProvide),
      ...extraSonames.map(toProvide),
    ])];

    await downloadRpmsNonRoot({ specs: firstSpecs, rpmsDir, dnfCache, rpmArch, onProgress });
    totalInstalled += await extractRpmFiles(rpmsDir, root, onProgress);

    // 递归补齐二层/三层传递依赖（ldd 在首轮运行库就位后才能看到下层缺失的 .so）
    if (executablePath) {
      for (let round = 0; round < 3; round++) {
        const stillMissing = await missingLibraries(executablePath, { installRoot });
        if (!stillMissing.length) break;
        onProgress(`📦 正在补齐传递依赖库：${stillMissing.slice(0, 4).join('、')}...`);
        try {
          await downloadRpmsNonRoot({
            specs: stillMissing.map(toProvide),
            rpmsDir,
            dnfCache,
            rpmArch,
            onProgress,
          });
        } catch (_) { break; }
        const added = await extractRpmFiles(rpmsDir, root, onProgress);
        totalInstalled += added;
        if (!added) break;
      }
    }
  } finally {
    await fs.promises.rm(rpmsDir, { recursive: true, force: true }).catch(() => {});
    await fs.promises.rm(dnfCache, { recursive: true, force: true }).catch(() => {});
  }

  return totalInstalled;
}

async function installUserLibraries(onProgressOrOpts = () => {}, maybeOpts = {}) {
  let onProgress = () => {};
  let opts = {};
  if (typeof onProgressOrOpts === 'function') {
    onProgress = onProgressOrOpts;
    opts = maybeOpts || {};
  } else if (onProgressOrOpts && typeof onProgressOrOpts === 'object') {
    opts = onProgressOrOpts;
    if (typeof opts.onProgress === 'function') onProgress = opts.onProgress;
  }

  if (process.platform !== 'linux') return { installed: 0, root: '' };

  const installRoot = opts.installRoot ? expandUserPath(opts.installRoot) : defaultInstallRoot();
  const root = userLibraryRoot(installRoot);
  await fs.promises.mkdir(root, { recursive: true });

  let installed = 0;
  if (commandExists('apt-get')) {
    installed = await installDebianLibraries({ root, onProgress });
  } else if (commandExists('dnf') || commandExists('yumdownloader')) {
    installed = await installRpmLibraries({
      root,
      installRoot,
      executablePath: opts.executablePath || findChromium({ installRoot }),
      extraSonames: opts.extraSonames || [],
      onProgress,
    });
  } else {
    throw new Error('当前 Linux 系统未检测到 apt-get / dnf / yumdownloader，无法自动下载运行依赖库，请手动指定已安装好的浏览器目录。');
  }

  if (!installed) {
    throw new Error('未能从系统软件源下载任何 Chromium 运行库，请检查服务器网络或软件源配置。');
  }
  return { installed, root };
}

async function verifyBrowserLaunch(executablePath, opts = {}) {
  try {
    const { chromium } = require('playwright-core');
    const browser = await chromium.launch(launchOptions({
      executablePath,
      headless: true,
      installRoot: opts.installRoot || '',
    }));
    try {
      const page = await browser.newPage();
      await page.setContent('<!doctype html><html><body>ok</body></html>');
    } finally {
      await browser.close().catch(() => {});
    }
    return { ok: true, missingSoname: '' };
  } catch (error) {
    const msg = error && error.message ? error.message : String(error);
    const sonameMatch = msg.match(/([a-zA-Z0-9_+.-]+\.so(?:\.\d+)*):\s*cannot open shared object file/i);
    return {
      ok: false,
      error,
      missingSoname: sonameMatch ? sonameMatch[1] : '',
    };
  }
}

let activeInteractivePromise = null;

async function pickCustomInstallDir(vscode, recommendedDir) {
  const method = await vscode.window.showQuickPick(
    [
      {
        label: '$(folder-opened) 浏览并选择文件夹…',
        description: '通过目录选择器指定安装路径（支持远程 SSH 目录）',
        id: 'browse',
      },
      {
        label: '$(edit) 手动输入目录路径…',
        description: `支持绝对路径或 ~/ 开头路径（例如 ${recommendedDir}）`,
        id: 'input',
      },
    ],
    {
      title: '指定浏览器及运行依赖的安装目录（免 root）',
      placeHolder: '请选择通过目录选择器或直接输入路径',
      ignoreFocusOut: true,
    }
  );
  if (!method) throw new Error('已取消选择浏览器安装目录');

  if (method.id === 'browse') {
    let seed = recommendedDir;
    while (seed && !fs.existsSync(seed)) {
      const parent = path.dirname(seed);
      if (parent === seed) break;
      seed = parent;
    }
    const uris = await vscode.window.showOpenDialog({
      canSelectFiles: false,
      canSelectFolders: true,
      canSelectMany: false,
      openLabel: '安装到此目录',
      title: '选择浏览器与依赖包安装目录（无需 root 权限）',
      ...(seed && fs.existsSync(seed) ? { defaultUri: vscode.Uri.file(seed) } : {}),
    });
    if (!uris || !uris.length) throw new Error('已取消选择浏览器安装目录');
    const selected = expandUserPath(uris[0].fsPath);
    if (!canWritePath(selected)) {
      throw new Error(`当前用户对目录「${selected}」没有写入权限，请重新选择个人 home 目录或可写数据盘路径`);
    }
    return selected;
  }

  const input = await vscode.window.showInputBox({
    title: '输入浏览器与运行依赖安装目录（免 root）',
    value: recommendedDir,
    prompt: '将在此目录下创建 ms-playwright（浏览器）与 chrome-libs（运行依赖库），目录不存在会自动创建',
    ignoreFocusOut: true,
    validateInput: (val) => {
      const resolved = expandUserPath(val);
      if (!resolved) return '请输入有效的目录路径';
      if (!canWritePath(resolved)) {
        return `当前用户对「${resolved}」无写入权限，请换用个人 home 目录或可写数据盘`;
      }
      return null;
    },
  });
  if (!input || !input.trim()) throw new Error('已取消输入浏览器安装目录');
  return expandUserPath(input);
}

async function installAndVerifyBrowserAt({
  targetDir,
  extensionRoot = '',
  globalStoragePath = '',
  forceInstallBrowser = false,
  failureReason = '',
  onProgress = () => {},
} = {}) {
  await fs.promises.mkdir(targetDir, { recursive: true });

  let exe = findChromium({ installRoot: targetDir, globalStoragePath });
  const inTargetRoot = exe && exe.startsWith(targetDir + path.sep);

  if (!exe || (forceInstallBrowser && !inTargetRoot)) {
    const installed = await installPlaywrightChromium({
      extensionRoot,
      installRoot: targetDir,
      onProgress,
    });
    exe = installed.executablePath;
  }

  if (process.platform === 'linux') {
    const missing = await missingLibraries(exe, { installRoot: targetDir, globalStoragePath });
    if (missing.length > 0 || isMissingSharedLibraryError(failureReason)) {
      onProgress(`📦 正在补齐系统运行依赖库（${missing.slice(0, 3).join('、') || '运行环境库'}）...`);
      await installUserLibraries({
        installRoot: targetDir,
        executablePath: exe,
        onProgress,
      });
    }
  }

  onProgress('🔍 正在验证浏览器无头渲染环境...');
  let check = await verifyBrowserLaunch(exe, { installRoot: targetDir, globalStoragePath });
  if (!check.ok && !exe.startsWith(targetDir + path.sep)) {
    onProgress('⚠️ 当前浏览器在服务器环境下无法启动，正在下载独立 Chromium 到安装目录...');
    const installed = await installPlaywrightChromium({
      extensionRoot,
      installRoot: targetDir,
      onProgress,
    });
    exe = installed.executablePath;
    check = await verifyBrowserLaunch(exe, { installRoot: targetDir, globalStoragePath });
  }

  if (!check.ok && process.platform === 'linux' && (check.missingSoname || isMissingSharedLibraryError(check.error && check.error.message))) {
    onProgress(`📦 正在补齐动态加载运行库 ${check.missingSoname || ''}...`);
    await installUserLibraries({
      installRoot: targetDir,
      executablePath: exe,
      extraSonames: check.missingSoname ? [check.missingSoname] : [],
      onProgress,
    });
    check = await verifyBrowserLaunch(exe, { installRoot: targetDir, globalStoragePath });
  }

  if (!check.ok) {
    throw new Error(browserErrorMessage(check.error));
  }

  onProgress(`✅ 浏览器与依赖已就绪（${targetDir}）`);
  return { executablePath: exe, installRoot: targetDir, installedNow: true };
}

async function ensureBrowserInteractive({
  vscode,
  extensionRoot = '',
  globalStoragePath = '',
  featureName = '当前导出功能',
  onProgress = () => {},
  forcePrompt = false,
  failureReason = '',
} = {}) {
  if (activeInteractivePromise && !forcePrompt) {
    return activeInteractivePromise;
  }

  const run = async () => {
    const currentInstallRoot = configuredInstallRoot('', globalStoragePath);
    let executablePath = findChromium({ installRoot: currentInstallRoot, globalStoragePath });
    let missingLibs = executablePath
      ? await missingLibraries(executablePath, { installRoot: currentInstallRoot, globalStoragePath })
      : [];

    if (!forcePrompt && executablePath && missingLibs.length === 0) {
      return { executablePath, installRoot: currentInstallRoot || defaultInstallRoot(globalStoragePath), installedNow: false };
    }

    if (!vscode || !vscode.window) {
      throw new Error(browserErrorMessage(failureReason ? { message: failureReason } : null));
    }

    const rec = getRecommendedInstallInfo(globalStoragePath);
    let reasonLine;
    if (!executablePath) {
      reasonLine = '未检测到可用的 Chrome / Chromium 浏览器。';
    } else if (missingLibs.length > 0) {
      reasonLine = `已找到浏览器，但缺少系统运行库：${missingLibs.slice(0, 4).join('、')}${missingLibs.length > 4 ? ' 等' : ''}。`;
    } else if (failureReason) {
      reasonLine = `浏览器启动失败：${String(failureReason).replace(/\s+/g, ' ').slice(0, 140)}`;
    } else {
      reasonLine = `当前浏览器路径：${executablePath}（可重新安装或切换安装目录）`;
    }

    const BTN_RECOMMENDED = '自动安装（推荐目录）';
    const BTN_CUSTOM = '手动指定目录…';
    const detail = [
      `原因：${reasonLine}`,
      '',
      '自动安装内容：Playwright Chromium 浏览器 + 所需全部系统运行依赖库（全程免 root / 无需 sudo，首次约 160MB）。',
      '',
      `📁 推荐目录（$HOME/.cache）：${rec.dir}${rec.freeSpace ? `（${rec.freeSpace}）` : ''}`,
      `💡 目录说明：${rec.reason}`,
      '',
      '也可点击「手动指定目录…」，或随时在预览窗口「⋮ 更多 → ⚙️ 设置」中修改安装路径。',
    ].join('\n');

    const choice = await vscode.window.showInformationMessage(
      `「${featureName}」需要浏览器及运行依赖，是否需要自动安装？`,
      { modal: true, detail },
      BTN_RECOMMENDED,
      BTN_CUSTOM
    );
    if (!choice) {
      throw new Error('已取消自动安装浏览器及运行依赖');
    }

    const targetDir = choice === BTN_CUSTOM
      ? await pickCustomInstallDir(vscode, rec.dir)
      : rec.dir;

    try {
      await fs.promises.mkdir(targetDir, { recursive: true });
    } catch (err) {
      throw new Error(`无法创建安装目录「${targetDir}」（${err.message}），请确认当前账号有写入权限`);
    }

    // 若选择了自定义目录则写入全局配置；若使用默认 $HOME/.cache 推荐目录则保持配置清爽（或覆盖旧的错误配置）
    if (choice === BTN_CUSTOM || configuredInstallRoot('', globalStoragePath)) {
      process.env.M2A_BROWSER_INSTALL_DIR = targetDir;
      try {
        const cfg = vscode.workspace.getConfiguration('markdown2anything');
        const targetScope = (vscode.ConfigurationTarget && vscode.ConfigurationTarget.Global) || true;
        await cfg.update('browserInstallDir', choice === BTN_CUSTOM ? targetDir : '', targetScope);
      } catch (_) { /* ignore if configuration schema not yet reloaded */ }
    }

    const progressLocation = (vscode.ProgressLocation && vscode.ProgressLocation.Notification) || 15;
    const runInstallFlow = (report) => installAndVerifyBrowserAt({
      targetDir,
      extensionRoot,
      globalStoragePath,
      forceInstallBrowser: (choice === BTN_CUSTOM) || !!(forcePrompt && failureReason),
      failureReason,
      onProgress: report,
    });

    if (typeof vscode.window.withProgress === 'function') {
      return vscode.window.withProgress(
        {
          location: progressLocation,
          title: 'Markdown2Anything：正在自动安装浏览器与运行依赖',
          cancellable: false,
        },
        async (progress) => runInstallFlow((msg) => {
          progress.report({ message: String(msg).replace(/^[📥📦🔧🔍⚠️✅]\s*/, '') });
          onProgress(msg);
        })
      );
    }
    return runInstallFlow(onProgress);
  };

  const p = run();
  activeInteractivePromise = p;
  try {
    return await p;
  } finally {
    if (activeInteractivePromise === p) activeInteractivePromise = null;
  }
}

module.exports = {
  missingLibraries,
  installUserLibraries,
  installPlaywrightChromium,
  verifyBrowserLaunch,
  installAndVerifyBrowserAt,
  ensureBrowserInteractive,
  LINUX_PACKAGES: DEB_PACKAGES,
  DEB_PACKAGES,
  RPM_PACKAGES,
};
