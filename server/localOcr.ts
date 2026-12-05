import fs from 'fs';
import os from 'os';
import path from 'path';
import { createCanvas } from '@napi-rs/canvas';
import sharp from 'sharp';
import { createWorker, PSM, type Worker } from 'tesseract.js';

// Keep libvips memory strictly bounded for Render Free Tier (512 MB RAM)
sharp.cache(false);
sharp.concurrency(1);

const TESSDATA_CACHE_DIR = path.join(os.tmpdir(), 'curriculum-tessdata-v6');

const IMAGE_EXTENSIONS = new Set([
  'png',
  'jpg',
  'jpeg',
  'webp',
  'bmp',
  'tif',
  'tiff',
  'gif',
  'avif',
]);

export function isImageExtensionOrMime(mimeType: string, ext: string): boolean {
  const cleanExt = ext.replace(/^\./, '').toLowerCase();
  if (IMAGE_EXTENSIONS.has(cleanExt)) return true;
  if (mimeType && mimeType.startsWith('image/') && !mimeType.includes('svg')) {
    return true;
  }
  return false;
}

export interface OcrExtractionResult {
  text: string;
  firstPagesText: string;
  confidence: number;
  pagesOcred: number;
  totalPages: number;
}

let sharedWorker: Worker | null = null;
let workerInitPromise: Promise<Worker> | null = null;
let idleTimer: ReturnType<typeof setTimeout> | null = null;
let ocrQueue: Promise<unknown> = Promise.resolve();

function scheduleIdleWorkerRelease(): void {
  if (idleTimer) clearTimeout(idleTimer);
  idleTimer = setTimeout(() => {
    void releaseOcrWorker();
  }, 20000);
  if (typeof idleTimer.unref === 'function') {
    idleTimer.unref();
  }
}

async function getOcrWorker(): Promise<Worker> {
  if (idleTimer) {
    clearTimeout(idleTimer);
    idleTimer = null;
  }
  if (sharedWorker) return sharedWorker;
  if (workerInitPromise) return workerInitPromise;

  workerInitPromise = (async () => {
    fs.mkdirSync(TESSDATA_CACHE_DIR, { recursive: true });
    // tesseract.js v6 defaults to integerized 4.0.0_best_int per-language traineddata
    const worker = await createWorker(['ara', 'eng'], 1, {
      cachePath: TESSDATA_CACHE_DIR,
      errorHandler: (err: unknown) => {
        console.warn('Tesseract OCR worker warning:', err);
      },
    });
    await worker.setParameters({
      tessedit_pageseg_mode: PSM.AUTO,
      preserve_interword_spaces: '1',
    });
    sharedWorker = worker;
    return worker;
  })().finally(() => {
    workerInitPromise = null;
  });

  return workerInitPromise;
}

export async function releaseOcrWorker(): Promise<void> {
  if (idleTimer) {
    clearTimeout(idleTimer);
    idleTimer = null;
  }
  const w = sharedWorker;
  sharedWorker = null;
  if (w) {
    try {
      await w.terminate();
    } catch {
      // ignore termination errors
    }
  }
}

function runSerializedOcr<T>(task: () => Promise<T>): Promise<T> {
  const next = ocrQueue.then(task, task);
  ocrQueue = next.catch(() => {});
  return next;
}

