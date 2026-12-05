import 'dotenv/config';
import crypto from 'crypto';
import express from 'express';
import fs from 'fs';
import JSZip from 'jszip';
import multer from 'multer';
import path from 'path';
import { fileURLToPath } from 'url';
import { AnalysisQueueManager } from './server/analysisQueue.ts';
import {
  createFolderOnDriveServer,
  deleteOnDriveServer,
  downloadDriveFileToCache,
  DriveServerError,
  getDriveBlobCachePath,
  isValidDriveId,
  renameOrMoveOnDriveServer,
  uploadFileToDrive,
  walkDriveRepository,
} from './server/driveSync.ts';
import {
  type AiFileRecordInput,
  isGenericSummary,
  LocalAiKnowledgeEngine,
  normalizeArabicForSearch,
} from './server/localAi.ts';
import { extractPdfPagesWithOcr, extractTextFromImageFile, isImageExtensionOrMime } from './server/localOcr.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.PORT) || 3000;

const WORKSPACE_DIR = path.resolve(__dirname, 'storage');
const BLOBS_DIR = path.join(WORKSPACE_DIR, 'blobs');
const LIBRARY_DIR = path.join(WORKSPACE_DIR, 'library');
const AI_DB_FILE = path.join(WORKSPACE_DIR, 'ai_knowledge_db.json');
const TMP_UPLOADS_DIR = path.join(WORKSPACE_DIR, 'tmp-uploads');

interface SyncedFileRecord extends AiFileRecordInput {
  driveFileId: string;
  folderId: string;
  md5Checksum?: string;
  driveModifiedTime?: string;
  namingStatus: 'renamed_after_review' | 'kept_original_name';
  aiSummary?: string;
  extractedTitle?: string;
  searchableExcerpt?: string;
  keyIdeas?: string[];
  keywords?: string[];
  folderComparison?: string;
  pageCount?: number;
  pagesRead?: number;
  analysisStatus: 'queued' | 'downloading' | 'analyzing' | 'completed' | 'failed';
  analysisProgress: number;
  analysisStage?: string;
  analysisEngine: 'local' | 'github_actions';
  addedAt: string;
  batchId: string;
  contentHash?: string;
}

const localAiEngine = new LocalAiKnowledgeEngine({
  dbPath: AI_DB_FILE,
  blobsDir: BLOBS_DIR,
  libraryDir: LIBRARY_DIR,
});

// Active Drive-backed workspace registry (empty on boot until Firestore/Drive syncs)
const syncedFilesMap = new Map<string, SyncedFileRecord>();
let syncedFolderNames: string[] = [];
let activeSyncedRepoId: string | null = null;

const analysisQueue = new AnalysisQueueManager({
  blobsDir: BLOBS_DIR,
  localAiEngine,
  getAllFiles: () => Array.from(syncedFilesMap.values()),
  onTaskCompleted: (task) => {
    const existing = syncedFilesMap.get(task.fileId);
    if (existing && task.result) {
      syncedFilesMap.set(task.fileId, {
        ...existing,
        summary: task.result.summary,
        aiSummary: task.result.aiSummary,
        extractedTitle: task.result.extractedTitle,
        searchableExcerpt: task.result.searchableExcerpt,
        keyIdeas: task.result.keyIdeas,
        keywords: task.result.keywords,
        folderComparison: task.result.folderComparison,
        pageCount: task.result.pageCount,
        pagesRead: task.result.pagesRead,
        sizeBytes:
          task.result.sizeBytes && task.result.sizeBytes > 0
            ? task.result.sizeBytes
            : existing.sizeBytes,
        analysisStatus: 'completed',
        analysisProgress: 100,
        analysisStage: 'تم الفهم والتلخيص والحفظ بنجاح ✓',
        analysisEngine: task.engine,
      });
    }
  },
});

let lastRunsRefreshAt = 0;

function extractBearerToken(req: express.Request): string | undefined {
  const authHeader = req.headers.authorization;
  if (!authHeader || typeof authHeader !== 'string') return undefined;
  const match = authHeader.match(/^Bearer\s+(.+)$/i);
  const token = match?.[1]?.trim();
  return token || undefined;
}

function getSafeAppBaseUrl(req: express.Request): string {
  const envUrl = process.env.PUBLIC_APP_URL?.trim();
  if (envUrl && /^https?:\/\/[a-zA-Z0-9.-]+(:\d+)?(\/.*)?$/.test(envUrl)) {
    return envUrl.replace(/\/$/, '');
  }
  const protoHeader = (req.headers['x-forwarded-proto'] as string) || req.protocol || 'https';
  const proto = protoHeader.split(',')[0].trim() === 'http' ? 'http' : 'https';
  const rawHost = ((req.headers['x-forwarded-host'] as string) || req.headers.host || '').split(',')[0].trim();
  if (rawHost && /^[a-zA-Z0-9.-]+(:\d+)?$/.test(rawHost)) {
    return `${proto}://${rawHost}`;
  }
  return '';
}

