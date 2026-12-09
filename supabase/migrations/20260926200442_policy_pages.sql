-- The policies become pages every organization words for itself.
--
-- Terms and Conditions, the Privacy Policy and the Cancellation Policy were
-- React pages naming Dirt Craft MTB. They become site-wide page templates
-- (form_templates, placement 'page', migration configurable_forms), so each
-- organization gets its own copy, written with its own name, legal name,
-- contact address and mailing address, which its admins can reword and
-- republish like any other form.
--
-- A page is served at /<slug>, so its slug may not be one the app already
-- routes (reserved_page_slugs). The three keep their old addresses.
--
-- Pages marked checkout_acceptance are what a customer agrees to at checkout.
-- The versions they were shown are recorded against the order
-- (order_accepted_documents), so what somebody agreed to can always be
-- produced, whatever the page says later.

-- ─────────────────────────────────────────────
-- Page addresses the app already uses
-- ─────────────────────────────────────────────
-- The first path segment of every route in src/App.tsx, plus what the build
-- serves. A route added there that a page could take belongs here too.
-- /about and /required-forms are not here: a page may take them, and the site
-- shows the page there instead of its built-in one (migration default_site).

create or replace function reserved_page_slugs()
returns text[]
language sql
immutable
as $$
  select array[
    'account', 'admin', 'api', 'assets', 'auth', 'booking', 'calendar', 'cart',
    'check-payments', 'checkout', 'checkout-message', 'coach', 'coaches',
    'commissions', 'confirmation', 'customers', 'dashboard', 'events',
    'forgot-password', 'forms-qr-codes', 'forms-status', 'google-connect', 'lesson-pricing',
    'login', 'manage-riders', 'orders', 'organization-profile', 'packages', 'pages', 'payments',
    'required-forms-popup', 'required-forms-text',
    'scheduling', 'setup', 'sign-up', 'sign-up-success', 'update-password'
  ];
$$;

alter table form_templates
  add constraint form_templates_page_slug_free check (placement <> 'page' or not (slug = any (reserved_page_slugs())));
alter table form_types
  add constraint form_types_page_slug_free check (placement <> 'page' or not (slug = any (reserved_page_slugs())));

-- ─────────────────────────────────────────────
-- Filling a template in with an organization's details
-- ─────────────────────────────────────────────
-- <<org name>>, <<org legal name>> (its name when none is set), <<org email>>
-- and <<org address>> (its mailing address on one line). <<site url>> is left
-- for the page to fill when it is shown: the site's address is a deploy
-- setting (SITE_URL), not something the database knows. _shared/formText.ts
-- and src/lib/formText.ts fill the same placeholders the same way.

create or replace function org_placeholder_values(p_organization_id uuid)
returns table (placeholder text, value text)
language sql
stable
set search_path = public
as $$
  select p.placeholder, p.value
    from organizations o,
         lateral (values
           ('<<org name>>', o.name),
           ('<<org legal name>>', coalesce(o.billing_name, o.name)),
           ('<<org email>>', coalesce(o.contact_email, '')),
           ('<<org address>>', array_to_string(o.billing_address_lines, ', '))
         ) as p(placeholder, value)
   where o.id = p_organization_id;
$$;

create or replace function fill_org_placeholders(p_text text, p_organization_id uuid)
returns text
language plpgsql
stable
set search_path = public
as $$
declare
  v record;
  v_text text := p_text;
begin
  if v_text is null then
    return null;
  end if;
  for v in select * from org_placeholder_values(p_organization_id) loop
    v_text := replace(v_text, v.placeholder, v.value);
  end loop;
  return v_text;
end;
$$;

-- The jsonb form substitutes JSON-escaped values, so a name with a quote or
-- backslash in it cannot break the document.
create or replace function fill_org_placeholders(p_sections jsonb, p_organization_id uuid)
returns jsonb
language plpgsql
stable
set search_path = public
as $$
declare
  v record;
  v_text text := p_sections::text;
