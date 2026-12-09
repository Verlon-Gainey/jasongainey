import { Fragment, type ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { SITE_URL } from '../lib/siteUrl';
import { plainTextToBody, SITE_URL_PLACEHOLDER, type FormBlock, type FormText } from '../lib/formText';

// A website page's wording (a form with placement 'page', such as the Terms
// and Conditions), as the public reads it. The admin editor previews pages
// with it too, so what an admin publishes is what the site shows.
//
// Page text may use a little markup, since policies link to one another and
// emphasise their terms: **bold**, *italic*, [text](link), a paragraph
// starting "### " is a subheading, and one starting "> " is a quotation. A link starting "/"
// is another page of this site; linkSearch (e.g. "?org=…") is kept on it, so
// one organization's Terms link to that same organization's Cancellation
// Policy. <<site url>> becomes this site's address.
export default function PageDocument({ text, linkSearch = '' }: { text: FormText; linkSearch?: string }) {
  return (
    <>
      {text.sections.map((section, i) => (
        <Fragment key={i}>
          {section.heading && <h3>{inline(section.heading, linkSearch)}</h3>}
          <Blocks blocks={section.body} linkSearch={linkSearch} />
        </Fragment>
      ))}
    </>
  );
}

// A link may come out empty when a placeholder had nothing to fill it with
// (an organization with no contact email): it is left out, not shown broken.
// A section's text, as page sections store it: paragraphs separated by a
// blank line, "- " bullets, and the same **bold** and [text](link).
export function RichText({ text, linkSearch = '' }: { text: string | null | undefined; linkSearch?: string }) {
  if (!text?.trim()) return null;
  return <Blocks blocks={plainTextToBody(text)} linkSearch={linkSearch} />;
}

// A line of text with its **bold**, *italic* and links, and no paragraphs:
// a title or headline.
export function InlineText({ text, linkSearch = '' }: { text: string | null | undefined; linkSearch?: string }) {
  if (!text) return null;
  return <>{inline(text, linkSearch)}</>;
}

function Blocks({ blocks, linkSearch }: { blocks: FormBlock[]; linkSearch: string }) {
  return (
    <>
      {blocks.map((block, j) =>
        Array.isArray(block) ? (
          <ul key={j}>
            {block.map((item, k) => (
              <li key={k}>{inline(item, linkSearch)}</li>
            ))}
          </ul>
        ) : block.startsWith('### ') ? (
          <h3 key={j}>{inline(block.slice(4), linkSearch)}</h3>
        ) : block.startsWith('> ') ? (
          <blockquote key={j}>{inline(block.slice(2), linkSearch)}</blockquote>
        ) : (
          <p key={j}>{inline(block, linkSearch)}</p>
        ),
      )}
    </>
  );
}

const inline = (value: string, linkSearch: string) =>
  renderInline(value.split(SITE_URL_PLACEHOLDER).join(SITE_URL.replace(/^https?:\/\//, '')), linkSearch);

const TOKEN = /\*\*(.+?)\*\*|\[([^\]]*)\]\(([^)\s]*)\)|\*([^*\s][^*]*?)\*/g;

function renderInline(value: string, linkSearch: string): ReactNode[] {
  const out: ReactNode[] = [];
  let last = 0;
  for (const match of value.matchAll(TOKEN)) {
    if (match.index! > last) out.push(value.slice(last, match.index));
    const [, bold, label, href, italic] = match;
    const key = out.length;
    if (italic !== undefined) {
      out.push(<em key={key}>{renderInline(italic, linkSearch)}</em>);
    } else if (bold === undefined && (!label || !href || href === 'mailto:')) {
      // An empty link: nothing to show.
    } else if (bold !== undefined) {
      out.push(<strong key={key}>{renderInline(bold, linkSearch)}</strong>);
    } else if (href.startsWith('/')) {
      out.push(
        <Link key={key} to={href + (href.includes('?') ? '' : linkSearch)}>
          {label}
        </Link>,
      );
    } else if (/^(https?:|mailto:)/.test(href)) {
      out.push(
        <a key={key} href={href} {...(href.startsWith('http') ? { target: '_blank', rel: 'noreferrer' } : {})}>
          {label}
        </a>,
      );
    } else {
      // Anything else isn't a link this page will follow.
      out.push(label);
    }
    last = match.index! + match[0].length;
  }
  if (last < value.length) out.push(value.slice(last));
  return out;
}
