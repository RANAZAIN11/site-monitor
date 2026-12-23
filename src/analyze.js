// Sends screenshots + logs to Google Gemini (FREE tier). It PROBES several
// candidate models with your key and uses the first one that actually works,
// so it keeps running even when Google renames/retires models.
// Optional: set a GEMINI_MODEL secret to force a specific model name.

const API_BASE = "https://generativelanguage.googleapis.com/v1beta";
const MAX_PROBES = 10;

async function candidateModels(key) {
  const list = [];
  if (process.env.GEMINI_MODEL) {
    list.push("models/" + process.env.GEMINI_MODEL.replace(/^models\//, ""));
  }
  // Stable aliases first, so a normal day needs only one probe.
  list.push("models/gemini-flash-latest", "models/gemini-flash-lite-latest");
  try {
    const resp = await fetch(`${API_BASE}/models?key=${key}`);
    if (resp.ok) {
      const data = await resp.json();
      const usable = (data.models || []).filter((m) =>
        (m.supportedGenerationMethods || []).includes("generateContent")
      );
      const flash = usable.filter((m) => /flash/i.test(m.name));
      const rest = usable.filter((m) => !/flash/i.test(m.name));
      for (const m of [...flash, ...rest]) list.push(m.name);
    }
  } catch {}
  // Skip speech / image / music / agent models: they cannot do this job.
  const textOnly = list.filter(
    (n) => !/tts|image|banana|transcribe|lyria|omni|robotics|computer-use|antigravity/i.test(n)
  );
  return [...new Set(textOnly)].slice(0, MAX_PROBES);
}

// Returns "" when the model works, otherwise why it did not.
async function probe(model, key) {
  try {
    const resp = await fetch(`${API_BASE}/${model}:generateContent?key=${key}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        contents: [{ parts: [{ text: "ping" }] }],
        generationConfig: { maxOutputTokens: 5 },
      }),
    });
    if (resp.ok) return "";
    const body = await resp.text();
    let message = body;
    try {
      message = JSON.parse(body).error.message;
    } catch {}
    return `HTTP ${resp.status}: ${message.replace(/\s+/g, " ").slice(0, 200)}`;
  } catch (e) {
    return `network error: ${e.message}`;
  }
}

async function pickWorkingModel(key) {
  const candidates = await candidateModels(key);
  const reasons = new Set();
  for (const model of candidates) {
    const reason = await probe(model, key);
    if (!reason) return model;
    console.log(`Gemini probe failed for ${model}: ${reason}`);
    reasons.add(reason);
  }
  throw new Error(
    `No usable Gemini model (${candidates.length} tried). ${[...reasons].slice(0, 2).join(" | ")}`
  );
}

export async function analyze(siteName, results) {
  const key = process.env.GEMINI_API_KEY;
  const model = await pickWorkingModel(key);
  console.log("Using Gemini model:", model);

  const parts = [];

  parts.push({
    text:
      `You are a senior QA + web-developer assistant reviewing the front-end of the e-commerce ` +
      `site "${siteName}". For each page you get a technical log (HTTP status, console errors, ` +
      `failed network requests, broken image URLs) plus a full-page screenshot. Look at each ` +
      `screenshot like a real visitor and combine it with the log.\n\n` +
      `Be STRICT: only report GENUINE defects a person must fix, such as: 404 / page not found, ` +
      `broken or missing images, blank or half-loaded sections, error text visible on the page, ` +
      `missing prices or add-to-cart buttons, broken/overlapping layout, or a product that clearly ` +
      `failed to render. Do NOT flag normal design choices, cosmetic preferences, marketing copy, or ` +
      `minor console warnings. If you are unsure whether something is a real defect, leave it out. ` +
      `If a page looks healthy, say so in one line.`,
  });

  for (const r of results) {
    parts.push({
      text:
        `\n=== ${r.label} — ${r.url} ===\n` +
        `HTTP status: ${r.httpStatus ?? "n/a"}\n` +
        `Page title: ${r.title || "(empty)"}\n` +
        `Load error: ${r.loadError || "none"}\n` +
        `Console errors: ${r.consoleErrors.length ? r.consoleErrors.join(" | ") : "none"}\n` +
        `Failed requests (>=400): ${r.failedRequests.length ? r.failedRequests.join(" | ") : "none"}\n` +
        `Broken images: ${r.brokenImages.length ? r.brokenImages.join(" | ") : "none"}\n` +
        `Screenshot:`,
    });

    if (r.screenshotB64) {
      parts.push({ inline_data: { mime_type: "image/png", data: r.screenshotB64 } });
    } else {
      parts.push({ text: "(screenshot unavailable)" });
    }
  }

  parts.push({
    text:
      `\nNow produce the daily report in EXACTLY this format (plain text, no markdown headers):\n\n` +
      `STATUS: <OK | ISSUES FOUND>\n\n` +
      `Then, grouped per page, list each real issue as TWO lines:\n` +
      `  [HIGH]/[MED]/[LOW] <what is wrong and exactly where on the page>\n` +
      `  Fix: <one concrete, practical action to resolve it — specific enough for a web developer ` +
      `to act on, e.g. which section/setting/URL to check>\n\n` +
      `If a page is healthy, write one line: "<Page> — looks OK." ` +
      `At the very end add a line: "Top priority: <the single most important thing to do first>". ` +
      `Keep it under 300 words.`,
  });

  const resp = await fetch(`${API_BASE}/${model}:generateContent?key=${key}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      contents: [{ parts }],
      generationConfig: { maxOutputTokens: 1500, temperature: 0.3 },
    }),
  });

  if (!resp.ok) {
    const t = await resp.text();
    throw new Error(`Gemini API ${resp.status}: ${t.slice(0, 300)}`);
  }

  const data = await resp.json();
  const text = (data?.candidates?.[0]?.content?.parts || [])
    .map((p) => p.text || "")
    .join("")
    .trim();

  if (!text) throw new Error("Gemini returned no text. Raw: " + JSON.stringify(data).slice(0, 300));
  return text;
}
