import { createWorker, OEM, PSM } from 'tesseract.js';
import type { Block, Word } from 'tesseract.js';
import { simd } from 'wasm-feature-detect';
import workerUrl from 'tesseract.js/dist/worker.min.js?url';
import coreUrl from 'tesseract.js-core/tesseract-core-lstm.wasm.js?url';
import simdCoreUrl from 'tesseract.js-core/tesseract-core-simd-lstm.wasm.js?url';
import languageUrl from '@tesseract.js-data/eng/4.0.0_best_int/eng.traineddata.gz?url';
import type { ParseProgress, ReceiptParser } from './parser';
import { parseReceiptText } from './parser';
import type { OcrDiagnostics, Receipt } from './types';
import { reconcile, reconcileItems } from './calculations';

export const OCR_MAX_LONG_EDGE = 2400;
export const PREPROCESSING_VERSION = 'makan-ocr-v3';
const OCR_RETRY_LONG_EDGE = 3000;
export const OCR_LANGUAGE = 'eng';
export const TESSERACT_VERSION = '6.0.1';
// Receipts mix headers, item rows, modifiers, and totals with different
// indentation and font sizes. PSM 6 tries to force all of those regions into
// one uniform block and can consequently discard an otherwise legible row.
// PSM 4 still preserves reading order, but lets Tesseract segment variable-size
// text within the receipt's single column.
export const OCR_PAGE_SEGMENTATION_MODE = PSM.SINGLE_COLUMN;
export const OCR_PSM = '4 (single column, variable-size text)';

function recognizedLines(blocks: Block[] | null) {
  return (
    blocks?.flatMap((block) =>
      block.paragraphs.flatMap((paragraph) => paragraph.lines),
    ) ?? []
  );
}

export function estimateReceiptSlope(blocks: Block[] | null): number {
  const slopes = recognizedLines(blocks).flatMap((line) => {
    if (!line.baseline || line.confidence < 55 || line.words.length < 3)
      return [];
    const { x0, x1, y0, y1 } = line.baseline;
    if (x1 - x0 < 80) return [];
    const slope = (y1 - y0) / (x1 - x0);
    return Math.abs(slope) <= 0.15 ? [slope] : [];
  });
  slopes.sort((a, b) => a - b);
  return slopes.length >= 3 ? slopes[Math.floor(slopes.length / 2)] : 0;
}

/** Rebuild visual rows across Tesseract blocks before the parser sees text. */
export function reconstructReceiptRows(blocks: Block[] | null): string {
  const words = recognizedLines(blocks).flatMap((line) => line.words);
  const slope = estimateReceiptSlope(blocks);
  const baseline = (word: Word) =>
    (word.bbox.y0 + word.bbox.y1 - slope * (word.bbox.x0 + word.bbox.x1)) / 2;
  const ordered = [...words].sort(
    (a, b) => baseline(a) - baseline(b) || a.bbox.x0 - b.bbox.x0,
  );
  const amountWord = /^(?:S?\$)?-?\d{1,5}[.,]\d{2}[^\p{L}\p{N}]*$/iu;
  const amounts = ordered.filter((word) => amountWord.test(word.text.trim()));
  const content = ordered.filter((word) => !amountWord.test(word.text.trim()));
  const rows: Array<{ center: number; height: number; words: Word[] }> = [];
  // Build baselines from descriptive text first. A narrow, right-aligned price
  // is frequently emitted as a separate Tesseract block whose baseline is a
  // few pixels away from the item block; allowing it to create a row first can
  // therefore shift every following price onto the wrong item.
  for (const word of content) {
    const center = baseline(word);
    const height = Math.max(1, word.bbox.y1 - word.bbox.y0);
    const row = rows.find(
      (candidate) =>
        Math.abs(candidate.center - center) <=
        Math.max(3, Math.min(candidate.height, height) * 0.7),
    );
    if (row) {
      row.words.push(word);
      const count = row.words.length;
      row.center = (row.center * (count - 1) + center) / count;
      row.height = Math.max(row.height, height);
    } else rows.push({ center, height, words: [word] });
  }
  // Attach terminal monetary cells to the closest established visual row.
  // The distance is bounded, so an amount without spatial support remains its
  // own row rather than being guessed onto a nearby description.
  for (const word of amounts) {
    const center = baseline(word);
    const height = Math.max(1, word.bbox.y1 - word.bbox.y0);
    const nearest = rows
      .filter(
        (row) =>
          row.words.every((other) => other.bbox.x0 < word.bbox.x0) &&
          row.words.some((other) => /\p{L}/u.test(other.text)),
      )
      .sort(
        (a, b) => Math.abs(a.center - center) - Math.abs(b.center - center),
      )[0];
    if (
      nearest &&
      Math.abs(nearest.center - center) <=
        Math.max(4, Math.min(nearest.height, height) * 0.8)
    )
      nearest.words.push(word);
    else rows.push({ center, height, words: [word] });
  }
  return rows
    .sort((a, b) => a.center - b.center)
    .map((row) =>
      row.words
        .sort((a, b) => a.bbox.x0 - b.bbox.x0)
        .map((word) => word.text.trim())
        .filter(Boolean)
        .join(' '),
    )
    .filter(Boolean)
    .join('\n');
}

