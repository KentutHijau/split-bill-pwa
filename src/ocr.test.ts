import { describe, expect, it } from 'vitest';
import {
  calculateOcrDimensions,
  fingerprintPayload,
  OCR_PAGE_SEGMENTATION_MODE,
  OCR_PSM,
  orientedDimensions,
  orientationName,
  readExifOrientation,
  sha256Hex,
  reconstructReceiptRows,
  estimateReceiptSlope,
} from './ocr';
import { PSM } from 'tesseract.js';
import type { Block, Word } from 'tesseract.js';

describe('deterministic OCR preprocessing calculations', () => {
  it('uses receipt-aware single-column segmentation instead of a uniform block', () => {
    expect(OCR_PAGE_SEGMENTATION_MODE).toBe(PSM.SINGLE_COLUMN);
    expect(OCR_PAGE_SEGMENTATION_MODE).not.toBe(PSM.SINGLE_BLOCK);
    expect(OCR_PSM).toContain('variable-size text');
  });
  it('caps the long edge and uses Math.round for the short edge', () => {
    expect(calculateOcrDimensions(4032, 3024)).toEqual({
      width: 2400,
      height: 1800,
    });
    expect(calculateOcrDimensions(1001, 3000)).toEqual({
      width: 801,
      height: 2400,
    });
    expect(calculateOcrDimensions(800, 600)).toEqual({
      width: 800,
      height: 600,
    });
  });

  it('swaps dimensions only for quarter-turn EXIF orientations', () => {
    for (const orientation of [1, 2, 3, 4])
      expect(orientedDimensions(1200, 800, orientation)).toEqual({
        width: 1200,
        height: 800,
      });
    for (const orientation of [5, 6, 7, 8])
      expect(orientedDimensions(1200, 800, orientation)).toEqual({
        width: 800,
        height: 1200,
      });
    expect(orientationName(6)).toBe('rotate 90° clockwise');
  });

  it('defaults non-JPEG input to orientation 1', () => {
    expect(readExifOrientation(new Uint8Array([1, 2, 3, 4]).buffer)).toBe(1);
  });

  it('hashes dimensions and RGBA bytes deterministically', async () => {
    const first = fingerprintPayload(
      1,
      1,
      new Uint8ClampedArray([1, 2, 3, 255]),
    );
    const second = fingerprintPayload(
      1,
      1,
      new Uint8ClampedArray([1, 2, 3, 255]),
    );
    expect(first).toEqual(second);
    expect(await sha256Hex(first)).toBe(await sha256Hex(second));
    expect(
      await sha256Hex(
        fingerprintPayload(2, 1, new Uint8ClampedArray([1, 2, 3, 255])),
      ),
    ).not.toBe(await sha256Hex(first));
  });
  it('reconstructs item and amount words in the same visual row across blocks', () => {
    const word = (text: string, x0: number, y0: number): Word =>
      ({ text, bbox: { x0, y0, x1: x0 + 50, y1: y0 + 14 } }) as Word;
    const blocks = [
      {
        paragraphs: [
          {
            lines: [
              {
                words: [
                  word('1', 20, 100),
                  word('Vegetable', 45, 100),
                  word('Omelet', 120, 100),
                  word('Curry', 180, 100),
                ],
              },
            ],
          },
        ],
      },
      { paragraphs: [{ lines: [{ words: [word('16.50', 500, 101)] }] }] },
    ] as Block[];
    expect(reconstructReceiptRows(blocks)).toBe(
      '1 Vegetable Omelet Curry 16.50',
    );
  });
  it('associates a vertically offset right-column amount with the nearest text baseline', () => {
    const word = (text: string, x0: number, y0: number, height = 14): Word =>
      ({ text, bbox: { x0, y0, x1: x0 + 50, y1: y0 + height } }) as Word;
    const blocks = [
      {
        paragraphs: [
          { lines: [{ words: [word('1', 20, 100), word('Cheese', 60, 100)] }] },
        ],
      },
      {
        paragraphs: [
          {
            lines: [{ words: [word('1', 20, 125), word('Chicken', 60, 125)] }],
          },
        ],
      },
      {
        paragraphs: [
          {
            lines: [
              { words: [word('2.00', 500, 107), word('2.70', 500, 132)] },
            ],
          },
        ],
      },
    ] as Block[];
    expect(reconstructReceiptRows(blocks)).toBe(
      '1 Cheese 2.00\n1 Chicken 2.70',
    );
  });
  it('straightens word positions before matching prices on a slanted receipt', () => {
    const word = (text: string, x0: number, y0: number): Word =>
      ({ text, bbox: { x0, x1: x0 + 30, y0, y1: y0 + 14 } }) as Word;
    const lines = ['Fish', 'Noodle', 'Chicken'].map((name, index) => {
      const y = 100 + index * 25;
      return {
        words: [
          word('1', 20, y),
          word(name, 110, y - 5),
          word('Soup', 220, y - 10),
        ],
        baseline: { x0: 20, x1: 220, y0: y + 14, y1: y + 4 },
        confidence: 92,
      };
    });
    const prices = ['5.00', '6.00', '7.00'].map((price, index) => ({
      words: [word(price, 500, 76 + index * 25)],
    }));
    const blocks = [
      { paragraphs: [{ lines }] },
      { paragraphs: [{ lines: prices }] },
    ] as Block[];
    expect(estimateReceiptSlope(blocks)).toBe(-0.05);
    expect(reconstructReceiptRows(blocks)).toBe(
      '1 Fish Soup 5.00\n1 Noodle Soup 6.00\n1 Chicken Soup 7.00',
    );
  });
});
