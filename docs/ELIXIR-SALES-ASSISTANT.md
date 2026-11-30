# Elixir sales assistant

This branch adds a custom visitor assistant ("Fitz", shown as **Ask Fitz**), temporary qualification state, editable demo-request recap and server-side Groq/Azure model adapters. Installing or building the branch does not activate external services.

On the public site the assistant behaves as a consultative Elixir specialist: it answers from approved site knowledge, asks one sharp qualifying question at a time (provider type and setting, size, current system, top pain, timeline), and after it has helped, or on clear buying intent, recommends booking a discovery call. The handoff is a **Book a discovery call** link to `https://www.elixirehr.com/contact-us/` (same tab); in-chat lead submission stays off in production.

## Going live on www.elixirehr.com

Build the production site with these Vite variables (build time, public, never secrets):

| Variable | Value | Effect |
| --- | --- | --- |
| `VITE_ELIXIR_ASSISTANT_MODE` | `hosted` | Shows the launcher and calls same-origin `/api/chat`. Use `off` as the kill switch (no launcher anywhere; the open event then sends visitors to Contact Us). Absent means off in production. |
| `VITE_ELIXIR_LEAD_SUBMISSION_ENABLED` | absent or `false` | Keeps the in-chat request form off. The discovery-call link is the production handoff. |
| `VITE_ELIXIR_HOSTED_PREVIEW_ENABLED` | absent | Only for the `latest` team preview. |

Set these Static Web Apps application settings on the **production** environment (encrypted backend settings; never in a `VITE_` variable, file or command argument):

| Setting | Value |
| --- | --- |
| `ASSISTANT_ENABLED` | `true` (absent or anything else returns a sanitized 503, and the widget shows the discovery-call fallback) |
| `ASSISTANT_PROVIDER` | `groq` or `azure` (default `azure`) |
| `GROQ_API_KEY`, `GROQ_MODEL` | when `groq`; `GROQ_MODEL=openai/gpt-oss-20b` is the tested model |
| `GROQ_FALLBACK_MODELS` | optional: comma-separated Groq models tried in order when the previous one is rate-limited, fails twice or times out (production: `openai/gpt-oss-120b`) |
| `AZURE_OPENAI_ENDPOINT`, `AZURE_OPENAI_DEPLOYMENT`, `AZURE_OPENAI_API_KEY` | when `azure` (production: resource `elixir-website-openai` in RG-Mirketa-Website, eastus2; deployment `fitz-gpt-54-mini`, model gpt-5.4-mini 2026-03-17, GlobalStandard, 100K tokens per minute) |
| `AZURE_OPENAI_STRICT_SCHEMA` | optional, `true` sends the strict reply schema instead of JSON-object mode (production: `true`) |
| `AZURE_OPENAI_REASONING_EFFORT` | optional: `none`, `minimal`, `low` or `medium`; anything else is not sent (production: `low`) |
| `GROQ_API_KEY` + `GROQ_MODEL` with `azure` | optional: when both are set, the Groq models back up the Azure deployment (production: set) |
| `ASSISTANT_KNOWLEDGE_MODE`, `ASSISTANT_REVIEW_ENVIRONMENT` | **absent** in production, so only the approved collection in `api/lib/knowledge.mjs` is used |
| `ASSISTANT_CLIENT_ADDRESS_SOURCE` | **absent** (`auto`, verified below: the second-to-last `x-forwarded-for` hop) |

Deploy `dist/` together with the clean API artifact from `node scripts/prepare-assistant-api.mjs` (Node 22, `/api/*` excluded from the SPA fallback), exactly as for the hosted preview below but against the production environment. A build made with `VITE_ELIXIR_ASSISTANT_MODE=hosted` runs hosted on any host that is not a preview host (`*.azurestaticapps.net`): `www.elixirehr.com`, the bare `elixirehr.com`, another custom domain, or `localhost` serving `dist/`. The resolver does not check the production hostname, so build with `hosted` only for the production deployment. Preview hosts keep their existing sample/`latest` behaviour; in-chat lead submission separately requires the exact origin `https://www.elixirehr.com` (see below). To switch the assistant off quickly, set `ASSISTANT_ENABLED=false` (immediate, widget shows the Contact Us fallback) or rebuild with `VITE_ELIXIR_ASSISTANT_MODE=off` (removes the launcher).

### Verify the client address headers (done 2026-11-19)

The per-client limit is only as good as the address it reads. If it read an edge or proxy hop, every visitor would share one bucket and the whole site would be held to 20 messages per 10 minutes and 60 per day.

**Result, measured once on the hosted `latest` preview on 2026-11-19:**

```
x-azure-clientip=absent; x-client-ip=absent; x-forwarded-for-entries=2; x-forwarded-for-hops=public-v4+port,public-v4+port; probe-match=-2
with a spoofed X-Forwarded-For: 203.0.113.9 ->
x-azure-clientip=absent; x-client-ip=absent; x-forwarded-for-entries=3; x-forwarded-for-hops=public-v4,public-v4+port,public-v4+port; probe-match=-2
```

