import { useEffect, useRef } from 'react';
import SignaturePadLib from 'signature_pad';

interface Props {
  onChange: (dataUrl: string | null) => void;
}

/**
 * Wraps the `signature_pad` library. onChange fires with a base64 PNG data
 * URL on every stroke end, or null if the pad is cleared/empty — this is
 * what gets stored in form_submissions.signature_data.
 */
export default function SignaturePad({ onChange }: Props) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const padRef = useRef<SignaturePadLib | null>(null);

  useEffect(() => {
    if (!canvasRef.current) return;
    // Explicit white background: signature_pad defaults to a TRANSPARENT
    // canvas with black ink, which is invisible against this site's dark
    // theme (black ink, nothing behind it but the black page). White here
    // also matches the white PDF page these signatures get embedded into
    // (see _shared/generateSignedDocumentPdf.ts) — same paper-like look on
    // screen and in the archived document, not just a bug fix.
    const pad = new SignaturePadLib(canvasRef.current, {
      backgroundColor: 'rgb(255, 255, 255)',
      penColor: 'rgb(0, 0, 0)',
    });
    padRef.current = pad;
    pad.addEventListener('endStroke', () => {
      onChange(pad.isEmpty() ? null : pad.toDataURL('image/png'));
    });
    return () => pad.off();
  }, [onChange]);

  return (
    <div>
      <canvas
        ref={canvasRef}
        className="border border-white/30 rounded w-full h-40 touch-none bg-white"
        width={600}
        height={160}
      />
      <button
        type="button"
        className="text-sm text-brand-cream-muted mt-1"
        onClick={() => {
          padRef.current?.clear();
          onChange(null);
        }}
      >
        Clear
      </button>
    </div>
  );
}
