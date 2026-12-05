import { DriveApiError } from './driveClient';
import { getCachedDriveAccessToken } from './firebaseClient';
import type {
  AiFileKnowledge,
  AiQueryResponse,
  AiScanStatus,
  BatchReportItem,
  DeletedDuplicateEntry,
  DeletedTombstoneEntry,
  DriveFolderItem,
  DriveSyncResponse,
  GitHubWorkflowRunInfo,
  OrganizedFile,
} from '../types/organizer';

export interface UploadProgressInfo {
  fileIndex: number;
  totalFiles: number;
  fileName: string;
  percent: number;
  phase: 'uploading' | 'processing';
}

export interface GitHubConfigPublicInfo {
  configured: boolean;
  owner: string;
  repo: string;
  workflow: string;
  batchSize: number;
  activeRuns: GitHubWorkflowRunInfo[];
}

const CHUNK_SIZE = 4 * 1024 * 1024; // 4 MB chunks

function getAuthHeaders(extra?: Record<string, string>): Record<string, string> {
  const token = getCachedDriveAccessToken();
  return {
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
    ...(extra || {}),
  };
}

async function handleJsonResponse<T>(res: Response): Promise<T> {
  const rawText = await res.text();
  if (!res.ok) {
    let message = '';
    let activationUrl: string | undefined;
    try {
      const data = JSON.parse(rawText) as { error?: unknown; activationUrl?: unknown };
      if (data && typeof data.error === 'string' && data.error.trim()) {
        message = data.error;
      }
      if (data && typeof data.activationUrl === 'string' && data.activationUrl.trim()) {
        activationUrl = data.activationUrl.trim();
      }
    } catch {
      // Non-JSON response
    }
    if (!message) {
      if (res.status === 413) {
        message = 'حجم الطلب يتجاوز الحد المسموح به، يرجى إعادة المحاولة.';
      } else if (res.status === 502 || res.status === 504) {
        message = 'انتهت مهلة الاتصال بالخادم أثناء معالجة الملف، يرجى المحاولة مرة أخرى.';
      } else {
        message = `حدث خطأ في الخادم (رمز ${res.status}).`;
      }
    }
    if (activationUrl) {
      throw new DriveApiError(message, { status: res.status, activationUrl });
    }
    throw new Error(message);
  }
  return JSON.parse(rawText) as T;
}

export async function syncDriveWorkspaceApi(params: {
  rootFolderId: string;
  previousChangeToken?: string;
  existingFiles: OrganizedFile[];
  tombstones: DeletedTombstoneEntry[];
  preferGitHubActions?: boolean;
  isPublicRepo?: boolean;
  skipAutoAnalysis?: boolean;
}): Promise<DriveSyncResponse> {
  const res = await fetch('/api/drive/sync', {
    method: 'POST',
    headers: getAuthHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify(params),
  });
  return handleJsonResponse<DriveSyncResponse>(res);
}

export async function createDriveFolderApi(
  name: string,
  parentFolderId: string
): Promise<DriveFolderItem> {
  const res = await fetch('/api/drive/folders', {
    method: 'POST',
    headers: getAuthHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify({ name, parentFolderId }),
  });
  return handleJsonResponse<DriveFolderItem>(res);
}

export async function renameOrMoveDriveFileApi(
  driveFileId: string,
  updates: {
    fileId: string;
    newName?: string;
    addParentId?: string;
    removeParentId?: string;
    nextFolderName?: string;
  }
): Promise<{ ok: boolean; finalName: string; folderName: string }> {
  const res = await fetch(`/api/drive/files/${encodeURIComponent(driveFileId)}`, {
    method: 'PATCH',
    headers: getAuthHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify(updates),
  });
  return handleJsonResponse<{ ok: boolean; finalName: string; folderName: string }>(res);
}

export async function deleteDriveFileApi(
  driveFileId: string,
  fileId: string
): Promise<{ ok: boolean }> {
  const res = await fetch(
    `/api/drive/files/${encodeURIComponent(driveFileId)}?fileId=${encodeURIComponent(fileId)}`,
    {
      method: 'DELETE',
      headers: getAuthHeaders(),
    }
  );
  return handleJsonResponse<{ ok: boolean }>(res);
}

