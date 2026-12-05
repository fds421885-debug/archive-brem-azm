import crypto from 'crypto';
import fs from 'fs';
import { downloadDriveFileToCache, getDriveBlobCachePath, isValidDriveId } from './driveSync.ts';
import type { AiFileRecordInput, LocalAiKnowledgeEngine } from './localAi.ts';

export type AnalysisStatus = 'queued' | 'downloading' | 'analyzing' | 'completed' | 'failed';
export type AnalysisEngine = 'local' | 'github_actions';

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

const FREE_TIER_BATCH_SIZE = 4; // Optimal small batch per GitHub Actions run on free plan
const TASK_TTL_MS = 10 * 60 * 1000;

export class AnalysisQueueManager {
  private tasks = new Map<string, LiveTaskRecord>();
  private localQueue: Array<{ task: LiveTaskRecord; accessToken?: string }> = [];
  private isProcessingLocal = false;
  private blobsDir: string;
  private localAiEngine: LocalAiKnowledgeEngine;
  private allFilesRef: () => AiFileRecordInput[];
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
  }) {
    this.blobsDir = params.blobsDir;
    this.localAiEngine = params.localAiEngine;
    this.allFilesRef = params.getAllFiles;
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
    this.localQueue = this.localQueue.filter((q) => q.task.fileId !== fileId);
  }

  public async enqueueFiles(params: {
    files: Array<{
      fileId: string;
      driveFileId: string;
      fileName: string;
      folderName: string;
      mimeType: string;
      sizeBytes: number;
      sha256: string;
    }>;
    accessToken?: string;
    preferGitHubActions?: boolean;
    appBaseUrl?: string;
  }): Promise<{ engine: AnalysisEngine; queuedCount: number; dispatchedBatches: number }> {
    const { files, accessToken, preferGitHubActions, appBaseUrl } = params;
    if (files.length === 0) {
      return { engine: 'local', queuedCount: 0, dispatchedBatches: 0 };
    }

    const useGitHub =
      Boolean(preferGitHubActions !== false) &&
      this.isGitHubConfigured() &&
      Boolean(appBaseUrl || this.runtimeGitHub.publicAppUrl);

    const effectiveEngine: AnalysisEngine = useGitHub ? 'github_actions' : 'local';
    const newlyQueued: LiveTaskRecord[] = [];

    for (const f of files) {
      const existing = this.tasks.get(f.fileId);
      if (existing && (existing.status === 'queued' || existing.status === 'downloading' || existing.status === 'analyzing')) {
        continue;
      }

      const task: LiveTaskRecord = {
        fileId: f.fileId,
        driveFileId: f.driveFileId,
        fileName: f.fileName,
        folderName: f.folderName,
        mimeType: f.mimeType,
        sizeBytes: f.sizeBytes,
        sha256: f.sha256,
        status: 'queued',
        progress: 4,
        stage:
          effectiveEngine === 'github_actions'
            ? 'في قائمة الإرسال إلى GitHub Actions...'
            : 'في قائمة القراءة والتلخيص المحلي...',
        pagesRead: 0,
        totalPages: 0,
        engine: effectiveEngine,
        startedAt: Date.now(),
        updatedAt: Date.now(),
      };
      this.tasks.set(f.fileId, task);
      newlyQueued.push(task);
    }

    if (newlyQueued.length === 0) {
      return { engine: effectiveEngine, queuedCount: 0, dispatchedBatches: 0 };
    }

    if (useGitHub) {
      const baseUrl = (this.runtimeGitHub.publicAppUrl || appBaseUrl || '').replace(/\/$/, '');
      try {
        // Pre-cache files if private token is available so GitHub Actions can download via signed ticket
        const batches: LiveTaskRecord[][] = [];
        for (let i = 0; i < newlyQueued.length; i += FREE_TIER_BATCH_SIZE) {
          batches.push(newlyQueued.slice(i, i + FREE_TIER_BATCH_SIZE));
        }

        let dispatched = 0;
        for (let bIdx = 0; bIdx < batches.length; bIdx++) {
          const batch = batches[bIdx];
          for (const task of batch) {
            task.status = 'downloading';
            task.progress = 14;
            task.stage = `تجهيز دفعة GitHub Actions (${bIdx + 1}/${batches.length})...`;
            task.updatedAt = Date.now();
            if (accessToken && isValidDriveId(task.driveFileId)) {
              await downloadDriveFileToCache({
                driveFileId: task.driveFileId,
                mimeType: task.mimeType,
                blobsDir: this.blobsDir,
                accessToken,
              }).catch(() => null);
            }
          }

          await this.dispatchGitHubBatch(batch, baseUrl, bIdx + 1, batches.length);
          dispatched += 1;

          for (const task of batch) {
            task.status = 'analyzing';
            task.progress = 26;
            task.stage = 'قيد التحليل والتلخيص داخل GitHub Actions...';
            task.updatedAt = Date.now();
          }
        }

        void this.refreshGitHubRuns();
        return { engine: 'github_actions', queuedCount: newlyQueued.length, dispatchedBatches: dispatched };
      } catch (err) {
        console.warn('GitHub Actions dispatch failed, falling back seamlessly to local analyzer:', err);
        for (const task of newlyQueued) {
          task.engine = 'local';
          task.stage = 'تم التحويل للمحلل المحلي السريع...';
        }
      }
    }

    for (const task of newlyQueued) {
      this.localQueue.push({ task, accessToken });
    }
    void this.pumpLocalQueue();
    return { engine: 'local', queuedCount: newlyQueued.length, dispatchedBatches: 0 };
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
          batch_label: `batch-${batchNumber}-of-${totalBatches}`,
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

    if (task) {
      task.status = 'completed';
      task.progress = 100;
      task.stage = 'اكتمل الفهم والحفظ في قاعدة البيانات ✓';
      task.pagesRead = payload.pagesRead || 1;
      task.totalPages = payload.pageCount || 1;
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
      };
      return task;
    }
    return null;
  }

  private async pumpLocalQueue(): Promise<void> {
    if (this.isProcessingLocal) return;
    this.isProcessingLocal = true;

    try {
      while (this.localQueue.length > 0) {
        const next = this.localQueue.shift()!;
        const { task, accessToken } = next;

        try {
          task.status = 'downloading';
          task.progress = 15;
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

          if (!filePath || !fs.existsSync(filePath)) {
            task.status = 'failed';
            task.progress = 0;
            task.stage = 'تعذر تنزيل الملف من Google Drive';
            task.errorMessage = 'تعذر تنزيل الملف للتحليل. تأكد من صلاحية الوصول للملف.';
            task.completedAt = Date.now();
            task.updatedAt = Date.now();
            continue;
          }

          task.status = 'analyzing';
          task.progress = 30;
          task.stage = 'جاري قراءة الصفحات وتحليل المحتوى...';
          task.updatedAt = Date.now();

          const allFiles = this.allFilesRef();
          const fileInput: AiFileRecordInput = allFiles.find((f) => f.id === task.fileId) || {
            id: task.fileId,
            originalName: task.fileName,
            finalName: task.fileName,
            folderName: task.folderName,
            sizeBytes: task.sizeBytes,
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
              task.progress = Math.min(99, prog);
              task.stage = stage;
              if (pagesRead > 0) task.pagesRead = pagesRead;
              if (totalPages > 0) task.totalPages = totalPages;
              task.updatedAt = Date.now();
            },
          });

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
          };
        } catch (err) {
          task.status = 'failed';
          task.stage = 'تعذر إكمال التحليل';
          task.errorMessage = err instanceof Error ? err.message : 'خطأ غير متوقع';
          task.completedAt = Date.now();
          task.updatedAt = Date.now();
        }
      }
    } finally {
      this.isProcessingLocal = false;
    }
  }
}
