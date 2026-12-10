/**
 * @fileoverview Auto-Update Engine for Antigravity Context Inspector (agy-context)
 * Supports zero-dependency checking, downloading, extracting, atomic updating, and hot restart.
 * @author q1u
 */

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import https from 'node:https';
import http from 'node:http';
import cp from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { getLanguageServerAuth } from './context-analyzer.mjs';
import {
  callSidecarApi,
  readSidecarRuntime,
  clearPendingMcpRefresh
} from './sidecar-bridge.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const PLUGIN_ROOT = path.resolve(__dirname, '..');
export const GITHUB_REPO = 'rmqg/agy-context';
export const UPSTREAM_REPO = 'q1uuuu/agy-context';

/**
 * Compares two Semver version strings (e.g. "1.1.0" vs "1.0.0")
 * @param {string} v1
 * @param {string} v2
 * @returns {number} 1 if v1 > v2, -1 if v1 < v2, 0 if equal
 */
export function compareSemver(v1, v2) {
  const parse = v => (v || '').replace(/^v/, '').split('.').map(n => parseInt(n, 10) || 0);
  const p1 = parse(v1);
  const p2 = parse(v2);
  for (let i = 0; i < 3; i++) {
    const a = p1[i] || 0;
    const b = p2[i] || 0;
    if (a > b) return 1;
    if (a < b) return -1;
  }
  return 0;
}

/**
 * Reads local version from plugin.json
 * @returns {string}
 */
export function getLocalVersion() {
  try {
    const pPath = path.join(PLUGIN_ROOT, 'plugin.json');
    if (fs.existsSync(pPath)) {
      const data = JSON.parse(fs.readFileSync(pPath, 'utf8'));
      return data.version || '1.0.0';
    }
  } catch (e) {}
  return '1.0.0';
}

/**
 * Performs HTTPS GET request with automatic redirect following
 * @param {string} targetUrl
 * @param {object} [options]
 * @param {number} [redirectCount=0]
 * @returns {Promise<{statusCode: number, headers: object, data: Buffer}>}
 */
export function fetchUrl(targetUrl, options = {}, redirectCount = 0) {
  return new Promise((resolve, reject) => {
    if (redirectCount > 5) {
      return reject(new Error('Too many HTTP redirects'));
    }

    const parsed = new URL(targetUrl);
    const client = parsed.protocol === 'http:' ? http : https;

    const reqOpts = {
      hostname: parsed.hostname,
      port: parsed.port || (parsed.protocol === 'http:' ? 80 : 443),
      path: parsed.pathname + parsed.search,
      method: 'GET',
      headers: {
        'User-Agent': 'agy-context-updater',
        'Accept': 'application/json, text/plain, */*',
        ...(options.headers || {})
      },
      timeout: options.timeout || 6000
    };

    const req = client.request(reqOpts, res => {
      // Follow redirects
      if ([301, 302, 307, 308].includes(res.statusCode) && res.headers.location) {
        let redirectTarget = res.headers.location;
        if (!redirectTarget.startsWith('http://') && !redirectTarget.startsWith('https://')) {
          redirectTarget = new URL(redirectTarget, targetUrl).toString();
        }
        res.resume();
        return resolve(fetchUrl(redirectTarget, options, redirectCount + 1));
      }

      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => {
        resolve({
          statusCode: res.statusCode,
          headers: res.headers,
          data: Buffer.concat(chunks)
        });
      });
    });

    req.on('error', reject);
    req.on('timeout', () => {
      req.destroy();
      reject(new Error(`Connection timeout (${reqOpts.timeout}ms)`));
    });
    req.end();
  });
}

/**
 * Downloads a file to local disk with redirect support
 * @param {string} url
 * @param {string} destPath
 * @param {Function} [onProgress]
 * @returns {Promise<void>}
 */
