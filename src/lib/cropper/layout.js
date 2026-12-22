import { jsPDF } from 'jspdf';
import { PDFDocument, PDFName, PDFRawStream, decodePDFRawStream } from 'pdf-lib';

const THERMAL_WIDTH = 288;
const THERMAL_HEIGHT = 432;
const A4_WIDTH = 595.28;
const A4_HEIGHT = 841.89;
const POINTS_PER_INCH = 72;

const RASTER_PRESETS = [
  { dpi: 203, quality: 0.82, compression: 'MEDIUM' },
  { dpi: 180, quality: 0.76, compression: 'FAST' },
  { dpi: 160, quality: 0.7, compression: 'FAST' },
  { dpi: 140, quality: 0.64, compression: 'FAST' },
];

export function createThermalPdf(croppedCanvases, options = {}) {
  if (!croppedCanvases.length) throw new Error('No cropped images provided');
  return createRasterPdf(croppedCanvases, 'thermal', options);
}

export function createA4SheetPdf(croppedCanvases, options = {}) {
  if (!croppedCanvases.length) throw new Error('No cropped images provided');
  return createRasterPdf(croppedCanvases, 'a4', options);
}

export async function createOptimizedCroppedPdf(sourceFile, detections, layout, fallbackCanvases) {
  if (!sourceFile) throw new Error('No source PDF provided');
  if (!detections?.length) throw new Error('No crop detections provided');

  const labels = detections.map(({ pageNumber, box }) => {
    if (!box) throw new Error('Crop detection is missing a box');
    return { pageNumber, box, file: sourceFile };
  });
  return optimizeLabels(labels, layout, fallbackCanvases, sourceFile.size);
}

export function createOptimizedA4Sheet(labels, targetBytes) {
  const canvases = labels.map(label => label.canvas);
  if (!labels.every(label => label.file)) return createA4SheetPdf(canvases, { targetBytes });
  return optimizeLabels(labels, 'a4', canvases, targetBytes);
}

async function optimizeLabels(labels, layout, fallbackCanvases, originalSize) {
  let sourceBlob = null;
  try {
    sourceBlob = await createSourcePdf(labels, layout);
    if (!originalSize || sourceBlob.size <= originalSize) return sourceBlob;
  } catch (error) {
    console.warn('Source-PDF crop output unavailable; using compressed raster PDF.', error);
  }

  if (!fallbackCanvases?.length) {
    if (sourceBlob) return sourceBlob;
    throw new Error('No fallback canvases available for compressed PDF output');
  }

  const targetBytes = originalSize
    ? Math.floor(originalSize * 0.92)
    : undefined;
  const fallbackBlob = layout === 'thermal'
    ? createThermalPdf(fallbackCanvases, { targetBytes })
    : createA4SheetPdf(fallbackCanvases, { targetBytes });

  if (sourceBlob && sourceBlob.size < fallbackBlob.size) return sourceBlob;
  return fallbackBlob;
}

function createRasterPdf(croppedCanvases, layout, options = {}) {
  const targetBytes = options.targetBytes || 0;
  let smallestBlob = null;
  const presets = targetBytes ? RASTER_PRESETS : [RASTER_PRESETS[0]];

  for (const preset of presets) {
    const blob = renderRasterPdf(croppedCanvases, layout, preset);
    if (!smallestBlob || blob.size < smallestBlob.size) smallestBlob = blob;
    if (!targetBytes || blob.size <= targetBytes) return blob;
  }

  return smallestBlob;
}

function renderRasterPdf(croppedCanvases, layout, preset) {
  const doc = createJsPdf(layout);

  if (layout === 'thermal') {
    for (let i = 0; i < croppedCanvases.length; i++) {
      if (i > 0) doc.addPage([THERMAL_WIDTH, THERMAL_HEIGHT], 'portrait');
      drawRasterImageFit(doc, croppedCanvases[i], 0, 0, THERMAL_WIDTH, THERMAL_HEIGHT, 6, false, preset);
    }

    return doc.output('blob');
  }

  const cellWidth = A4_WIDTH / 2;
  const cellHeight = A4_HEIGHT / 2;

  for (let i = 0; i < croppedCanvases.length; i++) {
    const slot = i % 4;
    if (slot === 0 && i > 0) {
      doc.addPage('a4', 'portrait');
    }

    const col = slot % 2;
    const row = Math.floor(slot / 2);
    const x = col * cellWidth;
    const y = row * cellHeight;

    drawRasterImageFit(doc, croppedCanvases[i], x, y, cellWidth, cellHeight, 8, true, preset);
  }

  return doc.output('blob');
}

