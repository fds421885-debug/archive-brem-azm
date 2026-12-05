export type FileNamingStatus = 'renamed_after_review' | 'kept_original_name';

export interface OrganizedFile {
  id: string;
  originalName: string;
  finalName: string;
  folderName: string;
  sizeBytes: number;
  mimeType: string;
  sha256: string;
  namingStatus: FileNamingStatus;
  summary: string;
  classificationReason: string;
  addedAt: string;
  batchId: string;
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
  files: OrganizedFile[];
  deletedDuplicates: DeletedDuplicateEntry[];
  lastBatchReport: BatchReportItem[];
}

export interface SmartAuditReport {
  verifiedCount: number;
  repairedCount: number;
  importedCount: number;
  cleanedOrphanBlobs: number;
  missingCount: number;
  totalFiles: number;
  scannedAt: string;
}

export interface SmartAuditResponse {
  workspace: WorkspaceSnapshot;
  audit: SmartAuditReport;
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
  analyzedAt: string;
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