export async function downloadFile(url, destPath, onProgress) {
  const dir = path.dirname(destPath);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });

  const followDownload = (targetUrl, redirectCount = 0) => {
    return new Promise((resolve, reject) => {
      if (redirectCount > 6) return reject(new Error('Too many download redirects'));

      const parsed = new URL(targetUrl);
      const client = parsed.protocol === 'http:' ? http : https;

      const req = client.request({
        hostname: parsed.hostname,
        port: parsed.port || (parsed.protocol === 'http:' ? 80 : 443),
        path: parsed.pathname + parsed.search,
        method: 'GET',
        headers: { 'User-Agent': 'agy-context-updater' },
        timeout: 25000
      }, res => {
        if ([301, 302, 307, 308].includes(res.statusCode) && res.headers.location) {
          let nextUrl = res.headers.location;
          if (!nextUrl.startsWith('http')) {
            nextUrl = new URL(nextUrl, targetUrl).toString();
          }
          res.resume();
          return resolve(followDownload(nextUrl, redirectCount + 1));
        }

        if (res.statusCode !== 200) {
          res.resume();
          return reject(new Error(`Download failed with HTTP ${res.statusCode}`));
        }

        const totalBytes = parseInt(res.headers['content-length'] || '0', 10);
        let downloadedBytes = 0;
        const fileStream = fs.createWriteStream(destPath);

        res.on('data', chunk => {
          downloadedBytes += chunk.length;
          if (onProgress && totalBytes > 0) {
            onProgress(Math.min(100, Math.round((downloadedBytes / totalBytes) * 100)));
          }
        });

        res.pipe(fileStream);
        fileStream.on('finish', () => fileStream.close(() => resolve()));
        fileStream.on('error', err => {
          fs.unlink(destPath, () => {});
          reject(err);
        });
      });

      req.on('error', reject);
      req.on('timeout', () => { req.destroy(); reject(new Error('Download timeout')); });
      req.end();
    });
  };

  return followDownload(url);
}

/**
 * Checks for latest updates from GitHub Releases API with graceful fallbacks
 * @returns {Promise<object>}
 */
export async function checkForUpdates() {
  const currentVersion = getLocalVersion();
  let latestVersion = currentVersion;
  let releaseName = `v${currentVersion}`;
  let changelog = '';
  let releaseDate = '';
  let downloadUrl = `https://github.com/${GITHUB_REPO}/archive/refs/heads/master.zip`;
  let htmlUrl = `https://github.com/${GITHUB_REPO}`;

  // 1. Primary Channel: GitHub Releases API
  let apiSuccess = false;
  try {
    const res = await fetchUrl(`https://api.github.com/repos/${GITHUB_REPO}/releases/latest`, {
      timeout: 3500,
      headers: { 'Accept': 'application/vnd.github.v3+json' }
    });

    if (res.statusCode === 200) {
      const release = JSON.parse(res.data.toString('utf8'));
      latestVersion = (release.tag_name || '').replace(/^v/, '');
      releaseName = release.name || release.tag_name || `v${latestVersion}`;
      changelog = release.body || '';
      releaseDate = release.published_at || '';
      htmlUrl = release.html_url || htmlUrl;

      // Check asset for zipball
      const zipAsset = (release.assets || []).find(a => a.name.endsWith('.zip'));
      if (zipAsset && zipAsset.browser_download_url) {
        downloadUrl = zipAsset.browser_download_url;
      } else if (release.zipball_url) {
        downloadUrl = release.zipball_url;
      }
      apiSuccess = true;
    }
  } catch (err) {
    // Fallback to secondary CDN
  }

  // 2. Secondary Channel: jsDelivr / Raw plugin.json (Fast and immune to API rate-limit)
  if (!apiSuccess) {
    const cdnCandidates = [
      `https://cdn.jsdelivr.net/gh/${GITHUB_REPO}@master/plugin.json`,
      `https://raw.githubusercontent.com/${GITHUB_REPO}/master/plugin.json`
    ];

    for (const cdnUrl of cdnCandidates) {
      try {
        const cdnRes = await fetchUrl(cdnUrl, { timeout: 3000 });
        if (cdnRes.statusCode === 200) {
          const remotePlugin = JSON.parse(cdnRes.data.toString('utf8'));
          if (remotePlugin.version) {
            latestVersion = remotePlugin.version.replace(/^v/, '');
            releaseName = `v${latestVersion}`;
            downloadUrl = `https://github.com/${GITHUB_REPO}/archive/refs/heads/master.zip`;
            changelog = '常规性能提升与稳定性优化。';
            break;
          }
        }
      } catch (e) {}
    }
  }

  const hasUpdate = compareSemver(latestVersion, currentVersion) > 0;

  // 3. Also check upstream (q1uuuu/agy-context) for new releases so fork stays informed without overwriting local patches
  let upstreamVersion = null;
  let upstreamHasUpdate = false;
  if (UPSTREAM_REPO && UPSTREAM_REPO !== GITHUB_REPO) {
    try {
      const upRes = await fetchUrl(`https://api.github.com/repos/${UPSTREAM_REPO}/releases/latest`, {
        timeout: 3000,
        headers: { 'Accept': 'application/vnd.github.v3+json' }
      });
      if (upRes.statusCode === 200) {
        const upRel = JSON.parse(upRes.data.toString('utf8'));
        upstreamVersion = (upRel.tag_name || '').replace(/^v/, '');
        upstreamHasUpdate = compareSemver(upstreamVersion, currentVersion) > 0;
        if (upstreamHasUpdate) {
          const note = `[Upstream] ${UPSTREAM_REPO} released v${upstreamVersion} (sync fork before updating).`;
          changelog = changelog ? `${note}\n\n${changelog}` : note;
        }
      }
    } catch (e) {}
  }

  return {
    hasUpdate,
    currentVersion,
    latestVersion,
    releaseName,
    releaseDate,
    changelog: changelog.trim() || '无详细更新说明。',
    downloadUrl,
    htmlUrl,
    upstreamRepo: UPSTREAM_REPO,
    upstreamVersion,
    upstreamHasUpdate
  };
}

