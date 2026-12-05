import React, { useEffect, useState } from 'react';
import type { User } from 'firebase/auth';
import {
  Check,
  ExternalLink,
  Folder,
  FolderPlus,
  GitBranch,
  Globe,
  Link2,
  Loader2,
  Lock,
  RefreshCw,
  Search,
  X,
} from 'lucide-react';
import {
  createFolderOnDrive,
  DriveApiError,
  extractActivationUrl,
  extractDriveFolderId,
  getDriveFolderMetadata,
  listMyDriveFolders,
} from '../services/driveClient';
import type { GitHubConfigPublicInfo } from '../services/organizerApi';
import type { DriveBrowserFolder, LinkedRepositoryConfig } from '../types/organizer';

export const GoogleSignInButton: React.FC<{
  onClick: () => void;
  disabled?: boolean;
  label?: string;
}> = ({ onClick, disabled, label = 'تسجيل الدخول بحساب Google' }) => (
  <button
    type="button"
    onClick={onClick}
    disabled={disabled}
    className="inline-flex items-center justify-center gap-2.5 h-10 px-4 bg-white text-[#1f1f1f] border border-[#747775] rounded-[4px] text-sm font-medium tracking-[0.1px] hover:bg-slate-50 hover:shadow-sm active:bg-slate-100 disabled:opacity-60 transition-all cursor-pointer whitespace-nowrap shrink-0"
  >
    <svg className="w-[18px] h-[18px] shrink-0" viewBox="0 0 48 48" aria-hidden="true">
      <path
        fill="#EA4335"
        d="M24 9.5c3.54 0 6.71 1.22 9.21 3.6l6.85-6.85C35.9 2.38 30.47 0 24 0 14.62 0 6.51 5.38 2.56 13.22l7.98 6.19C12.43 13.72 17.74 9.5 24 9.5z"
      />
      <path
        fill="#4285F4"
        d="M46.98 24.55c0-1.57-.15-3.09-.38-4.55H24v9.02h12.94c-.58 2.96-2.26 5.48-4.78 7.18l7.73 6c4.51-4.18 7.09-10.36 7.09-17.65z"
      />
      <path
        fill="#FBBC05"
        d="M10.53 28.59c-.48-1.45-.76-2.99-.76-4.59s.27-3.14.76-4.59l-7.98-6.19C.92 16.46 0 20.12 0 24c0 3.88.92 7.54 2.56 10.78l7.97-6.19z"
      />
      <path
        fill="#34A853"
        d="M24 48c6.48 0 11.93-2.13 15.89-5.81l-7.73-6c-2.15 1.45-4.92 2.3-8.16 2.3-6.26 0-11.57-4.22-13.47-9.91l-7.98 6.19C6.51 42.62 14.62 48 24 48z"
      />
    </svg>
    <span>{label}</span>
  </button>
);

interface DriveConnectModalProps {
  isOpen: boolean;
  user: User | null;
  driveAccessToken: string | null;
  currentRepo: LinkedRepositoryConfig | null;
  githubInfo: GitHubConfigPublicInfo | null;
  onClose: () => void;
  onSignInGoogle: () => Promise<void>;
  onLinkDriveFolder: (params: {
    folderId: string;
    folderName: string;
    folderUrl?: string;
    isPublic: boolean;
    githubConfig?: { owner: string; repo: string; workflow: string; token?: string };
  }) => Promise<void>;
  onSaveGitHubOnly: (config: {
    owner: string;
    repo: string;
    workflow: string;
    token?: string;
    publicAppUrl?: string;
  }) => Promise<void>;
}