The edge keeps whatever `x-forwarded-for` the client sent, then appends the visitor address and its own hop, so the visitor is always the **second-to-last** hop (`probe-match=-2`: the tester's own public address, sent in `x-elixir-address-probe`, matched that hop; no address is ever echoed). `auto` reads only that second-to-last hop and never `x-azure-clientip` (the edge does not send it, so a client could set its own), so production needs no `ASSISTANT_CLIENT_ADDRESS_SOURCE` setting. The first hop is client-controlled and the last hop is the edge, so `forwarded-first` and `forwarded-last` must not be used here.

Other values for `ASSISTANT_CLIENT_ADDRESS_SOURCE`: `azure-clientip`, `client-ip`, `forwarded-first`, `forwarded-last`, `forwarded-second-last`, `off` (per-client limit disabled; the per-worker caps and the browser session cap remain).

## Discovery-call handoff and fallbacks

- A slim **Book a discovery call** bar sits at the top of the open assistant and stays in view. When a call is recommended (a demo request, a request to be contacted, or after three answers) the bar carries the recommendation ("See how this would work for you") instead of a separate card, and the latest reply leaves out the standard call sentence, so the call is offered once.
- Only the message list scrolls: a reply taller than the view opens at its first line and the header and bar stay in place. The tailoring form comes right under Fitz's question, before any discovery card.
- A highlighted discovery card appears under the conversation when the visitor reaches the session message cap and whenever the model is unavailable, disabled, rate limited or errors (the bar steps aside then). Every error message is paired with the same link, so there is no dead end. After a visitor declines contact the link stays available but is not pushed.
- Previews and local development keep the editable demo-request recap (`Request a demo`, `Keep exploring`) so the existing review flow can still be tested; it never submits there.

## Cost controls

- **Per visitor session:** the widget allows 12 visitor messages per browser session (sessionStorage, with an in-memory fallback; **Start over** does not reset it). After that the composer is disabled and the discovery card explains the next step; no further model calls are made.
- **Per client address (server):** 20 model-backed messages per 10 minutes and 60 per 24 hours for each address, in a bounded in-memory map (5,000 most recently seen addresses) per API worker. By default (`ASSISTANT_CLIENT_ADDRESS_SOURCE` absent or `auto`) the address is the second-to-last `x-forwarded-for` hop (the only hop when there is one), the visitor address the edge appends; client-supplied hops and a client-sent `x-azure-clientip` are ignored. An operator can pick `azure-clientip`, `client-ip`, `forwarded-first`, `forwarded-last`, `forwarded-second-last` or `off` instead (see **Verify the client address headers**). The per-worker caps are checked first, so a call the worker turns away as busy does not use up the visitor's allowance, and calls the limiter itself rejects are not counted. Over the limit the API returns a sanitized 429 with `Retry-After`; requests without an identifiable address are left to the per-worker caps.
- **Per worker:** every provider has a daily cap. Groq: ten calls/minute, three concurrent, 100/day. Azure: `ASSISTANT_AZURE_PER_MINUTE` per minute (default 30), `ASSISTANT_AZURE_CONCURRENT` at once (default 4) and `ASSISTANT_AZURE_DAILY_CAP` per day (default 300); each is a positive whole number and an invalid value falls back to its default. Production (2026-11-26): 200 per minute, 25 at once, 10,000 per day per worker, with the deployment at 1M tokens per minute; gpt-5.4-mini costs about $0.004–0.008 a reply (Azure retail, global: $0.75 per million input tokens, $4.50 per million output tokens). A full daily cap returns the sanitized 429 with `Retry-After: 3600`; a busy worker says how long to wait (3 seconds when all concurrent slots are taken, the seconds left in the minute when the per-minute cap is reached), and the page waits out a `Retry-After` of 20 seconds or less once, silently, before showing the busy message.
- Greetings with no matching knowledge are answered from a small grounded fallback (platform overview, discovery call and, with page context, the matching product pages) rather than a full retrieval set. Visitor text is never logged.

The Home page funnel's inline answers (below) go through the same `/api/chat` and the same browser session budget, so they are bounded by all of these. All three are per instance and reset on restart; they bound accidental and casual cost, not a determined attacker. A monitored provider budget remains the account-level backstop.

## Inline answers in the Home page funnel

The "What kind of provider are you?" section right below the Home banner (`src/pages/Home/sections/ProviderFunnelSection/`, `src/features/provider-funnel/`) walks a visitor through four static steps: their world, what they need, why Elixir fits, and the next step. The steps themselves cost nothing. Two optional, visitor-started model calls sit on top, both handled by `src/features/provider-funnel/inlineAssistant.mjs`:

- **Tailored answer (Why Elixir step).** **Tailor this to my practice with Fitz** sends the funnel's composed prompt (`composeAssistantPrompt` in `funnelLogic.mjs`: the provider type's intro plus the picked needs) once to `/api/chat`, with the provider type as page context and `/` as the source page. The answer, with its sources, appears under the static points, which stay visible. Going back and forward does not resend; changing the picked needs offers the button again for the new prompt.
- **Question box (Next step).** A small **Ask Fitz a question about your practice** box answers free-form questions inline. Each question carries the earlier inline turns (including the tailored exchange) as context, built by the assistant's own `chatRequest`, so the persona prompt is not duplicated anywhere. The modal assistant (**Ask Fitz a question**, the floating launcher) works as before.
- **Caps.** Each inline call uses one message of the same 12-per-session browser budget as the modal (`discovery.mjs`, sessionStorage key `elixir-assistant-visitor-messages`), and then passes the per-client and per-worker caps above.
- **Fallbacks.** When the assistant is built `off`, the AI controls are not shown; the static points stay and a **Book a discovery call** link takes their place. When a request fails, the points stay and the error is paired with the discovery link and a retry (a failed question stays in the box). When the session budget is spent, nothing is sent; the discovery link replaces the button and the question box.
- **Discovery call on every step.** Steps 1 to 3 show a subtle **Book a discovery call** link; the last step keeps the primary button. All go to https://www.elixirehr.com/contact-us/.
- **What is stored.** Nothing server-side except the in-memory per-address and per-worker counters above, which reset on restart. Visitor text is not logged or saved. In the browser, sessionStorage holds only the visitor message count (`elixir-assistant-visitor-messages`) and the launcher's play-once pulse flag (`elixir-assistant-pulsed`); the inline conversation lives in page memory and is gone on reload, **Start over** or a new provider type. Visitor messages are sent to the configured model provider to produce the answer and are not stored by the site.