export interface Dimensions {
  width: number;
  height: number;
}

/** Long edge is capped; the other edge is Math.round(source * scale). */
export function calculateOcrDimensions(
  width: number,
  height: number,
  maximum = OCR_MAX_LONG_EDGE,
): Dimensions {
  if (
    !Number.isInteger(width) ||
    !Number.isInteger(height) ||
    width < 1 ||
    height < 1 ||
    maximum < 1
  )
    throw new Error('Invalid image dimensions.');
  const scale = Math.min(1, maximum / Math.max(width, height));
  return {
    width: Math.max(1, Math.round(width * scale)),
    height: Math.max(1, Math.round(height * scale)),
  };
}

export function orientationName(orientation: number): string {
  return (
    (
      {
        1: 'none',
        2: 'mirror horizontal',
        3: 'rotate 180°',
        4: 'mirror vertical',
        5: 'transpose',
        6: 'rotate 90° clockwise',
        7: 'transverse',
        8: 'rotate 90° counter-clockwise',
      } as Record<number, string>
    )[orientation] ?? 'none'
  );
}

export function orientedDimensions(
  width: number,
  height: number,
  orientation: number,
): Dimensions {
  return orientation >= 5 && orientation <= 8
    ? { width: height, height: width }
    : { width, height };
}

/** Reads JPEG EXIF orientation without asking the browser to interpret it. */
export function readExifOrientation(bytes: ArrayBuffer): number {
  const view = new DataView(bytes);
  if (view.byteLength < 4 || view.getUint16(0) !== 0xffd8) return 1;
  let offset = 2;
  while (offset + 4 <= view.byteLength) {
    const marker = view.getUint16(offset);
    offset += 2;
    if ((marker & 0xff00) !== 0xff00) break;
    const length = view.getUint16(offset);
    offset += 2;
    if (length < 2 || offset + length - 2 > view.byteLength) break;
    if (
      marker === 0xffe1 &&
      length >= 16 &&
      view.getUint32(offset) === 0x45786966 &&
      view.getUint16(offset + 4) === 0
    ) {
      const tiff = offset + 6;
      const segmentEnd = offset + length - 2;
      const byteOrder = view.getUint16(tiff);
      if (byteOrder !== 0x4949 && byteOrder !== 0x4d4d) return 1;
      const little = byteOrder === 0x4949;
      const get16 = (at: number) => view.getUint16(at, little);
      const get32 = (at: number) => view.getUint32(at, little);
      if (get16(tiff + 2) !== 42) return 1;
      const ifd = tiff + get32(tiff + 4);
      if (ifd < tiff + 8 || ifd + 2 > segmentEnd) return 1;
      const count = get16(ifd);
      for (let i = 0; i < count; i++) {
        const entry = ifd + 2 + i * 12;
        if (entry + 12 > segmentEnd) break;
        if (get16(entry) === 0x0112) {
          const value = get16(entry + 8);
          return value >= 1 && value <= 8 ? value : 1;
        }
      }
    }
    offset += length - 2;
  }
  return 1;
}

export function fingerprintPayload(
  width: number,
  height: number,
  rgba: Uint8ClampedArray,
): Uint8Array {
  const payload = new Uint8Array(8 + rgba.length);
  const view = new DataView(payload.buffer);
  view.setUint32(0, width);
  view.setUint32(4, height);
  payload.set(rgba, 8);
  return payload;
}

export async function sha256Hex(payload: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', payload);
  return [...new Uint8Array(digest)]
    .map((n) => n.toString(16).padStart(2, '0'))
    .join('');
}

function applyOrientation(
  context: CanvasRenderingContext2D,
  orientation: number,
  width: number,
  height: number,
) {
  // Matrix maps raw source coordinates into an orientation-normalized canvas.
  const matrices: Record<
    number,
    [number, number, number, number, number, number]
  > = {
    2: [-1, 0, 0, 1, width, 0],
    3: [-1, 0, 0, -1, width, height],
    4: [1, 0, 0, -1, 0, height],
    5: [0, 1, 1, 0, 0, 0],
    6: [0, 1, -1, 0, height, 0],
    7: [0, -1, -1, 0, height, width],
    8: [0, -1, 1, 0, 0, width],
  };
  if (matrices[orientation]) context.transform(...matrices[orientation]);
}

