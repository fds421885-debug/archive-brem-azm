import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { Readable } from 'stream';
import { pipeline } from 'stream/promises';

export interface DriveRemoteItem {
  id: string;
  name: string;
  mimeType: string;
  size?: string;
  md5Checksum?: string;
  modifiedTime?: string;
  parents?: string[];
  trashed?: boolean;
  webViewLink?: string;
}

export interface DriveWalkResult {
  rootFolder: {
    id: string;
    name: string;
    webViewLink?: string;
  };
  folders: Array<{
    driveFolderId: string;
    name: string;
    parentDriveId: string;
  }>;
  files: Array<{
    driveFileId: string;
    name: string;
    folderId: string;
    folderName: string;
    mimeType: string;
    sizeBytes: number;
    md5Checksum: string;
    modifiedTime: string;
  }>;
  removedDriveIds: string[];
  nextChangeToken: string;
}

export function isValidDriveId(id: string): boolean {
  return typeof id === 'string' && /^[a-zA-Z0-9_-]{4,256}$/.test(id);
}

export function getDriveBlobCachePath(blobsDir: string, driveFileId: string): string {
  if (!isValidDriveId(driveFileId)) {
    throw new Error('معرف ملف Google Drive غير صالح.');
  }
  const base = path.resolve(blobsDir);
  const resolved = path.resolve(base, `drive_${driveFileId}`);
  if (!resolved.startsWith(base + path.sep)) {
    throw new Error('مسار ملف غير مسموح به.');
  }
  return resolved;
}

function isGoogleWorkspaceDoc(mimeType: string): boolean {
  return (
    mimeType === 'application/vnd.google-apps.document' ||
    mimeType === 'application/vnd.google-apps.presentation' ||
    mimeType === 'application/vnd.google-apps.spreadsheet'
  );
}

export function getEffectiveMimeAndName(item: {
  name: string;
  mimeType: string;
}): { effectiveMimeType: string; effectiveName: string } {
  if (item.mimeType === 'application/vnd.google-apps.document') {
    return {
      effectiveMimeType: 'application/pdf',
      effectiveName: item.name.toLowerCase().endsWith('.pdf') ? item.name : `${item.name}.pdf`,
    };
  }
  if (item.mimeType === 'application/vnd.google-apps.presentation') {
    return {
      effectiveMimeType: 'application/pdf',
      effectiveName: item.name.toLowerCase().endsWith('.pdf') ? item.name : `${item.name}.pdf`,
    };
  }
  if (item.mimeType === 'application/vnd.google-apps.spreadsheet') {
    return {
      effectiveMimeType:
        'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      effectiveName: item.name.toLowerCase().endsWith('.xlsx') ? item.name : `${item.name}.xlsx`,
    };
  }
  return {
    effectiveMimeType: item.mimeType || 'application/octet-stream',
    effectiveName: item.name,
  };
}

export class DriveServerError extends Error {
  status: number;
  activationUrl?: string;
  projectId?: string;

  constructor(
    message: string,
    options: { status: number; activationUrl?: string; projectId?: string }
  ) {
    super(message);
    this.name = 'DriveServerError';
    this.status = options.status;
    this.activationUrl = options.activationUrl;
    this.projectId = options.projectId;
  }
}

let cachedPublicApiKey: string | null | undefined;

export function getPublicGoogleApiKey(): string | undefined {
  if (cachedPublicApiKey !== undefined) {
    return cachedPublicApiKey || undefined;
  }
  try {
    const configPath = path.resolve(process.cwd(), 'firebase-applet-config.json');
    if (fs.existsSync(configPath)) {
      const raw = JSON.parse(fs.readFileSync(configPath, 'utf8')) as { apiKey?: unknown };
      if (typeof raw?.apiKey === 'string' && raw.apiKey.trim()) {
        cachedPublicApiKey = raw.apiKey.trim();
        return cachedPublicApiKey;
      }
    }
  } catch {
    // ignore config read issues
  }
  cachedPublicApiKey = null;
  return undefined;
}

