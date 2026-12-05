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

async function driveJsonFetch<T>(url: string, accessToken: string): Promise<T> {
  const res = await fetch(url, {
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new Error(`Google Drive API error (${res.status}): ${body.slice(0, 220)}`);
  }
  return (await res.json()) as T;
}

async function listFolderChildren(
  accessToken: string,
  folderId: string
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
    }>(`https://www.googleapis.com/drive/v3/files?${params.toString()}`, accessToken);

    if (Array.isArray(data.files)) {
      items.push(...data.files);
    }
    pageToken = data.nextPageToken || '';
  } while (pageToken);

  return items;
}

export async function walkDriveRepository(params: {
  accessToken: string;
  rootFolderId: string;
  previousChangeToken?: string;
}): Promise<DriveWalkResult> {
  const { accessToken, rootFolderId } = params;
  if (!isValidDriveId(rootFolderId)) {
    throw new Error('معرف مجلد Google Drive غير صالح.');
  }

  const rootMeta = await driveJsonFetch<DriveRemoteItem>(
    `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(rootFolderId)}?fields=id,name,mimeType,webViewLink&supportsAllDrives=true`,
    accessToken
  );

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

    const children = await listFolderChildren(accessToken, current.id);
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
        if (isGoogleWorkspaceDoc(mimeType)) {
          url = `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(driveFileId)}/export?mimeType=application/pdf`;
        } else if (mimeType === 'application/vnd.google-apps.spreadsheet') {
          url = `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(driveFileId)}/export?mimeType=application/vnd.openxmlformats-officedocument.spreadsheetml.sheet`;
        } else {
          url = `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(driveFileId)}?alt=media&supportsAllDrives=true`;
        }
        response = await fetch(url, {
          headers: { Authorization: `Bearer ${accessToken}` },
        });
      }

      // Public / open Drive link fallback when no user token is active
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
              // Check direct Google Docs PDF export for public Docs/Slides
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
