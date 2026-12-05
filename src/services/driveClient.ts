import type { DriveBrowserFolder } from '../types/organizer';

export class DriveApiError extends Error {
  status: number;
  activationUrl?: string;
  projectId?: string;

  constructor(
    message: string,
    options: { status: number; activationUrl?: string; projectId?: string }
  ) {
    super(message);
    this.name = 'DriveApiError';
    this.status = options.status;
    this.activationUrl = options.activationUrl;
    this.projectId = options.projectId;
  }
}

export function extractActivationUrl(text: string): string | null {
  const match = text.match(/https:\/\/console\.(?:developers|cloud)\.google\.com\/[^\s"'<>\\]+/i);
  return match ? match[0].replace(/[.,;)]+$/, '') : null;
}

export function parseDriveHttpError(status: number, rawBody: string, contextLabel: string): DriveApiError {
  let rawMessage = rawBody;
  let activationUrl = extractActivationUrl(rawBody) || undefined;
  let projectId: string | undefined;

  try {
    const parsed = JSON.parse(rawBody) as {
      error?: {
        message?: string;
        errors?: Array<{ reason?: string }>;
        details?: Array<{
          reason?: string;
          metadata?: { activationUrl?: string; consumer?: string };
        }>;
      };
    };
    if (parsed?.error?.message) {
      rawMessage = parsed.error.message;
      activationUrl = activationUrl || extractActivationUrl(rawMessage) || undefined;
    }
    for (const detail of parsed?.error?.details || []) {
      if (detail?.metadata?.activationUrl) {
        activationUrl = detail.metadata.activationUrl;
      }
      if (detail?.metadata?.consumer) {
        const m = detail.metadata.consumer.match(/projects\/(\d+)/);
        if (m) projectId = m[1];
      }
    }
  } catch {
    // Plain text error body
  }

  if (!projectId) {
    const projMatch = rawMessage.match(/project\s+(\d{6,})/i);
    if (projMatch) projectId = projMatch[1];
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
    const finalUrl = activationUrl || fallbackUrl;
    return new DriveApiError(
      `خدمة Google Drive API غير مفعّلة بعد في مشروع Google Cloud${projectId ? ` (${projectId})` : ''}. قم بتفعيلها مرة واحدة فقط للأبد عبر الرابط ثم اضغط «إعادة المحاولة».`,
      { status, activationUrl: finalUrl, projectId }
    );
  }

  if (status === 401) {
    return new DriveApiError(
      'انتهت صلاحية جلسة Google Drive الحالية. اضغط على زر تسجيل الدخول بـ Google لتحديث الصلاحية.',
      { status }
    );
  }

  return new DriveApiError(`${contextLabel} (${status}): ${rawMessage.slice(0, 260)}`, {
    status,
    activationUrl,
    projectId,
  });
}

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
    throw parseDriveHttpError(res.status, errText, 'تعذر قراءة مجلدات Google Drive');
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
    const errText = await res.text().catch(() => '');
    throw parseDriveHttpError(res.status, errText, 'تعذر الوصول إلى المجلد المحدد على Google Drive');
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
    throw parseDriveHttpError(res.status, errText, 'تعذر إنشاء المجلد على Google Drive');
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
    const errText = await res.text().catch(() => '');
    throw parseDriveHttpError(res.status, errText, 'تعذر تحديث الملف على Google Drive');
  }
}