function parseServerDriveError(status: number, rawBody: string): DriveServerError {
  let rawMessage = rawBody;
  let activationUrl: string | undefined;
  let projectId: string | undefined;

  const urlMatch = rawBody.match(/https:\/\/console\.(?:developers|cloud)\.google\.com\/[^\s"'<>\\]+/i);
  if (urlMatch) activationUrl = urlMatch[0].replace(/[.,;)]+$/, '');

  try {
    const parsed = JSON.parse(rawBody) as {
      error?: {
        message?: string;
        details?: Array<{ metadata?: { activationUrl?: string; consumer?: string } }>;
      };
    };
    if (parsed?.error?.message) rawMessage = parsed.error.message;
    for (const d of parsed?.error?.details || []) {
      if (d?.metadata?.activationUrl) activationUrl = d.metadata.activationUrl;
      if (d?.metadata?.consumer) {
        const m = d.metadata.consumer.match(/projects\/(\d+)/);
        if (m) projectId = m[1];
      }
    }
  } catch {
    // plain text
  }

  if (!projectId) {
    const m = rawMessage.match(/project\s+(\d{6,})/i);
    if (m) projectId = m[1];
  }

  const isDisabled =
    status === 403 &&
    (/has not been used in project/i.test(rawMessage) ||
      /is disabled/i.test(rawMessage) ||
      /accessNotConfigured/i.test(rawBody) ||
      /SERVICE_DISABLED/i.test(rawBody));

  if (isDisabled) {
    const fallbackUrl = projectId
      ? `https://console.cloud.google.com/apis/api/drive.googleapis.com/overview?project=${projectId}`
      : 'https://console.cloud.google.com/apis/library/drive.googleapis.com';
    return new DriveServerError(
      `خدمة Google Drive API غير مفعّلة بعد في مشروع Google Cloud${projectId ? ` (${projectId})` : ''}. فعّلها مرة واحدة فقط للأبد من الرابط التالي ثم أعد المحاولة.`,
      { status, activationUrl: activationUrl || fallbackUrl, projectId }
    );
  }

  return new DriveServerError(`Google Drive API error (${status}): ${rawMessage.slice(0, 260)}`, {
    status,
    activationUrl,
    projectId,
  });
}

async function driveJsonFetch<T>(
  url: string,
  accessToken?: string,
  apiKey?: string
): Promise<T> {
  const targetUrl = !accessToken && apiKey
    ? `${url}${url.includes('?') ? '&' : '?'}key=${encodeURIComponent(apiKey)}`
    : url;
  const headers: Record<string, string> = {};
  if (accessToken) {
    headers.Authorization = `Bearer ${accessToken}`;
  }
  const res = await fetch(targetUrl, { headers });
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw parseServerDriveError(res.status, body);
  }
  return (await res.json()) as T;
}

async function listFolderChildren(
  folderId: string,
  accessToken?: string,
  apiKey?: string
): Promise<DriveRemoteItem[]> {
  const items: DriveRemoteItem[] = [];
  let pageToken = '';

  do {
    const params = new URLSearchParams({
      q: `'${folderId}' in parents and trashed = false`,
      fields:
        'nextPageToken,files(id,name,mimeType,size,md5Checksum,modifiedTime,parents,trashed,webViewLink)',
      pageSize: '200',
      includeItemsFromAllDrives: 'true',
      supportsAllDrives: 'true',
    });
    if (pageToken) params.set('pageToken', pageToken);

    const data = await driveJsonFetch<{
      nextPageToken?: string;
      files?: DriveRemoteItem[];
    }>(`https://www.googleapis.com/drive/v3/files?${params.toString()}`, accessToken, apiKey);

    if (Array.isArray(data.files)) {
      items.push(...data.files);
    }
    pageToken = data.nextPageToken || '';
  } while (pageToken);

  return items;
}

function decodeHtmlEntities(input: string): string {
  return input
    .replace(/&#x([0-9a-fA-F]+);/g, (_m, hex) => {
      const code = parseInt(hex, 16);
      return Number.isFinite(code) ? String.fromCodePoint(code) : _m;
    })
    .replace(/&#(\d+);/g, (_m, dec) => {
      const code = parseInt(dec, 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : _m;
    })
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&nbsp;/g, ' ')
    .trim();
}

