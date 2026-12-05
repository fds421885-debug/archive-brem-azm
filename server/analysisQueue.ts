import crypto from 'crypto';
import fs from 'fs';
import { downloadDriveFileToCache, getDriveBlobCachePath, isValidDriveId } from './driveSync.ts';
import type { AiFileRecordInput, LocalAiKnowledgeEngine } from './localAi.ts';
import { releaseOcrWorker } from './localOcr.ts';

export type AnalysisStatus = 'queued' | 'downloading' | 'analyzing' | 'completed' | 'failed';
export type AnalysisEngine = 'local' | 'github_actions';

export interface QueuedAnalysisFileInput {
  fileId: string;
  driveFileId: string;
  fileName: string;
  folderName: string;
  mimeType: string;
  sizeBytes: number;
  sha256: string;
}

export interface LiveTaskRecord {
  fileId: string;
  driveFileId: string;
  fileName: string;
  folderName: string;
  mimeType: string;
  sizeBytes: number;
  sha256: string;
  status: AnalysisStatus;
  progress: number;
  stage: string;
  pagesRead: number;
  totalPages: number;
  engine: AnalysisEngine;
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

export interface GitHubConfig {
  owner: string;
  repo: string;
  workflow: string;
  token: string;
  publicAppUrl: string;
}

export interface GitHubWorkflowRunInfo {
  id: number;
  status: string;
  conclusion: string | null;
  htmlUrl: string;
  createdAt: string;
  batchLabel?: string;
}

const FREE_TIER_BATCH_SIZE = 1; // Strictly 1 file at a time (sequential: finish #1, then start #2)
const TASK_TTL_MS = 45 * 1000;
const REMOTE_STALL_TIMEOUT_MS = 3 * 60 * 1000;

interface PendingQueueItem {
  file: QueuedAnalysisFileInput;
  accessToken?: string;
  preferGitHubActions: boolean;
  appBaseUrl: string;
}

export class AnalysisQueueManager {
  private tasks = new Map<string, LiveTaskRecord>();
  private pendingQueue: PendingQueueItem[] = [];
  private activeTaskId: string | null = null;
  private isPumping = false;
  private isTransitioning = false;
  private transitionTimer: ReturnType<typeof setTimeout> | null = null;
  private queueGeneration = 0;
  private remoteWatchdog: { fileId: string; timer: ReturnType<typeof setTimeout>; accessToken?: string } | null = null;

  private blobsDir: string;
  private localAiEngine: LocalAiKnowledgeEngine;
  private allFilesRef: () => AiFileRecordInput[];
  private onTaskCompleted?: (task: LiveTaskRecord) => void;
  private callbackSecret: string;

  // Ephemeral in-memory GitHub config (never saved to disk if entered at runtime)
  private runtimeGitHub: GitHubConfig = {
    owner: '',
    repo: '',
    workflow: process.env.GITHUB_WORKFLOW || 'analyze-drive-books.yml',
    token: process.env.GITHUB_TOKEN || '',
    publicAppUrl: process.env.PUBLIC_APP_URL || '',
  };

  private activeRuns: GitHubWorkflowRunInfo[] = [];

  constructor(params: {
    blobsDir: string;
    localAiEngine: LocalAiKnowledgeEngine;
    getAllFiles: () => AiFileRecordInput[];
    onTaskCompleted?: (task: LiveTaskRecord) => void;
  }) {
    this.blobsDir = params.blobsDir;
    this.localAiEngine = params.localAiEngine;
    this.allFilesRef = params.getAllFiles;
    this.onTaskCompleted = params.onTaskCompleted;
    this.callbackSecret =
      process.env.WORKER_CALLBACK_SECRET?.trim() || crypto.randomBytes(32).toString('hex');

    const envRepo = (process.env.GITHUB_REPO || 'fds421885-debug/archive-brem-azm').trim();
    const [owner, repo] = envRepo.split('/');
    this.runtimeGitHub.owner = owner || 'fds421885-debug';
    this.runtimeGitHub.repo = repo || 'archive-brem-azm';
  }

