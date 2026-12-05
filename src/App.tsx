import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Archive,
  ArrowRight,
  Check,
  ChevronDown,
  Download,
  Eye,
  FileText,
  Folder,
  FolderOpen,
  FolderPlus,
  FolderUp,
  Loader2,
  Pencil,
  Search,
  ShieldCheck,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import { FilePreviewModal } from './components/FilePreviewModal';
import { LocalAiAssistantPanel } from './components/LocalAiAssistantPanel';
import {
  askLocalAi,
  createFolder,
  deleteOrganizedFile,
  fetchAiStatus,
  fetchWorkspace,
  getAllFoldersZipDownloadUrl,
  getFileDownloadUrl,
  getFolderZipDownloadUrl,
  runSmartAudit,
  triggerAiSync,
  updateOrganizedFile,
  uploadAndOrganizeFiles,
  type UploadProgressInfo,
} from './services/organizerApi';
import {
  AiQueryResponse,
  AiScanStatus,
  OrganizedFile,
  SmartAuditReport,
  WorkspaceSnapshot,
} from './types/organizer';

type ActiveTab = 'files' | 'report' | 'duplicates';

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb.toFixed(1)} KB`;
  return `${(kb / 1024).toFixed(2)} MB`;
}

export default function App() {
  const [workspace, setWorkspace] = useState<WorkspaceSnapshot | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [activeTab, setActiveTab] = useState<ActiveTab>('files');
  const [selectedFolder, setSelectedFolder] = useState<string | 'ALL'>('ALL');
  const [searchQuery, setSearchQuery] = useState('');

  // Upload state
  const [pendingFiles, setPendingFiles] = useState<File[]>([]);
  const [uploadTargetFolder, setUploadTargetFolder] = useState<string>('AUTO');
  const [isProcessingBatch, setIsProcessingBatch] = useState(false);
  const [uploadProgress, setUploadProgress] = useState<UploadProgressInfo | null>(null);
  const [isDragging, setIsDragging] = useState(false);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const folderInputRef = useRef<HTMLInputElement | null>(null);

  // Add folder & mobile drawer state
  const [newFolderName, setNewFolderName] = useState('');
  const [isAddingFolder, setIsAddingFolder] = useState(false);
  const [showNewFolderInput, setShowNewFolderInput] = useState(false);
  const [mobileFoldersOpen, setMobileFoldersOpen] = useState(false);

  // Inline edit / delete / preview state
  const [editingFileId, setEditingFileId] = useState<string | null>(null);
  const [editingNameValue, setEditingNameValue] = useState('');
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [expandedSummaryId, setExpandedSummaryId] = useState<string | null>(null);
  const [previewFileId, setPreviewFileId] = useState<string | null>(null);
  const [isAuditing, setIsAuditing] = useState(false);
  const [auditReport, setAuditReport] = useState<SmartAuditReport | null>(null);

  // Local AI Knowledge Base & Fast Semantic Search state
  const [aiStatus, setAiStatus] = useState<AiScanStatus | null>(null);
  const [isQueryingAi, setIsQueryingAi] = useState(false);
  const [aiQueryResponse, setAiQueryResponse] = useState<AiQueryResponse | null>(null);
  const [aiError, setAiError] = useState<string | null>(null);

  useEffect(() => {
    let mounted = true;
    const syncWorkspace = (initial = false) => {
      fetchWorkspace()
        .then((data) => {
          if (mounted) {
            setWorkspace(data);
            setErrorMessage(null);
          }
        })
        .catch((err) => {
          if (mounted && initial) {
            setErrorMessage(err instanceof Error ? err.message : 'تعذر تحميل مساحة العمل.');
          }
        })
        .finally(() => {
          if (mounted && initial) setIsLoading(false);
        });
    };

    syncWorkspace(true);

    // Automatically walk & verify all files on open so every file has a summary & folder comparison
    triggerAiSync(false)
      .then((status) => {
        if (mounted) setAiStatus(status);
      })
      .catch(() => {
        fetchAiStatus()
          .then((status) => {
            if (mounted) setAiStatus(status);
          })
          .catch(() => {});
      });

    const handleFocus = () => syncWorkspace(false);
    const handleVisibility = () => {
      if (document.visibilityState === 'visible') syncWorkspace(false);
    };
    window.addEventListener('focus', handleFocus);
    document.addEventListener('visibilitychange', handleVisibility);
    const intervalId = window.setInterval(() => {
      if (document.visibilityState === 'visible') {
        syncWorkspace(false);
      }
    }, 10000);

    return () => {
      mounted = false;
      window.removeEventListener('focus', handleFocus);
      document.removeEventListener('visibilitychange', handleVisibility);
      window.clearInterval(intervalId);
    };
  }, []);

  // Poll AI status while background 50-page indexing is running, then refresh workspace summaries
  useEffect(() => {
    if (!aiStatus?.isScanning) return;
    let active = true;
    const timer = window.setInterval(() => {
      fetchAiStatus()
        .then((status) => {
          if (!active) return;
          setAiStatus(status);
          if (!status.isScanning) {
            fetchWorkspace()
              .then((ws) => {
                if (active) setWorkspace(ws);
              })
              .catch(() => {});
          }
        })
        .catch(() => {});
    }, 2000);

    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, [aiStatus?.isScanning]);

  const folderCounts = useMemo(() => {
    const counts = new Map<string, number>();
    if (!workspace) return counts;
    for (const folder of workspace.folders) {
      counts.set(folder, 0);
    }
    for (const file of workspace.files) {
      counts.set(file.folderName, (counts.get(file.folderName) ?? 0) + 1);
    }
    return counts;
  }, [workspace]);

  const filteredFiles = useMemo(() => {
    if (!workspace) return [];
    const q = searchQuery.trim().toLowerCase();
    return workspace.files.filter((file) => {
      if (selectedFolder !== 'ALL' && file.folderName !== selectedFolder) {
        return false;
      }
      if (!q) return true;
      return (
        file.finalName.toLowerCase().includes(q) ||
        file.originalName.toLowerCase().includes(q) ||
        file.folderName.toLowerCase().includes(q) ||
        file.summary.toLowerCase().includes(q)
      );
    });
  }, [workspace, selectedFolder, searchQuery]);

  const renamedCount = useMemo(
    () => workspace?.files.filter((f) => f.namingStatus === 'renamed_after_review').length ?? 0,
    [workspace]
  );

  const previewFile = useMemo(
    () => workspace?.files.find((f) => f.id === previewFileId) ?? null,
    [workspace, previewFileId]
  );

  const handleFilesSelected = (incoming: FileList | File[]) => {
    const list = Array.from(incoming).filter(
      (f) => f.name !== '.DS_Store' && f.name.toLowerCase() !== 'thumbs.db' && !f.name.startsWith('._')
    );
    if (list.length === 0) return;
    setPendingFiles((prev) => [...prev, ...list]);
    setErrorMessage(null);
  };

  const handleRemovePending = (index: number) => {
    setPendingFiles((prev) => prev.filter((_, idx) => idx !== index));
  };

  const handleProcessUpload = async () => {
    if (pendingFiles.length === 0 || isProcessingBatch) return;
    setIsProcessingBatch(true);
    setUploadProgress(null);
    setErrorMessage(null);
    let completedCount = 0;
    try {
      const updated = await uploadAndOrganizeFiles(pendingFiles, uploadTargetFolder, {
        onProgress: (info) => setUploadProgress(info),
        onFileComplete: (partialWorkspace, completedIdx) => {
          completedCount = completedIdx + 1;
          setWorkspace(partialWorkspace);
        },
      });
      setWorkspace(updated);
      setPendingFiles([]);
      fetchAiStatus().then(setAiStatus).catch(() => {});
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
      setErrorMessage(err instanceof Error ? err.message : 'تعذر رفع الملفات المحددة.');
    } finally {
      setIsProcessingBatch(false);
      setUploadProgress(null);
    }
  };

  const handleCreateFolder = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = newFolderName.trim();
    if (!trimmed || isAddingFolder) return;
    setIsAddingFolder(true);
    setErrorMessage(null);
    try {
      const updated = await createFolder(trimmed);
      setWorkspace(updated);
      setNewFolderName('');
      setShowNewFolderInput(false);
      setSelectedFolder(trimmed);
      setActiveTab('files');
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : 'تعذر إنشاء المجلد.');
    } finally {
      setIsAddingFolder(false);
    }
  };

  const handleStartRename = (file: OrganizedFile) => {
    setEditingFileId(file.id);
    setEditingNameValue(file.finalName);
  };

  const handleSaveRename = async (fileId: string) => {
    const trimmed = editingNameValue.trim();
    if (!trimmed) return;
    try {
      const updated = await updateOrganizedFile(fileId, { finalName: trimmed });
      setWorkspace(updated);
      setEditingFileId(null);
      fetchAiStatus().then(setAiStatus).catch(() => {});
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : 'تعذر تعديل اسم الملف.');
    }
  };

  const handleChangeFolder = async (fileId: string, nextFolder: string) => {
    try {
      const updated = await updateOrganizedFile(fileId, { folderName: nextFolder });
      setWorkspace(updated);
      fetchAiStatus().then(setAiStatus).catch(() => {});
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : 'تعذر نقل الملف.');
    }
  };

  const handleDeleteFile = async (fileId: string) => {
    try {
      const updated = await deleteOrganizedFile(fileId);
      setWorkspace(updated);
      setConfirmDeleteId(null);
      fetchAiStatus().then(setAiStatus).catch(() => {});
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : 'تعذر حذف الملف.');
    }
  };

  const handleSmartAudit = async () => {
    if (isAuditing) return;
    setIsAuditing(true);
    setErrorMessage(null);
    try {
      const result = await runSmartAudit();
      setWorkspace(result.workspace);
      setAuditReport(result.audit);
      fetchAiStatus().then(setAiStatus).catch(() => {});
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : 'تعذر تنفيذ الفحص الذكي للملفات.');
    } finally {
      setIsAuditing(false);
    }
  };

  const handleAskLocalAi = async (query: string, folderFilter: string) => {
    setIsQueryingAi(true);
    setAiError(null);
    try {
      const res = await askLocalAi(query, folderFilter);
      setAiQueryResponse(res);
    } catch (err) {
      setAiError(err instanceof Error ? err.message : 'تعذر البحث في قاعدة المعرفة المحلية.');
    } finally {
      setIsQueryingAi(false);
    }
  };

  const handleTriggerAiSync = async (force = false) => {
    setAiError(null);
    try {
      const status = await triggerAiSync(force);
      setAiStatus(status);
    } catch (err) {
      setAiError(err instanceof Error ? err.message : 'تعذر تحديث قاعدة المعرفة المحلية.');
    }
  };

  return (
    <div className="min-h-screen bg-slate-50 text-slate-900 flex flex-col">
      {/* Top Bar Contract: Responsive across mobile, tablet, desktop */}
      <header className="sticky top-0 z-30 bg-white border-b border-slate-200 px-3.5 sm:px-6 py-2.5 sm:py-3.5">
        <div className="max-w-[1440px] mx-auto flex flex-col md:flex-row md:items-center justify-between gap-2.5 md:gap-6 lg:gap-8">
          <div className="flex items-center justify-between gap-3">
            {/* Zone 1: Single text element wordmark */}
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

            {/* Mobile/Tablet compact primary CTA */}
            <a
              href={getAllFoldersZipDownloadUrl()}
              download="جميع_المجلدات_المنظمة.zip"
              className="md:hidden inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold text-white bg-blue-600 rounded-lg hover:bg-blue-700 transition-colors whitespace-nowrap shrink-0"
            >
              <Archive className="w-3.5 h-3.5" />
              <span>تنزيل الكل (ZIP)</span>
            </a>
          </div>

          {/* Zone 2: Concise single-line nav links (horizontally scrollable on very narrow phones) */}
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
              تقرير المراجعة الأخيرة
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
              {workspace && workspace.deletedDuplicates.length > 0 && (
                <span className="mr-1.5 font-mono text-xs text-slate-500 tabular-nums">
                  ({workspace.deletedDuplicates.length})
                </span>
              )}
            </button>
          </nav>

          {/* Zone 3: Desktop primary CTA */}
          <div className="hidden md:block shrink-0">
            <a
              href={getAllFoldersZipDownloadUrl()}
              download="جميع_المجلدات_المنظمة.zip"
              className="inline-flex items-center gap-2 px-4 py-2 text-xs font-semibold text-white bg-blue-600 rounded-lg hover:bg-blue-700 transition-colors whitespace-nowrap shrink-0 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-600"
            >
              <Archive className="w-4 h-4" />
              <span>تنزيل جميع المجلدات (ZIP)</span>
            </a>
          </div>
        </div>
      </header>

      {/* Main Workspace Canvas */}
      <div className="flex-1 max-w-[1440px] w-full mx-auto flex flex-col lg:flex-row">
        {/* Mobile & Tablet Compact Folders Bar + Collapsible Drawer */}
        <div className="lg:hidden bg-white border-b border-slate-200 px-3.5 sm:px-5 py-3 flex flex-col gap-2.5">
          <div className="flex items-center justify-between gap-2">
            <button
              type="button"
              onClick={() => setMobileFoldersOpen((v) => !v)}
              className="inline-flex items-center gap-2 text-xs sm:text-sm font-bold text-slate-900 cursor-pointer"
            >
              <FolderOpen className="w-4 h-4 text-blue-600 shrink-0" />
              <span>
                المجلدات ({workspace?.folders.length ?? 0})
                {selectedFolder !== 'ALL' ? ` · ${selectedFolder}` : ''}
              </span>
              <ChevronDown
                className={`w-4 h-4 text-slate-500 transition-transform ${
                  mobileFoldersOpen ? 'rotate-180' : ''
                }`}
              />
            </button>

            <div className="flex items-center gap-2">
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
              <button
                type="button"
                onClick={handleSmartAudit}
                disabled={isAuditing}
                className="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-medium text-slate-800 bg-slate-100 border border-slate-200 rounded-lg hover:bg-slate-200 disabled:opacity-60 cursor-pointer whitespace-nowrap"
              >
                {isAuditing ? (
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                ) : (
                  <ShieldCheck className="w-3.5 h-3.5 text-emerald-700" />
                )}
                <span>فحص ذكي</span>
              </button>
            </div>
          </div>

          {/* Horizontal quick folder switcher for phones & tablets */}
          {!mobileFoldersOpen && workspace && (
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
                الكل ({workspace.files.length})
              </button>
              {workspace.folders.map((folder) => {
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

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-1.5">
                <button
                  type="button"
                  onClick={() => {
                    setSelectedFolder('ALL');
                    setActiveTab('files');
                    setMobileFoldersOpen(false);
                  }}
                  className={`flex items-center justify-between gap-2 px-3 py-2 rounded-lg text-xs transition-colors cursor-pointer ${
                    selectedFolder === 'ALL' && activeTab === 'files'
                      ? 'bg-slate-900 text-white font-medium'
                      : 'bg-slate-50 text-slate-700 hover:bg-slate-100'
                  }`}
                >
                  <span className="flex items-center gap-2 truncate">
                    <FolderOpen className="w-4 h-4 shrink-0" />
                    <span className="truncate">جميع المجلدات</span>
                  </span>
                  <span className="font-mono tabular-nums">{workspace?.files.length ?? 0}</span>
                </button>

                {workspace?.folders.map((folder) => {
                  const count = folderCounts.get(folder) ?? 0;
                  const isSelected = selectedFolder === folder && activeTab === 'files';
                  return (
                    <div
                      key={folder}
                      className={`flex items-center justify-between gap-1 rounded-lg ${
                        isSelected ? 'bg-blue-50 text-blue-800' : 'bg-slate-50 text-slate-700'
                      }`}
                    >
                      <button
                        type="button"
                        onClick={() => {
                          setSelectedFolder(folder);
                          setActiveTab('files');
                          setMobileFoldersOpen(false);
                        }}
                        className="flex-1 min-w-0 flex items-center justify-between gap-2 px-3 py-2 text-xs text-right cursor-pointer"
                      >
                        <span className="flex items-center gap-2 min-w-0">
                          <Folder className={`w-3.5 h-3.5 shrink-0 ${isSelected ? 'text-blue-600' : 'text-slate-400'}`} />
                          <span className="truncate font-medium">{folder}</span>
                        </span>
                        <span className="font-mono tabular-nums text-slate-500">{count}</span>
                      </button>
                      {count > 0 && (
                        <a
                          href={getFolderZipDownloadUrl(folder)}
                          download={`${folder}.zip`}
                          className="p-2 text-slate-400 hover:text-blue-600 shrink-0"
                        >
                          <Download className="w-3.5 h-3.5" />
                        </a>
                      )}
                    </div>
                  );
                })}
              </div>
            </div>
          )}
        </div>

        {/* Desktop Sidebar: Persistent Folders List */}
        <aside className="hidden lg:flex w-72 shrink-0 bg-white border-l border-slate-200 p-5 flex-col gap-5">
          <div className="flex items-center justify-between gap-2">
            <h2 className="text-sm font-bold text-slate-900">المجلدات المعتمدة</h2>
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
                {workspace?.files.length ?? 0}
              </span>
            </button>

            {workspace?.folders.map((folder) => {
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
                    <a
                      href={getFolderZipDownloadUrl(folder)}
                      download={`${folder}.zip`}
                      title={`تنزيل مجلد ${folder} مضغوطاً`}
                      className="p-2 text-slate-400 hover:text-blue-600 transition-colors shrink-0"
                    >
                      <Download className="w-3.5 h-3.5" />
                    </a>
                  )}
                </div>
              );
            })}
          </div>

          <div className="mt-auto pt-4 border-t border-slate-200 flex flex-col gap-3">
            <button
              type="button"
              onClick={handleSmartAudit}
              disabled={isAuditing}
              className="w-full inline-flex items-center justify-center gap-2 px-3 py-2 text-xs font-semibold text-slate-800 bg-slate-100 hover:bg-slate-200 border border-slate-200 rounded-lg transition-colors disabled:opacity-60 cursor-pointer"
            >
              {isAuditing ? (
                <>
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  <span>جاري الفحص الذكي...</span>
                </>
              ) : (
                <>
                  <ShieldCheck className="w-3.5 h-3.5 text-emerald-700" />
                  <span>فحص ذكي لحفظ الملفات</span>
                </>
              )}
            </button>
            <p className="text-xs text-slate-500 leading-relaxed">
              تبقى قائمة المجلدات والملفات محفوظة داخل ملفات التطبيق تلقائياً، ويمكنك تشغيل الفحص الذكي للتحقق من حفظ كل الملفات.
            </p>
          </div>
        </aside>

        {/* Main Viewport */}
        <main className="flex-1 min-w-0 p-3.5 sm:p-5 lg:p-8 flex flex-col gap-4 sm:gap-6">
          {/* Error Banner */}
          {errorMessage && (
            <div className="flex items-center justify-between gap-4 px-4 py-3 bg-red-50 border border-red-200 rounded-lg text-sm text-red-800">
              <span>{errorMessage}</span>
              <button
                type="button"
                onClick={() => setErrorMessage(null)}
                className="text-red-600 hover:text-red-800 cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
          )}

          {/* Smart Audit Result Banner */}
          {auditReport && (
            <div className="flex items-center justify-between gap-4 px-4 py-3 bg-emerald-50 border border-emerald-200 rounded-lg text-xs text-emerald-900">
              <div className="flex items-center gap-2 leading-relaxed">
                <ShieldCheck className="w-4 h-4 text-emerald-700 shrink-0" />
                <span>
                  نتيجة الفحص الذكي: تم التحقق من حفظ{' '}
                  <strong className="font-mono tabular-nums">{auditReport.verifiedCount}</strong> من أصل{' '}
                  <strong className="font-mono tabular-nums">{auditReport.totalFiles}</strong> ملف داخل ملفات التطبيق
                  {auditReport.repairedCount > 0 && `، وتمت استعادة وحفظ ${auditReport.repairedCount} ملف`}
                  {auditReport.importedCount > 0 && `، وتم ضم وحفظ ${auditReport.importedCount} ملف جديد من المشروع`}
                  {auditReport.missingCount > 0 && ` (تعذر العثور على ${auditReport.missingCount} ملف)`}.
                </span>
              </div>
              <button
                type="button"
                onClick={() => setAuditReport(null)}
                className="text-emerald-700 hover:text-emerald-950 cursor-pointer shrink-0"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
          )}

          {/* Local AI Knowledge Base & Fast Descriptive Search */}
          <LocalAiAssistantPanel
            folders={workspace?.folders ?? []}
            aiStatus={aiStatus}
            isQuerying={isQueryingAi}
            queryResponse={aiQueryResponse}
            aiError={aiError}
            onAsk={handleAskLocalAi}
            onClearResults={() => setAiQueryResponse(null)}
            onSyncNow={handleTriggerAiSync}
            onPreviewFile={(fileId) => setPreviewFileId(fileId)}
            onOpenFolder={(folderName) => {
              setSelectedFolder(folderName);
              setActiveTab('files');
            }}
          />

          {/* Upload & Full-Review Panel */}
          <section className="bg-white border border-slate-200 rounded-xl p-3.5 sm:p-5">
            <div className="flex flex-col md:flex-row md:items-center justify-between gap-3.5 sm:gap-4 mb-4">
              <div>
                <h1 className="text-sm sm:text-base font-bold text-slate-900">
                  رفع ومراجعة ملفات جديدة
                </h1>
                <p className="text-xs text-slate-500 mt-1 leading-relaxed">
                  الملفات المسماة بأسماء واضحة تبقى كما هي، والملفات غير المسماة أو المرمّزة أو الصور تُقرأ وتُراجع وتُسمّى وتُفرز تلقائياً مع حذف التكرارات.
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
                    if (el) {
                      el.webkitdirectory = true;
                    }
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
                        <span>
                          {uploadTargetFolder === 'AUTO'
                            ? 'جاري المراجعة الكاملة...'
                            : 'جاري الرفع والحفظ...'}
                        </span>
                      </>
                    ) : (
                      <span>
                        {uploadTargetFolder === 'AUTO'
                          ? `بدء المراجعة والتنظيم (${pendingFiles.length})`
                          : `رفع مباشر إلى «${uploadTargetFolder}» (${pendingFiles.length})`}
                      </span>
                    )}
                  </button>
                )}
              </div>
            </div>

            {workspace && (
              <div className="mb-3 flex flex-col sm:flex-row sm:flex-wrap sm:items-center gap-2 text-xs">
                <label htmlFor="upload-target-folder" className="font-medium text-slate-700">
                  مجلد الحفظ المستهدف:
                </label>
                <select
                  id="upload-target-folder"
                  value={uploadTargetFolder}
                  onChange={(e) => setUploadTargetFolder(e.target.value)}
                  className="w-full sm:w-auto max-w-full px-3 py-1.5 text-xs font-medium bg-slate-50 border border-slate-300 rounded-lg text-slate-800 focus:outline-none focus:border-blue-600 cursor-pointer"
                >
                  <option value="AUTO">تصنيف ومراجعة تلقائية حسب المحتوى</option>
                  {workspace.folders.map((folder) => (
                    <option key={folder} value={folder}>
                      رفع مباشر إلى: {folder} (بدون مراجعة)
                    </option>
                  ))}
                </select>
                {selectedFolder !== 'ALL' && uploadTargetFolder !== selectedFolder && (
                  <button
                    type="button"
                    onClick={() => setUploadTargetFolder(selectedFolder)}
                    className="text-xs font-medium text-blue-600 hover:text-blue-800 cursor-pointer"
                  >
                    اختيار المجلد المفتوح («{selectedFolder}»)
                  </button>
                )}
              </div>
            )}

            <div
              onDragOver={(e) => {
                e.preventDefault();
                setIsDragging(true);
              }}
              onDragLeave={() => setIsDragging(false)}
              onDrop={(e) => {
                e.preventDefault();
                setIsDragging(false);
                if (e.dataTransfer.files) {
                  handleFilesSelected(e.dataTransfer.files);
                }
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
                  اسحب الملفات وأفلتها هنا (PDF، مستندات، صور، نصوص) أو اضغط على «اختيار ملفات»
                </div>
              ) : (
                <div className="flex flex-col gap-2">
                  <div className="text-xs font-medium text-slate-700">
                    ملفات جاهزة للمراجعة ({pendingFiles.length}):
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
                          onClick={() => handleRemovePending(idx)}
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
                      : uploadTargetFolder === 'AUTO'
                        ? 'جاري المراجعة والحفظ في ملفات المشروع...'
                        : 'جاري الحفظ في ملفات المشروع...'}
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

          {/* Compact Metric Summary Row (unboxed metadata style) */}
          {workspace && (
            <div className="flex flex-wrap items-center justify-between gap-4 px-1 text-xs text-slate-600 border-b border-slate-200 pb-4">
              <div className="flex flex-wrap items-center gap-3">
                <span>
                  إجمالي الملفات المعتمدة:{' '}
                  <strong className="font-mono text-slate-900 tabular-nums">
                    {workspace.files.length}
                  </strong>
                </span>
                <span aria-hidden="true">·</span>
                <span>
                  ملفات سُمّيت بعد المراجعة:{' '}
                  <strong className="font-mono text-slate-900 tabular-nums">
                    {renamedCount}
                  </strong>
                </span>
                <span aria-hidden="true">·</span>
                <span>
                  المجلدات:{' '}
                  <strong className="font-mono text-slate-900 tabular-nums">
                    {workspace.folders.length}
                  </strong>
                </span>
                <span aria-hidden="true">·</span>
                <span>
                  مكررات محذوفة:{' '}
                  <strong className="font-mono text-red-700 tabular-nums">
                    {workspace.deletedDuplicates.length}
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
                      placeholder="بحث بالاسم أو المحتوى..."
                      className="w-full pr-8 pl-3 py-2 sm:py-1.5 text-xs bg-white border border-slate-200 rounded-lg focus:outline-none focus:border-blue-600"
                    />
                  </div>
                  {selectedFolder !== 'ALL' && (
                    <a
                      href={getFolderZipDownloadUrl(selectedFolder)}
                      download={`${selectedFolder}.zip`}
                      className="inline-flex items-center justify-center gap-1.5 px-3 py-2 sm:py-1.5 text-xs font-semibold text-blue-700 bg-blue-50 border border-blue-200 rounded-lg hover:bg-blue-100 transition-colors whitespace-nowrap shrink-0"
                    >
                      <Download className="w-3.5 h-3.5" />
                      <span>تنزيل مجلد «{selectedFolder}» (ZIP)</span>
                    </a>
                  )}
                </div>
              )}
            </div>
          )}

          {/* Loading Skeleton */}
          {isLoading && (
            <div className="bg-white border border-slate-200 rounded-xl p-6 space-y-3">
              <div className="h-5 bg-slate-100 rounded w-1/3" />
              <div className="h-10 bg-slate-100 rounded w-full" />
              <div className="h-10 bg-slate-100 rounded w-full" />
              <div className="h-10 bg-slate-100 rounded w-full" />
            </div>
          )}

          {/* TAB 1: Folder Explorer + Files Table */}
          {!isLoading && workspace && activeTab === 'files' && (
            <div className="flex flex-col gap-6">
              {/* Folder Explorer Grid (when at root and not filtering by text) */}
              {selectedFolder === 'ALL' && !searchQuery.trim() && (
                <section className="space-y-3">
                  <div className="flex items-center justify-between">
                    <h2 className="text-sm font-bold text-slate-900">
                      المجلدات ({workspace.folders.length})
                    </h2>
                    <span className="text-xs text-slate-500">
                      اضغط على أي مجلد للدخول إليه وتصفح ملفاته
                    </span>
                  </div>

                  <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-3 gap-3">
                    {workspace.folders.map((folder) => {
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
                          className="group bg-white border border-slate-200 hover:border-blue-400 rounded-xl p-4 flex items-center justify-between gap-3 transition-colors cursor-pointer focus-visible:outline-2 focus-visible:outline-blue-600"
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
                              <a
                                href={getFolderZipDownloadUrl(folder)}
                                download={`${folder}.zip`}
                                onClick={(e) => e.stopPropagation()}
                                title={`تنزيل مجلد ${folder} مضغوطاً`}
                                className="p-2 text-slate-400 hover:text-blue-600 hover:bg-blue-50 rounded-lg transition-colors"
                              >
                                <Download className="w-4 h-4" />
                              </a>
                            )}
                            <span className="text-xs font-medium text-blue-600 group-hover:text-blue-700 whitespace-nowrap px-2 py-1">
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
                      {selectedFolder === 'ALL'
                        ? 'كافة الملفات المنظمة'
                        : selectedFolder}
                    </span>
                    <span className="font-mono text-xs font-normal text-slate-500 tabular-nums">
                      ({filteredFiles.length})
                    </span>
                  </div>
                  {selectedFolder !== 'ALL' && (
                    <button
                      type="button"
                      onClick={() => setSelectedFolder('ALL')}
                      className="text-xs text-slate-600 hover:text-slate-900 cursor-pointer"
                    >
                      العودة لقائمة المجلدات
                    </button>
                  )}
                </div>

              {filteredFiles.length === 0 ? (
                <div className="p-10 text-center text-sm text-slate-500">
                  {selectedFolder === 'ALL'
                    ? 'لا توجد ملفات مطابقة لبحثك حالياً.'
                    : `لا توجد ملفات داخل مجلد «${selectedFolder}» حتى الآن. يمكنك رفع ملفات جديدة أو نقل ملفات إليه.`}
                </div>
              ) : (
                <div className="divide-y divide-slate-200">
                  {filteredFiles.map((file) => {
                    const isEditing = editingFileId === file.id;
                    const isExpanded = expandedSummaryId === file.id;
                    const isConfirmingDelete = confirmDeleteId === file.id;

                    return (
                      <div
                        key={file.id}
                        className="px-3.5 sm:px-5 py-3.5 sm:py-4 hover:bg-slate-50/70 transition-colors flex flex-col gap-2.5"
                      >
                        <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3">
                          {/* File Identity */}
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
                                  onClick={() => handleSaveRename(file.id)}
                                  className="p-1.5 text-white bg-blue-600 rounded-lg hover:bg-blue-700 cursor-pointer"
                                  title="حفظ الاسم"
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
                                  onClick={() => handleStartRename(file)}
                                  title="تعديل الاسم"
                                  className="p-1 text-slate-400 hover:text-slate-700 cursor-pointer shrink-0"
                                >
                                  <Pencil className="w-3.5 h-3.5" />
                                </button>
                              </div>
                            )}

                            {/* Clean Zero-Pill Metadata Line */}
                            <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-slate-500">
                              <span>
                                الأصلي:{' '}
                                <span className="font-mono text-slate-700" dir="ltr">
                                  {file.originalName}
                                </span>
                              </span>
                              <span aria-hidden="true">·</span>
                              <span
                                className={
                                  file.namingStatus === 'renamed_after_review'
                                    ? 'text-blue-700 font-medium'
                                    : 'text-emerald-700 font-medium'
                                }
                              >
                                {file.namingStatus === 'renamed_after_review'
                                  ? 'سُمّي بعد المراجعة الكاملة'
                                  : 'بقي الاسم الأصلي كما هو'}
                              </span>
                              <span aria-hidden="true">·</span>
                              <span className="font-mono tabular-nums">
                                {formatBytes(file.sizeBytes)}
                              </span>
                              <span aria-hidden="true">·</span>
                              <button
                                type="button"
                                onClick={() =>
                                  setExpandedSummaryId(isExpanded ? null : file.id)
                                }
                                className="inline-flex items-center gap-1 text-slate-600 hover:text-blue-700 cursor-pointer"
                              >
                                <span>{isExpanded ? 'إخفاء الملخص' : 'عرض ملخص المراجعة'}</span>
                                <ChevronDown
                                  className={`w-3.5 h-3.5 transition-transform ${
                                    isExpanded ? 'rotate-180' : ''
                                  }`}
                                />
                              </button>
                            </div>
                          </div>

                          {/* Folder Selector + Download + Delete */}
                          <div className="flex flex-wrap items-center gap-2 shrink-0">
                            <select
                              value={file.folderName}
                              onChange={(e) => handleChangeFolder(file.id, e.target.value)}
                              aria-label="المجلد المستهدف"
                              className="w-full sm:w-auto px-3 py-2 sm:py-1.5 text-xs font-medium bg-slate-50 border border-slate-200 rounded-lg text-slate-800 focus:outline-none focus:border-blue-600 cursor-pointer"
                            >
                              {workspace.folders.map((folder) => (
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

                            <a
                              href={getFileDownloadUrl(file.id)}
                              download={file.finalName}
                              className="flex-1 sm:flex-initial inline-flex items-center justify-center gap-1.5 px-3 py-2 sm:py-1.5 text-xs font-medium text-slate-700 bg-white border border-slate-300 rounded-lg hover:bg-slate-50 transition-colors whitespace-nowrap shrink-0"
                            >
                              <Download className="w-3.5 h-3.5" />
                              <span>تنزيل</span>
                            </a>

                            {isConfirmingDelete ? (
                              <div className="flex items-center gap-1">
                                <button
                                  type="button"
                                  onClick={() => handleDeleteFile(file.id)}
                                  className="px-2.5 py-2 sm:py-1.5 text-xs font-semibold text-white bg-red-600 rounded-lg hover:bg-red-700 cursor-pointer whitespace-nowrap"
                                >
                                  تأكيد الحذف
                                </button>
                                <button
                                  type="button"
                                  onClick={() => setConfirmDeleteId(null)}
                                  className="px-2 py-2 sm:py-1.5 text-xs text-slate-600 hover:text-slate-900 cursor-pointer"
                                >
                                  تراجع
                                </button>
                              </div>
                            ) : (
                              <button
                                type="button"
                                onClick={() => setConfirmDeleteId(file.id)}
                                title="حذف الملف"
                                className="p-2 text-slate-400 hover:text-red-600 rounded-lg hover:bg-red-50 transition-colors cursor-pointer"
                              >
                                <Trash2 className="w-4 h-4" />
                              </button>
                            )}
                          </div>
                        </div>

                        {isExpanded && (
                          <div className="mt-1 p-3.5 bg-slate-50 border border-slate-200 rounded-lg text-xs text-slate-700 leading-relaxed space-y-1.5">
                            <div>
                              <span className="font-semibold text-slate-900">ملخص المحتوى: </span>
                              {file.summary}
                            </div>
                            <div>
                              <span className="font-semibold text-slate-900">سبب التصنيف: </span>
                              {file.classificationReason}
                            </div>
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

          {/* TAB 2: Latest Batch Review Report */}
          {!isLoading && workspace && activeTab === 'report' && (
            <section className="bg-white border border-slate-200 rounded-xl overflow-hidden">
              <div className="px-5 py-3.5 border-b border-slate-200">
                <h2 className="text-sm font-bold text-slate-900">
                  تقرير المراجعة الكاملة للدفعة الأخيرة ({workspace.lastBatchReport.length} ملف)
                </h2>
                <p className="text-xs text-slate-500 mt-0.5">
                  يعرض الاسم الحالي لكل ملف، والاسم المقترح الجديد بعد المراجعة، والمجلد المختار، والملفات المكررة المحذوفة.
                </p>
              </div>

              {workspace.lastBatchReport.length === 0 ? (
                <div className="p-10 text-center text-sm text-slate-500">
                  لم تتم مراجعة دفعات بعد.
                </div>
              ) : (
                <>
                  {/* Mobile Card List (< md) */}
                  <div className="md:hidden divide-y divide-slate-200">
                    {workspace.lastBatchReport.map((item, idx) => (
                      <div key={`m-${item.originalName}-${idx}`} className="p-3.5 space-y-2 text-xs">
                        <div className="flex items-start justify-between gap-2">
                          <div className="min-w-0">
                            <div className="font-mono text-slate-500 truncate" dir="ltr">
                              {item.originalName} ({formatBytes(item.sizeBytes)})
                            </div>
                            <div className="font-bold text-slate-900 mt-0.5 text-sm">
                              {item.status === 'deleted_duplicate'
                                ? `مطابق لـ: ${item.matchedDuplicateName}`
                                : item.finalName}
                            </div>
                          </div>
                          <span
                            className={`shrink-0 font-semibold ${
                              item.status === 'deleted_duplicate'
                                ? 'text-red-700'
                                : item.status === 'renamed_after_review'
                                  ? 'text-blue-700'
                                  : 'text-emerald-700'
                            }`}
                          >
                            {item.status === 'deleted_duplicate'
                              ? 'حُذف (مكرر)'
                              : item.status === 'renamed_after_review'
                                ? 'تسمية جديدة'
                                : 'بقي الأصلي'}
                          </span>
                        </div>
                        {item.folderName && (
                          <button
                            type="button"
                            onClick={() => {
                              setSelectedFolder(item.folderName!);
                              setActiveTab('files');
                            }}
                            className="inline-flex items-center gap-1 text-blue-700 font-medium cursor-pointer"
                          >
                            <Folder className="w-3.5 h-3.5" />
                            <span>{item.folderName}</span>
                          </button>
                        )}
                        <p className="text-slate-600 leading-relaxed">{item.summary}</p>
                        {item.fileId && item.finalName && (
                          <div className="flex items-center gap-2 pt-1">
                            <button
                              type="button"
                              onClick={() => setPreviewFileId(item.fileId)}
                              className="flex-1 inline-flex items-center justify-center gap-1.5 px-3 py-1.5 font-semibold text-blue-700 bg-blue-50 border border-blue-200 rounded-lg cursor-pointer"
                            >
                              <Eye className="w-3.5 h-3.5" />
                              <span>معاينة</span>
                            </button>
                            <a
                              href={getFileDownloadUrl(item.fileId)}
                              download={item.finalName}
                              className="flex-1 inline-flex items-center justify-center gap-1.5 px-3 py-1.5 font-medium text-slate-700 bg-white border border-slate-300 rounded-lg"
                            >
                              <Download className="w-3.5 h-3.5" />
                              <span>تنزيل</span>
                            </a>
                          </div>
                        )}
                      </div>
                    ))}
                  </div>

                  {/* Desktop & Tablet Table (md+) */}
                  <div className="hidden md:block overflow-x-auto">
                    <table className="w-full text-right text-xs">
                      <thead className="bg-slate-50 border-b border-slate-200 text-slate-600 font-semibold">
                        <tr>
                          <th className="px-4 py-3">الاسم الحالي (المرفوع)</th>
                          <th className="px-4 py-3">الإجراء</th>
                          <th className="px-4 py-3">الاسم الجديد / المعتمد</th>
                          <th className="px-4 py-3">المجلد</th>
                          <th className="px-4 py-3">تفاصيل المراجعة</th>
                          <th className="px-4 py-3 text-left">تنزيل</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-200">
                        {workspace.lastBatchReport.map((item, idx) => (
                          <tr key={`${item.originalName}-${idx}`} className="hover:bg-slate-50/60">
                            <td className="px-4 py-3.5 align-top font-mono text-slate-800 whitespace-nowrap" dir="ltr">
                              {item.originalName}
                              <div className="text-[11px] text-slate-400 tabular-nums mt-0.5">
                                {formatBytes(item.sizeBytes)}
                              </div>
                            </td>
                            <td className="px-4 py-3.5 align-top whitespace-nowrap">
                              {item.status === 'deleted_duplicate' ? (
                                <span className="font-semibold text-red-700">حُذف (مكرر)</span>
                              ) : item.status === 'renamed_after_review' ? (
                                <span className="font-semibold text-blue-700">تسمية بعد المراجعة</span>
                              ) : (
                                <span className="font-semibold text-emerald-700">بقي الاسم الأصلي</span>
                              )}
                            </td>
                            <td className="px-4 py-3.5 align-top font-semibold text-slate-900 min-w-[200px]">
                              {item.status === 'deleted_duplicate' ? (
                                <span className="text-red-700 font-normal">
                                  مطابق لـ: {item.matchedDuplicateName}
                                </span>
                              ) : item.fileId ? (
                                <button
                                  type="button"
                                  onClick={() => setPreviewFileId(item.fileId)}
                                  className="text-right text-slate-900 hover:text-blue-700 cursor-pointer"
                                >
                                  {item.finalName}
                                </button>
                              ) : (
                                item.finalName
                              )}
                            </td>
                            <td className="px-4 py-3.5 align-top whitespace-nowrap text-slate-800">
                              {item.folderName ? (
                                <button
                                  type="button"
                                  onClick={() => {
                                    setSelectedFolder(item.folderName!);
                                    setActiveTab('files');
                                  }}
                                  className="text-blue-700 hover:underline cursor-pointer"
                                >
                                  {item.folderName}
                                </button>
                              ) : (
                                '—'
                              )}
                            </td>
                            <td className="px-4 py-3.5 align-top text-slate-600 leading-relaxed min-w-[260px]">
                              <div>{item.summary}</div>
                              <div className="text-[11px] text-slate-500 mt-1">{item.reason}</div>
                            </td>
                            <td className="px-4 py-3.5 align-top text-left whitespace-nowrap">
                              {item.fileId && item.finalName ? (
                                <div className="inline-flex items-center gap-3">
                                  <button
                                    type="button"
                                    onClick={() => setPreviewFileId(item.fileId)}
                                    className="inline-flex items-center gap-1 text-slate-700 hover:text-blue-700 font-medium cursor-pointer"
                                  >
                                    <Eye className="w-3.5 h-3.5" />
                                    <span>معاينة</span>
                                  </button>
                                  <a
                                    href={getFileDownloadUrl(item.fileId)}
                                    download={item.finalName}
                                    className="inline-flex items-center gap-1 text-blue-600 hover:text-blue-800 font-medium"
                                  >
                                    <Download className="w-3.5 h-3.5" />
                                    <span>تنزيل</span>
                                  </a>
                                </div>
                              ) : (
                                <span className="text-slate-400">—</span>
                              )}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </>
              )}
            </section>
          )}

          {/* TAB 3: Deleted Duplicates */}
          {!isLoading && workspace && activeTab === 'duplicates' && (
            <section className="bg-white border border-slate-200 rounded-xl overflow-hidden">
              <div className="px-5 py-3.5 border-b border-slate-200">
                <h2 className="text-sm font-bold text-slate-900">
                  سجل الملفات المتشابهة والمكررة المحذوفة
                </h2>
                <p className="text-xs text-slate-500 mt-0.5">
                  يتم فحص التطابق الرقمي الكامل (SHA-256) ومراجعة تشابه المحتوى لحذف أي نسخة مكررة تلقائياً.
                </p>
              </div>

              {workspace.deletedDuplicates.length === 0 ? (
                <div className="p-10 text-center text-sm text-slate-500">
                  لم يتم رصد أي ملفات مكررة حتى الآن.
                </div>
              ) : (
                <div className="divide-y divide-slate-200">
                  {workspace.deletedDuplicates.map((dup) => (
                    <div key={dup.id} className="px-5 py-4 flex flex-col gap-1.5">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex items-center gap-2 text-sm">
                          <span className="font-semibold text-red-700">ملف محذوف:</span>
                          <span className="font-mono text-slate-900" dir="ltr">
                            {dup.originalName}
                          </span>
                        </div>
                        <div className="text-xs text-slate-500 font-mono tabular-nums">
                          {formatBytes(dup.sizeBytes)} · SHA-256: {dup.sha256.slice(0, 12)}
                        </div>
                      </div>
                      <div className="text-xs text-slate-700">
                        <span className="font-semibold">الملف المعتمد المطابق: </span>
                        {dup.matchedFileName}
                        <span className="mx-1.5 text-slate-400">·</span>
                        <span>في مجلد: {dup.matchedFolderName}</span>
                      </div>
                      <p className="text-xs text-slate-600 leading-relaxed">{dup.reason}</p>
                    </div>
                  ))}
                </div>
              )}
            </section>
          )}
        </main>
      </div>

      {previewFile && workspace && (
        <FilePreviewModal
          file={previewFile}
          filesInScope={
            activeTab === 'files'
              ? filteredFiles
              : workspace.files
          }
          folders={workspace.folders}
          onClose={() => setPreviewFileId(null)}
          onSelectFile={(next) => setPreviewFileId(next.id)}
          onMoveFolder={handleChangeFolder}
        />
      )}
    </div>
  );
}
