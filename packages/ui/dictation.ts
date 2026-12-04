import { HostContext } from "crosswing/host/context";
import { use, useEffect, useRef, useState } from "react";
import { daemon, useDaemon } from "./daemon";
import { dictationAudio, finishDictation, forgetDictation, keepChunk, keepDictation, type KeptDictation, keptDictations, onKeptDictations } from "./dictationStore";
import { DEVICE_SETTINGS } from "./settings";

export type DictationState = "idle" | "recording" | "transcribing";

/** What MediaRecorder makes, in the order Groq and the browsers like best. */
const AUDIO_TYPES = ["audio/webm;codecs=opus", "audio/webm", "audio/mp4", "audio/wav"];

/** How long the iOS app holds off reloading for a new bundle while dictating (it's told again when done). */
const HOLD_UPDATES = 30 * 60 * 1000;

/**
 * Dictation for the chat panel: records from the microphone until stopped,
 * then the daemon's Mac turns it into words (Dictation.ts), so it works the
 * same in the iOS app as on a Mac. The audio is kept on this device as it's
 * recorded (`dictationStore.ts`) until it's words, and the daemon keeps its
 * own copy of one that fails, so `kept` lists what can be tried again.
 */
export function useDictation({
  tabKey,
  onText,
  onError,
}: {
  tabKey: string;
  onText: (text: string) => void;
  onError: (error: string, saved?: string) => void;
}) {
  const [state, setState] = useState<DictationState>("idle");
  const recorder = useRef<MediaRecorder | null>(null);
  // The microphone's, while recording, for the composer's waveform.
  const [stream, setStream] = useState<MediaStream | null>(null);
  const [kept, setKept] = useState<KeptDictation[]>([]);
  // The one recording or being sent, which isn't listed as kept.
  const current = useRef<string | null>(null);
  const { delayUpdates } = use(HostContext);
  // No Groq key on the daemon's Mac, say: why it can't, before you talk.
  const unavailable = useDaemon().state?.dictation?.error;
  const latest = useRef({ onText, onError });
  latest.current = { onText, onError };

  // Gone mid-recording (the tab closed, say): the microphone goes off, and
  // what was said is kept to try again.
  useEffect(() => () => stop({ send: false }), []);

  // This tab's, and those of tabs that are gone, which have nowhere else to show.
  function listKept() {
    const tabs = new Set(daemon.getSnapshot().state?.workspaces.flatMap((workspace) => workspace.tabs.map((tab) => tab.key ?? tab.id)));
    void keptDictations().then((all) =>
      setKept(all.filter((dictation) => dictation.id !== current.current && (dictation.tabKey === tabKey || !tabs.has(dictation.tabKey)))),
    );
  }
  useEffect(() => {
    listKept();
    return onKeptDictations(listKept);
  }, [tabKey]);

  // The iOS app reloads when a new web bundle lands, which would end this.
  useEffect(() => {
    if (state === "idle") return;
    void delayUpdates(HOLD_UPDATES);
    return () => void delayUpdates(0);
  }, [state]);

  // iOS takes the microphone from an app in the background: what's been said
  // so far goes, rather than the rest being silence (or nothing).
  useEffect(() => {
    if (!DEVICE_SETTINGS || navigator.maxTouchPoints === 0) return;
    const onVisibility = () => {
      if (document.visibilityState === "hidden" && recorder.current) stop();
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => document.removeEventListener("visibilitychange", onVisibility);
  }, []);

  async function start() {
    if (unavailable) return onError(unavailable);
    // Missing where the page isn't a secure context (plain http).
    if (!navigator.mediaDevices?.getUserMedia) return onError("The microphone isn't available here.");
    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    } catch {
      return onError("Miks isn't allowed to use the microphone.");
    }
    const mimeType = AUDIO_TYPES.find((type) => MediaRecorder.isTypeSupported(type));
    const next = new MediaRecorder(stream, mimeType ? { mimeType } : undefined);
    const dictation: KeptDictation = {
      id: `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`,
      mime: next.mimeType || mimeType || "audio/webm",
      tabKey,
      created: Date.now(),
    };
    current.current = dictation.id;
    // In order, and all written before it's forgotten.
    let writing = keepDictation(dictation);
    const chunks: Blob[] = [];
    next.ondataavailable = (event) => {
      if (event.data.size === 0) return;
      const index = chunks.push(event.data) - 1;
      writing = writing.then(() => keepChunk(dictation.id, index, event.data));
    };
    next.onstop = async () => {
      for (const track of stream.getTracks()) track.stop();
      setStream(null);
      const send = recorder.current === next;
      if (send) recorder.current = null;
      await writing;
      if (chunks.length === 0) {
        await forgetDictation(dictation.id);
        return setState("idle");
      }
      await finishDictation(dictation, (Date.now() - dictation.created) / 1000);
      if (!send) {
        current.current = null;
        return listKept();
      }
      setState("transcribing");
      await transcribe(dictation, new Blob(chunks, { type: dictation.mime }));
      current.current = null;
      setState("idle");
      listKept();
    };
    recorder.current = next;
    // With a timeslice, or Safari (the iOS app) hands over nothing (as chatwing found).
    next.start(1000);
    setStream(stream);
    setState("recording");
  }

  /** Words into the composer and the audio forgotten, or why not, with it kept. */
  async function transcribe(dictation: KeptDictation, audio: Blob) {
    const result = await daemon.transcribe(audio, { id: dictation.id });
    if (result.text !== undefined) {
      if (result.text) latest.current.onText(result.text);
      await forgetDictation(dictation.id);
    } else if (result.error) {
      latest.current.onError(result.error, result.saved);
    }
  }

  /** Stopped, and sent unless `send` is false (kept to try again). */
  function stop({ send = true } = {}) {
    const stopping = recorder.current;
    if (!send) recorder.current = null;
    stopping?.stop();
    if (!send) setState("idle");
  }

  function toggle() {
    if (state === "idle") void start();
    else if (state === "recording") stop();
  }

  async function retry(dictation: KeptDictation) {
    if (state !== "idle") return;
    current.current = dictation.id;
    setState("transcribing");
    listKept();
    await transcribe(dictation, await dictationAudio(dictation));
    current.current = null;
    setState("idle");
    listKept();
  }

  /** On the daemon's Mac, in its `dictations` folder: where it went. */
  async function save(dictation: KeptDictation): Promise<{ saved?: string; error?: string }> {
    // An older one would send it to Groq instead.
    if (!daemon.speaks(26)) return { error: "This Mac's Miks is older: restart its daemon (Miks → Restart daemon…)." };
    return daemon.transcribe(await dictationAudio(dictation), { id: dictation.id, keep: true });
  }

  function discard(dictation: KeptDictation) {
    void forgetDictation(dictation.id);
  }

  return { state, stream, toggle, kept, retry, save, discard, unavailable };
}
