import fs from "fs";
import path from "path";

/** Groq's quicker Whisper: dictation waits on it. */
const MODEL = "whisper-large-v3-turbo";

/** How long Groq gets: a long dictation (one upload, no splitting) takes a while. */
const GROQ_TIMEOUT = 120_000;

/** How long a dictation that never became words stays in `dictations`. */
const KEEP_DAYS = 30;

/**
 * Speech to text for the chat panel's microphone, from any window (the iOS
 * app's included), by Groq. The key stays on this Mac, as `groq` in
 * `keys.json` in Miks's home: a page can't keep one, since anyone can
 * download it.
 */
export async function transcribe(
  home: string,
  audio: Buffer,
  mime: string,
  { id, keep }: { id?: string; keep?: boolean } = {},
): Promise<{ text?: string; error?: string; saved?: string }> {
  // Groq goes by the name's extension: webm, mp4, wav…
  const extension = mime.split("/")[1]?.split(";")[0] || "webm";

  // Saved before anything can go wrong, so the audio outlives Groq failing,
  // there being no key, or the window that recorded it going.
  let saved: string | undefined;
  if (id) {
    try {
      saved = saveDictation(home, id, audio, extension);
    } catch (error: any) {
      if (keep) return { error: `Couldn't save the audio: ${error?.message ?? error}` };
    }
    if (keep) return { saved };
  }
  const failed = (error: string) => ({ error: saved ? `${error} The audio is saved at ${saved}.` : error, saved });

  const key = groqKey(home);
  if (!key) return failed(noKey(home));

  const form = new FormData();
  form.append("file", new Blob([new Uint8Array(audio)], { type: mime }), `dictation.${extension}`);
  form.append("model", MODEL);
  try {
    const response = await fetch("https://api.groq.com/openai/v1/audio/transcriptions", {
      method: "POST",
      headers: { Authorization: `Bearer ${key}` },
      body: form,
      signal: AbortSignal.timeout(GROQ_TIMEOUT),
    });
    const body = await response.json().catch(() => null);
    if (!response.ok) return failed(body?.error?.message ?? `Groq answered ${response.status}.`);
    if (saved) fs.rmSync(saved, { force: true });
    return { text: String(body?.text ?? "").trim() };
  } catch (error: any) {
    return failed(`Couldn't reach Groq: ${error?.message ?? error}`);
  }
}

/** Whether this Mac can dictate, for `DaemonState.dictation`. */
export function dictationState(home: string): { error?: string } {
  return groqKey(home) ? {} : { error: noKey(home) };
}

/** Where the key goes: `keys.json`, watched for `dictationState`. */
export function keysPath(home: string): string {
  return path.join(home, "keys.json");
}

function groqKey(home: string): string | undefined {
  try {
    const key = JSON.parse(fs.readFileSync(keysPath(home), "utf8")).groq;
    if (typeof key === "string" && key) return key;
  } catch {}
}

function noKey(home: string): string {
  return `There's no Groq key on this Mac (groq in ${keysPath(home)}).`;
}

/** Into `dictations` in Miks's home, where old ones are cleared out as new ones come. */
function saveDictation(home: string, id: string, audio: Buffer, extension: string): string {
  const folder = path.join(home, "dictations");
  fs.mkdirSync(folder, { recursive: true });
  const cutoff = Date.now() - KEEP_DAYS * 24 * 60 * 60 * 1000;
  for (const name of fs.readdirSync(folder)) {
    const file = path.join(folder, name);
    try {
      if (fs.statSync(file).mtimeMs < cutoff) fs.rmSync(file, { force: true });
    } catch {}
  }
  const name = `${id.replace(/[^\w-]/g, "").slice(0, 64) || "dictation"}.${extension.replace(/\W/g, "") || "webm"}`;
  const file = path.join(folder, name);
  fs.writeFileSync(file, audio);
  return file;
}
