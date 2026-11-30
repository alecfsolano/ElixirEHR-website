import { useEffect, useId, useRef, useState } from 'react';
import { solveChallenge } from './humanSession.mjs';

// The site's reCAPTCHA v2 site key, set at build time together with the API's
// ASSISTANT_RECAPTCHA_SECRET. Without it the check is the self-hosted click-to-verify step.
const RECAPTCHA_SITE_KEY = import.meta.env.VITE_ELIXIR_RECAPTCHA_SITE_KEY ?? '';
const RECAPTCHA_SCRIPT = 'https://www.google.com/recaptcha/api.js?render=explicit';

let recaptchaLoad = null;
function loadRecaptcha() {
  recaptchaLoad ??= new Promise((resolve, reject) => {
    if (window.grecaptcha?.render) { resolve(window.grecaptcha); return; }
    const script = document.createElement('script');
    script.src = RECAPTCHA_SCRIPT;
    script.async = true;
    script.onload = () => window.grecaptcha.ready(() => resolve(window.grecaptcha));
    script.onerror = () => { recaptchaLoad = null; reject(new Error('The check could not load.')); };
    document.head.append(script);
  });
  return recaptchaLoad;
}

/**
 * The quick human check the assistant asks for now and then (api/lib/human-check.mjs). `check`
 * is the server's request; `onProof` receives the proof to resend the held message with.
 * `classes` maps card, heading, text, button and note to the host's own styles; `renderButton`
 * lets a host draw the verify button with its own button component.
 */
export default function HumanCheck({ check, onProof, classes = {}, headingLevel = 3, renderButton }) {
  const [status, setStatus] = useState('idle');
  const widget = useRef(null);
  const controller = useRef(null);
  const proofHandler = useRef(onProof);
  proofHandler.current = onProof;
  const recaptcha = check.method === 'recaptcha';
  const Heading = `h${headingLevel}`;
  const headingId = useId();

  useEffect(() => { setStatus('idle'); }, [check.challenge]);
  useEffect(() => () => controller.current?.abort(), []);
  useEffect(() => {
    if (!recaptcha || !RECAPTCHA_SITE_KEY || !widget.current) return undefined;
    let cancelled = false;
    const host = widget.current;
    host.replaceChildren();
    loadRecaptcha().then((grecaptcha) => {
      if (cancelled) return;
      grecaptcha.render(host, { sitekey: RECAPTCHA_SITE_KEY, callback: (token) => proofHandler.current({ recaptcha: token }) });
    }).catch(() => { if (!cancelled) setStatus('error'); });
    return () => { cancelled = true; };
  }, [recaptcha, check.challenge]);

  async function verify() {
    if (status === 'working') return;
    setStatus('working');
    controller.current?.abort();
    controller.current = new AbortController();
    try {
      const nonce = await solveChallenge(check.challenge, check.bits, { signal: controller.current.signal });
      onProof({ challenge: check.challenge, nonce });
    } catch (error) {
      if (error?.name !== 'AbortError') setStatus('error');
    }
  }

  const unavailable = status === 'error' || (recaptcha && !RECAPTCHA_SITE_KEY);
  return (
    <section className={classes.card} aria-labelledby={headingId}>
      <Heading id={headingId} className={classes.heading}>Quick check before Fitz replies</Heading>
      <p className={classes.text}>
        {check.reason === 'failed' ? 'That check didn’t go through. Please try it once more.' : 'Fitz asks this now and then to keep the chat free of automated traffic. Your message is saved.'}
      </p>
      {unavailable
        ? <p className={classes.note} role="alert">The check isn’t available right now. You can still book a discovery call and our team will pick it up from here.</p>
        : recaptcha
          ? <div ref={widget} />
          : renderButton
            ? renderButton({ onClick: verify, disabled: status === 'working', label: status === 'working' ? 'Checking…' : 'I’m not a robot' })
            : <button type="button" className={classes.button} onClick={verify} disabled={status === 'working'} aria-busy={status === 'working'}>
              {status === 'working' ? 'Checking…' : 'I’m not a robot'}
            </button>}
    </section>
  );
}
