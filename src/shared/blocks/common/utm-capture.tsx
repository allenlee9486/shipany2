'use client';

import { useEffect } from 'react';

import { getCookie, setCookie } from '@/shared/lib/cookie';

const COOKIE_NAME = 'utm_source';
const AI_COOKIE_NAME = 'ai_source';
const COOKIE_DAYS = 30;

// AI assistants that cite pages with links back; referral traffic from these
// hosts is stored separately so signups can be attributed to AI sources.
// Same hosts as the GA4 "AI Assistants" channel group regex.
const AI_REFERRER_HOSTS = [
  'chatgpt.com',
  'openai.com',
  'perplexity.ai',
  'claude.ai',
  'gemini.google.com',
  'copilot.microsoft.com',
  'copilot.com',
  'deepseek.com',
  'grok.com',
];

function sanitizeUtmSource(value: string) {
  const decoded = (() => {
    try {
      return decodeURIComponent(value);
    } catch {
      return value;
    }
  })();

  return decoded
    .trim()
    .replace(/[^\w\-.:]/g, '') // allow a-zA-Z0-9_ - . :
    .slice(0, 100);
}

// returns e.g. 'chatgpt.com' when the visitor came from an AI assistant
function detectAiSource(referrer: string) {
  if (!referrer) return null;
  try {
    const hostname = new URL(referrer).hostname
      .toLowerCase()
      .replace(/^www\./, '');
    if (AI_REFERRER_HOSTS.includes(hostname)) {
      return hostname;
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Capture utm_source from landing URL and persist in cookie.
 * This enables server-side signup to save it into the user table.
 *
 * Also captures AI-assistant referrals (chatgpt.com, perplexity.ai, ...) from
 * document.referrer into a separate cookie — ChatGPT citations usually carry
 * utm_source=chatgpt.com, but not all AI tools add utm parameters.
 */
export function UtmCapture() {
  useEffect(() => {
    // Don’t overwrite if already captured.
    if (!getCookie(COOKIE_NAME)) {
      const params = new URLSearchParams(window.location.search);
      const utmSource = params.get('utm_source');
      if (utmSource) {
        const sanitized = sanitizeUtmSource(utmSource);
        if (sanitized) {
          // Store encoded to keep cookie safe.
          setCookie(COOKIE_NAME, encodeURIComponent(sanitized), COOKIE_DAYS);
        }
      }
    }

    // first-touch AI attribution
    if (!getCookie(AI_COOKIE_NAME)) {
      const aiSource = detectAiSource(document.referrer);
      if (aiSource) {
        setCookie(AI_COOKIE_NAME, aiSource, COOKIE_DAYS);
      }
    }
  }, []);

  return null;
}
