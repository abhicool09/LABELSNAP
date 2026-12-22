import test from 'node:test';
import assert from 'node:assert/strict';
import { PDFDocument, PDFRawStream, PDFName, decodePDFRawStream } from 'pdf-lib';
import { createOptimizedCroppedPdf, createOptimizedA4Sheet } from '../src/lib/cropper/layout.js';

const width = 199;
const height = 160;
const box = { x0: 0, top: 0, x1: width, bottom: height };

async function fixture(color = false) {
  const doc = await PDFDocument.create();
  // A shared image with non-byte-aligned rows and deterministic noise.
  const rgb = new Uint8Array(width * height * 3);
  let seed = 42;
  for (let i = 0; i < rgb.length; i += 3) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    rgb.fill(seed >>> 31 ? 255 : 0, i, i + 3);
  }
  if (color) rgb[1] = 127;
  const image = doc.context.flateStream(rgb, {
    Type: 'XObject', Subtype: 'Image', Width: width, Height: height,
    BitsPerComponent: 8, ColorSpace: 'DeviceRGB',
  });
  const ref = doc.context.register(image);
  for (let i = 0; i < 5; i++) {
    const page = doc.addPage([width, height]);
    page.node.setXObject(PDFName.of('Label'), ref);
    page.node.addContentStream(doc.context.register(doc.context.flateStream('q 199 0 0 160 0 0 cm /Label Do Q')));
  }
  return { file: new Blob([await doc.save()]), rgb };
}

function getImage(doc) {
  const images = doc.context.enumerateIndirectObjects().map(([, obj]) => obj)
    .filter(obj => obj instanceof PDFRawStream && obj.dict.get(PDFName.of('Subtype')) === PDFName.of('Image'));
  assert.equal(images.length, 1);
  return images[0];
}

for (const layout of ['thermal', 'a4']) {
  test(`${layout} shares resources and preserves every barcode pixel`, async () => {
    const { file, rgb } = await fixture();
    const labels = Array.from({ length: 5 }, (_, i) => ({ pageNumber: i + 1, box }));
    const output = await createOptimizedCroppedPdf(file, labels, layout);
    assert.ok(output.size < file.size);
    const doc = await PDFDocument.load(await output.arrayBuffer());
    assert.equal(doc.getPageCount(), layout === 'thermal' ? 5 : 2);
    const image = getImage(doc);
    assert.equal(image.dict.get(PDFName.of('BitsPerComponent')).asNumber(), 1);
    const bits = decodePDFRawStream(image).decode();
    for (let i = 0; i < width * height; i++) {
      const x = i % width;
      const byte = bits[Math.floor(i / width) * Math.ceil(width / 8) + (x >> 3)];
      assert.equal(byte & (128 >> (x % 8)) ? 255 : 0, rgb[i * 3]);
    }
  });
}

test('A4 selection preserves color images and shares them across selected pages', async () => {
  const { file, rgb } = await fixture(true);
  const output = await createOptimizedA4Sheet([2, 5].map(pageNumber => ({ file, pageNumber })), file.size * 2);
  const doc = await PDFDocument.load(await output.arrayBuffer());
  assert.equal(doc.getPageCount(), 1);
  assert.deepEqual(decodePDFRawStream(getImage(doc)).decode(), rgb);
});