  public configureGitHub(config: Partial<GitHubConfig>): void {
    if (typeof config.owner === 'string' && config.owner.trim()) {
      this.runtimeGitHub.owner = config.owner.trim();
    }
    if (typeof config.repo === 'string' && config.repo.trim()) {
      this.runtimeGitHub.repo = config.repo.trim();
    }
    if (typeof config.workflow === 'string' && config.workflow.trim()) {
      this.runtimeGitHub.workflow = config.workflow.trim();
    }
    if (typeof config.token === 'string' && config.token.trim()) {
      this.runtimeGitHub.token = config.token.trim();
    }
    if (typeof config.publicAppUrl === 'string' && config.publicAppUrl.trim()) {
      this.runtimeGitHub.publicAppUrl = config.publicAppUrl.trim().replace(/\/$/, '');
    }
  }

  public isGitHubConfigured(): boolean {
    return Boolean(
      this.runtimeGitHub.token &&
        this.runtimeGitHub.owner &&
        this.runtimeGitHub.repo &&
        this.runtimeGitHub.workflow
    );
  }

  public getGitHubPublicInfo(): {
    configured: boolean;
    owner: string;
    repo: string;
    workflow: string;
    batchSize: number;
    activeRuns: GitHubWorkflowRunInfo[];
  } {
    return {
      configured: this.isGitHubConfigured(),
      owner: this.runtimeGitHub.owner,
      repo: this.runtimeGitHub.repo,
      workflow: this.runtimeGitHub.workflow,
      batchSize: FREE_TIER_BATCH_SIZE,
      activeRuns: this.activeRuns,
    };
  }

  public getQueuedRemainingCount(): number {
    return this.pendingQueue.length;
  }

  public hasPendingOrActiveWork(): boolean {
    return Boolean(this.activeTaskId) || this.isTransitioning || this.pendingQueue.length > 0;
  }

  public signWorkerToken(subject: string, ttlSeconds = 3600): string {
    const exp = Math.floor(Date.now() / 1000) + ttlSeconds;
    const payload = `${subject}.${exp}`;
    const sig = crypto
      .createHmac('sha256', this.callbackSecret)
      .update(payload)
      .digest('hex');
    return `${payload}.${sig}`;
  }

