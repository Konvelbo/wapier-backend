import { Router } from 'express';
import { ENV } from '../config/env';
import { CloudflareD1 } from '../services/db/cloudflareD1';

export interface AppReleaseInfo {
  id: string;
  tagName: string;
  version: string;
  name: string;
  body: string;
  htmlUrl: string;
  apkDownloadUrl: string | null;
  apkFileName: string | null;
  apkSizeBytes: number | null;
  prerelease: boolean;
  publishedAtMs: number;
}

interface GitHubAssetPayload {
  name?: string;
  browser_download_url?: string;
  size?: number;
}

interface GitHubReleasePayload {
  id?: number;
  tag_name?: string;
  name?: string;
  body?: string;
  html_url?: string;
  draft?: boolean;
  prerelease?: boolean;
  published_at?: string;
  created_at?: string;
  assets?: GitHubAssetPayload[];
}

interface D1ReleaseRow {
  tag_name: string;
  version: string;
  name: string;
  body: string;
  html_url: string;
  apk_download_url: string | null;
  apk_file_name: string | null;
  apk_size_bytes: number | null;
  published_at_ms: number;
}

const MAX_RELEASES = 7;
const CACHE_TTL_MS = 5 * 60 * 1000;

let cachedReleases: AppReleaseInfo[] = [];
let cachedAtMs = 0;

function normalizeVersion(tagName: string): string {
  return tagName.trim().replace(/^v/i, '');
}

function mapGitHubRelease(raw: GitHubReleasePayload): AppReleaseInfo | null {
  const tagName = (raw.tag_name || '').trim();
  if (!tagName || raw.draft) return null;

  const assets = Array.isArray(raw.assets) ? raw.assets : [];
  const apkAsset =
    assets.find((a) => typeof a.name === 'string' && a.name.toLowerCase().endsWith('.apk')) || null;

  const publishedIso = raw.published_at || raw.created_at || '';
  const publishedAtMs = publishedIso ? Date.parse(publishedIso) || Date.now() : Date.now();

  return {
    id: raw.id ? String(raw.id) : tagName,
    tagName,
    version: normalizeVersion(tagName),
    name: (raw.name || `Wapier ${tagName}`).trim(),
    body: (raw.body || '').trim(),
    htmlUrl: (
      raw.html_url || `https://github.com/${ENV.GITHUB_RELEASES_REPO}/releases/tag/${tagName}`
    ).trim(),
    apkDownloadUrl: apkAsset?.browser_download_url || null,
    apkFileName: apkAsset?.name || null,
    apkSizeBytes: typeof apkAsset?.size === 'number' ? apkAsset.size : null,
    prerelease: Boolean(raw.prerelease),
    publishedAtMs,
  };
}

async function persistReleasesToD1(releases: AppReleaseInfo[]): Promise<void> {
  if (!CloudflareD1.isConfigured() || releases.length === 0) return;
  const now = Date.now();
  for (const rel of releases.slice(0, MAX_RELEASES)) {
    try {
      await CloudflareD1.query(
        `
        INSERT INTO wapier_app_releases (
          tag_name, version, name, body, html_url,
          apk_download_url, apk_file_name, apk_size_bytes,
          published_at_ms, updated_at
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(tag_name) DO UPDATE SET
          version = excluded.version,
          name = excluded.name,
          body = excluded.body,
          html_url = excluded.html_url,
          apk_download_url = excluded.apk_download_url,
          apk_file_name = excluded.apk_file_name,
          apk_size_bytes = excluded.apk_size_bytes,
          published_at_ms = excluded.published_at_ms,
          updated_at = excluded.updated_at;
        `,
        [
          rel.tagName,
          rel.version,
          rel.name,
          rel.body.slice(0, 4000),
          rel.htmlUrl,
          rel.apkDownloadUrl,
          rel.apkFileName,
          rel.apkSizeBytes,
          rel.publishedAtMs,
          now,
        ],
      );
    } catch {
      // Ne jamais bloquer la réponse si la réplication D1 échoue
    }
  }
}