/**
 * Extracts a ZIP archive using the operating system's native built-in utility
 * @param {string} zipPath
 * @param {string} destDir
 */
export function extractArchive(zipPath, destDir) {
  if (!fs.existsSync(destDir)) fs.mkdirSync(destDir, { recursive: true });

  if (process.platform === 'win32') {
    // Windows 10 (1803+) includes tar.exe by default
    try {
      cp.execFileSync('tar.exe', ['-xf', zipPath, '-C', destDir], { timeout: 15000, windowsHide: true });
      return;
    } catch (e) {
      // Fallback to PowerShell Expand-Archive
      cp.execFileSync('powershell.exe', [
        '-NoProfile',
        '-ExecutionPolicy', 'Bypass',
        '-Command',
        `Expand-Archive -Path '${zipPath}' -DestinationPath '${destDir}' -Force`
      ], { timeout: 30000, windowsHide: true });
    }
  } else {
    // macOS / Linux: native unzip
    cp.execFileSync('unzip', ['-q', '-o', zipPath, '-d', destDir], { timeout: 15000 });
  }
}

/**
 * Recursively copies directory contents, filtering out VCS, caches, and dev-only files when runtimeOnly=true
 * @param {string} src
 * @param {string} dest
 * @param {{ runtimeOnly?: boolean, relBase?: string }} [options]
 */
function copyDirSync(src, dest, { runtimeOnly = false, relBase = '' } = {}) {
  if (!fs.existsSync(dest)) fs.mkdirSync(dest, { recursive: true });
  const entries = fs.readdirSync(src, { withFileTypes: true });
  const skipDevPaths = new Set([
    'mcp-app/src',
    'mcp-app/vendor',
    'assets/preview.jpg',
    'assets/preview-modal.jpg',
    'assets/logo.png',
    'assets/logo-readme.svg',
    'scripts/build-artifact.mjs',
    'scripts/build-mcp-app.mjs'
  ]);

  for (const entry of entries) {
    if (
      entry.name === '.git' ||
      entry.name === '.update_tmp' ||
      entry.name === '__pycache__' ||
      entry.name === '.DS_Store' ||
      entry.name.endsWith('.pyc')
    ) {
      continue;
    }

    const relPath = relBase ? `${relBase}/${entry.name}` : entry.name;
    if (runtimeOnly) {
      if (skipDevPaths.has(relPath)) continue;
      if (process.platform !== 'win32' && relPath === 'scripts/native-token-scanner.ps1') continue;
    }

    const srcPath = path.join(src, entry.name);
    const destPath = path.join(dest, entry.name);

    if (entry.isDirectory()) {
      copyDirSync(srcPath, destPath, { runtimeOnly, relBase: relPath });
    } else {
      fs.copyFileSync(srcPath, destPath);
    }
  }
}