function inferMimeFromFileName(name: string): string {
  const lower = name.toLowerCase();
  if (lower.endsWith('.pdf')) return 'application/pdf';
  if (lower.endsWith('.png')) return 'image/png';
  if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) return 'image/jpeg';
  if (lower.endsWith('.webp')) return 'image/webp';
  if (lower.endsWith('.mp4')) return 'video/mp4';
  if (lower.endsWith('.mp3')) return 'audio/mpeg';
  if (lower.endsWith('.docx'))
    return 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
  if (lower.endsWith('.pptx'))
    return 'application/vnd.openxmlformats-officedocument.presentationml.presentation';
  if (lower.endsWith('.xlsx'))
    return 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
  if (lower.endsWith('.txt')) return 'text/plain';
  return 'application/octet-stream';
}

export async function walkPublicEmbeddedFolderFallback(
  rootFolderId: string
): Promise<DriveWalkResult | null> {
  const visited = new Set<string>();
  const folders: DriveWalkResult['folders'] = [];
  const files: DriveWalkResult['files'] = [];
  let rootName = 'مستودع Google Drive';

  const queue: Array<{ id: string; displayPath: string }> = [
    { id: rootFolderId, displayPath: '' },
  ];

  while (queue.length > 0 && visited.size < 80) {
    const current = queue.shift()!;
    if (visited.has(current.id)) continue;
    visited.add(current.id);

    const res = await fetch(
      `https://drive.google.com/embeddedfolderview?id=${encodeURIComponent(current.id)}#list`,
      { redirect: 'follow' }
    );
    if (!res.ok) {
      if (current.id === rootFolderId) return null;
      continue;
    }
    const html = await res.text();

    if (current.id === rootFolderId) {
      const titleMatch = html.match(/<title>([\s\S]*?)<\/title>/i);
      if (titleMatch?.[1]) {
        const cleanedTitle = decodeHtmlEntities(titleMatch[1].replace(/<[^>]+>/g, ''))
          .replace(/\s*-\s*Google Drive$/i, '')
          .trim();
        if (cleanedTitle && cleanedTitle !== rootFolderId) {
          rootName = cleanedTitle;
        }
      }
    }

    // Split on each flip-entry start tag so nested </div></div> inside flip-entry-visual-card
    // never terminates the entry before flip-entry-list-icon and flip-entry-title.
    const rawBlocks = html.split(/<div[^>]*class="flip-entry"[^>]*id="entry-/i).slice(1);
    for (const block of rawBlocks) {
      const idM = block.match(/^([a-zA-Z0-9_-]+)"[^>]*>/);
      if (!idM) continue;
      const itemId = idM[1];

      const titleM = block.match(/<div[^>]*class="flip-entry-title"[^>]*>([\s\S]*?)<\/div>/i);
      const parsedName = titleM ? decodeHtmlEntities(titleM[1].replace(/<[^>]+>/g, '')) : '';
      const itemName = parsedName || itemId;

      const hrefM = block.match(/<a[^>]*href="([^"]+)"/i);
      const href = hrefM?.[1] || '';
      const iconTypeM = block.match(
        /drive-thirdparty\.googleusercontent\.com\/\d+\/type\/([^"'\s?&]+)/i
      );
      const iconMime = iconTypeM?.[1] ? decodeURIComponent(iconTypeM[1]) : '';
      const altM = block.match(/alt="([^"]*)"/i);
      const altText = altM?.[1] || '';

      const isFolder =
        /\/drive\/folders\//i.test(href) ||
        /\/folders\//i.test(href) ||
        iconMime === 'application/vnd.google-apps.folder' ||
        /^folder$/i.test(altText.trim());

      if (isFolder) {
        const subPath = current.displayPath ? `${current.displayPath} / ${itemName}` : itemName;
        folders.push({
          driveFolderId: itemId,
          name: subPath,
          parentDriveId: current.id,
        });
        queue.push({ id: itemId, displayPath: subPath });
      } else {
        const detectedMime =
          iconMime && iconMime !== 'application/octet-stream'
            ? iconMime
            : inferMimeFromFileName(itemName);
        const { effectiveMimeType, effectiveName } = getEffectiveMimeAndName({
          name: itemName,
          mimeType: detectedMime,
        });
        const folderLabel = current.displayPath || rootName;
        files.push({
          driveFileId: itemId,
          name: effectiveName,
          folderId: current.id,
          folderName: folderLabel,
          mimeType: effectiveMimeType,
          sizeBytes: 0,
          md5Checksum: '',
          modifiedTime: new Date().toISOString(),
        });
      }
    }
  }

  if (folders.length === 0 && files.length === 0) {
    return null;
  }
  if (folders.length === 0 || files.some((f) => f.folderId === rootFolderId)) {
    folders.unshift({
      driveFolderId: rootFolderId,
      name: rootName,
      parentDriveId: '',
    });
  }

  return {
    rootFolder: {
      id: rootFolderId,
      name: rootName,
      webViewLink: `https://drive.google.com/drive/folders/${encodeURIComponent(rootFolderId)}`,
    },
    folders,
    files,
    removedDriveIds: [],
    nextChangeToken: '',
  };
}

export async function walkDriveRepository(params: {
  accessToken?: string;
  rootFolderId: string;
  previousChangeToken?: string;
  isPublicRepo?: boolean;
}): Promise<DriveWalkResult> {
  const { accessToken, rootFolderId, isPublicRepo } = params;
  if (!isValidDriveId(rootFolderId)) {
    throw new Error('معرف مجلد Google Drive غير صالح.');
  }

  const apiKey = !accessToken ? getPublicGoogleApiKey() : undefined;
  let rootMeta: DriveRemoteItem;
  try {
    rootMeta = await driveJsonFetch<DriveRemoteItem>(
      `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(rootFolderId)}?fields=id,name,mimeType,webViewLink&supportsAllDrives=true`,
      accessToken,
      apiKey
    );
  } catch (err) {
    // If public folder & Drive API is disabled or unauthenticated failed, try public embedded view fallback
    if (isPublicRepo) {
      const publicWalk = await walkPublicEmbeddedFolderFallback(rootFolderId).catch(() => null);
      if (publicWalk) return publicWalk;
    }
    throw err;
  }

  const folders: DriveWalkResult['folders'] = [];
  const files: DriveWalkResult['files'] = [];
  const visitedFolders = new Set<string>();

  const queue: Array<{ id: string; displayPath: string }> = [
    { id: rootFolderId, displayPath: rootMeta.name || 'ملفات درايف' },
  ];

  // Walk root folder + up to 150 subfolders safely
  while (queue.length > 0 && visitedFolders.size < 150) {
    const current = queue.shift()!;
    if (visitedFolders.has(current.id)) continue;
    visitedFolders.add(current.id);

    const children = await listFolderChildren(current.id, accessToken, apiKey);
    for (const child of children) {
      if (child.trashed) continue;
      if (child.mimeType === 'application/vnd.google-apps.folder') {
        const folderPathName =
          current.id === rootFolderId ? child.name : `${current.displayPath} / ${child.name}`;
        folders.push({
          driveFolderId: child.id,
          name: folderPathName,
          parentDriveId: current.id,
        });
        queue.push({ id: child.id, displayPath: folderPathName });
      } else {
        // Skip Google shortcuts/forms without binary export
        if (
          child.mimeType === 'application/vnd.google-apps.shortcut' ||
          child.mimeType === 'application/vnd.google-apps.form'
        ) {
          continue;
        }
        const { effectiveMimeType, effectiveName } = getEffectiveMimeAndName(child);
        const folderLabel =
          current.id === rootFolderId ? rootMeta.name || 'المجلد الرئيسي' : current.displayPath;
        files.push({
          driveFileId: child.id,
          name: effectiveName,
          folderId: current.id,
          folderName: folderLabel,
          mimeType: effectiveMimeType,
          sizeBytes: Number(child.size) || 0,
          md5Checksum: child.md5Checksum || '',
          modifiedTime: child.modifiedTime || new Date().toISOString(),
        });
      }
    }
  }

  // Also ensure root folder is selectable if files sit directly in root
  if (folders.length === 0 || files.some((f) => f.folderId === rootFolderId)) {
    folders.unshift({
      driveFolderId: rootFolderId,
      name: rootMeta.name || 'المجلد الرئيسي',
      parentDriveId: '',
    });
  }

  // Fetch startPageToken / changes for future incremental 2-way sync
  let nextChangeToken = params.previousChangeToken || '';
  const removedDriveIds: string[] = [];

  if (accessToken) {
    try {
      if (params.previousChangeToken) {
        let pageTok = params.previousChangeToken;
        while (pageTok) {
          const changeRes = await driveJsonFetch<{
            nextPageToken?: string;
            newStartPageToken?: string;
            changes?: Array<{
              fileId?: string;
              removed?: boolean;
              file?: { trashed?: boolean };
            }>;
          }>(
            `https://www.googleapis.com/drive/v3/changes?pageToken=${encodeURIComponent(pageTok)}&includeItemsFromAllDrives=true&supportsAllDrives=true&fields=nextPageToken,newStartPageToken,changes(fileId,removed,file(trashed))`,
            accessToken
          );
          for (const ch of changeRes.changes || []) {
            if (ch.fileId && (ch.removed || ch.file?.trashed)) {
              removedDriveIds.push(ch.fileId);
            }
          }
          if (changeRes.newStartPageToken) {
            nextChangeToken = changeRes.newStartPageToken;
            break;
          }
          pageTok = changeRes.nextPageToken || '';
        }
      } else {
        const startTok = await driveJsonFetch<{ startPageToken?: string }>(
          'https://www.googleapis.com/drive/v3/changes/startPageToken?supportsAllDrives=true',
          accessToken
        );
        nextChangeToken = startTok.startPageToken || '';
      }
    } catch {
      // Non-fatal if changes API isn't available for this token
    }
  }

  return {
    rootFolder: {
      id: rootMeta.id,
      name: rootMeta.name || 'مستودع Google Drive',
      webViewLink: rootMeta.webViewLink,
    },
    folders,
    files,
    removedDriveIds,
    nextChangeToken,
  };
}

const inFlightDriveDownloads = new Map<string, Promise<string | null>>();

export async function downloadDriveFileToCache(params: {
  driveFileId: string;
  mimeType: string;
  blobsDir: string;
  accessToken?: string;
  forceRefresh?: boolean;
}): Promise<string | null> {
  const { driveFileId, mimeType, blobsDir, accessToken, forceRefresh } = params;
  if (!isValidDriveId(driveFileId)) return null;

  const cachePath = getDriveBlobCachePath(blobsDir, driveFileId);
  if (!forceRefresh && fs.existsSync(cachePath)) {
    const stat = fs.statSync(cachePath);
    if (stat.size > 0) {
      return cachePath;
    }
  }

  const existingJob = inFlightDriveDownloads.get(driveFileId);
  if (existingJob) return existingJob;

  const job = (async (): Promise<string | null> => {
    fs.mkdirSync(blobsDir, { recursive: true });
    const tmpPath = `${cachePath}.tmp-${Date.now()}`;
    try {
      let response: Response | null = null;

      if (accessToken) {
        let url: string;
        if (mimeType === 'application/vnd.google-apps.spreadsheet') {
          url = `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(driveFileId)}/export?mimeType=application/vnd.openxmlformats-officedocument.spreadsheetml.sheet`;
        } else if (isGoogleWorkspaceDoc(mimeType)) {
          url = `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(driveFileId)}/export?mimeType=application/pdf`;
        } else {
          url = `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(driveFileId)}?alt=media&supportsAllDrives=true`;
        }
        response = await fetch(url, {
          headers: { Authorization: `Bearer ${accessToken}` },
        });
      }

      // Public Drive v3 API Key fallback when no OAuth token is present (for shared/public repos)
      if (!response || !response.ok) {
        const apiKey = getPublicGoogleApiKey();
        if (apiKey) {
          let apiUrl: string;
          if (mimeType === 'application/vnd.google-apps.spreadsheet') {
            apiUrl = `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(driveFileId)}/export?mimeType=application/vnd.openxmlformats-officedocument.spreadsheetml.sheet&key=${encodeURIComponent(apiKey)}`;
          } else if (isGoogleWorkspaceDoc(mimeType)) {
            apiUrl = `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(driveFileId)}/export?mimeType=application/pdf&key=${encodeURIComponent(apiKey)}`;
          } else {
            apiUrl = `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(driveFileId)}?alt=media&supportsAllDrives=true&key=${encodeURIComponent(apiKey)}`;
          }
          const keyRes = await fetch(apiUrl);
          if (keyRes.ok) {
            response = keyRes;
          }
        }
      }

      // Public / open Drive direct URL fallback when Drive API key is unavailable or disabled
      if (!response || !response.ok) {
        if (mimeType === 'application/vnd.google-apps.presentation') {
          const slidesExport = await fetch(
            `https://docs.google.com/presentation/d/${encodeURIComponent(driveFileId)}/export/pdf`,
            { redirect: 'follow' }
          );
          if (slidesExport.ok && !(slidesExport.headers.get('content-type') || '').includes('text/html')) {
            response = slidesExport;
          }
        } else if (mimeType === 'application/vnd.google-apps.spreadsheet') {
          const sheetsExport = await fetch(
            `https://docs.google.com/spreadsheets/d/${encodeURIComponent(driveFileId)}/export?format=xlsx`,
            { redirect: 'follow' }
          );
          if (sheetsExport.ok && !(sheetsExport.headers.get('content-type') || '').includes('text/html')) {
            response = sheetsExport;
          }
        }
      }

      if (!response || !response.ok) {
        const publicUrl = `https://drive.google.com/uc?export=download&id=${encodeURIComponent(driveFileId)}`;
        const pubRes = await fetch(publicUrl, { redirect: 'follow' });
        if (pubRes.ok) {
          const ct = pubRes.headers.get('content-type') || '';
          if (ct.includes('text/html')) {
            const html = await pubRes.text();
            const confirmMatch =
              html.match(/confirm=([0-9A-Za-z_-]+)/) ||
              html.match(/name="confirm"\s+value="([^"]+)"/);
            const uuidMatch = html.match(/name="uuid"\s+value="([^"]+)"/);
            if (confirmMatch) {
              const confirmUrl = new URL('https://drive.usercontent.google.com/download');
              confirmUrl.searchParams.set('id', driveFileId);
              confirmUrl.searchParams.set('export', 'download');
              confirmUrl.searchParams.set('confirm', confirmMatch[1]);
              if (uuidMatch) confirmUrl.searchParams.set('uuid', uuidMatch[1]);
              response = await fetch(confirmUrl.toString(), { redirect: 'follow' });
            } else {
              const docsExport = await fetch(
                `https://docs.google.com/document/d/${encodeURIComponent(driveFileId)}/export?format=pdf`,
                { redirect: 'follow' }
              );
              if (docsExport.ok && !(docsExport.headers.get('content-type') || '').includes('text/html')) {
                response = docsExport;
              }
            }
          } else {
            response = pubRes;
          }
        }
      }

      if (!response || !response.ok || !response.body) {
        return null;
      }

      const writeStream = fs.createWriteStream(tmpPath);
      await pipeline(
        Readable.fromWeb(response.body as unknown as import('stream/web').ReadableStream),
        writeStream
      );

      if (!fs.existsSync(tmpPath) || fs.statSync(tmpPath).size === 0) {
        return null;
      }

      fs.renameSync(tmpPath, cachePath);
      return cachePath;
    } catch (err) {
      console.warn(`Drive download failed for ${driveFileId}:`, err);
      return null;
    } finally {
      if (fs.existsSync(tmpPath)) {
        try {
          fs.unlinkSync(tmpPath);
        } catch {
          // ignore
        }
      }
      inFlightDriveDownloads.delete(driveFileId);
    }
  })();

  inFlightDriveDownloads.set(driveFileId, job);
  return job;
}