async function loadReleasesFromD1(): Promise<AppReleaseInfo[]> {
  if (!CloudflareD1.isConfigured()) return [];
  try {
    const rows = await CloudflareD1.query<D1ReleaseRow>(
      `SELECT tag_name, version, name, body, html_url, apk_download_url, apk_file_name, apk_size_bytes, published_at_ms
       FROM wapier_app_releases
       ORDER BY published_at_ms DESC
       LIMIT ?;`,
      [MAX_RELEASES],
    );
    return rows.map((row) => ({
      id: row.tag_name,
      tagName: row.tag_name,
      version: row.version,
      name: row.name,
      body: row.body,
      htmlUrl: row.html_url,
      apkDownloadUrl: row.apk_download_url,
      apkFileName: row.apk_file_name,
      apkSizeBytes: row.apk_size_bytes,
      prerelease: false,
      publishedAtMs: row.published_at_ms,
    }));
  } catch {
    return [];
  }
}

async function fetchReleasesFromGitHub(): Promise<AppReleaseInfo[]> {
  const repo = ENV.GITHUB_RELEASES_REPO;
  const url = `https://api.github.com/repos/${repo}/releases?per_page=${MAX_RELEASES}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10_000);

  try {
    const headers: Record<string, string> = {
      Accept: 'application/vnd.github+json',
      'User-Agent': 'Wapier-Backend/1.0',
      'X-GitHub-Api-Version': '2022-11-28',
    };
    if (ENV.GITHUB_TOKEN) {
      headers.Authorization = `Bearer ${ENV.GITHUB_TOKEN}`;
    }

    const res = await fetch(url, { headers, signal: controller.signal });
    clearTimeout(timer);

    if (!res.ok) {
      throw new Error(`GitHub API HTTP ${res.status}`);
    }

    const payload = (await res.json()) as unknown;
    if (!Array.isArray(payload)) {
      return [];
    }

    const releases = payload
      .map((item) => mapGitHubRelease(item as GitHubReleasePayload))
      .filter((item): item is AppReleaseInfo => Boolean(item))
      .sort((a, b) => b.publishedAtMs - a.publishedAtMs)
      .slice(0, MAX_RELEASES);

    cachedReleases = releases;
    cachedAtMs = Date.now();
    void persistReleasesToD1(releases);
    return releases;
  } catch (err) {
    clearTimeout(timer);
    if (cachedReleases.length > 0) {
      return cachedReleases;
    }
    const fromD1 = await loadReleasesFromD1();
    if (fromD1.length > 0) {
      cachedReleases = fromD1;
      cachedAtMs = Date.now();
      return fromD1;
    }
    throw err;
  }
}

export const appRouter = Router();

appRouter.get('/releases', async (req, res) => {
  const forceRefresh = req.query.refresh === '1' || req.query.refresh === 'true';
  const cacheFresh = !forceRefresh && cachedAtMs > 0 && Date.now() - cachedAtMs < CACHE_TTL_MS;

  if (cacheFresh) {
    return res.json({
      repo: ENV.GITHUB_RELEASES_REPO,
      latest: cachedReleases[0] || null,
      releases: cachedReleases,
      checkedAtMs: cachedAtMs,
      source: 'cache',
    });
  }

  try {
    const releases = await fetchReleasesFromGitHub();
    return res.json({
      repo: ENV.GITHUB_RELEASES_REPO,
      latest: releases[0] || null,
      releases,
      checkedAtMs: Date.now(),
      source: 'github',
    });
  } catch (err) {
    return res.json({
      repo: ENV.GITHUB_RELEASES_REPO,
      latest: null,
      releases: [],
      checkedAtMs: Date.now(),
      source: 'fallback',
      warning: (err as Error).message,
    });
  }
});
