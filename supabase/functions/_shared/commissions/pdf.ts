// Renders the monthly Port Gamble use-fee report (sent to the county) and the
// internal invoice (sent to QuickBooks) as US Letter PDFs.
// Layout mirrors the legacy Google Docs templates (August 2026 samples).
import { PDFDocument, PDFFont, PDFPage, StandardFonts, rgb } from "npm:pdf-lib@1.17.1";
import { formatDate, formatUsd, type CommissionLine, type CommissionSummary } from "./math.ts";

export interface Party {
  name: string;
  lines: string[]; // e.g. ["Att Scott Snively", "614 Division Street MS-1", "Port Orchard, WA 98366"]
}

export interface ReportPdfInput {
  brandName: string;   // the organization's legal name, or its name
  title: string;       // "Port Gamble Heritage Park Use Fee Report – August 2026"
  summary: CommissionSummary;
  lines: CommissionLine[];
  logoJpg?: Uint8Array;
}

export interface InvoicePdfInput {
  from: Party;
  billTo: Party;
  invoiceNumber: string; // "PG-2026-8"
  invoiceDate: string;   // YYYY-MM-DD
  period: string;        // "August 2026"
  description: string;   // "Port Gamble Heritage Park use fees - August 2026"
  amountCents: number;
}

const PAGE_W = 612;
const PAGE_H = 792;
const MARGIN = 72;
const CONTENT_W = PAGE_W - MARGIN * 2;
const BLACK = rgb(0, 0, 0);
const HEADER_FILL = rgb(0xef / 255, 0xef / 255, 0xef / 255);
const BORDER = 0.75;

interface Fonts { regular: PDFFont; bold: PDFFont; brand: PDFFont }

// author: the organization the document is produced for.
async function newDoc(title: string, author: string) {
  const doc = await PDFDocument.create();
  doc.setTitle(title);
  doc.setAuthor(author);
  const fonts: Fonts = {
    regular: await doc.embedFont(StandardFonts.Helvetica),
    bold: await doc.embedFont(StandardFonts.HelveticaBold),
    // The template uses Playfair Display ExtraBold; embedding it needs @pdf-lib/fontkit + the TTF.
    brand: await doc.embedFont(StandardFonts.TimesRomanBold),
  };
  return { doc, fonts };
}

/** Greedy word wrap to a max width. */
function wrap(text: string, font: PDFFont, size: number, maxWidth: number): string[] {
  const words = text.split(/\s+/).filter(Boolean);
  const out: string[] = [];
  let line = "";
  for (const w of words) {
    const next = line ? `${line} ${w}` : w;
    if (line && font.widthOfTextAtSize(next, size) > maxWidth) {
      out.push(line);
      line = w;
    } else {
      line = next;
    }
  }
  if (line) out.push(line);
  return out.length ? out : [""];
}

/** Draws one bordered table row; returns its height. `top` is the row's top edge. */
function drawRow(
  page: PDFPage, top: number, x: number, widths: number[], cells: string[],
  font: PDFFont, size: number, fill?: ReturnType<typeof rgb>,
): number {
  const pad = 6;
  const leading = size * 1.25;
  const wrapped = cells.map((c, i) => wrap(c, font, size, widths[i] - pad * 2));
  const height = Math.max(...wrapped.map((l) => l.length)) * leading + pad * 2;
  let cx = x;
  widths.forEach((w, i) => {
    page.drawRectangle({
      x: cx, y: top - height, width: w, height,
      color: fill, borderColor: BLACK, borderWidth: BORDER,
    });
    wrapped[i].forEach((ln, j) => {
      page.drawText(ln, { x: cx + pad, y: top - pad - size - j * leading + 1.5, size, font, color: BLACK });
    });
    cx += w;
  });
  return height;
}