function createJsPdf(layout) {
  return new jsPDF({
    orientation: 'portrait',
    unit: 'pt',
    format: layout === 'thermal' ? [THERMAL_WIDTH, THERMAL_HEIGHT] : 'a4',
    compress: true,
    putOnlyUsedFonts: true,
  });
}

async function createSourcePdf(labels, layout) {
  const outputDoc = await PDFDocument.create({ updateMetadata: false });
  const groups = new Map();
  labels.forEach((label, index) => {
    if (!groups.has(label.file)) groups.set(label.file, []);
    groups.get(label.file).push({ ...label, index });
  });
  const embeddedPages = [];
  for (const [file, group] of groups) {
    const pages = await embedLabels(outputDoc, file, group);
    group.forEach(({ index }, i) => { embeddedPages[index] = pages[i]; });
  }
  return arrangeLabels(outputDoc, embeddedPages, layout);
}

async function arrangeLabels(outputDoc, embeddedPages, layout) {
  if (layout === 'thermal') {
    for (const embeddedPage of embeddedPages) {
      const page = outputDoc.addPage([THERMAL_WIDTH, THERMAL_HEIGHT]);
      drawEmbeddedPageFit(page, embeddedPage, 0, 0, THERMAL_WIDTH, THERMAL_HEIGHT, 6, false, THERMAL_HEIGHT);
    }
  } else {
    const cellWidth = A4_WIDTH / 2;
    const cellHeight = A4_HEIGHT / 2;
    let page = null;

    for (let i = 0; i < embeddedPages.length; i++) {
      if (i % 4 === 0) page = outputDoc.addPage([A4_WIDTH, A4_HEIGHT]);

      const embeddedPage = embeddedPages[i];
      const slot = i % 4;
      const col = slot % 2;
      const row = Math.floor(slot / 2);
      drawEmbeddedPageFit(
        page,
        embeddedPage,
        col * cellWidth,
        row * cellHeight,
        cellWidth,
        cellHeight,
        8,
        true,
        A4_HEIGHT,
      );
    }
  }

  // Embedding leaves the original content streams alongside the new forms.
  // Copy only reachable objects, keeping shared resources across output pages.
  const compact = await PDFDocument.create({ updateMetadata: false });
  const pages = await compact.copyPages(outputDoc, outputDoc.getPageIndices());
  for (const page of pages) compact.addPage(page);
  compactBinaryImages(compact.context);
  return new Blob([await compact.save()], { type: 'application/pdf' });
}

// Some generators encode black-and-white barcodes as 24-bit RGB.
// Only repack plain images whose pixels are exactly black or white.
function compactBinaryImages(context) {
  for (const [ref, stream] of context.enumerateIndirectObjects()) {
    if (!(stream instanceof PDFRawStream)) continue;
    const get = key => stream.dict.get(PDFName.of(key));
    if (get('Subtype') !== PDFName.of('Image') ||
        get('Filter') !== PDFName.of('FlateDecode') ||
        get('ColorSpace') !== PDFName.of('DeviceRGB') ||
        get('BitsPerComponent')?.toString() !== '8' ||
        ['DecodeParms', 'Decode', 'Mask', 'SMask', 'ImageMask'].some(get)) continue;

    const width = Number(get('Width'));
    const height = Number(get('Height'));
    if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) ||
        width <= 0 || height <= 0 || width * height > 4000000) continue;

    const length = width * height * 3;
    const rgb = decodePDFRawStream(stream).getBytes(length + 1);
    if (rgb.length !== length) continue;
    const bits = packBinaryPixels(rgb, width, height);
    if (!bits) continue;

    const image = context.flateStream(bits);
    if (image.contents.length >= stream.contents.length) continue;
    for (const [key, value] of stream.dict.entries()) {
      if (key !== PDFName.of('Length')) image.dict.set(key, value);
    }
    image.dict.set(PDFName.of('ColorSpace'), PDFName.of('DeviceGray'));
    image.dict.set(PDFName.of('BitsPerComponent'), context.obj(1));
    context.assign(ref, image);
  }
}

