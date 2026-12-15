import { demos } from './demos';
import type { AdjustmentKind, Receipt } from './types';
export type OcrStage =
  'preparing' | 'reading' | 'refining' | 'understanding' | 'checking';
export interface ParseProgress {
  stage: OcrStage;
  progress?: number;
}
export interface ReceiptParser {
  parse(
    image: Blob,
    onProgress?: (update: ParseProgress) => void,
  ): Promise<Receipt>;
}
export class DemoReceiptParser implements ReceiptParser {
  async parse() {
    return structuredClone(demos[0]);
  }
}

const id = (kind: string, index: number) => `ocr-${kind}-${index + 1}`;
// Keep already-decimal amounts intact when OCR separates the decimal point.
const amountToken = String.raw`(?:S?\$\s*)?([−-]?\s*(?:\d{1,3}(?:,\d{3}){1,2}|\d{1,5})\s*[.,]\s*\d{2})`;
const amountAtEnd = new RegExp(
  String.raw`(?<![\d.,])${amountToken}(?=\s*[^\p{L}\p{N}]*$)`,
  'iu',
);
const amountOnly = new RegExp(
  String.raw`^${amountToken}\s*[^\p{L}\p{N}]*$`,
  'iu',
);
// An explicit label gives enough context to tolerate a short OCR-garbage
// suffix without digits.
const amountAfterGrandTotal = new RegExp(
  String.raw`\bgrand\s*total\b\s*[:=–—]?\s*${amountToken}(?=\s*[^\p{L}\p{N}]*$|\s+[^\d\s]{1,8}\s*$)`,
  'iu',
);
const normalizeAmount = (value: string) => {
  const compact = value.replace(/\s/g, '').replace('−', '-');
  const decimal = compact.length - 3;
  const whole = Number(compact.slice(0, decimal).replace(/,/g, ''));
  const cents = Number(compact.slice(-2));
  return whole * 100 + (compact.startsWith('-') ? -cents : cents);
};
const metaLine =
  /\b(?:date|time|tel|phone|receipt|invoice|table|queue|transaction|trans\b|card|visa|master|approval|auth|reference|ref\b|gst\s*(?:reg|no)|postal|postcode|member|loyalty|points|reward|tender|cash|change|cashier|pax|dine\s*in|thank\s*you|please\s*come|address|shift)/i;
const subtotalLabel = /\bsub\s*[-–—]?\s*total\b/i;
const explicitTotalLabel = /\bgrand\s*total\b/i;
const genericTotalLabel =
  /\b(?:amount\s*(?:due|payable)|total\s*due|net\s*total)\b|^\s*[^\p{L}\p{N}]*total\b/iu;
const taxDisclosure =
  /\b(?:gst|tax)\s*(?:reg(?:istration)?|no\b|includ(?:ed|es)?|incl\b|inclusive)\b|\b(?:incl\.?|inclusive of|includes?)\s+(?:\d+(?:\.\d+)?\s*%\s*)?(?:gst|tax)\b/i;