export function cleanOcrText(raw: string): string {
  if (!raw) return '';
  const stripped = raw
    .replace(/[\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, ' ')
    .replace(/[^\S\r\n]+/g, ' ');

  const keptLines: string[] = [];
  for (const rawLine of stripped.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;

    const words = line.split(/\s+/).filter(Boolean);
    const meaningfulWords = words.filter((w) => {
      const letters = w.replace(/[^\p{L}]/gu, '');
      return letters.length >= 2;
    });
    const letterCount = (line.match(/[\p{L}]/gu) || []).length;
    const totalVisible = line.replace(/\s+/g, '').length;
    if (totalVisible === 0) continue;

    // Filter pure decorative/border noise lines from scanned book illustrations
    if (meaningfulWords.length === 0 && letterCount < 4) continue;
    if (letterCount / totalVisible < 0.32 && meaningfulWords.length < 2) continue;

    // Remove stray 1-char garbage tokens when surrounded by real words
    const cleanedWords = words.filter((w) => {
      if (w.length > 1) return true;
      return /[\p{N}و،.؟:]/u.test(w);
    });
    const joined = cleanedWords.join(' ').trim();
    if (joined.length >= 3) {
      keptLines.push(joined);
    }
  }

  return keptLines.join('\n').trim();
}

function scoreOcrCandidate(cleanedText: string, confidence: number): number {
  const letterCount = (cleanedText.match(/[\p{L}]/gu) || []).length;
  const multiCharWords = cleanedText
    .split(/\s+/)
    .filter((w) => w.replace(/[^\p{L}]/gu, '').length >= 3).length;
  return multiCharWords * 3 + letterCount * 0.4 + Math.max(0, confidence) * 0.6;
}

async function preprocessImageBuffer(
  input: Buffer,
  mode: 'standard' | 'high_contrast'
): Promise<Buffer> {
  const base = sharp(input, { failOn: 'none', limitInputPixels: 40_000_000 }).rotate();
  const meta = await base.metadata().catch(() => ({ width: undefined, height: undefined }));
  const origW = meta.width || 1200;

  let pipeline = base;
  if (origW < 1100) {
    const targetW = Math.min(1800, Math.max(1200, Math.round(origW * 2)));
    pipeline = pipeline.resize({ width: targetW, kernel: sharp.kernel.lanczos3 });
  } else if (origW > 1650) {
    pipeline = pipeline.resize({ width: 1650, kernel: sharp.kernel.lanczos3 });
  }

  pipeline = pipeline
    .flatten({ background: '#ffffff' })
    .grayscale()
    .normalize();

  if (mode === 'high_contrast') {
    pipeline = pipeline
      .linear(1.45, -45)
      .sharpen({ sigma: 1.5 })
      .threshold(152);
  } else {
    pipeline = pipeline.sharpen({ sigma: 1.15 });
  }

  return pipeline.png().toBuffer();
}

async function recognizePreprocessedBuffer(
  worker: Worker,
  imageBuffer: Buffer,
  psm: PSM = PSM.AUTO
): Promise<{ text: string; confidence: number }> {
  await worker.setParameters({
    tessedit_pageseg_mode: psm,
    preserve_interword_spaces: '1',
  });
  const res = await worker.recognize(imageBuffer);
  const cleaned = cleanOcrText(res?.data?.text || '');
  const confidence = typeof res?.data?.confidence === 'number' ? res.data.confidence : 0;
  return { text: cleaned, confidence };
}

async function recognizeWithAdaptivePasses(
  worker: Worker,
  rawImageBuffer: Buffer,
  tryHarderOnLowText = true
): Promise<{ text: string; confidence: number }> {
  const standardBuf = await preprocessImageBuffer(rawImageBuffer, 'standard');
  let best = await recognizePreprocessedBuffer(worker, standardBuf, PSM.AUTO);
  let bestScore = scoreOcrCandidate(best.text, best.confidence);

  const letterCount = (best.text.match(/[\p{L}]/gu) || []).length;
  if (tryHarderOnLowText && (letterCount < 55 || best.confidence < 56)) {
    const highContrastBuf = await preprocessImageBuffer(rawImageBuffer, 'high_contrast');
    const hcAttempt = await recognizePreprocessedBuffer(worker, highContrastBuf, PSM.AUTO);
    const hcScore = scoreOcrCandidate(hcAttempt.text, hcAttempt.confidence);
    if (hcScore > bestScore) {
      best = hcAttempt;
      bestScore = hcScore;
    }

    const bestLetters = (best.text.match(/[\p{L}]/gu) || []).length;
    if (bestLetters < 25) {
      const singleBlockAttempt = await recognizePreprocessedBuffer(
        worker,
        standardBuf,
        PSM.SINGLE_BLOCK
      );
      if (scoreOcrCandidate(singleBlockAttempt.text, singleBlockAttempt.confidence) > bestScore) {
        best = singleBlockAttempt;
      }
    }
  }

  return best;
}

export async function extractTextFromImageFile(params: {
  buffer?: Buffer;
  filePath?: string;
}): Promise<OcrExtractionResult> {
  const rawBuf =
    params.buffer ||
    (params.filePath && fs.existsSync(params.filePath) ? fs.readFileSync(params.filePath) : null);

  if (!rawBuf || rawBuf.length < 16) {
    return { text: '', firstPagesText: '', confidence: 0, pagesOcred: 0, totalPages: 0 };
  }

  return runSerializedOcr(async () => {
    try {
      const worker = await getOcrWorker();
      const result = await recognizeWithAdaptivePasses(worker, rawBuf, true);
      scheduleIdleWorkerRelease();
      return {
        text: result.text.slice(0, 120000),
        firstPagesText: result.text.slice(0, 6000),
        confidence: Math.round(result.confidence),
        pagesOcred: 1,
        totalPages: 1,
      };
    } catch (err) {
      console.warn('Image OCR failed:', err);
      return { text: '', firstPagesText: '', confidence: 0, pagesOcred: 0, totalPages: 0 };
    }
  });
}

export function selectRepresentativePdfPages(totalPages: number, maxOcrPages = 12): number[] {
  if (totalPages <= 0) return [];
  if (totalPages <= maxOcrPages) {
    return Array.from({ length: totalPages }, (_, i) => i + 1);
  }

  const chosen = new Set<number>();
  // Always read cover, cataloging page, TOC, preface, and initial lessons
  const frontCount = Math.min(totalPages, Math.max(6, Math.floor(maxOcrPages * 0.65)));
  for (let p = 1; p <= frontCount; p++) {
    chosen.add(p);
  }

  // Sample evenly across the rest of the book
  const remainingSlots = maxOcrPages - chosen.size;
  if (remainingSlots > 0 && totalPages > frontCount) {
    const span = totalPages - frontCount;
    for (let i = 1; i <= remainingSlots; i++) {
      const p = Math.min(totalPages, frontCount + Math.round((i / (remainingSlots + 1)) * span));
      chosen.add(p);
    }
  }

  return Array.from(chosen).sort((a, b) => a - b);
}

export async function extractPdfPagesWithOcr(params: {
  filePath?: string;
  buffer?: Buffer;
  maxOcrPages?: number;
  releaseWorkerAfter?: boolean;
}): Promise<OcrExtractionResult> {
  const { filePath, buffer, maxOcrPages = 12, releaseWorkerAfter = false } = params;

  return runSerializedOcr(async () => {
    let loadingTask: { promise: Promise<any>; destroy: () => Promise<void> } | null = null;
    let doc: any = null;
    let fd: number | null = null;

    try {
      const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');

      if (buffer) {
        if (buffer.length < 32) {
          return { text: '', firstPagesText: '', confidence: 0, pagesOcred: 0, totalPages: 0 };
        }
        loadingTask = pdfjs.getDocument({
          data: new Uint8Array(buffer),
          verbosity: 0,
          disableFontFace: true,
          useSystemFonts: true,
        });
      } else if (filePath && fs.existsSync(filePath)) {
        const stat = fs.statSync(filePath);
        const totalSize = stat.size;
        if (totalSize < 32) {
          return { text: '', firstPagesText: '', confidence: 0, pagesOcred: 0, totalPages: 0 };
        }
        if (totalSize <= 10 * 1024 * 1024) {
          const rawBuf = fs.readFileSync(filePath);
          loadingTask = pdfjs.getDocument({
            data: new Uint8Array(rawBuf),
            verbosity: 0,
            disableFontFace: true,
            useSystemFonts: true,
          });
        } else {
          fd = fs.openSync(filePath, 'r');
          const activeFd = fd;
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
      } else {
        return { text: '', firstPagesText: '', confidence: 0, pagesOcred: 0, totalPages: 0 };
      }

      doc = await loadingTask.promise;
      const totalPages = doc.numPages || 0;
      if (totalPages === 0) {
        return { text: '', firstPagesText: '', confidence: 0, pagesOcred: 0, totalPages: 0 };
      }

      const targetPages = selectRepresentativePdfPages(totalPages, maxOcrPages);
      const worker = await getOcrWorker();
      const pageTexts: string[] = [];
      const frontTexts: string[] = [];
      let confidenceSum = 0;
      let confidenceCount = 0;
      let totalChars = 0;

      for (const pageNum of targetPages) {
        const page = await doc.getPage(pageNum);
        try {
          const baseVp = page.getViewport({ scale: 1 });
          const targetScale = Math.min(2.1, Math.max(1.15, 1280 / Math.max(baseVp.width, 1)));
          const vp = page.getViewport({ scale: targetScale });
          const canvas = createCanvas(Math.max(1, Math.floor(vp.width)), Math.max(1, Math.floor(vp.height)));
          const ctx = canvas.getContext('2d');

          await page.render({
            canvasContext: ctx as unknown as CanvasRenderingContext2D,
            canvas: canvas as unknown as HTMLCanvasElement,
            viewport: vp,
          }).promise;

          const pngBuf = canvas.toBuffer('image/png');
          const recognized = await recognizeWithAdaptivePasses(worker, pngBuf, pageNum <= 8);

          if (recognized.text) {
            pageTexts.push(`[صفحة ${pageNum}] ${recognized.text}`);
            if (pageNum <= 6) {
              frontTexts.push(recognized.text);
            }
            totalChars += recognized.text.length;
          }
          if (recognized.confidence > 0) {
            confidenceSum += recognized.confidence;
            confidenceCount += 1;
          }
        } finally {
          if (typeof page.cleanup === 'function') {
            page.cleanup();
          }
        }

        if (totalChars >= 60000) break;
        await new Promise<void>((resolve) => setImmediate(resolve));
      }

      if (releaseWorkerAfter) {
        await releaseOcrWorker();
      } else {
        scheduleIdleWorkerRelease();
      }

      return {
        text: pageTexts.join('\n').slice(0, 120000),
        firstPagesText: frontTexts.join('\n').slice(0, 6000),
        confidence: confidenceCount > 0 ? Math.round(confidenceSum / confidenceCount) : 0,
        pagesOcred: targetPages.length,
        totalPages,
      };
    } catch (err) {
      console.warn('Scanned PDF OCR failed:', err);
      return { text: '', firstPagesText: '', confidence: 0, pagesOcred: 0, totalPages: 0 };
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
  });
}
