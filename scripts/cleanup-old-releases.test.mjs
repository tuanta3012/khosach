import assert from 'node:assert/strict';
import test from 'node:test';
import { cleanupOldReleases } from './cleanup-old-releases.mjs';

test('cleanupOldReleases deletes older releases, orphan version tags, and stale assets while keeping latest release', async () => {
  const calls = [];
  const releases = [
    {
      id: 200,
      tag_name: 'v1.2.0',
      assets: [
        { id: 901, name: 'khosach_v1.2.0.apk' },
        { id: 902, name: 'khosach_old.apk' },
      ],
    },
    { id: 199, tag_name: 'v1.1.0', assets: [{ id: 801, name: 'khosach_v1.1.0.apk' }] },
    { id: 198, tag_name: 'v1.0.9', assets: [] },
    { id: 197, tag_name: 'v1.2.0', assets: [] }, // old duplicate/draft release
  ];
  const refs = [
    { ref: 'refs/tags/v1.2.0' },
    { ref: 'refs/tags/v1.1.0' },
    { ref: 'refs/tags/v1.0.9' },
    { ref: 'refs/tags/v1.0.5' }, // orphan tag without release
    { ref: 'refs/tags/vendor-note' }, // non-semver v* tag must NOT be deleted
  ];

  const fakeFetch = async (url, init = {}) => {
    const method = init.method || 'GET';
    calls.push(`${method} ${url}`);

    if (method === 'GET' && url.includes('/releases?per_page=100&page=1')) {
      return new Response(JSON.stringify(releases), { status: 200 });
    }
    if (method === 'GET' && url.includes('/git/matching-refs/tags/v')) {
      return new Response(JSON.stringify(refs), { status: 200 });
    }
    if (method === 'DELETE') {
      return new Response(null, { status: 204 });
    }
    return new Response('Not found', { status: 404 });
  };

  const result = await cleanupOldReleases({
    token: 'test-token',
    repository: 'tuanta3012/khosach',
    keepTag: 'v1.2.0',
    keepReleaseId: '200',
    keepAssetName: 'khosach_v1.2.0.apk',
    fetchImpl: fakeFetch,
  });

  assert.equal(result.keptTag, 'v1.2.0');
  assert.equal(result.keptReleaseId, '200');
  assert.deepEqual(result.deletedAssets, ['khosach_old.apk']);
  assert.deepEqual(
    result.deletedReleases.map((r) => r.id),
    [199, 198, 197],
  );
  assert.deepEqual(result.deletedTags.sort(), ['v1.0.5', 'v1.0.9', 'v1.1.0']);

  assert.ok(calls.includes('DELETE https://api.github.com/repos/tuanta3012/khosach/releases/assets/902'));
  assert.ok(!calls.includes('DELETE https://api.github.com/repos/tuanta3012/khosach/releases/assets/901'));
  assert.ok(!calls.includes('DELETE https://api.github.com/repos/tuanta3012/khosach/releases/200'));
  assert.ok(!calls.includes('DELETE https://api.github.com/repos/tuanta3012/khosach/git/refs/tags/v1.2.0'));
  assert.ok(!calls.includes('DELETE https://api.github.com/repos/tuanta3012/khosach/git/refs/tags/vendor-note'));
});

test('cleanupOldReleases keeps release by tag when keepReleaseId is omitted', async () => {
  const deletedUrls = [];
  const fakeFetch = async (url, init = {}) => {
    const method = init.method || 'GET';
    if (method === 'GET' && url.includes('/releases?')) {
      return new Response(
        JSON.stringify([
          { id: 300, tag_name: 'v1.1.0', assets: [] },
          { id: 299, tag_name: 'v1.0.0', assets: [] },
        ]),
        { status: 200 },
      );
    }
    if (method === 'GET' && url.includes('/git/matching-refs/tags/v')) {
      return new Response(JSON.stringify([{ ref: 'refs/tags/v1.1.0' }]), { status: 200 });
    }
    if (method === 'DELETE') {
      deletedUrls.push(url);
      return new Response(null, { status: 204 });
    }
    return new Response(null, { status: 404 });
  };

  const result = await cleanupOldReleases({
    token: 'test-token',
    repository: 'tuanta3012/khosach',
    keepTag: 'v1.1.0',
    fetchImpl: fakeFetch,
  });

  assert.equal(result.deletedReleases.length, 1);
  assert.equal(result.deletedReleases[0].id, 299);
  assert.deepEqual(deletedUrls, [
    'https://api.github.com/repos/tuanta3012/khosach/releases/299',
    'https://api.github.com/repos/tuanta3012/khosach/git/refs/tags/v1.0.0',
  ]);
});

test('cleanupOldReleases preserves ambient-pack asset release, sound.zip asset, and tag', async () => {
  const deletedUrls = [];
  const fakeFetch = async (url, init = {}) => {
    const method = init.method || 'GET';
    if (method === 'GET' && url.includes('/releases?')) {
      return new Response(
        JSON.stringify([
          {
            id: 500,
            tag_name: 'v1.2.0',
            assets: [{ id: 501, name: 'khosach_v1.2.0.apk' }],
          },
          {
            id: 499,
            tag_name: 'ambient-pack',
            assets: [{ id: 498, name: 'sound.zip' }],
          },
          {
            id: 450,
            tag_name: 'v1.1.0',
            assets: [{ id: 451, name: 'khosach_v1.1.0.apk' }],
          },
        ]),
        { status: 200 },
      );
    }
    if (method === 'GET' && url.includes('/git/matching-refs/tags/v')) {
      return new Response(
        JSON.stringify([
          { ref: 'refs/tags/v1.2.0' },
          { ref: 'refs/tags/v1.1.0' },
        ]),
        { status: 200 },
      );
    }
    if (method === 'DELETE') {
      deletedUrls.push(url);
      return new Response(null, { status: 204 });
    }
    return new Response(null, { status: 404 });
  };

  const result = await cleanupOldReleases({
    token: 'test-token',
    repository: 'tuanta3012/khosach',
    keepTag: 'v1.2.0',
    keepReleaseId: '500',
    keepAssetName: 'khosach_v1.2.0.apk',
    fetchImpl: fakeFetch,
  });

  assert.deepEqual(
    result.deletedReleases.map((entry) => entry.tagName),
    ['v1.1.0'],
  );
  assert.ok(!deletedUrls.some((u) => u.includes('/releases/499')));
  assert.ok(!deletedUrls.some((u) => u.includes('/assets/498')));
  assert.ok(!deletedUrls.some((u) => u.includes('ambient-pack')));
});
