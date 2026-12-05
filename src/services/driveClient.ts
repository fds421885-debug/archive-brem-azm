import type { DriveBrowserFolder } from '../types/organizer';

export function extractDriveFolderId(input: string): string {
  const trimmed = input.trim();
  if (!trimmed) return '';
  // Match https://drive.google.com/drive/folders/<ID> or ?id=<ID>
  const folderMatch = trimmed.match(/\/folders\/([a-zA-Z0-9_-]{10,})/);
  if (folderMatch) return folderMatch[1];
  const idParamMatch = trimmed.match(/[?&]id=([a-zA-Z0-9_-]{10,})/);
  if (idParamMatch) return idParamMatch[1];
  if (/^[a-zA-Z0-9_-]{10,}$/.test(trimmed)) return trimmed;
  return '';
}

export async function listMyDriveFolders(
  accessToken: string,
  parentId = 'root',
  search = ''
): Promise<DriveBrowserFolder[]> {
  const clauses = [
    `mimeType = 'application/vnd.google-apps.folder'`,
    `trashed = false`,
  ];
  if (search.trim()) {
    const escaped = search.trim().replace(/'/g, "\\'");
    clauses.push(`name contains '${escaped}'`);
  } else if (parentId) {
    clauses.push(`'${parentId}' in parents`);
  }

  const params = new URLSearchParams({
    q: clauses.join(' and '),
    fields: 'files(id,name,modifiedTime,shared,webViewLink)',
    orderBy: 'modifiedTime desc',
    pageSize: '60',
    includeItemsFromAllDrives: 'true',
    supportsAllDrives: 'true',
  });

  const res = await fetch(`https://www.googleapis.com/drive/v3/files?${params.toString()}`, {
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new Error(`تعذر قراءة مجلدات Google Drive (${res.status}): ${errText.slice(0, 160)}`);
  }
  const data = (await res.json()) as { files?: DriveBrowserFolder[] };
  return data.files || [];
}

export async function getDriveFolderMetadata(
  accessToken: string,
  folderId: string
): Promise<DriveBrowserFolder> {
  const params = new URLSearchParams({
    fields: 'id,name,mimeType,shared,webViewLink',
    supportsAllDrives: 'true',
  });
  const res = await fetch(
    `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(folderId)}?${params.toString()}`,
    {
      headers: { Authorization: `Bearer ${accessToken}` },
    }
  );
  if (!res.ok) {
    throw new Error('تعذر الوصول إلى المجلد المحدد على Google Drive. تأكد من الرابط أو الصلاحيات.');
  }
  return (await res.json()) as DriveBrowserFolder;
}

export async function createFolderOnDrive(
  accessToken: string,
  name: string,
  parentFolderId: string
): Promise<DriveBrowserFolder> {
  const res = await fetch(
    'https://www.googleapis.com/drive/v3/files?supportsAllDrives=true&fields=id,name,webViewLink',
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        name,
        mimeType: 'application/vnd.google-apps.folder',
        parents: parentFolderId ? [parentFolderId] : undefined,
      }),
    }
  );
  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new Error(`تعذر إنشاء المجلد على Google Drive: ${errText.slice(0, 140)}`);
  }
  return (await res.json()) as DriveBrowserFolder;
}

export async function renameOrMoveDriveFileClient(
  accessToken: string,
  driveFileId: string,
  options: { newName?: string; addParentId?: string; removeParentId?: string }
): Promise<void> {
  const params = new URLSearchParams({ supportsAllDrives: 'true' });
  if (options.addParentId) params.set('addParents', options.addParentId);
  if (options.removeParentId && options.removeParentId !== options.addParentId) {
    params.set('removeParents', options.removeParentId);
  }

  const res = await fetch(
    `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(driveFileId)}?${params.toString()}`,
    {
      method: 'PATCH',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(options.newName ? { name: options.newName } : {}),
    }
  );
  if (!res.ok) {
    throw new Error(`تعذر تحديث الملف على Google Drive (${res.status}).`);
  }
}
