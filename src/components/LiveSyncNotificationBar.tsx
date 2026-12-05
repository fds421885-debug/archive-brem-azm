import React, { useState } from 'react';
import { AnimatePresence, MotionConfig, motion } from 'motion/react';
import { ChevronDown, ChevronUp, Cpu, GitBranch, Sparkles, Square, X } from 'lucide-react';
import type { LiveFileProgressTask } from '../types/organizer';

interface LiveSyncNotificationBarProps {
  tasks: LiveFileProgressTask[];
  queuedRemaining?: number;
  isSyncingDrive: boolean;
  syncStatusText: string | null;
  githubConfigured: boolean;
  isStopping?: boolean;
  onStopAll?: () => void;
  onDismissTask: (fileId: string) => void;
}

function getStageDisplay(task: LiveFileProgressTask, hasNextInQueue: boolean): string {
  if (task.status === 'completed') {
    return hasNextInQueue
      ? 'تم الفهم والحفظ في قاعدة البيانات — جاري الانتقال للملف التالي'
      : 'تم الفهم والتلخيص والحفظ في قاعدة البيانات';
  }
  if (task.status === 'failed') {
    return task.errorMessage || 'تعذر إكمال التحليل';
  }
  if (task.progress >= 82) {
    return task.stage
      ? `${task.stage} — أوشك على الانتهاء`
      : 'أوشك على الانتهاء من الفهم والتلخيص...';
  }
  return task.stage || 'جاري المزامنة والقراءة...';
}