function packBinaryPixels(rgb, width, height) {
  // Each PDF scanline starts on a byte boundary.
  const stride = Math.ceil(width / 8);
  const bits = new Uint8Array(stride * height);
  let i = 0;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++, i += 3) {
      const v = rgb[i];
      if ((v !== 0 && v !== 255) || rgb[i + 1] !== v || rgb[i + 2] !== v) return null;
      if (v) bits[y * stride + (x >> 3)] |= 128 >> (x & 7);
    }
  }
  return bits;
}

async function embedLabels(outputDoc, file, detections) {
  const source = await PDFDocument.load(await file.arrayBuffer(), { ignoreEncryption: true });
  const pages = detections.map(({ pageNumber = 1 }) => source.getPage(pageNumber - 1));
  const bounds = pages.map((page, index) => {
    if (page.getRotation().angle % 360 !== 0) {
      throw new Error('Rotated source PDFs use raster compression for safer output.');
    }
    if (!detections[index].box) {
      // Whole-page A4 printing must include visible form fields and annotations.
      if (page.node.Annots()?.size()) throw new Error('Render annotated pages with PDF.js.');
      const { x, y, width, height } = page.getCropBox();
      return { left: x, bottom: y, right: x + width, top: y + height };
    }
    const { width, height } = page.getSize();
    return toPdfLibBounds(detections[index].box, width, height);
  });

  // One copier per input PDF so shared fonts and images are embedded once.
  return outputDoc.embedPages(pages, bounds);
}

function toPdfLibBounds(box, pageWidth, pageHeight) {
  const left = clamp(box.x0, 0, pageWidth);
  const right = clamp(box.x1, left, pageWidth);
  const top = clamp(pageHeight - box.top, 0, pageHeight);
  const bottom = clamp(pageHeight - box.bottom, 0, top);

  if (right - left < 1 || top - bottom < 1) {
    throw new Error('Crop detection produced an empty source-PDF box');
  }

  return { left, right, bottom, top };
}

function drawEmbeddedPageFit(page, embeddedPage, x, y, width, height, margin, alignTop, pageHeight) {
  const { drawX, drawY, drawW, drawH } = getFittedRect(
    embeddedPage.width,
    embeddedPage.height,
    x,
    y,
    width,
    height,
    margin,
    alignTop,
  );

  page.drawPage(embeddedPage, {
    x: drawX,
    y: pageHeight - drawY - drawH,
    width: drawW,
    height: drawH,
  });
}

function drawRasterImageFit(doc, canvas, x, y, width, height, margin, alignTop = false, preset) {
  const { drawX, drawY, drawW, drawH } = getFittedRect(canvas.width, canvas.height, x, y, width, height, margin, alignTop);
  const printableCanvas = resizeCanvasForPrint(canvas, drawW, drawH, preset.dpi);
  const imageData = printableCanvas.toDataURL('image/jpeg', preset.quality);
  doc.addImage(imageData, 'JPEG', drawX, drawY, drawW, drawH, undefined, preset.compression);
}

function getFittedRect(sourceWidth, sourceHeight, x, y, width, height, margin, alignTop = false) {
  const availW = width - margin * 2;
  const availH = height - margin * 2;
  const scale = Math.min(availW / sourceWidth, availH / sourceHeight);
  const drawW = sourceWidth * scale;
  const drawH = sourceHeight * scale;
  const drawX = x + (width - drawW) / 2;
  const drawY = alignTop ? y + margin : y + (height - drawH) / 2;
  return { drawX, drawY, drawW, drawH };
}

function resizeCanvasForPrint(sourceCanvas, drawWidthPt, drawHeightPt, dpi) {
  const maxWidth = Math.max(1, Math.round((drawWidthPt / POINTS_PER_INCH) * dpi));
  const maxHeight = Math.max(1, Math.round((drawHeightPt / POINTS_PER_INCH) * dpi));
  const scale = Math.min(1, maxWidth / sourceCanvas.width, maxHeight / sourceCanvas.height);

  if (scale >= 0.995) {
    return whiteBackedCanvas(sourceCanvas, sourceCanvas.width, sourceCanvas.height);
  }

  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(sourceCanvas.width * scale));
  canvas.height = Math.max(1, Math.round(sourceCanvas.height * scale));
  const ctx = canvas.getContext('2d', { alpha: false });
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(sourceCanvas, 0, 0, canvas.width, canvas.height);
  return canvas;
}

function whiteBackedCanvas(sourceCanvas, width, height) {
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d', { alpha: false });
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, width, height);
  ctx.drawImage(sourceCanvas, 0, 0);
  return canvas;
}

function clamp(value, min, max) {
  return Math.min(Math.max(value, min), max);
}
