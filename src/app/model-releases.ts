import { SUPPORTED_MODELS, RESEARCH_MODELS } from '../asr/catalog.ts';

// Hugging Face createdAt for the linked model repositories. These are proxies,
// not publisher announcements. Mark them as approximate throughout the map.
const repositories: Record<string, string> = {
  "ark-06": "2026-05-25",
  "audio8": "2026-07-10",
  "audio8-tts": "2026-10-14",
  "auk": "2026-08-18",
  "canary-1b": "2025-08-04",
  "cosyvoice3": "2025-12-11",
  "dpdf": "2025-12-17",
  "fish-s2": "2026-03-09",
  "fun-asr": "2026-05-24",
  "futo": "2026-08-08",
  "granite-41": "2026-04-16",
  "granite-470": "2026-08-17",
  "higgs-stt": "2026-03-25",
  "hojo": "2026-05-24",
  "inflect-micro": "2026-11-10",
  "inflect-mini": "2026-11-10",
  "kale": "2026-11-16",
  "kokoro": "2024-12-26",
  "kroko": "2026-11-10",
  "lfm25": "2025-12-18",
  "luciole": "2026-09-18",
  "magpie": "2025-12-11",
  "ming": "2026-09-22",
  "musci": "2026-10-27",
  "nemotron-stream": "2025-12-17",
  "niagara": "2026-09-12",
  "ocr": "2026-06-09",
  "omniasr-7b": "2026-11-13",
  "omnivoice": "2026-03-30",
  "owsm": "2025-01-16",
  "page-layout": "2026-08-28",
  "paradee": "2026-11-06",
  "parakeet-v3": "2025-08-04",
  "phonon-2": "2026-09-28",
  "phonon-31m": "2026-10-19",
  "phonon-40m": "2026-10-19",
  "pivo": "2026-11-01",
  "pocket": "2025-12-29",
  "sov": "2026-11-10",
  "steer-edge": "2026-10-22",
  "supertonic-3": "2026-05-06",
  "thewhisper": "2025-10-27",
  "tiny-voca": "2026-11-14",
  "vibevoice": "2026-03-02",
  "woof": "2026-11-05",
  "zipformer": "2026-07-09"
};

const releases = new Map<string, string>([
  ...SUPPORTED_MODELS.map(({ id, release }) => [id, release] as const),
  ...RESEARCH_MODELS.flatMap(({ id, release }) => release ? [[id, release] as const] : []),
  ['subroformer', '2026-11-05'], ['subema', '2026-09-07'], ['subperc', '2026-09-11'],
  ['whisper-v3', '2023-11-06'], ['whisper-turbo', '2024-10-01'],
  ['cohere', '2026-03'], ['voxtral-3b', '2025-07-15'], ['voxtral-4b', '2026-02-04'],
  ['qwen3-tts', '2026-01-22'], ['chatterbox', '2025-05'], ['canary-qwen', '2025-07'],
  ['parakeet-v2', '2025-05'], ['ocr-vl', '2026-12-03'],
  ['fish-realtime1-mini', '2026-12-14'], ['gemini-live', '2026-12-02'],
  ['grok-voice', '2026-10-14'], ['gpt-live', '2026-09-10'],
  ['reverb', '2026-11-19'], ['isolator', '2026-12-23'], ['voxcpm2', '2026-04'],
  ['pokka', '2026-12-22'], ['pokka-mini', '2026-12-22'], ['pokka-mini-web', '2026-12-22'],
]);

// First documented availability for older separation and speech repair models.
const approximate: Record<string, string> = {
  scnet: '2024-01', fp16: '2022-11', kim: '2023-07', kara: '2023-11',
  mel: '2024-08', deepfilter: '2023-05',
};

export function releaseDate(id: string) {
  if (id === 'moss') id = 'moss-transcribe-diarize';
  return releases.get(id) ?? repositories[id] ?? approximate[id];
}

const month = new Intl.DateTimeFormat(undefined, { month: 'short', year: 'numeric', timeZone: 'UTC' });

export function releaseLabel(id: string) {
  const date = releaseDate(id);
  if (!date) return 'N/A';
  const title = releases.has(id) ? date : (repositories[id] ? 'Repository created · ' : 'Approximate · ') + date;
  return `<time datetime="${date}" title="${title}" data-no-i18n>${releases.has(id) ? '' : '≈ '}${month.format(new Date(date))}</time>`;
}

export function compareRelease(a: string, b: string, descending: boolean) {
  const left = releaseDate(a), right = releaseDate(b);
  if (!left || !right) return Number(!left) - Number(!right);
  return left.localeCompare(right) * (descending ? -1 : 1);
}
