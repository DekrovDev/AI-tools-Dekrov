import test from 'node:test';
import assert from 'node:assert/strict';
import { collectCatalogUrls, checkSingleUrl } from './audit-links.mjs';

test('collectCatalogUrls correctly maps unique URLs and occurrences', () => {
  const tools = [
    {
      id: 'tool-a',
      url: 'https://example.com/a',
      docs: 'https://example.com/docs',
      github: 'https://github.com/example/a',
      sources: ['https://example.com/a', 'https://example.com/extra']
    },
    {
      id: 'tool-b',
      url: 'https://example.com/b',
      sources: ['https://example.com/docs']
    }
  ];

  const recipes = {
    'tool-a': {
      envVars: [{ source: 'https://example.com/docs' }]
    }
  };

  const urlMap = collectCatalogUrls(tools, recipes);
  assert.equal(urlMap.size, 5);
  assert.ok(urlMap.has('https://example.com/a'));
  assert.equal(urlMap.get('https://example.com/a').length, 2);

  const docsOccurrences = urlMap.get('https://example.com/docs');
  assert.equal(docsOccurrences.length, 3);
});

test('checkSingleUrl handles 200 responses correctly', async () => {
  const fakeFetch = async (url) => ({
    status: 200,
    headers: new Map(),
    body: { cancel: async () => {} }
  });

  const res = await checkSingleUrl('https://example.com/ok', { fetchImpl: fakeFetch });
  assert.equal(res.ok, true);
  assert.equal(res.status, 200);
  assert.equal(res.redirects, 0);
});

test('checkSingleUrl follows redirects correctly', async () => {
  let callCount = 0;
  const fakeFetch = async (url) => {
    callCount++;
    if (callCount === 1) {
      return {
        status: 301,
        headers: new Map([['location', 'https://example.com/target']]),
        body: { cancel: async () => {} }
      };
    }
    return {
      status: 200,
      headers: new Map(),
      body: { cancel: async () => {} }
    };
  };

  const res = await checkSingleUrl('https://example.com/start', { fetchImpl: fakeFetch });
  assert.equal(res.ok, true);
  assert.equal(res.status, 200);
  assert.equal(res.finalUrl, 'https://example.com/target');
  assert.equal(res.redirects, 1);
});

test('checkSingleUrl handles 404 broken status', async () => {
  const fakeFetch = async () => ({
    status: 404,
    headers: new Map(),
    body: { cancel: async () => {} }
  });

  const res = await checkSingleUrl('https://example.com/missing', { fetchImpl: fakeFetch });
  assert.equal(res.ok, false);
  assert.equal(res.status, 404);
});