export async function renderReportPdf(input: ReportPdfInput): Promise<Uint8Array> {
  const { doc, fonts } = await newDoc(input.title, input.brandName);
  let page = doc.addPage([PAGE_W, PAGE_H]);
  let y = PAGE_H - MARGIN;

  // Logo + brand name
  if (input.logoJpg) {
    const img = await doc.embedJpg(input.logoJpg);
    const size = 116; // 1.61in, as in the template
    page.drawImage(img, { x: MARGIN, y: y - size, width: size, height: size });
    y -= size + 18;
  }
  page.drawText(input.brandName, { x: MARGIN, y: y - 13, size: 14, font: fonts.brand, color: BLACK });
  y -= 13 + 40;

  // Title
  for (const ln of wrap(input.title, fonts.bold, 14, CONTENT_W)) {
    page.drawText(ln, { x: MARGIN, y: y - 14, size: 14, font: fonts.bold, color: BLACK });
    y -= 19;
  }
  y -= 20;

  // Summary block (borderless, bold labels and values)
  const summaryRows: [string, string][] = [
    ["Total Lessons:", String(input.summary.totalLessons)],
    ["Total Lesson Revenue:", formatUsd(input.summary.totalRevenueCents)],
    ["Total Port Gamble Fees:", formatUsd(input.summary.totalFeesCents)],
  ];
  for (const [label, value] of summaryRows) {
    page.drawText(label, { x: MARGIN + 4, y: y - 9.5, size: 9.5, font: fonts.bold, color: BLACK });
    page.drawText(value, { x: MARGIN + 156, y: y - 9.5, size: 9.5, font: fonts.bold, color: BLACK });
    y -= 22;
  }
  y -= 30;

  // Detail table, repeating the header on each new page
  const widths = Array(5).fill(CONTENT_W / 5);
  const header = ["Date", "Order ID", "Product", "Unit Price", "Fee"];
  const drawHeader = () => { y -= drawRow(page, y, MARGIN, widths, header, fonts.bold, 9.5, HEADER_FILL); };
  drawHeader();
  for (const l of input.lines) {
    const cells = [formatDate(l.lessonDate), l.orderRef, l.category, formatUsd(l.unitPriceCents), formatUsd(l.feeCents)];
    if (y - 30 < MARGIN) {
      page = doc.addPage([PAGE_W, PAGE_H]);
      y = PAGE_H - MARGIN;
      drawHeader();
    }
    y -= drawRow(page, y, MARGIN, widths, cells, fonts.regular, 9);
  }

  return await doc.save();
}

export async function renderInvoicePdf(input: InvoicePdfInput): Promise<Uint8Array> {
  const { doc, fonts } = await newDoc(`Invoice ${input.invoiceNumber}`, input.billTo.name);
  const page = doc.addPage([PAGE_W, PAGE_H]);
  const size = 9.5;
  const leading = 12;
  const pad = 8;
  let y = PAGE_H - MARGIN;

  // Header box: From | Bill To | invoice details
  type Run = { label?: string; text: string };
  const columns: Run[][] = [
    [{ label: "From:", text: "" }, { text: input.from.name }, ...input.from.lines.map((t) => ({ text: t }))],
    [{ label: "Bill To:", text: "" }, { text: input.billTo.name }, ...input.billTo.lines.map((t) => ({ text: t }))],
    [
      { label: "Invoice #:", text: input.invoiceNumber },
      { label: "Date:", text: formatDate(input.invoiceDate) },
      { label: "Period:", text: input.period },
    ],
  ];
  const colW = CONTENT_W / 3;
  const boxH = Math.max(...columns.map((c) => c.length)) * leading + pad * 2;
  columns.forEach((runs, i) => {
    const x = MARGIN + colW * i;
    page.drawRectangle({ x, y: y - boxH, width: colW, height: boxH, borderColor: BLACK, borderWidth: BORDER });
    runs.forEach((r, j) => {
      const ty = y - pad - size - j * leading + 1.5;
      let tx = x + pad;
      if (r.label) {
        page.drawText(r.label, { x: tx, y: ty, size, font: fonts.bold, color: BLACK });
        tx += fonts.bold.widthOfTextAtSize(r.label + " ", size);
      }
      if (r.text) page.drawText(r.text, { x: tx, y: ty, size, font: fonts.regular, color: BLACK });
    });
  });
  y -= boxH + 22;

  page.drawText("Invoice", { x: MARGIN, y: y - 14, size: 14, font: fonts.bold, color: BLACK });
  y -= 14 + 20;

  const widths = [276, 120];
  y -= drawRow(page, y, MARGIN, widths, ["Description", "Amount"], fonts.bold, size);
  drawRow(page, y, MARGIN, widths, [input.description, formatUsd(input.amountCents)], fonts.regular, size);

  return await doc.save();
}