export async function uploadFileToDrive(params: {
  accessToken: string;
  fileName: string;
  mimeType: string;
  parentFolderId: string;
  filePath?: string;
  buffer?: Buffer;
}): Promise<{ id: string; name: string; sizeBytes: number; md5Checksum: string; modifiedTime: string }> {
  const { accessToken, fileName, mimeType, parentFolderId, filePath, buffer } = params;
  const fileBuf =
    buffer || (filePath && fs.existsSync(filePath) ? fs.readFileSync(filePath) : null);
  if (!fileBuf) {
    throw new Error('بيانات الملف غير متوفرة للرفع إلى Google Drive.');
  }

  // Use Drive resumable upload so large PDFs/books upload reliably
  const initRes = await fetch(
    'https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&supportsAllDrives=true&fields=id,name,size,md5Checksum,modifiedTime',
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json; charset=UTF-8',
        'X-Upload-Content-Type': mimeType || 'application/octet-stream',
        'X-Upload-Content-Length': String(fileBuf.length),
      },
      body: JSON.stringify({
        name: fileName,
        parents: parentFolderId ? [parentFolderId] : undefined,
      }),
    }
  );

  if (!initRes.ok) {
    const errText = await initRes.text().catch(() => '');
    throw new Error(`تعذر بدء الرفع إلى Google Drive (${initRes.status}): ${errText.slice(0, 180)}`);
  }

  const uploadUrl = initRes.headers.get('location');
  if (!uploadUrl) {
    throw new Error('لم يتم استلام رابط الرفع من Google Drive.');
  }

  const putRes = await fetch(uploadUrl, {
    method: 'PUT',
    headers: {
      'Content-Type': mimeType || 'application/octet-stream',
      'Content-Length': String(fileBuf.length),
    },
    body: new Uint8Array(fileBuf),
  });

  if (!putRes.ok) {
    const errText = await putRes.text().catch(() => '');
    throw new Error(`فشل رفع الملف إلى Google Drive (${putRes.status}): ${errText.slice(0, 180)}`);
  }

  const created = (await putRes.json()) as {
    id: string;
    name: string;
    size?: string;
    md5Checksum?: string;
    modifiedTime?: string;
  };

  return {
    id: created.id,
    name: created.name || fileName,
    sizeBytes: Number(created.size) || fileBuf.length,
    md5Checksum: created.md5Checksum || crypto.createHash('md5').update(fileBuf).digest('hex'),
    modifiedTime: created.modifiedTime || new Date().toISOString(),
  };
}

