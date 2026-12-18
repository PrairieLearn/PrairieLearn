import { PDFDocument, PDFName, PDFNumber, degrees } from 'pdf-lib';
import { expect, test } from 'vitest';

import { prepareMarkupPage } from './export-pdf.js';

test('expands only the occupied margins in the rotated page coordinate system', async () => {
  const pdf = await PDFDocument.create();
  const page = pdf.addPage([600, 800]);
  page.setCropBox(30, 40, 540, 720);
  page.setRotation(degrees(90));
  page.node.set(PDFName.of('UserUnit'), PDFNumber.of(2));
  const viewport = {
    transform: [0, 2, 2, 0, -80, -60],
    rotation: 90,
    width: 1440,
    height: 1080,
    viewBox: [30, 40, 570, 760],
  };
  prepareMarkupPage(page, viewport, { left: 0, right: 0, top: 0, bottom: 0 });
  expect(page.getMediaBox()).toEqual({ x: 0, y: 0, width: 600, height: 800 });

  const [a, b, c, d, x, y] = prepareMarkupPage(page, viewport, {
    left: 120,
    right: 60,
    top: 0,
    bottom: 20,
  });
  const expanded = { x: 30, y: -20, width: 550, height: 810 };
  expect(page.getCropBox()).toEqual(expanded);
  expect(page.getMediaBox()).toEqual(expanded);
  expect(page.getRotation().angle).toBe(90);
  expect(page.node.lookup(PDFName.of('UserUnit'), PDFNumber).asNumber()).toBe(2);
  expect([x, y]).toEqual([580, -20]);
  expect([x + a + c, y + b + d]).toEqual([30, 790]);
});