The mode comes from the same build setting as the floating assistant (`src/features/sales-assistant/assistantMode.js`), so both switch on and off together.

## Opening the assistant from any page

Any code on the site can open the assistant:

```js
window.dispatchEvent(new CustomEvent('elixir:open-assistant', { detail: { providerType: 'treatment-center', prompt: null } }));
```

`providerType` is one of `online-behavioral-health`, `treatment-center`, `cybhi`, `homecare`, `specialty-clinic`, or `null`; unknown values are ignored. `prompt` is an optional first visitor message: it prefills the input and is never sent automatically. The assistant opens, focuses its input, tailors an untouched greeting, and sends the provider type to the API as page context (a hint, never a visitor-stated qualification fact) and into the demo recap. `openAssistant()` and `listenForOpenAssistant()` in `src/features/sales-assistant/openAssistant.mjs` wrap the same event. The listener is registered after hydration; when the assistant is built `off`, the event sends the visitor to the Contact Us page.

## Try the local preview

```sh
npm ci --ignore-scripts --no-audit --no-fund
npm run dev -- --host 127.0.0.1
```

Open the local site and choose **Ask Fitz**. Development defaults to explicitly labeled sample replies. Product questions, optional qualification, skipping, contact refusal, editable contact/request recap, navigation and restart can be exercised. The preview never sends a model call, CRM submission or booking. It holds conversation/contact state in memory and clears it on refresh. Back/reopen and pending replies preserve contact drafts. A visitor may request a demo after previously declining contact. That preference is included in bounded model context, so history trimming does not erase it.

Production builds default to the assistant being off, including on private-preview hosts. `VITE_ELIXIR_ASSISTANT_MODE=sample` does not enable sample replies on the public production host. Preview hosts use sample replies unless a hosted build also sets `VITE_ELIXIR_HOSTED_PREVIEW_ENABLED=true` and runs on the exact existing `latest` hostname below. `PRIVATE_PREVIEW` remains true for that exception, so CRM and other form submissions remain disabled. `VITE_ELIXIR_ASSISTANT_MODE=off` disables the widget everywhere. A hosted production build must explicitly use `VITE_ELIXIR_ASSISTANT_MODE=hosted`.

## Hosted model adapter

The browser calls same-origin `POST /api/chat`; credentials never enter the browser bundle. The API supports Groq and Azure v1 chat-completions with validated JSON replies. Groq GPT-OSS 20B/120B use strict JSON-schema responses with required, closed objects and nullable unknown qualification fields. This replaces JSON-object mode, which was observed returning Groq HTTP400 `tool_use_failed` for a clinic licensing question with no tools configured. Azure and other Groq models retain JSON-object mode. The selected model must support its configured response format and `max_completion_tokens`. Timeouts, output-length bounds and failure handling still apply.

Clinic headcount does not establish a license count. When approved licensing rules are unavailable, the assistant must ask which staff roles need access and explain that the Elixir team confirms licensing; it must not assume one license per employee or provider.

Required server-side application settings:

