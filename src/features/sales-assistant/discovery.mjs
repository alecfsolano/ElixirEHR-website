import { DISCOVERY_URL } from '../../../api/shared/contract.mjs';

export { DISCOVERY_URL };
// A discovery call is recommended once the assistant has answered this many visitor messages.
export const RECOMMEND_AFTER_REPLIES = 3;

const COPY = {
  fallback: { heading: 'Talk with our team instead', text: 'The assistant can’t reply right now. You can still book a discovery call and our team will pick it up from here.' },
  recommended: { heading: 'See how this would work for you', text: 'A short discovery call lets our team walk through your setup, answer pricing and implementation questions, and tailor a demo.' },
  available: { heading: '', text: '' },
};

// Which discovery-call prompt the widget shows. The link itself is always available.
export function discoveryCta(state, { mode = 'hosted' } = {}) {
  let tone = 'available';
  if (!['sample', 'hosted'].includes(mode) || state?.error) tone = 'fallback';
  else if (state?.contactDeclined) tone = 'available';
  else if (state?.lastIntent === 'demo' || state?.contactPreference === 'requested' || (state?.assistantReplies ?? 0) >= RECOMMEND_AFTER_REPLIES) tone = 'recommended';
  return { tone, href: DISCOVERY_URL, label: 'Book a discovery call', ...COPY[tone] };
}
