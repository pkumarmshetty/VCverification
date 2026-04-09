import './bootstrap';

import { vcVerification, vcQrCodeVerification } from 'inji-verify-sdk';
import * as pdfjsLib from 'pdfjs-dist';
import { BrowserQRCodeReader } from '@zxing/browser';
import jsQR from 'jsqr';

// Set the PDF.js worker
pdfjsLib.GlobalWorkerOptions.workerSrc = new URL(
  'pdfjs-dist/build/pdf.worker.mjs',
  import.meta.url
).toString();

const VERIFY_URL = 'https://verify.dev-verifytt.gov.tt/v1/verify/vc-verification';

/**
 * Try to find a QR code using jsQR with multiple binarization thresholds
 */
function jsQRScan(imageData) {
  const { data, width, height } = imageData;

  // Try original
  let code = jsQR(data, width, height);
  if (code) return code.data;

  // Try multiple binarization thresholds
  for (const threshold of [100, 128, 160, 80]) {
    const bw = new Uint8ClampedArray(data.length);
    for (let i = 0; i < data.length; i += 4) {
      const gray = 0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2];
      const val = gray > threshold ? 255 : 0;
      bw[i] = val;
      bw[i + 1] = val;
      bw[i + 2] = val;
      bw[i + 3] = 255;
    }
    code = jsQR(bw, width, height);
    if (code) return code.data;
  }

  // Try inverted
  const inv = new Uint8ClampedArray(data.length);
  for (let i = 0; i < data.length; i += 4) {
    inv[i] = 255 - data[i];
    inv[i + 1] = 255 - data[i + 1];
    inv[i + 2] = 255 - data[i + 2];
    inv[i + 3] = 255;
  }
  code = jsQR(inv, width, height);
  if (code) return code.data;

  return null;
}

/**
 * Scan a canvas for QR code using multiple methods
 */
async function scanCanvasForQR(canvas) {
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  const imageData = ctx.getImageData(0, 0, canvas.width, canvas.height);

  // Ensure alpha channel is fully opaque (fix transparent PDF background)
  for (let i = 3; i < imageData.data.length; i += 4) {
    imageData.data[i] = 255;
  }

  // Try jsQR with multiple thresholds
  let result = jsQRScan(imageData);
  if (result) return result;

  // Try ZXing via data URL as fallback
  try {
    const tmpCanvas = document.createElement('canvas');
    tmpCanvas.width = canvas.width;
    tmpCanvas.height = canvas.height;
    const tmpCtx = tmpCanvas.getContext('2d');
    tmpCtx.putImageData(imageData, 0, 0);

    const codeReader = new BrowserQRCodeReader();
    const decoded = await codeReader.decodeFromImageUrl(tmpCanvas.toDataURL('image/png'));
    if (decoded && decoded.text) return decoded.text;
  } catch (e) { /* zxing failed */ }

  return null;
}

/**
 * Crop a region from a source canvas into a new canvas
 */
function cropCanvas(sourceCanvas, x, y, w, h) {
  const cropped = document.createElement('canvas');
  cropped.width = w;
  cropped.height = h;
  const ctx = cropped.getContext('2d');
  // Fill white background first
  ctx.fillStyle = '#FFFFFF';
  ctx.fillRect(0, 0, w, h);
  ctx.drawImage(sourceCanvas, x, y, w, h, 0, 0, w, h);
  return cropped;
}

/**
 * Render a PDF page to canvas with white background
 */
async function renderPage(page, scale) {
  const viewport = page.getViewport({ scale });
  const canvas = document.createElement('canvas');
  canvas.width = viewport.width;
  canvas.height = viewport.height;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });

  // White background BEFORE rendering (PDFs have transparent background!)
  ctx.fillStyle = '#FFFFFF';
  ctx.fillRect(0, 0, canvas.width, canvas.height);

  await page.render({ canvasContext: ctx, viewport }).promise;
  return canvas;
}

/**
 * Scan a single PDF page for QR codes in various regions
 */
async function scanPageForQR(page, scale) {
  const canvas = await renderPage(page, scale);
  console.log(`Page rendered: ${canvas.width}x${canvas.height} at scale ${scale}`);

  const w = canvas.width;
  const h = canvas.height;
  let qr, cropped;

  // Regions to try (ordered by likelihood of QR location)
  const regions = [
    // Bottom-right area (banners, footers)
    [Math.floor(w * 0.6), Math.floor(h * 0.75), Math.floor(w * 0.4), Math.floor(h * 0.25)],
    // Right-center area (certificates often have QR here)
    [Math.floor(w * 0.55), Math.floor(h * 0.3), Math.floor(w * 0.45), Math.floor(h * 0.45)],
    // Bottom-right quadrant
    [Math.floor(w / 2), Math.floor(h / 2), Math.floor(w / 2), Math.floor(h / 2)],
    // Bottom half
    [0, Math.floor(h / 2), w, Math.floor(h / 2)],
    // Top-right quadrant
    [Math.floor(w / 2), 0, Math.floor(w / 2), Math.floor(h / 2)],
    // Full page
    [0, 0, w, h],
  ];

  for (const [rx, ry, rw, rh] of regions) {
    cropped = cropCanvas(canvas, rx, ry, rw, rh);
    qr = await scanCanvasForQR(cropped);
    if (qr) return qr;
  }

  return null;
}

/**
 * Scan a PDF for QR codes — checks first and last pages at multiple scales.
 */