- `ASSISTANT_ENABLED=true` — explicit enablement; absent/false disables the endpoint.
- `ASSISTANT_PROVIDER=groq` selects the fixed HTTPS Groq endpoint. The team preview uses `GROQ_MODEL=openai/gpt-oss-20b` and server-only `GROQ_API_KEY`, reusing the authorized Case Rezolver demo account. No account plan was upgraded. The demo's older Llama model was absent from this account's available-model list.
- For the draft-knowledge team test only, both `ASSISTANT_KNOWLEDGE_MODE=review` and `ASSISTANT_REVIEW_ENVIRONMENT=latest` are required. Leave them absent for approved production knowledge.
- Alternatively, `ASSISTANT_PROVIDER=azure` (the default) uses the following Azure settings:
- `AZURE_OPENAI_ENDPOINT` — HTTPS resource root on `*.openai.azure.com` or `*.services.ai.azure.com`.
- `AZURE_OPENAI_DEPLOYMENT` — the actual compatible deployment name.
- `AZURE_OPENAI_API_KEY` — the resource credential, entered through the approved secret/application-settings workflow. Never place it in a `VITE_` variable, command argument, document or chat.

Store the Groq credential in the **latest environment's encrypted backend application settings**. Static Web Apps managed Functions do not support managed identity or Key Vault references. Key Vault charges by operation and is not a permanent free store; using it as a runtime source would require a different backend arrangement. No vault or paid resource is provisioned by this integration. Credential transfer scripts read into process memory and use SSH stdin and HTTPS request bodies; never print values or supply them as command arguments.

`api/local.settings.example.json` gives the Azure Functions settings shape. Actual local settings and environment files are ignored by Git. For the standalone loopback runner, supply settings securely through the environment (or an ignored Node environment file) and use `npm run assistant:api`. The Vite dev server proxies `/api/chat` to `127.0.0.1:7071`. `ASSISTANT_API_PORT` may override the standalone listener; update the local proxy to match if needed.

### Reply finishing rules

Every model reply passes deterministic rules in `finishReply` (`api/lib/hosted-model.mjs`) before a visitor sees it. The closing question is split off first, so body rules never touch it. In the body:

- Sentences judging whether the visitor's timeline is realistic are dropped (including "enough room" and "comfortable"), and one sentence says the team confirms timing during scoping, unless the reply already says timing or the timeline is scoped.
- Sentences making fit, value or usage claims the knowledge never makes are dropped, as long as real content remains. Examples: "sounds like a fit", "is a good fit", "good match", "strongest", "usually helps", "often use".
- Sentences that mostly restate an earlier reply, or an earlier sentence of the same reply (75% or more of the content words), are dropped, and so is a sentence whose content words nearly all (80% or more) come from one earlier reply spread over its sentences. When nothing new is left, Fitz invites the next question instead. Booking sentences are never dropped this way, and neither is a sentence the next one leans on ("They…", "This…").
- Talk about what its information includes is removed: "that list is not included here", a clause or sentence saying something is "not named here", "I do not have … here" and "I can’t list … here". "The site …" at the start of a sentence reads "Elixir …", and "the site does not say" reads "Elixir does not say" (the verb is kept).
- A trailing benefit clause the knowledge never states (", which helps teams…", ", which fits…", ", which is useful when…", ", so teams can … rather than…", "so the handoff is tighter", "so your team can work this school year", "so handoffs stay clear") is removed. If that leaves only a fragment, the whole sentence goes. "Fits … well", "fits a residential program", "that’s a strong fit", "outgrows", "pairs well" and "most agencies use first" count as unsupported judgments (a fit claim followed by "It …" goes too, and "It" then reads "Elixir"), and "I can help map that" counts as an offer.
- A sentence merging the two Business Associate Agreements is restated as the two facts.
- "Elixir team" always reads "the Elixir team".
- A sentence that leans on a dropped one ("That also…") goes with it. A sentence that a following one leans on, even across a paragraph break, is not dropped as a repeat or a judgment.
- A reply that opens by declining ("I can’t…", "I can only help…", for off-topic, clinical or unsafe requests) gets no qualifying question. "I can’t book/schedule…" is not a refusal.
- When the visitor asks where to start, an invented first step ("Start with…", "The first step…") goes, unless it is the only answer left. Licensing and pricing sentences go when the visitor did not ask about price and the reply is not a demo or pricing answer. A leading "Yes." goes when the visitor asks whether Elixir can help.
- Offers ("If you want, I can…") and outcome sentences ("That helps…", "Those pieces help…") the knowledge never states are dropped. "Enough time" counts as a timeline verdict.
- A pricing answer always carries the fact that there is no standard price and the team gives a written quote after scoping.
- Size and organization type the visitor states in passing ("for a group of 12 therapists") count as known, so they are not asked again.
- A patient name the visitor typed after "patient", "client" or "member" reads "that patient". A sentence repeating a date of birth or ID from the visitor's message is dropped.
- The model's own booking sentence ("book a discovery call … in this chat") is replaced by the standard one, so it never implies booking happens in the chat. This happens before the limits below are checked, so a limit is judged on the text the visitor sees.
- Limits the knowledge attaches to a stated fact are added when missing, before any closing booking sentence. A limit is not added to a refusal, and not repeated when an earlier reply already gave it:
  - Part 2 is confirmed with the privacy reviewer.
  - Elixir is not certified to the ONC standardized API criterion.
  - EVV connector availability is confirmed per payer and state (also when a reply talks about submitting or sending EVV data).
  - The 6 to 10 week go-live assumes a small practice on a standard configuration, and larger or multi-program organizations have their timeline scoped with the team (two plain sentences, each added only when missing).
  - The SOC 2 Type II report is Mirketa's, under NDA. A SOC 2 answer naming Mirketa says in place that Mirketa develops and operates Elixir, rather than adding a second SOC 2 sentence ("Mirketa’s SOC 2 Type II report" reads "the SOC 2 Type II report of Mirketa, which develops and operates Elixir,").
  - The AppExchange Security Review is a point-in-time assessment of the application, not a HIPAA assessment.
  - Offline caregiver visit work assumes assigned visits and tasks were downloaded while connected (only for caregivers, visits or check-in, not other offline mentions).
  - The platform BAA is with the platform provider.