function sendLsJsonRpc(cand, methodName, bodyObj, timeoutMs = 3000) {
  return new Promise((resolve) => {
    const client = cand.protocol === 'https' ? https : http;
    const payload = JSON.stringify(bodyObj);
    const req = client.request({
      hostname: '127.0.0.1',
      port: cand.port,
      path: `/exa.language_server_pb.LanguageServerService/${methodName}`,
      method: 'POST',
      rejectUnauthorized: false,
      timeout: timeoutMs,
      headers: {
        'Content-Type': 'application/json',
        'Connect-Protocol-Version': '1',
        'x-codeium-csrf-token': cand.csrf,
        'Content-Length': Buffer.byteLength(payload)
      }
    }, (res) => {
      res.resume();
      resolve(res.statusCode >= 200 && res.statusCode < 300);
    });
    req.on('error', () => resolve(false));
    req.on('timeout', () => { req.destroy(); resolve(false); });
    req.write(payload);
    req.end();
  });
}

function spawnDetachedSidecarRpcSequence(cand, actions, delayBetweenMs = 600) {
  const helperCode = `
    const http = require('http');
    const https = require('https');
    const cfg = JSON.parse(process.env.AGY_RELOAD_CFG || '{}');
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const call = (method, body) => new Promise((resolve) => {
      const client = cfg.protocol === 'https' ? https : http;
      const payload = JSON.stringify(body);
      const req = client.request({
        hostname: '127.0.0.1',
        port: cfg.port,
        path: '/exa.language_server_pb.LanguageServerService/' + method,
        method: 'POST',
        rejectUnauthorized: false,
        timeout: 3000,
        headers: {
          'Content-Type': 'application/json',
          'Connect-Protocol-Version': '1',
          'x-codeium-csrf-token': cfg.csrf || '',
          'Content-Length': Buffer.byteLength(payload)
        }
      }, (res) => { res.resume(); resolve(res.statusCode >= 200 && res.statusCode < 300); });
      req.on('error', () => resolve(false));
      req.on('timeout', () => { req.destroy(); resolve(false); });
      req.write(payload);
      req.end();
    });
    (async () => {
      await sleep(150);
      for (let i = 0; i < (cfg.steps || []).length; i++) {
        const s = cfg.steps[i];
        await call(s.method, s.body);
        if (i + 1 < cfg.steps.length && s.waitMs) await sleep(s.waitMs);
      }
    })().catch(() => {});
  `;

  try {
    const child = cp.spawn(process.execPath, ['-e', helperCode], {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
      env: {
        ...process.env,
        ELECTRON_RUN_AS_NODE: '1',
        AGY_RELOAD_CFG: JSON.stringify({
          port: cand.port,
          protocol: cand.protocol || 'http',
          csrf: cand.csrf || '',
          steps: actions.map((a, idx) => ({
            ...a,
            waitMs: idx + 1 < actions.length ? delayBetweenMs : 0
          }))
        })
      }
    });
    child.unref();
    return true;
  } catch {
    return false;
  }
}

/**
 * Refreshes MCP servers via Antigravity Connect-RPC.
 * Tries full config rescan `{}` first so newly re-added plugins (e.g. after uninstall -> install)
 * re-register mcp_config.json, then falls back to targeted serverName refresh.
 */
export async function refreshMcpServerViaLs(cand) {
  if (!cand?.port || !cand?.csrf) return false;
  if (await sendLsJsonRpc(cand, 'RefreshMcpServers', {})) {
    return true;
  }
  return sendLsJsonRpc(cand, 'RefreshMcpServers', { serverName: 'agy-context_dashboard' });
}

/**
 * Restarts (or stops) Sidecar & MCP App services via Antigravity Connect-RPC.
 * Safe to invoke from inside the Sidecar process itself (detaches DISABLE->ENABLE
 * so Sidecar termination never aborts ENABLE or RefreshMcpServers).
 */