async function preprocess(
  image: Blob,
  retrySlope?: number,
): Promise<{ blob: Blob; diagnostics: OcrDiagnostics }> {
  const retry = retrySlope !== undefined;
  const angle = retry ? -Math.atan(retrySlope) : 0;
  const maximum = retry ? OCR_RETRY_LONG_EDGE : OCR_MAX_LONG_EDGE;
  const sourceBytes = await image.arrayBuffer();
  const orientation = readExifOrientation(sourceBytes);
  // `none` prevents createImageBitmap from silently applying EXIF before our explicit transform.
  const bitmap = await createImageBitmap(image, {
    imageOrientation: 'none',
  }).catch(() => {
    throw new Error('This photo could not be opened. Try a JPG or PNG.');
  });
  const raw = { width: bitmap.width, height: bitmap.height };
  const oriented = orientedDimensions(raw.width, raw.height, orientation);
  // Leave room for the corners when straightening a tilted photo.
  const sine = Math.abs(Math.sin(angle));
  const cosine = Math.cos(angle);
  const rotatedWidth = Math.ceil(
    oriented.width * cosine + oriented.height * sine,
  );
  const rotatedHeight = Math.ceil(
    oriented.height * cosine + oriented.width * sine,
  );
  const output = calculateOcrDimensions(rotatedWidth, rotatedHeight, maximum);
  if (retry) {
    const scale = Math.min(2, maximum / Math.max(rotatedWidth, rotatedHeight));
    output.width = Math.max(1, Math.round(rotatedWidth * scale));
    output.height = Math.max(1, Math.round(rotatedHeight * scale));
  }
  const canvas = document.createElement('canvas');
  canvas.width = output.width;
  canvas.height = output.height;
  const context = canvas.getContext('2d', { willReadFrequently: true });
  if (!context) {
    bitmap.close();
    throw new Error('This browser cannot prepare the receipt image.');
  }
  context.imageSmoothingEnabled = true;
  context.imageSmoothingQuality = 'high';
  context.fillStyle = '#fff';
  context.fillRect(0, 0, output.width, output.height);
  context.translate(output.width / 2, output.height / 2);
  context.scale(output.width / rotatedWidth, output.height / rotatedHeight);
  context.rotate(angle);
  context.translate(-oriented.width / 2, -oriented.height / 2);
  applyOrientation(context, orientation, raw.width, raw.height);
  context.drawImage(bitmap, 0, 0, raw.width, raw.height);
  bitmap.close();
  context.setTransform(1, 0, 0, 1, 0, 0);
  const pixels = context.getImageData(0, 0, output.width, output.height);
  // Keep the first pass fast. The enlarged pass uses stronger contrast for fine print.
  const contrastBoost = retry ? 1.4 : 1.25;
  for (let i = 0; i < pixels.data.length; i += 4) {
    const grey =
      (77 * pixels.data[i] +
        150 * pixels.data[i + 1] +
        29 * pixels.data[i + 2] +
        128) >>
      8;
    const contrast = Math.max(
      0,
      Math.min(255, Math.round((grey - 128) * contrastBoost + 128)),
    );
    pixels.data[i] = pixels.data[i + 1] = pixels.data[i + 2] = contrast;
  }
  context.putImageData(pixels, 0, 0);
  let fingerprint = 'unavailable';
  try {
    fingerprint = await sha256Hex(
      fingerprintPayload(output.width, output.height, pixels.data),
    );
  } catch {
    /* diagnostics must not abort OCR */
  }
  const blob = await new Promise<Blob>((resolve, reject) =>
    canvas.toBlob(
      (value) =>
        value ? resolve(value) : reject(new Error('Could not prepare image.')),
      'image/png',
    ),
  );
  const file = image instanceof File ? image : undefined;
  return {
    blob,
    diagnostics: {
      sourceFileName: file?.name ?? '(blob)',
      sourceMimeType: image.type || '(unknown)',
      sourceFileSize: image.size,
      originalWidth: raw.width,
      originalHeight: raw.height,
      exifOrientation: orientation,
      orientationTransform: orientationName(orientation),
      normalizedWidth: output.width,
      normalizedHeight: output.height,
      maximumDimension: maximum,
      preprocessingVersion: PREPROCESSING_VERSION,
      ocrLanguage: OCR_LANGUAGE,
      tesseractVersion: TESSERACT_VERSION,
      engineMode: 'OEM 1 (LSTM only)',
      pageSegmentationMode: retry
        ? '6 (uniform block, enhanced image)'
        : OCR_PSM,
      userAgent: navigator.userAgent,
      rawOcrCharacterCount: 0,
      fingerprint,
    },
  };
}