begin
  for v in select * from org_placeholder_values(p_organization_id) loop
    v_text := replace(v_text, v.placeholder, substr(to_jsonb(v.value)::text, 2, length(to_jsonb(v.value)::text) - 2));
  end loop;
  return v_text::jsonb;
end;
$$;

create or replace function provide_organization_forms(p_organization_id uuid)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  f record;
begin
  -- Claiming rather than creating matters for the first organization: its
  -- riders' existing signatures point at those row ids, and moving the rows
  -- keeps every one of them valid.
  update form_types ft
     set organization_id = p_organization_id
   where ft.organization_id is null
     and ft.slug in (select slug from form_templates where active)
     and not exists (
       select 1 from form_types mine
        where mine.organization_id = p_organization_id and mine.slug = ft.slug
     );

  insert into form_types (organization_id, slug, name, template_slug, placement, response, validity, checkout_acceptance, position)
  select p_organization_id, t.slug, t.name, t.slug, t.placement, t.response, t.validity, t.checkout_acceptance, t.position
    from form_templates t
   where t.active
     and not exists (
       select 1 from form_types ft
        where ft.organization_id = p_organization_id and ft.slug = t.slug
     );

  for f in
    select ft.id as form_type_id, t.*
      from form_types ft
      join form_templates t on t.slug = ft.template_slug
     where ft.organization_id = p_organization_id
       and not exists (select 1 from form_versions v where v.form_type_id = ft.id)
  loop
    perform publish_form_version(
      f.form_type_id,
      fill_org_placeholders(f.title, p_organization_id),
      fill_org_placeholders(f.subtitle, p_organization_id),
      fill_org_placeholders(f.sections, p_organization_id),
      fill_org_placeholders(f.agreement_label, p_organization_id),
      null
    );
  end loop;
end;
$$;

-- ─────────────────────────────────────────────
-- What a customer agreed to at checkout
-- ─────────────────────────────────────────────

create table order_accepted_documents (
  order_id        uuid not null references orders(id) on delete cascade,
  form_version_id uuid not null references form_versions(id),
  accepted_at     timestamptz not null default now(),
  primary key (order_id, form_version_id)
);

comment on table order_accepted_documents is
  'The page versions (Terms and Conditions, Cancellation Policy…) a customer '
  'agreed to when placing an order. Recorded by the checkout function.';

alter table order_accepted_documents enable row level security;
grant select, insert, update, delete on order_accepted_documents to service_role;

-- ─────────────────────────────────────────────
-- The three policies, as templates
-- ─────────────────────────────────────────────
-- The text of the old pages, with the organization's details as placeholders.
-- Pages may use **bold** and [text](link); the page renders them. Inserting
-- them gives every organization its copy (form_templates_reach_every_organization).

