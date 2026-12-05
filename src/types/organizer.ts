export type FileNamingStatus = 'renamed_after_review' | 'kept_original_name';

export type FileAnalysisStatus =
  | 'queued'
  | 'downloading'
  | 'analyzing'
  | 'completed'
  | 'failed';

export type AnalysisEngineType = 'local' | 'github_actions';

export interface OrganizedFile {
  id: string;
  driveFileId: string;
  originalName: string;
  finalName: string;
  folderId: string;
  folderName: string;
  sizeBytes: number;
  mimeType: string;
  sha256: string;
  md5Checksum?: string;
  driveModifiedTime?: string;
  namingStatus: FileNamingStatus;
  summary: string;
  classificationReason: string;
  aiSummary?: string;
  extractedTitle?: string;
  searchableExcerpt?: string;
  keyIdeas?: string[];
  keywords?: string[];
  folderComparison?: string;
  pageCount?: number;
  pagesRead?: number;
  analysisStatus: FileAnalysisStatus;
  analysisProgress: number;
  analysisStage?: string;
  analysisEngine: AnalysisEngineType;
  addedAt: string;
  batchId: string;
  ownerUid?: string;
}

export interface DriveFolderItem {
  id: string;
  driveFolderId: string;
  name: string;
  parentDriveId?: string;
}

export interface LinkedRepositoryConfig {
  id: string;
  driveFolderId: string;
  driveFolderName: string;
  driveFolderUrl?: string;
  isPublic: boolean;
  ownerUid: string;
  driveChangeToken?: string;
  githubOwner?: string;
  githubRepo?: string;
  githubWorkflow?: string;
  lastSyncedAt?: string;
}

export interface DeletedDuplicateEntry {
  id: string;
  originalName: string;
  sizeBytes: number;
  sha256: string;
  matchedFileId: string;
  matchedFileName: string;
  matchedFolderName: string;
  duplicateType: 'exact_hash' | 'content_duplicate';
  reason: string;
  detectedAt: string;
  batchId: string;
}

export interface DeletedTombstoneEntry {
  id: string;
  driveFileId: string;
  finalName: string;
}

export interface BatchReportItem {
  originalName: string;
  status: 'renamed_after_review' | 'kept_original_name' | 'deleted_duplicate';
  finalName: string | null;
  folderName: string | null;
  matchedDuplicateName: string | null;
  summary: string;
  reason: string;
  fileId: string | null;
  sizeBytes: number;
}

export interface WorkspaceSnapshot {
  folders: string[];
  folderItems: DriveFolderItem[];
  files: OrganizedFile[];
  deletedDuplicates: DeletedDuplicateEntry[];
  lastBatchReport: BatchReportItem[];
}

export interface RelatedSiblingFile {
  fileId: string;
  fileName: string;
  similarity: number;
  sharedTopics: string[];
}

export interface AiFileKnowledge {
  fileId: string;
  sha256: string;
  finalName: string;
  folderName: string;
  pageCount: number;
  pagesRead: number;
  extractedTitle: string;
  aiSummary: string;
  keyIdeas: string[];
  keywords: string[];
  folderComparison: string;
  relatedFiles: RelatedSiblingFile[];
  searchableExcerpt?: string;
  analyzedAt: string;
}

export interface LiveFileProgressTask {
  fileId: string;
  driveFileId: string;
  fileName: string;
  folderName: string;
  status: FileAnalysisStatus;
  progress: number;
  stage: string;
  pagesRead: number;
  totalPages: number;
  engine: AnalysisEngineType;
  startedAt: number;
  updatedAt: number;
  completedAt?: number;
  errorMessage?: string;
  result?: {
    summary: string;
    aiSummary: string;
    extractedTitle: string;
    keyIdeas: string[];
    keywords: string[];
    searchableExcerpt: string;
    pageCount: number;
    pagesRead: number;
    folderComparison: string;
    sizeBytes?: number;
  };
}

export interface AiScanStatus {
  totalFiles: number;
  indexedCount: number;
  deepScannedCount: number;
  pendingCount: number;
  isScanning: boolean;
  currentFileName: string | null;
  progressPercent: number;
  lastScanAt: string | null;
  dbSizeBytes: number;
  queuedRemaining?: number;
  activeTasks: LiveFileProgressTask[];
  githubConfigured: boolean;
  githubBatchSize: number;
  activeWorkflowRuns: GitHubWorkflowRunInfo[];
}

export interface GitHubWorkflowRunInfo {
  id: number;
  status: string;
  conclusion: string | null;
  htmlUrl: string;
  createdAt: string;
  batchLabel?: string;
}

export interface AiSearchMatch {
  fileId: string;
  finalName: string;
  originalName: string;
  folderName: string;
  sizeBytes: number;
  mimeType: string;
  score: number;
  confidence: number;
  extractedTitle: string;
  aiSummary: string;
  keyIdeas: string[];
  keywords: string[];
  folderComparison: string;
  relatedFiles: RelatedSiblingFile[];
  pagesRead: number;
  pageCount: number;
  matchedSnippet: string;
  matchReason: string;
}

export interface AiQueryResponse {
  query: string;
  detectedFolderHint: string | null;
  answer: string;
  durationMs: number;
  totalIndexed: number;
  results: AiSearchMatch[];
}

export interface DriveBrowserFolder {
  id: string;
  name: string;
  modifiedTime?: string;
  shared?: boolean;
  webViewLink?: string;
}

export interface DriveSyncResponse {
  repository: {
    driveFolderId: string;
    driveFolderName: string;
    driveFolderUrl?: string;
    driveChangeToken?: string;
    lastSyncedAt: string;
  };
  folders: DriveFolderItem[];
  upsertedFiles: OrganizedFile[];
  renamedFiles: Array<{
    id: string;
    driveFileId: string;
    finalName: string;
    originalName: string;
    folderId: string;
    folderName: string;
    mimeType?: string;
    sizeBytes?: number;
    summary?: string;
    classificationReason?: string;
  }>;
  deletedFileIds: string[];
  deletedDriveFileIds: string[];
  queuedForAnalysis: number;
  analysisEngine: AnalysisEngineType;
}
