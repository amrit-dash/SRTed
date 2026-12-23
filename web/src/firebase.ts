import { initializeApp } from "firebase/app";
import { getAuth, GoogleAuthProvider } from "firebase/auth";
import { initializeFirestore, persistentLocalCache, persistentMultipleTabManager } from "firebase/firestore";
import { getStorage } from "firebase/storage";
import { getFunctions, httpsCallable } from "firebase/functions";
import config from "./firebaseConfig.json";

export const app = initializeApp(config);
export const auth = getAuth(app);
export const google = new GoogleAuthProvider();
// Local cache: job list and settings render instantly on reload, then sync.
export const db = initializeFirestore(app, {
  localCache: persistentLocalCache({ tabManager: persistentMultipleTabManager() }),
});
export const storage = getStorage(app);
const fns = getFunctions(app, "us-central1");

export const call = <Req, Res = unknown>(name: string) => async (data: Req) =>
  (await httpsCallable<Req, Res>(fns, name)(data)).data;

export type Output = "hinglish" | "english" | "native" | "english_audio";

export const OUTPUTS: { id: Output; title: string; hint: string; example: string }[] = [
  { id: "hinglish", title: "Hinglish", hint: "Every word as spoken, Hindi in English letters",
    example: "Main bina helmet ke pakda gaya tha." },
  { id: "english", title: "English translation", hint: "Each line translated to English",
    example: "I was caught without a helmet." },
  { id: "native", title: "Native script", hint: "Every word as spoken, in the language's own script",
    example: "मैं बिना हेलमेट के पकड़ा गया था।" },
  { id: "english_audio", title: "English speech", hint: "For audio that's in English only",
    example: "I was caught without a helmet." },
];

export const LANGS: [string, string][] = [
  ["hi-IN", "Hindi"], ["bn-IN", "Bengali"], ["gu-IN", "Gujarati"], ["kn-IN", "Kannada"], ["ml-IN", "Malayalam"],
  ["mr-IN", "Marathi"], ["od-IN", "Odia"], ["pa-IN", "Punjabi"], ["ta-IN", "Tamil"], ["te-IN", "Telugu"],
];

export type ModelInfo = { id: string; available: boolean; reason?: string };
export type ModelSettings = {
  stt: ModelInfo[];
  translate: ModelInfo[];
  defaults: { stt: string; translate: string };
  fetchedAt?: { toDate(): Date };
  fetchedBy?: string;
};
export const MODEL_FALLBACK: ModelSettings = {
  stt: [{ id: "saaras:v3", available: true }],
  translate: [{ id: "mayura:v1", available: true }],
  defaults: { stt: "saaras:v3", translate: "mayura:v1" },
};

export interface Job {
  id: string;
  uid: string;
  email: string;
  fileName: string;
  sharedWith?: string[]; // lowercase emails of everyone the owner shared this file with
  editors?: string[]; // the ones who can also edit
  output: Output;
  language?: string;
  sttModel?: string;
  translateModel?: string;
  pauseSplit?: number;
  status: "starting" | "queued" | "running" | "done" | "error";
  stage?: string;
  progress?: number;
  outputPath?: string;
  audioPath?: string;
  wordsStatus?: "preparing" | "ready" | "error";
  wordsError?: string;
  error?: string;
  createdAt?: { toDate(): Date };
  startedAt?: { toDate(): Date };
  updatedAt?: { toDate(): Date };
  report?: {
    subtitles: number; duration: number; on_screen: number; checked: number; removed: number;
    spot_check: number | null;
    pauseSplit?: number;
    review: { start: number; text: string; action: string; heard_here?: string; heard_around?: string; reason?: string }[];
  };
}