- A poem or other unrelated creative text is replaced by the redirect.

Splitting into sentences only happens at punctuation followed by a space, so "OAuth 2.0" and certificate numbers are never cut. Joining the pieces always gives back the original text.

The discovery-call sentence is added on demo intent, on the first message of the provider funnel, or when the visitor's message shows buying intent (pricing, licensing, demo, implementation, migration, switching, go-live or comparing vendors). It is never added in two replies in a row (unless the visitor asks how to book a call or demo), after a refusal, for support or for a referral partner.

The closing question is always the canonical wording from `api/shared/contract.mjs`. The model's chosen field stands while it is still open, because the model can tell when the visitor implied an earlier field without stating it. Otherwise Fitz asks the earliest field in order that the visitor has not answered (including in the same message), skipped or already been asked. A question the model worded its own way is mapped to its field. While that field is open it gets the canonical wording. Once the field is answered, skipped or asked, the next open field is asked instead, so a reworded repeat cannot slip through. A reply that is only a question (a clarification) is left as it is. A knowledge-based answer the model left without a question gets one. A reply with no sources (small talk, off-topic) does not. Facts are recorded only from the visitor's own words. A question about other organizations ("Which treatment centers use Elixir?") is not a fact about the visitor. Partner-program replies, declined contact, support and off-topic replies get no qualifying question.

A reply in another language (more Spanish, French or German function words than English ones) keeps the model's own closing question and gets none of the English insertions. A Spanish reply that cites the knowledge and asks nothing gets the next qualifying question in Spanish.

Also in the body: a sentence that states a rollout order ("would focus on X first"), who controls the data, that the record is not "trapped", that Elixir "works alongside" a named system, or a generalisation such as "often needs" is dropped; a sentence in an English reply that contains a word in a non-Latin script is dropped; a sentence that calls data migration the fixed-scope fee is replaced with the stated fact (an additional one-time fee quoted after scoping); talk about the content as documents ("in one published case", "the published 6 to 10 weeks", "from a named system") is reworded into a plain fact; and a bare "Yes." opening an answer to a fit question is removed. "Quotes" and "quoted" count as the quote limit already being given. A Kipu sync claim gets "How Elixir works with your own Kipu setup is confirmed with the Elixir team."; "within the change window" and "usually scope" count as timeline verdicts; "well within scope" counts as a fit verdict; clock-in offline gets the download note; "Salesforce Security Review" is named the AppExchange Security Review.

Round 19 additions. A migration question the body never answers gets "Migration from your current system is confirmed with the Elixir team, and data migration, where needed, is an additional one-time fee quoted after scoping."; a reply that mentions migration (asked, or folded into the fixed-scope implementation) without the one-time fee gets the fee sentence; and licensing sentences go from the reply to a migration question that does not ask about price. "Can fit", "usually the fastest starting points", "<organizations> use Elixir", "can help teams reduce…", "we can talk through" and "That keeps…" are dropped like the other judgment and outcome sentences. Semicolons become sentence breaks. "ONC-certified security framework" is reworded to certification under the ONC Health IT Certification Program, and "Salesforce licensing is part of the setup" to "whether you need existing Salesforce licenses is confirmed with the Elixir team". A SOC 2 report attached to Elixir is restated in place as Mirketa's, shared under a non-disclosure agreement, so the SOC 2 note is not added a second time. The download note for assigned visits is added only to answers citing the caregiver app or EVV (or citing nothing), and a paraphrased "larger organizations … planned" counts as that limit. Asked which treatment centers use Elixir, a reply naming customers gets "None of the named customers is described as a treatment center, and the treatment-center stories are anonymized."; asked which ONC criteria, a reply naming a criterion gets the pointer to the Elixir Certified Module page. A message naming a weekday or clock time with a booking request or demo intent opens with "I can’t book a time here.", and a meeting time is never kept as the timeline. A current EHR or Salesforce use named only in a question (without "we use", "we have", "our current" and the like) is not captured. A current system the visitor has just named, which the body does not mention, gets "How Elixir works with <system> is confirmed with the Elixir team.". "Yes." opening a reply to a statement (no question mark and no request such as "tell me") is removed. Repeat checks leave out words that carry no point (also, works, then, later, keeps, flow, Elixir and the like), so a padded restatement of an earlier reply is caught.