export async function uploadSingleFileToDriveChunked(
  file: File,
  options: {
    fileIndex: number;
    totalFiles: number;
    rootFolderId: string;
    targetFolder?: string;
    knownFolders: DriveFolderItem[];
    existingFiles: OrganizedFile[];
    preferGitHubActions?: boolean;
    onProgress?: (info: UploadProgressInfo) => void;
  }
): Promise<{
  file?: OrganizedFile;
  createdFolder?: DriveFolderItem;
  duplicate?: DeletedDuplicateEntry;
  item: BatchReportItem;
}> {
  const {
    fileIndex,
    totalFiles,
    rootFolderId,
    targetFolder,
    knownFolders,
    existingFiles,
    preferGitHubActions,
    onProgress,
  } = options;
  const totalChunks = Math.max(1, Math.ceil(file.size / CHUNK_SIZE));

  onProgress?.({
    fileIndex: fileIndex + 1,
    totalFiles,
    fileName: file.name,
    percent: 0,
    phase: 'uploading',
  });

  const initRes = await fetch('/api/uploads/init', {
    method: 'POST',
    headers: getAuthHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify({
      fileName: file.name,
      totalSize: file.size,
      totalChunks,
      mimeType: file.type || 'application/octet-stream',
    }),
  });
  const { uploadId } = await handleJsonResponse<{ uploadId: string }>(initRes);

  for (let chunkIndex = 0; chunkIndex < totalChunks; chunkIndex++) {
    const start = chunkIndex * CHUNK_SIZE;
    const end = Math.min(file.size, start + CHUNK_SIZE);
    const chunkBlob = file.slice(start, end);

    let lastErr: unknown;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const fd = new FormData();
        fd.append('uploadId', uploadId);
        fd.append('chunkIndex', String(chunkIndex));
        fd.append('chunk', chunkBlob, `chunk_${chunkIndex}`);

        const chunkRes = await fetch('/api/uploads/chunk', {
          method: 'POST',
          headers: getAuthHeaders(),
          body: fd,
        });
        await handleJsonResponse<{ ok: boolean }>(chunkRes);
        lastErr = null;
        break;
      } catch (err) {
        lastErr = err;
      }
    }
    if (lastErr) throw lastErr;

    onProgress?.({
      fileIndex: fileIndex + 1,
      totalFiles,
      fileName: file.name,
      percent: Math.round(((chunkIndex + 1) / totalChunks) * 100),
      phase: 'uploading',
    });
  }

  onProgress?.({
    fileIndex: fileIndex + 1,
    totalFiles,
    fileName: file.name,
    percent: 100,
    phase: 'processing',
  });

  const completeRes = await fetch('/api/drive/upload-complete', {
    method: 'POST',
    headers: getAuthHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify({
      uploadId,
      rootFolderId,
      originalName: file.name,
      mimeType: file.type || 'application/octet-stream',
      targetFolder: targetFolder && targetFolder !== 'AUTO' ? targetFolder : 'AUTO',
      knownFolders,
      existingFiles,
      preferGitHubActions: preferGitHubActions !== false,
    }),
  });

  return handleJsonResponse<{
    file?: OrganizedFile;
    createdFolder?: DriveFolderItem;
    duplicate?: DeletedDuplicateEntry;
    item: BatchReportItem;
  }>(completeRes);
}

export function getFilePreviewUrl(file: OrganizedFile): string {
  const driveId = file.driveFileId || file.id;
  const params = new URLSearchParams({
    mimeType: file.mimeType || 'application/octet-stream',
    name: file.finalName || 'file',
  });
  return `/api/drive/preview/${encodeURIComponent(driveId)}?${params.toString()}`;
}

export function getFileDownloadUrl(file: OrganizedFile): string {
  const driveId = file.driveFileId || file.id;
  const params = new URLSearchParams({
    mimeType: file.mimeType || 'application/octet-stream',
    name: file.finalName || 'file',
  });
  return `/api/drive/download/${encodeURIComponent(driveId)}?${params.toString()}`;
}

export async function fetchDriveBlobObjectUrl(
  file: OrganizedFile,
  mode: 'preview' | 'download' = 'preview'
): Promise<string> {
  const url = mode === 'download' ? getFileDownloadUrl(file) : getFilePreviewUrl(file);
  const res = await fetch(url, {
    headers: getAuthHeaders(),
  });
  if (!res.ok) {
    throw new Error('تعذر جلب الملف من Google Drive.');
  }
  const blob = await res.blob();
  return URL.createObjectURL(blob);
}

export async function triggerAuthenticatedFileDownload(file: OrganizedFile): Promise<void> {
  const objectUrl = await fetchDriveBlobObjectUrl(file, 'download');
  try {
    const a = document.createElement('a');
    a.href = objectUrl;
    a.download = file.finalName || 'file';
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
  } finally {
    window.setTimeout(() => URL.revokeObjectURL(objectUrl), 15000);
  }
}

export async function triggerZipArchiveDownload(
  files: OrganizedFile[],
  archiveName: string
): Promise<void> {
  const res = await fetch('/api/drive/zip', {
    method: 'POST',
    headers: getAuthHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify({
      archiveName,
      files: files.map((f) => ({
        driveFileId: f.driveFileId || f.id,
        finalName: f.finalName,
        folderName: f.folderName,
        mimeType: f.mimeType,
      })),
    }),
  });
  if (!res.ok) {
    throw new Error('تعذر إنشاء الأرشيف المضغوط.');
  }
  const blob = await res.blob();
  const objectUrl = URL.createObjectURL(blob);
  try {
    const a = document.createElement('a');
    a.href = objectUrl;
    a.download = `${archiveName}.zip`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
  } finally {
    window.setTimeout(() => URL.revokeObjectURL(objectUrl), 15000);
  }
}