export async function restartSidecarService({ allowSelfRespawn = true, mode = 'restart', skipMcp = false } = {}) {
  const serverScript = path.join(PLUGIN_ROOT, 'sidecars', 'context-panel', 'server.mjs');
  const normPath = (p) => process.platform === 'win32' ? path.resolve(p).toLowerCase() : path.resolve(p);
  const isSidecarProcess = normPath(process.argv[1] || '') === normPath(serverScript);

  const auth = await getLanguageServerAuth(true);
  const candidates = auth?.candidates?.length
    ? auth.candidates
    : (auth?.port ? [{ port: auth.port, protocol: auth.protocol || 'http', csrf: auth.csrf || '' }] : []);

  let mcpRefreshed = false;
  let sidecarManaged = false;

  for (const cand of candidates) {
    if (!cand.port || !cand.csrf) continue;
    try {
      if (mode === 'refresh-mcp') {
        mcpRefreshed = await refreshMcpServerViaLs(cand);
        if (mcpRefreshed) return true;
        continue;
      }

      if (mode === 'stop') {
        if (!skipMcp) {
          mcpRefreshed = await refreshMcpServerViaLs(cand);
        }
        const disabled1 = await sendLsJsonRpc(cand, 'ManageSidecar', { sidecarId: 'agy-context/context-panel', action: 'SIDECAR_ACTION_DISABLE' });
        const disabled2 = await sendLsJsonRpc(cand, 'ManageSidecar', { sidecarId: 'agy-context', action: 'SIDECAR_ACTION_DISABLE' });
        if (disabled1 || disabled2 || mcpRefreshed) return true;
        continue;
      }

      // Always refresh MCP server BEFORE restarting Sidecar so in-process Sidecar calls complete cleanly
      if (!skipMcp && !mcpRefreshed) {
        mcpRefreshed = await refreshMcpServerViaLs(cand);
        if (mcpRefreshed) clearPendingMcpRefresh();
      }

      if (isSidecarProcess) {
        // Test if ManageSidecar RPC is supported before relying on detached DISABLE->ENABLE
        const probeOk = await sendLsJsonRpc(cand, 'ManageSidecar', { sidecarId: 'agy-context/context-panel', action: 'SIDECAR_ACTION_ENABLE' });
        if (probeOk) {
          sidecarManaged = spawnDetachedSidecarRpcSequence(cand, [
            { method: 'ManageSidecar', body: { sidecarId: 'agy-context/context-panel', action: 'SIDECAR_ACTION_DISABLE' } },
            { method: 'ManageSidecar', body: { sidecarId: 'agy-context/context-panel', action: 'SIDECAR_ACTION_ENABLE' } }
          ], 650);
          if (sidecarManaged) return true;
        }
      } else {
        const disabled = await sendLsJsonRpc(cand, 'ManageSidecar', { sidecarId: 'agy-context/context-panel', action: 'SIDECAR_ACTION_DISABLE' });
        if (disabled) {
          await new Promise(r => setTimeout(r, 650));
        }
        const enabled = await sendLsJsonRpc(cand, 'ManageSidecar', { sidecarId: 'agy-context/context-panel', action: 'SIDECAR_ACTION_ENABLE' });
        if (disabled || enabled) {
          sidecarManaged = true;
          return true;
        }
      }
    } catch {}
  }

  if (mode === 'refresh-mcp') {
    return Boolean(mcpRefreshed);
  }

  // When running inside the Sidecar process itself and ManageSidecar RPC didn't handle restart,
  // exit cleanly so Antigravity's Sidecar supervisor ("restart_policy": "always") respawns it with fresh code.
  if (mode === 'restart' && allowSelfRespawn && isSidecarProcess && !sidecarManaged) {
    setTimeout(() => {
      process.exit(0);
    }, 120);
    return true;
  }

  return mcpRefreshed || sidecarManaged;
}

/**
 * Invoked by install/uninstall scripts (both inside Antigravity and from external terminals)
 * to restart or stop Sidecar + MCP App services reliably.
 * @param {{ mode?: 'restart'|'stop', waitForSidecarMs?: number }} [options]
 * @returns {Promise<{ ok: boolean, method?: string, sidecarOk?: boolean, mcpOk?: boolean, reason?: string }>}
 */