// Prefer scans whose printed values agree. No prices or totals are backfilled
// from the arithmetic, and each candidate comes from just one reading.
function receiptQuality(receipt: Receipt): number {
  const items = reconcileItems(receipt);
  const summary = reconcile(receipt);
  const pricedItems = receipt.items.filter((item) => item.lineTotal !== null);
  const missingCharges = receipt.parseWarnings?.some((warning) =>
    warning.startsWith('Could not read an amount for:'),
  );
  const matches = items.reconciled && summary.reconciled;
  return (
    (matches && pricedItems.length > 0 && !missingCharges ? 1000 : 0) +
    (items.reconciled && pricedItems.length > 0 ? 100 : 0) +
    (summary.reconciled ? 100 : 0) +
    (receipt.grandTotal !== null ? 25 : 0) +
    (receipt.subtotal !== null ? 15 : 0) +
    Math.min(20, pricedItems.length) +
    Math.min(10, receipt.adjustments.length) -
    Math.min(10, receipt.items.length - pricedItems.length)
  );
}

function bestReading(data: { text: string; blocks: Block[] | null }): Receipt {
  const original = parseReceiptText(data.text);
  const rows = reconstructReceiptRows(data.blocks);
  if (!rows) return original;
  const spatial = parseReceiptText(rows);
  return receiptQuality(spatial) > receiptQuality(original)
    ? spatial
    : original;
}

export class LocalOcrReceiptParser implements ReceiptParser {
  async parse(
    image: Blob,
    onProgress?: (update: ParseProgress) => void,
  ): Promise<Receipt> {
    onProgress?.({ stage: 'preparing', progress: 0 });
    const prepared = await preprocess(image);
    onProgress?.({ stage: 'reading', progress: 0 });
    const core = (await simd().catch(() => false)) ? simdCoreUrl : coreUrl;

    let timer: ReturnType<typeof setTimeout> | undefined;
    let worker: Awaited<ReturnType<typeof createWorker>> | undefined;
    let retry = false;
    let closed = false;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () =>
          reject(
            new Error(
              'Receipt scan timed out. Try again with a clearer, closely cropped photo.',
            ),
          ),
        90_000,
      );
    });
    // Tesseract reports some worker initialization errors outside its returned promise.
    const initialization = new Promise<
      Awaited<ReturnType<typeof createWorker>>
    >((resolve, reject) => {
      createWorker(OCR_LANGUAGE, OEM.LSTM_ONLY, {
        workerPath: workerUrl,
        workerBlobURL: false,
        corePath: core,
        langPath: new URL('.', new URL(languageUrl, document.baseURI)).href,
        errorHandler: reject,
        logger(message) {
          if (!closed && message.status === 'recognizing text')
            onProgress?.({
              stage: 'reading',
              progress: retry
                ? 0.65 + message.progress * 0.35
                : message.progress * 0.65,
            });
        },
      }).then((created) => {
        if (closed) void created.terminate();
        else resolve(created);
      }, reject);
    });
    try {
      worker = await Promise.race([initialization, timeout]);
      const recognize = async (blob: Blob, mode: PSM) => {
        await worker!.setParameters({
          tessedit_pageseg_mode: mode,
          preserve_interword_spaces: '1',
        });
        const { data } = await worker!.recognize(blob, {}, { blocks: true });
        return data;
      };
      const first = await Promise.race([
        recognize(prepared.blob, OCR_PAGE_SEGMENTATION_MODE),
        timeout,
      ]);
      let receipt = bestReading(first);
      let input = prepared;
      if (receiptQuality(receipt) < 1000) {
        retry = true;
        onProgress?.({ stage: 'refining', progress: 0.65 });
        try {
          const enhanced = await Promise.race([
            preprocess(image, estimateReceiptSlope(first.blocks)),
            timeout,
          ]);
          const second = bestReading(
            await Promise.race([
              recognize(enhanced.blob, PSM.SINGLE_BLOCK),
              timeout,
            ]),
          );
          if (receiptQuality(second) > receiptQuality(receipt)) {
            receipt = second;
            input = enhanced;
          }
        } catch (error) {
          // Keep editable results from the first pass if refinement fails.
          if (!receipt.rawOcrText?.trim()) throw error;
        }
      }
      onProgress?.({ stage: 'understanding', progress: 1 });
      if (!receipt.rawOcrText?.trim())
        throw new Error(
          'No text was found. Try a closer photo in even lighting.',
        );
      input.diagnostics.rawOcrCharacterCount = receipt.rawOcrText.length;
      receipt.ocrDiagnostics = input.diagnostics;
      receipt.ocrInputImage = input.blob;
      onProgress?.({ stage: 'checking', progress: 1 });
      return receipt;
    } finally {
      closed = true;
      if (timer !== undefined) clearTimeout(timer);
      await worker?.terminate();
    }
  }
}
