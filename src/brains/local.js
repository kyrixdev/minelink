// Phase 4 brain: a local vision model through Ollama or any OpenAI-compatible server (LM Studio, llama.cpp).
import { systemPrompt, userPrompt } from './prompt.js';

export const localBrain = {
  id: 'local',
  retries: 2, // spec: junk JSON more than twice on a step -> pause
  label: (s) => `Local · ${s.localModel}`,
  /** Text-only call (drafting step). */
  async write({ system, user, settings, signal }) {
    const base = settings.localBaseUrl.replace(/\/+$/, '');
    if (settings.localApi === 'openai') {
      const res = await fetch(`${base}/v1/chat/completions`, { method: 'POST', signal, headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: settings.localModel, temperature: 0.6, messages: [{ role: 'system', content: system }, { role: 'user', content: user }] }) });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(body?.error?.message || `Local server HTTP ${res.status}`);
      return body?.choices?.[0]?.message?.content ?? '';
    }
    const res = await fetch(`${base}/api/chat`, { method: 'POST', signal, headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: settings.localModel, stream: false, format: 'json', options: { temperature: 0.6 }, messages: [{ role: 'system', content: system }, { role: 'user', content: user }] }) });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(body?.error || `Ollama HTTP ${res.status}`);
    return body?.message?.content ?? '';
  },
  async decide({ shot, target, settings, memory, step, hint, signal, context }) {
    const base = settings.localBaseUrl.replace(/\/+$/, '');
    const user = userPrompt({ target, settings, memory, step, hint, context });
    if (settings.localApi === 'openai') {
      const res = await fetch(`${base}/v1/chat/completions`, {
        method: 'POST', signal, headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          model: settings.localModel, temperature: 0.2,
          messages: [
            { role: 'system', content: systemPrompt(shot, settings.coordMode) },
            { role: 'user', content: [{ type: 'text', text: user }, { type: 'image_url', image_url: { url: shot.dataUrl } }] },
          ],
        }),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(body?.error?.message || `Local server HTTP ${res.status}`);
      return body?.choices?.[0]?.message?.content ?? '';
    }
    const res = await fetch(`${base}/api/chat`, {
      method: 'POST', signal, headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: settings.localModel, stream: false, format: 'json', options: { temperature: 0.2 },
        messages: [
          { role: 'system', content: systemPrompt(shot, settings.coordMode) },
          { role: 'user', content: user, images: [shot.base64] },
        ],
      }),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(body?.error || `Ollama HTTP ${res.status}`);
    return body?.message?.content ?? '';
  },
};
