import { pathToFileURL } from 'node:url';

const SEMVER_TAG_PATTERN = /^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:[-+].+)?$/;
const PRESERVED_ASSET_RELEASE_TAG_PREFIXES = ['ambient-pack'];

export function isPreservedAssetReleaseTag(tagName) {
  if (typeof tagName !== 'string') return false;
  const normalized = tagName.trim().toLowerCase();
  return PRESERVED_ASSET_RELEASE_TAG_PREFIXES.some((prefix) => normalized.startsWith(prefix));
}

async function githubRequest(fetchImpl, url, token, options = {}) {
  const response = await fetchImpl(url, {
    method: options.method || 'GET',
    headers: {
      Accept: 'application/vnd.github+json',
      Authorization: `Bearer ${token}`,
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'khosach-release-cleanup',
      ...(options.headers || {}),
    },
  });

  if (options.allowNotFound && (response.status === 404 || response.status === 422)) {
    return null;
  }

  if (!response.ok) {
    const errorBody = await response.text().catch(() => '');
    throw new Error(
      `GitHub API ${options.method || 'GET'} ${url} failed (${response.status}): ${errorBody}`,
    );
  }

  if (response.status === 204) {
    return null;
  }

  return response.json();
}

async function listAllReleases(fetchImpl, apiBaseUrl, owner, repo, token) {
  const releases = [];
  for (let page = 1; ; page += 1) {
    const url = `${apiBaseUrl}/repos/${owner}/${repo}/releases?per_page=100&page=${page}`;
    const pageItems = await githubRequest(fetchImpl, url, token);
    if (!Array.isArray(pageItems) || pageItems.length === 0) {
      break;
    }
    releases.push(...pageItems);
    if (pageItems.length < 100) {
      break;
    }
  }
  return releases;
}

async function listVersionTags(fetchImpl, apiBaseUrl, owner, repo, token) {
  const url = `${apiBaseUrl}/repos/${owner}/${repo}/git/matching-refs/tags/v`;
  const refs = await githubRequest(fetchImpl, url, token, { allowNotFound: true });
  if (!Array.isArray(refs)) {
    return [];
  }
  return refs
    .map((entry) => (typeof entry?.ref === 'string' ? entry.ref.replace(/^refs\/tags\//, '') : ''))
    .filter((tag) => SEMVER_TAG_PATTERN.test(tag));
}

export async function cleanupOldReleases({
  token,
  repository,
  keepTag,
  keepReleaseId = '',
  keepAssetName = '',
  apiBaseUrl = 'https://api.github.com',
  fetchImpl = globalThis.fetch,
}) {
  if (!token) {
    throw new Error('Missing GITHUB_TOKEN for release cleanup.');
  }
  if (!repository || !repository.includes('/')) {
    throw new Error(`Invalid GITHUB_REPOSITORY: "${repository || ''}".`);
  }
  if (!keepTag) {
    throw new Error('Missing KEEP_RELEASE_TAG for release cleanup.');
  }
  if (typeof fetchImpl !== 'function') {
    throw new Error('Fetch implementation is unavailable.');
  }

  const [owner, repo] = repository.split('/', 2);
  const normalizedKeepId = keepReleaseId ? String(keepReleaseId).trim() : '';
  const releases = await listAllReleases(fetchImpl, apiBaseUrl, owner, repo, token);

  const hasExactKeptId = normalizedKeepId
    ? releases.some((release) => String(release?.id ?? '') === normalizedKeepId)
    : false;

  const isKeptRelease = (release) => {
    if (hasExactKeptId) {
      return String(release?.id ?? '') === normalizedKeepId;
    }
    return release?.tag_name === keepTag;
  };

  const deletedReleases = [];
  const deletedAssets = [];
  const tagsToDelete = new Set();

  for (const release of releases) {
    if (isPreservedAssetReleaseTag(release?.tag_name)) {
      continue;
    }

    if (isKeptRelease(release)) {
      if (keepAssetName && Array.isArray(release.assets)) {
        for (const asset of release.assets) {
          if (asset?.id && asset.name && asset.name !== keepAssetName) {
            await githubRequest(
              fetchImpl,
              `${apiBaseUrl}/repos/${owner}/${repo}/releases/assets/${asset.id}`,
              token,
              { method: 'DELETE', allowNotFound: true },
            );
            deletedAssets.push(asset.name);
          }
        }
      }
      continue;
    }

    if (release?.id !== undefined && release?.id !== null) {
      await githubRequest(
        fetchImpl,
        `${apiBaseUrl}/repos/${owner}/${repo}/releases/${release.id}`,
        token,
        { method: 'DELETE', allowNotFound: true },
      );
      deletedReleases.push({
        id: release.id,
        tagName: release.tag_name || '',
      });
    }

    if (release?.tag_name && release.tag_name !== keepTag && !isPreservedAssetReleaseTag(release.tag_name)) {
      tagsToDelete.add(release.tag_name);
    }
  }

  const remoteVersionTags = await listVersionTags(fetchImpl, apiBaseUrl, owner, repo, token);
  for (const tag of remoteVersionTags) {
    if (tag !== keepTag && !isPreservedAssetReleaseTag(tag)) {
      tagsToDelete.add(tag);
    }
  }

  const deletedTags = [];
  for (const tag of tagsToDelete) {
    await githubRequest(
      fetchImpl,
      `${apiBaseUrl}/repos/${owner}/${repo}/git/refs/tags/${encodeURIComponent(tag)}`,
      token,
      { method: 'DELETE', allowNotFound: true },
    );
    deletedTags.push(tag);
  }

  return {
    keptTag: keepTag,
    keptReleaseId: hasExactKeptId ? normalizedKeepId : null,
    deletedReleases,
    deletedAssets,
    deletedTags,
  };
}

async function main() {
  const result = await cleanupOldReleases({
    token: process.env.GITHUB_TOKEN || '',
    repository: process.env.GITHUB_REPOSITORY || '',
    keepTag: process.env.KEEP_RELEASE_TAG || '',
    keepReleaseId: process.env.KEEP_RELEASE_ID || '',
    keepAssetName: process.env.KEEP_ASSET_NAME || '',
  });
  console.log(
    `Release cleanup complete: kept tag=${result.keptTag}` +
      `${result.keptReleaseId ? ` (id=${result.keptReleaseId})` : ''}, ` +
      `deletedReleases=${result.deletedReleases.length}, ` +
      `deletedAssets=${result.deletedAssets.length}, ` +
      `deletedTags=${result.deletedTags.length}.`,
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error('Failed to clean up old GitHub releases:', error);
    process.exitCode = 1;
  });
}