  public verifyWorkerToken(token: string, expectedSubject?: string): boolean {
    if (!token || typeof token !== 'string') return false;
    const parts = token.split('.');
    if (parts.length !== 3) return false;
    const [subject, expStr, sig] = parts;
    if (expectedSubject && subject !== expectedSubject) return false;
    const exp = Number(expStr);
    if (!Number.isFinite(exp) || Math.floor(Date.now() / 1000) > exp) return false;

    const expectedSig = crypto
      .createHmac('sha256', this.callbackSecret)
      .update(`${subject}.${expStr}`)
      .digest('hex');
    try {
      return crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expectedSig));
    } catch {
      return false;
    }
  }

  public getTasksSnapshot(): LiveTaskRecord[] {
    const now = Date.now();
    for (const [id, task] of this.tasks.entries()) {
      if (
        (task.status === 'completed' || task.status === 'failed') &&
        task.completedAt &&
        now - task.completedAt > TASK_TTL_MS
      ) {
        this.tasks.delete(id);
      }
    }
    return Array.from(this.tasks.values()).sort((a, b) => a.startedAt - b.startedAt);
  }

  public removeTask(fileId: string): void {
    this.tasks.delete(fileId);
    this.pendingQueue = this.pendingQueue.filter((q) => q.file.fileId !== fileId);
    if (this.activeTaskId === fileId) {
      this.clearRemoteWatchdog(fileId);
      this.activeTaskId = null;
      void this.pumpSequentialQueue();
    }
  }

  public async cancelActiveGitHubRuns(): Promise<number> {
    if (!this.isGitHubConfigured()) return 0;
    let cancelledCount = 0;
    try {
      const listUrl = `https://api.github.com/repos/${encodeURIComponent(this.runtimeGitHub.owner)}/${encodeURIComponent(this.runtimeGitHub.repo)}/actions/workflows/${encodeURIComponent(this.runtimeGitHub.workflow)}/runs?per_page=20`;
      const res = await fetch(listUrl, {
        headers: {
          Authorization: `Bearer ${this.runtimeGitHub.token}`,
          Accept: 'application/vnd.github+json',
          'X-GitHub-Api-Version': '2022-11-28',
        },
      });
      if (!res.ok) return 0;

      const data = (await res.json()) as {
        workflow_runs?: Array<{
          id: number;
          status: string;
        }>;
      };

      const activeStatuses = new Set(['queued', 'in_progress', 'waiting', 'pending', 'requested']);
      const running = (data.workflow_runs || []).filter((r) => activeStatuses.has(r.status));

      for (const run of running) {
        const cancelUrl = `https://api.github.com/repos/${encodeURIComponent(this.runtimeGitHub.owner)}/${encodeURIComponent(this.runtimeGitHub.repo)}/actions/runs/${run.id}/cancel`;
        const cancelRes = await fetch(cancelUrl, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${this.runtimeGitHub.token}`,
            Accept: 'application/vnd.github+json',
            'X-GitHub-Api-Version': '2022-11-28',
          },
        }).catch(() => null);
        if (cancelRes && (cancelRes.ok || cancelRes.status === 202)) {
          cancelledCount += 1;
        }
      }

      await this.refreshGitHubRuns().catch(() => []);
    } catch {
      // ignore GitHub API errors during stop
    }
    return cancelledCount;
  }

  public async stopAllProcesses(): Promise<{ clearedQueueCount: number; cancelledGitHubRuns: number }> {
    this.queueGeneration += 1;
    const clearedQueueCount = this.pendingQueue.length + (this.activeTaskId ? 1 : 0);
    this.pendingQueue = [];
    this.clearRemoteWatchdog();
    this.clearTransitionTimer();
    this.activeTaskId = null;
    this.isPumping = false;
    this.tasks.clear();

    await releaseOcrWorker().catch(() => {});
    const cancelledGitHubRuns = await this.cancelActiveGitHubRuns().catch(() => 0);

    return { clearedQueueCount, cancelledGitHubRuns };
  }

  private clearTransitionTimer(): void {
    if (this.transitionTimer) {
      clearTimeout(this.transitionTimer);
      this.transitionTimer = null;
    }
    this.isTransitioning = false;
  }

  private scheduleNextSequentialStep(myGeneration: number): void {
    if (myGeneration !== this.queueGeneration) return;
    if (this.pendingQueue.length === 0) {
      this.clearTransitionTimer();
      return;
    }
    this.clearTransitionTimer();
    this.isTransitioning = true;
    this.transitionTimer = setTimeout(() => {
      this.transitionTimer = null;
      this.isTransitioning = false;
      if (myGeneration !== this.queueGeneration) return;
      this.pumpSequentialQueue();
    }, 1150);
    if (typeof this.transitionTimer.unref === 'function') {
      this.transitionTimer.unref();
    }
  }

  public async enqueueFiles(params: {
    files: QueuedAnalysisFileInput[];
    accessToken?: string;
    preferGitHubActions?: boolean;
    appBaseUrl?: string;
  }): Promise<{ engine: AnalysisEngine; queuedCount: number; dispatchedBatches: number }> {
    const { files, accessToken, preferGitHubActions = true, appBaseUrl = '' } = params;
    if (files.length === 0) {
      return { engine: 'local', queuedCount: 0, dispatchedBatches: 0 };
    }

    const useGitHub =
      Boolean(preferGitHubActions !== false) &&
      this.isGitHubConfigured() &&
      Boolean(appBaseUrl || this.runtimeGitHub.publicAppUrl);

    const effectiveEngine: AnalysisEngine = useGitHub ? 'github_actions' : 'local';
    const now = Date.now();
    let addedCount = 0;

    for (const f of files) {
      if (this.activeTaskId === f.fileId) continue;
      if (this.pendingQueue.some((q) => q.file.fileId === f.fileId)) continue;

      const existing = this.tasks.get(f.fileId);
      if (
        existing &&
        (existing.status === 'queued' ||
          existing.status === 'downloading' ||
          existing.status === 'analyzing')
      ) {
        continue;
      }
      // Avoid redundant immediate re-queue within 20s of completion
      if (existing && existing.status === 'completed' && existing.completedAt && now - existing.completedAt < 20000) {
        continue;
      }

      this.pendingQueue.push({
        file: f,
        accessToken,
        preferGitHubActions,
        appBaseUrl,
      });
      addedCount += 1;
    }

    if (addedCount > 0) {
      this.pumpSequentialQueue();
    }

    return {
      engine: effectiveEngine,
      queuedCount: addedCount,
      dispatchedBatches: addedCount > 0 && useGitHub ? 1 : 0,
    };
  }

  private clearRemoteWatchdog(fileId?: string): void {
    if (!this.remoteWatchdog) return;
    if (fileId && this.remoteWatchdog.fileId !== fileId) return;
    clearTimeout(this.remoteWatchdog.timer);
    this.remoteWatchdog = null;
  }

  private armRemoteWatchdog(task: LiveTaskRecord, accessToken?: string): void {
    this.clearRemoteWatchdog();
    const fileId = task.fileId;
    const timer = setTimeout(() => {
      if (this.activeTaskId !== fileId) return;
      const current = this.tasks.get(fileId);
      if (!current || current.status === 'completed' || current.status === 'failed') return;
      console.warn(`GitHub Actions timed out for ${current.fileName}; falling back to fast local analysis.`);
      current.engine = 'local';
      current.stage = 'استكمال سريع عبر المحلل المحلي...';
      current.updatedAt = Date.now();
      void this.finishItemLocally(current, accessToken);
    }, REMOTE_STALL_TIMEOUT_MS);

    if (typeof timer.unref === 'function') {
      timer.unref();
    }
    this.remoteWatchdog = { fileId, timer, accessToken };
  }

  private pumpSequentialQueue(): void {
    if (this.isPumping || this.isTransitioning || this.activeTaskId || this.pendingQueue.length === 0) {
      return;
    }

    const head = this.pendingQueue.shift();
    if (!head) return;

    this.isPumping = true;
    const useGitHub =
      Boolean(head.preferGitHubActions !== false) &&
      this.isGitHubConfigured() &&
      Boolean(head.appBaseUrl || this.runtimeGitHub.publicAppUrl);

    const task: LiveTaskRecord = {
      fileId: head.file.fileId,
      driveFileId: head.file.driveFileId,
      fileName: head.file.fileName,
      folderName: head.file.folderName,
      mimeType: head.file.mimeType,
      sizeBytes: head.file.sizeBytes,
      sha256: head.file.sha256,
      status: 'downloading',
      progress: 8,
      stage: useGitHub
        ? 'جاري تجهيز الملف للإرسال إلى GitHub Actions...'
        : 'جاري جلب الملف من Google Drive...',
      pagesRead: 0,
      totalPages: 0,
      engine: useGitHub ? 'github_actions' : 'local',
      startedAt: Date.now(),
      updatedAt: Date.now(),
    };

    const myGeneration = this.queueGeneration;
    this.tasks.set(task.fileId, task);
    this.activeTaskId = task.fileId;
    this.isPumping = false;

    void this.executeSingleItem(head, task, useGitHub, myGeneration);
  }

  private async executeSingleItem(
    item: PendingQueueItem,
    task: LiveTaskRecord,
    useGitHub: boolean,
    myGeneration: number
  ): Promise<void> {
    if (myGeneration !== this.queueGeneration) return;

    if (useGitHub) {
      const baseUrl = (this.runtimeGitHub.publicAppUrl || item.appBaseUrl || '').replace(/\/$/, '');
      try {
        if (item.accessToken && isValidDriveId(task.driveFileId)) {
          await downloadDriveFileToCache({
            driveFileId: task.driveFileId,
            mimeType: task.mimeType,
            blobsDir: this.blobsDir,
            accessToken: item.accessToken,
          }).catch(() => null);
        }

        if (myGeneration !== this.queueGeneration) return;

        const totalQueueEstimate = 1 + this.pendingQueue.length;
        await this.dispatchGitHubBatch([task], baseUrl, 1, totalQueueEstimate);

        if (myGeneration !== this.queueGeneration || this.activeTaskId !== task.fileId) return;
        task.status = 'analyzing';
        task.progress = 24;
        task.stage = 'قيد القراءة والتلخيص داخل GitHub Actions...';
        task.updatedAt = Date.now();
        this.armRemoteWatchdog(task, item.accessToken);
        void this.refreshGitHubRuns();
        return;
      } catch (err) {
        if (myGeneration !== this.queueGeneration) return;
        console.warn('GitHub Actions single-file dispatch failed, running locally:', err);
        task.engine = 'local';
        task.stage = 'جاري التحليل المحلي السريع...';
        task.updatedAt = Date.now();
      }
    }

    await this.finishItemLocally(task, item.accessToken, myGeneration);
  }

  private async finishItemLocally(
    task: LiveTaskRecord,
    accessToken?: string,
    myGeneration = this.queueGeneration
  ): Promise<void> {
    try {
      await this.runLocalAnalysis(task, accessToken, myGeneration);
    } finally {
      if (myGeneration !== this.queueGeneration) return;
      this.clearRemoteWatchdog(task.fileId);
      if (this.activeTaskId === task.fileId) {
        this.activeTaskId = null;
      }
      if (task.status === 'completed' && this.pendingQueue.length > 0) {
        this.scheduleNextSequentialStep(myGeneration);
      } else {
        this.pumpSequentialQueue();
      }
    }
  }

  private async dispatchGitHubBatch(
    batch: LiveTaskRecord[],
    baseUrl: string,
    batchNumber: number,
    totalBatches: number
  ): Promise<void> {
    const callbackToken = this.signWorkerToken('github-actions-callback', 7200);
    const batchPayload = batch.map((t) => ({
      fileId: t.fileId,
      driveFileId: t.driveFileId,
      fileName: t.fileName,
      folderName: t.folderName,
      mimeType: t.mimeType,
      workerUrl: `${baseUrl}/api/worker/file/${encodeURIComponent(t.driveFileId)}?token=${encodeURIComponent(this.signWorkerToken(t.driveFileId, 7200))}&mime=${encodeURIComponent(t.mimeType)}`,
    }));

    const url = `https://api.github.com/repos/${encodeURIComponent(this.runtimeGitHub.owner)}/${encodeURIComponent(this.runtimeGitHub.repo)}/actions/workflows/${encodeURIComponent(this.runtimeGitHub.workflow)}/dispatches`;

    const res = await fetch(url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${this.runtimeGitHub.token}`,
        Accept: 'application/vnd.github+json',
        'Content-Type': 'application/json',
        'X-GitHub-Api-Version': '2022-11-28',
      },
      body: JSON.stringify({
        ref: 'main',
        inputs: {
          batch_json: JSON.stringify(batchPayload),
          callback_url: `${baseUrl}/api/github/callback`,
          progress_url: `${baseUrl}/api/github/progress`,
          callback_token: callbackToken,
          batch_label: `file-${batchNumber}-of-${totalBatches}`,
        },
      }),
    });

    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      throw new Error(`GitHub Actions dispatch failed (${res.status}): ${errText.slice(0, 200)}`);
    }
  }

  public async refreshGitHubRuns(): Promise<GitHubWorkflowRunInfo[]> {
    if (!this.isGitHubConfigured()) {
      this.activeRuns = [];
      return [];
    }
    try {
      const url = `https://api.github.com/repos/${encodeURIComponent(this.runtimeGitHub.owner)}/${encodeURIComponent(this.runtimeGitHub.repo)}/actions/workflows/${encodeURIComponent(this.runtimeGitHub.workflow)}/runs?per_page=5`;
      const res = await fetch(url, {
        headers: {
          Authorization: `Bearer ${this.runtimeGitHub.token}`,
          Accept: 'application/vnd.github+json',
          'X-GitHub-Api-Version': '2022-11-28',
        },
      });
      if (!res.ok) return this.activeRuns;
      const data = (await res.json()) as {
        workflow_runs?: Array<{
          id: number;
          status: string;
          conclusion: string | null;
          html_url: string;
          created_at: string;
        }>;
      };
      this.activeRuns = (data.workflow_runs || []).map((r) => ({
        id: r.id,
        status: r.status,
        conclusion: r.conclusion,
        htmlUrl: r.html_url,
        createdAt: r.created_at,
      }));
    } catch {
      // ignore polling errors
    }
    return this.activeRuns;
  }

  public handleWorkerProgress(payload: {
    fileId: string;
    progress?: number;
    stage?: string;
    pagesRead?: number;
    totalPages?: number;
  }): void {
    const task = this.tasks.get(payload.fileId);
    if (!task) return;
    task.status = 'analyzing';
    if (typeof payload.progress === 'number') {
      task.progress = Math.min(99, Math.max(task.progress, Math.round(payload.progress)));
    }
    if (typeof payload.stage === 'string' && payload.stage.trim()) {
      task.stage = payload.stage.trim().slice(0, 200);
    }
    if (typeof payload.pagesRead === 'number') task.pagesRead = payload.pagesRead;
    if (typeof payload.totalPages === 'number') task.totalPages = payload.totalPages;
    task.updatedAt = Date.now();
    if (this.remoteWatchdog && this.remoteWatchdog.fileId === task.fileId) {
      this.armRemoteWatchdog(task, this.remoteWatchdog.accessToken);
    }
  }

  public handleWorkerCompletion(payload: {
    fileId: string;
    driveFileId?: string;
    summary: string;
    aiSummary: string;
    extractedTitle: string;
    keyIdeas: string[];
    keywords: string[];
    searchableExcerpt: string;
    pageCount: number;
    pagesRead: number;
    ocrUsed?: boolean;
  }): LiveTaskRecord | null {
    const task = this.tasks.get(payload.fileId);
    const allFiles = this.allFilesRef();
    const targetFile = allFiles.find((f) => f.id === payload.fileId);

    const fileInput: AiFileRecordInput = targetFile || {
      id: payload.fileId,
      originalName: task?.fileName || payload.extractedTitle || 'book',
      finalName: task?.fileName || payload.extractedTitle || 'book',
      folderName: task?.folderName || 'ملفات درايف',
      sizeBytes: task?.sizeBytes || 0,
      mimeType: task?.mimeType || 'application/pdf',
      sha256: task?.sha256 || payload.fileId,
      summary: payload.summary,
      classificationReason: 'تم التحليل والتلخيص عبر GitHub Actions.',
    };

    this.localAiEngine.saveKnowledgeRecord(
      {
        fileId: payload.fileId,
        sha256: fileInput.sha256,
        finalName: fileInput.finalName,
        folderName: fileInput.folderName,
        pageCount: payload.pageCount || 1,
        pagesRead: payload.pagesRead || 1,
        extractedTitle: payload.extractedTitle || fileInput.finalName.replace(/\.[^.]+$/, ''),
        aiSummary: payload.aiSummary || payload.summary,
        keyIdeas: Array.isArray(payload.keyIdeas) ? payload.keyIdeas.slice(0, 8) : [],
        keywords: Array.isArray(payload.keywords) ? payload.keywords.slice(0, 20) : [],
        folderComparison: '',
        relatedFiles: [],
        searchableExcerpt: (payload.searchableExcerpt || '').slice(0, 28000),
        analyzedAt: new Date().toISOString(),
        needsDeepScan: false,
        ocrUsed: Boolean(payload.ocrUsed),
      },
      allFiles.length > 0 ? allFiles : [fileInput]
    );

    const saved = this.localAiEngine.getFileKnowledge(payload.fileId);

    let cachedSizeBytes = task?.sizeBytes || fileInput.sizeBytes || 0;
    if (cachedSizeBytes === 0 && isValidDriveId(payload.driveFileId || fileInput.id)) {
      try {
        const p = getDriveBlobCachePath(this.blobsDir, payload.driveFileId || fileInput.id);
        if (fs.existsSync(p)) cachedSizeBytes = fs.statSync(p).size;
      } catch {
        // ignore
      }
    }

    if (task) {
      task.status = 'completed';
      task.progress = 100;
      task.stage = 'اكتمل الفهم والحفظ في قاعدة البيانات ✓';
      task.pagesRead = payload.pagesRead || 1;
      task.totalPages = payload.pageCount || 1;
      if (cachedSizeBytes > 0) task.sizeBytes = cachedSizeBytes;
      task.completedAt = Date.now();
      task.updatedAt = Date.now();
      task.result = {
        summary: payload.summary,
        aiSummary: saved?.aiSummary || payload.aiSummary,
        extractedTitle: saved?.extractedTitle || payload.extractedTitle,
        keyIdeas: saved?.keyIdeas || payload.keyIdeas || [],
        keywords: saved?.keywords || payload.keywords || [],
        searchableExcerpt: (payload.searchableExcerpt || '').slice(0, 28000),
        pageCount: payload.pageCount || 1,
        pagesRead: payload.pagesRead || 1,
        folderComparison: saved?.folderComparison || '',
        sizeBytes: cachedSizeBytes || undefined,
      };

      this.onTaskCompleted?.(task);
    }

    this.clearRemoteWatchdog(payload.fileId);
    if (this.activeTaskId === payload.fileId) {
      const gen = this.queueGeneration;
      this.activeTaskId = null;
      if (this.pendingQueue.length > 0) {
        this.scheduleNextSequentialStep(gen);
      } else {
        this.pumpSequentialQueue();
      }
    }

    return task || null;
  }

  private async runLocalAnalysis(
    task: LiveTaskRecord,
    accessToken?: string,
    myGeneration = this.queueGeneration
  ): Promise<void> {
    try {
      if (myGeneration !== this.queueGeneration) return;
      task.status = 'downloading';
      task.progress = 14;
      task.stage = 'جاري جلب الملف من Google Drive...';
      task.updatedAt = Date.now();

      let filePath: string | null = null;
      if (isValidDriveId(task.driveFileId)) {
        const existingCache = getDriveBlobCachePath(this.blobsDir, task.driveFileId);
        if (fs.existsSync(existingCache) && fs.statSync(existingCache).size > 0) {
          filePath = existingCache;
        } else {
          filePath = await downloadDriveFileToCache({
            driveFileId: task.driveFileId,
            mimeType: task.mimeType,
            blobsDir: this.blobsDir,
            accessToken,
          });
        }
      }

      if (myGeneration !== this.queueGeneration) return;

      if (!filePath || !fs.existsSync(filePath)) {
        task.status = 'failed';
        task.progress = 0;
        task.stage = 'تعذر تنزيل الملف من Google Drive';
        task.errorMessage = 'تعذر تنزيل الملف للتحليل. تأكد من صلاحية الوصول للملف.';
        task.completedAt = Date.now();
        task.updatedAt = Date.now();
        return;
      }

      const actualSizeBytes = fs.statSync(filePath).size;
      if (actualSizeBytes > 0) {
        task.sizeBytes = actualSizeBytes;
      }

      task.status = 'analyzing';
      task.progress = 26;
      task.stage = 'جاري قراءة الصفحات وتحليل المحتوى...';
      task.updatedAt = Date.now();

      const allFiles = this.allFilesRef();
      const fileInput: AiFileRecordInput = allFiles.find((f) => f.id === task.fileId) || {
        id: task.fileId,
        originalName: task.fileName,
        finalName: task.fileName,
        folderName: task.folderName,
        sizeBytes: actualSizeBytes || task.sizeBytes,
        mimeType: task.mimeType,
        sha256: task.sha256 || task.fileId,
        summary: '',
        classificationReason: '',
      };

      const knowledge = await this.localAiEngine.analyzeFileAtPath({
        file: fileInput,
        filePath,
        allFiles: allFiles.length > 0 ? allFiles : [fileInput],
        onProgress: (prog, stage, pagesRead, totalPages) => {
          if (myGeneration !== this.queueGeneration) return;
          task.progress = Math.min(99, Math.max(task.progress, prog));
          task.stage = stage;
          if (pagesRead > 0) task.pagesRead = pagesRead;
          if (totalPages > 0) task.totalPages = totalPages;
          task.updatedAt = Date.now();
        },
      });

      if (myGeneration !== this.queueGeneration) return;

      task.status = 'completed';
      task.progress = 100;
      task.stage = 'تم الفهم والتلخيص والحفظ بنجاح ✓';
      task.pagesRead = knowledge.pagesRead;
      task.totalPages = knowledge.pageCount;
      task.completedAt = Date.now();
      task.updatedAt = Date.now();
      task.result = {
        summary: knowledge.aiSummary,
        aiSummary: knowledge.aiSummary,
        extractedTitle: knowledge.extractedTitle,
        keyIdeas: knowledge.keyIdeas,
        keywords: knowledge.keywords,
        searchableExcerpt: knowledge.searchableExcerpt,
        pageCount: knowledge.pageCount,
        pagesRead: knowledge.pagesRead,
        folderComparison: knowledge.folderComparison,
        sizeBytes: actualSizeBytes || task.sizeBytes || undefined,
      };

      this.onTaskCompleted?.(task);
    } catch (err) {
      if (myGeneration !== this.queueGeneration) return;
      task.status = 'failed';
      task.stage = 'تعذر إكمال التحليل';
      task.errorMessage = err instanceof Error ? err.message : 'خطأ غير متوقع';
      task.completedAt = Date.now();
      task.updatedAt = Date.now();
    }
  }
}
