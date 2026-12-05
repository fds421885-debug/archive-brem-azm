import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { User } from 'firebase/auth';
import {
  Archive,
  ArrowRight,
  Check,
  ChevronDown,
  Cloud,
  Download,
  Eye,
  FileText,
  Folder,
  FolderOpen,
  FolderPlus,
  FolderUp,
  Globe,
  Link2,
  Loader2,
  LogOut,
  Pencil,
  RefreshCw,
  Search,
  Settings,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import { ConfirmActionModal } from './components/ConfirmActionModal';
import { DriveConnectModal, GoogleSignInButton } from './components/DriveConnectModal';
import { FilePreviewModal } from './components/FilePreviewModal';
import { LiveSyncNotificationBar } from './components/LiveSyncNotificationBar';
import { LocalAiAssistantPanel } from './components/LocalAiAssistantPanel';
import { DriveApiError, extractActivationUrl } from './services/driveClient';
import {
  auth,
  getCachedDriveAccessToken,
  initFirebaseAuth,
  signInWithGoogleDrive,
  signOutFirebase,
} from './services/firebaseClient';
import {
  PRIMARY_REPO_ID,
  batchUpdateFileMetadataInFirestore,
  permanentlyDeleteFileInFirestore,
  recordDeletedDuplicateInFirestore,
  saveLinkedRepositoryInFirestore,
  subscribeToPrimaryRepository,
  subscribeToRepositoryWorkspace,
  syncPrivateUserProfile,
  updateFileAnalysisInFirestore,
  updateFileRenameOrMoveInFirestore,
  updateRepositoryGitHubConfig,
  updateRepositorySyncCursor,
  upsertFilesInFirestore,
  upsertFoldersInFirestore,
} from './services/firestoreSync';
import {
  askLocalAi,
  createDriveFolderApi,
  deleteDriveFileApi,
  enqueueAnalysisFiles,
  fetchAnalysisStatus,
  fetchGitHubConfig,
  type GitHubConfigPublicInfo,
  renameOrMoveDriveFileApi,
  saveGitHubConfig,
  stopAllAnalysisApi,
  syncDriveWorkspaceApi,
  syncKnowledgeRecordsToServer,
  triggerAuthenticatedFileDownload,
  triggerZipArchiveDownload,
  uploadSingleFileToDriveChunked,
  type UploadProgressInfo,
} from './services/organizerApi';
import type {
  AiQueryResponse,
  AiScanStatus,
  BatchReportItem,
  DeletedDuplicateEntry,
  DeletedTombstoneEntry,
  DriveFolderItem,
  LinkedRepositoryConfig,
  LiveFileProgressTask,
  OrganizedFile,
} from './types/organizer';

type ActiveTab = 'files' | 'report' | 'duplicates';

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb.toFixed(1)} KB`;
  return `${(kb / 1024).toFixed(2)} MB`;
}

export default function App() {
  // Firebase Auth & In-Memory Google Drive OAuth token
  const [user, setUser] = useState<User | null>(null);
  const [driveToken, setDriveToken] = useState<string | null>(null);
  const [authReady, setAuthReady] = useState(false);

  // Firestore Linked Repository & Live Workspace State (zero static seed)
  const [linkedRepo, setLinkedRepo] = useState<LinkedRepositoryConfig | null>(null);
  const [repoLoading, setRepoLoading] = useState(true);
  const [folderItems, setFolderItems] = useState<DriveFolderItem[]>([]);
  const [files, setFiles] = useState<OrganizedFile[]>([]);
  const [deletedDuplicates, setDeletedDuplicates] = useState<DeletedDuplicateEntry[]>([]);
  const [tombstones, setTombstones] = useState<DeletedTombstoneEntry[]>([]);
  const [lastBatchReport, setLastBatchReport] = useState<BatchReportItem[]>([]);

  // Navigation & Filtering
  const [activeTab, setActiveTab] = useState<ActiveTab>('files');
  const [selectedFolder, setSelectedFolder] = useState<string | 'ALL'>('ALL');
  const [searchQuery, setSearchQuery] = useState('');
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [errorActivationUrl, setErrorActivationUrl] = useState<string | null>(null);

  const presentError = useCallback((err: unknown, fallback: string) => {
    if (err instanceof DriveApiError) {
      setErrorMessage(err.message);
      setErrorActivationUrl(err.activationUrl || extractActivationUrl(err.message));
      return;
    }
    const msg = err instanceof Error ? err.message : fallback;
    setErrorMessage(msg);
    setErrorActivationUrl(extractActivationUrl(msg));
  }, []);

  // Drive Sync & Modals
  const [isSyncingDrive, setIsSyncingDrive] = useState(false);
  const [syncStatusText, setSyncStatusText] = useState<string | null>(null);
  const [driveModalOpen, setDriveModalOpen] = useState(false);
  const [githubInfo, setGithubInfo] = useState<GitHubConfigPublicInfo | null>(null);

  // Upload state
  const [pendingFiles, setPendingFiles] = useState<File[]>([]);
  const [uploadTargetFolder, setUploadTargetFolder] = useState<string>('AUTO');
  const [isProcessingBatch, setIsProcessingBatch] = useState(false);
  const [uploadProgress, setUploadProgress] = useState<UploadProgressInfo | null>(null);
  const [isDragging, setIsDragging] = useState(false);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const folderInputRef = useRef<HTMLInputElement | null>(null);

  // Folder creation & mobile drawer
  const [newFolderName, setNewFolderName] = useState('');
  const [isAddingFolder, setIsAddingFolder] = useState(false);
  const [showNewFolderInput, setShowNewFolderInput] = useState(false);
  const [mobileFoldersOpen, setMobileFoldersOpen] = useState(false);

  // Edit / Delete / Preview state
  const [editingFileId, setEditingFileId] = useState<string | null>(null);
  const [editingNameValue, setEditingNameValue] = useState('');
  const [deleteTargetFile, setDeleteTargetFile] = useState<OrganizedFile | null>(null);
  const [isDeletingFile, setIsDeletingFile] = useState(false);
  const [expandedSummaryId, setExpandedSummaryId] = useState<string | null>(null);
  const [previewFileId, setPreviewFileId] = useState<string | null>(null);
  const [downloadingZip, setDownloadingZip] = useState(false);

  // AI Knowledge Base & Live Animated Progress Tasks
  const [aiStatus, setAiStatus] = useState<AiScanStatus | null>(null);
  const [visibleTasks, setVisibleTasks] = useState<LiveFileProgressTask[]>([]);
  const [isStoppingAll, setIsStoppingAll] = useState(false);
  const [isQueryingAi, setIsQueryingAi] = useState(false);
  const [aiQueryResponse, setAiQueryResponse] = useState<AiQueryResponse | null>(null);
  const [aiError, setAiError] = useState<string | null>(null);

  // Coordination refs
  const filesRef = useRef<OrganizedFile[]>([]);
  const folderItemsRef = useRef<DriveFolderItem[]>([]);
  const tombstonesRef = useRef<DeletedTombstoneEntry[]>([]);
  const linkedRepoRef = useRef<LinkedRepositoryConfig | null>(null);
  const driveTokenRef = useRef<string | null>(null);
  const persistedCompletionsRef = useRef<Set<string>>(new Set());
  const dismissedTasksRef = useRef<Set<string>>(new Set());
  const removalTimersRef = useRef<Map<string, number>>(new Map());
  const autoEnqueuedRef = useRef<Set<string>>(new Set());
  const [isAnalysisPaused, setIsAnalysisPaused] = useState<boolean>(
    () => typeof window !== 'undefined' && window.sessionStorage.getItem('curriculum_analysis_paused') === '1'
  );
  const autoAnalysisPausedRef = useRef<boolean>(isAnalysisPaused);
  const syncingLockRef = useRef(false);

  useEffect(() => {
    filesRef.current = files;
  }, [files]);

  useEffect(() => {
    folderItemsRef.current = folderItems;
  }, [folderItems]);

  useEffect(() => {
    tombstonesRef.current = tombstones;
  }, [tombstones]);

  useEffect(() => {
    linkedRepoRef.current = linkedRepo;
  }, [linkedRepo]);

  useEffect(() => {
    driveTokenRef.current = driveToken;
  }, [driveToken]);

  // 1. Initialize Firebase Auth + GitHub Config lookup
  useEffect(() => {
    fetchGitHubConfig().then(setGithubInfo).catch(() => {});
    const unsub = initFirebaseAuth((firebaseUser, token) => {
      setUser(firebaseUser);
      setDriveToken(token || getCachedDriveAccessToken());
      setAuthReady(true);
      if (firebaseUser && firebaseUser.emailVerified) {
        void syncPrivateUserProfile(firebaseUser).catch(() => {});
      }
    });
    return () => unsub();
  }, []);

  // 2. Subscribe to Primary Repository (persisted forever in Firestore)
  useEffect(() => {
    if (!authReady) return;
    setRepoLoading(true);
    const unsub = subscribeToPrimaryRepository(user?.uid ?? null, (repo) => {
      setLinkedRepo(repo);
      setRepoLoading(false);
    });
    return () => unsub();
  }, [authReady, user?.uid]);

  // 3. Subscribe to Repository Folders, Files, Duplicates, and Tombstones in Real Time
  useEffect(() => {
    if (!linkedRepo?.id) {
      setFolderItems([]);
      setFiles([]);
      setDeletedDuplicates([]);
      setTombstones([]);
      return;
    }

    const unsub = subscribeToRepositoryWorkspace(linkedRepo.id, {
      onFolders: (nextFolders) => setFolderItems(nextFolders),
      onFiles: (nextFiles) => setFiles(nextFiles),
      onDuplicates: (nextDups) => setDeletedDuplicates(nextDups),
      onTombstones: (nextTombs) => setTombstones(nextTombs),
    });
    return () => unsub();
  }, [linkedRepo?.id]);

  // 4. Hydrate Local AI Knowledge Engine whenever Firestore files change
  const knowledgeSyncKey = useMemo(
    () =>
      files
        .map((f) => `${f.id}:${f.finalName}:${f.folderName}:${f.analysisStatus}:${(f.aiSummary || '').length}`)
        .join('|'),
    [files]
  );

  useEffect(() => {
    if (!linkedRepo?.id || filesRef.current.length === 0) return;
    syncKnowledgeRecordsToServer(filesRef.current, { repoId: linkedRepo.id })
      .then((status) => setAiStatus(status))
      .catch(() => {});
  }, [linkedRepo?.id, knowledgeSyncKey]);

  // Auto-enqueue any unanalyzed files present in Firestore (unless user explicitly stopped)
  useEffect(() => {
    if (autoAnalysisPausedRef.current) return;
    if (!linkedRepo?.id || files.length === 0) return;
    const unanalyzed = files.filter(
      (f) =>
        f.finalName !== f.driveFileId &&
        (!f.folderId || f.folderName !== f.folderId) &&
        (f.analysisStatus === 'queued' || !f.aiSummary || f.analysisStatus === 'failed') &&
        !autoEnqueuedRef.current.has(f.id)
    );
    if (unanalyzed.length === 0) return;
    // Only auto-start if we either have Drive token OR repo is public (so backend can fetch public Drive links)
    if (!driveToken && !linkedRepo.isPublic) return;

    for (const f of unanalyzed) {
      autoEnqueuedRef.current.add(f.id);
    }
    enqueueAnalysisFiles(unanalyzed, true)
      .then((res) => setAiStatus(res.status))
      .catch(() => {});
  }, [linkedRepo?.id, linkedRepo?.isPublic, files, driveToken]);

  // 5. Merge Live Analysis Tasks + Persist Finished Summaries to Firestore + Schedule Exit Animation
  const syncTasksFromStatus = useCallback((status: AiScanStatus) => {
    setAiStatus(status);
    const repo = linkedRepoRef.current;

    for (const task of status.activeTasks || []) {
      if (task.status === 'completed' && task.result) {
        autoEnqueuedRef.current.add(task.fileId);
        const completionKey = `${task.fileId}:${task.completedAt || task.updatedAt}`;
        if (!persistedCompletionsRef.current.has(completionKey)) {
          persistedCompletionsRef.current.add(completionKey);
          const resultData = task.result;
          // Immediately reflect completed book summary in UI (both signed-in & public visitors)
          setFiles((prev) =>
            prev.map((f) =>
              f.id === task.fileId
                ? {
                    ...f,
                    summary: resultData.summary,
                    aiSummary: resultData.aiSummary,
                    extractedTitle: resultData.extractedTitle,
                    searchableExcerpt: resultData.searchableExcerpt,
                    keyIdeas: resultData.keyIdeas,
                    keywords: resultData.keywords,
                    folderComparison: resultData.folderComparison,
                    pageCount: resultData.pageCount,
                    pagesRead: resultData.pagesRead,
                    sizeBytes:
                      resultData.sizeBytes && resultData.sizeBytes > 0
                        ? resultData.sizeBytes
                        : f.sizeBytes,
                    analysisStatus: 'completed',
                    analysisProgress: 100,
                    analysisStage: 'اكتمل الفهم والحفظ في قاعدة البيانات',
                    analysisEngine: task.engine,
                  }
                : f
            )
          );

          if (repo?.id && auth.currentUser?.emailVerified) {
            void updateFileAnalysisInFirestore(repo.id, task.fileId, {
              summary: resultData.summary,
              aiSummary: resultData.aiSummary,
              extractedTitle: resultData.extractedTitle,
              searchableExcerpt: resultData.searchableExcerpt,
              keyIdeas: resultData.keyIdeas,
              keywords: resultData.keywords,
              folderComparison: resultData.folderComparison,
              pageCount: resultData.pageCount,
              pagesRead: resultData.pagesRead,
              sizeBytes: resultData.sizeBytes,
              analysisStatus: 'completed',
              analysisProgress: 100,
              analysisStage: 'اكتمل الفهم والحفظ في قاعدة البيانات',
              analysisEngine: task.engine,
            }).catch((err) => console.warn('Could not persist analysis to Firestore:', err));
          }
        }

        // Keep completed checkmark ("تم ✓") visible cleanly before transitioning to next file
        if (!removalTimersRef.current.has(task.fileId)) {
          const timerId = window.setTimeout(() => {
            dismissedTasksRef.current.add(task.fileId);
            setVisibleTasks((prev) => prev.filter((t) => t.fileId !== task.fileId));
            removalTimersRef.current.delete(task.fileId);
          }, 1050);
          removalTimersRef.current.set(task.fileId, timerId);
        }
      } else if (task.status === 'queued' || task.status === 'downloading' || task.status === 'analyzing') {
        dismissedTasksRef.current.delete(task.fileId);
        const existingTimer = removalTimersRef.current.get(task.fileId);
        if (existingTimer) {
          window.clearTimeout(existingTimer);
          removalTimersRef.current.delete(task.fileId);
        }
      }
    }

    setVisibleTasks((prev) => {
      const nextById = new Map<string, LiveFileProgressTask>();
      for (const oldTask of prev) {
        if (!dismissedTasksRef.current.has(oldTask.fileId)) {
          nextById.set(oldTask.fileId, oldTask);
        }
      }
      for (const incoming of status.activeTasks || []) {
        if (!dismissedTasksRef.current.has(incoming.fileId)) {
          nextById.set(incoming.fileId, incoming);
        }
      }
      return Array.from(nextById.values()).sort((a, b) => a.startedAt - b.startedAt);
    });
  }, []);

  const hasActiveTasks = useMemo(
    () =>
      Boolean(aiStatus?.isScanning) ||
      (aiStatus?.queuedRemaining ?? 0) > 0 ||
      visibleTasks.some(
        (t) => t.status === 'queued' || t.status === 'downloading' || t.status === 'analyzing'
      ),
    [aiStatus?.isScanning, aiStatus?.queuedRemaining, visibleTasks]
  );

  // Poll /api/analysis/status rapidly while files are downloading/reading/summarizing
  useEffect(() => {
    if (!linkedRepo?.id) return;
    let active = true;
    const poll = () => {
      fetchAnalysisStatus()
        .then((st) => {
          if (active) syncTasksFromStatus(st);
        })
        .catch(() => {});
    };

    if (!hasActiveTasks) {
      return;
    }

    poll();
    const timer = window.setInterval(poll, 450);
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, [linkedRepo?.id, hasActiveTasks, syncTasksFromStatus]);

  // 6. Two-Way Google Drive Sync Function (supports authenticated 2-way sync AND public read sync)
  const runTwoWayDriveSync = useCallback(
    async (
      targetRepoId?: string,
      targetDriveFolderId?: string,
      previousToken?: string,
      quiet = false,
      forcePublicFlag?: boolean,
      userInitiated = false
    ) => {
      const repoId = targetRepoId || linkedRepoRef.current?.id;
      const rootDriveId = targetDriveFolderId || linkedRepoRef.current?.driveFolderId;
      const isPublicRepo = forcePublicFlag ?? Boolean(linkedRepoRef.current?.isPublic);
      const activeToken = driveTokenRef.current || getCachedDriveAccessToken();
      if (!repoId || !rootDriveId || (!activeToken && !isPublicRepo) || syncingLockRef.current) {
        return;
      }

      syncingLockRef.current = true;
      if (userInitiated) {
        autoAnalysisPausedRef.current = false;
        setIsAnalysisPaused(false);
        if (typeof window !== 'undefined') {
          window.sessionStorage.removeItem('curriculum_analysis_paused');
        }
      }
      if (!quiet) {
        setIsSyncingDrive(true);
        setSyncStatusText('جاري فحص التغييرات والمزامنة مع Google Drive...');
      }

      try {
        const syncRes = await syncDriveWorkspaceApi({
          rootFolderId: rootDriveId,
          previousChangeToken:
            previousToken ?? linkedRepoRef.current?.driveChangeToken ?? '',
          existingFiles: filesRef.current,
          tombstones: tombstonesRef.current,
          preferGitHubActions: true,
          isPublicRepo,
          skipAutoAnalysis: !userInitiated && autoAnalysisPausedRef.current,
        });

        const tombstoneSet = new Set(tombstonesRef.current.map((t) => t.driveFileId));
        const filteredUpserts = syncRes.upsertedFiles.filter(
          (f) => !tombstoneSet.has(f.driveFileId)
        );

        const resolvedRepoName =
          syncRes.repository.driveFolderName &&
          syncRes.repository.driveFolderName !== 'مستودع Google Drive' &&
          syncRes.repository.driveFolderName !== rootDriveId
            ? syncRes.repository.driveFolderName
            : undefined;

        if (auth.currentUser?.emailVerified) {
          await upsertFoldersInFirestore(repoId, syncRes.folders);
          if (filteredUpserts.length > 0) {
            const existingSet = new Set(filesRef.current.map((f) => f.id));
            await upsertFilesInFirestore(repoId, filteredUpserts, existingSet);
          }

          // Batch-propagate Drive-side renames, moves, and metadata repairs without re-summarizing
          if (syncRes.renamedFiles.length > 0) {
            await batchUpdateFileMetadataInFirestore(repoId, syncRes.renamedFiles).catch(() => {});
          }

          // Propagate Drive-side deletions permanently
          for (let i = 0; i < syncRes.deletedFileIds.length; i++) {
            const delId = syncRes.deletedFileIds[i];
            const delDriveId = syncRes.deletedDriveFileIds[i] || delId;
            await permanentlyDeleteFileInFirestore(
              repoId,
              delId,
              delDriveId,
              'deleted-on-drive'
            ).catch(() => {});
          }

          await updateRepositorySyncCursor(
            repoId,
            syncRes.repository.driveChangeToken || '',
            syncRes.repository.lastSyncedAt,
            resolvedRepoName
          ).catch(() => {});
        } else {
          // Read-only visitor view: reflect freshly synced & repaired Drive files in UI immediately
          if (resolvedRepoName) {
            setLinkedRepo((prev) =>
              prev && prev.id === repoId ? { ...prev, driveFolderName: resolvedRepoName } : prev
            );
          }
          if (syncRes.folders.length > 0) {
            setFolderItems(syncRes.folders);
          }
          if (
            filteredUpserts.length > 0 ||
            syncRes.renamedFiles.length > 0 ||
            syncRes.deletedFileIds.length > 0
          ) {
            const deletedSet = new Set(syncRes.deletedFileIds);
            setFiles((prev) => {
              const byId = new Map(prev.map((f) => [f.id, f]));
              for (const delId of deletedSet) {
                byId.delete(delId);
              }
              for (const repaired of syncRes.renamedFiles) {
                const cur = byId.get(repaired.id);
                if (cur) {
                  byId.set(repaired.id, {
                    ...cur,
                    finalName: repaired.finalName,
                    originalName: repaired.originalName,
                    folderId: repaired.folderId,
                    folderName: repaired.folderName,
                    mimeType: repaired.mimeType || cur.mimeType,
                    sizeBytes:
                      repaired.sizeBytes && repaired.sizeBytes > 0
                        ? repaired.sizeBytes
                        : cur.sizeBytes,
                    summary: repaired.summary || cur.summary,
                    classificationReason:
                      repaired.classificationReason || cur.classificationReason,
                  });
                }
              }
              for (const nf of filteredUpserts) {
                byId.set(nf.id, nf);
              }
              return Array.from(byId.values());
            });
          }
        }

        const status = await fetchAnalysisStatus();
        syncTasksFromStatus(status);
        setErrorMessage(null);
        setErrorActivationUrl(null);
      } catch (err) {
        if (!quiet) {
          presentError(err, 'تعذر إكمال المزامنة مع Google Drive.');
        }
      } finally {
        syncingLockRef.current = false;
        setIsSyncingDrive(false);
        setSyncStatusText(null);
      }
    },
    [syncTasksFromStatus, presentError]
  );

  // Auto two-way Drive sync on sign-in OR public repo load + periodic sync while tab is visible
  const didInitialAutoSyncRef = useRef<string>('');
  useEffect(() => {
    if (!linkedRepo?.id || !linkedRepo.driveFolderId) return;
    if (!driveToken && !linkedRepo.isPublic) return;

    const syncKey = `${linkedRepo.id}:${driveToken ? driveToken.slice(0, 16) : 'public'}`;
    if (didInitialAutoSyncRef.current !== syncKey) {
      didInitialAutoSyncRef.current = syncKey;
      void runTwoWayDriveSync(
        linkedRepo.id,
        linkedRepo.driveFolderId,
        linkedRepo.driveChangeToken,
        Boolean(!driveToken),
        linkedRepo.isPublic
      );
    }

    const timer = window.setInterval(() => {
      if (document.visibilityState === 'visible') {
        void runTwoWayDriveSync(
          linkedRepo.id,
          linkedRepo.driveFolderId,
          linkedRepo.driveChangeToken,
          true,
          linkedRepo.isPublic
        );
      }
    }, driveToken ? 30000 : 60000);

    return () => window.clearInterval(timer);
  }, [
    linkedRepo?.id,
    linkedRepo?.driveFolderId,
    linkedRepo?.driveChangeToken,
    linkedRepo?.isPublic,
    driveToken,
    runTwoWayDriveSync,
  ]);

  // Derived folder names and counts
  const folderNames = useMemo(() => {
    const names = new Set<string>();
    for (const fi of folderItems) {
      if (fi.name) names.add(fi.name);
    }
    for (const f of files) {
      if (f.folderName) names.add(f.folderName);
    }
    return Array.from(names).sort((a, b) => a.localeCompare(b, 'ar'));
  }, [folderItems, files]);

  const folderCounts = useMemo(() => {
    const counts = new Map<string, number>();
    for (const name of folderNames) counts.set(name, 0);
    for (const f of files) {
      counts.set(f.folderName, (counts.get(f.folderName) ?? 0) + 1);
    }
    return counts;
  }, [folderNames, files]);

  const filteredFiles = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return files.filter((file) => {
      if (selectedFolder !== 'ALL' && file.folderName !== selectedFolder) return false;
      if (!q) return true;
      return (
        file.finalName.toLowerCase().includes(q) ||
        file.originalName.toLowerCase().includes(q) ||
        file.folderName.toLowerCase().includes(q) ||
        (file.aiSummary || file.summary).toLowerCase().includes(q)
      );
    });
  }, [files, selectedFolder, searchQuery]);

  const renamedCount = useMemo(
    () => files.filter((f) => f.namingStatus === 'renamed_after_review').length,
    [files]
  );

  const previewFile = useMemo(
    () => files.find((f) => f.id === previewFileId) ?? null,
    [files, previewFileId]
  );

  // Handlers
  const handleGoogleSignIn = async () => {
    setErrorMessage(null);
    const { user: signedUser, accessToken } = await signInWithGoogleDrive();
    setUser(signedUser);
    setDriveToken(accessToken);
    if (signedUser.emailVerified) {
      await syncPrivateUserProfile(signedUser).catch(() => {});
    }
  };

  const handleLinkDriveFolder = async (params: {
    folderId: string;
    folderName: string;
    folderUrl?: string;
    isPublic: boolean;
    githubConfig?: { owner: string; repo: string; workflow: string; token?: string };
  }) => {
    const repoId = await saveLinkedRepositoryInFirestore({
      repoId: PRIMARY_REPO_ID,
      driveFolderId: params.folderId,
      driveFolderName: params.folderName,
      driveFolderUrl: params.folderUrl,
      isPublic: params.isPublic,
      githubOwner: params.githubConfig?.owner,
      githubRepo: params.githubConfig?.repo,
      githubWorkflow: params.githubConfig?.workflow,
    });

    if (params.githubConfig?.owner && params.githubConfig?.repo) {
      const gh = await saveGitHubConfig({
        owner: params.githubConfig.owner,
        repo: params.githubConfig.repo,
        workflow: params.githubConfig.workflow,
        token: params.githubConfig.token,
        publicAppUrl: window.location.origin,
      }).catch(() => null);
      if (gh) setGithubInfo(gh);
    }

    await runTwoWayDriveSync(repoId, params.folderId, '', false, params.isPublic, true);
  };

  const handleSaveGitHubOnly = async (config: {
    owner: string;
    repo: string;
    workflow: string;
    token?: string;
    publicAppUrl?: string;
  }) => {
    const updated = await saveGitHubConfig(config);
    setGithubInfo(updated);
    if (linkedRepo?.id) {
      await updateRepositoryGitHubConfig(linkedRepo.id, {
        githubOwner: updated.owner,
        githubRepo: updated.repo,
        githubWorkflow: updated.workflow,
      }).catch(() => {});
    }
  };

  const handleFilesSelected = (incoming: FileList | File[]) => {
    const list = Array.from(incoming).filter(
      (f) => f.name !== '.DS_Store' && f.name.toLowerCase() !== 'thumbs.db' && !f.name.startsWith('._')
    );
    if (list.length === 0) return;
    setPendingFiles((prev) => [...prev, ...list]);
    setErrorMessage(null);
  };

  const handleProcessUpload = async () => {
    if (pendingFiles.length === 0 || isProcessingBatch) return;
    if (!linkedRepo) {
      setDriveModalOpen(true);
      return;
    }
    if (!driveToken) {
      setErrorMessage('يرجى تسجيل الدخول بحساب Google لمنح صلاحية الرفع المباشر إلى Google Drive.');
      setDriveModalOpen(true);
      return;
    }

    autoAnalysisPausedRef.current = false;
    setIsAnalysisPaused(false);
    if (typeof window !== 'undefined') {
      window.sessionStorage.removeItem('curriculum_analysis_paused');
    }
    setIsProcessingBatch(true);
    setUploadProgress(null);
    setErrorMessage(null);

    const batchItems: BatchReportItem[] = [];
    let completedCount = 0;

    try {
      for (let i = 0; i < pendingFiles.length; i++) {
        const res = await uploadSingleFileToDriveChunked(pendingFiles[i], {
          fileIndex: i,
          totalFiles: pendingFiles.length,
          rootFolderId: linkedRepo.driveFolderId,
          targetFolder: uploadTargetFolder,
          knownFolders: folderItemsRef.current,
          existingFiles: filesRef.current,
          preferGitHubActions: true,
          onProgress: (info) => setUploadProgress(info),
        });

        batchItems.push(res.item);

        if (res.createdFolder) {
          await upsertFoldersInFirestore(linkedRepo.id, [res.createdFolder]);
        }
        if (res.duplicate) {
          await recordDeletedDuplicateInFirestore(linkedRepo.id, res.duplicate);
        }
        if (res.file) {
          const existingSet = new Set(filesRef.current.map((f) => f.id));
          await upsertFilesInFirestore(linkedRepo.id, [res.file], existingSet);
          const st = await fetchAnalysisStatus();
          syncTasksFromStatus(st);
        }
        completedCount = i + 1;
      }

      setLastBatchReport(batchItems);
      setPendingFiles([]);
      if (uploadTargetFolder !== 'AUTO') {
        setSelectedFolder(uploadTargetFolder);
        setActiveTab('files');
      } else {
        setActiveTab('report');
      }
    } catch (err) {
      if (completedCount > 0) {
        setPendingFiles((prev) => prev.slice(completedCount));
      }
      setErrorMessage(err instanceof Error ? err.message : 'تعذر رفع الملفات إلى Google Drive.');
    } finally {
      setIsProcessingBatch(false);
      setUploadProgress(null);
    }
  };

  const handleCreateFolder = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = newFolderName.trim();
    if (!trimmed || isAddingFolder || !linkedRepo) return;
    if (!driveToken) {
      setErrorMessage('سجّل الدخول بحساب Google أولاً لإنشاء مجلد جديد في Google Drive.');
      setDriveModalOpen(true);
      return;
    }
    setIsAddingFolder(true);
    setErrorMessage(null);
    try {
      const created = await createDriveFolderApi(trimmed, linkedRepo.driveFolderId);
      await upsertFoldersInFirestore(linkedRepo.id, [created]);
      setNewFolderName('');
      setShowNewFolderInput(false);
      setSelectedFolder(created.name);
      setActiveTab('files');
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : 'تعذر إنشاء المجلد على Google Drive.');
    } finally {
      setIsAddingFolder(false);
    }
  };

  const handleSaveRename = async (file: OrganizedFile) => {
    const trimmed = editingNameValue.trim();
    if (!trimmed || !linkedRepo) return;
    if (!driveToken) {
      setErrorMessage('يرجى تسجيل الدخول بحساب Google لتحديث اسم الملف في Drive.');
      setDriveModalOpen(true);
      return;
    }
    try {
      const res = await renameOrMoveDriveFileApi(file.driveFileId || file.id, {
        fileId: file.id,
        newName: trimmed,
      });
      await updateFileRenameOrMoveInFirestore(linkedRepo.id, file.id, {
        finalName: res.finalName || trimmed,
        folderId: file.folderId,
        folderName: file.folderName,
        namingStatus: 'renamed_after_review',
      });
      setEditingFileId(null);
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : 'تعذر تعديل اسم الملف.');
    }
  };

  const handleChangeFolder = async (fileId: string, nextFolderName: string) => {
    const file = files.find((f) => f.id === fileId);
    if (!file || !linkedRepo) return;
    if (!driveToken) {
      setErrorMessage('يرجى تسجيل الدخول بحساب Google لنقل الملف على Drive.');
      setDriveModalOpen(true);
      return;
    }
    const targetFolderObj = folderItems.find((fi) => fi.name === nextFolderName);
    if (!targetFolderObj) {
      setErrorMessage('تعذر العثور على معرف المجلد المستهدف على Drive.');
      return;
    }
    try {
      await renameOrMoveDriveFileApi(file.driveFileId || file.id, {
        fileId: file.id,
        addParentId: targetFolderObj.driveFolderId,
        removeParentId: file.folderId || undefined,
        nextFolderName,
      });
      await updateFileRenameOrMoveInFirestore(linkedRepo.id, file.id, {
        finalName: file.finalName,
        folderId: targetFolderObj.driveFolderId,
        folderName: nextFolderName,
        namingStatus: file.namingStatus,
      });
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : 'تعذر نقل الملف إلى المجلد الجديد.');
    }
  };

  const handleConfirmPermanentDelete = async () => {
    if (!deleteTargetFile || !linkedRepo || isDeletingFile) return;
    if (!driveToken) {
      setErrorMessage('يرجى تسجيل الدخول بحساب Google لحذف الملف نهائياً من Drive.');
      setDeleteTargetFile(null);
      setDriveModalOpen(true);
      return;
    }
    setIsDeletingFile(true);
    setErrorMessage(null);
    try {
      await deleteDriveFileApi(deleteTargetFile.driveFileId || deleteTargetFile.id, deleteTargetFile.id);
      await permanentlyDeleteFileInFirestore(
        linkedRepo.id,
        deleteTargetFile.id,
        deleteTargetFile.driveFileId || deleteTargetFile.id,
        deleteTargetFile.finalName
      );
      setDeleteTargetFile(null);
      if (previewFileId === deleteTargetFile.id) {
        setPreviewFileId(null);
      }
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : 'تعذر حذف الملف نهائياً.');
    } finally {
      setIsDeletingFile(false);
    }
  };

  const handleAskLocalAi = async (queryText: string, folderFilter: string) => {
    setIsQueryingAi(true);
    setAiError(null);
    try {
      if (filesRef.current.length > 0 && (!aiStatus || aiStatus.indexedCount === 0)) {
        await syncKnowledgeRecordsToServer(filesRef.current, {
          repoId: linkedRepoRef.current?.id,
        }).catch(() => null);
      }
      const res = await askLocalAi(queryText, folderFilter);
      setAiQueryResponse(res);
    } catch (err) {
      setAiError(err instanceof Error ? err.message : 'تعذر البحث في قاعدة المعرفة.');
    } finally {
      setIsQueryingAi(false);
    }
  };

  const handleTriggerAiSync = async (forceAll = false) => {
    setAiError(null);
    autoAnalysisPausedRef.current = false;
    setIsAnalysisPaused(false);
    if (typeof window !== 'undefined') {
      window.sessionStorage.removeItem('curriculum_analysis_paused');
    }
    autoEnqueuedRef.current.clear();
    const pending = files.filter((f) => f.analysisStatus !== 'completed' || !f.aiSummary);
    const targets = forceAll || pending.length === 0 ? files : pending;
    if (targets.length === 0) return;
    try {
      const res = await enqueueAnalysisFiles(targets, true, forceAll);
      syncTasksFromStatus(res.status);
    } catch (err) {
      setAiError(err instanceof Error ? err.message : 'تعذر تشغيل فحص وتلخيص الكتب.');
    }
  };

  const handleStopAllProcesses = useCallback(async () => {
    if (isStoppingAll) return;
    setIsStoppingAll(true);
    autoAnalysisPausedRef.current = true;
    setIsAnalysisPaused(true);
    if (typeof window !== 'undefined') {
      window.sessionStorage.setItem('curriculum_analysis_paused', '1');
    }

    // Clear all local removal timers & UI task cards right away
    for (const timerId of removalTimersRef.current.values()) {
      window.clearTimeout(timerId);
    }
    removalTimersRef.current.clear();
    setVisibleTasks([]);
    setIsSyncingDrive(false);
    setSyncStatusText(null);
    setIsProcessingBatch(false);
    setUploadProgress(null);

    try {
      const res = await stopAllAnalysisApi();
      setAiStatus(res.status);
      setFiles((prev) =>
        prev.map((f) =>
          f.analysisStatus === 'downloading' || f.analysisStatus === 'analyzing'
            ? {
                ...f,
                analysisStatus: 'queued',
                analysisProgress: 0,
                analysisStage: 'متوقف — جاهز للبدء من جديد',
              }
            : f
        )
      );
    } catch (err) {
      presentError(err, 'تعذر إيقاف العمليات الجارية.');
    } finally {
      setIsStoppingAll(false);
    }
  }, [isStoppingAll, presentError]);

  const handleDownloadFolderZip = async (folderName: string) => {
    if (downloadingZip) return;
    const folderFiles = files.filter((f) => f.folderName === folderName);
    if (folderFiles.length === 0) return;
    setDownloadingZip(true);
    try {
      await triggerZipArchiveDownload(folderFiles, folderName);
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : 'تعذر تنزيل المجلد مضغوطاً.');
    } finally {
      setDownloadingZip(false);
    }
  };

  const handleDownloadAllZip = async () => {
    if (downloadingZip || files.length === 0) return;
    setDownloadingZip(true);
    try {
      await triggerZipArchiveDownload(files, linkedRepo?.driveFolderName || 'مكتبة_Google_Drive');
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : 'تعذر تنزيل الأرشيف الكامل.');
    } finally {
      setDownloadingZip(false);
    }
  };

  return (
    <div className="min-h-screen bg-slate-50 text-slate-900 flex flex-col">
      {/* Epic Animated Live Sync & Analysis Notification Bar */}
      <LiveSyncNotificationBar
        tasks={visibleTasks}
        queuedRemaining={aiStatus?.queuedRemaining || 0}
        isSyncingDrive={isSyncingDrive}
        syncStatusText={syncStatusText}
        githubConfigured={Boolean(aiStatus?.githubConfigured || githubInfo?.configured)}
        isStopping={isStoppingAll}
        onStopAll={() => void handleStopAllProcesses()}
        onDismissTask={(fileId) => {
          dismissedTasksRef.current.add(fileId);
          setVisibleTasks((prev) => prev.filter((t) => t.fileId !== fileId));
        }}
      />

      {/* Top Header */}
      <header className="sticky top-0 z-30 bg-white border-b border-slate-200 px-3.5 sm:px-6 py-2.5 sm:py-3">
        <div className="max-w-[1440px] mx-auto flex flex-col md:flex-row md:items-center justify-between gap-2.5 md:gap-4">
          <div className="flex items-center justify-between gap-3">
            <button
              type="button"
              onClick={() => {
                setSelectedFolder('ALL');
                setActiveTab('files');
              }}
              className="text-base sm:text-lg font-bold tracking-tight text-slate-900 whitespace-nowrap shrink-0 cursor-pointer hover:text-blue-700 transition-colors"
            >
              منظّم المناهج والملفات
            </button>

            <div className="flex md:hidden items-center gap-1.5">
              {linkedRepo && (
                <button
                  type="button"
                  onClick={() =>
                    driveToken || linkedRepo.isPublic
                      ? void runTwoWayDriveSync(undefined, undefined, undefined, false, undefined, true)
                      : setDriveModalOpen(true)
                  }
                  disabled={isSyncingDrive}
                  className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-semibold text-blue-700 bg-blue-50 border border-blue-200 rounded-lg whitespace-nowrap cursor-pointer"
                >
                  <RefreshCw className={`w-3.5 h-3.5 ${isSyncingDrive ? 'animate-spin' : ''}`} />
                  <span>{driveToken || linkedRepo.isPublic ? 'مزامنة' : 'ربط Drive'}</span>
                </button>
              )}
              <button
                type="button"
                onClick={() => setDriveModalOpen(true)}
                className="p-1.5 text-slate-600 bg-slate-100 rounded-lg cursor-pointer"
                aria-label="إعدادات Drive"
              >
                <Settings className="w-4 h-4" />
              </button>
            </div>
          </div>

          <nav className="flex items-center gap-4 sm:gap-6 text-xs sm:text-sm font-medium overflow-x-auto border-t md:border-t-0 border-slate-100 pt-2 md:pt-0">
            <button
              type="button"
              onClick={() => setActiveTab('files')}
              className={`py-1 whitespace-nowrap shrink-0 border-b-2 transition-colors cursor-pointer ${
                activeTab === 'files'
                  ? 'border-blue-600 text-blue-700'
                  : 'border-transparent text-slate-600 hover:text-slate-900'
              }`}
            >
              المجلدات والملفات
            </button>
            <button
              type="button"
              onClick={() => setActiveTab('report')}
              className={`py-1 whitespace-nowrap shrink-0 border-b-2 transition-colors cursor-pointer ${
                activeTab === 'report'
                  ? 'border-blue-600 text-blue-700'
                  : 'border-transparent text-slate-600 hover:text-slate-900'
              }`}
            >
              تقرير الرفع الأخير
            </button>
            <button
              type="button"
              onClick={() => setActiveTab('duplicates')}
              className={`py-1 whitespace-nowrap shrink-0 border-b-2 transition-colors cursor-pointer ${
                activeTab === 'duplicates'
                  ? 'border-blue-600 text-blue-700'
                  : 'border-transparent text-slate-600 hover:text-slate-900'
              }`}
            >
              المكررات المحذوفة
              {deletedDuplicates.length > 0 && (
                <span className="mr-1.5 font-mono text-xs text-slate-500 tabular-nums">
                  ({deletedDuplicates.length})
                </span>
              )}
            </button>
          </nav>

          {/* Desktop Drive / Auth / ZIP Controls */}
          <div className="hidden md:flex items-center gap-2 shrink-0">
            {linkedRepo && (
              <button
                type="button"
                onClick={() =>
                  driveToken || linkedRepo.isPublic
                    ? void runTwoWayDriveSync(undefined, undefined, undefined, false, undefined, true)
                    : setDriveModalOpen(true)
                }
                disabled={isSyncingDrive}
                className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-semibold text-blue-700 bg-blue-50 border border-blue-200 rounded-lg hover:bg-blue-100 disabled:opacity-60 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${isSyncingDrive ? 'animate-spin' : ''}`} />
                <span>{isSyncingDrive ? 'جاري المزامنة...' : 'مزامنة مع درايف'}</span>
              </button>
            )}

            <button
              type="button"
              onClick={() => setDriveModalOpen(true)}
              className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium text-slate-700 bg-white border border-slate-300 rounded-lg hover:bg-slate-50 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
            >
              <Cloud className="w-3.5 h-3.5 text-blue-600" />
              <span>{linkedRepo ? linkedRepo.driveFolderName : 'ربط Google Drive'}</span>
            </button>

            {user ? (
              <button
                type="button"
                onClick={() => void signOutFirebase()}
                title={`تسجيل الخروج (${user.email || ''})`}
                className="p-2 text-slate-500 hover:text-red-600 bg-slate-50 hover:bg-red-50 border border-slate-200 rounded-lg transition-colors cursor-pointer shrink-0"
              >
                <LogOut className="w-4 h-4" />
              </button>
            ) : (
              <GoogleSignInButton
                onClick={() => void handleGoogleSignIn().catch((e) => setErrorMessage(e.message))}
                label="دخول Google"
              />
            )}

            {files.length > 0 && (
              <button
                type="button"
                onClick={() => void handleDownloadAllZip()}
                disabled={downloadingZip}
                className="inline-flex items-center gap-2 px-3.5 py-2 text-xs font-semibold text-white bg-blue-600 rounded-lg hover:bg-blue-700 disabled:opacity-60 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
              >
                {downloadingZip ? (
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                ) : (
                  <Archive className="w-3.5 h-3.5" />
                )}
                <span>تنزيل الكل (ZIP)</span>
              </button>
            )}
          </div>
        </div>
      </header>

      {/* Main Content */}
      <div className="flex-1 max-w-[1440px] w-full mx-auto flex flex-col lg:flex-row">
        {/* Mobile Folder Drawer */}
        {linkedRepo && (
          <div className="lg:hidden bg-white border-b border-slate-200 px-3.5 sm:px-5 py-3 flex flex-col gap-2.5">
            <div className="flex items-center justify-between gap-2">
              <button
                type="button"
                onClick={() => setMobileFoldersOpen((v) => !v)}
                className="inline-flex items-center gap-2 text-xs sm:text-sm font-bold text-slate-900 cursor-pointer"
              >
                <FolderOpen className="w-4 h-4 text-blue-600 shrink-0" />
                <span>
                  المجلدات ({folderNames.length})
                  {selectedFolder !== 'ALL' ? ` · ${selectedFolder}` : ''}
                </span>
                <ChevronDown
                  className={`w-4 h-4 text-slate-500 transition-transform ${
                    mobileFoldersOpen ? 'rotate-180' : ''
                  }`}
                />
              </button>

              <button
                type="button"
                onClick={() => {
                  setMobileFoldersOpen(true);
                  setShowNewFolderInput((v) => !v);
                }}
                className="inline-flex items-center gap-1 text-xs font-medium text-blue-600 hover:text-blue-700 whitespace-nowrap cursor-pointer"
              >
                <FolderPlus className="w-3.5 h-3.5" />
                <span>مجلد جديد</span>
              </button>
            </div>

            {!mobileFoldersOpen && (
              <div className="flex items-center gap-1.5 overflow-x-auto pb-1">
                <button
                  type="button"
                  onClick={() => {
                    setSelectedFolder('ALL');
                    setActiveTab('files');
                  }}
                  className={`px-2.5 py-1 rounded-lg text-xs whitespace-nowrap shrink-0 cursor-pointer transition-colors ${
                    selectedFolder === 'ALL' && activeTab === 'files'
                      ? 'bg-slate-900 text-white font-semibold'
                      : 'bg-slate-100 text-slate-700 hover:bg-slate-200'
                  }`}
                >
                  الكل ({files.length})
                </button>
                {folderNames.map((folder) => {
                  const count = folderCounts.get(folder) ?? 0;
                  const isSelected = selectedFolder === folder && activeTab === 'files';
                  return (
                    <button
                      key={folder}
                      type="button"
                      onClick={() => {
                        setSelectedFolder(folder);
                        setActiveTab('files');
                      }}
                      className={`px-2.5 py-1 rounded-lg text-xs whitespace-nowrap shrink-0 cursor-pointer transition-colors ${
                        isSelected
                          ? 'bg-blue-600 text-white font-semibold'
                          : 'bg-slate-100 text-slate-700 hover:bg-slate-200'
                      }`}
                    >
                      {folder} ({count})
                    </button>
                  );
                })}
              </div>
            )}

            {mobileFoldersOpen && (
              <div className="flex flex-col gap-2 pt-1 border-t border-slate-100">
                {showNewFolderInput && (
                  <form onSubmit={handleCreateFolder} className="flex items-center gap-2">
                    <input
                      type="text"
                      value={newFolderName}
                      onChange={(e) => setNewFolderName(e.target.value)}
                      placeholder="اسم المجلد الجديد في Drive..."
                      className="flex-1 min-w-0 px-3 py-1.5 text-xs bg-slate-50 border border-slate-300 rounded-lg focus:outline-none focus:border-blue-600"
                    />
                    <button
                      type="submit"
                      disabled={isAddingFolder || !newFolderName.trim()}
                      className="px-3 py-1.5 text-xs font-semibold text-white bg-slate-900 rounded-lg hover:bg-slate-800 disabled:opacity-50 whitespace-nowrap shrink-0 cursor-pointer"
                    >
                      إضافة
                    </button>
                  </form>
                )}

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-1.5">
                  <button
                    type="button"
                    onClick={() => {
                      setSelectedFolder('ALL');
                      setActiveTab('files');
                      setMobileFoldersOpen(false);
                    }}
                    className={`flex items-center justify-between gap-2 px-3 py-2 rounded-lg text-xs cursor-pointer ${
                      selectedFolder === 'ALL' && activeTab === 'files'
                        ? 'bg-slate-900 text-white font-medium'
                        : 'bg-slate-50 text-slate-700 hover:bg-slate-100'
                    }`}
                  >
                    <span className="flex items-center gap-2 truncate">
                      <FolderOpen className="w-4 h-4 shrink-0" />
                      <span className="truncate">جميع المجلدات</span>
                    </span>
                    <span className="font-mono tabular-nums">{files.length}</span>
                  </button>

                  {folderNames.map((folder) => {
                    const count = folderCounts.get(folder) ?? 0;
                    const isSelected = selectedFolder === folder && activeTab === 'files';
                    return (
                      <button
                        key={folder}
                        type="button"
                        onClick={() => {
                          setSelectedFolder(folder);
                          setActiveTab('files');
                          setMobileFoldersOpen(false);
                        }}
                        className={`flex items-center justify-between gap-2 px-3 py-2 rounded-lg text-xs text-right cursor-pointer ${
                          isSelected ? 'bg-blue-50 text-blue-800' : 'bg-slate-50 text-slate-700'
                        }`}
                      >
                        <span className="flex items-center gap-2 min-w-0">
                          <Folder className={`w-3.5 h-3.5 shrink-0 ${isSelected ? 'text-blue-600' : 'text-slate-400'}`} />
                          <span className="truncate font-medium">{folder}</span>
                        </span>
                        <span className="font-mono tabular-nums text-slate-500">{count}</span>
                      </button>
                    );
                  })}
                </div>
              </div>
            )}
          </div>
        )}

        {/* Desktop Sidebar */}
        {linkedRepo && (
          <aside className="hidden lg:flex w-72 shrink-0 bg-white border-l border-slate-200 p-5 flex-col gap-5">
            <div className="flex items-center justify-between gap-2">
              <h2 className="text-sm font-bold text-slate-900">مجلدات Google Drive</h2>
              <button
                type="button"
                onClick={() => setShowNewFolderInput((v) => !v)}
                className="inline-flex items-center gap-1.5 text-xs font-medium text-blue-600 hover:text-blue-700 whitespace-nowrap shrink-0 cursor-pointer"
              >
                <FolderPlus className="w-4 h-4" />
                <span>مجلد جديد</span>
              </button>
            </div>

            {showNewFolderInput && (
              <form onSubmit={handleCreateFolder} className="flex items-center gap-2">
                <input
                  type="text"
                  value={newFolderName}
                  onChange={(e) => setNewFolderName(e.target.value)}
                  placeholder="اسم المجلد الجديد..."
                  className="flex-1 min-w-0 px-3 py-1.5 text-xs bg-slate-50 border border-slate-300 rounded-lg focus:outline-none focus:border-blue-600"
                />
                <button
                  type="submit"
                  disabled={isAddingFolder || !newFolderName.trim()}
                  className="px-3 py-1.5 text-xs font-semibold text-white bg-slate-900 rounded-lg hover:bg-slate-800 disabled:opacity-50 whitespace-nowrap shrink-0 cursor-pointer"
                >
                  إضافة
                </button>
              </form>
            )}

            <div className="flex flex-col gap-1">
              <button
                type="button"
                onClick={() => {
                  setSelectedFolder('ALL');
                  setActiveTab('files');
                }}
                className={`w-full flex items-center justify-between gap-3 px-3 py-2 rounded-lg text-sm transition-colors cursor-pointer ${
                  selectedFolder === 'ALL' && activeTab === 'files'
                    ? 'bg-slate-900 text-white font-medium'
                    : 'text-slate-700 hover:bg-slate-100'
                }`}
              >
                <span className="flex items-center gap-2.5 truncate">
                  <FolderOpen className="w-4 h-4 shrink-0" />
                  <span className="truncate">جميع المجلدات</span>
                </span>
                <span className="font-mono text-xs tabular-nums shrink-0 opacity-80">
                  {files.length}
                </span>
              </button>

              {folderNames.map((folder) => {
                const count = folderCounts.get(folder) ?? 0;
                const isSelected = selectedFolder === folder && activeTab === 'files';
                return (
                  <div
                    key={folder}
                    className={`group flex items-center justify-between gap-1 rounded-lg transition-colors ${
                      isSelected ? 'bg-blue-50 text-blue-800' : 'text-slate-700 hover:bg-slate-100'
                    }`}
                  >
                    <button
                      type="button"
                      onClick={() => {
                        setSelectedFolder(folder);
                        setActiveTab('files');
                      }}
                      className="flex-1 min-w-0 flex items-center justify-between gap-2 px-3 py-2 text-sm text-right cursor-pointer"
                    >
                      <span className="flex items-center gap-2.5 min-w-0">
                        <Folder
                          className={`w-4 h-4 shrink-0 ${
                            isSelected ? 'text-blue-600' : 'text-slate-400'
                          }`}
                        />
                        <span className="truncate font-medium">{folder}</span>
                      </span>
                      <span className="font-mono text-xs tabular-nums text-slate-500 shrink-0">
                        {count}
                      </span>
                    </button>

                    {count > 0 && (
                      <button
                        type="button"
                        onClick={() => void handleDownloadFolderZip(folder)}
                        title={`تنزيل مجلد ${folder} مضغوطاً`}
                        className="p-2 text-slate-400 hover:text-blue-600 transition-colors shrink-0 cursor-pointer"
                      >
                        <Download className="w-3.5 h-3.5" />
                      </button>
                    )}
                  </div>
                );
              })}
            </div>

            <div className="mt-auto pt-4 border-t border-slate-200 space-y-2 text-xs text-slate-600">
              <div className="flex items-center gap-1.5 font-semibold text-slate-800">
                <Globe className="w-3.5 h-3.5 text-emerald-600 shrink-0" />
                <span className="truncate">{linkedRepo.driveFolderName}</span>
              </div>
              <p className="leading-relaxed text-slate-500">
                المستودع مربوط بشكل دائم مع Google Drive وقاعدة البيانات؛ أي إضافة أو تعديل أو حذف يتزامن تلقائياً للجميع.
              </p>
              <button
                type="button"
                onClick={() => setDriveModalOpen(true)}
                className="w-full px-3 py-2 text-xs font-medium text-slate-700 bg-slate-100 hover:bg-slate-200 rounded-lg transition-colors cursor-pointer"
              >
                إعدادات الربط و GitHub Actions
              </button>
            </div>
          </aside>
        )}

        {/* Main Viewport */}
        <main className="flex-1 min-w-0 p-3.5 sm:p-5 lg:p-8 flex flex-col gap-4 sm:gap-6">
          {errorMessage && (() => {
            const activationLink = errorActivationUrl || extractActivationUrl(errorMessage);
            return (
              <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3 bg-red-50 border border-red-200 rounded-lg text-sm text-red-800">
                <div className="flex flex-wrap items-center gap-3 min-w-0">
                  <span>{errorMessage}</span>
                  {activationLink && (
                    <a
                      href={activationLink}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold text-white bg-red-700 rounded-lg hover:bg-red-800 whitespace-nowrap"
                    >
                      تفعيل Google Drive API الآن (مرة واحدة للأبد)
                    </a>
                  )}
                </div>
                <button
                  type="button"
                  onClick={() => {
                    setErrorMessage(null);
                    setErrorActivationUrl(null);
                  }}
                  className="text-red-600 hover:text-red-800 cursor-pointer shrink-0"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>
            );
          })()}

          {/* Empty State when NO Drive Repository is linked yet */}
          {!repoLoading && !linkedRepo && (
            <section className="bg-white border border-slate-200 rounded-2xl p-6 sm:p-10 text-center max-w-2xl mx-auto my-6 space-y-5 shadow-sm">
              <div className="w-14 h-14 rounded-2xl bg-blue-50 text-blue-600 flex items-center justify-center mx-auto">
                <Cloud className="w-7 h-7" />
              </div>
              <div className="space-y-2">
                <h1 className="text-lg sm:text-xl font-bold text-slate-900">
                  المكتبة فارغة — اربط مجلد Google Drive للبدء
                </h1>
                <p className="text-xs sm:text-sm text-slate-600 leading-relaxed max-w-lg mx-auto">
                  تم تفريغ جميع الملفات الثابتة بالكامل. اربط مجلدك على Google Drive الآن ليقوم النظام باستيراد جميع المجلدات والكتب، وقراءتها وتلخيصها تلقائياً، وحفظها في قاعدة البيانات للأبد لجميع المستخدمين مع مزامنة ثنائية الاتجاه.
                </p>
              </div>
              <div className="flex flex-wrap items-center justify-center gap-3 pt-1">
                {!user && (
                  <GoogleSignInButton
                    onClick={() => void handleGoogleSignIn().catch((e) => setErrorMessage(e.message))}
                    label="تسجيل الدخول بحساب Google"
                  />
                )}
                <button
                  type="button"
                  onClick={() => setDriveModalOpen(true)}
                  className="inline-flex items-center gap-2 px-5 py-2.5 text-sm font-semibold text-white bg-blue-600 rounded-lg hover:bg-blue-700 transition-colors cursor-pointer whitespace-nowrap"
                >
                  <Link2 className="w-4 h-4" />
                  <span>اختيار أو ربط مجلد Google Drive</span>
                </button>
              </div>
            </section>
          )}

          {/* Active Workspace Panels */}
          {linkedRepo && (
            <>
              <LocalAiAssistantPanel
                folders={folderNames}
                aiStatus={aiStatus}
                isQuerying={isQueryingAi}
                queryResponse={aiQueryResponse}
                aiError={aiError}
                isStopping={isStoppingAll}
                isPaused={isAnalysisPaused}
                onAsk={handleAskLocalAi}
                onClearResults={() => setAiQueryResponse(null)}
                onSyncNow={(force) => void handleTriggerAiSync(Boolean(force))}
                onStopScan={() => void handleStopAllProcesses()}
                onPreviewFile={(fileId) => setPreviewFileId(fileId)}
                onDownloadFile={(fileId) => {
                  const target = files.find((f) => f.id === fileId);
                  if (target) void triggerAuthenticatedFileDownload(target);
                }}
                onOpenFolder={(folderName) => {
                  setSelectedFolder(folderName);
                  setActiveTab('files');
                }}
              />

              {/* Upload directly to Google Drive */}
              <section className="bg-white border border-slate-200 rounded-xl p-3.5 sm:p-5">
                <div className="flex flex-col md:flex-row md:items-center justify-between gap-3.5 sm:gap-4 mb-4">
                  <div>
                    <h1 className="text-sm sm:text-base font-bold text-slate-900">
                      رفع ملفات جديدة مباشرة إلى Google Drive
                    </h1>
                    <p className="text-xs text-slate-500 mt-1 leading-relaxed">
                      أي ملف ترفعه يُفحص ويُسمّى ويُرفع إلى مجلدك في Google Drive ثم يُقرأ ويُلخّص فوراً وتُحفظ خلاصته للجميع.
                    </p>
                  </div>

                  <div className="flex flex-wrap items-center gap-2 sm:gap-2.5 shrink-0">
                    <input
                      ref={fileInputRef}
                      type="file"
                      multiple
                      className="hidden"
                      onChange={(e) => {
                        if (e.target.files) {
                          handleFilesSelected(e.target.files);
                          e.target.value = '';
                        }
                      }}
                    />
                    <input
                      ref={(el) => {
                        folderInputRef.current = el;
                        if (el) el.webkitdirectory = true;
                      }}
                      type="file"
                      multiple
                      className="hidden"
                      onChange={(e) => {
                        if (e.target.files) {
                          handleFilesSelected(e.target.files);
                          e.target.value = '';
                        }
                      }}
                    />
                    <button
                      type="button"
                      onClick={() => fileInputRef.current?.click()}
                      className="flex-1 sm:flex-initial inline-flex items-center justify-center gap-2 px-3.5 py-2 text-xs font-medium text-slate-700 bg-white border border-slate-300 rounded-lg hover:bg-slate-50 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
                    >
                      <Upload className="w-4 h-4" />
                      <span>اختيار ملفات</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => folderInputRef.current?.click()}
                      className="flex-1 sm:flex-initial inline-flex items-center justify-center gap-2 px-3.5 py-2 text-xs font-medium text-slate-700 bg-white border border-slate-300 rounded-lg hover:bg-slate-50 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
                    >
                      <FolderUp className="w-4 h-4" />
                      <span>اختيار مجلد</span>
                    </button>
                    {pendingFiles.length > 0 && (
                      <button
                        type="button"
                        onClick={handleProcessUpload}
                        disabled={isProcessingBatch}
                        className="w-full sm:w-auto inline-flex items-center justify-center gap-2 px-4 py-2 text-xs font-semibold text-white bg-blue-600 rounded-lg hover:bg-blue-700 disabled:opacity-60 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
                      >
                        {isProcessingBatch ? (
                          <>
                            <Loader2 className="w-4 h-4 animate-spin" />
                            <span>جاري الرفع إلى Drive...</span>
                          </>
                        ) : (
                          <span>
                            {uploadTargetFolder === 'AUTO'
                              ? `رفع وتلخيص في Drive (${pendingFiles.length})`
                              : `رفع إلى «${uploadTargetFolder}» (${pendingFiles.length})`}
                          </span>
                        )}
                      </button>
                    )}
                  </div>
                </div>

                <div className="mb-3 flex flex-col sm:flex-row sm:flex-wrap sm:items-center gap-2 text-xs">
                  <label htmlFor="upload-target-folder" className="font-medium text-slate-700">
                    مجلد الحفظ في Google Drive:
                  </label>
                  <select
                    id="upload-target-folder"
                    value={uploadTargetFolder}
                    onChange={(e) => setUploadTargetFolder(e.target.value)}
                    className="w-full sm:w-auto max-w-full px-3 py-1.5 text-xs font-medium bg-slate-50 border border-slate-300 rounded-lg text-slate-800 focus:outline-none focus:border-blue-600 cursor-pointer"
                  >
                    <option value="AUTO">تصنيف وتوجيه تلقائي حسب المحتوى</option>
                    {folderNames.map((folder) => (
                      <option key={folder} value={folder}>
                        رفع مباشر إلى: {folder}
                      </option>
                    ))}
                  </select>
                </div>

                <div
                  onDragOver={(e) => {
                    e.preventDefault();
                    setIsDragging(true);
                  }}
                  onDragLeave={() => setIsDragging(false)}
                  onDrop={(e) => {
                    e.preventDefault();
                    setIsDragging(false);
                    if (e.dataTransfer.files) handleFilesSelected(e.dataTransfer.files);
                  }}
                  onClick={() => {
                    if (pendingFiles.length === 0) fileInputRef.current?.click();
                  }}
                  className={`border border-dashed rounded-lg px-4 py-4 transition-colors ${
                    isDragging
                      ? 'border-blue-500 bg-blue-50/50'
                      : 'border-slate-300 bg-slate-50/60 hover:border-slate-400'
                  } ${pendingFiles.length === 0 ? 'cursor-pointer' : ''}`}
                >
                  {pendingFiles.length === 0 ? (
                    <div className="text-center text-xs text-slate-500 py-2">
                      اسحب الملفات وأفلتها هنا للرفع إلى Google Drive أو اضغط على «اختيار ملفات»
                    </div>
                  ) : (
                    <div className="flex flex-col gap-2">
                      <div className="text-xs font-medium text-slate-700">
                        ملفات جاهزة للرفع ({pendingFiles.length}):
                      </div>
                      <div className="divide-y divide-slate-200 bg-white border border-slate-200 rounded-lg">
                        {pendingFiles.map((file, idx) => (
                          <div
                            key={`${file.name}-${idx}`}
                            className="flex items-center justify-between gap-3 px-3 py-2 text-xs"
                          >
                            <div className="flex items-center gap-2 min-w-0">
                              <FileText className="w-3.5 h-3.5 text-slate-400 shrink-0" />
                              <span className="truncate font-mono text-slate-800" dir="auto">
                                {file.name}
                              </span>
                              <span className="text-slate-400">·</span>
                              <span className="font-mono text-slate-500 tabular-nums shrink-0">
                                {formatBytes(file.size)}
                              </span>
                            </div>
                            <button
                              type="button"
                              onClick={() =>
                                setPendingFiles((prev) => prev.filter((_, i) => i !== idx))
                              }
                              disabled={isProcessingBatch}
                              className="text-slate-400 hover:text-red-600 cursor-pointer shrink-0 disabled:opacity-40"
                            >
                              <X className="w-3.5 h-3.5" />
                            </button>
                          </div>
                        ))}
                      </div>
                    </div>
                  )}
                </div>

                {isProcessingBatch && uploadProgress && (
                  <div className="mt-3 px-4 py-3 bg-blue-50/70 border border-blue-200 rounded-lg space-y-2 text-xs">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex items-center gap-2 min-w-0 text-slate-800">
                        <Loader2 className="w-3.5 h-3.5 animate-spin text-blue-600 shrink-0" />
                        <span className="font-semibold shrink-0">
                          ملف {uploadProgress.fileIndex} من {uploadProgress.totalFiles}:
                        </span>
                        <span className="truncate font-mono text-slate-700" dir="auto">
                          {uploadProgress.fileName}
                        </span>
                      </div>
                      <span className="font-medium text-blue-800 shrink-0">
                        {uploadProgress.phase === 'uploading'
                          ? `جاري الرفع (${uploadProgress.percent}%)`
                          : 'جاري الحفظ في Google Drive وبدء التلخيص...'}
                      </span>
                    </div>
                    <progress
                      value={uploadProgress.percent}
                      max={100}
                      className="w-full h-2 rounded-full overflow-hidden [&::-webkit-progress-bar]:bg-slate-200 [&::-webkit-progress-value]:bg-blue-600 [&::-moz-progress-bar]:bg-blue-600"
                    />
                  </div>
                )}
              </section>

              {/* Metric Row */}
              <div className="flex flex-wrap items-center justify-between gap-4 px-1 text-xs text-slate-600 border-b border-slate-200 pb-4">
                <div className="flex flex-wrap items-center gap-3">
                  <span>
                    ملفات المستودع:{' '}
                    <strong className="font-mono text-slate-900 tabular-nums">
                      {files.length}
                    </strong>
                  </span>
                  <span aria-hidden="true">·</span>
                  <span>
                    ملفات مسمّاة تلقائياً:{' '}
                    <strong className="font-mono text-slate-900 tabular-nums">
                      {renamedCount}
                    </strong>
                  </span>
                  <span aria-hidden="true">·</span>
                  <span>
                    المجلدات:{' '}
                    <strong className="font-mono text-slate-900 tabular-nums">
                      {folderNames.length}
                    </strong>
                  </span>
                  <span aria-hidden="true">·</span>
                  <span>
                    مكررات محذوفة:{' '}
                    <strong className="font-mono text-red-700 tabular-nums">
                      {deletedDuplicates.length}
                    </strong>
                  </span>
                </div>

                {activeTab === 'files' && (
                  <div className="w-full sm:w-auto flex flex-col sm:flex-row items-stretch sm:items-center gap-2.5">
                    <div className="relative w-full sm:w-56">
                      <Search className="w-3.5 h-3.5 text-slate-400 absolute right-3 top-1/2 -translate-y-1/2 pointer-events-none" />
                      <input
                        type="text"
                        value={searchQuery}
                        onChange={(e) => setSearchQuery(e.target.value)}
                        placeholder="بحث بالاسم أو الملخص..."
                        className="w-full pr-8 pl-3 py-2 sm:py-1.5 text-xs bg-white border border-slate-200 rounded-lg focus:outline-none focus:border-blue-600"
                      />
                    </div>
                    {selectedFolder !== 'ALL' && (
                      <button
                        type="button"
                        onClick={() => void handleDownloadFolderZip(selectedFolder)}
                        disabled={downloadingZip}
                        className="inline-flex items-center justify-center gap-1.5 px-3 py-2 sm:py-1.5 text-xs font-semibold text-blue-700 bg-blue-50 border border-blue-200 rounded-lg hover:bg-blue-100 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
                      >
                        <Download className="w-3.5 h-3.5" />
                        <span>تنزيل مجلد «{selectedFolder}» (ZIP)</span>
                      </button>
                    )}
                  </div>
                )}
              </div>

              {/* TAB 1: Folders & Files */}
              {activeTab === 'files' && (
                <div className="flex flex-col gap-6">
                  {selectedFolder === 'ALL' && !searchQuery.trim() && folderNames.length > 0 && (
                    <section className="space-y-3">
                      <div className="flex items-center justify-between">
                        <h2 className="text-sm font-bold text-slate-900">
                          المجلدات ({folderNames.length})
                        </h2>
                        <span className="text-xs text-slate-500">
                          متزامنة ثنائياً مع Google Drive
                        </span>
                      </div>

                      <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-3 gap-3">
                        {folderNames.map((folder) => {
                          const count = folderCounts.get(folder) ?? 0;
                          return (
                            <div
                              key={folder}
                              onClick={() => setSelectedFolder(folder)}
                              role="button"
                              tabIndex={0}
                              onKeyDown={(e) => {
                                if (e.key === 'Enter' || e.key === ' ') {
                                  e.preventDefault();
                                  setSelectedFolder(folder);
                                }
                              }}
                              className="group bg-white border border-slate-200 hover:border-blue-400 rounded-xl p-4 flex items-center justify-between gap-3 transition-colors cursor-pointer"
                            >
                              <div className="flex items-center gap-3 min-w-0">
                                <div className="w-10 h-10 rounded-lg bg-slate-100 group-hover:bg-blue-50 text-slate-600 group-hover:text-blue-600 flex items-center justify-center shrink-0 transition-colors">
                                  <Folder className="w-5 h-5" />
                                </div>
                                <div className="min-w-0">
                                  <div className="text-sm font-bold text-slate-900 truncate group-hover:text-blue-700 transition-colors">
                                    {folder}
                                  </div>
                                  <div className="text-xs text-slate-500 font-mono tabular-nums mt-0.5">
                                    {count === 0
                                      ? 'مجلد فارغ'
                                      : count === 1
                                        ? 'ملف واحد'
                                        : `${count} ملفات`}
                                  </div>
                                </div>
                              </div>

                              <div className="flex items-center gap-1.5 shrink-0">
                                {count > 0 && (
                                  <button
                                    type="button"
                                    onClick={(e) => {
                                      e.stopPropagation();
                                      void handleDownloadFolderZip(folder);
                                    }}
                                    title={`تنزيل مجلد ${folder} مضغوطاً`}
                                    className="p-2 text-slate-400 hover:text-blue-600 hover:bg-blue-50 rounded-lg transition-colors cursor-pointer"
                                  >
                                    <Download className="w-4 h-4" />
                                  </button>
                                )}
                                <span className="text-xs font-medium text-blue-600 whitespace-nowrap px-2 py-1">
                                  دخول
                                </span>
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    </section>
                  )}

                  <section className="bg-white border border-slate-200 rounded-xl overflow-hidden">
                    <div className="px-5 py-3.5 border-b border-slate-200 flex flex-wrap items-center justify-between gap-4">
                      <div className="flex items-center gap-2 text-sm font-bold text-slate-900">
                        {selectedFolder !== 'ALL' && (
                          <>
                            <button
                              type="button"
                              onClick={() => setSelectedFolder('ALL')}
                              className="inline-flex items-center gap-1.5 text-xs font-medium text-slate-600 hover:text-blue-700 cursor-pointer"
                            >
                              <ArrowRight className="w-4 h-4" />
                              <span>جميع المجلدات</span>
                            </button>
                            <span className="text-slate-300 font-normal">/</span>
                          </>
                        )}
                        <span>
                          {selectedFolder === 'ALL' ? 'كافة ملفات المستودع' : selectedFolder}
                        </span>
                        <span className="font-mono text-xs font-normal text-slate-500 tabular-nums">
                          ({filteredFiles.length})
                        </span>
                      </div>
                    </div>

                    {filteredFiles.length === 0 ? (
                      <div className="p-10 text-center text-sm text-slate-500">
                        {files.length === 0
                          ? 'لا توجد ملفات في المستودع بعد. اضغط «مزامنة مع درايف» لاستيراد الملفات أو ارفع ملفات جديدة.'
                          : 'لا توجد ملفات مطابقة لبحثك حالياً.'}
                      </div>
                    ) : (
                      <div className="divide-y divide-slate-200">
                        {filteredFiles.map((file) => {
                          const isEditing = editingFileId === file.id;
                          const isExpanded = expandedSummaryId === file.id;
                          const summaryText = file.aiSummary || file.summary;

                          return (
                            <div
                              key={file.id}
                              className="px-3.5 sm:px-5 py-3.5 sm:py-4 hover:bg-slate-50/70 transition-colors flex flex-col gap-2.5"
                            >
                              <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3">
                                <div className="min-w-0 flex-1">
                                  {isEditing ? (
                                    <div className="flex items-center gap-2">
                                      <input
                                        type="text"
                                        value={editingNameValue}
                                        onChange={(e) => setEditingNameValue(e.target.value)}
                                        className="flex-1 min-w-0 px-3 py-1.5 text-sm bg-white border border-blue-500 rounded-lg focus:outline-none"
                                      />
                                      <button
                                        type="button"
                                        onClick={() => void handleSaveRename(file)}
                                        className="p-1.5 text-white bg-blue-600 rounded-lg hover:bg-blue-700 cursor-pointer"
                                        title="حفظ الاسم في Drive"
                                      >
                                        <Check className="w-4 h-4" />
                                      </button>
                                      <button
                                        type="button"
                                        onClick={() => setEditingFileId(null)}
                                        className="p-1.5 text-slate-600 bg-slate-100 rounded-lg hover:bg-slate-200 cursor-pointer"
                                        title="إلغاء"
                                      >
                                        <X className="w-4 h-4" />
                                      </button>
                                    </div>
                                  ) : (
                                    <div className="flex items-start sm:items-center gap-2 min-w-0">
                                      <FileText className="w-4 h-4 text-blue-600 shrink-0 mt-0.5 sm:mt-0" />
                                      <button
                                        type="button"
                                        onClick={() => setPreviewFileId(file.id)}
                                        className="text-sm font-semibold text-slate-900 hover:text-blue-700 break-words sm:truncate text-right cursor-pointer"
                                      >
                                        {file.finalName}
                                      </button>
                                      <button
                                        type="button"
                                        onClick={() => {
                                          setEditingFileId(file.id);
                                          setEditingNameValue(file.finalName);
                                        }}
                                        title="تعديل الاسم في Google Drive"
                                        className="p-1 text-slate-400 hover:text-slate-700 cursor-pointer shrink-0"
                                      >
                                        <Pencil className="w-3.5 h-3.5" />
                                      </button>
                                    </div>
                                  )}

                                  <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-slate-500">
                                    <span
                                      className={
                                        file.analysisStatus === 'completed'
                                          ? 'text-emerald-700 font-medium'
                                          : file.analysisStatus === 'failed'
                                            ? 'text-red-700 font-medium'
                                            : 'text-blue-700 font-medium'
                                      }
                                    >
                                      {file.analysisStatus === 'completed'
                                        ? 'مفهوم ومفهرس ✓'
                                        : file.analysisStatus === 'failed'
                                          ? 'تعذر الفحص'
                                          : 'قيد القراءة والتلخيص...'}
                                    </span>
                                    <span aria-hidden="true">·</span>
                                    <span className="font-mono tabular-nums">
                                      {formatBytes(file.sizeBytes)}
                                    </span>
                                    {file.pageCount && file.pageCount > 0 ? (
                                      <>
                                        <span aria-hidden="true">·</span>
                                        <span className="font-mono tabular-nums">
                                          {file.pagesRead || file.pageCount}/{file.pageCount} ص
                                        </span>
                                      </>
                                    ) : null}
                                    <span aria-hidden="true">·</span>
                                    <button
                                      type="button"
                                      onClick={() =>
                                        setExpandedSummaryId(isExpanded ? null : file.id)
                                      }
                                      className="inline-flex items-center gap-1 text-slate-600 hover:text-blue-700 cursor-pointer"
                                    >
                                      <span>{isExpanded ? 'إخفاء الملخص' : 'عرض الملخص'}</span>
                                      <ChevronDown
                                        className={`w-3.5 h-3.5 transition-transform ${
                                          isExpanded ? 'rotate-180' : ''
                                        }`}
                                      />
                                    </button>
                                  </div>
                                </div>

                                <div className="flex flex-wrap items-center gap-2 shrink-0">
                                  <select
                                    value={file.folderName}
                                    onChange={(e) =>
                                      void handleChangeFolder(file.id, e.target.value)
                                    }
                                    aria-label="المجلد المستهدف"
                                    className="w-full sm:w-auto px-3 py-2 sm:py-1.5 text-xs font-medium bg-slate-50 border border-slate-200 rounded-lg text-slate-800 focus:outline-none focus:border-blue-600 cursor-pointer"
                                  >
                                    {folderNames.map((folder) => (
                                      <option key={folder} value={folder}>
                                        {folder}
                                      </option>
                                    ))}
                                  </select>

                                  <button
                                    type="button"
                                    onClick={() => setPreviewFileId(file.id)}
                                    className="flex-1 sm:flex-initial inline-flex items-center justify-center gap-1.5 px-3 py-2 sm:py-1.5 text-xs font-semibold text-blue-700 bg-blue-50 border border-blue-200 rounded-lg hover:bg-blue-100 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
                                  >
                                    <Eye className="w-3.5 h-3.5" />
                                    <span>فتح ومعاينة</span>
                                  </button>

                                  <button
                                    type="button"
                                    onClick={() => void triggerAuthenticatedFileDownload(file)}
                                    className="flex-1 sm:flex-initial inline-flex items-center justify-center gap-1.5 px-3 py-2 sm:py-1.5 text-xs font-medium text-slate-700 bg-white border border-slate-300 rounded-lg hover:bg-slate-50 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
                                  >
                                    <Download className="w-3.5 h-3.5" />
                                    <span>تنزيل</span>
                                  </button>

                                  <button
                                    type="button"
                                    onClick={() => setDeleteTargetFile(file)}
                                    title="حذف نهائي من Google Drive وقاعدة البيانات"
                                    className="p-2 text-slate-400 hover:text-red-600 rounded-lg hover:bg-red-50 transition-colors cursor-pointer"
                                  >
                                    <Trash2 className="w-4 h-4" />
                                  </button>
                                </div>
                              </div>

                              {isExpanded && (
                                <div className="mt-1 p-3.5 bg-slate-50 border border-slate-200 rounded-lg text-xs text-slate-700 leading-relaxed space-y-1.5">
                                  <div>
                                    <span className="font-semibold text-slate-900">ملخص الفهم: </span>
                                    {summaryText}
                                  </div>
                                  {file.keyIdeas && file.keyIdeas.length > 0 && (
                                    <div>
                                      <span className="font-semibold text-slate-900">أبرز الأفكار: </span>
                                      {file.keyIdeas.slice(0, 4).join(' · ')}
                                    </div>
                                  )}
                                  {file.classificationReason && (
                                    <div>
                                      <span className="font-semibold text-slate-900">المصدر / التصنيف: </span>
                                      {file.classificationReason}
                                    </div>
                                  )}
                                </div>
                              )}
                            </div>
                          );
                        })}
                      </div>
                    )}
                  </section>
                </div>
              )}

              {/* TAB 2: Recent Upload Report */}
              {activeTab === 'report' && (
                <section className="bg-white border border-slate-200 rounded-xl overflow-hidden">
                  <div className="px-5 py-3.5 border-b border-slate-200">
                    <h2 className="text-sm font-bold text-slate-900">
                      تقرير الرفع الأخير إلى Google Drive ({lastBatchReport.length} ملف)
                    </h2>
                  </div>

                  {lastBatchReport.length === 0 ? (
                    <div className="p-10 text-center text-sm text-slate-500">
                      لم تُرفع ملفات جديدة من هذه الجلسة بعد.
                    </div>
                  ) : (
                    <div className="divide-y divide-slate-200">
                      {lastBatchReport.map((item, idx) => (
                        <div key={`${item.originalName}-${idx}`} className="p-4 space-y-1.5 text-xs">
                          <div className="flex items-center justify-between gap-2">
                            <span className="font-bold text-slate-900 text-sm">
                              {item.status === 'deleted_duplicate'
                                ? `تم منع التكرار — مطابق لـ: ${item.matchedDuplicateName}`
                                : item.finalName}
                            </span>
                            <span className="font-mono text-slate-500 tabular-nums">
                              {formatBytes(item.sizeBytes)}
                            </span>
                          </div>
                          <p className="text-slate-600">{item.summary}</p>
                          <p className="text-slate-500">{item.reason}</p>
                        </div>
                      ))}
                    </div>
                  )}
                </section>
              )}

              {/* TAB 3: Deleted Duplicates */}
              {activeTab === 'duplicates' && (
                <section className="bg-white border border-slate-200 rounded-xl overflow-hidden">
                  <div className="px-5 py-3.5 border-b border-slate-200">
                    <h2 className="text-sm font-bold text-slate-900">
                      سجل الملفات المكررة المرفوضة ({deletedDuplicates.length})
                    </h2>
                  </div>
                  {deletedDuplicates.length === 0 ? (
                    <div className="p-10 text-center text-sm text-slate-500">
                      لا توجد ملفات مكررة مرصودة حتى الآن.
                    </div>
                  ) : (
                    <div className="divide-y divide-slate-200">
                      {deletedDuplicates.map((dup) => (
                        <div key={dup.id} className="px-5 py-4 space-y-1 text-xs">
                          <div className="flex items-center justify-between gap-2">
                            <span className="font-semibold text-red-700">{dup.originalName}</span>
                            <span className="font-mono text-slate-500 tabular-nums">
                              {formatBytes(dup.sizeBytes)}
                            </span>
                          </div>
                          <div className="text-slate-700">
                            مطابق للملف: <strong>{dup.matchedFileName}</strong> في مجلد {dup.matchedFolderName}
                          </div>
                          <p className="text-slate-600">{dup.reason}</p>
                        </div>
                      ))}
                    </div>
                  )}
                </section>
              )}
            </>
          )}
        </main>
      </div>

      {/* Preview Modal */}
      {previewFile && (
        <FilePreviewModal
          file={previewFile}
          filesInScope={activeTab === 'files' ? filteredFiles : files}
          folders={folderNames}
          onClose={() => setPreviewFileId(null)}
          onSelectFile={(next) => setPreviewFileId(next.id)}
          onMoveFolder={(fileId, nextFolder) => void handleChangeFolder(fileId, nextFolder)}
        />
      )}

      {/* Drive Repository Link & GitHub Actions Config Modal */}
      <DriveConnectModal
        isOpen={driveModalOpen}
        user={user}
        driveAccessToken={driveToken}
        currentRepo={linkedRepo}
        githubInfo={githubInfo}
        onClose={() => setDriveModalOpen(false)}
        onSignInGoogle={handleGoogleSignIn}
        onLinkDriveFolder={handleLinkDriveFolder}
        onSaveGitHubOnly={handleSaveGitHubOnly}
      />

      {/* Permanent Delete Confirmation Dialog (never window.confirm) */}
      <ConfirmActionModal
        isOpen={Boolean(deleteTargetFile)}
        title="حذف نهائي من Google Drive وقاعدة البيانات"
        description={
          deleteTargetFile
            ? `هل أنت متأكد من حذف «${deleteTargetFile.finalName}» نهائياً؟ سيُحذف الملف من Google Drive ومن قاعدة البيانات وملخصاته ولن يعود للمستخدمين مرة أخرى.`
            : ''
        }
        confirmLabel="تأكيد الحذف النهائي"
        isBusy={isDeletingFile}
        onConfirm={() => void handleConfirmPermanentDelete()}
        onCancel={() => {
          if (!isDeletingFile) setDeleteTargetFile(null);
        }}
      />
    </div>
  );
}