Round 20 additions. A question about utilization review that the body does not answer gets "Utilization reviews (admission, concurrent and retrospective) share services and documentation with the authorization they justify."; a reply about IOP or PHP gets "IOP and PHP workflow fit is confirmed with the Elixir team." unless it already says so. "Can focus on", "usually matters", "matters most", "which matters when", "switching usually starts with", "like yours" and a sentence opening "For IOP and PHP, it…" are dropped, and so is a judgment that only another judgment leans on. A benefit clause with one modifier word ("so admissions teams can move faster", "reduce handoffs") is removed. A leading clause that repeats an earlier reply is cut from its sentence and the rest kept; a "confirmed with the Elixir team" line about a system an earlier reply already confirmed is dropped. An opening "It also" / "Elixir also" / "Then" left after a drop loses that word. The "Ask me anything else" filler is removed when an acknowledgement is added. A migration question that does not ask about timing gets no go-live timing.

Round 21 additions. A qualifying question the model reworded is dropped when its field is already answered, skipped or asked. Any 6 to 10 weeks figure without "small practice" gets the small-practice condition. The call sentence ends the body unless what follows it is about the call, and the timing note is not given beside the larger-organizations limit. A judgment clause joined by ", and" ("can work alongside a Kipu setup, and …") is cut and the rest of the sentence kept, so a judgment cannot survive by being the only sentence. "That <word> helps", "fits … practices" and "to help prevent …" are dropped, and benefit clauses name billers, clinicians and caregivers too. A partly new sentence loses only its repeated clause, any clause of it. Limits the model already gave in its own words are not added again ("not … treatment centers", migration "quoted separately", "after scoping"); a current-system line is not added when the body already confirms current systems. A migration answer without the confirm line gets it, and the fee only when missing. A message with patient details gets no qualifying question.

Known limit: a repeat reworded so that it shares fewer than 75% of its point words with one earlier sentence (80% with a whole earlier reply) is not caught. The prompt asks the model not to repeat itself.

### When the model's reply fails

A failed model call is tried once more. After a server error or dropped connection the same request is repeated. After a reply the structured mode could not produce (provider HTTP 400/422, empty, truncated or invalid JSON, or an invalid answer) the second call asks for plain text instead, under the same instructions and knowledge; text that starts with the exact `ANSWER:` marker is shown, and so is other text (a looser marker is removed) that reads as a finished answer: at least 20 characters, ending a sentence, not cut off, with no JSON, markup, control tokens, links or bracketed source IDs, and not the model's notes to itself. When unsure, the rules reject it. Either way there are no citations and no extracted facts. A call still open after 12 seconds has hung (a normal reply takes 2-6 seconds) and is tried once more on the same model, within the time left before the fallback reserve. A rate limit and a rejected key are not retried on the same model. With more than one model configured (Azure followed by the Groq models, or `GROQ_FALLBACK_MODELS`), a model that is rate-limited, fails both attempts or times out hands the turn to the next model. A rejected key skips the rest of that provider's models and moves to the next provider; when every provider's key is rejected the visitor gets the 503; each turn ends within 40 seconds, inside the function host's 45-second limit. The response header `X-Assistant-Model` says which model answered: `primary`, `fallback-1` and so on. When every model is rate-limited the visitor gets the 429 with the shortest wait any model asked for.