export const DriveConnectModal: React.FC<DriveConnectModalProps> = ({
  isOpen,
  user,
  driveAccessToken,
  currentRepo,
  githubInfo,
  onClose,
  onSignInGoogle,
  onLinkDriveFolder,
  onSaveGitHubOnly,
}) => {
  const [folders, setFolders] = useState<DriveBrowserFolder[]>([]);
  const [loadingFolders, setLoadingFolders] = useState(false);
  const [folderSearch, setFolderSearch] = useState('');
  const [manualInput, setManualInput] = useState('');
  const [selectedFolder, setSelectedFolder] = useState<DriveBrowserFolder | null>(null);
  const [isPublicRepo, setIsPublicRepo] = useState(currentRepo ? currentRepo.isPublic : true);
  const [newDriveFolderName, setNewDriveFolderName] = useState('');
  const [creatingDriveFolder, setCreatingDriveFolder] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [signingIn, setSigningIn] = useState(false);
  const [errorText, setErrorText] = useState<string | null>(null);
  const [activationUrl, setActivationUrl] = useState<string | null>(null);

  // GitHub Actions settings
  const [showGitHubSettings, setShowGitHubSettings] = useState(false);
  const [ghOwner, setGhOwner] = useState(githubInfo?.owner || 'fds421885-debug');
  const [ghRepo, setGhRepo] = useState(githubInfo?.repo || 'archive-brem-azm');
  const [ghWorkflow, setGhWorkflow] = useState(githubInfo?.workflow || 'analyze-drive-books.yml');
  const [ghToken, setGhToken] = useState('');
  const [ghAppUrl, setGhAppUrl] = useState(() =>
    typeof window !== 'undefined' ? window.location.origin : ''
  );
  const [savingGh, setSavingGh] = useState(false);

  useEffect(() => {
    if (githubInfo) {
      setGhOwner(githubInfo.owner || 'fds421885-debug');
      setGhRepo(githubInfo.repo || 'archive-brem-azm');
      setGhWorkflow(githubInfo.workflow || 'analyze-drive-books.yml');
    }
  }, [githubInfo]);

  useEffect(() => {
    if (currentRepo) {
      setIsPublicRepo(currentRepo.isPublic);
    }
  }, [currentRepo]);

  const captureError = (err: unknown, fallback: string) => {
    if (err instanceof DriveApiError) {
      setErrorText(err.message);
      setActivationUrl(err.activationUrl || extractActivationUrl(err.message));
      return;
    }
    const msg = err instanceof Error ? err.message : fallback;
    setErrorText(msg);
    setActivationUrl(extractActivationUrl(msg));
  };

  const loadDriveFolders = async (searchTerm = '') => {
    if (!driveAccessToken) return;
    setLoadingFolders(true);
    setErrorText(null);
    setActivationUrl(null);
    try {
      const list = await listMyDriveFolders(driveAccessToken, searchTerm ? '' : 'root', searchTerm);
      setFolders(list);
    } catch (err) {
      captureError(err, 'تعذر قراءة مجلدات Google Drive.');
    } finally {
      setLoadingFolders(false);
    }
  };

  useEffect(() => {
    if (isOpen && driveAccessToken) {
      void loadDriveFolders('');
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isOpen, driveAccessToken]);

  if (!isOpen) return null;

  const handleGoogleSignIn = async () => {
    setSigningIn(true);
    setErrorText(null);
    setActivationUrl(null);
    try {
      await onSignInGoogle();
    } catch (err) {
      captureError(err, 'تعذر تسجيل الدخول بحساب Google.');
    } finally {
      setSigningIn(false);
    }
  };

  const handleCreateRootFolder = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!driveAccessToken || !newDriveFolderName.trim() || creatingDriveFolder) return;
    setCreatingDriveFolder(true);
    setErrorText(null);
    setActivationUrl(null);
    try {
      const created = await createFolderOnDrive(driveAccessToken, newDriveFolderName.trim(), 'root');
      setFolders((prev) => [created, ...prev]);
      setSelectedFolder(created);
      setNewDriveFolderName('');
    } catch (err) {
      captureError(err, 'تعذر إنشاء المجلد على Drive.');
    } finally {
      setCreatingDriveFolder(false);
    }
  };

  const handleConfirmLink = async () => {
    const extractedId = extractDriveFolderId(manualInput);
    const canLinkPublicUrl = Boolean(user && isPublicRepo && extractedId);
    if (!driveAccessToken && !canLinkPublicUrl) {
      setErrorText('يرجى تسجيل الدخول بحساب Google لمنح صلاحية الربط مع Drive.');
      return;
    }
    setSubmitting(true);
    setErrorText(null);
    setActivationUrl(null);
    try {
      let targetFolder = selectedFolder;
      if (!targetFolder && extractedId) {
        if (driveAccessToken) {
          try {
            targetFolder = await getDriveFolderMetadata(driveAccessToken, extractedId);
          } catch (metaErr) {
            if (isPublicRepo) {
              targetFolder = {
                id: extractedId,
                name: 'مستودع Google Drive',
                webViewLink: `https://drive.google.com/drive/folders/${extractedId}`,
              };
            } else {
              throw metaErr;
            }
          }
        } else {
          targetFolder = {
            id: extractedId,
            name: 'مستودع Google Drive',
            webViewLink: `https://drive.google.com/drive/folders/${extractedId}`,
          };
        }
      }
      if (!targetFolder && currentRepo?.driveFolderId) {
        targetFolder = {
          id: currentRepo.driveFolderId,
          name: currentRepo.driveFolderName,
          webViewLink: currentRepo.driveFolderUrl,
        };
      }
      if (!targetFolder) {
        setErrorText('اختر مجلداً من القائمة أو الصق رابط مجلد Google Drive.');
        setSubmitting(false);
        return;
      }

      await onLinkDriveFolder({
        folderId: targetFolder.id,
        folderName: targetFolder.name,
        folderUrl: targetFolder.webViewLink,
        isPublic: isPublicRepo,
        githubConfig:
          ghOwner && ghRepo
            ? {
                owner: ghOwner.trim(),
                repo: ghRepo.trim(),
                workflow: ghWorkflow.trim() || 'analyze-drive-books.yml',
                token: ghToken.trim() || undefined,
              }
            : undefined,
      });
      setGhToken('');
      onClose();
    } catch (err) {
      captureError(err, 'تعذر ربط المجلد ومزامنة الملفات.');
    } finally {
      setSubmitting(false);
    }
  };

  const handleSaveGitHubConfigClick = async () => {
    setSavingGh(true);
    setErrorText(null);
    setActivationUrl(null);
    try {
      await onSaveGitHubOnly({
        owner: ghOwner.trim(),
        repo: ghRepo.trim(),
        workflow: ghWorkflow.trim() || 'analyze-drive-books.yml',
        token: ghToken.trim() || undefined,
        publicAppUrl: ghAppUrl.trim() || undefined,
      });
      setGhToken('');
    } catch (err) {
      captureError(err, 'تعذر حفظ إعدادات GitHub Actions.');
    } finally {
      setSavingGh(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 bg-slate-950/60 backdrop-blur-[2px] flex items-center justify-center p-3 sm:p-5"
      role="dialog"
      aria-modal="true"
      aria-label="ربط مستودع Google Drive وإعدادات GitHub Actions"
      onClick={(e) => {
        if (e.target === e.currentTarget && !submitting) onClose();
      }}
    >
      <div className="bg-white border border-slate-200 rounded-2xl w-full max-w-2xl max-h-[92vh] flex flex-col overflow-hidden shadow-2xl">
        {/* Header */}
        <div className="px-5 py-4 border-b border-slate-200 flex items-center justify-between gap-3">
          <div>
            <h2 className="text-base font-bold text-slate-900">
              ربط مستودع Google Drive والمزامنة الدائمة
            </h2>
            <p className="text-xs text-slate-500 mt-0.5">
              يستورد كل المجلدات والكتب ويقرأها ويلخصها تلقائياً مع حفظ المستودع في قاعدة البيانات للأبد.
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            disabled={submitting}
            className="p-2 text-slate-500 hover:text-slate-900 hover:bg-slate-100 rounded-lg cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Body */}
        <div className="flex-1 overflow-y-auto p-5 space-y-5">
          {errorText && (
            <div className="px-4 py-3 bg-red-50 border border-red-200 rounded-xl text-xs text-red-900 space-y-2.5">
              <p className="leading-relaxed font-medium">{errorText}</p>
              {activationUrl && (
                <div className="flex flex-wrap items-center gap-2 pt-0.5">
                  <a
                    href={activationUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex items-center gap-1.5 px-3.5 py-2 bg-red-700 text-white rounded-lg font-semibold hover:bg-red-800 transition-colors"
                  >
                    <ExternalLink className="w-3.5 h-3.5" />
                    <span>تفعيل Google Drive API الآن (مرة واحدة للأبد)</span>
                  </a>
                  {driveAccessToken && (
                    <button
                      type="button"
                      onClick={() => void loadDriveFolders(folderSearch)}
                      disabled={loadingFolders}
                      className="inline-flex items-center gap-1.5 px-3 py-2 bg-white text-slate-800 border border-slate-300 rounded-lg font-semibold hover:bg-slate-50 cursor-pointer"
                    >
                      <RefreshCw className={`w-3.5 h-3.5 ${loadingFolders ? 'animate-spin' : ''}`} />
                      <span>أعدت التفعيل — حاول الآن</span>
                    </button>
                  )}
                </div>
              )}
            </div>
          )}

          {/* Step 1: Google Sign-In */}
          <div className="p-4 rounded-xl bg-slate-50 border border-slate-200 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div>
              <div className="text-xs font-bold text-slate-900">
                1. حساب Google Drive المصرّح له
              </div>
              <div className="text-xs text-slate-600 mt-0.5">
                {user && driveAccessToken ? (
                  <span>
                    متصل الآن بصلاحية كاملة:{' '}
                    <strong className="text-emerald-700 font-medium">{user.email}</strong>
                  </span>
                ) : user ? (
                  <span>
                    تم تسجيل الدخول ({user.email}) — اضغط لمنح صلاحية Google Drive لهذه الجلسة.
                  </span>
                ) : (
                  <span>سجّل الدخول بحسابك لربط مجلد من Drive أو استيراد رابط عام.</span>
                )}
              </div>
            </div>
            <GoogleSignInButton
              onClick={handleGoogleSignIn}
              disabled={signingIn}
              label={
                signingIn
                  ? 'جاري الاتصال...'
                  : driveAccessToken
                    ? 'تبديل أو تحديث الصلاحية'
                    : 'تسجيل الدخول بـ Google'
              }
            />
          </div>

          {/* Step 2: Select Folder from Drive OR paste URL */}
          <div className="space-y-3">
            <div className="flex items-center justify-between gap-2">
              <label className="text-xs font-bold text-slate-900">
                2. اختر مجلد المستودع على Google Drive أو الصق رابط المجلد
              </label>
              {driveAccessToken && (
                <button
                  type="button"
                  onClick={() => loadDriveFolders(folderSearch)}
                  disabled={loadingFolders}
                  className="inline-flex items-center gap-1 text-xs font-medium text-blue-600 hover:text-blue-800 cursor-pointer"
                >
                  <RefreshCw className={`w-3.5 h-3.5 ${loadingFolders ? 'animate-spin' : ''}`} />
                  <span>تحديث القائمة</span>
                </button>
              )}
            </div>

            <div className="relative">
              <Link2 className="w-4 h-4 text-slate-400 absolute right-3 top-1/2 -translate-y-1/2 pointer-events-none" />
              <input
                type="text"
                value={manualInput}
                onChange={(e) => {
                  setManualInput(e.target.value);
                  if (e.target.value.trim()) setSelectedFolder(null);
                }}
                placeholder="الصق رابط مجلد Google Drive (مثلاً: https://drive.google.com/drive/folders/...)"
                dir="ltr"
                className="w-full pr-9 pl-3 py-2 text-xs font-mono bg-white border border-slate-300 rounded-lg focus:outline-none focus:border-blue-600"
              />
            </div>

            {driveAccessToken && (
              <div className="border border-slate-200 rounded-xl overflow-hidden bg-white">
                <div className="p-2.5 bg-slate-50 border-b border-slate-200 flex flex-col sm:flex-row items-stretch sm:items-center gap-2">
                  <div className="relative flex-1">
                    <Search className="w-3.5 h-3.5 text-slate-400 absolute right-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                    <input
                      type="text"
                      value={folderSearch}
                      onChange={(e) => setFolderSearch(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') {
                          e.preventDefault();
                          void loadDriveFolders(folderSearch);
                        }
                      }}
                      placeholder="ابحث داخل مجلدات Drive..."
                      className="w-full pr-8 pl-2.5 py-1.5 text-xs bg-white border border-slate-300 rounded-lg focus:outline-none focus:border-blue-600"
                    />
                  </div>
                  <button
                    type="button"
                    onClick={() => loadDriveFolders(folderSearch)}
                    className="px-3 py-1.5 text-xs font-medium bg-slate-900 text-white rounded-lg hover:bg-slate-800 cursor-pointer whitespace-nowrap"
                  >
                    بحث
                  </button>
                </div>

                <div className="max-h-48 overflow-y-auto divide-y divide-slate-100">
                  {loadingFolders ? (
                    <div className="py-8 flex items-center justify-center gap-2 text-xs text-slate-500">
                      <Loader2 className="w-4 h-4 animate-spin text-blue-600" />
                      <span>جاري قراءة مجلدات Drive...</span>
                    </div>
                  ) : folders.length === 0 ? (
                    <div className="py-6 text-center text-xs text-slate-500">
                      لم يتم العثور على مجلدات مطابقة. يمكنك إنشاء مجلد جديد أو لصق رابط مجلد مشترك بالأسفل.
                    </div>
                  ) : (
                    folders.map((folder) => {
                      const isSel = selectedFolder?.id === folder.id;
                      return (
                        <button
                          key={folder.id}
                          type="button"
                          onClick={() => {
                            setSelectedFolder(folder);
                            setManualInput('');
                          }}
                          className={`w-full px-3.5 py-2.5 flex items-center justify-between gap-2 text-xs text-right cursor-pointer transition-colors ${
                            isSel ? 'bg-blue-50 text-blue-900 font-semibold' : 'hover:bg-slate-50 text-slate-800'
                          }`}
                        >
                          <span className="flex items-center gap-2.5 min-w-0">
                            <Folder
                              className={`w-4 h-4 shrink-0 ${isSel ? 'text-blue-600' : 'text-amber-500'}`}
                            />
                            <span className="truncate">{folder.name}</span>
                          </span>
                          {isSel && <Check className="w-4 h-4 text-blue-600 shrink-0" />}
                        </button>
                      );
                    })
                  )}
                </div>

                <form
                  onSubmit={handleCreateRootFolder}
                  className="p-2.5 bg-slate-50 border-t border-slate-200 flex items-center gap-2"
                >
                  <FolderPlus className="w-4 h-4 text-slate-500 shrink-0" />
                  <input
                    type="text"
                    value={newDriveFolderName}
                    onChange={(e) => setNewDriveFolderName(e.target.value)}
                    placeholder="أو أنشئ مجلد مستودع جديد في Drive..."
                    className="flex-1 min-w-0 px-2.5 py-1.5 text-xs bg-white border border-slate-300 rounded-lg focus:outline-none focus:border-blue-600"
                  />
                  <button
                    type="submit"
                    disabled={creatingDriveFolder || !newDriveFolderName.trim()}
                    className="px-3 py-1.5 text-xs font-semibold text-white bg-blue-600 rounded-lg hover:bg-blue-700 disabled:opacity-50 cursor-pointer whitespace-nowrap"
                  >
                    {creatingDriveFolder ? 'جاري الإنشاء...' : 'إنشاء واختيار'}
                  </button>
                </form>
              </div>
            )}
          </div>

          {/* Step 3: Public vs Private Persistence in Firestore */}
          <div className="p-3.5 rounded-xl border border-slate-200 bg-white space-y-2">
            <div className="text-xs font-bold text-slate-900">
              3. حفظ المستودع والملخصات في قاعدة البيانات
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
              <button
                type="button"
                onClick={() => setIsPublicRepo(true)}
                className={`p-3 rounded-lg border text-right transition-colors cursor-pointer ${
                  isPublicRepo
                    ? 'border-emerald-500 bg-emerald-50/70 text-emerald-950'
                    : 'border-slate-200 hover:bg-slate-50 text-slate-700'
                }`}
              >
                <div className="flex items-center gap-2 text-xs font-bold">
                  <Globe className="w-4 h-4 text-emerald-600" />
                  <span>مستودع مفتوح للجميع للأبد</span>
                </div>
                <p className="text-[11px] text-slate-600 mt-1 leading-relaxed">
                  يُحفظ المستودع والملفات والملخصات بشكل دائم ليتمكن أي زائر أو مستخدم من الاطلاع والمزامنة.
                </p>
              </button>
              <button
                type="button"
                onClick={() => setIsPublicRepo(false)}
                className={`p-3 rounded-lg border text-right transition-colors cursor-pointer ${
                  !isPublicRepo
                    ? 'border-blue-500 bg-blue-50/70 text-blue-950'
                    : 'border-slate-200 hover:bg-slate-50 text-slate-700'
                }`}
              >
                <div className="flex items-center gap-2 text-xs font-bold">
                  <Lock className="w-4 h-4 text-blue-600" />
                  <span>مستودع خاص بحسابك فقط</span>
                </div>
                <p className="text-[11px] text-slate-600 mt-1 leading-relaxed">
                  لا يظهر إلا عند تسجيل دخولك أنت أو الأعضاء المصرّح لهم.
                </p>
              </button>
            </div>
          </div>

          {/* Step 4: Optional GitHub Actions Free-Tier Worker Config */}
          <div className="border border-slate-200 rounded-xl overflow-hidden">
            <button
              type="button"
              onClick={() => setShowGitHubSettings((v) => !v)}
              className="w-full px-4 py-3 bg-slate-50 flex items-center justify-between gap-2 text-xs font-bold text-slate-800 hover:bg-slate-100 cursor-pointer"
            >
              <span className="flex items-center gap-2">
                <GitBranch className="w-4 h-4 text-indigo-600" />
                <span>إعدادات GitHub Actions (معالجة ملف بملف بالترتيب مجاناً)</span>
              </span>
              <span className="text-[11px] font-medium text-indigo-700">
                {githubInfo?.configured ? 'مُفعّل ✓' : 'تخصيص / ربط'}
              </span>
            </button>

            {showGitHubSettings && (
              <div className="p-4 space-y-3 bg-white border-t border-slate-200 text-xs">
                <p className="text-slate-600 leading-relaxed">
                  يقوم التطبيق بمعالجة كل كتاب بشكل متتابع (ملفاً تلو الآخر لتناسب الخطة المجانية وتظهر النتائج فوراً) عبر{' '}
                  <code className="font-mono text-slate-800">.github/workflows/analyze-drive-books.yml</code>،
                  وعند انتهاء كل كتاب يُرسل ملخصه مباشرة إلى قاعدة البيانات قبل الانتقال للكتاب التالي. عند عدم ضبط رمز GitHub، يعمل المحلل المحلي تلقائياً بنفس الترتيب السريع.
                </p>
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                  <div>
                    <label className="block text-[11px] text-slate-600 mb-1">المالك (Owner)</label>
                    <input
                      type="text"
                      value={ghOwner}
                      onChange={(e) => setGhOwner(e.target.value)}
                      dir="ltr"
                      className="w-full px-2.5 py-1.5 border border-slate-300 rounded-lg font-mono text-xs"
                    />
                  </div>
                  <div>
                    <label className="block text-[11px] text-slate-600 mb-1">المستودع (Repo)</label>
                    <input
                      type="text"
                      value={ghRepo}
                      onChange={(e) => setGhRepo(e.target.value)}
                      dir="ltr"
                      className="w-full px-2.5 py-1.5 border border-slate-300 rounded-lg font-mono text-xs"
                    />
                  </div>
                  <div>
                    <label className="block text-[11px] text-slate-600 mb-1">ملف Workflow</label>
                    <input
                      type="text"
                      value={ghWorkflow}
                      onChange={(e) => setGhWorkflow(e.target.value)}
                      dir="ltr"
                      className="w-full px-2.5 py-1.5 border border-slate-300 rounded-lg font-mono text-xs"
                    />
                  </div>
                </div>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                  <div>
                    <label className="block text-[11px] text-slate-600 mb-1">
                      رابط التطبيق العام (Callback URL)
                    </label>
                    <input
                      type="text"
                      value={ghAppUrl}
                      onChange={(e) => setGhAppUrl(e.target.value)}
                      dir="ltr"
                      className="w-full px-2.5 py-1.5 border border-slate-300 rounded-lg font-mono text-xs"
                    />
                  </div>
                  <div>
                    <label className="block text-[11px] text-slate-600 mb-1">
                      GitHub PAT (صلاحية actions:write — يُحفظ بالذاكرة فقط)
                    </label>
                    <input
                      type="password"
                      value={ghToken}
                      onChange={(e) => setGhToken(e.target.value)}
                      placeholder={githubInfo?.configured ? 'مضبوط حالياً (أدخل لتغييره)' : 'github_pat_...'}
                      dir="ltr"
                      className="w-full px-2.5 py-1.5 border border-slate-300 rounded-lg font-mono text-xs"
                    />
                  </div>
                </div>
                <div className="flex items-center justify-between gap-2 pt-1">
                  <button
                    type="button"
                    onClick={handleSaveGitHubConfigClick}
                    disabled={savingGh || !driveAccessToken}
                    className="px-3.5 py-1.5 bg-indigo-600 text-white rounded-lg font-semibold hover:bg-indigo-700 disabled:opacity-50 cursor-pointer"
                  >
                    {savingGh ? 'جاري الحفظ...' : 'حفظ إعدادات GitHub Actions'}
                  </button>
                  {githubInfo && githubInfo.activeRuns.length > 0 && (
                    <a
                      href={githubInfo.activeRuns[0].htmlUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="inline-flex items-center gap-1 text-indigo-700 hover:underline"
                    >
                      <span>آخر تشغيل ({githubInfo.activeRuns[0].status})</span>
                      <ExternalLink className="w-3 h-3" />
                    </a>
                  )}
                </div>
              </div>
            )}
          </div>
        </div>

        {/* Footer */}
        <div className="px-5 py-3.5 border-t border-slate-200 bg-slate-50 flex items-center justify-between gap-3">
          <button
            type="button"
            onClick={onClose}
            disabled={submitting}
            className="px-4 py-2 text-xs font-medium text-slate-700 bg-white border border-slate-300 rounded-lg hover:bg-slate-100 cursor-pointer"
          >
            إلغاء
          </button>
          <button
            type="button"
            onClick={handleConfirmLink}
            disabled={
              submitting ||
              (!driveAccessToken && !(user && isPublicRepo && extractDriveFolderId(manualInput))) ||
              (!selectedFolder && !extractDriveFolderId(manualInput) && !currentRepo?.driveFolderId)
            }
            className="inline-flex items-center gap-2 px-5 py-2 text-xs font-semibold text-white bg-blue-600 rounded-lg hover:bg-blue-700 disabled:opacity-50 cursor-pointer whitespace-nowrap"
          >
            {submitting ? (
              <>
                <Loader2 className="w-4 h-4 animate-spin" />
                <span>جاري الربط والمزامنة الأولية...</span>
              </>
            ) : (
              <span>ربط واستيراد الملفات والبدء بالتلخيص</span>
            )}
          </button>
        </div>
      </div>
    </div>
  );
};
