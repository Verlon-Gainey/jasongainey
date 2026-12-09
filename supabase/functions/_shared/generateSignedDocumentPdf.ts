// Generates the permanent, exact-copy-as-signed PDF for a signed form (the
// waiver, the consent form, or any other the organization requires) — legal text + rider info + signature composited
// into one archival document. Generated once at submission time and never
// regenerated, so it stays accurate even if the legal text is edited
// later (see migration 0003's comment for why this matters).
//
// pdf-lib is pure TS/JS with no native dependencies, which is what makes
// it usable in a Deno Edge Function — a headless-browser approach
// (Puppeteer etc.) isn't viable here since there's no browser binary
// available in this runtime.

import { PDFDocument, StandardFonts, rgb, PDFFont, PDFPage } from 'npm:pdf-lib@1.17.1';
import type { FormText } from './formText.ts';

interface GeneratePdfParams {
  /** What the signer did: ticked the statement, or approved/declined it. */
  response: 'acknowledge' | 'choice';
  riderName: string;
  riderEmail: string;
  signedAt: Date;
  signatureDataUrl: string; // "data:image/png;base64,..."
  isMinor: boolean;
  parentName?: string;
  parentEmail?: string;
  mediaConsentApproved?: boolean; // the answer, for a 'choice' form
  ipAddress?: string | null;
  // The form_versions row that was signed.
  text: FormText;
  version: number;
}

const MARGIN = 50;
const PAGE_WIDTH = 612; // US Letter
const PAGE_HEIGHT = 792;
const CONTENT_WIDTH = PAGE_WIDTH - MARGIN * 2;

export async function generateSignedDocumentPdf(params: GeneratePdfParams): Promise<Uint8Array> {
  const pdfDoc = await PDFDocument.create();
  const font = await pdfDoc.embedFont(StandardFonts.Helvetica);
  const boldFont = await pdfDoc.embedFont(StandardFonts.HelveticaBold);

  let page = pdfDoc.addPage([PAGE_WIDTH, PAGE_HEIGHT]);
  let y = PAGE_HEIGHT - MARGIN;

  function newPageIfNeeded(neededSpace: number) {
    if (y - neededSpace < MARGIN) {
      page = pdfDoc.addPage([PAGE_WIDTH, PAGE_HEIGHT]);
      y = PAGE_HEIGHT - MARGIN;
    }
  }

  function drawWrappedText(text: string, options: { font: PDFFont; size: number; gapAfter: number; bullet?: boolean }) {
    const { font: f, size, gapAfter, bullet } = options;
    const indent = bullet ? 14 : 0;
    const maxWidth = CONTENT_WIDTH - indent;
    const words = text.split(' ');
    let line = '';

    const lines: string[] = [];
    for (const word of words) {
      const candidate = line ? `${line} ${word}` : word;
      if (f.widthOfTextAtSize(candidate, size) > maxWidth && line) {
        lines.push(line);
        line = word;
      } else {
        line = candidate;
      }
    }
    if (line) lines.push(line);

    for (const [i, l] of lines.entries()) {
      newPageIfNeeded(size + 4);
      const prefix = bullet && i === 0 ? '•  ' : bullet ? '   ' : '';
      page.drawText(prefix + l, {
        x: MARGIN + indent,
        y,
        size,
        font: f,
        color: rgb(0, 0, 0),
      });
      y -= size + 4;
    }
    y -= gapAfter;
  }

  // Title / subtitle
  drawWrappedText(params.text.title, { font: boldFont, size: 16, gapAfter: params.text.subtitle ? 4 : 14 });
  if (params.text.subtitle) drawWrappedText(params.text.subtitle, { font: boldFont, size: 10, gapAfter: 14 });

  // Legal text sections
  for (const section of params.text.sections) {
    if (section.heading) {
      newPageIfNeeded(20);
      drawWrappedText(section.heading, { font: boldFont, size: 11, gapAfter: 4 });
    }
    for (const para of section.body) {
      if (Array.isArray(para)) {
        for (const item of para) {
          drawWrappedText(item, { font, size: 9, gapAfter: 2, bullet: true });
        }
        y -= 4;
      } else {
        drawWrappedText(para, { font, size: 9, gapAfter: 8 });
      }
    }
  }

  // Signature block
  newPageIfNeeded(180);
  y -= 10;
  page.drawLine({
    start: { x: MARGIN, y },
    end: { x: PAGE_WIDTH - MARGIN, y },
    thickness: 0.5,
    color: rgb(0.7, 0.7, 0.7),
  });
  y -= 20;

  drawWrappedText(`Rider name: ${params.riderName}`, { font, size: 10, gapAfter: 4 });
  drawWrappedText(`Rider email: ${params.riderEmail}`, { font, size: 10, gapAfter: 4 });
  drawWrappedText(`Signed: ${params.signedAt.toISOString()}`, { font, size: 10, gapAfter: 4 });
  drawWrappedText(`Form version: ${params.version}`, { font, size: 10, gapAfter: 4 });
  if (params.ipAddress) {
    drawWrappedText(`IP address: ${params.ipAddress}`, { font, size: 10, gapAfter: 4 });
  }
  if (params.isMinor) {
    drawWrappedText(`Signed by parent/guardian: ${params.parentName} (${params.parentEmail})`, {
      font,
      size: 10,
      gapAfter: 4,
    });
  }
  // What the signer affirmed, in the version's own words.
  if (params.response === 'choice') {
    drawWrappedText(
      `${params.text.agreement_label}: ${params.mediaConsentApproved ? 'I approve' : 'I do not approve'}`,
      { font, size: 10, gapAfter: 4 },
    );
  } else {
    drawWrappedText(`Checked: "${params.text.agreement_label}"`, { font, size: 10, gapAfter: 4 });
  }

  y -= 10;
  drawWrappedText(params.isMinor ? 'Parent Signature:' : 'Rider Signature:', {
    font: boldFont,
    size: 10,
    gapAfter: 8,
  });

  try {
    const base64 = params.signatureDataUrl.split(',')[1] ?? params.signatureDataUrl;
    const pngBytes = Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
    const pngImage = await pdfDoc.embedPng(pngBytes);
    const imgWidth = 200;
    const imgHeight = (pngImage.height / pngImage.width) * imgWidth;
    newPageIfNeeded(imgHeight + 10);
    page.drawImage(pngImage, { x: MARGIN, y: y - imgHeight, width: imgWidth, height: imgHeight });
    y -= imgHeight + 10;
  } catch (e) {
    console.error('Failed to embed signature image in PDF:', e);
    drawWrappedText('[signature image could not be embedded]', { font, size: 9, gapAfter: 4 });
  }

  return pdfDoc.save();
}
