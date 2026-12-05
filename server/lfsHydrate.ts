import fs from 'fs';
import path from 'path';
import { Readable } from 'stream';
import { pipeline } from 'stream/promises';

export interface LfsPointerInfo {
  oid: string;
  size: number;
}

const DEFAULT_LFS_BATCH_URL =
  process.env.GIT_LFS_BATCH_URL ||
  'https://github.com/fds421885-debug/archive-brem-azm.git/info/lfs/objects/batch';

const inFlightHydrations = new Map<string, Promise<string | null>>();

export function parseGitLfsPointerBuffer(buf: Buffer): LfsPointerInfo | null {
  if (buf.length === 0 || buf.length > 512) return null;
  const text = buf.toString('utf8');
  if (!text.startsWith('version https://git-lfs.github.com/spec/v1')) {
    return null;
  }
  const oidMatch = text.match(/oid sha256:([a-f0-9]{64})/i);
  const sizeMatch = text.match(/size (\d+)/i);
  if (!oidMatch || !sizeMatch) return null;
  return {
    oid: oidMatch[1].toLowerCase(),
    size: Number(sizeMatch[1]),
  };
}

export function readLfsPointerIfPointerFile(filePath: string): LfsPointerInfo | null {
  try {
    if (!fs.existsSync(filePath)) return null;
    const stat = fs.statSync(filePath);
    if (!stat.isFile() || stat.size === 0 || stat.size > 512) return null;
    const buf = fs.readFileSync(filePath);
    return parseGitLfsPointerBuffer(buf);
  } catch {
    return null;
  }
}

async function fetchLfsDownloadUrl(oid: string, size: number): Promise<string | null> {
  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 15000);
    try {
      const res = await fetch(DEFAULT_LFS_BATCH_URL, {
        method: 'POST',
        headers: {
          Accept: 'application/vnd.git-lfs+json',
          'Content-Type': 'application/vnd.git-lfs+json',
        },
        body: JSON.stringify({
          operation: 'download',
          transfers: ['basic'],
          objects: [{ oid, size }],
        }),
        signal: controller.signal,
      });
      if (!res.ok) return null;
      const data = (await res.json()) as {
        objects?: Array<{
          oid?: string;
          actions?: { download?: { href?: string; header?: Record<string, string> } };
          error?: { message?: string };
        }>;
      };
      const href = data?.objects?.[0]?.actions?.download?.href;
      return typeof href === 'string' && href.startsWith('http') ? href : null;
    } finally {
      clearTimeout(timeout);
    }
  } catch {
    return null;
  }
}

export async function ensureBlobHydrated(params: {
  blobsDir: string;
  libraryDir?: string;
  sha256: string;
  expectedSizeBytes?: number;
  folderName?: string;
  finalName?: string;
}): Promise<string | null> {
  const { blobsDir, libraryDir, sha256, expectedSizeBytes, folderName, finalName } = params;
  const blobPath = path.join(blobsDir, sha256);

  // Check if already a real non-pointer file
  if (fs.existsSync(blobPath)) {
    const ptr = readLfsPointerIfPointerFile(blobPath);
    if (!ptr) {
      return blobPath;
    }
  }

  // Also check library path in case real file exists there
  let libPath: string | null = null;
  if (libraryDir && folderName && finalName) {
    const candidate = path.join(libraryDir, folderName, finalName);
    if (fs.existsSync(candidate) && !readLfsPointerIfPointerFile(candidate)) {
      fs.mkdirSync(blobsDir, { recursive: true });
      fs.copyFileSync(candidate, blobPath);
      return blobPath;
    }
    libPath = candidate;
  }

  // Deduplicate concurrent downloads for the same sha256
  const existingPromise = inFlightHydrations.get(sha256);
  if (existingPromise) {
    return existingPromise;
  }

  const job = (async (): Promise<string | null> => {
    try {
      const ptr = readLfsPointerIfPointerFile(blobPath);
      const oid = ptr?.oid || sha256;
      const size = ptr?.size || expectedSizeBytes || 0;
      if (!oid || !size) return null;

      const downloadUrl = await fetchLfsDownloadUrl(oid, size);
      if (!downloadUrl) return null;

      fs.mkdirSync(blobsDir, { recursive: true });
      const tmpPath = path.join(blobsDir, `.tmp-${sha256}-${Date.now()}`);

      const res = await fetch(downloadUrl);
      if (!res.ok || !res.body) {
        return null;
      }

      const writeStream = fs.createWriteStream(tmpPath);
      // Stream directly to disk so large PDFs (e.g. 159MB) do not spike RAM on Render Free Tier
      await pipeline(Readable.fromWeb(res.body as unknown as import('stream/web').ReadableStream), writeStream);

      fs.renameSync(tmpPath, blobPath);

      // Update library hardlink if applicable
      if (libPath && fs.existsSync(path.dirname(libPath))) {
        try {
          if (fs.existsSync(libPath)) fs.unlinkSync(libPath);
          fs.linkSync(blobPath, libPath);
        } catch {
          // Ignore link errors
        }
      }

      return blobPath;
    } catch (err) {
      console.warn(`Failed to hydrate Git LFS blob ${sha256}:`, err);
      return null;
    } finally {
      inFlightHydrations.delete(sha256);
    }
  })();

  inFlightHydrations.set(sha256, job);
  return job;
}