function sanitizeFileName(name: string): string {
  return name
    .replace(/[\\/:*?"<>|\x00-\x1f]/g, '-')
    .replace(/\s+/g, ' ')
    .trim();
}

function splitExtension(fileName: string): { stem: string; ext: string } {
  const trimmed = fileName.trim();
  const lastDot = trimmed.lastIndexOf('.');
  if (lastDot === -1) return { stem: trimmed, ext: '' };
  if (lastDot === 0) return { stem: '', ext: trimmed.slice(1).toLowerCase() };
  return {
    stem: trimmed.slice(0, lastDot),
    ext: trimmed.slice(lastDot + 1).toLowerCase(),
  };
}

function ensureExtension(suggestedName: string, extension: string): string {
  const cleaned = sanitizeFileName(suggestedName);
  if (!extension) return cleaned || 'ملف_منظم';
  const cleanExt = extension.replace(/^\./, '').toLowerCase();
  if (!cleanExt) return cleaned || 'ملف_منظم';
  if (cleaned.toLowerCase().endsWith(`.${cleanExt}`)) return cleaned;
  return `${cleaned || 'ملف_منظم'}.${cleanExt}`;
}

function isMeaninglessFileName(fileName: string): boolean {
  const { stem } = splitExtension(fileName);
  const trimmed = stem.trim();
  if (!trimmed) return true;

  const withoutCopyMarkers = trimmed
    .replace(/\(\s*\d+\s*\)/g, '')
    .replace(/\[\s*\d+\s*\]/g, '')
    .replace(
      /\b(copy|new|untitled|document|doc|file|scan|img|image|photo|pic|screenshot|whatsapp|telegram|pdf|draft|final|test|v\d+)\b/gi,
      ''
    )
    .replace(/(بدون اسم|نسخة|ملف جديد|ملف|صورة|مستند|لقطة شاشة)/g, '')
    .replace(/[\s_\-.~=+*&^%$#@!?,،؛:()[\]{}0-9٠-٩]+/g, '')
    .trim();

  return withoutCopyMarkers.length < 3;
}

function deduplicateTargetFileName(
  desiredName: string,
  folderName: string,
  existingFiles: Array<{ id: string; folderName: string; finalName: string }>,
  excludeId?: string
): string {
  const siblings = new Set(
    existingFiles
      .filter((f) => f.folderName === folderName && f.id !== excludeId)
      .map((f) => f.finalName.toLowerCase())
  );

  if (!siblings.has(desiredName.toLowerCase())) {
    return desiredName;
  }

  const { stem, ext } = splitExtension(desiredName);
  let counter = 2;
  while (counter < 1000) {
    const candidate = ext ? `${stem} (${counter}).${ext}` : `${stem} (${counter})`;
    if (!siblings.has(candidate.toLowerCase())) {
      return candidate;
    }
    counter += 1;
  }
  return desiredName;
}

function makeContentDisposition(
  filename: string,
  disposition: 'attachment' | 'inline' = 'attachment'
): string {
  const safeAscii = filename.replace(/[^\x20-\x7E]/g, '_').replace(/["\\]/g, '_') || 'download';
  const encodedUtf8 = encodeURIComponent(filename).replace(
    /['()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`
  );
  return `${disposition}; filename="${safeAscii}"; filename*=UTF-8''${encodedUtf8}`;
}

function inferMimeType(fileName: string, providedMime: string): string {
  const { ext } = splitExtension(fileName);
  if (ext === 'pdf') return 'application/pdf';
  if (ext === 'png') return 'image/png';
  if (ext === 'jpg' || ext === 'jpeg') return 'image/jpeg';
  if (ext === 'webp') return 'image/webp';
  if (ext === 'gif') return 'image/gif';
  if (ext === 'svg') return 'image/svg+xml';
  if (ext === 'mp4') return 'video/mp4';
  if (ext === 'webm') return 'video/webm';
  if (ext === 'mov') return 'video/quicktime';
  if (ext === 'mp3') return 'audio/mpeg';
  if (ext === 'wav') return 'audio/wav';
  if (ext === 'ogg') return 'audio/ogg';
  if (ext === 'm4a') return 'audio/mp4';
  if (ext === 'txt') return 'text/plain';
  if (ext === 'md') return 'text/markdown';
  if (ext === 'csv') return 'text/csv';
  if (ext === 'json') return 'application/json';
  if (ext === 'html' || ext === 'htm') return 'text/html';
  if (ext === 'docx') return 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
  if (ext === 'pptx') return 'application/vnd.openxmlformats-officedocument.presentationml.presentation';
  if (ext === 'xlsx') return 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
  return providedMime || 'application/octet-stream';
}

function isTextReadableMime(mime: string, ext: string): boolean {
  return (
    mime.startsWith('text/') ||
    mime === 'application/json' ||
    mime === 'application/xml' ||
    ['txt', 'md', 'csv', 'json', 'html', 'htm', 'xml', 'yaml', 'yml'].includes(ext)
  );
}

async function extractOfficeXmlText(buffer: Buffer): Promise<string | null> {
  try {
    const zip = await JSZip.loadAsync(buffer);
    const xmlTargets = Object.keys(zip.files)
      .filter(
        (name) =>
          !zip.files[name].dir &&
          (name === 'word/document.xml' ||
            name.startsWith('ppt/slides/slide') ||
            name === 'xl/sharedStrings.xml' ||
            name.endsWith('.txt') ||
            name.endsWith('.xml'))
      )
      .sort()
      .slice(0, 40);

    if (xmlTargets.length === 0) return null;

    const chunks: string[] = [];
    for (const target of xmlTargets) {
      const content = await zip.files[target].async('string');
      const stripped = content
        .replace(/<[^>]+>/g, ' ')
        .replace(/&amp;/g, '&')
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&quot;/g, '"')
        .replace(/\s+/g, ' ')
        .trim();
      if (stripped) chunks.push(stripped);
    }
    const combined = chunks.join('\n').trim();
    return combined.length > 0 ? combined.slice(0, 120000) : null;
  } catch {
    return null;
  }
}

function normalizeArabicText(input: string): string {
  return input
    .toLowerCase()
    .replace(/[\u064B-\u065F\u0670]/g, '')
    .replace(/[أإآ]/g, 'ا')
    .replace(/ى/g, 'ي')
    .replace(/ة/g, 'ه')
    .replace(/\s+/g, ' ')
    .trim();
}

async function extractPdfTextLocally(params: {
  filePath: string;
  sizeBytes: number;
}): Promise<{ text: string; title: string; pageCount: number }> {
  let loadingTask: { promise: Promise<any>; destroy: () => Promise<void> } | null = null;
  let doc: any = null;
  let fd: number | null = null;
  try {
    const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
    const totalSize = fs.statSync(params.filePath).size;
    if (totalSize <= 10 * 1024 * 1024) {
      const rawBuf = fs.readFileSync(params.filePath);
      loadingTask = pdfjs.getDocument({
        data: new Uint8Array(rawBuf),
        verbosity: 0,
        disableFontFace: true,
        useSystemFonts: true,
      });
    } else {
      fd = fs.openSync(params.filePath, 'r');
      const activeFd = fd;
      class FsRangeTransport extends pdfjs.PDFDataRangeTransport {
        requestDataRange(begin: number, end: number): void {
          const clampedEnd = Math.min(end, totalSize);
          const len = Math.max(0, clampedEnd - begin);
          const chunk = Buffer.allocUnsafe(len);
          if (len > 0) fs.readSync(activeFd, chunk, 0, len, begin);
          this.onDataRange(begin, new Uint8Array(chunk));
        }
      }
      loadingTask = pdfjs.getDocument({
        range: new FsRangeTransport(totalSize, null),
        rangeChunkSize: 65536,
        disableAutoFetch: true,
        disableStream: true,
        verbosity: 0,
        disableFontFace: true,
        useSystemFonts: true,
      });
    }

    doc = await loadingTask.promise;
    const meta = await doc.getMetadata().catch(() => null);
    const rawTitle = typeof meta?.info?.Title === 'string' ? meta.info.Title.trim() : '';
    const maxPages = Math.min(doc.numPages || 0, 10);
    const pageTexts: string[] = [];
    let totalLen = 0;

    for (let p = 1; p <= maxPages; p++) {
      const page = await doc.getPage(p);
      const tc = await page.getTextContent();
      const pageText = (tc.items as Array<{ str?: string }>)
        .map((item) => item.str || '')
        .join(' ')
        .replace(/\s+/g, ' ')
        .trim();
      if (pageText) {
        pageTexts.push(pageText);
        totalLen += pageText.length;
      }
      if (totalLen >= 100000) break;
    }

    return {
      text: pageTexts.join('\n').slice(0, 120000),
      title: rawTitle,
      pageCount: doc.numPages || 0,
    };
  } catch {
    return { text: '', title: '', pageCount: 0 };
  } finally {
    if (doc && typeof doc.cleanup === 'function') await doc.cleanup().catch(() => {});
    if (loadingTask && typeof loadingTask.destroy === 'function') {
      await loadingTask.destroy().catch(() => {});
    }
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore
      }
    }
  }
}

function pickBestDescriptiveTitle(
  pdfTitle: string,
  extractedText: string,
  fallbackFolder: string,
  ext: string
): string {
  const genericTitles =
    /^(untitled|document|presentation|microsoft word|powerpoint|slide|sheet|pdf|scan|img|\d+)$/i;
  if (pdfTitle && pdfTitle.length >= 4 && !genericTitles.test(pdfTitle.trim())) {
    const cleanedTitle = sanitizeFileName(pdfTitle).slice(0, 80).trim();
    if (cleanedTitle.length >= 4) return ensureExtension(cleanedTitle, ext);
  }

  if (extractedText) {
    const lines = extractedText
      .split(/[\r\n]+|[.!؟؛]/)
      .map((l) => l.replace(/\s+/g, ' ').trim())
      .filter((l) => {
        if (l.length < 6) return false;
        const lettersOnly = l.replace(/[\d\s\-_.,:;()[\]{}/\\]+/g, '');
        return lettersOnly.length >= 5;
      });
    if (lines.length > 0) {
      const cleaned = sanitizeFileName(lines[0]);
      let candidate = cleaned;
      if (candidate.length > 70) {
        const sliced = candidate.slice(0, 70);
        const lastSpace = sliced.lastIndexOf(' ');
        candidate = (lastSpace >= 20 ? sliced.slice(0, lastSpace) : sliced).trim();
      }
      if (candidate.length >= 4) return ensureExtension(candidate, ext);
    }
  }

  const labelByExt: Record<string, string> = {
    pdf: 'مستند',
    docx: 'مستند',
    pptx: 'عرض',
    xlsx: 'جدول',
    png: 'صورة',
    jpg: 'صورة',
    jpeg: 'صورة',
    mp4: 'فيديو',
    mp3: 'صوت',
  };
  return ensureExtension(`${labelByExt[ext] || 'ملف'} - ${fallbackFolder}`, ext);
}

const FOLDER_KEYWORD_RULES: Array<{ folderHints: string[]; keywords: string[] }> = [
  {
    folderHints: ['ألعاب', 'الألعاب'],
    keywords: ['ألعاب', 'لعبة', 'تفاعلية', 'مسابقة', 'ألغاز', 'بازل', 'ترفيهي'],
  },
  {
    folderHints: ['قيم', 'القيم'],
    keywords: ['القيم', 'قيمة', 'أخلاق', 'مكارم', 'أمانة', 'صدق', 'احترام', 'إحسان', 'سلوكي'],
  },
  {
    folderHints: ['متون', 'المتون'],
    keywords: ['متن', 'متون', 'منظومة', 'تحفة الأطفال', 'الجزرية', 'الأربعون النووية'],
  },
  {
    folderHints: ['إيمان', 'الإيماني', 'عقيدة'],
    keywords: ['إيماني', 'إيمان', 'عقيدة', 'توحيد', 'أركان الإيمان', 'أذكار', 'فقه', 'سيرة'],
  },
  {
    folderHints: ['قرآن', 'قرءان', 'القرءاني', 'القرآني'],
    keywords: ['قرآن', 'قرءان', 'سورة', 'تجويد', 'تلاوة', 'تحفيظ', 'حفظ القرآن', 'تفسير', 'حلقات'],
  },
  {
    folderHints: ['قراءة'],
    keywords: ['قراءة', 'هجاء', 'تهجي', 'نور البيان', 'التبيان', 'الحروف الهجائية', 'مخارج'],
  },
  {
    folderHints: ['كتابة'],
    keywords: ['كتابة', 'خط', 'نسخ', 'إملاء', 'مسك القلم', 'كراسة', 'تلوين الحروف'],
  },
  {
    folderHints: ['قصص', 'القصصي'],
    keywords: ['قصص', 'قصة', 'حكاية', 'سرد', 'قصص الأنبياء'],
  },
  {
    folderHints: ['تربو', 'التربوي'],
    keywords: ['تربوي', 'تربية', 'دليل المعلم', 'نمو الطفل', 'روضة', 'اختبار قبول', 'تقييم'],
  },
  {
    folderHints: ['إدارة', 'حوكمة', 'تشغيل'],
    keywords: ['إدارة', 'حوكمة', 'تشغيل', 'لائحة', 'مالية', 'ميزانية', 'خطة عمل', 'هيكل'],
  },
];

async function analyzeUploadedFileQuickly(params: {
  originalName: string;
  mimeType: string;
  ext: string;
  filePath: string;
  sizeBytes: number;
  folders: Array<{ driveFolderId: string; name: string }>;
  existingFiles: SyncedFileRecord[];
  chosenFolderName?: string;
}): Promise<{
  suggestedName: string;
  targetFolderName: string;
  targetFolderId: string;
  summary: string;
  classificationReason: string;
  duplicateOf?: SyncedFileRecord;
  duplicateReason?: string;
  extractedText: string;
  pageCount: number;
  pagesRead: number;
  ocrUsed: boolean;
  ocrConfidence: number;
}> {
  const { originalName, mimeType, ext, filePath, sizeBytes, folders, existingFiles, chosenFolderName } =
    params;

  let extractedText = '';
  let pdfTitle = '';
  let pageCount = 0;
  let pagesRead = 0;
  let ocrUsed = false;
  let ocrConfidence = 0;

  if (isTextReadableMime(mimeType, ext)) {
    const fd = fs.openSync(filePath, 'r');
    try {
      const len = Math.min(sizeBytes, 250 * 1024);
      const buf = Buffer.allocUnsafe(len);
      const bytesRead = fs.readSync(fd, buf, 0, len, 0);
      extractedText = buf.subarray(0, bytesRead).toString('utf8').slice(0, 120000);
      pageCount = 1;
      pagesRead = 1;
    } finally {
      fs.closeSync(fd);
    }
  } else if (isImageExtensionOrMime(mimeType, ext)) {
    const ocr = await extractTextFromImageFile({ filePath });
    extractedText = ocr.text;
    pageCount = 1;
    pagesRead = 1;
    ocrUsed = true;
    ocrConfidence = ocr.confidence;
  } else if (['docx', 'pptx', 'xlsx'].includes(ext) && sizeBytes <= 50 * 1024 * 1024) {
    extractedText = (await extractOfficeXmlText(fs.readFileSync(filePath))) || '';
    pageCount = 1;
    pagesRead = 1;
  } else if (mimeType === 'application/pdf' || ext === 'pdf') {
    const pdfData = await extractPdfTextLocally({ filePath, sizeBytes });
    extractedText = pdfData.text;
    pdfTitle = pdfData.title;
    pageCount = pdfData.pageCount;
    pagesRead = Math.min(pageCount, 25);

    const letters = (extractedText.match(/[\p{L}]/gu) || []).length;
    if (letters < 180) {
      const ocr = await extractPdfPagesWithOcr({ filePath, maxOcrPages: 3 });
      if (ocr.text.trim().length > 0) {
        extractedText = extractedText.trim()
          ? `${ocr.text}\n${extractedText}`.slice(0, 120000)
          : ocr.text;
      }
      pageCount = pageCount || ocr.totalPages;
      pagesRead = Math.max(pagesRead, ocr.pagesOcred);
      ocrUsed = true;
      ocrConfidence = ocr.confidence;
    }
  }

  // Content duplicate detection
  const normContent = normalizeArabicText(extractedText);
  if (normContent.length >= 150) {
    const contentHash = crypto.createHash('sha256').update(normContent).digest('hex');
    const match = existingFiles.find((f) => f.contentHash === contentHash);
    if (match) {
      return {
        suggestedName: originalName,
        targetFolderName: match.folderName,
        targetFolderId: match.folderId,
        summary: 'محتوى نصي مطابق لملف موجود مسبقاً.',
        classificationReason: 'تم اكتشاف تطابق كامل في النص المستخرج مع ملف موجود.',
        duplicateOf: match,
        duplicateReason: `تطابق المحتوى النصي الكامل مع الملف الموجود «${match.finalName}» في مجلد «${match.folderName}»، لذا تم منعه منعاً للتكرار.`,
        extractedText,
        pageCount,
        pagesRead,
        ocrUsed,
        ocrConfidence,
      };
    }
  }

  // Choose target folder from existing Drive folders
  let targetFolder = folders[0] || { driveFolderId: '', name: 'ملفات درايف' };
  let matchedKeywords: string[] = [];

  if (chosenFolderName) {
    const exactFolder = folders.find(
      (f) => f.name.trim().toLowerCase() === chosenFolderName.trim().toLowerCase()
    );
    targetFolder = exactFolder || { driveFolderId: '', name: chosenFolderName.trim() };
  } else if (folders.length > 0) {
    const corpus = normalizeArabicText(`${originalName} ${pdfTitle} ${extractedText}`);
    let bestScore = 0;
    for (const folder of folders) {
      let score = 0;
      const hits: string[] = [];
      const customTokens = folder.name
        .split(/[\s()_\-/]+/)
        .map((t) => normalizeArabicText(t))
        .filter((t) => t.length >= 3 && t !== 'المنهج' && t !== 'التعليمي');

      const matchingRule = FOLDER_KEYWORD_RULES.find((r) =>
        r.folderHints.some((hint) => folder.name.includes(hint))
      );
      const candidates = [...customTokens, ...(matchingRule ? matchingRule.keywords : [])];
      for (const kw of candidates) {
        const normKw = normalizeArabicText(kw);
        if (!normKw) continue;
        const occ = corpus.split(normKw).length - 1;
        if (occ > 0) {
          score += Math.min(occ, 5);
          hits.push(kw);
        }
      }
      if (score > bestScore) {
        bestScore = score;
        targetFolder = folder;
        matchedKeywords = hits.slice(0, 4);
      }
    }
  }

  const meaningless = isMeaninglessFileName(originalName);
  const cleanSource = extractedText.replace(/\[صفحة \d+\]\s*/g, '').trim();
  const suggestedName = meaningless
    ? pickBestDescriptiveTitle(pdfTitle, cleanSource, targetFolder.name, ext)
    : ensureExtension(originalName, ext);

  let summary = `جاري الفهم والتلخيص العميق للملف «${suggestedName.replace(/\.[^.]+$/, '')}»...`;
  if (cleanSource.length > 40) {
    summary = `ملف بعنوان «${suggestedName.replace(/\.[^.]+$/, '')}» في مجلد «${targetFolder.name}» — ${cleanSource.replace(/\s+/g, ' ').slice(0, 240)}...`;
  }

  const classificationReason = chosenFolderName
    ? `تم رفع الملف مباشرة إلى مجلد «${targetFolder.name}» على Google Drive.`
    : matchedKeywords.length > 0
      ? `صُنّف تلقائياً إلى مجلد «${targetFolder.name}» لتطابق: ${matchedKeywords.join('، ')}.`
      : `صُنّف تلقائياً إلى مجلد «${targetFolder.name}» وحُفظ على Google Drive.`;

  return {
    suggestedName,
    targetFolderName: targetFolder.name,
    targetFolderId: targetFolder.driveFolderId,
    summary,
    classificationReason,
    extractedText,
    pageCount,
    pagesRead,
    ocrUsed,
    ocrConfidence,
  };
}

function cleanStaleUploadDirs() {
  if (!fs.existsSync(TMP_UPLOADS_DIR)) return;
  const twoHoursAgo = Date.now() - 2 * 60 * 60 * 1000;
  for (const entry of fs.readdirSync(TMP_UPLOADS_DIR, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const dir = path.join(TMP_UPLOADS_DIR, entry.name);
    try {
      if (fs.statSync(dir).mtimeMs < twoHoursAgo) {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    } catch {
      // ignore
    }
  }
}

function serveFileWithRange(
  req: express.Request,
  res: express.Response,
  filePath: string,
  contentType: string,
  dispositionHeader: string
): void {
  const stat = fs.statSync(filePath);
  const total = stat.size;
  res.setHeader('Accept-Ranges', 'bytes');
  res.setHeader('Content-Type', contentType);
  res.setHeader('Content-Disposition', dispositionHeader);
  res.setHeader('Cache-Control', 'private, max-age=300');

  const rangeHeader = req.headers.range;
  if (rangeHeader && total > 0) {
    const match = rangeHeader.match(/bytes=(\d*)-(\d*)/);
    if (match) {
      const start = match[1] ? parseInt(match[1], 10) : 0;
      const end = match[2] ? Math.min(total - 1, parseInt(match[2], 10)) : total - 1;
      if (Number.isFinite(start) && Number.isFinite(end) && start >= 0 && start <= end && start < total) {
        res.status(206);
        res.setHeader('Content-Range', `bytes ${start}-${end}/${total}`);
        res.setHeader('Content-Length', String(end - start + 1));
        fs.createReadStream(filePath, { start, end }).pipe(res);
        return;
      }
      res.status(416).setHeader('Content-Range', `bytes */${total}`).end();
      return;
    }
  }

  res.setHeader('Content-Length', String(total));
  fs.createReadStream(filePath).pipe(res);
}

async function startServer() {
  fs.mkdirSync(WORKSPACE_DIR, { recursive: true });
  fs.mkdirSync(BLOBS_DIR, { recursive: true });
  cleanStaleUploadDirs();

  const app = express();
  app.use(express.json({ limit: '25mb' }));

  const chunkUpload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: 16 * 1024 * 1024, files: 1 },
  });

  app.get('/api/health', (_req, res) => {
    res.json({ ok: true });
  });

  // ==========================================================
  // Google Drive 2-Way Sync Endpoint
  // ==========================================================
  app.post('/api/drive/sync', async (req, res) => {
    try {
      const accessToken = extractBearerToken(req);
      const rootFolderId =
        typeof req.body?.rootFolderId === 'string' ? req.body.rootFolderId.trim() : '';
      const previousChangeToken =
        typeof req.body?.previousChangeToken === 'string'
          ? req.body.previousChangeToken.trim()
          : '';
      const preferGitHubActions = req.body?.preferGitHubActions !== false;
      const isPublicRepo = req.body?.isPublicRepo === true;
      const skipAutoAnalysis = req.body?.skipAutoAnalysis === true;

      if (!isValidDriveId(rootFolderId)) {
        res.status(400).json({ error: 'معرف مجلد Google Drive غير صالح.' });
        return;
      }
      if (!accessToken && !isPublicRepo) {
        res.status(401).json({ error: 'يرجى تسجيل الدخول بحساب Google لمنح صلاحية مزامنة Drive.' });
        return;
      }

      const existingInput: SyncedFileRecord[] = Array.isArray(req.body?.existingFiles)
        ? req.body.existingFiles
        : [];
      const tombstonesInput: Array<{ driveFileId?: string }> = Array.isArray(req.body?.tombstones)
        ? req.body.tombstones
        : [];
      const tombstoneIds = new Set(
        tombstonesInput.map((t) => String(t.driveFileId || '')).filter(Boolean)
      );

      const walk = await walkDriveRepository({
        accessToken,
        rootFolderId,
        previousChangeToken,
        isPublicRepo,
      });

      const existingByDriveId = new Map<string, SyncedFileRecord>();
      for (const ef of existingInput) {
        const key = ef.driveFileId || ef.id;
        if (key) existingByDriveId.set(key, ef);
      }

      const removedDriveSet = new Set(walk.removedDriveIds);
      const remoteDriveIds = new Set<string>();
      const upsertedFiles: SyncedFileRecord[] = [];
      const renamedFiles: Array<{
        id: string;
        driveFileId: string;
        finalName: string;
        originalName: string;
        folderId: string;
        folderName: string;
        mimeType: string;
        sizeBytes: number;
        summary: string;
        classificationReason: string;
      }> = [];
      const filesToAnalyze: Array<{
        fileId: string;
        driveFileId: string;
        fileName: string;
        folderName: string;
        mimeType: string;
        sizeBytes: number;
        sha256: string;
      }> = [];

      const now = new Date().toISOString();

      for (const rf of walk.files) {
        // Respect permanent deletion tombstones (never bring deleted files back)
        if (tombstoneIds.has(rf.driveFileId) || removedDriveSet.has(rf.driveFileId)) {
          continue;
        }
        remoteDriveIds.add(rf.driveFileId);
        const existing = existingByDriveId.get(rf.driveFileId);

        let cachedDiskSize = 0;
        if (rf.sizeBytes === 0) {
          try {
            const cachePath = getDriveBlobCachePath(BLOBS_DIR, rf.driveFileId);
            if (fs.existsSync(cachePath)) {
              cachedDiskSize = fs.statSync(cachePath).size;
            }
          } catch {
            // ignore
          }
        }

        if (existing) {
          const resolvedSizeBytes = rf.sizeBytes || existing.sizeBytes || cachedDiskSize || 0;
          const isCorruptedIdName =
            existing.finalName === rf.driveFileId || existing.originalName === rf.driveFileId;
          const nameChanged =
            isCorruptedIdName ||
            (rf.name !== existing.finalName && rf.name !== existing.originalName);
          const folderChanged =
            rf.folderId !== existing.folderId || rf.folderName !== existing.folderName;
          const mimeChanged = Boolean(rf.mimeType && rf.mimeType !== existing.mimeType);
          const sizeChanged = resolvedSizeBytes > 0 && resolvedSizeBytes !== existing.sizeBytes;
          const originalChanged = rf.name !== existing.originalName;
          const contentChanged = Boolean(
            rf.md5Checksum && existing.md5Checksum && rf.md5Checksum !== existing.md5Checksum
          );

          const nextFinalName = nameChanged ? rf.name : existing.finalName;
          const diskKnowledge = localAiEngine.getFileKnowledge(existing.id);
          const hasDiskKnowledge = Boolean(
            diskKnowledge &&
              !diskKnowledge.needsDeepScan &&
              diskKnowledge.aiSummary &&
              !isGenericSummary(diskKnowledge.aiSummary) &&
              diskKnowledge.extractedTitle !== rf.driveFileId
          );
          const hasCompleteKnowledge =
            !contentChanged &&
            ((existing.analysisStatus === 'completed' &&
              Boolean(existing.aiSummary) &&
              !isGenericSummary(existing.aiSummary) &&
              existing.extractedTitle !== rf.driveFileId) ||
              hasDiskKnowledge);

          const resolvedAiSummary =
            existing.aiSummary && !isGenericSummary(existing.aiSummary)
              ? existing.aiSummary
              : hasDiskKnowledge
                ? diskKnowledge!.aiSummary
                : existing.aiSummary;

          const summaryHasStaleId =
            !existing.summary ||
            existing.summary.includes(rf.driveFileId) ||
            (rf.folderId ? existing.summary.includes(rf.folderId) : false);
          const reasonHasStaleId =
            !existing.classificationReason ||
            (rf.folderId ? existing.classificationReason.includes(rf.folderId) : false) ||
            (folderChanged && existing.classificationReason.startsWith('مستورد تلقائياً من مجلد'));

          const nextSummary = summaryHasStaleId
            ? hasCompleteKnowledge && resolvedAiSummary
              ? resolvedAiSummary
              : `تمت مزامنة «${nextFinalName}» من Google Drive وجارٍ قراءته وتلخيصه...`
            : existing.summary;
          const nextClassificationReason = reasonHasStaleId
            ? `مستورد تلقائياً من مجلد «${rf.folderName}» في Google Drive.`
            : existing.classificationReason;

          if (
            nameChanged ||
            folderChanged ||
            mimeChanged ||
            sizeChanged ||
            originalChanged ||
            summaryHasStaleId ||
            reasonHasStaleId
          ) {
            renamedFiles.push({
              id: existing.id,
              driveFileId: rf.driveFileId,
              finalName: nextFinalName,
              originalName: rf.name,
              folderId: rf.folderId,
              folderName: rf.folderName,
              mimeType: rf.mimeType || existing.mimeType,
              sizeBytes: resolvedSizeBytes,
              summary: nextSummary,
              classificationReason: nextClassificationReason,
            });
          }

          const updatedRec: SyncedFileRecord = {
            ...existing,
            driveFileId: rf.driveFileId,
            originalName: rf.name,
            finalName: nextFinalName,
            folderId: rf.folderId,
            folderName: rf.folderName,
            mimeType: rf.mimeType || existing.mimeType,
            sizeBytes: resolvedSizeBytes,
            md5Checksum: rf.md5Checksum || existing.md5Checksum,
            driveModifiedTime: rf.modifiedTime,
            summary: nextSummary,
            classificationReason: nextClassificationReason,
            aiSummary: resolvedAiSummary,
            extractedTitle:
              existing.extractedTitle && existing.extractedTitle !== rf.driveFileId
                ? existing.extractedTitle
                : diskKnowledge?.extractedTitle || existing.extractedTitle,
            keyIdeas:
              existing.keyIdeas && existing.keyIdeas.length > 0
                ? existing.keyIdeas
                : diskKnowledge?.keyIdeas,
            keywords:
              existing.keywords && existing.keywords.length > 0
                ? existing.keywords
                : diskKnowledge?.keywords,
            pageCount: existing.pageCount || diskKnowledge?.pageCount || 0,
            pagesRead: existing.pagesRead || diskKnowledge?.pagesRead || 0,
            analysisStatus: hasCompleteKnowledge ? 'completed' : 'queued',
            analysisProgress: hasCompleteKnowledge ? 100 : 5,
          };

          syncedFilesMap.set(updatedRec.id, updatedRec);

          if (nameChanged || folderChanged || isCorruptedIdName) {
            localAiEngine.updateFileMetadataOnly(
              updatedRec.id,
              updatedRec.finalName,
              updatedRec.folderName,
              Array.from(syncedFilesMap.values())
            );
          }

          if (contentChanged) {
            // Content actually changed on Drive -> refresh cache & re-analyze
            try {
              const cachePath = getDriveBlobCachePath(BLOBS_DIR, rf.driveFileId);
              if (fs.existsSync(cachePath)) fs.unlinkSync(cachePath);
            } catch {
              // ignore
            }
            upsertedFiles.push(updatedRec);
            filesToAnalyze.push({
              fileId: updatedRec.id,
              driveFileId: rf.driveFileId,
              fileName: updatedRec.finalName,
              folderName: updatedRec.folderName,
              mimeType: updatedRec.mimeType,
              sizeBytes: updatedRec.sizeBytes,
              sha256: updatedRec.sha256 || rf.driveFileId,
            });
          } else if (!hasCompleteKnowledge) {
            filesToAnalyze.push({
              fileId: updatedRec.id,
              driveFileId: rf.driveFileId,
              fileName: updatedRec.finalName,
              folderName: updatedRec.folderName,
              mimeType: updatedRec.mimeType,
              sizeBytes: updatedRec.sizeBytes,
              sha256: updatedRec.sha256 || rf.driveFileId,
            });
          }
        } else {
          // Brand new file discovered on Google Drive
          const newRec: SyncedFileRecord = {
            id: rf.driveFileId,
            driveFileId: rf.driveFileId,
            originalName: rf.name,
            finalName: rf.name,
            folderId: rf.folderId,
            folderName: rf.folderName,
            sizeBytes: rf.sizeBytes || cachedDiskSize || 0,
            mimeType: rf.mimeType,
            sha256: rf.md5Checksum || rf.driveFileId,
            md5Checksum: rf.md5Checksum,
            driveModifiedTime: rf.modifiedTime,
            namingStatus: 'kept_original_name',
            summary: `تمت مزامنة «${rf.name}» من Google Drive وجارٍ قراءته وتلخيصه...`,
            classificationReason: `مستورد تلقائياً من مجلد «${rf.folderName}» في Google Drive.`,
            analysisStatus: 'queued',
            analysisProgress: 5,
            analysisStage: 'في قائمة القراءة والتلخيص...',
            analysisEngine: 'local',
            addedAt: now,
            batchId: 'drive-sync',
          };
          syncedFilesMap.set(newRec.id, newRec);
          upsertedFiles.push(newRec);
          filesToAnalyze.push({
            fileId: newRec.id,
            driveFileId: rf.driveFileId,
            fileName: newRec.finalName,
            folderName: newRec.folderName,
            mimeType: newRec.mimeType,
            sizeBytes: newRec.sizeBytes,
            sha256: newRec.sha256,
          });
        }
      }

      // Detect files deleted remotely on Google Drive
      const deletedFileIds: string[] = [];
      const deletedDriveFileIds: string[] = [];
      for (const ef of existingInput) {
        const dId = ef.driveFileId || ef.id;
        if (!remoteDriveIds.has(dId) || removedDriveSet.has(dId)) {
          deletedFileIds.push(ef.id);
          deletedDriveFileIds.push(dId);
          syncedFilesMap.delete(ef.id);
          analysisQueue.removeTask(ef.id);
          try {
            const cachePath = getDriveBlobCachePath(BLOBS_DIR, dId);
            if (fs.existsSync(cachePath)) fs.unlinkSync(cachePath);
          } catch {
            // ignore
          }
          localAiEngine.removeFileKnowledge(ef.id, Array.from(syncedFilesMap.values()));
        }
      }

      syncedFolderNames = walk.folders.map((f) => f.name);
      localAiEngine.syncInMemoryIndex(Array.from(syncedFilesMap.values()));

      const appBaseUrl = getSafeAppBaseUrl(req);
      const enqueueResult = skipAutoAnalysis
        ? { engine: 'local' as const, queuedCount: 0, dispatchedBatches: 0 }
        : await analysisQueue.enqueueFiles({
            files: filesToAnalyze,
            accessToken,
            preferGitHubActions,
            appBaseUrl,
          });

      res.json({
        repository: {
          driveFolderId: walk.rootFolder.id,
          driveFolderName: walk.rootFolder.name,
          driveFolderUrl: walk.rootFolder.webViewLink || '',
          driveChangeToken: walk.nextChangeToken,
          lastSyncedAt: now,
        },
        folders: walk.folders.map((f) => ({
          id: f.driveFolderId,
          driveFolderId: f.driveFolderId,
          name: f.name,
          parentDriveId: f.parentDriveId,
        })),
        upsertedFiles,
        renamedFiles,
        deletedFileIds,
        deletedDriveFileIds,
        queuedForAnalysis: enqueueResult.queuedCount,
        analysisEngine: enqueueResult.engine,
      });
    } catch (err) {
      console.error('Error in /api/drive/sync:', err);
      const message = err instanceof Error ? err.message : 'تعذر المزامنة مع Google Drive.';
      const status = err instanceof DriveServerError ? err.status : 500;
      const activationUrl = err instanceof DriveServerError ? err.activationUrl : undefined;
      res.status(status).json({ error: message, activationUrl });
    }
  });

  // Create folder directly on Google Drive
  app.post('/api/drive/folders', async (req, res) => {
    try {
      const accessToken = extractBearerToken(req);
      if (!accessToken) {
        res.status(401).json({ error: 'يرجى تسجيل الدخول بحساب Google أولاً.' });
        return;
      }
      const name = typeof req.body?.name === 'string' ? sanitizeFileName(req.body.name) : '';
      const parentFolderId =
        typeof req.body?.parentFolderId === 'string' ? req.body.parentFolderId.trim() : '';
      if (!name || !isValidDriveId(parentFolderId)) {
        res.status(400).json({ error: 'اسم المجلد أو معرف المجلد الأب غير صالح.' });
        return;
      }
      const created = await createFolderOnDriveServer({
        accessToken,
        name,
        parentFolderId,
      });
      res.json({
        id: created.driveFolderId,
        driveFolderId: created.driveFolderId,
        name: created.name,
        parentDriveId: created.parentDriveId,
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'تعذر إنشاء المجلد في Google Drive.';
      res.status(500).json({ error: message });
    }
  });

  // Lightweight rename or folder move on Google Drive (NO re-analysis!)
  app.patch('/api/drive/files/:driveFileId', async (req, res) => {
    try {
      const accessToken = extractBearerToken(req);
      const { driveFileId } = req.params;
      if (!accessToken) {
        res.status(401).json({ error: 'يرجى تسجيل الدخول بحساب Google لتعديل الملف.' });
        return;
      }
      if (!isValidDriveId(driveFileId)) {
        res.status(400).json({ error: 'معرف الملف غير صالح.' });
        return;
      }

      const rawNewName = typeof req.body?.newName === 'string' ? req.body.newName.trim() : '';
      const newName = rawNewName ? sanitizeFileName(rawNewName) : undefined;
      const addParentId =
        typeof req.body?.addParentId === 'string' ? req.body.addParentId.trim() : undefined;
      const removeParentId =
        typeof req.body?.removeParentId === 'string' ? req.body.removeParentId.trim() : undefined;
      const nextFolderName =
        typeof req.body?.nextFolderName === 'string' ? req.body.nextFolderName.trim() : undefined;
      const fileId = typeof req.body?.fileId === 'string' ? req.body.fileId : driveFileId;

      await renameOrMoveOnDriveServer({
        accessToken,
        driveFileId,
        newName,
        addParentId,
        removeParentId,
      });

      const existing = syncedFilesMap.get(fileId) || syncedFilesMap.get(driveFileId);
      if (existing) {
        if (newName) {
          const { ext } = splitExtension(existing.finalName);
          existing.finalName = ensureExtension(newName, ext);
        }
        if (addParentId) existing.folderId = addParentId;
        if (nextFolderName) existing.folderName = nextFolderName;
        localAiEngine.updateFileMetadataOnly(
          existing.id,
          existing.finalName,
          existing.folderName,
          Array.from(syncedFilesMap.values())
        );
      }

      res.json({
        ok: true,
        finalName: existing?.finalName || newName || '',
        folderName: existing?.folderName || nextFolderName || '',
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'تعذر تعديل الملف على Google Drive.';
      res.status(500).json({ error: message });
    }
  });

  // Permanent delete on Google Drive + local cache + AI knowledge DB
  app.delete('/api/drive/files/:driveFileId', async (req, res) => {
    try {
      const accessToken = extractBearerToken(req);
      const { driveFileId } = req.params;
      if (!accessToken) {
        res.status(401).json({ error: 'يرجى تسجيل الدخول بحساب Google لحذف الملف نهائياً.' });
        return;
      }
      if (!isValidDriveId(driveFileId)) {
        res.status(400).json({ error: 'معرف الملف غير صالح.' });
        return;
      }

      await deleteOnDriveServer({ accessToken, driveFileId });

      const fileId = typeof req.query.fileId === 'string' ? req.query.fileId : driveFileId;
      syncedFilesMap.delete(fileId);
      syncedFilesMap.delete(driveFileId);
      analysisQueue.removeTask(fileId);
      analysisQueue.removeTask(driveFileId);
      try {
        const cachePath = getDriveBlobCachePath(BLOBS_DIR, driveFileId);
        if (fs.existsSync(cachePath)) fs.unlinkSync(cachePath);
      } catch {
        // ignore
      }
      localAiEngine.removeFileKnowledge(fileId, Array.from(syncedFilesMap.values()));

      res.json({ ok: true });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'تعذر حذف الملف من Google Drive.';
      res.status(500).json({ error: message });
    }
  });

  // ==========================================================
  // Chunked File Upload directly to Google Drive
  // ==========================================================
  app.post('/api/uploads/init', (req, res) => {
    const fileName = typeof req.body?.fileName === 'string' ? req.body.fileName : 'file';
    const totalSize = Number(req.body?.totalSize);
    const totalChunks = Number(req.body?.totalChunks);

    if (!Number.isFinite(totalChunks) || totalChunks < 1 || totalChunks > 2000) {
      res.status(400).json({ error: 'عدد أجزاء الملف غير صالح للرفع.' });
      return;
    }
    if (!Number.isFinite(totalSize) || totalSize < 0 || totalSize > 500 * 1024 * 1024) {
      res.status(400).json({ error: 'حجم الملف يتجاوز الحد المسموح به (500 MB).' });
      return;
    }

    const uploadId = crypto.randomUUID();
    const uploadDir = path.join(TMP_UPLOADS_DIR, uploadId);
    fs.mkdirSync(uploadDir, { recursive: true });
    fs.writeFileSync(
      path.join(uploadDir, 'meta.json'),
      JSON.stringify({ fileName, totalSize, totalChunks, createdAt: Date.now() }),
      'utf8'
    );
    res.json({ uploadId });
  });

  app.post('/api/uploads/chunk', chunkUpload.single('chunk'), (req, res) => {
    const uploadId = typeof req.body?.uploadId === 'string' ? req.body.uploadId : '';
    const chunkIndex = Number(req.body?.chunkIndex);
    if (!/^[a-zA-Z0-9_-]+$/.test(uploadId)) {
      res.status(400).json({ error: 'معرف جلسة الرفع غير صالح.' });
      return;
    }

    const uploadDir = path.join(TMP_UPLOADS_DIR, uploadId);
    const metaPath = path.join(uploadDir, 'meta.json');
    if (!fs.existsSync(metaPath)) {
      res.status(404).json({ error: 'انتهت جلسة الرفع، يرجى إعادة المحاولة.' });
      return;
    }
    const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8')) as { totalChunks: number };
    if (!Number.isInteger(chunkIndex) || chunkIndex < 0 || chunkIndex >= meta.totalChunks) {
      res.status(400).json({ error: 'رقم جزء الملف غير صالح.' });
      return;
    }
    if (!req.file?.buffer) {
      res.status(400).json({ error: 'بيانات جزء الملف مفقودة.' });
      return;
    }

    const chunkPath = path.join(uploadDir, `chunk_${String(chunkIndex).padStart(6, '0')}`);
    fs.writeFileSync(chunkPath, req.file.buffer);
    res.json({ ok: true, chunkIndex });
  });

  app.post('/api/drive/upload-complete', async (req, res) => {
    const accessToken = extractBearerToken(req);
    if (!accessToken) {
      res.status(401).json({ error: 'يرجى تسجيل الدخول بحساب Google لرفع الملفات إلى Drive.' });
      return;
    }

    const uploadId = typeof req.body?.uploadId === 'string' ? req.body.uploadId : '';
    const rootFolderId =
      typeof req.body?.rootFolderId === 'string' ? req.body.rootFolderId.trim() : '';
    if (!/^[a-zA-Z0-9_-]+$/.test(uploadId) || !isValidDriveId(rootFolderId)) {
      res.status(400).json({ error: 'بيانات الرفع أو معرف المجلد غير صالحة.' });
      return;
    }

    const uploadDir = path.join(TMP_UPLOADS_DIR, uploadId);
    const metaPath = path.join(uploadDir, 'meta.json');
    if (!fs.existsSync(metaPath)) {
      res.status(404).json({ error: 'تعذر العثور على بيانات الملف المرفوع.' });
      return;
    }

    try {
      const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8')) as {
        fileName: string;
        totalSize: number;
        totalChunks: number;
      };
      const originalName =
        typeof req.body?.originalName === 'string' && req.body.originalName.trim()
          ? req.body.originalName.trim()
          : meta.fileName;
      const providedMimeType =
        typeof req.body?.mimeType === 'string' ? req.body.mimeType : 'application/octet-stream';
      const rawChosenFolder =
        typeof req.body?.targetFolder === 'string' ? req.body.targetFolder.trim() : '';
      const chosenFolderName =
        rawChosenFolder && rawChosenFolder !== 'AUTO' ? rawChosenFolder : undefined;
      const knownFolders: Array<{ driveFolderId: string; name: string }> = Array.isArray(
        req.body?.knownFolders
      )
        ? req.body.knownFolders
        : [];
      const existingFiles: SyncedFileRecord[] = Array.isArray(req.body?.existingFiles)
        ? req.body.existingFiles
        : Array.from(syncedFilesMap.values());
      const preferGitHubActions = req.body?.preferGitHubActions !== false;

      const assembledPath = path.join(uploadDir, 'assembled.bin');
      const sha256Hasher = crypto.createHash('sha256');
      const md5Hasher = crypto.createHash('md5');
      let assembledSize = 0;

      const outFd = fs.openSync(assembledPath, 'w');
      try {
        for (let idx = 0; idx < meta.totalChunks; idx++) {
          const chunkPath = path.join(uploadDir, `chunk_${String(idx).padStart(6, '0')}`);
          if (!fs.existsSync(chunkPath)) {
            res.status(400).json({ error: `الجزء رقم ${idx + 1} من الملف مفقود.` });
            return;
          }
          const chunkBuf = fs.readFileSync(chunkPath);
          fs.writeSync(outFd, chunkBuf);
          sha256Hasher.update(chunkBuf);
          md5Hasher.update(chunkBuf);
          assembledSize += chunkBuf.length;
          fs.unlinkSync(chunkPath);
        }
      } finally {
        fs.closeSync(outFd);
      }

      const sha256 = sha256Hasher.digest('hex');
      const md5Hex = md5Hasher.digest('hex');
      const now = new Date().toISOString();

      // Exact SHA-256 / MD5 duplicate check
      const exactDup = existingFiles.find(
        (f) =>
          (f.sha256 && f.sha256 === sha256) ||
          (f.md5Checksum && f.md5Checksum.toLowerCase() === md5Hex.toLowerCase())
      );
      if (exactDup) {
        const reason = `تطابق كامل في البصمة الرقمية مع الملف الموجود «${exactDup.finalName}» في مجلد «${exactDup.folderName}»، لذا تم منعه من الرفع منعاً للتكرار.`;
        const duplicate = {
          id: `dup-${Date.now()}`,
          originalName,
          sizeBytes: assembledSize,
          sha256,
          matchedFileId: exactDup.id,
          matchedFileName: exactDup.finalName,
          matchedFolderName: exactDup.folderName,
          duplicateType: 'exact_hash' as const,
          reason,
          detectedAt: now,
          batchId: 'drive-upload',
        };
        res.json({
          duplicate,
          item: {
            originalName,
            status: 'deleted_duplicate',
            finalName: null,
            folderName: null,
            matchedDuplicateName: exactDup.finalName,
            summary: 'ملف مطابق تماماً لملف موجود مسبقاً.',
            reason,
            fileId: null,
            sizeBytes: assembledSize,
          },
        });
        return;
      }

      const { ext } = splitExtension(originalName);
      const mimeType = inferMimeType(originalName, providedMimeType);

      const quick = await analyzeUploadedFileQuickly({
        originalName,
        mimeType,
        ext,
        filePath: assembledPath,
        sizeBytes: assembledSize,
        folders: knownFolders,
        existingFiles,
        chosenFolderName,
      });

      if (quick.duplicateOf) {
        const dupMatch = quick.duplicateOf;
        const reason = quick.duplicateReason || 'تطابق المحتوى النصي مع ملف موجود.';
        res.json({
          duplicate: {
            id: `dup-${Date.now()}`,
            originalName,
            sizeBytes: assembledSize,
            sha256,
            matchedFileId: dupMatch.id,
            matchedFileName: dupMatch.finalName,
            matchedFolderName: dupMatch.folderName,
            duplicateType: 'content_duplicate' as const,
            reason,
            detectedAt: now,
            batchId: 'drive-upload',
          },
          item: {
            originalName,
            status: 'deleted_duplicate',
            finalName: null,
            folderName: null,
            matchedDuplicateName: dupMatch.finalName,
            summary: quick.summary,
            reason,
            fileId: null,
            sizeBytes: assembledSize,
          },
        });
        return;
      }

      const meaningless = isMeaninglessFileName(originalName);
      const finalName = deduplicateTargetFileName(
        ensureExtension(quick.suggestedName, ext),
        quick.targetFolderName,
        existingFiles
      );

      let targetFolderId = quick.targetFolderId;
      let createdFolder: { id: string; driveFolderId: string; name: string; parentDriveId: string } | undefined;

      if (!targetFolderId || !isValidDriveId(targetFolderId)) {
        if (quick.targetFolderName && quick.targetFolderName !== 'ملفات درايف') {
          const cf = await createFolderOnDriveServer({
            accessToken,
            name: quick.targetFolderName,
            parentFolderId: rootFolderId,
          });
          targetFolderId = cf.driveFolderId;
          createdFolder = { id: cf.driveFolderId, ...cf };
        } else {
          targetFolderId = rootFolderId;
        }
      }

      const uploaded = await uploadFileToDrive({
        accessToken,
        fileName: finalName,
        mimeType,
        parentFolderId: targetFolderId,
        filePath: assembledPath,
      });

      // Cache locally by both driveFileId and sha256 so preview and AI work immediately
      fs.mkdirSync(BLOBS_DIR, { recursive: true });
      fs.copyFileSync(assembledPath, getDriveBlobCachePath(BLOBS_DIR, uploaded.id));
      const shaBlobPath = path.join(BLOBS_DIR, sha256);
      if (!fs.existsSync(shaBlobPath)) {
        fs.copyFileSync(assembledPath, shaBlobPath);
      }

      const newFile: SyncedFileRecord = {
        id: uploaded.id,
        driveFileId: uploaded.id,
        originalName,
        finalName: uploaded.name || finalName,
        folderId: targetFolderId,
        folderName: quick.targetFolderName,
        sizeBytes: uploaded.sizeBytes || assembledSize,
        mimeType,
        sha256,
        md5Checksum: uploaded.md5Checksum || md5Hex,
        driveModifiedTime: uploaded.modifiedTime,
        namingStatus: meaningless ? 'renamed_after_review' : 'kept_original_name',
        summary: quick.summary,
        classificationReason: quick.classificationReason,
        pageCount: quick.pageCount,
        pagesRead: quick.pagesRead,
        analysisStatus: 'queued',
        analysisProgress: 12,
        analysisStage: 'تم الرفع إلى Google Drive، جاري الفهم العميق والتلخيص...',
        analysisEngine: analysisQueue.isGitHubConfigured() && preferGitHubActions ? 'github_actions' : 'local',
        addedAt: now,
        batchId: 'drive-upload',
      };

      syncedFilesMap.set(newFile.id, newFile);
      localAiEngine.syncInMemoryIndex(Array.from(syncedFilesMap.values()));

      // Immediately enqueue deep 50-page + OCR / GitHub Actions analysis with live notification
      const appBaseUrl = getSafeAppBaseUrl(req);
      await analysisQueue.enqueueFiles({
        files: [
          {
            fileId: newFile.id,
            driveFileId: newFile.driveFileId,
            fileName: newFile.finalName,
            folderName: newFile.folderName,
            mimeType: newFile.mimeType,
            sizeBytes: newFile.sizeBytes,
            sha256: newFile.sha256,
          },
        ],
        accessToken,
        preferGitHubActions,
        appBaseUrl,
      });

      res.json({
        file: newFile,
        createdFolder,
        item: {
          originalName,
          status: newFile.namingStatus,
          finalName: newFile.finalName,
          folderName: newFile.folderName,
          matchedDuplicateName: null,
          summary: newFile.summary,
          reason: newFile.classificationReason,
          fileId: newFile.id,
          sizeBytes: newFile.sizeBytes,
        },
      });
    } catch (error) {
      console.error('Error in /api/drive/upload-complete:', error);
      const message = error instanceof Error ? error.message : 'تعذر رفع الملف إلى Google Drive.';
      res.status(500).json({ error: message });
    } finally {
      fs.rmSync(uploadDir, { recursive: true, force: true });
    }
  });

  // ==========================================================
  // File Preview, Streaming (HTTP Range 206), Download & ZIP
  // ==========================================================
  app.get('/api/drive/preview/:driveFileId', async (req, res) => {
    try {
      const { driveFileId } = req.params;
      if (!isValidDriveId(driveFileId)) {
        res.status(400).json({ error: 'معرف الملف غير صالح.' });
        return;
      }
      const accessToken = extractBearerToken(req);
      const mimeType = typeof req.query.mimeType === 'string' ? req.query.mimeType : '';
      const fileName = typeof req.query.name === 'string' ? req.query.name : 'preview';

      const cachedPath = await downloadDriveFileToCache({
        driveFileId,
        mimeType,
        blobsDir: BLOBS_DIR,
        accessToken,
      });
      if (!cachedPath || !fs.existsSync(cachedPath)) {
        res.status(404).json({ error: 'تعذر جلب الملف من Google Drive للمعاينة.' });
        return;
      }

      const effectiveMime = inferMimeType(fileName, mimeType);
      const contentType = effectiveMime.startsWith('text/')
        ? `${effectiveMime}; charset=utf-8`
        : effectiveMime;

      serveFileWithRange(req, res, cachedPath, contentType, makeContentDisposition(fileName, 'inline'));
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'تعذر معاينة الملف.';
      res.status(500).json({ error: msg });
    }
  });

  app.get('/api/drive/download/:driveFileId', async (req, res) => {
    try {
      const { driveFileId } = req.params;
      if (!isValidDriveId(driveFileId)) {
        res.status(400).json({ error: 'معرف الملف غير صالح.' });
        return;
      }
      const accessToken = extractBearerToken(req);
      const mimeType = typeof req.query.mimeType === 'string' ? req.query.mimeType : '';
      const fileName = typeof req.query.name === 'string' ? req.query.name : 'download';

      const cachedPath = await downloadDriveFileToCache({
        driveFileId,
        mimeType,
        blobsDir: BLOBS_DIR,
        accessToken,
      });
      if (!cachedPath || !fs.existsSync(cachedPath)) {
        res.status(404).json({ error: 'تعذر تنزيل الملف من Google Drive.' });
        return;
      }

      const contentType = inferMimeType(fileName, mimeType);
      res.setHeader('Content-Type', contentType);
      res.setHeader('Content-Disposition', makeContentDisposition(fileName, 'attachment'));
      res.sendFile(cachedPath);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'تعذر تنزيل الملف.';
      res.status(500).json({ error: msg });
    }
  });

  app.get('/api/drive/preview-text/:driveFileId', async (req, res) => {
    try {
      const { driveFileId } = req.params;
      if (!isValidDriveId(driveFileId)) {
        res.status(400).json({ error: 'معرف الملف غير صالح.' });
        return;
      }
      const accessToken = extractBearerToken(req);
      const mimeType = typeof req.query.mimeType === 'string' ? req.query.mimeType : '';
      const fileName = typeof req.query.name === 'string' ? req.query.name : 'file';

      const cachedPath = await downloadDriveFileToCache({
        driveFileId,
        mimeType,
        blobsDir: BLOBS_DIR,
        accessToken,
      });
      if (!cachedPath || !fs.existsSync(cachedPath)) {
        res.status(404).json({ error: 'تعذر العثور على محتوى الملف للمعاينة.' });
        return;
      }

      const buffer = fs.readFileSync(cachedPath);
      const { ext } = splitExtension(fileName);
      if (isTextReadableMime(mimeType, ext)) {
        const rawText = buffer.toString('utf8');
        res.json({ text: rawText.slice(0, 200000), truncated: rawText.length > 200000 });
        return;
      }
      if (['docx', 'pptx', 'xlsx'].includes(ext)) {
        const extracted = await extractOfficeXmlText(buffer);
        if (extracted) {
          res.json({ text: extracted, truncated: false });
          return;
        }
      }
      res.status(415).json({ error: 'هذا التنسيق لا يدعم المعاينة النصية المباشرة.' });
    } catch {
      res.status(500).json({ error: 'تعذر قراءة محتوى الملف للمعاينة.' });
    }
  });

  app.post('/api/drive/zip', async (req, res) => {
    try {
      const accessToken = extractBearerToken(req);
      const files: Array<{
        driveFileId: string;
        finalName: string;
        folderName: string;
        mimeType: string;
      }> = Array.isArray(req.body?.files) ? req.body.files : [];
      const archiveName =
        typeof req.body?.archiveName === 'string' && req.body.archiveName.trim()
          ? sanitizeFileName(req.body.archiveName)
          : 'archive';

      if (files.length === 0) {
        res.status(400).json({ error: 'لا توجد ملفات لضغطها.' });
        return;
      }

      const zip = new JSZip();
      for (const f of files.slice(0, 200)) {
        if (!isValidDriveId(f.driveFileId)) continue;
        const cached = await downloadDriveFileToCache({
          driveFileId: f.driveFileId,
          mimeType: f.mimeType || '',
          blobsDir: BLOBS_DIR,
          accessToken,
        });
        if (cached && fs.existsSync(cached)) {
          const entryPath = f.folderName ? `${sanitizeFileName(f.folderName)}/${sanitizeFileName(f.finalName)}` : sanitizeFileName(f.finalName);
          zip.file(entryPath, fs.readFileSync(cached));
        }
      }

      const zipBuf = await zip.generateAsync({
        type: 'nodebuffer',
        compression: 'DEFLATE',
        compressionOptions: { level: 6 },
      });

      res.setHeader('Content-Type', 'application/zip');
      res.setHeader('Content-Disposition', makeContentDisposition(`${archiveName}.zip`, 'attachment'));
      res.send(zipBuf);
    } catch {
      res.status(500).json({ error: 'تعذر إنشاء الأرشيف المضغوط.' });
    }
  });

  // ==========================================================
  // Live Analysis Queue, AI Knowledge & GitHub Actions Endpoints
  // ==========================================================
  app.get('/api/analysis/status', async (_req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const allFiles = Array.from(syncedFilesMap.values());
    const baseStatus = localAiEngine.getStatus(allFiles);
    const activeTasks = analysisQueue.getTasksSnapshot();
    const queuedRemaining = analysisQueue.getQueuedRemainingCount();

    if (analysisQueue.isGitHubConfigured() && Date.now() - lastRunsRefreshAt > 10000) {
      lastRunsRefreshAt = Date.now();
      await analysisQueue.refreshGitHubRuns().catch(() => []);
    }

    const ghInfo = analysisQueue.getGitHubPublicInfo();
    res.json({
      ...baseStatus,
      isScanning:
        baseStatus.isScanning ||
        analysisQueue.hasPendingOrActiveWork() ||
        activeTasks.some(
          (t) => t.status === 'queued' || t.status === 'downloading' || t.status === 'analyzing'
        ),
      queuedRemaining,
      activeTasks,
      githubConfigured: ghInfo.configured,
      githubBatchSize: ghInfo.batchSize,
      activeWorkflowRuns: ghInfo.activeRuns,
    });
  });

  app.post('/api/analysis/enqueue', async (req, res) => {
    try {
      const accessToken = extractBearerToken(req);
      const preferGitHubActions = req.body?.preferGitHubActions !== false;
      const force = req.body?.force === true;
      const files: Array<{
        fileId: string;
        driveFileId: string;
        fileName: string;
        folderName: string;
        mimeType: string;
        sizeBytes: number;
        sha256: string;
      }> = Array.isArray(req.body?.files) ? req.body.files : [];

      const pendingFiles: typeof files = [];

      for (const f of files) {
        const diskKnowledge = localAiEngine.getFileKnowledge(f.fileId);
        const hasCompletedDisk = Boolean(
          diskKnowledge &&
            !diskKnowledge.needsDeepScan &&
            diskKnowledge.aiSummary &&
            !isGenericSummary(diskKnowledge.aiSummary) &&
            diskKnowledge.extractedTitle !== f.driveFileId
        );

        if (!syncedFilesMap.has(f.fileId)) {
          syncedFilesMap.set(f.fileId, {
            id: f.fileId,
            driveFileId: f.driveFileId,
            originalName: f.fileName,
            finalName: f.fileName,
            folderId: '',
            folderName: f.folderName,
            sizeBytes: f.sizeBytes,
            mimeType: f.mimeType,
            sha256: f.sha256 || f.driveFileId,
            namingStatus: 'kept_original_name',
            summary: hasCompletedDisk ? diskKnowledge!.aiSummary : '',
            classificationReason: '',
            aiSummary: hasCompletedDisk ? diskKnowledge!.aiSummary : undefined,
            extractedTitle: hasCompletedDisk ? diskKnowledge!.extractedTitle : undefined,
            keyIdeas: hasCompletedDisk ? diskKnowledge!.keyIdeas : undefined,
            keywords: hasCompletedDisk ? diskKnowledge!.keywords : undefined,
            pageCount: hasCompletedDisk ? diskKnowledge!.pageCount : 0,
            pagesRead: hasCompletedDisk ? diskKnowledge!.pagesRead : 0,
            analysisStatus: hasCompletedDisk && !force ? 'completed' : 'queued',
            analysisProgress: hasCompletedDisk && !force ? 100 : 5,
            analysisEngine: 'local',
            addedAt: new Date().toISOString(),
            batchId: 'enqueue',
          });
        }

        if (force || !hasCompletedDisk) {
          pendingFiles.push(f);
        }
      }

      const appBaseUrl = getSafeAppBaseUrl(req);
      const result = await analysisQueue.enqueueFiles({
        files: pendingFiles,
        accessToken,
        preferGitHubActions,
        appBaseUrl,
      });

      const ghInfo = analysisQueue.getGitHubPublicInfo();
      const activeTasks = analysisQueue.getTasksSnapshot();
      const queuedRemaining = analysisQueue.getQueuedRemainingCount();
      res.json({
        ...result,
        status: {
          ...localAiEngine.getStatus(Array.from(syncedFilesMap.values())),
          isScanning:
            analysisQueue.hasPendingOrActiveWork() ||
            activeTasks.some(
              (t) => t.status === 'queued' || t.status === 'downloading' || t.status === 'analyzing'
            ),
          queuedRemaining,
          activeTasks,
          githubConfigured: ghInfo.configured,
          githubBatchSize: ghInfo.batchSize,
          activeWorkflowRuns: ghInfo.activeRuns,
        },
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'تعذر جدولة قراءة الملفات.';
      res.status(500).json({ error: msg });
    }
  });

  app.post('/api/analysis/stop', async (_req, res) => {
    try {
      const stopResult = await analysisQueue.stopAllProcesses();

      for (const [id, rec] of syncedFilesMap.entries()) {
        if (rec.analysisStatus === 'downloading' || rec.analysisStatus === 'analyzing') {
          syncedFilesMap.set(id, {
            ...rec,
            analysisStatus: 'queued',
            analysisProgress: 0,
            analysisStage: 'متوقف — جاهز للبدء من جديد',
          });
        }
      }

      const ghInfo = analysisQueue.getGitHubPublicInfo();
      res.json({
        ok: true,
        ...stopResult,
        status: {
          ...localAiEngine.getStatus(Array.from(syncedFilesMap.values())),
          isScanning: false,
          queuedRemaining: 0,
          activeTasks: [],
          githubConfigured: ghInfo.configured,
          githubBatchSize: ghInfo.batchSize,
          activeWorkflowRuns: ghInfo.activeRuns,
        },
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'تعذر إيقاف العمليات الجارية.';
      res.status(500).json({ error: msg });
    }
  });

  app.post('/api/ai/sync-records', (req, res) => {
    try {
      const repoId = typeof req.body?.repoId === 'string' ? req.body.repoId : null;
      const explicitClear = req.body?.explicitClear === true;
      const entries = Array.isArray(req.body?.entries) ? req.body.entries : [];

      if (explicitClear || (repoId && activeSyncedRepoId && repoId !== activeSyncedRepoId)) {
        syncedFilesMap.clear();
        syncedFolderNames = [];
      }
      if (repoId) activeSyncedRepoId = repoId;

      if (entries.length > 0) {
        const incomingIds = new Set<string>();
        const folderSet = new Set<string>(syncedFolderNames);
        for (const entry of entries) {
          const f = entry?.file;
          if (!f || !f.id) continue;
          incomingIds.add(f.id);
          syncedFilesMap.set(f.id, f);
          if (f.folderName) folderSet.add(f.folderName);
        }
        for (const existingId of Array.from(syncedFilesMap.keys())) {
          if (!incomingIds.has(existingId)) {
            syncedFilesMap.delete(existingId);
          }
        }
        syncedFolderNames = Array.from(folderSet);
        localAiEngine.syncFromExternalKnowledge(entries);
      }

      const ghInfo = analysisQueue.getGitHubPublicInfo();
      const activeTasks = analysisQueue.getTasksSnapshot();
      res.json({
        ...localAiEngine.getStatus(Array.from(syncedFilesMap.values())),
        isScanning:
          analysisQueue.hasPendingOrActiveWork() ||
          activeTasks.some(
            (t) => t.status === 'queued' || t.status === 'downloading' || t.status === 'analyzing'
          ),
        queuedRemaining: analysisQueue.getQueuedRemainingCount(),
        activeTasks,
        githubConfigured: ghInfo.configured,
        githubBatchSize: ghInfo.batchSize,
        activeWorkflowRuns: ghInfo.activeRuns,
      });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'تعذر مزامنة قاعدة المعرفة.' });
    }
  });

  app.post('/api/ai/ask', (req, res) => {
    const queryText = typeof req.body?.query === 'string' ? req.body.query : '';
    const folderFilter =
      typeof req.body?.folderFilter === 'string' ? req.body.folderFilter : undefined;
    const limit =
      typeof req.body?.limit === 'number' && Number.isFinite(req.body.limit)
        ? Math.min(20, Math.max(1, req.body.limit))
        : 8;

    const filesList = Array.from(syncedFilesMap.values());
    const foldersList = Array.from(
      new Set([...syncedFolderNames, ...filesList.map((f) => f.folderName).filter(Boolean)])
    );

    const result = localAiEngine.query({
      query: queryText,
      files: filesList,
      folders: foldersList,
      folderFilter,
      limit,
    });
    res.json(result);
  });

  app.get('/api/ai/knowledge/:fileId', (req, res) => {
    const knowledge = localAiEngine.getFileKnowledge(req.params.fileId);
    if (!knowledge) {
      res.status(404).json({ error: 'لا توجد بيانات تحليلية لهذا الملف بعد.' });
      return;
    }
    res.json(knowledge);
  });

  // GitHub Actions Configuration & Worker Endpoints
  app.get('/api/github/config', (_req, res) => {
    res.json(analysisQueue.getGitHubPublicInfo());
  });

  app.post('/api/github/config', (req, res) => {
    const callerToken = extractBearerToken(req);
    if (!callerToken) {
      res.status(401).json({ error: 'يرجى تسجيل الدخول بحساب Google أولاً لتعديل إعدادات GitHub Actions.' });
      return;
    }
    const owner = typeof req.body?.owner === 'string' ? req.body.owner.trim() : '';
    const repo = typeof req.body?.repo === 'string' ? req.body.repo.trim() : '';
    const workflow = typeof req.body?.workflow === 'string' ? req.body.workflow.trim() : '';
    const token = typeof req.body?.token === 'string' ? req.body.token.trim() : '';
    const publicAppUrl =
      typeof req.body?.publicAppUrl === 'string' ? req.body.publicAppUrl.trim() : '';

    if (publicAppUrl && !/^https?:\/\/[a-zA-Z0-9.-]+(:\d+)?(\/.*)?$/.test(publicAppUrl)) {
      res.status(400).json({ error: 'رابط التطبيق العام غير صالح.' });
      return;
    }

    analysisQueue.configureGitHub({
      owner: owner || undefined,
      repo: repo || undefined,
      workflow: workflow || undefined,
      token: token || undefined,
      publicAppUrl: publicAppUrl || undefined,
    });

    res.json(analysisQueue.getGitHubPublicInfo());
  });

  app.get('/api/github/runs', async (_req, res) => {
    const runs = await analysisQueue.refreshGitHubRuns();
    res.json({ runs });
  });

  app.get('/api/worker/file/:driveFileId', async (req, res) => {
    const { driveFileId } = req.params;
    const token = typeof req.query.token === 'string' ? req.query.token : '';
    if (!isValidDriveId(driveFileId) || !analysisQueue.verifyWorkerToken(token, driveFileId)) {
      res.status(403).json({ error: 'Unauthorized worker ticket.' });
      return;
    }

    const mimeType = typeof req.query.mime === 'string' ? req.query.mime : '';
    const cached = await downloadDriveFileToCache({
      driveFileId,
      mimeType,
      blobsDir: BLOBS_DIR,
    });
    if (!cached || !fs.existsSync(cached)) {
      res.status(404).json({ error: 'Cached file unavailable.' });
      return;
    }
    res.sendFile(cached);
  });

  app.post('/api/github/progress', (req, res) => {
    const token = extractBearerToken(req) || '';
    if (!analysisQueue.verifyWorkerToken(token, 'github-actions-callback')) {
      res.status(403).json({ error: 'Invalid callback token.' });
      return;
    }
    const fileId = typeof req.body?.fileId === 'string' ? req.body.fileId : '';
    if (!fileId) {
      res.status(400).json({ error: 'Missing fileId.' });
      return;
    }
    analysisQueue.handleWorkerProgress({
      fileId,
      progress: typeof req.body?.progress === 'number' ? req.body.progress : undefined,
      stage: typeof req.body?.stage === 'string' ? req.body.stage : undefined,
      pagesRead: typeof req.body?.pagesRead === 'number' ? req.body.pagesRead : undefined,
      totalPages: typeof req.body?.totalPages === 'number' ? req.body.totalPages : undefined,
    });
    res.json({ ok: true });
  });

  app.post('/api/github/callback', (req, res) => {
    const token = extractBearerToken(req) || '';
    if (!analysisQueue.verifyWorkerToken(token, 'github-actions-callback')) {
      res.status(403).json({ error: 'Invalid callback token.' });
      return;
    }
    const fileId = typeof req.body?.fileId === 'string' ? req.body.fileId : '';
    if (!fileId) {
      res.status(400).json({ error: 'Missing fileId.' });
      return;
    }
    analysisQueue.handleWorkerCompletion({
      fileId,
      driveFileId: typeof req.body?.driveFileId === 'string' ? req.body.driveFileId : undefined,
      summary: String(req.body?.summary || ''),
      aiSummary: String(req.body?.aiSummary || req.body?.summary || ''),
      extractedTitle: String(req.body?.extractedTitle || ''),
      keyIdeas: Array.isArray(req.body?.keyIdeas) ? req.body.keyIdeas.map(String) : [],
      keywords: Array.isArray(req.body?.keywords) ? req.body.keywords.map(String) : [],
      searchableExcerpt: String(req.body?.searchableExcerpt || ''),
      pageCount: Number(req.body?.pageCount) || 1,
      pagesRead: Number(req.body?.pagesRead) || 1,
      ocrUsed: Boolean(req.body?.ocrUsed),
    });
    res.json({ ok: true });
  });

  app.use(
    (
      err: unknown,
      req: express.Request,
      res: express.Response,
      next: express.NextFunction
    ) => {
      if (!req.path.startsWith('/api/')) {
        next(err);
        return;
      }
      if (err instanceof multer.MulterError) {
        if (err.code === 'LIMIT_FILE_SIZE') {
          res.status(413).json({ error: 'حجم الملف يتجاوز الحد المسموح به للطلب الواحد.' });
          return;
        }
        res.status(400).json({ error: `تعذر استقبال الملف المرفوع (${err.message}).` });
        return;
      }
      const message = err instanceof Error ? err.message : 'حدث خطأ غير متوقع في الخادم.';
      res.status(500).json({ error: message });
    }
  );

  if (process.env.NODE_ENV !== 'production') {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true, allowedHosts: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.resolve(__dirname, 'dist');
    app.use(express.static(distPath));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`Server running on http://0.0.0.0:${PORT}`);
  });
}

startServer().catch((err) => {
  console.error('Failed to start server:', err);
  process.exit(1);
});