The site keeps no server logs, so the `/api/chat` response carries a safe reason code: `X-Assistant-Recovered` on a reply the second call saved, `X-Assistant-Failed` on a 503 (both attempts, comma-separated). Codes: `rate-limited` (that model was rate-limited and the next one was tried), `config` (that provider rejected the key and the next provider was tried), `timeout`, `deadline` (no time left for another attempt), `empty`, `truncated`, `invalid-json`, `invalid-reply`, `unmarked` (too short or unfinished), `unmarked-control` (JSON, markup, control tokens or a link), `unmarked-notes` (the model's notes to itself), `reply-control` and `reply-notes` (the same screens applied to every structured or marked answer, which then goes to the plain-text attempt), `network`, `http-<status>` with the provider's own error identifier when it is a plain lower-case word. They never contain provider messages, credentials or visitor text. Each turn keeps 10 seconds back for the next model, so a slow provider cannot use up the time the fallback needs. When Groq backs up Azure, those turns still count against Groq's own per-worker allowance (10 a minute, 100 a day); once it is used up, Azure's own answer (its wait or its error) goes to the visitor. A turn where every model was rate-limited or had its key rejected returns the 429 with the shortest wait.

Without complete configuration the handler returns an unavailable response, not a sample answer. Provider errors and credentials are not returned or logged. The request is bounded to 24 messages, 2,000 characters per user message and 18,000 total conversation characters; requests over 32 KB are rejected. The model call times out after 20 seconds. The browser sends recent bounded context plus structured qualification, while displaying the complete temporary conversation.

## Approved knowledge

The production collection is `api/lib/knowledge.mjs`: 44 entries condensed only from copy already on the site (platform overview, EHR, RCM, AI-assisted billing, behavioral health, addiction treatment, treatment centers, mental health, telehealth, EVV, the caregiver app, Salesforce Field Service EVV, patient portal, Kratu AI, HIPAA/BAA, security, MFA and ONC certification, outpatient clinics, small practices, aesthetic practices, student health/CYBHI, group session notes and group therapy attendance, electronic prior authorization, insurance eligibility verification, denial management, claims processing (CMS-1500/UB-04, superbills), care coordination and consent, care management (CCM, TCM, BHI, CoCM, APCM), care plans and outcomes, value-based care and quality measures, SDOH, the healthcare contact center (intake, admissions, census), interoperability (HL7 v2, FHIR API, C-CDA, EHI export), no-show prediction, Visit Prep, AI clinical documentation (Kratu Co-Pilot), the A/R Agent, Payor Policy Intelligence and AI coding, responsible AI, scheduling and self check-in, chart work (diagnoses, labs, care episodes, supplies), secure messaging, NAATP affiliate membership, the partner referral program and the discovery call). Capabilities shown only in feature videos (`src/posts/video/`) point at the static `/feature-videos/` listing route. Each records its `sourceFile`, owner `Elixir marketing (approved on merge to main)` and `reviewedAt` `2026-11-19`; approval is given by merging to main. Tests check every URL is a real route in `src/App.jsx`, every source file exists, content stays within 3,000 characters and no prices are quoted. When a page changes, update its entry in the same change. Each entry needs `id`, `status: 'approved'`, `owner`, `reviewedAt` (`YYYY-MM-DD`), `title`, HTTPS `url` and `content` (up to 3,000 characters). Drafts are excluded by default. The explicit two-setting `latest` review mode loads `api/lib/review-knowledge.mjs`, small draft summaries with source-file provenance from the current live baseline. The date there records capture, not approval. The UI and model instructions identify this mode as a team test. The retriever scores recent visitor messages against titles, content and per-entry keywords (ignoring stop words; visitor words match whole words, plurals ignored), boosts pages that match the page context, and sends up to four passages, with a small grounded fallback for greetings and qualification-only turns. For the production collection a single incidental content word is not enough to retrieve an entry (minimum score 2), so off-topic questions get the grounded fallback rather than an unrelated product page. `tests/sales-assistant-knowledge-coverage.test.mjs` checks retrieval with realistic visitor questions per capability, off-topic negatives and multi-topic questions.

Existing FAQs can seed draft entries but are not automatically approved. No custom model training is involved. Only source IDs from retrieved entries can become visible links. Qualification extraction is restricted to literal text from the latest visitor message; the review form remains authoritative before any submission.

## CRM and demo requests

The assistant reuses `src/data/webToLead.js` and the existing native Salesforce form/CAPTCHA contract. Shared forms retain their current behavior. The new optional `sourceUrl` override in `WebToLeadFields` preserves a sanitized original product-page URL; arbitrary query strings/fragments are excluded from assistant attribution.

Assistant contact fields are first name, last name, work email and organization, with optional phone and role. Qualification and preferred time/timezone are included in an editable `description`. No new Salesforce custom fields or lead scores are assumed.

To permit real submission, all of these must hold: hosted mode, non-private-preview site, exact origin `https://www.elixirehr.com`, and `VITE_ELIXIR_LEAD_SUBMISSION_ENABLED=true` at build time. The visitor must review the form, complete CAPTCHA and explicitly submit. Leave the flag false until one separately authorized test is confirmed in the CRM by the CRM owner. A thank-you redirect does not prove a lead was saved; the UI does not claim that it does.

There is no live calendar integration in this increment. A preferred demo time is a request, never a reservation. The team must supply its booking provider, owner/calendar and confirmation rules before adding actual meeting creation. Raw chats are not sent to Salesforce; the visitor-approved summary is the handoff.

## Deploying later

### Existing public team preview

The Azure app named `elixir-website-preview` also serves the live custom domain. Its **default/production environment must not be used for testing**. The existing named environment `latest` is the separate public team link: `https://thankful-mud-07aadb71e-latest.westus2.3.azurestaticapps.net`.

To sync a team preview, first verify the live deployed commit/artifact and fetch its current `staticwebapp.config.json` from the owning deployment checkout into a local scratch file. Then run `npm run build:team-preview -- <routing-config.json>`. This builds both client and SSR in preview mode, enables sample assistant replies, disables lead submission, preserves the live routing rules, removes production tracking from every HTML page, adds noindex metadata/headers and disallow robots policy, and adds a CSP blocking submissions and external script/connect targets. The artifact's `preview-info.json` records the live source baseline and feature revision.

That default build remains static and sample-only. For the authorized hosted team test, run `npm run build:team-preview -- <routing-config.json> --hosted`, then `node scripts/prepare-assistant-api.mjs`. The latter creates `work/team-preview-api` using an explicit runtime-file allowlist; **never deploy raw `api/`**, which may contain ignored local credentials. Package the clean API artifact alongside `dist/`. The hosted manifest records `apiIncluded=true`, Node 22 is selected and `/api/*` is excluded from the SPA fallback. The public widget says draft knowledge and requests disabled.

Deploy using the existing authenticated SWA CLI with explicit `--env latest`, the clean `--api-location`, `--api-language node --api-version 22`. Read any deployment credential directly into the deploy process environment; never write it to an artifact or command argument. Backend settings must be read, merged and written exclusively through the `/builds/latest` environment endpoint; preserve unrelated settings. After deployment verify anonymous page/deep-link/asset access, a real same-origin model reply and disabled forms, then recheck that live artifact hashes are unchanged.

Azure HTTP bindings live in `api/chat/function.json`, `api/chat/index.cjs` and `api/host.json`; the dependency-free handler is contained in `api/`. Use a supported Azure Functions Node runtime with native fetch (Node 20 or later; verify current Azure support before deployment). This uses the supported function.json programming model, not the `@azure/functions` registration model.

Deployment must package **both** `dist/` and `api/`; the existing static-only deployment process is not automatically sufficient. Verify the actual Azure host/API deployment path, route behavior and environment settings before release. Do not copy a bare upstream build over an approved protected preview configuration.

Groq admission control caps each API worker at ten calls/minute, three concurrent calls and 100 calls per rolling 24 hours. Azure mode allows `ASSISTANT_AZURE_PER_MINUTE` (default 30) calls/minute, `ASSISTANT_AZURE_CONCURRENT` (default 4) concurrent calls and `ASSISTANT_AZURE_DAILY_CAP` (default 300) calls per rolling 24 hours. Worker restarts reset the counters; they are not a distributed or account-wide budget. Provider 429 responses become a sanitized retryable response with a bounded Retry-After header. The Groq account's quota is shared with the Case Rezolver demo. Before production enablement, configure deployment-level abuse controls and a monitored model budget, verify data processing settings, and review site privacy copy against the actual processing. Operational logs should not contain visitor messages, contacts or credentials.

The feature is on a separate local branch because the existing GOD process may deploy GitHub `main`. The authorized deployment targets the existing named team-test environment only. No workflow, scheduled task or production configuration is changed.

## Verification

```sh
npm test            # every tests/*.test.mjs
npm run lint
npm run build
```

`npm run test:funnel-browser` (`scripts/check-funnel-browser.mjs`) checks the Home page funnel in a headless browser: it starts its own local Vite servers in hosted mode and off mode (or uses `FUNNEL_TEST_URL` and `FUNNEL_OFF_TEST_URL`), picks each of the five provider types, steps through all four steps, checks the discovery-call link on every step, the one-time tailored answer and the inline question box against a mocked `/api/chat`, the error and session-limit fallbacks, and the off-mode fallback. It never calls a model. It uses the same independently installed Playwright as below (`PLAYWRIGHT_MODULE_PATH`, `CHROME_EXECUTABLE`); screenshots go to `work/funnel-check` (`FUNNEL_SCREENSHOT_DIR`).

`tests/golden/provider-questions.json` holds 10 agent-written provider-type questions with expected traits (recommends a discovery call, exactly one follow-up question, cites reviewed knowledge, no invented prices or URLs); they await owner review (`tests/golden/README.md`). `npm run eval:provider-questions` scores them against a live `/api/chat` only when `ELIXIR_EVAL_URL` is set, and skips at no cost otherwise.

`scripts/check-assistant-browser.mjs` checks the local sample flow at desktop/mobile widths, optional qualification, editable recap, original page attribution after navigation, Escape/focus restoration, no browser exceptions and zero model/CRM/calendar requests. It uses an independently installed Playwright package and browser: set `PLAYWRIGHT_MODULE_PATH` and `CHROME_EXECUTABLE` when those are not on the default resolution paths. `ASSISTANT_TEST_URL` and `ASSISTANT_SCREENSHOT_DIR` are optional overrides.

`scripts/check-assistant-hosted-browser.mjs` exercises the hosted UI against a controlled same-origin response fixture: a pending response while a draft is edited, adaptive/null qualification questions, contact refusal and subsequent explicit opt-in. Start a second local Vite instance with `VITE_ELIXIR_ASSISTANT_MODE=hosted` on port 5174 (or set `ASSISTANT_HOSTED_TEST_URL`). This test intercepts `/api/chat` and never calls an actual model.

These automated checks validate the adapter contract using controlled transports. Real Groq smoke checks use synthetic questions without patient or visitor data. CRM delivery and calendar availability are not enabled or verified by this integration.

Provider references: [Groq OpenAI compatibility](https://console.groq.com/docs/openai), [Groq strict structured responses](https://console.groq.com/docs/structured-outputs), [Groq GPT-OSS 20B](https://console.groq.com/docs/model/openai/gpt-oss-20b), [Groq shared rate limits](https://console.groq.com/docs/rate-limits), [encrypted SWA settings](https://learn.microsoft.com/en-us/azure/static-web-apps/application-settings), [managed Functions limitations](https://learn.microsoft.com/en-us/azure/static-web-apps/apis-functions), [Key Vault pricing](https://azure.microsoft.com/en-gb/pricing/details/key-vault/), [Azure chat REST contract](https://learn.microsoft.com/en-us/azure/foundry/openai/latest).
