import type { FormText } from '../lib/formText';

// A required form's wording, as the signer reads it. The same component shows
// the admin editor's preview, so what an admin publishes is what riders see.
export default function FormDocument({ text, className = '' }: { text: FormText; className?: string }) {
  return (
    <div className={`prose prose-sm max-w-none mb-6 max-h-80 overflow-y-auto border rounded p-4 ${className}`}>
      <h2 className="font-semibold">{text.title}</h2>
      {text.subtitle && <h3 className="font-semibold text-sm">{text.subtitle}</h3>}
      {text.sections.map((section, i) => (
        <div key={i}>
          {section.heading && <h4 className="font-semibold mt-4">{section.heading}</h4>}
          {section.body.map((block, j) =>
            Array.isArray(block) ? (
              <ul key={j} className="list-disc pl-5">
                {block.map((item, k) => (
                  <li key={k}>{item}</li>
                ))}
              </ul>
            ) : (
              <p key={j}>{block}</p>
            ),
          )}
        </div>
      ))}
    </div>
  );
}