export const LiveSyncNotificationBar: React.FC<LiveSyncNotificationBarProps> = ({
  tasks,
  queuedRemaining = 0,
  isSyncingDrive,
  syncStatusText,
  githubConfigured,
  isStopping = false,
  onStopAll,
  onDismissTask,
}) => {
  const [collapsed, setCollapsed] = useState(false);

  const hasContent = isSyncingDrive || tasks.length > 0 || queuedRemaining > 0;
  if (!hasContent) return null;

  const activeCount = tasks.filter(
    (t) => t.status === 'queued' || t.status === 'downloading' || t.status === 'analyzing'
  ).length;
  const completedCount = tasks.filter((t) => t.status === 'completed').length;
  const currentActiveTask = tasks.find(
    (t) => t.status === 'analyzing' || t.status === 'downloading' || t.status === 'queued'
  );
  const hasCelebrationDone = activeCount === 0 && completedCount > 0;
  const overallPercent = currentActiveTask
    ? Math.max(4, currentActiveTask.progress || 0)
    : hasCelebrationDone
      ? 100
      : tasks.length > 0
        ? Math.round(tasks.reduce((sum, t) => sum + (t.progress || 0), 0) / tasks.length)
        : isSyncingDrive || queuedRemaining > 0
          ? 20
          : 100;

  return (
    <MotionConfig reducedMotion="user">
      <div
        className="fixed top-[62px] sm:top-[68px] left-1/2 -translate-x-1/2 z-40 w-[min(95vw,820px)] pointer-events-none"
        aria-live="polite"
      >
        <AnimatePresence>
          <motion.div
            key="live-sync-dock"
            initial={{ opacity: 0, y: -28, scale: 0.96 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={{ opacity: 0, y: -24, scale: 0.96 }}
            transition={{ type: 'spring', stiffness: 360, damping: 28 }}
            className="pointer-events-auto bg-white/95 backdrop-blur-md border border-slate-200/90 shadow-xl shadow-slate-900/10 rounded-2xl overflow-hidden"
          >
            {/* Top Animated Ambient Progress Hairline */}
            <div className="relative h-1 w-full bg-slate-100 overflow-hidden">
              <motion.div
                className={`h-full ${
                  activeCount === 0 && !isSyncingDrive && completedCount > 0
                    ? 'bg-emerald-500'
                    : 'bg-gradient-to-l from-blue-600 via-sky-500 to-indigo-600'
                }`}
                initial={{ width: '0%' }}
                animate={{ width: `${Math.max(6, overallPercent)}%` }}
                transition={{ duration: 0.45, ease: 'easeOut' }}
              />
            </div>

            {/* Header Bar */}
            <div className="px-4 py-2.5 flex items-center justify-between gap-3 border-b border-slate-100">
              <div className="flex items-center gap-2.5 min-w-0">
                <motion.div
                  animate={
                    activeCount > 0 || isSyncingDrive
                      ? { rotate: [0, 8, -8, 0], scale: [1, 1.06, 1] }
                      : { scale: [1, 1.12, 1] }
                  }
                  transition={
                    activeCount > 0 || isSyncingDrive
                      ? { repeat: Infinity, duration: 2.2, ease: 'easeInOut' }
                      : { duration: 0.35 }
                  }
                  className={`w-7 h-7 rounded-lg flex items-center justify-center shrink-0 ${
                    activeCount === 0 && !isSyncingDrive && queuedRemaining === 0 && completedCount > 0
                      ? 'bg-emerald-100 text-emerald-700'
                      : 'bg-blue-50 text-blue-600'
                  }`}
                >
                  {activeCount === 0 && !isSyncingDrive && queuedRemaining === 0 && completedCount > 0 ? (
                    <svg className="w-4 h-4" viewBox="0 0 24 24" fill="none">
                      <motion.path
                        d="M5 13l4 4L19 7"
                        stroke="currentColor"
                        strokeWidth={2.6}
                        strokeLinecap="round"
                        strokeLinejoin="round"
                        initial={{ pathLength: 0 }}
                        animate={{ pathLength: 1 }}
                        transition={{ duration: 0.35, ease: 'easeOut' }}
                      />
                    </svg>
                  ) : (
                    <Sparkles className="w-4 h-4" />
                  )}
                </motion.div>

                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-2 text-xs font-bold text-slate-900">
                    <span className="truncate">
                      {isSyncingDrive && syncStatusText
                        ? syncStatusText
                        : activeCount > 0
                          ? 'جاري قراءة وتلخيص الملف الحالي...'
                          : completedCount > 0 && queuedRemaining > 0
                            ? 'تم إنجاز الملف ✓ — ينتقل الآن للملف التالي...'
                            : queuedRemaining > 0
                              ? 'جاري تجهيز الملف التالي بالترتيب...'
                              : 'تم إنجاز الملف وحُفظ في قاعدة البيانات ✓'}
                    </span>
                    <span
                      className={`font-mono tabular-nums text-[11px] font-semibold ${
                        hasCelebrationDone ? 'text-emerald-700' : 'text-blue-700'
                      }`}
                    >
                      {overallPercent}%
                    </span>
                  </div>
                  <div className="flex flex-wrap items-center gap-2 text-[11px] text-slate-500 mt-0.5">
                    {githubConfigured ? (
                      <span className="inline-flex items-center gap-1 text-indigo-700 font-medium">
                        <GitBranch className="w-3 h-3" />
                        <span>GitHub Actions · ملف بملف بالترتيب</span>
                      </span>
                    ) : (
                      <span className="inline-flex items-center gap-1 text-slate-600">
                        <Cpu className="w-3 h-3" />
                        <span>معالجة سريعة ملف بملف · OCR</span>
                      </span>
                    )}
                    {queuedRemaining > 0 && (
                      <>
                        <span aria-hidden="true">·</span>
                        <span className="font-mono tabular-nums font-semibold text-slate-700">
                          متبقي {queuedRemaining} {queuedRemaining === 1 ? 'ملف' : 'ملفات'} في الدور
                        </span>
                      </>
                    )}
                  </div>
                </div>
              </div>

              <div className="flex items-center gap-1.5 shrink-0">
                {onStopAll && (activeCount > 0 || queuedRemaining > 0 || isSyncingDrive) && (
                  <button
                    type="button"
                    onClick={onStopAll}
                    disabled={isStopping}
                    className="inline-flex items-center gap-1 px-2.5 py-1 text-[11px] font-semibold text-red-700 hover:text-white bg-red-50 hover:bg-red-600 border border-red-200 hover:border-red-600 rounded-lg transition-colors cursor-pointer disabled:opacity-50 whitespace-nowrap"
                    title="إيقاف جميع العمليات الجارية الآن"
                  >
                    <Square className="w-3 h-3 fill-current" />
                    <span>{isStopping ? 'جاري الإيقاف...' : 'إيقاف'}</span>
                  </button>
                )}

                {tasks.length > 0 && (
                  <button
                    type="button"
                    onClick={() => setCollapsed((v) => !v)}
                    className="inline-flex items-center gap-1 px-2.5 py-1 text-[11px] font-medium text-slate-600 hover:text-slate-900 bg-slate-100 hover:bg-slate-200 rounded-lg transition-colors cursor-pointer whitespace-nowrap"
                  >
                    <span>{collapsed ? 'عرض التفاصيل' : 'طي'}</span>
                    {collapsed ? (
                      <ChevronDown className="w-3.5 h-3.5" />
                    ) : (
                      <ChevronUp className="w-3.5 h-3.5" />
                    )}
                  </button>
                )}
              </div>
            </div>

            {/* Per-File Animated Queue Rows */}
            <AnimatePresence initial={false}>
              {!collapsed && tasks.length > 0 && (
                <motion.div
                  initial={{ height: 0, opacity: 0 }}
                  animate={{ height: 'auto', opacity: 1 }}
                  exit={{ height: 0, opacity: 0 }}
                  transition={{ duration: 0.25 }}
                  className="max-h-[260px] overflow-y-auto px-3 py-2 space-y-2 bg-slate-50/70"
                >
                  <AnimatePresence mode="popLayout" initial={false}>
                    {tasks.slice(0, 3).map((task) => {
                      const isDone = task.status === 'completed';
                      const isFailed = task.status === 'failed';
                      const isNearDone = !isDone && !isFailed && task.progress >= 80;

                      return (
                        <motion.div
                          key={task.fileId}
                          layout
                          initial={{ opacity: 0, y: -14, scale: 0.97 }}
                          animate={{ opacity: 1, y: 0, scale: 1 }}
                          exit={{
                            opacity: 0,
                            x: 36,
                            scale: 0.94,
                            transition: { duration: 0.34, ease: 'easeInOut' },
                          }}
                          transition={{
                            layout: { type: 'spring', stiffness: 420, damping: 32 },
                            duration: 0.28,
                          }}
                          className={`rounded-xl border px-3 py-2.5 transition-colors ${
                            isDone
                              ? 'bg-gradient-to-l from-emerald-50 via-emerald-50/95 to-teal-50/80 border-emerald-400 shadow-sm shadow-emerald-500/15'
                              : isFailed
                                ? 'bg-red-50/90 border-red-200'
                                : 'bg-white border-slate-200'
                          }`}
                        >
                          <div className="flex items-center justify-between gap-2.5">
                            <div className="flex items-center gap-2.5 min-w-0 flex-1">
                              {/* Animated Status Glyph */}
                              {isDone ? (
                                <div className="relative w-7 h-7 flex items-center justify-center shrink-0">
                                  <motion.span
                                    initial={{ scale: 0.7, opacity: 0.75 }}
                                    animate={{ scale: 1.65, opacity: 0 }}
                                    transition={{ duration: 0.7, ease: 'easeOut' }}
                                    className="absolute inset-0 rounded-lg bg-emerald-400"
                                  />
                                  <motion.div
                                    initial={{ scale: 0.4, rotate: -18 }}
                                    animate={{ scale: [0.4, 1.14, 1], rotate: 0 }}
                                    transition={{ duration: 0.42, ease: 'easeOut' }}
                                    className="relative w-7 h-7 rounded-lg bg-emerald-600 text-white flex items-center justify-center shadow-sm"
                                  >
                                    <svg className="w-4 h-4" viewBox="0 0 24 24" fill="none">
                                      <motion.path
                                        d="M5 13l4 4L19 7"
                                        stroke="currentColor"
                                        strokeWidth={2.8}
                                        strokeLinecap="round"
                                        strokeLinejoin="round"
                                        initial={{ pathLength: 0 }}
                                        animate={{ pathLength: 1 }}
                                        transition={{ duration: 0.34, ease: 'easeOut' }}
                                      />
                                    </svg>
                                  </motion.div>
                                </div>
                              ) : isFailed ? (
                                <div className="w-6 h-6 rounded-md bg-red-100 text-red-700 flex items-center justify-center shrink-0">
                                  <X className="w-3.5 h-3.5" />
                                </div>
                              ) : (
                                <div className="relative w-6 h-6 flex items-center justify-center shrink-0">
                                  <svg className="w-6 h-6 -rotate-90" viewBox="0 0 24 24">
                                    <circle
                                      cx="12"
                                      cy="12"
                                      r="9"
                                      stroke="currentColor"
                                      strokeWidth="2.5"
                                      fill="none"
                                      className="text-slate-200"
                                    />
                                    <motion.circle
                                      cx="12"
                                      cy="12"
                                      r="9"
                                      stroke="currentColor"
                                      strokeWidth="2.5"
                                      strokeLinecap="round"
                                      fill="none"
                                      className={isNearDone ? 'text-sky-600' : 'text-blue-600'}
                                      strokeDasharray={56.55}
                                      animate={{
                                        strokeDashoffset:
                                          56.55 - (56.55 * Math.min(100, task.progress)) / 100,
                                      }}
                                      transition={{ duration: 0.35, ease: 'easeOut' }}
                                    />
                                  </svg>
                                </div>
                              )}

                              <div className="min-w-0 flex-1">
                                <div className="flex items-center gap-2 min-w-0">
                                  <span
                                    className={`text-xs font-bold truncate ${
                                      isDone
                                        ? 'text-emerald-950'
                                        : isFailed
                                          ? 'text-red-900'
                                          : 'text-slate-900'
                                    }`}
                                    dir="auto"
                                  >
                                    {task.fileName}
                                  </span>
                                  {task.totalPages > 0 && (
                                    <span className="text-[11px] font-mono tabular-nums text-slate-500 shrink-0">
                                      ({task.pagesRead || 0}/{task.totalPages} ص)
                                    </span>
                                  )}
                                </div>
                                <div
                                  className={`text-[11px] truncate mt-0.5 ${
                                    isDone
                                      ? 'text-emerald-800 font-semibold'
                                      : isFailed
                                        ? 'text-red-700'
                                        : isNearDone
                                          ? 'text-sky-700 font-medium'
                                          : 'text-slate-500'
                                  }`}
                                >
                                  {getStageDisplay(task, queuedRemaining > 0)}
                                </div>
                              </div>
                            </div>

                            <div className="flex items-center gap-2 shrink-0">
                              {isDone && (
                                <motion.span
                                  initial={{ opacity: 0, scale: 0.55 }}
                                  animate={{ opacity: 1, scale: 1 }}
                                  transition={{ type: 'spring', stiffness: 480, damping: 20 }}
                                  className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-emerald-600 text-white text-[11px] font-bold shadow-xs"
                                >
                                  تم ✓
                                </motion.span>
                              )}
                              <span
                                className={`text-xs font-mono tabular-nums font-semibold ${
                                  isDone
                                    ? 'text-emerald-700'
                                    : isFailed
                                      ? 'text-red-700'
                                      : 'text-blue-700'
                                }`}
                              >
                                {isDone ? '100%' : `${task.progress}%`}
                              </span>
                              {(isDone || isFailed) && (
                                <button
                                  type="button"
                                  onClick={() => onDismissTask(task.fileId)}
                                  aria-label="إخفاء الإشعار"
                                  className="p-1 text-slate-400 hover:text-slate-700 rounded cursor-pointer"
                                >
                                  <X className="w-3.5 h-3.5" />
                                </button>
                              )}
                            </div>
                          </div>

                          {/* Smooth Animated Bar with Sheen */}
                          <div className="mt-1.5 h-1.5 w-full rounded-sm bg-slate-200/80 overflow-hidden relative">
                            <motion.div
                              className={`h-full rounded-sm relative overflow-hidden ${
                                isDone
                                  ? 'bg-gradient-to-l from-emerald-500 to-teal-500'
                                  : isFailed
                                    ? 'bg-red-500'
                                    : isNearDone
                                      ? 'bg-gradient-to-l from-emerald-500 to-blue-600'
                                      : 'bg-blue-600'
                              }`}
                              initial={{ width: '4%' }}
                              animate={{ width: `${Math.max(4, task.progress)}%` }}
                              transition={{ duration: 0.4, ease: 'easeOut' }}
                            >
                              {!isFailed && (
                                <motion.div
                                  className="absolute inset-0 bg-gradient-to-r from-transparent via-white/45 to-transparent"
                                  animate={{ x: ['-100%', '100%'] }}
                                  transition={{
                                    repeat: isDone ? 1 : Infinity,
                                    duration: isDone ? 0.65 : 1.3,
                                    ease: 'linear',
                                  }}
                                />
                              )}
                            </motion.div>
                          </div>
                        </motion.div>
                      );
                    })}
                  </AnimatePresence>
                </motion.div>
              )}
            </AnimatePresence>
          </motion.div>
        </AnimatePresence>
      </div>
    </MotionConfig>
  );
};