async function scanPdfForQrCode(file) {
  const arrayBuffer = await file.arrayBuffer();
  const pdf = await pdfjsLib.getDocument({ data: arrayBuffer }).promise;
  console.log(`PDF loaded: ${pdf.numPages} pages`);

  // Pages to check: last page first, then first page, then remaining
  const pageOrder = [pdf.numPages];
  if (pdf.numPages > 1) pageOrder.push(1);
  for (let i = pdf.numPages - 1; i > 1; i--) pageOrder.push(i);

  for (const pageNum of pageOrder) {
    const page = await pdf.getPage(pageNum);
    // Try scales: 3x is usually best, then higher for small QR codes
    for (const scale of [3.0, 4.0, 5.0, 2.0]) {
      console.log(`Scanning page ${pageNum} at scale ${scale}...`);
      const qr = await scanPageForQR(page, scale);
      if (qr) {
        console.log(`QR found on page ${pageNum} at scale ${scale}:`, qr.substring(0, 100) + '...');
        // Remove debug canvas if exists
        const prev = document.getElementById('debugCanvas');
        if (prev) prev.remove();
        return qr;
      }
    }
  }

  return null;
}

function resultView(response) {
  console.log("❌ Not a GraduationCredential");
  statusIcon.textContent = "❌";

  // Check verification status first
  if (response.data.result !== "SUCCESS" || response.data.result === 'INVALID') {
    console.log("❌ Not a GraduationCredential");
    statusIcon.textContent = "❌";
    statusIcon.style.color = "red";

  } else {
    try {
      // Parse the stringified JSON
      const parsedData = JSON.parse(response.data.credential)
      debugger
      console.log(parsedData);

      const credentialSubject = parsedData.credentialSubject;
      console.log(credentialSubject);
      const hasCourses = Array.isArray(credentialSubject.courses) && credentialSubject.courses.length > 0;

      console.log(hasCourses)
      if (hasCourses) {
        console.log("✔️ Credential is GraduationCredential");
        statusIcon.textContent = "✅";
        statusIcon.style.color = "green";
      } else {
        if (credentialSubject.type === "GraduationCredential") {
          console.log("✔️ Credential is GraduationCredential");
          statusIcon.textContent = "✅";
          statusIcon.style.color = "green";
          // Update form fields
          document.getElementById('studentId').value = credentialSubject.studentId || '';
          document.getElementById('major').value = credentialSubject.major || '';
          document.getElementById('graduationDate').value = credentialSubject.graduationDate || '';
          document.getElementById('studentName').value = credentialSubject.studentName || '';
          document.getElementById('degree').value = credentialSubject.degree || '';
          document.getElementById('UIN').value = credentialSubject.UIN || '';
          document.getElementById('type').value = credentialSubject.type || '';
        } else {
          console.log("❌ Not a GraduationCredential");
          statusIcon.textContent = "❌";
          statusIcon.style.color = "red";
        }
      }

    } catch (e) {
      console.error("Error parsing myresult.myresult:", e);
      statusIcon.textContent = "❌";
      statusIcon.style.color = "red";
    }
  }
}
fileInput.addEventListener('change', async (event) => {

  const file = event.target.files[0];
  if (!file) return;

  const statusIcon = document.getElementById('statusIcon');
  statusIcon.textContent = "⏳";
  statusIcon.style.color = "orange";

  let response;

  if (file.type === 'application/pdf') {
    // PDF: render pages, scan for QR code, then verify via QR verification
    console.log("PDF detected, scanning pages for QR code...");
    try {
      const qrText = await scanPdfForQrCode(file);
      if (qrText) {
        console.log("QR code extracted from PDF:", qrText);
        response = await vcQrCodeVerification(qrText, VERIFY_URL);
      } else {
        console.error("No QR code found in any page of the PDF");
        statusIcon.textContent = "❌";
        statusIcon.style.color = "red";
        return;
      }
    } catch (err) {
      console.error("Error scanning PDF:", err);
      statusIcon.textContent = "❌";
      statusIcon.style.color = "red";
      return;
    }
  } else {
    // Image: use the standard vcVerification
    response = await vcVerification(file, VERIFY_URL);
  }

  console.log("Raw response:", response);
  resultView(response);
  console.log(response.data.result)
})

document.addEventListener('DOMContentLoaded', async () => {
  const video = document.getElementById('videoPreview');

  const startBtn = document.getElementById('startScan');

  if (!video || !startBtn) {
    console.error("One or more required elements are missing from the DOM.");
    return;
  }

  const codeReader = new BrowserQRCodeReader();
  let scannedText = "";

  startBtn.addEventListener('click', async () => {
    resultBox.textContent = "Scanning...";
    scannedText = "";

    try {
      const result = await codeReader.decodeOnceFromVideoDevice(undefined, video);
      scannedText = result.text;
      // resultBox.textContent = "QR Code: " + scannedText;

      // Stop the video stream
      if (video.srcObject) {
        const stream = video.srcObject;
        stream.getTracks().forEach(track => track.stop());
        video.srcObject = null;
      }

    } catch (err) {
      // resultBox.textContent = "Error: " + err.message;
      console.error("QR Scan Error:", err);
    }

    if (scannedText) {
      console.log("Scanned QR outside try:", scannedText);

      try {
        let response = await vcQrCodeVerification(scannedText, VERIFY_URL);
        console.log("Raw response:", response.data.result);
        if(response.data.result==="SUCCESS"){
          document.getElementById("qrcodeResult").textContent = "valid credential ✅";
        }
        resultView(response);
      } catch (err) {
        console.error("Validation Error:", err);
      }
    }
  });
});

