import { jsPDF } from 'jspdf';
import { PDFDocument } from 'pdf-lib';

const THERMAL_WIDTH = 288;
const THERMAL_HEIGHT = 432;
const A4_WIDTH = 595.28;
const A4_HEIGHT = 841.89;
const POINTS_PER_INCH = 72;
const MIN_TARGET_BYTES = 48 * 1024;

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

  let sourceBlob = null;
  try {
    sourceBlob = await createSourcePdf(sourceFile, detections, layout);
    if (!sourceFile.size || sourceBlob.size <= sourceFile.size) return sourceBlob;
  } catch (error) {
    console.warn('Source-PDF crop output unavailable; using compressed raster PDF.', error);
  }

  if (!fallbackCanvases?.length) {
    if (sourceBlob) return sourceBlob;
    throw new Error('No fallback canvases available for compressed PDF output');
  }

  const targetBytes = sourceFile.size
    ? Math.max(MIN_TARGET_BYTES, Math.floor(sourceFile.size * 0.92))
    : undefined;
  const fallbackBlob = layout === 'thermal'
    ? createThermalPdf(fallbackCanvases, { targetBytes })
    : createA4SheetPdf(fallbackCanvases, { targetBytes });

  if (sourceBlob && sourceBlob.size < fallbackBlob.size) return sourceBlob;
  return fallbackBlob;
}

function createRasterPdf(croppedCanvases, layout, options = {}) {
  const targetBytes = options.targetBytes ? Math.max(MIN_TARGET_BYTES, options.targetBytes) : 0;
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

async function createSourcePdf(sourceFile, detections, layout) {
  const sourceBytes = await sourceFile.arrayBuffer();
  const sourceDoc = await PDFDocument.load(sourceBytes, { ignoreEncryption: true });
  const outputDoc = await PDFDocument.create();
  const pages = sourceDoc.getPages();

  if (layout === 'thermal') {
    for (const detection of detections) {
      const embeddedPage = await embedDetection(outputDoc, pages, detection);
      const page = outputDoc.addPage([THERMAL_WIDTH, THERMAL_HEIGHT]);
      drawEmbeddedPageFit(page, embeddedPage, 0, 0, THERMAL_WIDTH, THERMAL_HEIGHT, 6, false, THERMAL_HEIGHT);
    }
  } else {
    const cellWidth = A4_WIDTH / 2;
    const cellHeight = A4_HEIGHT / 2;
    let page = null;

    for (let i = 0; i < detections.length; i++) {
      if (i % 4 === 0) page = outputDoc.addPage([A4_WIDTH, A4_HEIGHT]);

      const embeddedPage = await embedDetection(outputDoc, pages, detections[i]);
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

  const bytes = await outputDoc.save({
    addDefaultPage: false,
    objectsPerTick: 50,
    useObjectStreams: true,
  });
  return new Blob([bytes], { type: 'application/pdf' });
}

async function embedDetection(outputDoc, sourcePages, detection) {
  const sourcePage = sourcePages[(detection.pageNumber || 1) - 1];
  if (!sourcePage) throw new Error(`Source page ${detection.pageNumber} not found`);

  const rotation = sourcePage.getRotation().angle % 360;
  if (rotation !== 0) {
    throw new Error('Rotated source PDFs use raster compression for safer output.');
  }

  const { width: pageWidth, height: pageHeight } = sourcePage.getSize();
  const bounds = toPdfLibBounds(detection.box, pageWidth, pageHeight);
  return outputDoc.embedPage(sourcePage, bounds);
}

function toPdfLibBounds(box, pageWidth, pageHeight) {
  if (!box) throw new Error('Crop detection is missing a box');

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
