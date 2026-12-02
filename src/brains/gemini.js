// Google Gemini with image input.
import { systemPrompt, userPrompt } from './prompt.js';

const SPECIAL_RE = /computer-use|tts|transcribe|image|nano-banana|lyria|robotics|deep-research|antigravity|embedding|aqa|veo|imagen/i;

export const geminiBrain = {
  id: 'gemini',
  retries: 1, // spec: invalid JSON -> retry once, then pause
  label: (s, model) => `Gemini · ${model || s.geminiModel}`,
  models: (s) => [s.geminiModel, ...(s.geminiFallbacks || [])].map((m) => m.trim()).filter(Boolean),
  /** Text-only call (drafting step). */
  async write({ system, user, settings, signal, model }) {
    const id = (model || settings.geminiModel).trim();
    const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(id)}:generateContent`, {
      method: 'POST', signal,
      headers: { 'content-type': 'application/json', 'x-goog-api-key': settings.geminiKey.trim() },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: system }] },
        contents: [{ role: 'user', parts: [{ text: user }] }],
        generationConfig: { responseMimeType: 'application/json', temperature: 0.6, maxOutputTokens: 1024 },
      }),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(body?.error?.message || `Gemini HTTP ${res.status}`);
    return (body?.candidates?.[0]?.content?.parts || []).map((p) => p.text || '').join('');
  },
  async decide({ shot, target, settings, memory, step, hint, signal, model, context }) {
    const id = (model || settings.geminiModel).trim();
    if (SPECIAL_RE.test(id)) {
      throw new Error(`"${id}" is a special-purpose model (speech, images, research or Google's own computer-use tool) and cannot drive MineLink. Use a Flash or Pro model, e.g. gemini-3.8-flash.`);
    }
    const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(id)}:generateContent`, {
      method: 'POST',
      signal,
      headers: { 'content-type': 'application/json', 'x-goog-api-key': settings.geminiKey.trim() },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: systemPrompt(shot, settings.coordMode) }] },
        contents: [{ role: 'user', parts: [
          { text: userPrompt({ target, settings, memory, step, hint, context }) },
          { inline_data: { mime_type: shot.mime, data: shot.base64 } },
        ] }],
        generationConfig: { responseMimeType: 'application/json', temperature: 0.2, maxOutputTokens: 1024 },
      }),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) {
      const msg = body?.error?.message || `Gemini HTTP ${res.status}`;
      const retired = /no longer available|not found|is not supported/i.test(msg);
      throw new Error(retired ? `Model "${id}" is not available on this key. Change Settings → Brain → Model id. (Google: ${msg})` : msg);
    }
    const parts = body?.candidates?.[0]?.content?.parts || [];
    const text = parts.map((p) => p.text || '').join('').trim();
    if (!text) throw new Error(`Gemini returned no text (${body?.candidates?.[0]?.finishReason || 'no candidate'})`);
    return text;
  },
};

/** Models this key can call that are usable here (text + image in, generateContent). */
export async function listGeminiModels(key) {
  const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models?pageSize=200`, { headers: { 'x-goog-api-key': key.trim() } });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body?.error?.message || `Gemini HTTP ${res.status}`);
  return (body.models || [])
    .filter((m) => (m.supportedGenerationMethods || []).includes('generateContent'))
    .map((m) => ({ id: m.name.replace(/^models\//, ''), name: m.displayName || '' }))
    .filter((m) => /^gemini/.test(m.id) && !SPECIAL_RE.test(m.id) && !/^gemini-4-/.test(m.id))
    .sort((a, b) => b.id.localeCompare(a.id, undefined, { numeric: true }));
}
