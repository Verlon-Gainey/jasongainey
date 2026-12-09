-- An End User License Agreement, as a page every organization words for itself.
--
-- The same approach as the Privacy Policy (migration policy_pages): a
-- site-wide page template (form_templates, placement 'page') with the
-- organization's details as placeholders. Inserting it gives every
-- organization its own copy (form_templates_reach_every_organization), which
-- its admins can reword and republish on the Required Forms Text screen, and
-- the footer's Policies menu lists it.
--
-- Like the Privacy Policy, it is not something a customer ticks at checkout
-- (checkout_acceptance false).

insert into form_templates (slug, name, placement, response, validity, checkout_acceptance, position, title, subtitle, sections, agreement_label)
values
(
  'end-user-license-agreement', 'End User License Agreement', 'page', 'none', null, false, 13,
  '<<org name>> End User License Agreement',
  'Effective Date: November 11, 2026',
  $tpl$[
  {"heading": null, "body": [
    "This End User License Agreement (\"Agreement\") is a legal agreement between you and **<<org legal name>>** (\"<<org name>>\", \"we\", \"us\") for your use of our website <<site url>> and the online services offered through it, including booking, account, and payment features (together, the \"Service\"). By creating an account, booking a session, or otherwise using the Service, you agree to be bound by this Agreement. If you do not agree, do not use the Service."
  ]},
  {"heading": "1. License Grant", "body": [
    "Subject to your compliance with this Agreement, <<org name>> grants you a limited, personal, non-exclusive, non-transferable, revocable license to access and use the Service for your own non-commercial purposes, such as booking and managing coaching sessions for yourself and the riders in your care."
  ]},
  {"heading": "2. Restrictions", "body": [
    "You agree not to:",
    [
      "Copy, modify, distribute, sell, or lease any part of the Service",
      "Reverse engineer, decompile, or attempt to extract the source code of the Service, except where the law expressly permits it",
      "Use the Service to violate any law or the rights of others",
      "Interfere with or disrupt the Service, its servers, or its security features",
      "Access the Service by automated means, such as bots or scrapers, without our written permission",
      "Share your account credentials or use another person's account without their permission"
    ]
  ]},
  {"heading": "3. Your Account", "body": [
    "You are responsible for keeping your login details confidential and for all activity under your account. Please provide accurate information and keep it up to date, and tell us promptly at [<<org email>>](mailto:<<org email>>) if you believe your account has been used without your permission."
  ]},
  {"heading": "4. Ownership", "body": [
    "The Service, including its content, design, text, photos, videos, logos, and software, is owned by <<org name>> or its licensors and is protected by copyright, trademark, and other laws. This Agreement grants you a license to use the Service, not ownership of it, and all rights not expressly granted are reserved."
  ]},
  {"heading": "5. Your Content", "body": [
    "Information you submit through the Service, such as rider details and signed forms, remains yours. You grant <<org name>> permission to use it as needed to provide the Service, as described in our [Privacy Policy](/privacy-policy)."
  ]},
  {"heading": "6. Third-Party Services", "body": [
    "The Service relies on third-party providers, such as payment processors and calendar services. Your use of those features may also be subject to their terms, and <<org name>> is not responsible for services it does not control."
  ]},
  {"heading": "7. Purchases and Bookings", "body": [
    "Bookings and purchases made through the Service are governed by our [Terms and Conditions](/terms-and-conditions) and [Cancellation Policy](/cancellation-policy)."
  ]},
  {"heading": "8. Updates and Availability", "body": [
    "We may update, change, suspend, or discontinue any part of the Service at any time. We do not guarantee that the Service will always be available, uninterrupted, or free of errors."
  ]},
  {"heading": "9. Termination", "body": [
    "This license remains in effect until ended by you or us. We may suspend or end your access to the Service if you breach this Agreement. You may stop using the Service at any time. Sections 4, 10, 11, and 13 survive termination."
  ]},
  {"heading": "10. Disclaimer of Warranties", "body": [
    "The Service is provided **\"as is\" and \"as available\"**, without warranties of any kind, express or implied, including warranties of merchantability, fitness for a particular purpose, and non-infringement, to the fullest extent permitted by law."
  ]},
  {"heading": "11. Limitation of Liability", "body": [
    "To the fullest extent permitted by law, <<org name>> will not be liable for any indirect, incidental, special, consequential, or punitive damages, or any loss of data, arising from your use of, or inability to use, the Service. This section concerns the website and online services; the risks of riding are covered by the waiver every rider signs before their first session."
  ]},
  {"heading": "12. Changes to This Agreement", "body": [
    "We may update this Agreement from time to time. Changes will be posted on this page with a new effective date. Continued use of the Service after any change means you accept the updated Agreement."
  ]},
  {"heading": "13. Governing Law", "body": [
    "This Agreement is governed by the laws of the State of Washington, without regard to its conflict of law provisions."
  ]},
  {"heading": "Contact Us", "body": [
    "If you have any questions about this Agreement, please contact us at:",
    "**<<org legal name>>**, <<org address>> · [<<org email>>](mailto:<<org email>>)"
  ]}
]$tpl$,
  null
);

-- A site that is already built gets a page showing it, the way the first-run
-- setup (create_default_site) builds one for each document. A site with no
-- pages yet gets it from that setup, or from the seed.
do $$
declare
  v_page pages;
begin
  if not exists (select 1 from pages)
     or exists (select 1 from page_sections where settings ->> 'document' = 'end-user-license-agreement') then
    return;
  end if;

  v_page := create_page(free_page_slug('end-user-license-agreement', 'page'), 'End User License Agreement', 'document', null, null, null, 'draft');
  update page_sections ps set settings = jsonb_build_object('document', 'end-user-license-agreement')
    from section_templates st
   where st.key = ps.section_template_key and st.kind = 'document' and ps.page_id = v_page.id;
  update pages set status = 'published' where id = v_page.id;
end;
$$;
