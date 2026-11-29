#!/usr/bin/env node

/**
 * AI-Dekrov Catalog Link Auditor
 * Fast concurrent reachability check for all catalog URLs.
 *
 * Usage:
 *   npm run audit
 *   npm run audit -- --broken-only
 *   npm run audit -- --tool <tool-id>
 *   npm run audit -- --concurrency 30
 */

import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const DEFAULT_CONCURRENCY = 20;
const DEFAULT_TIMEOUT_MS = 12_000;
const MAX_REDIRECTS = 5;

const USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36';

function parseArgs(argv = process.argv.slice(2)) {
  const args = {
    tool: '',
    brokenOnly: false,
    concurrency: DEFAULT_CONCURRENCY,
    timeoutMs: DEFAULT_TIMEOUT_MS
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--broken-only') args.brokenOnly = true;
    else if (arg === '--tool') args.tool = argv[++i] || '';
    else if (arg.startsWith('--tool=')) args.tool = arg.slice(7);
    else if (arg === '--concurrency') args.concurrency = parseInt(argv[++i], 10) || DEFAULT_CONCURRENCY;
    else if (arg === '--timeout') args.timeoutMs = parseInt(argv[++i], 10) || DEFAULT_TIMEOUT_MS;
  }
  return args;
}

export function collectCatalogUrls(tools = [], recipes = {}) {
  const urlMap = new Map();

  function add(url, toolId, field) {
    if (!url || typeof url !== 'string' || !url.startsWith('http')) return;
    if (!urlMap.has(url)) urlMap.set(url, []);
    urlMap.get(url).push({ toolId, field });
  }

  for (const tool of tools) {
    if (!tool || typeof tool !== 'object') continue;
    add(tool.url, tool.id, 'url');
    add(tool.docs, tool.id, 'docs');
    add(tool.github, tool.id, 'github');
    if (Array.isArray(tool.sources)) {
      tool.sources.forEach((s, idx) => add(s, tool.id, `sources[${idx}]`));
    }
  }

  const recipeTools = recipes?.tools || recipes || {};
  for (const [id, r] of Object.entries(recipeTools)) {
    if (Array.isArray(r?.envVars)) {
      r.envVars.forEach((e, idx) => add(e.source, id, `envVars[${idx}].source`));
    }
    if (Array.isArray(r?.commandRecipes)) {
      r.commandRecipes.forEach((c, idx) => add(c.source, id, `commandRecipes[${idx}].source`));
    }
  }

  return urlMap;
}

export async function checkSingleUrl(url, { timeoutMs = DEFAULT_TIMEOUT_MS, maxRedirects = MAX_REDIRECTS, fetchImpl = fetch } = {}) {
  let current = url;
  let redirects = 0;

  while (redirects <= maxRedirects) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    try {
      const res = await fetchImpl(current, {
        method: 'GET',
        headers: {
          'User-Agent': USER_AGENT,
          Accept: 'text/html,application/xhtml+xml,application/json;q=0.9,*/*;q=0.8'
        },
        redirect: 'manual',
        signal: controller.signal
      });
      clearTimeout(timer);

      const status = res.status;
      if (status >= 300 && status < 400) {
        const location = res.headers.get('location');
        if (!location) {
          return { url, status, finalUrl: current, redirects, ok: false, error: 'Redirect without Location' };
        }
        try {
          current = new URL(location, current).href;
        } catch {
          return { url, status, finalUrl: current, redirects, ok: false, error: 'Invalid redirect target' };
        }
        redirects++;
        continue;
      }

      try { await res.body?.cancel(); } catch {}

      return {
        url,
        status,
        finalUrl: current,
        redirects,
        ok: status >= 200 && status < 400
      };
    } catch (err) {
      clearTimeout(timer);
      return {
        url,
        status: null,
        finalUrl: current,
        redirects,
        ok: false,
        error: err.name === 'AbortError' ? 'Timeout' : (err.message || 'Network error')
      };
    }
  }

  return { url, status: null, finalUrl: current, redirects, ok: false, error: 'Too many redirects' };
}

export async function runAudit({ tools, recipes, tool = '', concurrency = DEFAULT_CONCURRENCY, timeoutMs = DEFAULT_TIMEOUT_MS, onProgress } = {}) {
  const filteredTools = tool ? tools.filter(t => t.id === tool) : tools;
  const urlMap = collectCatalogUrls(filteredTools, recipes);
  const urls = Array.from(urlMap.keys());

  const results = [];
  const queue = [...urls];
  let completed = 0;

  const workers = Array.from({ length: Math.min(concurrency, Math.max(1, urls.length)) }, async () => {
    while (queue.length > 0) {
      const targetUrl = queue.pop();
      if (!targetUrl) break;
      const res = await checkSingleUrl(targetUrl, { timeoutMs });
      results.push({ ...res, occurrences: urlMap.get(targetUrl) || [] });
      completed++;
      if (onProgress) onProgress(completed, urls.length, res);
    }
  });

  await Promise.all(workers);
  return results;
}

async function main() {
  const args = parseArgs();
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

  const tools = JSON.parse(await readFile(path.join(root, 'data/tools.json'), 'utf8'));
  let recipes = {};
  try {
    recipes = JSON.parse(await readFile(path.join(root, 'data/setup-recipes.json'), 'utf8'));
  } catch {}

  console.log(`Auditing catalog links (concurrency: ${args.concurrency}, timeout: ${args.timeoutMs}ms)...`);
  if (args.tool) console.log(`Filtered by tool: ${args.tool}`);

  const startTime = Date.now();
  const results = await runAudit({
    tools,
    recipes,
    tool: args.tool,
    concurrency: args.concurrency,
    timeoutMs: args.timeoutMs,
    onProgress: (done, total) => {
      if (done % 100 === 0 || done === total) {
        process.stdout.write(`Progress: ${done}/${total} (${((done / total) * 100).toFixed(1)}%)\r`);
      }
    }
  });

  const durationSec = ((Date.now() - startTime) / 1000).toFixed(1);
  console.log(`\nAudit completed in ${durationSec}s.`);

  const broken = results.filter(r => r.status === 404 || r.status === 410);
  const errors = results.filter(r => !r.ok && r.status !== 401 && r.status !== 403 && r.status !== 404 && r.status !== 410);
  const restricted = results.filter(r => r.status === 401 || r.status === 403);
  const redirects = results.filter(r => r.redirects > 0 && r.ok);
  const healthy = results.filter(r => r.ok && r.redirects === 0);

  console.log('\n--- AUDIT SUMMARY ---');
  console.log(`Total checked: ${results.length}`);
  console.log(`Healthy (2xx direct): ${healthy.length}`);
  console.log(`Redirected (OK): ${redirects.length}`);
  console.log(`Restricted (401/403): ${restricted.length}`);
  console.log(`Broken (404/410): ${broken.length}`);
  console.log(`Errors / Timeouts: ${errors.length}`);

  if (broken.length > 0) {
    console.log('\nBroken URLs:');
    for (const b of broken) {
      const places = b.occurrences.map(o => `${o.toolId}:${o.field}`).join(', ');
      console.log(`  [${b.status}] ${b.url} -> ${b.finalUrl} (${places})`);
    }
  }

  if (args.brokenOnly && (broken.length > 0 || errors.length > 0)) {
    process.exitCode = 1;
  }
}

const isDirectRun = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isDirectRun) {
  main().catch(err => {
    console.error(err);
    process.exitCode = 1;
  });
}
