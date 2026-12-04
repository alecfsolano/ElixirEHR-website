// Privacy Policy (/privacy-policy). The supplied policy text, in its order; only the layout is ours.
// Sections 2, 3, 4, 5, 6, 8 and 10 were updated (December 2026) to replace the retired Tawk.to live
// chat with the Fitz AI assistant (Microsoft Azure OpenAI) and to name Salesforce and Google
// reCAPTCHA for the site's forms. The Fitz wording is pending legal review before publication.
// Text fields take a string or RichText segments ({ text, strong, href }) — the bold lead-ins mark
// the label wording, and email/phone are made clickable without changing their text.
//
// Blocks: paragraph { text } · list { items } · note { title, paragraphs } (a highlighted notice)
// · address { lines } (a contact block).

const strong = (text) => ({ text, strong: true });
const email = { text: 'info@elixirehr.com', href: 'mailto:info@elixirehr.com' };
const phone = { text: '1-855-647-5382', href: 'tel:+18556475382' };

export const privacyPolicy = {
  title: 'Privacy Policy',
  // Meta description: the policy's opening words, quoted.
  description:
    'Mirketa Inc. (“we,” “us,” or “our”), operating the Elixir brand, respects your privacy. This Privacy Policy explains what personal information we collect through elixirehr.com (the “Site”), how we use and share it, the choices you have, and your rights…',
  intro: [
    'Mirketa Inc. (“we,” “us,” or “our”), operating the Elixir brand, respects your privacy. This Privacy Policy explains what personal information we collect through elixirehr.com (the “Site”), how we use and share it, the choices you have, and your rights under the California Consumer Privacy Act as amended by the CPRA (“CCPA”), the California Invasion of Privacy Act (“CIPA”), the EU and UK General Data Protection Regulation (“GDPR”), and other applicable laws. It should be read together with our Cookie Policy at elixirehr.com/cookie-policy.',
  ],
  scopeNote: {
    title: 'Scope note for healthcare visitors',
    paragraphs: [
      'This Policy governs our public marketing Site only. Protected health information (“PHI”) that we process as a business associate or service provider on behalf of healthcare-provider customers through the Elixir product (EHR, Patient Portal, Billing, Contact Center) is governed by the Health Insurance Portability and Accountability Act (“HIPAA”), our Business Associate Agreements, and our customers’ own privacy notices — not by this Policy. If you are a patient with questions about your medical records, please contact your healthcare provider directly.',
    ],
  },
  sections: [
    {
      id: 'who-we-are',
      title: '1. Who we are and how to contact us',
      blocks: [
        { type: 'paragraph', text: [strong('Controller / business:'), ' Mirketa Inc., operating the Elixir brand.'] },
        {
          type: 'list',
          items: [
            [strong('Postal address:'), ' 11501 Dublin Blvd STE 200, Dublin, CA 94568, USA'],
            [strong('Email:'), ' ', email],
            [strong('Phone:'), ' ', phone],
          ],
        },
      ],
    },
    {
      id: 'information-we-collect',
      title: '2. Information we collect',
      blocks: [
        {
          type: 'list',
          items: [
            [
              strong('Information you provide directly:'),
              ' name, business email, phone number, company/organization, job title, and the content of demo requests (“Take a Test Drive”), contact forms, newsletter sign-ups, and webinar or e-book downloads.',
            ],
            [
              strong('AI assistant conversations:'),
              ' if you use Fitz, our automated website assistant, the messages you type, the page of the Site from which you started the conversation, and your answers to Fitz’s questions (such as your organization type, current EHR or practice-management system, Salesforce use, organization size, primary needs, timeline, and whether you would like our team to follow up). See Section 5.',
            ],
            [
              strong('Information collected automatically:'),
              ' IP address, device and browser type, operating system, referring/exit pages, pages viewed, links clicked, approximate location from IP, and similar usage data collected through cookies and analytics. See Section 4.',
            ],
            [
              strong('Information from third parties:'),
              ' our service providers and publicly available sources, consistent with their terms.',
            ],
          ],
        },
        {
          type: 'note',
          title: 'Sensitive information — please do not submit health information here.',
          paragraphs: [
            'This marketing Site is not part of the Elixir EHR product and is not where patient health information should be entered. We do not ask visitors to submit health information through this Site, and we do not intentionally collect it. If you voluntarily include health-related details in a form or a message to our AI assistant, we limit our use of that information to responding to your inquiry.',
          ],
        },
      ],
    },
    {
      id: 'how-we-use-information',
      title: '3. How we use your information',
      blocks: [
        {
          type: 'list',
          items: [
            'Operate, maintain, secure, and improve the Site;',
            'Respond to your inquiries, questions to our AI assistant, demo requests, and support requests;',
            'Send marketing, newsletters, webinar invitations, and release notes you may opt out of at any time;',
            'Understand how visitors use the Site and measure and improve our content;',
            'Detect, prevent, and address fraud, abuse, security, and technical issues; and',
            'Comply with legal obligations and enforce our terms.',
          ],
        },
      ],
    },
    {
      id: 'cookies',
      title: '4. Cookies, analytics, and tracking technologies',
      blocks: [
        {
          type: 'paragraph',
          text: 'We use cookies and similar technologies, loaded through Google Tag Manager, to operate the Site, remember preferences, and measure traffic. The main third-party technologies are:',
        },
        {
          type: 'list',
          items: [
            [
              strong('Google Analytics'),
              ' — measures how visitors use the Site; sets cookies such as _ga and processes data on Google’s infrastructure.',
            ],
            [
              strong('YouTube (embedded video)'),
              ' — our homepage product overview video is embedded from YouTube, which may set its own cookies when played.',
            ],
            [
              strong('Google reCAPTCHA'),
              ' — protects our contact and demo-request forms from spam and abuse; it is loaded from Google when a form is shown and may set its own cookies and collect device and usage information under Google’s terms.',
            ],
          ],
        },
        {
          type: 'paragraph',
          text: [
            strong('AI assistant session storage.'),
            ' When you use Fitz, our AI assistant (see Section 5), the Site stores a short-lived session code in your browser’s session storage (sessionStorage), together with a simple flag noting that the assistant’s launcher has already been highlighted during your visit. This is browser session storage, not a cookie. It is strictly necessary for the assistant to work and to protect it against automated misuse; it is not a third-party cookie and is not used for advertising or tracking. It is removed when you close the browser tab or end the browsing session.',
          ],
        },
        {
          type: 'paragraph',
          text: [
            strong('Consent and your choices.'),
            ' Non-essential cookies load only after you consent through our cookie banner. You can accept, deny, or choose by category (Functional, Preferences, Statistics, Marketing), and change your choices anytime via the “Cookie settings” link in the footer. We honor the Global Privacy Control (“GPC”) signal as a valid request to opt out of “sale”/“sharing.” See our Cookie Policy for the full list of cookies.',
          ],
        },
      ],
    },
    {
      id: 'ai-assistant',
      title: '5. AI Assistant (Fitz)',
      blocks: [
        {
          type: 'paragraph',
          text: 'Our Site offers Fitz, an automated AI assistant that answers questions about Elixir. Fitz is not a human. Its responses are generated automatically and may contain inaccuracies, so our team verifies information and confirms details with you during any follow-up call.',
        },
        { type: 'paragraph', text: [strong('Information Fitz may receive.'), ' When you use Fitz, it may receive:'] },
        {
          type: 'list',
          items: [
            'The messages you type;',
            'The page of the Site from which you started the conversation; and',
            'Your answers to Fitz’s questions, such as your organization type, current EHR or practice-management system, whether you use Salesforce, organization size, primary needs, timeline, and whether you would like our team to contact you.',
          ],
        },
        {
          type: 'paragraph',
          text: [
            strong('How responses are generated.'),
            ' Fitz’s responses are generated using Microsoft Azure OpenAI Service. Your messages and the related information above are sent to Microsoft, acting as our service provider, to generate each response. By using Fitz, you acknowledge that your messages are processed this way.',
          ],
        },
        {
          type: 'paragraph',
          text: [
            strong('Storage and retention.'),
            ' We do not store the content of your conversation with Fitz on our own servers. The conversation stays in your browser while the tab is open and is cleared when you close the tab. For cost monitoring, we log only the number of AI tokens used for each request; these token-usage logs are kept for 30 days. See Section 8.',
          ],
        },
        {
          type: 'paragraph',
          text: [
            strong('Security and bot protection.'),
            ' To protect Fitz against automated misuse, a short-lived session code is stored in your browser’s session storage and removed when the tab or browsing session closes (see Section 4). The “I’m not a robot” check is completed by your own browser, without a third-party verification provider. Your IP address may be used temporarily to limit how many requests can be made, but it is not stored.',
          ],
        },
        {
          type: 'note',
          title: 'Please do not share patient health information with Fitz',
          paragraphs: [
            'Fitz is for general questions about Elixir. Please do not share protected health information (“PHI”) or other sensitive personal information with Fitz; the same reminder is shown in the assistant itself. If you prefer not to use an automated assistant, please contact us by email or phone instead.',
          ],
        },
        {
          type: 'paragraph',
          text: 'We use the information Fitz receives only to answer your questions and to operate and protect the assistant. We do not use it for advertising.',
        },
      ],
    },
    {
      id: 'sharing',
      title: '6. How we share personal information',
      blocks: [
        {
          type: 'list',
          items: [
            [
              strong('Service providers and processors:'),
              ' analytics and form spam protection (Google), hosting, email/marketing platforms, and security providers, under contracts limiting their use to providing services to us;',
            ],
            [
              strong('Microsoft (Azure OpenAI Service):'),
              ' to generate and process the responses of our AI assistant, Fitz (see Section 5);',
            ],
            [
              strong('Salesforce:'),
              ' to receive and manage the information you submit through our contact and demo-request forms, so our team can respond to you;',
            ],
          ],
        },
        { type: 'paragraph', text: 'We do not sell your personal information for money.' },
      ],
    },
    {
      id: 'sale-and-sharing',
      title: '7. “Sale,” “Sharing,” and targeted advertising',
      blocks: [
        {
          type: 'paragraph',
          text: 'If our tracking technologies are configured to share online identifiers or usage data for cross-context behavioral advertising, you can opt out by',
        },
        {
          type: 'list',
          items: [
            'Rejecting Marketing cookies in our cookie banner; or',
            'We do not knowingly sell or share the personal information of consumers under 16 years of age.',
          ],
        },
      ],
    },
    {
      id: 'retention',
      title: '8. How long we keep information',
      blocks: [
        {
          type: 'paragraph',
          text: 'We retain personal information for as long as needed for the purposes in this Policy, then delete or de-identify it, based on the duration of our relationship with you, the need to respond to inquiries, marketing activity, and legal requirements. Information you submit through our contact forms and demo requests, including information held in Salesforce, follows this approach. Analytics data follows our internal retention schedule and Google’s default retention settings.',
        },
        {
          type: 'paragraph',
          text: [
            strong('AI assistant (Fitz).'),
            ' We do not keep the content of Fitz conversations on our own servers. We keep AI token-usage logs, which record the number of tokens used for each request, for 30 days for cost monitoring. This 30-day period applies only to token-usage logs, not to other information described in this Policy.',
          ],
        },
      ],
    },
    {
      id: 'security',
      title: '9. How we protect information',
      blocks: [
        {
          type: 'paragraph',
          text: 'We maintain administrative, technical, and physical safeguards appropriate to the sensitivity of the information, including HIPAA-aligned safeguards for the Elixir product itself. No method of transmission or storage is completely secure, so we cannot guarantee absolute security.',
        },
      ],
    },
    {
      id: 'third-party-links',
      title: '10. Third-party links',
      blocks: [
        {
          type: 'paragraph',
          text: 'The Site links to third-party sites and services we do not control, including Google and YouTube. Their practices are governed by their own policies.',
        },
      ],
    },
    {
      id: 'changes',
      title: '11. Changes to this Policy',
      blocks: [
        {
          type: 'paragraph',
          text: 'We may update this Policy and will post the updated version with a new effective date and, where required, additional notice.',
        },
      ],
    },
    {
      id: 'contact',
      title: '12. Contact us',
      blocks: [
        {
          type: 'address',
          lines: [
            [strong('Mirketa Inc. (Elixir)')],
            '11501 Dublin Blvd STE 200, Dublin, CA 94568, USA',
            [email],
            [phone],
          ],
        },
      ],
    },
  ],
};