export async function fetchFilePreviewText(
  file: OrganizedFile
): Promise<{ text: string; truncated: boolean }> {
  const driveId = file.driveFileId || file.id;
  const params = new URLSearchParams({
    mimeType: file.mimeType || 'application/octet-stream',
    name: file.finalName || 'file',
  });
  const res = await fetch(`/api/drive/preview-text/${encodeURIComponent(driveId)}?${params.toString()}`, {
    headers: getAuthHeaders(),
  });
  return handleJsonResponse<{ text: string; truncated: boolean }>(res);
}

export async function fetchAnalysisStatus(): Promise<AiScanStatus> {
  const res = await fetch('/api/analysis/status', {
    cache: 'no-store',
    headers: getAuthHeaders(),
  });
  return handleJsonResponse<AiScanStatus>(res);
}

export async function enqueueAnalysisFiles(
  files: OrganizedFile[],
  preferGitHubActions = true,
  force = false
): Promise<{ engine: 'local' | 'github_actions'; queuedCount: number; status: AiScanStatus }> {
  const res = await fetch('/api/analysis/enqueue', {
    method: 'POST',
    headers: getAuthHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify({
      preferGitHubActions,
      force,
      files: files.map((f) => ({
        fileId: f.id,
        driveFileId: f.driveFileId || f.id,
        fileName: f.finalName,
        folderName: f.folderName,
        mimeType: f.mimeType,
        sizeBytes: f.sizeBytes,
        sha256: f.sha256 || f.md5Checksum || f.id,
      })),
    }),
  });
  return handleJsonResponse<{ engine: 'local' | 'github_actions'; queuedCount: number; status: AiScanStatus }>(
    res
  );
}

export async function stopAllAnalysisApi(): Promise<{
  ok: boolean;
  clearedQueueCount: number;
  cancelledGitHubRuns: number;
  status: AiScanStatus;
}> {
  const res = await fetch('/api/analysis/stop', {
    method: 'POST',
    headers: getAuthHeaders({ 'Content-Type': 'application/json' }),
  });
  return handleJsonResponse<{
    ok: boolean;
    clearedQueueCount: number;
    cancelledGitHubRuns: number;
    status: AiScanStatus;
  }>(res);
}

export async function syncKnowledgeRecordsToServer(
  files: OrganizedFile[],
  options?: { repoId?: string; explicitClear?: boolean }
): Promise<AiScanStatus> {
  const res = await fetch('/api/ai/sync-records', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      repoId: options?.repoId,
      explicitClear: options?.explicitClear === true,
      entries: files.map((f) => ({
        file: {
          id: f.id,
          driveFileId: f.driveFileId || f.id,
          originalName: f.originalName,
          finalName: f.finalName,
          folderId: f.folderId,
          folderName: f.folderName,
          sizeBytes: f.sizeBytes,
          mimeType: f.mimeType,
          sha256: f.sha256 || f.md5Checksum || f.id,
          md5Checksum: f.md5Checksum,
          driveModifiedTime: f.driveModifiedTime,
          namingStatus: f.namingStatus,
          summary: f.summary,
          classificationReason: f.classificationReason,
          analysisStatus: f.analysisStatus,
          analysisProgress: f.analysisProgress,
          analysisEngine: f.analysisEngine,
          addedAt: f.addedAt,
          batchId: f.batchId,
        },
        knowledge: {
          aiSummary: f.aiSummary || f.summary,
          extractedTitle: f.extractedTitle || f.finalName,
          keyIdeas: f.keyIdeas || [],
          keywords: f.keywords || [],
          folderComparison: f.folderComparison || '',
          searchableExcerpt: f.searchableExcerpt || '',
          pageCount: f.pageCount || 0,
          pagesRead: f.pagesRead || 0,
          analyzed: f.analysisStatus === 'completed',
        },
      })),
    }),
  });
  return handleJsonResponse<AiScanStatus>(res);
}

export async function askLocalAi(
  queryText: string,
  folderFilter?: string
): Promise<AiQueryResponse> {
  const res = await fetch('/api/ai/ask', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      query: queryText,
      folderFilter: folderFilter && folderFilter !== 'ALL' ? folderFilter : undefined,
      limit: 8,
    }),
  });
  return handleJsonResponse<AiQueryResponse>(res);
}

export async function fetchFileKnowledge(fileId: string): Promise<AiFileKnowledge> {
  const res = await fetch(`/api/ai/knowledge/${encodeURIComponent(fileId)}`);
  return handleJsonResponse<AiFileKnowledge>(res);
}

export async function fetchGitHubConfig(): Promise<GitHubConfigPublicInfo> {
  const res = await fetch('/api/github/config', { cache: 'no-store' });
  return handleJsonResponse<GitHubConfigPublicInfo>(res);
}

export async function saveGitHubConfig(config: {
  owner?: string;
  repo?: string;
  workflow?: string;
  token?: string;
  publicAppUrl?: string;
}): Promise<GitHubConfigPublicInfo> {
  const res = await fetch('/api/github/config', {
    method: 'POST',
    headers: getAuthHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify(config),
  });
  return handleJsonResponse<GitHubConfigPublicInfo>(res);
}
