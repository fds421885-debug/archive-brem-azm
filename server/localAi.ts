import fs from 'fs';
import JSZip from 'jszip';
import path from 'path';
import { ensureBlobHydrated } from './lfsHydrate.ts';

export interface AiFileRecordInput {
  id: string;
  originalName: string;
  finalName: string;
  folderName: string;
  sizeBytes: number;
  mimeType: string;
  sha256: string;
  summary: string;
  classificationReason: string;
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
  searchableExcerpt: string;
  analyzedAt: string;
  needsDeepScan: boolean;
}

export interface AiKnowledgeDbFile {
  version: number;
  lastScanAt: string | null;
  records: Record<string, AiFileKnowledge>;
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

const MAX_PDF_PAGES = 50;
const MAX_EXCERPT_CHARS = 18000;
const DB_VERSION = 1;

const ARABIC_STOPWORDS = new Set<string>([
  'في', 'من', 'على', 'الى', 'عن', 'مع', 'بين', 'عند', 'لدى', 'منذ', 'حتى', 'خلال', 'عبر',
  'ان', 'أن', 'إن', 'كان', 'كانت', 'يكون', 'تكون', 'هذا', 'هذه', 'ذلك', 'تلك', 'هؤلاء',
  'التي', 'الذي', 'الذين', 'اللاتي', 'اللواتي', 'ما', 'ماذا', 'كيف', 'متى', 'اين', 'أين',
  'هل', 'لم', 'لن', 'لا', 'نعم', 'كل', 'بعض', 'جميع', 'اي', 'أي', 'او', 'أو', 'و', 'ثم',
  'ف', 'ب', 'ل', 'ك', 'هو', 'هي', 'هم', 'هن', 'نحن', 'انا', 'أنت', 'انت', 'بها', 'به',
  'فيه', 'فيها', 'منه', 'منها', 'عنه', 'عنها', 'له', 'لها', 'لهم', 'عليه', 'عليها',
  'قد', 'لقد', 'فقد', 'كما', 'مثل', 'نحو', 'حول', 'ضد', 'تحت', 'فوق', 'امام', 'خلف',
  'بعد', 'قبل', 'اول', 'أول', 'ثاني', 'غير', 'سوى', 'فقط', 'جدا', 'جداً', 'اكثر', 'أكثر',
  // Conversational search fillers (Egyptian & MSA)
  'عايز', 'عاوز', 'ابغى', 'ابي', 'اريد', 'أريد', 'محتاج', 'هات', 'جيب', 'اعطني', 'أعطني',
  'وريني', 'ابحث', 'دور', 'طلع', 'فتش', 'شوف', 'ملف', 'الملف', 'كتاب', 'الكتاب', 'مجلد',
  'المجلد', 'بتاع', 'بتاعه', 'اللي', 'يلي', 'بيتكلم', 'يتكلم', 'بيشرح', 'يشرح', 'بيحكي',
  'فكرة', 'فكره', 'موضوع', 'حاجة', 'حاجه', 'شيء', 'وصف', 'ممكن', 'لو', 'سمحت', 'فين',
  'الخاص', 'بخصوص', 'يتعلق', 'حوالين', 'عشان', 'علشان', 'واحد', 'نسخة', 'نسخه',
]);

// Lightweight local curriculum/domain semantic bridge
const DOMAIN_SYNONYMS: Record<string, string[]> = {
  'قراءه': ['هجاء', 'تهجي', 'نور البيان', 'التبيان', 'حروف', 'حركات', 'قرائي', 'فتح الرحمن'],
  'كتابه': ['خط', 'نسخ', 'املاء', 'مسك القلم', 'تخطيط', 'منقط', 'تلوين'],
  'قلم': ['مسك القلم', 'كتابه', 'تخطيط', 'منقط'],
  'حروف': ['هجائيه', 'نور البيان', 'التبيان', 'حركات', 'مخارج', 'الحرف'],
  'تجويد': ['احكام', 'نون ساكنه', 'ميم ساكنه', 'مدود', 'تحفه الاطفال', 'مخارج', 'غنه', 'اقلاب', 'اخفاء', 'اظهار', 'ادغام'],
  'تحفه': ['تحفه الاطفال', 'متن', 'تجويد', 'منظومه'],
  'متون': ['متن', 'منظومه', 'تحفه الاطفال', 'الاربعون', 'الجزرية', 'ما لا يسع'],
  'قيم': ['اخلاق', 'مكارم', 'سلوك', 'اداب', 'القيميه', 'تربوي'],
  'اخلاق': ['قيم', 'مكارم', 'اداب', 'سلوك', 'طلاب الحلقات'],
  'تربيه': ['تربوي', 'بناء الشخصيه', 'توجيه', 'معلمه', 'حلقات الاطفال', 'نماء', 'جيل القران'],
  'حلقات': ['تحفيظ', 'براعم', 'انجازات', 'تقرير', 'طلاب', 'معلم', 'معلمه'],
  'انجاز': ['تقرير', 'متابعه', 'درجات', 'حفظ', 'حلقات', 'براعم'],
  'حزمه': ['حوكمه', 'اداره', 'تشغيل', 'خطه'],
  'حوكمه': ['مجلس تنفيذي', 'تفويض', 'لجان', 'صلاحيات', 'هيكل', 'ناشئ', 'RACI'],
  'اداره': ['تشغيل', 'حوكمه', 'خطه تنفيذيه', 'موارد بشريه', 'ميزانيه', 'مكافات'],
  'رواتب': ['مكافات', 'سلم الدرجات', 'راس المال البشري', 'قوى عامله', 'تكلفه'],
  'مكافات': ['سلم الدرجات', 'راس المال البشري', 'تكلفه', '70000', '74000'],
  'قبول': ['تسجيل', 'اختبار', 'تشخيص', 'تسكين', 'مقابله', 'لغتي', 'رياضيات'],
  'اختبار': ['قبول', 'تسجيل', 'تقييم', 'تشخيص', 'درجات'],
  'روضه': ['رياض الاطفال', 'طفوله مبكره', 'تمهيدي', 'صغار', 'تلوين'],
  'ايمان': ['عقيده', 'توحيد', 'فقه', 'سيره', 'اذكار', 'ما لا يسع', 'دروس ايمانيه'],
  'عقيده': ['ايمان', 'توحيد', 'فقه', 'ما لا يسع', 'اصول ثلاثه'],
  'لغه': ['عربيه', 'قواعد البيان', 'نحو', 'اعراب', 'لغوي'],
  'قران': ['قرءان', 'تفسير', 'تلاوه', 'حفظ', 'سوره', 'تحفيظ', 'براعم عزم', 'جيل القران'],
  'تفسير': ['قران', 'مقررات', 'سور', 'قصار السور'],
  'قصص': ['حكايه', 'قران', 'خير القرون', 'سيره'],
  'تاسيس': ['تاسيسي', 'مبتدئ', 'تمهيد', 'مستوى اول', 'اطلاق'],
};

const GENERIC_SUMMARY_PATTERNS = [
  'تم رفع الملف مباشرة',
  'تم اكتشاف الملف أثناء الفحص الذكي',
  'تم فحص بيانات الملف وحفظه محلياً',
  'ملف PDF مكوّن من',
  'مراجعة محلية للمحتوى',
];

export function isGenericSummary(summary: string | undefined | null): boolean {
  if (!summary || summary.trim().length < 70) return true;
  return GENERIC_SUMMARY_PATTERNS.some((p) => summary.includes(p));
}

export function normalizeArabicForSearch(input: string): string {
  return input
    .toLowerCase()
    .replace(/[\u064B-\u065F\u0670\u0640]/g, '') // diacritics & tatweel
    .replace(/[أإآٱ]/g, 'ا')
    .replace(/ى/g, 'ي')
    .replace(/ة/g, 'ه')
    .replace(/[ؤئ]/g, 'ي')
    .replace(/ء/g, '')
    .replace(/[٠-٩]/g, (d) => String('٠١٢٣٤٥٦٧٨٩'.indexOf(d)))
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function lightStemArabicToken(token: string): string {
  if (token.length <= 3) return token;
  let t = token;

  // Strip common Arabic prefixes carefully
  const prefixes = ['وال', 'بال', 'كال', 'فال', 'لل', 'ال'];
  for (const pref of prefixes) {
    if (t.startsWith(pref) && t.length - pref.length >= 3) {
      t = t.slice(pref.length);
      break;
    }
  }

  // Strip single-letter conjunction/preposition prefixes when stem stays meaningful
  if (t.length >= 5 && (t.startsWith('و') || t.startsWith('ب') || t.startsWith('ل') || t.startsWith('ف'))) {
    // Only strip if not already a base root start heuristic; keep safe length >= 4
    const candidate = t.slice(1);
    if (candidate.length >= 4) {
      t = candidate;
    }
  }

  // Strip common Arabic suffixes
  const suffixes = ['ات', 'ون', 'ين', 'ان', 'يه', 'ها', 'هم', 'كم', 'نا', 'ه'];
  for (const suf of suffixes) {
    if (t.endsWith(suf) && t.length - suf.length >= 3) {
      t = t.slice(0, -suf.length);
      break;
    }
  }

  return t;
}

export function tokenizeForSearch(input: string, includeStems = true): string[] {
  const norm = normalizeArabicForSearch(input);
  if (!norm) return [];
  const rawTokens = norm.split(' ').filter((w) => w.length >= 2 && !ARABIC_STOPWORDS.has(w));
  if (!includeStems) return rawTokens;

  const result = new Set<string>();
  for (const w of rawTokens) {
    result.add(w);
    const stemmed = lightStemArabicToken(w);
    if (stemmed.length >= 2) {
      result.add(stemmed);
    }
  }
  return Array.from(result);
}

function buildCharTrigrams(text: string): Set<string> {
  const clean = normalizeArabicForSearch(text).replace(/\s+/g, ' ');
  const grams = new Set<string>();
  for (let i = 0; i <= clean.length - 3; i++) {
    grams.add(clean.slice(i, i + 3));
  }
  return grams;
}

function computeTrigramSimilarity(queryGrams: Set<string>, docText: string): number {
  if (queryGrams.size === 0 || !docText) return 0;
  const docGrams = buildCharTrigrams(docText);
  if (docGrams.size === 0) return 0;
  let overlap = 0;
  for (const g of queryGrams) {
    if (docGrams.has(g)) overlap += 1;
  }
  return overlap / Math.max(queryGrams.size, 1);
}

interface IndexedDocCache {
  knowledge: AiFileKnowledge;
  file: AiFileRecordInput;
  normTitle: string;
  normFolder: string;
  normSummary: string;
  normIdeas: string;
  normExcerpt: string;
  tokenWeights: Map<string, number>;
  docLength: number;
}

export class LocalAiKnowledgeEngine {
  private readonly dbPath: string;
  private readonly blobsDir: string;
  private readonly libraryDir: string;
  private db: AiKnowledgeDbFile = { version: DB_VERSION, lastScanAt: null, records: {} };
  private indexCache = new Map<string, IndexedDocCache>();
  private invertedIndex = new Map<string, Map<string, number>>(); // token -> fileId -> weight
  private avgDocLength = 100;

  private isScanning = false;
  private currentScanFileName: string | null = null;
  private scanTotalCount = 0;
  private scanProcessedCount = 0;
  private scanPromise: Promise<void> | null = null;

  constructor(options: { dbPath: string; blobsDir: string; libraryDir: string }) {
    this.dbPath = options.dbPath;
    this.blobsDir = options.blobsDir;
    this.libraryDir = options.libraryDir;
    this.loadDbFromDisk();
  }

  private loadDbFromDisk(): void {
    try {
      if (fs.existsSync(this.dbPath)) {
        const raw = fs.readFileSync(this.dbPath, 'utf8');
        const parsed = JSON.parse(raw) as AiKnowledgeDbFile;
        if (parsed && typeof parsed === 'object' && parsed.records && typeof parsed.records === 'object') {
          this.db = {
            version: DB_VERSION,
            lastScanAt: parsed.lastScanAt || null,
            records: parsed.records,
          };
        }
      }
    } catch (err) {
      console.warn('Could not load AI knowledge DB, starting fresh:', err);
      this.db = { version: DB_VERSION, lastScanAt: null, records: {} };
    }
  }

  private saveDbToDisk(): void {
    try {
      fs.mkdirSync(path.dirname(this.dbPath), { recursive: true });
      fs.writeFileSync(this.dbPath, JSON.stringify(this.db), 'utf8');
    } catch (err) {
      console.warn('Could not save AI knowledge DB:', err);
    }
  }

  private async resolveReadableFilePath(file: AiFileRecordInput): Promise<string | null> {
    return ensureBlobHydrated({
      blobsDir: this.blobsDir,
      libraryDir: this.libraryDir,
      sha256: file.sha256,
      expectedSizeBytes: file.sizeBytes,
      folderName: file.folderName,
      finalName: file.finalName,
    });
  }

  private isRecordUpToDate(file: AiFileRecordInput): boolean {
    const rec = this.db.records[file.id];
    if (!rec) return false;
    if (rec.sha256 !== file.sha256) return false;
    if (rec.needsDeepScan) return false;
    if (!rec.aiSummary || isGenericSummary(rec.aiSummary)) return false;
    return true;
  }

  public syncInMemoryIndex(files: AiFileRecordInput[]): void {
    const activeIds = new Set(files.map((f) => f.id));

    // Prune deleted files from DB records
    let pruned = false;
    for (const id of Object.keys(this.db.records)) {
      if (!activeIds.has(id)) {
        delete this.db.records[id];
        pruned = true;
      }
    }

    // Ensure every file at least has a lightweight placeholder entry in memory until deep scan finishes
    for (const file of files) {
      const existing = this.db.records[file.id];
      if (!existing || existing.sha256 !== file.sha256) {
        const hasRichExistingSummary = !isGenericSummary(file.summary);
        this.db.records[file.id] = {
          fileId: file.id,
          sha256: file.sha256,
          finalName: file.finalName,
          folderName: file.folderName,
          pageCount: existing?.pageCount || 0,
          pagesRead: existing?.pagesRead || 0,
          extractedTitle: file.finalName.replace(/\.[^.]+$/, ''),
          aiSummary: hasRichExistingSummary ? file.summary : file.summary || file.finalName,
          keyIdeas: existing?.keyIdeas || [],
          keywords: existing?.keywords || tokenizeForSearch(`${file.finalName} ${file.summary}`, false).slice(0, 15),
          folderComparison: existing?.folderComparison || '',
          relatedFiles: existing?.relatedFiles || [],
          searchableExcerpt: existing?.searchableExcerpt || '',
          analyzedAt: existing?.analyzedAt || new Date().toISOString(),
          needsDeepScan: true,
        };
      } else {
        existing.finalName = file.finalName;
        existing.folderName = file.folderName;
      }
    }

    if (pruned) {
      this.saveDbToDisk();
    }

    this.rebuildInvertedIndex(files);
  }

  private rebuildInvertedIndex(files: AiFileRecordInput[]): void {
    this.indexCache.clear();
    this.invertedIndex.clear();
    let totalDocLen = 0;

    for (const file of files) {
      const knowledge = this.db.records[file.id];
      if (!knowledge) continue;

      const normTitle = normalizeArabicForSearch(`${file.finalName} ${knowledge.extractedTitle}`);
      const normFolder = normalizeArabicForSearch(file.folderName);
      const normSummary = normalizeArabicForSearch(`${knowledge.aiSummary} ${file.classificationReason}`);
      const normIdeas = normalizeArabicForSearch(`${knowledge.keyIdeas.join(' ')} ${knowledge.keywords.join(' ')}`);
      const normExcerpt = normalizeArabicForSearch(knowledge.searchableExcerpt);
      const normComp = normalizeArabicForSearch(knowledge.folderComparison);

      const tokenWeights = new Map<string, number>();

      const addWeighted = (text: string, weight: number, capCount: number) => {
        if (!text) return;
        const rawWords = text.split(' ').filter((w) => w.length >= 2 && !ARABIC_STOPWORDS.has(w));
        const freq = new Map<string, number>();
        for (const w of rawWords) {
          freq.set(w, (freq.get(w) || 0) + 1);
          const stem = lightStemArabicToken(w);
          if (stem !== w && stem.length >= 2) {
            freq.set(stem, (freq.get(stem) || 0) + 0.85);
          }
        }
        for (const [tok, count] of freq.entries()) {
          const tf = 1 + Math.log(1 + Math.min(count, capCount));
          tokenWeights.set(tok, (tokenWeights.get(tok) || 0) + tf * weight);
        }
      };

      addWeighted(normTitle, 4.5, 4);
      addWeighted(normIdeas, 3.2, 5);
      addWeighted(normSummary, 2.8, 6);
      addWeighted(normFolder, 2.2, 3);
      addWeighted(normExcerpt, 1.6, 12);
      addWeighted(normComp, 1.1, 4);

      for (const [tok, w] of tokenWeights.entries()) {
        let posting = this.invertedIndex.get(tok);
        if (!posting) {
          posting = new Map<string, number>();
          this.invertedIndex.set(tok, posting);
        }
        posting.set(file.id, w);
      }

      const docLength = Math.max(20, tokenWeights.size);
      totalDocLen += docLength;

      this.indexCache.set(file.id, {
        knowledge,
        file,
        normTitle,
        normFolder,
        normSummary,
        normIdeas,
        normExcerpt,
        tokenWeights,
        docLength,
      });
    }

    this.avgDocLength = files.length > 0 ? totalDocLen / files.length : 100;
  }

  public getStatus(files: AiFileRecordInput[]): AiScanStatus {
    const totalFiles = files.length;
    let indexedCount = 0;
    let deepScannedCount = 0;
    let pendingCount = 0;

    for (const file of files) {
      const rec = this.db.records[file.id];
      if (rec) indexedCount += 1;
      if (this.isRecordUpToDate(file)) {
        deepScannedCount += 1;
      } else {
        pendingCount += 1;
      }
    }

    let dbSizeBytes = 0;
    try {
      if (fs.existsSync(this.dbPath)) {
        dbSizeBytes = fs.statSync(this.dbPath).size;
      }
    } catch {
      dbSizeBytes = 0;
    }

    const progressPercent =
      totalFiles === 0
        ? 100
        : this.isScanning && this.scanTotalCount > 0
          ? Math.min(99, Math.round((this.scanProcessedCount / this.scanTotalCount) * 100))
          : Math.round((deepScannedCount / totalFiles) * 100);

    return {
      totalFiles,
      indexedCount,
      deepScannedCount,
      pendingCount,
      isScanning: this.isScanning,
      currentFileName: this.currentScanFileName,
      progressPercent,
      lastScanAt: this.db.lastScanAt,
      dbSizeBytes,
    };
  }

  public getFileKnowledge(fileId: string): AiFileKnowledge | null {
    return this.db.records[fileId] || null;
  }

  private async extractUpTo50Pages(file: AiFileRecordInput): Promise<{
    text: string;
    firstPagesText: string;
    title: string;
    pageCount: number;
    pagesRead: number;
  }> {
    const filePath = await this.resolveReadableFilePath(file);
    if (!filePath) {
      return { text: '', firstPagesText: '', title: '', pageCount: 0, pagesRead: 0 };
    }

    const ext = path.extname(file.finalName).replace('.', '').toLowerCase();
    const mime = file.mimeType || '';

    // 1. Plain text / structured text files
    if (
      mime.startsWith('text/') ||
      ['txt', 'md', 'csv', 'json', 'html', 'htm', 'xml', 'yaml', 'yml'].includes(ext)
    ) {
      try {
        const stat = fs.statSync(filePath);
        const readLen = Math.min(stat.size, 250 * 1024);
        const buf = Buffer.allocUnsafe(readLen);
        const fd = fs.openSync(filePath, 'r');
        try {
          const bytesRead = fs.readSync(fd, buf, 0, readLen, 0);
          const raw = buf.subarray(0, bytesRead).toString('utf8');
          return {
            text: raw.slice(0, 120000),
            firstPagesText: raw.slice(0, 6000),
            title: '',
            pageCount: 1,
            pagesRead: 1,
          };
        } finally {
          fs.closeSync(fd);
        }
      } catch {
        return { text: '', firstPagesText: '', title: '', pageCount: 0, pagesRead: 0 };
      }
    }

    // 2. Office OpenXML (.docx, .pptx, .xlsx)
    if (['docx', 'pptx', 'xlsx'].includes(ext)) {
      try {
        const stat = fs.statSync(filePath);
        if (stat.size <= 50 * 1024 * 1024) {
          const buf = fs.readFileSync(filePath);
          const zip = await JSZip.loadAsync(buf);
          const xmlTargets = Object.keys(zip.files)
            .filter(
              (name) =>
                !zip.files[name].dir &&
                (name === 'word/document.xml' ||
                  name.startsWith('ppt/slides/slide') ||
                  name === 'xl/sharedStrings.xml')
            )
            .sort()
            .slice(0, MAX_PDF_PAGES);

          const chunks: string[] = [];
          for (const target of xmlTargets) {
            const xml = await zip.files[target].async('string');
            const clean = xml
              .replace(/<[^>]+>/g, ' ')
              .replace(/&amp;/g, '&')
              .replace(/&lt;/g, '<')
              .replace(/&gt;/g, '>')
              .replace(/&quot;/g, '"')
              .replace(/\s+/g, ' ')
              .trim();
            if (clean) chunks.push(clean);
          }
          const combined = chunks.join('\n').slice(0, 120000);
          return {
            text: combined,
            firstPagesText: chunks.slice(0, 4).join('\n').slice(0, 6000),
            title: '',
            pageCount: xmlTargets.length || 1,
            pagesRead: xmlTargets.length || 1,
          };
        }
      } catch {
        return { text: '', firstPagesText: '', title: '', pageCount: 0, pagesRead: 0 };
      }
    }

    // 3. PDF documents — stream byte ranges using PDFDataRangeTransport up to first 50 pages
    //    so even 160MB PDFs run cleanly inside Render Free Tier 512MB RAM.
    if (mime === 'application/pdf' || ext === 'pdf') {
      let loadingTask: { promise: Promise<any>; destroy: () => Promise<void> } | null = null;
      let doc: any = null;
      let fd: number | null = null;
      try {
        const stat = fs.statSync(filePath);
        const totalSize = stat.size;
        if (totalSize < 32) {
          return { text: '', firstPagesText: '', title: '', pageCount: 0, pagesRead: 0 };
        }
        const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
        fd = fs.openSync(filePath, 'r');
        const activeFd = fd;

        if (totalSize <= 10 * 1024 * 1024) {
          const rawBuf = fs.readFileSync(filePath);
          fs.closeSync(activeFd);
          fd = null;
          loadingTask = pdfjs.getDocument({
            data: new Uint8Array(rawBuf),
            verbosity: 0,
            disableFontFace: true,
            useSystemFonts: true,
          });
        } else {
          class FsRangeTransport extends pdfjs.PDFDataRangeTransport {
            requestDataRange(begin: number, end: number): void {
              const clampedEnd = Math.min(end, totalSize);
              const len = Math.max(0, clampedEnd - begin);
              const chunk = Buffer.allocUnsafe(len);
              if (len > 0) {
                fs.readSync(activeFd, chunk, 0, len, begin);
              }
              this.onDataRange(begin, new Uint8Array(chunk));
            }
          }
          const rangeTransport = new FsRangeTransport(totalSize, null);
          loadingTask = pdfjs.getDocument({
            range: rangeTransport,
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
        const totalPages = doc.numPages || 0;
        const pagesToRead = Math.min(totalPages, MAX_PDF_PAGES);
        const pageTexts: string[] = [];
        let totalLen = 0;

        for (let p = 1; p <= pagesToRead; p++) {
          const page = await doc.getPage(p);
          const tc = await page.getTextContent();
          const pageText = (tc.items as Array<{ str?: string }>)
            .map((item) => item.str || '')
            .join(' ')
            .replace(/\s+/g, ' ')
            .trim();
          if (typeof page.cleanup === 'function') {
            page.cleanup();
          }
          if (pageText) {
            pageTexts.push(pageText);
            totalLen += pageText.length;
          }
          if (totalLen >= 120000) break;
          if (p % 5 === 0) {
            await new Promise<void>((resolve) => setImmediate(resolve));
          }
        }

        return {
          text: pageTexts.join('\n').slice(0, 120000),
          firstPagesText: pageTexts.slice(0, 4).join('\n').slice(0, 6000),
          title: rawTitle,
          pageCount: totalPages,
          pagesRead: pagesToRead,
        };
      } catch {
        return { text: '', firstPagesText: '', title: '', pageCount: 0, pagesRead: 0 };
      } finally {
        if (doc && typeof doc.cleanup === 'function') {
          await doc.cleanup().catch(() => {});
        }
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

    return { text: '', firstPagesText: '', title: '', pageCount: 0, pagesRead: 0 };
  }

  private extractKeyIdeasAndKeywords(params: {
    file: AiFileRecordInput;
    extractedTitle: string;
    extractedText: string;
    firstPagesText: string;
    existingSummary: string;
  }): {
    cleanTitle: string;
    keyIdeas: string[];
    keywords: string[];
    generatedSummary: string;
  } {
    const { file, extractedTitle, extractedText, firstPagesText, existingSummary } = params;
    const baseFileTitle = file.finalName.replace(/\.[^.]+$/, '').trim();
    const genericTitleRegex = /^(untitled|document|presentation|microsoft word|powerpoint|slide|sheet|pdf|scan|img|\d+)$/i;

    const cleanTitle =
      extractedTitle && extractedTitle.length >= 4 && !genericTitleRegex.test(extractedTitle)
        ? extractedTitle
        : baseFileTitle;

    // Extract clean sentences / headings from first pages and full 50-page excerpt
    const combinedRaw = `${firstPagesText}\n${extractedText}`;
    const rawSegments = combinedRaw
      .split(/[\r\n]+|[.!؟؛•●◆▪]+/)
      .map((s) => s.replace(/\s+/g, ' ').trim())
      .filter((s) => {
        if (s.length < 18 || s.length > 180) return false;
        const letters = s.replace(/[\d\s\-_.,:;()[\]{}/\\]+/g, '');
        if (letters.length < 12) return false;
        // Skip URLs or pure page markers
        if (/^(http|www\.|صفحة\s*\d+|page\s*\d+)/i.test(s)) return false;
        return true;
      });

    // Deduplicate near-identical lines and pick top informative key ideas
    const seenNorm = new Set<string>();
    const keyIdeas: string[] = [];
    for (const seg of rawSegments) {
      const norm = normalizeArabicForSearch(seg);
      if (norm.length < 14) continue;
      // Avoid repeating exact header/footer lines
      if (seenNorm.has(norm)) continue;
      let tooSimilar = false;
      for (const prev of seenNorm) {
        if (prev.includes(norm) || norm.includes(prev)) {
          tooSimilar = true;
          break;
        }
      }
      if (tooSimilar) continue;
      seenNorm.add(norm);
      keyIdeas.push(seg);
      if (keyIdeas.length >= 6) break;
    }

    // Compute top keywords by frequency across title + summary + extracted text
    const tokenFreq = new Map<string, number>();
    const countTokens = (txt: string, boost: number) => {
      const norm = normalizeArabicForSearch(txt);
      for (const w of norm.split(' ')) {
        if (w.length < 3 || ARABIC_STOPWORDS.has(w) || /^\d+$/.test(w)) continue;
        tokenFreq.set(w, (tokenFreq.get(w) || 0) + boost);
      }
    };

    countTokens(`${cleanTitle} ${file.finalName}`, 5);
    if (!isGenericSummary(existingSummary)) {
      countTokens(existingSummary, 3);
    }
    countTokens(extractedText.slice(0, 60000), 1);

    const keywords = Array.from(tokenFreq.entries())
      .sort((a, b) => b[1] - a[1])
      .slice(0, 18)
      .map(([w]) => w);

    // Build rich Arabic summary
    let generatedSummary: string;
    if (!isGenericSummary(existingSummary)) {
      generatedSummary = existingSummary;
    } else if (keyIdeas.length > 0) {
      const topIdeas = keyIdeas.slice(0, 4).join(' — ');
      generatedSummary = `مستند بعنوان «${cleanTitle}» ضمن مجلد «${file.folderName}». يركز محتواه على: ${topIdeas}.`;
    } else if (extractedText.trim().length > 30) {
      const snippet = extractedText.replace(/\s+/g, ' ').trim().slice(0, 260);
      generatedSummary = `ملف بعنوان «${cleanTitle}» في مجلد «${file.folderName}»، ويتناول: ${snippet}...`;
    } else {
      generatedSummary = `ملف مصنّف في مجلد «${file.folderName}» بعنوان «${cleanTitle}» (مستند مصوّر أو ملف وسائط بدون طبقة نصية قابلة للاستخراج).`;
    }

    return { cleanTitle, keyIdeas, keywords, generatedSummary };
  }

  private recomputeFolderComparisons(files: AiFileRecordInput[]): void {
    const filesByFolder = new Map<string, AiFileRecordInput[]>();
    for (const file of files) {
      const list = filesByFolder.get(file.folderName) || [];
      list.push(file);
      filesByFolder.set(file.folderName, list);
    }

    for (const [folderName, siblings] of filesByFolder.entries()) {
      // Build keyword sets per sibling
      const siblingKwSets = new Map<string, Set<string>>();
      const siblingStemSets = new Map<string, Set<string>>();

      for (const s of siblings) {
        const rec = this.db.records[s.id];
        if (!rec) continue;
        const kwList = rec.keywords.length > 0
          ? rec.keywords
          : tokenizeForSearch(`${s.finalName} ${rec.aiSummary}`, false).slice(0, 16);
        siblingKwSets.set(s.id, new Set(kwList));
        siblingStemSets.set(
          s.id,
          new Set(kwList.map((k) => lightStemArabicToken(normalizeArabicForSearch(k))))
        );
      }

      for (const s of siblings) {
        const rec = this.db.records[s.id];
        if (!rec) continue;

        if (siblings.length <= 1) {
          rec.folderComparison = `الملف الوحيد حالياً في مجلد «${folderName}»، ويمثل مرجعاً مستقلاً داخل هذا التصنيف.`;
          rec.relatedFiles = [];
          continue;
        }

        const myKw = siblingKwSets.get(s.id) || new Set<string>();
        const myStems = siblingStemSets.get(s.id) || new Set<string>();

        const comparisons: RelatedSiblingFile[] = [];
        for (const other of siblings) {
          if (other.id === s.id) continue;
          const otherKw = siblingKwSets.get(other.id) || new Set<string>();
          const otherStems = siblingStemSets.get(other.id) || new Set<string>();
          if (myStems.size === 0 || otherStems.size === 0) continue;

          const shared: string[] = [];
          for (const kw of myKw) {
            const stem = lightStemArabicToken(normalizeArabicForSearch(kw));
            if (otherStems.has(stem) && !shared.includes(kw)) {
              shared.push(kw);
            }
          }

          const unionSize = new Set([...myStems, ...otherStems]).size;
          const jaccard = unionSize > 0 ? shared.length / unionSize : 0;
          if (shared.length > 0) {
            comparisons.push({
              fileId: other.id,
              fileName: other.finalName,
              similarity: Math.round(jaccard * 100),
              sharedTopics: shared.slice(0, 5),
            });
          }
        }

        comparisons.sort((a, b) => b.similarity - a.similarity);
        rec.relatedFiles = comparisons.slice(0, 3);

        // Identify topics unique to this file compared to all siblings in the same folder
        const otherAllStems = new Set<string>();
        for (const other of siblings) {
          if (other.id === s.id) continue;
          const st = siblingStemSets.get(other.id);
          if (st) st.forEach((x) => otherAllStems.add(x));
        }

        const uniqueTopics: string[] = [];
        for (const kw of myKw) {
          const stem = lightStemArabicToken(normalizeArabicForSearch(kw));
          if (!otherAllStems.has(stem) && kw.length >= 3) {
            uniqueTopics.push(kw);
            if (uniqueTopics.length >= 4) break;
          }
        }

        const topSibling = rec.relatedFiles[0];
        if (topSibling) {
          const sharedStr = topSibling.sharedTopics.slice(0, 3).join('، ');
          const uniqueStr =
            uniqueTopics.length > 0
              ? ` وينفرد بمفاهيم مثل: ${uniqueTopics.join('، ')}.`
              : '.';
          rec.folderComparison = `ضمن مجلد «${folderName}» (${siblings.length} ملفات)، يرتبط موضوعياً بملف «${topSibling.fileName}» في محاور (${sharedStr})${uniqueStr}`;
        } else {
          const uniqueStr =
            uniqueTopics.length > 0 ? ` بموضوعات مميزة أبرزها: ${uniqueTopics.join('، ')}.` : '.';
          rec.folderComparison = `ضمن مجلد «${folderName}» (${siblings.length} ملفات)، يتناول زاوية مستقلة${uniqueStr}`;
        }
      }
    }
  }

  public startBackgroundScan(options: {
    getFiles: () => AiFileRecordInput[];
    onSummaryGenerated?: (fileId: string, newSummary: string) => void;
    force?: boolean;
  }): Promise<void> {
    if (this.scanPromise) {
      return this.scanPromise;
    }

    const files = options.getFiles();
    this.syncInMemoryIndex(files);

    const queue = options.force
      ? [...files]
      : files.filter((f) => !this.isRecordUpToDate(f));

    if (queue.length === 0) {
      // Ensure folder comparisons are computed even if all files were already cached
      let missingComp = false;
      for (const f of files) {
        if (!this.db.records[f.id]?.folderComparison) {
          missingComp = true;
          break;
        }
      }
      if (missingComp) {
        this.recomputeFolderComparisons(files);
        this.rebuildInvertedIndex(files);
        this.db.lastScanAt = new Date().toISOString();
        this.saveDbToDisk();
      }
      return Promise.resolve();
    }

    this.isScanning = true;
    this.scanTotalCount = queue.length;
    this.scanProcessedCount = 0;

    this.scanPromise = (async () => {
      try {
        for (let i = 0; i < queue.length; i++) {
          const file = queue[i];
          this.currentScanFileName = file.finalName;

          try {
            const extracted = await this.extractUpTo50Pages(file);
            const { cleanTitle, keyIdeas, keywords, generatedSummary } =
              this.extractKeyIdeasAndKeywords({
                file,
                extractedTitle: extracted.title,
                extractedText: extracted.text,
                firstPagesText: extracted.firstPagesText,
                existingSummary: file.summary,
              });

            const pageInfoSuffix =
              extracted.pageCount > 0 && isGenericSummary(file.summary)
                ? ` (تمت قراءة ${extracted.pagesRead} من أصل ${extracted.pageCount} صفحة)`
                : '';

            const finalAiSummary = `${generatedSummary}${pageInfoSuffix}`;

            this.db.records[file.id] = {
              fileId: file.id,
              sha256: file.sha256,
              finalName: file.finalName,
              folderName: file.folderName,
              pageCount: extracted.pageCount,
              pagesRead: extracted.pagesRead,
              extractedTitle: cleanTitle,
              aiSummary: finalAiSummary,
              keyIdeas,
              keywords,
              folderComparison: this.db.records[file.id]?.folderComparison || '',
              relatedFiles: this.db.records[file.id]?.relatedFiles || [],
              searchableExcerpt: extracted.text.slice(0, MAX_EXCERPT_CHARS),
              analyzedAt: new Date().toISOString(),
              needsDeepScan: false,
            };

            if (isGenericSummary(file.summary) && !isGenericSummary(finalAiSummary)) {
              options.onSummaryGenerated?.(file.id, finalAiSummary);
            }
          } catch (err) {
            console.warn(`Local AI scan failed for ${file.finalName}:`, err);
          }

          this.scanProcessedCount = i + 1;

          // Incrementally persist & refresh index every 3 files for instant search availability & crash-safety
          if ((i + 1) % 3 === 0 || i === queue.length - 1) {
            const latestFiles = options.getFiles();
            this.recomputeFolderComparisons(latestFiles);
            this.rebuildInvertedIndex(latestFiles);
            this.db.lastScanAt = new Date().toISOString();
            this.saveDbToDisk();
          }

          // Yield control so search & API requests remain instantaneous
          await new Promise<void>((resolve) => setImmediate(resolve));
        }
      } finally {
        const latestFiles = options.getFiles();
        this.recomputeFolderComparisons(latestFiles);
        this.rebuildInvertedIndex(latestFiles);
        this.db.lastScanAt = new Date().toISOString();
        this.saveDbToDisk();
        this.isScanning = false;
        this.currentScanFileName = null;
        this.scanPromise = null;
      }
    })();

    return this.scanPromise;
  }

  private expandQueryTokens(rawTokens: string[]): Map<string, number> {
    const queryWeights = new Map<string, number>();

    for (const tok of rawTokens) {
      queryWeights.set(tok, Math.max(queryWeights.get(tok) || 0, 1.0));
      const stem = lightStemArabicToken(tok);
      if (stem && stem !== tok) {
        queryWeights.set(stem, Math.max(queryWeights.get(stem) || 0, 0.9));
      }

      // Check domain synonyms for both token and stem
      for (const candidate of [tok, stem]) {
        const syns = DOMAIN_SYNONYMS[candidate];
        if (syns) {
          for (const synPhrase of syns) {
            for (const synTok of tokenizeForSearch(synPhrase, true)) {
              if (!queryWeights.has(synTok)) {
                queryWeights.set(synTok, 0.18);
              }
            }
          }
        }
      }
    }

    return queryWeights;
  }

  private extractBestSnippet(
    knowledge: AiFileKnowledge,
    file: AiFileRecordInput,
    rawQueryTokens: string[]
  ): { snippet: string; matchedIn: string } {
    const candidates: Array<{ label: string; text: string }> = [
      { label: 'ملخص المحتوى', text: knowledge.aiSummary || file.summary },
      { label: 'أفكار الكتاب الأساسية', text: knowledge.keyIdeas.join(' · ') },
      { label: 'محتوى الصفحات', text: knowledge.searchableExcerpt },
      { label: 'سبب التصنيف والمقارنة', text: `${file.classificationReason} ${knowledge.folderComparison}` },
    ];

    const normQueryWords = rawQueryTokens.map((t) => lightStemArabicToken(normalizeArabicForSearch(t)));

    let bestSnippet = '';
    let bestSource = 'ملخص المحتوى';
    let bestHits = -1;

    for (const cand of candidates) {
      if (!cand.text || cand.text.trim().length < 5) continue;

      if (cand.label === 'محتوى الصفحات') {
        // Slide through sentences/windows in the 50-page excerpt
        const rawText = cand.text;
        const normText = normalizeArabicForSearch(rawText);
        let bestPos = -1;
        let maxLocalHits = 0;

        for (const qStem of normQueryWords) {
          if (qStem.length < 2) continue;
          const idx = normText.indexOf(qStem);
          if (idx !== -1) {
            // Count how many distinct query words appear within +-140 chars
            const winStart = Math.max(0, idx - 120);
            const winEnd = Math.min(normText.length, idx + 160);
            const win = normText.slice(winStart, winEnd);
            let hits = 0;
            for (const w of normQueryWords) {
              if (w.length >= 2 && win.includes(w)) hits += 1;
            }
            if (hits > maxLocalHits) {
              maxLocalHits = hits;
              bestPos = idx;
            }
          }
        }

        if (maxLocalHits > bestHits && bestPos !== -1) {
          bestHits = maxLocalHits;
          // Map approximate position back to original excerpt
          const ratio = bestPos / Math.max(normText.length, 1);
          const approxCenter = Math.floor(ratio * rawText.length);
          const start = Math.max(0, approxCenter - 110);
          const end = Math.min(rawText.length, approxCenter + 190);
          bestSnippet =
            (start > 0 ? '...' : '') +
            rawText.slice(start, end).replace(/\s+/g, ' ').trim() +
            (end < rawText.length ? '...' : '');
          bestSource = 'نص الصفحات (أول 50 صفحة)';
        }
      } else {
        const normCand = normalizeArabicForSearch(cand.text);
        let hits = 0;
        for (const w of normQueryWords) {
          if (w.length >= 2 && normCand.includes(w)) hits += 1;
        }
        if (hits > bestHits) {
          bestHits = hits;
          bestSnippet = cand.text.slice(0, 260) + (cand.text.length > 260 ? '...' : '');
          bestSource = cand.label;
        }
      }
    }

    if (!bestSnippet) {
      bestSnippet = (knowledge.aiSummary || file.summary).slice(0, 220);
    }

    return { snippet: bestSnippet, matchedIn: bestSource };
  }

  public query(params: {
    query: string;
    files: AiFileRecordInput[];
    folders: string[];
    folderFilter?: string;
    limit?: number;
  }): AiQueryResponse {
    const startMs = Date.now();
    const trimmedQuery = params.query.trim();
    if (this.indexCache.size !== params.files.length) {
      this.syncInMemoryIndex(params.files);
    }

    if (!trimmedQuery) {
      return {
        query: '',
        detectedFolderHint: null,
        answer: 'اكتب اسم الملف أو اوصف فكرته أو موضوعه وسأحضره لك فوراً.',
        durationMs: Date.now() - startMs,
        totalIndexed: this.indexCache.size,
        results: [],
      };
    }

    const normQuery = normalizeArabicForSearch(trimmedQuery);
    const rawQueryTokens = tokenizeForSearch(trimmedQuery, false);
    const expandedQueryMap = this.expandQueryTokens(rawQueryTokens);
    const queryGrams = buildCharTrigrams(trimmedQuery);

    // Detect if user explicitly mentioned a folder name
    let detectedFolderHint: string | null = null;
    for (const folder of params.folders) {
      const normFolder = normalizeArabicForSearch(folder);
      if (normFolder.length >= 4 && normQuery.includes(normFolder)) {
        detectedFolderHint = folder;
        break;
      }
    }

    const queryBigrams: string[] = [];
    for (let i = 0; i < rawQueryTokens.length - 1; i++) {
      queryBigrams.push(`${rawQueryTokens[i]} ${rawQueryTokens[i + 1]}`);
    }

    const totalDocs = Math.max(this.indexCache.size, 1);
    const k1 = 1.4;
    const b = 0.6;

    const scored: Array<{ doc: IndexedDocCache; score: number; matchedTokens: string[] }> = [];

    for (const doc of this.indexCache.values()) {
      if (params.folderFilter && params.folderFilter !== 'ALL' && doc.file.folderName !== params.folderFilter) {
        continue;
      }

      let score = 0;
      const matchedCoreTokens = new Set<string>();

      // 1. BM25-style weighted inverted term scoring
      for (const [qTok, qWeight] of expandedQueryMap.entries()) {
        const tf = doc.tokenWeights.get(qTok);
        if (!tf) continue;

        const df = this.invertedIndex.get(qTok)?.size || 1;
        const idf = Math.log(1 + (totalDocs - df + 0.5) / (df + 0.5));
        const bm25 = (tf * (k1 + 1)) / (tf + k1 * (1 - b + b * (doc.docLength / Math.max(this.avgDocLength, 1))));
        score += bm25 * idf * qWeight;

        if (qWeight >= 0.85) {
          matchedCoreTokens.add(qTok);
        }
      }

      // 2. Direct phrase & 2-word bigram boosts across title, summary, and 50-page excerpt
      if (normQuery.length >= 4) {
        if (doc.normTitle.includes(normQuery)) {
          score += 24;
        } else if (doc.normSummary.includes(normQuery)) {
          score += 14;
        } else if (doc.normExcerpt.includes(normQuery)) {
          score += 10;
        }
      }
      for (const bg of queryBigrams) {
        if (doc.normTitle.includes(bg)) score += 9;
        else if (doc.normSummary.includes(bg)) score += 5.5;
        else if (doc.normExcerpt.includes(bg)) score += 4;
      }

      // 3. Distinct raw query-word coverage boost (no double counting raw + stem)
      if (rawQueryTokens.length > 0) {
        let distinctHits = 0;
        for (const rawTok of rawQueryTokens) {
          const stem = lightStemArabicToken(rawTok);
          if (matchedCoreTokens.has(rawTok) || matchedCoreTokens.has(stem)) {
            distinctHits += 1;
          }
        }
        const coverage = distinctHits / rawQueryTokens.length;
        score *= 1 + coverage * 1.4;
      }

      // 4. Folder hint boost
      if (detectedFolderHint && doc.file.folderName === detectedFolderHint) {
        score += 6;
      }

      // 5. Fuzzy character trigram fallback for spelling variants / partial descriptions
      const titleSim = computeTrigramSimilarity(queryGrams, `${doc.normTitle} ${doc.normSummary}`);
      if (titleSim > 0.14) {
        score += titleSim * 12;
      }

      if (score > 0.4) {
        scored.push({
          doc,
          score,
          matchedTokens: Array.from(matchedCoreTokens).slice(0, 6),
        });
      }
    }

    scored.sort((a, b) => b.score - a.score);
    const limit = params.limit || 8;
    const topItems = scored.slice(0, limit);
    const topScore = topItems[0]?.score || 1;

    const results: AiSearchMatch[] = topItems.map((entry, idx) => {
      const { doc, score, matchedTokens } = entry;
      const { snippet, matchedIn } = this.extractBestSnippet(
        doc.knowledge,
        doc.file,
        rawQueryTokens
      );

      // Calibrated confidence percentage
      const relative = score / Math.max(topScore, 1);
      const confidence =
        idx === 0
          ? Math.min(99, Math.max(55, Math.round(62 + Math.min(score, 40) * 0.9)))
          : Math.min(96, Math.max(35, Math.round(relative * 92)));

      const reasonParts: string[] = [];
      if (doc.normTitle.includes(normQuery) || matchedTokens.some((t) => doc.normTitle.includes(t))) {
        reasonParts.push('تطابق مباشر في عنوان الملف');
      }
      if (matchedTokens.some((t) => doc.normSummary.includes(t) || doc.normIdeas.includes(t))) {
        reasonParts.push('تطابق الفكرة في الملخص والأفكار الرئيسية');
      }
      if (matchedTokens.some((t) => doc.normExcerpt.includes(t))) {
        reasonParts.push('ورود الوصف داخل صفحات الكتاب');
      }
      if (detectedFolderHint && doc.file.folderName === detectedFolderHint) {
        reasonParts.push(`يقع داخل مجلد «${detectedFolderHint}»`);
      }

      const matchReason =
        reasonParts.length > 0
          ? `${reasonParts.join(' + ')} (أقرب تطابق في: ${matchedIn})`
          : `تقارب دلالي وموضوعي مع الوصف في مجلد «${doc.file.folderName}»`;

      return {
        fileId: doc.file.id,
        finalName: doc.file.finalName,
        originalName: doc.file.originalName,
        folderName: doc.file.folderName,
        sizeBytes: doc.file.sizeBytes,
        mimeType: doc.file.mimeType,
        score: Number(score.toFixed(2)),
        confidence,
        extractedTitle: doc.knowledge.extractedTitle,
        aiSummary: doc.knowledge.aiSummary,
        keyIdeas: doc.knowledge.keyIdeas,
        keywords: doc.knowledge.keywords,
        folderComparison: doc.knowledge.folderComparison,
        relatedFiles: doc.knowledge.relatedFiles,
        pagesRead: doc.knowledge.pagesRead,
        pageCount: doc.knowledge.pageCount,
        matchedSnippet: snippet,
        matchReason,
      };
    });

    let answer: string;
    if (results.length === 0) {
      answer = `لم أجد ملفاً يطابق وصف «${trimmedQuery}» بدقة. جرّب كتابة كلمة مفتاحية أخرى من فكرة الكتاب أو تصفّح المجلدات مباشرة.`;
    } else if (results.length === 1) {
      const r = results[0];
      answer = `وجدت ملفاً واحداً يطابق وصفك: «${r.finalName}» داخل مجلد «${r.folderName}» (${r.matchReason}).`;
    } else {
      const r = results[0];
      answer = `وجدت ${results.length} ملفات مطابقة، أقربها «${r.finalName}» في مجلد «${r.folderName}» (${r.confidence}% تطابق). يمكنك معاينته أو تنزيله مباشرة أدناه.`;
    }

    return {
      query: trimmedQuery,
      detectedFolderHint,
      answer,
      durationMs: Math.max(1, Date.now() - startMs),
      totalIndexed: this.indexCache.size,
      results,
    };
  }
}