insert into form_templates (slug, name, placement, response, validity, checkout_acceptance, position, title, subtitle, sections, agreement_label)
values
(
  'terms-and-conditions', 'Terms and Conditions', 'page', 'none', null, true, 10,
  '<<org name>> Terms and Conditions',
  'Effective Date: February 7, 2025',
  $tpl$[
  {"heading": null, "body": [
    "Welcome to <<org name>>. By accessing or using our website, booking services, or purchasing coaching lessons, you agree to be bound by the following Terms and Conditions. Please read them carefully before proceeding."
  ]},
  {"heading": "1. Services", "body": [
    "<<org name>> provides mountain bike coaching, clinics, and related services. All services are subject to availability and may be modified or discontinued at any time."
  ]},
  {"heading": "2. Booking and Payment", "body": [
    "Coaching lessons must be booked in advance through our website or by contacting us directly. Full payment is required at the time of booking unless otherwise arranged."
  ]},
  {"heading": "3. Lesson Expiration", "body": [
    "All purchased coaching lessons, whether individual or part of a package, must be used within **one (1) year** from the date of purchase. After this period, any unused lessons will expire and are non-refundable."
  ]},
  {"heading": "4. Cancellation and Rescheduling", "body": [
    "Please review our full [Cancellation Policy](/cancellation-policy) for detailed information. In general:",
    [
      "Cancellations or rescheduling requests must be made within the specified timeframes outlined in the [Cancellation Policy](/cancellation-policy).",
      "Missed sessions without adequate notice may result in forfeiture of the session fee."
    ]
  ]},
  {"heading": "5. Risk and Safety", "body": [
    "Mountain biking is an inherently risky activity. By participating in our coaching sessions, you acknowledge and accept these risks. You are responsible for ensuring your bike and gear are in safe, working condition and for wearing appropriate protective equipment at all times."
  ]},
  {"heading": "6. Liability Waiver", "body": [
    "All participants are required to sign a waiver of liability before the first session. Failure to do so will prevent participation and may result in the forfeiture of your booking."
  ]},
  {"heading": "7. Privacy", "body": [
    "We are committed to protecting your personal information. Please review our [Privacy Policy](/privacy-policy) to understand how we collect, use, and protect your data."
  ]},
  {"heading": "8. Changes to Terms", "body": [
    "<<org name>> reserves the right to update or modify these Terms and Conditions at any time. Changes will be posted on this page with the effective date."
  ]},
  {"heading": "9. Governing Law", "body": [
    "These Terms and Conditions are governed by the laws of the State of Washington, without regard to its conflict of law provisions."
  ]},
  {"heading": "Contact Us", "body": [
    "If you have any questions about these Terms and Conditions, please contact us at:",
    "**<<org legal name>>**, <<org address>> · [<<org email>>](mailto:<<org email>>)"
  ]}
]$tpl$,
  null
),
(
  'privacy-policy', 'Privacy Policy', 'page', 'none', null, false, 11,
  '<<org name>> Privacy Policy',
  'Effective Date: February 7, 2025',
  $tpl$[
  {"heading": null, "body": [
    "<<org name>> is committed to protecting your privacy. This Privacy Policy explains how we collect, use, disclose, and safeguard your information when you visit our website <<site url>> and purchase coaching sessions or interact with our services. Please read this policy carefully. If you do not agree with the terms of this policy, please do not access the site."
  ]},
  {"heading": "1. Information We Collect", "body": [
    "We collect information from you when you:",
    [
      "Visit our website",
      "Book or purchase a coaching session",
      "Fill out a contact form or sign up for our newsletter",
      "Communicate with us via email or other channels"
    ],
    "**Types of data we may collect include:**",
    [
      "**Personal Information:** Your name, email address, phone number, billing address, and other contact details",
      "**Payment Information:** Processed securely by our third-party payment processor; we do not store credit card details",
      "**Booking Details:** Session preferences, date/time, skill level, and related coaching notes",
      "**Technical Data:** IP address, browser type, operating system, referring URLs, and pages visited"
    ]
  ]},
  {"heading": "2. How We Use Your Information", "body": [
    "We use the information we collect to:",
    [
      "Schedule and deliver coaching sessions",
      "Process payments and send receipts",
      "Communicate updates, confirmations, or changes to your sessions",
      "Respond to inquiries and provide customer support",
      "Improve our website, services, and user experience",
      "Send occasional marketing or promotional emails (you may opt out at any time)"
    ]
  ]},
  {"heading": "3. Sharing of Information", "body": [
    "We do **not** sell or rent your personal data to third parties. We may share your data only with:",
    [
      "**Trusted service providers** (e.g., booking platforms, email newsletter providers, payment processors)",
      "**Legal authorities** if required by law or to protect our rights or safety"
    ],
    "All service providers are required to handle your information with care and comply with data protection laws."
  ]},
  {"heading": "4. Cookies and Tracking Technologies", "body": [
    "Our website uses cookies to enhance your experience and analyze usage. You can set your browser to refuse cookies, but this may affect site functionality."
  ]},
  {"heading": "5. Data Security", "body": [
    "We use industry-standard security measures, including SSL encryption and secure servers, to protect your information. While we do our best, no method of transmission or storage is 100% secure."
  ]},
  {"heading": "6. Your Rights and Choices", "body": [
    "You may:",
    [
      "Request access to or correction of your personal data",
      "Withdraw your consent for marketing emails at any time",
      "Request deletion of your personal data (subject to applicable legal obligations)"
    ],
    "To make a request, contact us at: [<<org email>>](mailto:<<org email>>)"
  ]},
  {"heading": "7. Children's Privacy", "body": [
    "We require parental consent for minors to participate in our services."
  ]},
  {"heading": "8. Changes to This Policy", "body": [
    "We may update this Privacy Policy occasionally. We encourage you to review this page periodically for any changes. Continued use of the website after any changes means you accept those updates."
  ]},
  {"heading": "9. Contact Us", "body": [
    "If you have questions or concerns about this Privacy Policy or how your data is handled, please contact us:",
    "**<<org legal name>>**, <<org address>> · [<<org email>>](mailto:<<org email>>)"
  ]}
]$tpl$,
  null
),
(
  'cancellation-policy', 'Cancellation Policy', 'page', 'none', null, true, 12,
  '<<org name>> Cancellation Policy',
  'Effective Date: February 7, 2025',
  $tpl$[
  {"heading": null, "body": [
    "At **<<org name>>**, we understand that unexpected circumstances may arise, leading to scheduling conflicts. However, to maintain the highest quality of instruction and fairness to both our instructors and other clients, we have established the following cancellation policy:"
  ]},
  {"heading": "1. Cancellation Notice Requirement", "body": [
    [
      "Clients must provide a minimum of **24 hours' notice** if they need to cancel or reschedule their lesson.",
      "Cancellations made **less than 24 hours before the scheduled lesson** will result in forfeiture of the lesson without the opportunity to reschedule."
    ]
  ]},
  {"heading": "2. No Cash Refunds Policy", "body": [
    [
      "**<<org name>> does not offer cash refunds** for canceled lessons.",
      "Instead, clients who provide at least 24 hours' notice will receive **a lesson credit** to be used for a future session.",
      "Lesson credits must be used within **60 days** from the original lesson date."
    ]
  ]},
  {"heading": "3. Rescheduling Process", "body": [
    [
      "Clients who cancel with at least 24 hours' notice may reschedule their lesson for a different date, subject to instructor availability.",
      "To reschedule, clients must contact **<<org name>>** by email at [<<org email>>](mailto:<<org email>>) or through our website, <<site url>>."
    ]
  ]},
  {"heading": "4. No-Show Policy", "body": [
    [
      "If a client fails to show up for a scheduled lesson without prior notice, the lesson will be forfeited, and no lesson credit will be issued."
    ]
  ]},
  {"heading": "5. Weather-Related Cancellations", "body": [
    [
      "If a lesson is canceled due to **inclement weather or unsafe riding conditions**, <<org name>> will work with the client to reschedule at no additional cost.",
      "The determination of weather-related cancellations will be made by the **<<org name>>** team, and clients will be notified as soon as possible."
    ]
  ]},
  {"heading": "6. Instructor Cancellations", "body": [
    [
      "In the rare case that <<org name>> needs to cancel a lesson due to an instructor emergency or unforeseen circumstances, clients will be given the option to **reschedule at no additional cost.**"
    ]
  ]},
  {"heading": "7. Agreement to Policy", "body": [
    "By booking a lesson with **<<org name>>**, clients acknowledge and agree to this cancellation policy.",
    "For questions or to reschedule a lesson, please contact us by email at [<<org email>>](mailto:<<org email>>) or through our website, <<site url>>.",
    "Thank you for choosing <<org name>>—we look forward to hitting the trails with you!"
  ]}
]$tpl$,
  null
);