export async function reloadPluginServices({ mode = 'restart', waitForSidecarMs = 0 } = {}) {
  const auth = await getLanguageServerAuth(true);
  const candidates = auth?.candidates?.length
    ? auth.candidates
    : (auth?.port ? [{ port: auth.port, protocol: auth.protocol || 'http', csrf: auth.csrf || '' }] : []);

  let mcpOk = false;
  let sidecarOk = false;
  let usedLsRpc = false;

  for (const cand of candidates) {
    if (!cand.port || !cand.csrf) continue;
    try {
      if (mode === 'stop') {
        const d1 = await sendLsJsonRpc(cand, 'ManageSidecar', { sidecarId: 'agy-context/context-panel', action: 'SIDECAR_ACTION_DISABLE' });
        const d2 = await sendLsJsonRpc(cand, 'ManageSidecar', { sidecarId: 'agy-context', action: 'SIDECAR_ACTION_DISABLE' });
        mcpOk = await refreshMcpServerViaLs(cand);
        sidecarOk = Boolean(d1 || d2);
        if (sidecarOk || mcpOk) {
          usedLsRpc = true;
          break;
        }
      } else {
        const disabled = await sendLsJsonRpc(cand, 'ManageSidecar', { sidecarId: 'agy-context/context-panel', action: 'SIDECAR_ACTION_DISABLE' });
        if (disabled) {
          await new Promise(r => setTimeout(r, 650));
        }
        const enabled = await sendLsJsonRpc(cand, 'ManageSidecar', { sidecarId: 'agy-context/context-panel', action: 'SIDECAR_ACTION_ENABLE' });
        mcpOk = await refreshMcpServerViaLs(cand);
        if (mcpOk) clearPendingMcpRefresh();
        sidecarOk = Boolean(enabled || disabled);
        if (sidecarOk || mcpOk) {
          usedLsRpc = true;
          break;
        }
      }
    } catch {}
  }

  // If LS RPC couldn't reach Sidecar (e.g. external terminal without env vars, or ManageSidecar unavailable),
  // ask our running Sidecar daemon via authenticated local bridge to restart itself (and MCP if not yet refreshed).
  if (!sidecarOk || !mcpOk) {
    const bridged = await callSidecarApi('/api/plugin/reload', {
      method: 'POST',
      body: { mode, skipMcp: mcpOk },
      timeoutMs: 4000
    });
    if (bridged && bridged.success) {
      return {
        ok: true,
        method: usedLsRpc ? 'ls-rpc+sidecar-bridge' : 'sidecar-bridge',
        sidecarOk: true,
        mcpOk: mcpOk || Boolean(bridged.mcpRefreshed ?? true)
      };
    }
  }

  if (usedLsRpc) {
    return { ok: true, method: 'ls-rpc', sidecarOk, mcpOk };
  }

  // After uninstall -> install, Antigravity's directory watcher takes a moment to respawn Sidecar.
  // Poll for the new runtime descriptor and trigger non-destructive MCP refresh via the Sidecar bridge.
  const waitBudgetMs = Math.max(0, Number(waitForSidecarMs) || 0);
  if (mode === 'restart' && waitBudgetMs > 0) {
    const deadline = Date.now() + waitBudgetMs;
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 500));
      if (!readSidecarRuntime()) continue;
      const bridged = await callSidecarApi('/api/plugin/reload', {
        method: 'POST',
        body: { mode: 'refresh-mcp' },
        timeoutMs: 4000
      });
      if (bridged && bridged.success) {
        clearPendingMcpRefresh();
        return {
          ok: true,
          method: 'sidecar-bridge-delayed',
          sidecarOk: true,
          mcpOk: true
        };
      }
    }
  }

  return { ok: false, reason: 'ls_unreachable' };
}

/**
 * Executes a full atomic one-click update workflow
 * @param {Function} [onProgress]
 * @param {{ allowSelfRespawn?: boolean }} [options]
 * @returns {Promise<{success: boolean, message: string, oldVersion: string, newVersion: string}>}
 */
let updateInFlight = false;