export async function createFolderOnDriveServer(params: {
  accessToken: string;
  name: string;
  parentFolderId: string;
}): Promise<{ driveFolderId: string; name: string; parentDriveId: string }> {
  const res = await fetch(
    'https://www.googleapis.com/drive/v3/files?supportsAllDrives=true&fields=id,name,parents',
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${params.accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        name: params.name,
        mimeType: 'application/vnd.google-apps.folder',
        parents: params.parentFolderId ? [params.parentFolderId] : undefined,
      }),
    }
  );
  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new Error(`تعذر إنشاء المجلد في Google Drive (${res.status}): ${errText.slice(0, 160)}`);
  }
  const created = (await res.json()) as { id: string; name: string };
  return {
    driveFolderId: created.id,
    name: created.name || params.name,
    parentDriveId: params.parentFolderId,
  };
}

export async function renameOrMoveOnDriveServer(params: {
  accessToken: string;
  driveFileId: string;
  newName?: string;
  addParentId?: string;
  removeParentId?: string;
}): Promise<void> {
  if (!isValidDriveId(params.driveFileId)) {
    throw new Error('معرف ملف Google Drive غير صالح.');
  }
  const q = new URLSearchParams({ supportsAllDrives: 'true' });
  if (params.addParentId) q.set('addParents', params.addParentId);
  if (params.removeParentId && params.removeParentId !== params.addParentId) {
    q.set('removeParents', params.removeParentId);
  }

  const res = await fetch(
    `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(params.driveFileId)}?${q.toString()}`,
    {
      method: 'PATCH',
      headers: {
        Authorization: `Bearer ${params.accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(params.newName ? { name: params.newName } : {}),
    }
  );
  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new Error(`تعذر تعديل الملف في Google Drive (${res.status}): ${errText.slice(0, 160)}`);
  }
}

export async function deleteOnDriveServer(params: {
  accessToken: string;
  driveFileId: string;
}): Promise<void> {
  if (!isValidDriveId(params.driveFileId)) {
    throw new Error('معرف ملف Google Drive غير صالح.');
  }
  const delRes = await fetch(
    `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(params.driveFileId)}?supportsAllDrives=true`,
    {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${params.accessToken}` },
    }
  );
  if (delRes.ok || delRes.status === 404) {
    return;
  }

  // Fallback to trashing if user cannot permanently delete on shared drive
  const trashRes = await fetch(
    `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(params.driveFileId)}?supportsAllDrives=true`,
    {
      method: 'PATCH',
      headers: {
        Authorization: `Bearer ${params.accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ trashed: true }),
    }
  );
  if (!trashRes.ok) {
    const errText = await trashRes.text().catch(() => '');
    throw new Error(`تعذر حذف الملف من Google Drive (${trashRes.status}): ${errText.slice(0, 160)}`);
  }
}
