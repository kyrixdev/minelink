// OpenAI-compatible cloud APIs with an API key: OpenRouter, Groq, or any other such service.
// The screenshot is sent as an image_url data URI; the model must accept images.
import { systemPrompt, userPrompt } from './prompt.js';

export const CLOUD_PRESETS = {
  openrouter: { label: 'OpenRouter', base: 'https://openrouter.ai/api/v1', keyHint: 'sk-or-…  (openrouter.ai → Keys)' },
  groq: { label: 'Groq', base: 'https://api.groq.com/openai/v1', keyHint: 'gsk_…  (console.groq.com → API Keys)' },
  custom: { label: 'Custom', base: '', keyHint: 'API key for that service' },
};

export const cloudBase = (s) => (s.cloudPreset === 'custom' ? s.cloudBaseUrl : CLOUD_PRESETS[s.cloudPreset]?.base || '').replace(/\/+$/, '');

async function call(url, init, label) {
  let res;
  try { res = await fetch(url, init); } catch (e) {
    if (e.name === 'AbortError') throw e;
    // Not reported as transient: a browser block will not go away by waiting.
    throw new Error(`Could not reach ${label} from this page (${new URL(url).host}). If this keeps happening, the service may not accept calls from a browser.`);
  }
  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    const msg = body?.error?.message || body?.message || `${label} HTTP ${res.status}`;
    throw new Error(res.status === 429 ? `Rate limited (429): ${msg}` : res.status >= 500 ? `${label} unavailable (${res.status}): ${msg}` : msg);
  }
  return body;
}

export const cloudBrain = {
  id: 'cloud',
  retries: 1,
  label: (s, model) => `${CLOUD_PRESETS[s.cloudPreset]?.label || 'Cloud'} · ${model || s.cloudModel}`,
  models: (s) => [s.cloudModel, ...(s.cloudFallbacks || [])].map((m) => m.trim()).filter(Boolean),
  /** Text-only call (drafting step). */
  async write({ system, user, settings, signal, model }) {
    const label = CLOUD_PRESETS[settings.cloudPreset]?.label || 'Cloud API';
    const body = await call(`${cloudBase(settings)}/chat/completions`, {
      method: 'POST', signal,
      headers: { 'content-type': 'application/json', authorization: `Bearer ${settings.cloudKey.trim()}` },
      body: JSON.stringify({ model: (model || settings.cloudModel).trim(), temperature: 0.6, max_tokens: 1024, messages: [{ role: 'system', content: system }, { role: 'user', content: user }] }),
    }, label);
    const text = body?.choices?.[0]?.message?.content;
    return Array.isArray(text) ? text.map((p) => p.text || '').join('') : (text || '');
  },
  async decide({ shot, target, settings, memory, step, hint, signal, model, context }) {
    const base = cloudBase(settings);
    const label = CLOUD_PRESETS[settings.cloudPreset]?.label || 'Cloud API';
    if (!/^https:\/\//.test(base) && !/^http:\/\/(127\.0\.0\.1|localhost)/.test(base)) throw new Error(`${label}: base URL must start with https://`);
    const body = await call(`${base}/chat/completions`, {
      method: 'POST', signal,
      headers: { 'content-type': 'application/json', authorization: `Bearer ${settings.cloudKey.trim()}` },
      body: JSON.stringify({
        model: (model || settings.cloudModel).trim(),
        temperature: 0.2,
        max_tokens: 1024,
        messages: [
          { role: 'system', content: systemPrompt(shot, settings.coordMode) },
          { role: 'user', content: [
            { type: 'text', text: userPrompt({ target, settings, memory, step, hint, context }) },
            { type: 'image_url', image_url: { url: shot.dataUrl } },
          ] },
        ],
      }),
    }, label);
    const text = body?.choices?.[0]?.message?.content;
    if (!text) throw new Error(`${label} returned no text${body?.choices?.[0]?.finish_reason ? ` (${body.choices[0].finish_reason})` : ''}`);
    return Array.isArray(text) ? text.map((p) => p.text || '').join('') : text;
  },
};

/**
 * Models you can use. OpenRouter publishes modalities and prices, so this keeps only free
 * models that accept images. Groq / custom: everything the key can see (pick a vision model).
 */
export async function listCloudModels(settings) {
  const base = cloudBase(settings);
  const label = CLOUD_PRESETS[settings.cloudPreset]?.label || 'Cloud API';
  const headers = settings.cloudKey.trim() ? { authorization: `Bearer ${settings.cloudKey.trim()}` } : {};
  const body = await call(`${base}/models`, { headers }, label);
  const list = body.data || [];
  if (settings.cloudPreset === 'openrouter') {
    return list
      .filter((m) => (m.architecture?.input_modalities || []).includes('image'))
      .filter((m) => { const out = m.architecture?.output_modalities || ['text']; return out.length === 1 && out[0] === 'text'; })
      .filter((m) => Number(m.pricing?.prompt) === 0 && Number(m.pricing?.completion) === 0)
      .map((m) => ({ id: m.id, name: m.name || '' }))
      .sort((a, b) => a.id.localeCompare(b.id));
  }
  return list.map((m) => ({ id: m.id, name: m.owned_by || '' })).sort((a, b) => a.id.localeCompare(b.id));
}
