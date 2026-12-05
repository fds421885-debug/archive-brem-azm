import React, { useState } from 'react';
import {
  BookOpen,
  Download,
  Eye,
  Folder,
  Loader2,
  RefreshCw,
  Search,
  Sparkles,
  X,
} from 'lucide-react';
import { getFileDownloadUrl } from '../services/organizerApi';
import { AiQueryResponse, AiScanStatus } from '../types/organizer';

interface LocalAiAssistantPanelProps {
  folders: string[];
  aiStatus: AiScanStatus | null;
  isQuerying: boolean;
  queryResponse: AiQueryResponse | null;
  aiError: string | null;
  onAsk: (query: string, folderFilter: string) => void;
  onClearResults: () => void;
  onSyncNow: (force?: boolean) => void;
  onPreviewFile: (fileId: string) => void;
  onOpenFolder: (folderName: string) => void;
}

const QUICK_EXAMPLES = [
  'كتاب يعلم الكتابة',
  'أحكام النون الساكنة والتنوين والميم مع تدريبات',
  'ملف الحوكمة واللجان ومصفوفة الصلاحيات',
  'دراسة منظومة القيم للطفل جمعية مكارم الأخلاق',
  'تقرير إنجازات الحلقات ومقارنة الأبطال والأذكياء',
];

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb.toFixed(1)} KB`;
  return `${(kb / 1024).toFixed(2)} MB`;
}

export const LocalAiAssistantPanel: React.FC<LocalAiAssistantPanelProps> = ({
  folders,
  aiStatus,
  isQuerying,
  queryResponse,
  aiError,
  onAsk,
  onClearResults,
  onSyncNow,
  onPreviewFile,
  onOpenFolder,
}) => {
  const [prompt, setPrompt] = useState('');
  const [folderFilter, setFolderFilter] = useState<string>('ALL');
  const [expandedFileId, setExpandedFileId] = useState<string | null>(null);

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = prompt.trim();
    if (!trimmed || isQuerying) return;
    onAsk(trimmed, folderFilter);
  };

  const handleExampleClick = (example: string) => {
    setPrompt(example);
    onAsk(example, folderFilter);
  };

  const isScanning = Boolean(aiStatus?.isScanning);
  const totalFiles = aiStatus?.totalFiles ?? 0;
  const deepCount = aiStatus?.deepScannedCount ?? 0;
  const pendingCount = aiStatus?.pendingCount ?? 0;

  return (
    <section className="bg-white border border-slate-200 rounded-xl p-3.5 sm:p-5 flex flex-col gap-3.5 sm:gap-4">
      {/* Header + Knowledge DB Status */}
      <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3">
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            <Sparkles className="w-4 h-4 text-blue-600 shrink-0" />
            <h2 className="text-sm sm:text-base font-bold text-slate-900">
              المساعد المحلي الذكي — اطلب أو اوصف أي ملف
            </h2>
          </div>
          <p className="text-xs text-slate-500 mt-1 leading-relaxed">
            يقرأ الملفات والصور والمستندات المصوّرة بالرؤية البصرية (OCR عربي/إنجليزي) حتى 50 صفحة، ويحفظ وصفها وفهرسها محلياً لتجد أي كتاب بوصفه فوراً.
          </p>
        </div>

        <div className="flex flex-wrap items-center justify-between sm:justify-start gap-2.5 text-xs shrink-0">
          {aiStatus && (
            <span className="text-slate-600 font-mono tabular-nums">
              {isScanning ? (
                <span className="text-blue-700 font-semibold">
                  جاري الفهم والفهرسة ({deepCount}/{totalFiles})
                </span>
              ) : pendingCount === 0 ? (
                <span className="text-emerald-700 font-medium">
                  قاعدة المعرفة مكتملة ({deepCount}/{totalFiles} ملف)
                </span>
              ) : (
                <span className="text-amber-700 font-medium">
                  مفهرس: {deepCount}/{totalFiles} (متبقي {pendingCount})
                </span>
              )}
            </span>
          )}

          <button
            type="button"
            onClick={() => onSyncNow(pendingCount === 0)}
            disabled={isScanning}
            title="فحص الملفات غير الملخصة والصور وتحديث الفهم والمقارنة"
            className="inline-flex items-center gap-1.5 px-3 py-2 sm:py-1.5 text-xs font-medium text-slate-700 bg-slate-50 border border-slate-200 rounded-lg hover:bg-slate-100 disabled:opacity-60 transition-colors cursor-pointer whitespace-nowrap"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${isScanning ? 'animate-spin text-blue-600' : ''}`} />
            <span>
              {isScanning
                ? 'جاري المراجعة...'
                : pendingCount > 0
                  ? 'إكمال قراءة الملفات'
                  : 'تحديث قاعدة المعرفة'}
            </span>
          </button>
        </div>
      </div>

      {/* Auto-scan progress strip when walking through files */}
      {isScanning && aiStatus && (
        <div className="px-3.5 py-2.5 bg-blue-50/70 border border-blue-200 rounded-lg space-y-1.5 text-xs">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2 min-w-0 text-slate-800">
              <Loader2 className="w-3.5 h-3.5 animate-spin text-blue-600 shrink-0" />
              <span className="font-semibold shrink-0">
                يتم فحص الصفحات والصور:
              </span>
              {aiStatus.currentFileName && (
                <span className="truncate font-mono text-slate-700" dir="auto">
                  {aiStatus.currentFileName}
                </span>
              )}
            </div>
            <span className="font-mono tabular-nums font-semibold text-blue-800 shrink-0">
              {aiStatus.progressPercent}%
            </span>
          </div>
          <progress
            value={aiStatus.progressPercent}
            max={100}
            className="w-full h-1.5 rounded-sm overflow-hidden [&::-webkit-progress-bar]:bg-slate-200 [&::-webkit-progress-value]:bg-blue-600 [&::-moz-progress-bar]:bg-blue-600"
          />
        </div>
      )}

      {/* Search / Describe Form (Responsive across mobile, tablet, desktop) */}
      <form onSubmit={handleSubmit} className="flex flex-col md:flex-row items-stretch md:items-center gap-2.5">
        <div className="relative flex-1 min-w-0">
          <Search className="w-4 h-4 text-slate-400 absolute right-3.5 top-1/2 -translate-y-1/2 pointer-events-none" />
          <input
            type="text"
            value={prompt}
            onChange={(e) => setPrompt(e.target.value)}
            placeholder="اوصف الكتاب أو الفكرة (مثلاً: كتاب يعلم الكتابة أو بخط القرآن أو الحوكمة)..."
            className="w-full min-h-[42px] pr-10 pl-9 py-2.5 text-sm bg-slate-50 border border-slate-300 rounded-lg text-slate-900 placeholder:text-slate-400 focus:bg-white focus:outline-none focus:border-blue-600"
          />
          {prompt && (
            <button
              type="button"
              onClick={() => {
                setPrompt('');
                onClearResults();
              }}
              aria-label="مسح الوصف"
              className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-700 cursor-pointer p-1"
            >
              <X className="w-4 h-4" />
            </button>
          )}
        </div>

        <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-2 shrink-0">
          <select
            value={folderFilter}
            onChange={(e) => setFolderFilter(e.target.value)}
            aria-label="تحديد مجلد البحث"
            className="w-full sm:w-48 min-h-[42px] px-3 py-2 text-xs font-medium bg-slate-50 border border-slate-300 rounded-lg text-slate-800 focus:outline-none focus:border-blue-600 cursor-pointer"
          >
            <option value="ALL">البحث في كل المجلدات</option>
            {folders.map((folder) => (
              <option key={folder} value={folder}>
                داخل: {folder}
              </option>
            ))}
          </select>

          <button
            type="submit"
            disabled={!prompt.trim() || isQuerying}
            className="w-full sm:w-auto min-h-[42px] inline-flex items-center justify-center gap-2 px-5 py-2.5 text-xs font-semibold text-white bg-blue-600 rounded-lg hover:bg-blue-700 disabled:opacity-50 transition-colors cursor-pointer whitespace-nowrap shrink-0"
          >
            {isQuerying ? (
              <>
                <Loader2 className="w-4 h-4 animate-spin" />
                <span>جاري البحث...</span>
              </>
            ) : (
              <>
                <Sparkles className="w-4 h-4" />
                <span>إحضار الملف بالوصف</span>
              </>
            )}
          </button>
        </div>
      </form>

      {/* Quick Description Examples */}
      {!queryResponse && (
        <div className="flex items-center gap-2 sm:gap-x-3 sm:gap-y-1.5 overflow-x-auto sm:overflow-visible sm:flex-wrap pb-1 sm:pb-0 text-xs text-slate-500">
          <span className="font-medium text-slate-600 whitespace-nowrap shrink-0">أمثلة سريعة:</span>
          {QUICK_EXAMPLES.map((example) => (
            <button
              key={example}
              type="button"
              onClick={() => handleExampleClick(example)}
              className="text-right text-blue-700 hover:text-blue-900 hover:underline cursor-pointer whitespace-nowrap sm:whitespace-normal shrink-0"
            >
              «{example}»
            </button>
          ))}
        </div>
      )}

      {aiError && (
        <div className="px-4 py-2.5 bg-red-50 border border-red-200 rounded-lg text-xs text-red-800">
          {aiError}
        </div>
      )}

      {/* Search Results */}
      {queryResponse && (
        <div className="border-t border-slate-200 pt-4 space-y-3">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 px-3.5 py-2.5 bg-slate-50 border border-slate-200 rounded-lg text-xs">
            <div className="flex items-start sm:items-center gap-2 text-slate-800 font-medium leading-relaxed">
              <BookOpen className="w-4 h-4 text-blue-600 shrink-0 mt-0.5 sm:mt-0" />
              <span>{queryResponse.answer}</span>
            </div>
            <div className="flex items-center justify-between sm:justify-end gap-3 text-slate-500 font-mono tabular-nums shrink-0">
              <span>{queryResponse.durationMs} ms</span>
              <button
                type="button"
                onClick={onClearResults}
                className="text-slate-600 hover:text-slate-900 font-sans font-medium cursor-pointer"
              >
                إغلاق النتائج
              </button>
            </div>
          </div>

          {queryResponse.results.length > 0 && (
            <div className="divide-y divide-slate-200 border border-slate-200 rounded-lg overflow-hidden">
              {queryResponse.results.map((match) => {
                const isExpanded = expandedFileId === match.fileId;
                return (
                  <div key={match.fileId} className="p-3.5 sm:p-4 bg-white hover:bg-slate-50/70 transition-colors space-y-2.5">
                    <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3">
                      <div className="min-w-0 flex-1 space-y-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <button
                            type="button"
                            onClick={() => onPreviewFile(match.fileId)}
                            className="text-sm font-bold text-slate-900 hover:text-blue-700 text-right cursor-pointer break-words"
                          >
                            {match.finalName}
                          </button>
                          <span className="font-mono text-xs font-semibold text-blue-700 tabular-nums shrink-0">
                            ({match.confidence}% تطابق)
                          </span>
                        </div>

                        <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-slate-500">
                          <button
                            type="button"
                            onClick={() => onOpenFolder(match.folderName)}
                            className="inline-flex items-center gap-1 text-slate-700 font-medium hover:text-blue-700 cursor-pointer"
                          >
                            <Folder className="w-3.5 h-3.5 text-slate-400" />
                            <span>{match.folderName}</span>
                          </button>
                          <span aria-hidden="true">·</span>
                          <span className="font-mono tabular-nums">{formatBytes(match.sizeBytes)}</span>
                          {match.pageCount > 0 && (
                            <>
                              <span aria-hidden="true">·</span>
                              <span className="font-mono tabular-nums">
                                قُرئ {match.pagesRead}/{match.pageCount} صفحة
                              </span>
                            </>
                          )}
                          <span aria-hidden="true">·</span>
                          <span className="text-slate-600">{match.matchReason}</span>
                        </div>
                      </div>

                      <div className="flex flex-wrap items-center gap-2 shrink-0">
                        <button
                          type="button"
                          onClick={() => setExpandedFileId(isExpanded ? null : match.fileId)}
                          className="flex-1 sm:flex-initial px-3 py-2 sm:py-1.5 text-xs font-medium text-slate-700 bg-slate-100 hover:bg-slate-200 rounded-lg transition-colors cursor-pointer text-center"
                        >
                          {isExpanded ? 'إخفاء الوصف والمقارنة' : 'عرض الوصف والمقارنة'}
                        </button>
                        <button
                          type="button"
                          onClick={() => onPreviewFile(match.fileId)}
                          className="flex-1 sm:flex-initial inline-flex items-center justify-center gap-1.5 px-3 py-2 sm:py-1.5 text-xs font-semibold text-blue-700 bg-blue-50 border border-blue-200 rounded-lg hover:bg-blue-100 transition-colors cursor-pointer"
                        >
                          <Eye className="w-3.5 h-3.5" />
                          <span>فتح ومعاينة</span>
                        </button>
                        <a
                          href={getFileDownloadUrl(match.fileId)}
                          download={match.finalName}
                          className="inline-flex items-center justify-center gap-1.5 px-3 py-2 sm:py-1.5 text-xs font-medium text-slate-700 bg-white border border-slate-300 rounded-lg hover:bg-slate-50 transition-colors"
                        >
                          <Download className="w-3.5 h-3.5" />
                          <span>تنزيل</span>
                        </a>
                      </div>
                    </div>

                    {match.matchedSnippet && (
                      <p className="text-xs text-slate-600 bg-slate-50 border-r-2 border-blue-500 pr-3 py-1.5 leading-relaxed break-words">
                        {match.matchedSnippet}
                      </p>
                    )}

                    {isExpanded && (
                      <div className="mt-2 p-3 sm:p-3.5 bg-slate-50 border border-slate-200 rounded-lg text-xs text-slate-700 space-y-2 leading-relaxed">
                        <div>
                          <span className="font-semibold text-slate-900">ملخص الفهم: </span>
                          {match.aiSummary}
                        </div>
                        {match.folderComparison && (
                          <div>
                            <span className="font-semibold text-slate-900">مقارنة مع ملفات المجلد: </span>
                            {match.folderComparison}
                          </div>
                        )}
                        {match.keyIdeas.length > 0 && (
                          <div>
                            <span className="font-semibold text-slate-900">أبرز الأفكار المستخلصة: </span>
                            <ul className="list-disc list-inside mt-1 space-y-0.5 text-slate-600">
                              {match.keyIdeas.slice(0, 4).map((idea, i) => (
                                <li key={i}>{idea}</li>
                              ))}
                            </ul>
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}
    </section>
  );
};