const adjustmentRules: Array<[RegExp, AdjustmentKind]> = [
  [/\b(?:(?:service|svc)\s*(?:charge|chg)s?)\b/i, 'SERVICE'],
  [/\b(?:gst|tax)\b/i, 'TAX'],
  [/\b(?:discount|disc\b|voucher|promo)\b/i, 'DISCOUNT'],
  [/\b(?:rounding|round\s*adj(?:ustment)?)\b/i, 'OTHER'],
];
const modifierLine = /^(?:\d{1,2}\s+)?[*¥￥|~^`'“”]{1,}\s*\p{L}/u;
const itemHeaderLine = /\b(?:qty|quantity)\b.*\bitem\b|\bitem\s+name\b/i;
const malformedAmountAtEnd =
  /(?:S?\$?\s*)?[0-9OIlS]{1,5}[.,][0-9OIlS]{2}\s*[^\p{L}\p{N}]*$/iu;

const cleanMerchantName = (line: string) =>
  line
    // Receipt-edge decoration is often read as a currency glyph plus a run of
    // zeroes. Remove only this unambiguous prefix; retain the merchant wording.
    .replace(/^[^\p{L}\s]*\d{2,}\s+(?=\p{L}{2})/u, '')
    .replace(/\s+[^\p{L}\p{N})\]]+$/u, '')
    .trim();

/** Deterministic precedence: summary/adjustment, metadata/payment, item, ignore. */
export function parseReceiptText(rawText: string): Receipt {
  const lines = rawText
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((line) =>
      line
        .replace(
          /[\s\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]+/g,
          ' ',
        )
        .trim(),
    )
    .filter(Boolean);
  const receipt: Receipt = {
    restaurantName: '',
    items: [],
    adjustments: [],
    subtotal: null,
    grandTotal: null,
    rawOcrText: rawText,
    parseWarnings: [],
  };
  const structural = new Set<number>();
  const itemLines = new Set<number>();
  const itemLineIds = new Map<number, string>();
  const modifierLines = new Set<number>();
  let foundTotal = false;
  let foundExplicitTotal = false;
  let subtotalIndex = lines.length;
  let totalIndex = lines.length;
  const itemHeaderIndex = lines.findIndex((line) => itemHeaderLine.test(line));

  // Summary classification happens first and claims a line permanently.
  lines.forEach((line, index) => {
    if (structural.has(index)) return;
    const explicit = explicitTotalLabel.test(line);
    const subtotal = subtotalLabel.test(line);
    const generic = genericTotalLabel.test(line);
    const disclosure = taxDisclosure.test(line);
    const count = /^\W*total\s+(?:items?|qty|quantity|savings)\b/i.test(line);
    if (count) {
      structural.add(index);
      return;
    }
    const adjustment = disclosure
      ? undefined
      : adjustmentRules.find(([pattern]) => pattern.test(line));
    if (!subtotal && !explicit && !generic && !adjustment) {
      if (disclosure) structural.add(index);
      return;
    }
    structural.add(index);
    const match = explicit
      ? (line.match(amountAfterGrandTotal) ?? line.match(amountAtEnd))
      : line.match(amountAtEnd);
    // OCR sometimes sets the right-aligned amount on the line immediately below.
    const following = match ? undefined : lines[index + 1]?.match(amountOnly);
    if (following) structural.add(index + 1);
    const amountText = match?.[1] ?? following?.[1];
    const amount =
      amountText === undefined ? undefined : normalizeAmount(amountText);
    if (subtotal) {
      subtotalIndex = Math.min(subtotalIndex, index);
      if (amount !== undefined) {
        receipt.subtotal = amount;
        receipt.subtotalSource = 'DETECTED';
      } else
        receipt.parseWarnings!.push(`Could not read an amount for: ${line}`);
      return;
    }
    if ((explicit || generic) && !adjustment) {
      if (amount !== undefined && (explicit || !foundExplicitTotal)) {
        receipt.grandTotal = amount;
        foundTotal = true;
        totalIndex = index;
        if (explicit) foundExplicitTotal = true;
      }
      return;
    }
    if (adjustment && amount !== undefined) {
      const kind = adjustment[1];
      receipt.adjustments.push({
        id: id('adjustment', receipt.adjustments.length),
        label: line.slice(0, match?.index).trim(),
        kind,
        amount: kind === 'DISCOUNT' && amount > 0 ? -amount : amount,
      });
    } else if (adjustment)
      receipt.parseWarnings!.push(`Could not read an amount for: ${line}`);
  });
  receipt.restaurantName = cleanMerchantName(
    lines.find(
      (line, index) =>
        index < 6 &&
        !structural.has(index) &&
        !metaLine.test(line) &&
        !amountAtEnd.test(line) &&
        /[A-Za-z]{2}/.test(line),
    ) ?? '',
  );

  const itemEnd = Math.min(subtotalIndex, totalIndex);
  lines.forEach((line, index) => {
    if (
      index <= itemHeaderIndex ||
      index >= itemEnd ||
      structural.has(index) ||
      metaLine.test(line)
    )
      return;
    const match = line.match(amountAtEnd);
    if (!match) return;
    let description = line
      .slice(0, match.index)
      .replace(/[.·\-\s]+$/, '')
      .trim();
    if (!/[A-Za-z]{2}/.test(description)) return;
    let quantity = 1;
    // Prefer a quantity at the start; permit one short numeric OCR fragment before it.
    const quantityMatch = description.match(
      /^(?:(?:\d{1,2}|[^\p{L}\p{N}]{1,3})\s+)?(\d{1,2})(?:\s*[xX])?\s+(.+)$/u,
    );
    if (quantityMatch) {
      quantity = Number(quantityMatch[1]);
      description = quantityMatch[2];
    }
    description = description.replace(/^[*¥￥|~^`'"“”]+\s*/, '').trim();
    if (!/[A-Za-z]{2}/.test(description) || quantity < 1 || quantity > 99)
      return;
    const lineTotal = normalizeAmount(match[1]);
    if (!Number.isFinite(lineTotal) || lineTotal < 0) return;
    const unitPrice =
      lineTotal % quantity === 0 ? lineTotal / quantity : lineTotal;
    const itemId = id('item', receipt.items.length);
    receipt.items.push({
      id: itemId,
      name: description,
      quantity,
      unitPrice,
      lineTotal,
    });
    itemLines.add(index);
    itemLineIds.set(index, itemId);
    if (lineTotal % quantity !== 0)
      receipt.parseWarnings!.push(
        `Check quantity and unit price for: ${description}`,
      );
  });
  // Preserve a structurally item-like row whose terminal monetary token was
  // OCR-corrupted, without guessing what that amount should have been.
  lines.forEach((line, index) => {
    if (
      index >= itemEnd ||
      structural.has(index) ||
      itemLines.has(index) ||
      metaLine.test(line) ||
      modifierLine.test(line) ||
      itemHeaderIndex < 0 ||
      index <= itemHeaderIndex ||
      !malformedAmountAtEnd.test(line)
    )
      return;
    const name = line
      .replace(malformedAmountAtEnd, '')
      .replace(/^\d{1,2}(?:\s*[xX])?\s+/, '')
      .replace(/^[*¥￥|~^`'"“”]+\s*/, '')
      .trim();
    if (!/[A-Za-z]{2}/.test(name)) return;
    const itemId = id('item', receipt.items.length);
    receipt.items.push({
      id: itemId,
      name,
      quantity: 1,
      unitPrice: null,
      lineTotal: null,
    });
    itemLines.add(index);
    itemLineIds.set(index, itemId);
    receipt.parseWarnings!.push(`Price not detected for item: ${name}`);
  });
  // A quantity-prefixed row in the item table is still evidence for an item
  // when its entire price cell disappeared. Preserve the null rather than
  // dropping the row or reconciling it arithmetically from the subtotal.
  lines.forEach((line, index) => {
    if (
      index >= itemEnd ||
      structural.has(index) ||
      itemLines.has(index) ||
      metaLine.test(line) ||
      modifierLine.test(line) ||
      amountAtEnd.test(line) ||
      itemHeaderIndex < 0 ||
      index <= itemHeaderIndex
    )
      return;
    const match = line.match(/^\d{1,2}(?:\s*[xX])?\s+(.*[A-Za-z]{2}.*)$/);
    if (!match) return;
    const name = match[1].replace(/^[*¥￥|~^`'"“”]+\s*/, '').trim();
    if (!name || /^[-–—_.]+$/.test(name)) return;
    const itemId = id('item', receipt.items.length);
    receipt.items.push({
      id: itemId,
      name,
      quantity: Number(line.match(/^\d{1,2}/)?.[0] ?? 1),
      unitPrice: null,
      lineTotal: null,
    });
    itemLines.add(index);
    itemLineIds.set(index, itemId);
    receipt.parseWarnings!.push(`Price not detected for item: ${name}`);
  });
  // Decoration/indentation plus no amount is structural evidence of an option,
  // not a zero-priced claimable item. Associate only with a preceding item.
  receipt.modifiers = [];
  lines.forEach((line, index) => {
    if (index >= itemEnd || !modifierLine.test(line) || amountAtEnd.test(line))
      return;
    const parentIndex = [...itemLines]
      .filter((candidate) => candidate < index)
      .at(-1);
    receipt.modifiers!.push({
      text: line.replace(/^(?:\d{1,2}\s+)?[*¥￥|~^`'“”]+\s*/u, '').trim(),
      itemId:
        parentIndex === undefined ? undefined : itemLineIds.get(parentIndex),
    });
    modifierLines.add(index);
  });
  receipt.possibleMissedLines = lines.filter(
    (line, index) =>
      index < itemEnd &&
      !structural.has(index) &&
      !itemLines.has(index) &&
      !modifierLines.has(index) &&
      !metaLine.test(line) &&
      !modifierLine.test(line) &&
      !itemHeaderLine.test(line) &&
      index > 0 &&
      /[A-Za-z]{2}/.test(line) &&
      // Merchant/address prose is unlikely to be a missed item unless it is in
      // the item area, which normally begins after a QTY/ITEM header.
      itemHeaderIndex >= 0 &&
      index > itemHeaderIndex,
  );
  const itemSum = receipt.items.reduce(
    (sum, item) => sum + (item.lineTotal ?? 0),
    0,
  );
  if (receipt.subtotal === null)
    receipt.parseWarnings!.push('Receipt subtotal was not detected.');
  else if (
    receipt.items.every((item) => item.lineTotal !== null) &&
    Math.abs(itemSum - receipt.subtotal) > 1
  )
    receipt.parseWarnings!.push(
      `Detected items total S$${(itemSum / 100).toFixed(2)} but receipt subtotal is S$${(receipt.subtotal / 100).toFixed(2)}. One or more items may be missing.`,
    );
  if (!foundTotal || receipt.grandTotal === null)
    receipt.parseWarnings!.push('Receipt total was not detected.');
  if (!receipt.restaurantName)
    receipt.parseWarnings!.push('Merchant name was not confidently detected.');
  if (!receipt.items.length)
    receipt.parseWarnings!.push('No item lines were confidently detected.');
  return receipt;
}