export async function applyOneClickUpdate(onProgress = () => {}, { allowSelfRespawn = true } = {}) {
  if (updateInFlight) {
    throw new Error('当前已有升级任务正在执行，请勿重复操作');
  }
  updateInFlight = true;

  // Use a unique per-run directory under system temp so Antigravity's plugin watcher
  // never holds handles inside our working dir and Windows DELETE_PENDING paths never collide.
  const tmpDir = path.join(os.tmpdir(), `agy-context-update-${process.pid}-${Date.now()}`);
  const zipPath = path.join(tmpDir, 'package.zip');
  const extractDir = path.join(tmpDir, 'extracted');
  const backupDir = path.join(tmpDir, 'backup');

  try {
    const currentVersion = getLocalVersion();
    const updateInfo = await checkForUpdates();

    if (!updateInfo.downloadUrl) {
      throw new Error('未找到有效的更新包下载地址');
    }

    fs.mkdirSync(tmpDir, { recursive: true });

    // 1. Download (official GitHub HTTPS only — never route privileged plugin code through unverified proxies)
    onProgress({ stage: 'downloading', percent: 10, message: '正在从 GitHub 下载最新版本...' });
    try {
      await downloadFile(updateInfo.downloadUrl, zipPath, p => {
        onProgress({ stage: 'downloading', percent: Math.round(10 + p * 0.5), message: `下载中 (${p}%)...` });
      });
    } catch (err) {
      throw new Error(`下载更新失败: ${err.message}（可手动前往 ${updateInfo.htmlUrl} 下载）`);
    }

    // 2. Extract
    onProgress({ stage: 'extracting', percent: 65, message: '正在解压并校验安装包...' });
    extractArchive(zipPath, extractDir);

    // Locate extracted source directory (skip top-level wrapper if exists)
    let sourceDir = extractDir;
    const items = fs.readdirSync(extractDir);
    for (const item of items) {
      const candidate = path.join(extractDir, item);
      if (fs.statSync(candidate).isDirectory() && fs.existsSync(path.join(candidate, 'plugin.json'))) {
        sourceDir = candidate;
        break;
      }
    }

    if (!fs.existsSync(path.join(sourceDir, 'plugin.json'))) {
      throw new Error('更新包损坏：未找到核心配置文件 plugin.json');
    }

    // Read new version from extracted bundle
    const newPluginData = JSON.parse(fs.readFileSync(path.join(sourceDir, 'plugin.json'), 'utf8'));
    const newVersion = newPluginData.version || updateInfo.latestVersion;

    // 3. Backup current files
    onProgress({ stage: 'installing', percent: 80, message: '备份当前版本并原子覆写...' });
    fs.mkdirSync(backupDir, { recursive: true });
    const criticalItems = ['scripts', 'sidecars', 'mcp-app', 'assets', 'rules', 'skills', 'plugin.json', 'mcp_config.json', 'install.sh', 'install.ps1', 'uninstall.sh', 'uninstall.ps1', 'README.md', 'README_EN.md', 'GUIDE.md'];
    for (const item of criticalItems) {
      const src = path.join(PLUGIN_ROOT, item);
      if (fs.existsSync(src)) {
        const dest = path.join(backupDir, item);
        if (fs.statSync(src).isDirectory()) {
          copyDirSync(src, dest);
        } else {
          fs.copyFileSync(src, dest);
        }
      }
    }

    // 4. Overwrite with new files (trim dev-only files when updating an installed runtime bundle)
    const isDevRepo = fs.existsSync(path.join(PLUGIN_ROOT, '.git'));
    try {
      copyDirSync(sourceDir, PLUGIN_ROOT, { runtimeOnly: !isDevRepo });
    } catch (err) {
      // Rollback from backup on error
      for (const item of criticalItems) {
        const bSrc = path.join(backupDir, item);
        if (fs.existsSync(bSrc)) {
          const rDest = path.join(PLUGIN_ROOT, item);
          if (fs.statSync(bSrc).isDirectory()) {
            copyDirSync(bSrc, rDest);
          } else {
            fs.copyFileSync(bSrc, rDest);
          }
        }
      }
      throw new Error(`文件更新失败，已安全回滚: ${err.message}`);
    }

    // 4.1 Clean obsolete directories & dead files from older versions (including legacy PLUGIN_ROOT/.update_tmp)
    const obsoletePaths = [
      '.update_tmp',
      path.join('sidecars', 'context-panel', 'scripts'),
      path.join('scripts', '__pycache__'),
      path.join('mcp-app', 'vendor', 'ext-apps.mjs'),
      path.join('scripts', 'build-artifact.mjs'),
      path.join('assets', 'logo.png')
    ];
    if (!isDevRepo) {
      obsoletePaths.push(
        path.join('mcp-app', 'src'),
        path.join('mcp-app', 'vendor'),
        path.join('scripts', 'build-mcp-app.mjs'),
        path.join('assets', 'preview.jpg'),
        path.join('assets', 'preview-modal.jpg'),
        path.join('assets', 'logo-readme.svg')
      );
    }
    for (const obs of obsoletePaths) {
      const obsPath = path.join(PLUGIN_ROOT, obs);
      if (fs.existsSync(obsPath)) {
        try { fs.rmSync(obsPath, { recursive: true, force: true, maxRetries: 2, retryDelay: 100 }); } catch (_) {}
      }
    }

    // 5. Trigger Restart
    onProgress({ stage: 'restarting', percent: 95, message: '正在热重载后台服务...' });
    setTimeout(() => {
      restartSidecarService({ allowSelfRespawn }).catch(() => {});
    }, 800);

    return {
      success: true,
      message: `已成功升级至 v${newVersion}`,
      oldVersion: currentVersion,
      newVersion
    };
  } finally {
    updateInFlight = false;
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
    } catch (_) {}
  }
}
