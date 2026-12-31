/**
 * Static snapshot for the in-app model map.
 *
 * Open ASR and Open TTS Leaderboards, December 18, 2026. Earlier entries
 * retained separately from the November 20 snapshot. The leaderboard values are average WER / average ER over each board's
 * default English evaluation set. Publisher-reported points are clearly marked
 * and are not directly comparable to the leaderboard points.
 *
 * Do not fetch this at runtime: the chart must work offline and must not add
 * network requests to a privacy-first page.
 */

export type ModelChartSource = 'leaderboard' | 'publisher' | 'archive' | 'browser' | 'whisper' | 'clarity';
export type ModelChartStatus = 'shipping' | 'other';

export interface ModelChartPoint {
  id: string;
  name: string;
  short: string;
  /** Parameters in billions. */
  paramsB: number;
  /** Percentage on the source group's metric. Lower is better. */
  score: number;
  /** Show the publisher's test set next to the score before the row opens. */
  evaluation?: string;
  source: ModelChartSource;
  status: ModelChartStatus;
  catalogModelId?: string;
  variant?: string;
  downloadMB?: number;
  languages?: number;
  license?: string;
  rtfx?: number;
  utmos?: number;
  note?: string;
  url?: string;
}

export interface ModelChartDataset {
  id: 'asr' | 'tts';
  label: string;
  sourceLabel: string;
  sourceUrl: string;
  points: ModelChartPoint[];
}

const zonosSmall = {
  id: 'zonos3-small', name: 'ZONOS3-Small', short: 'ZONOS3-S',
  paramsB: 61, source: 'publisher', status: 'other', license: 'Apache 2.0',
  url: 'https://huggingface.co/Zyphra/ZONOS3-Small',
} as const;

export const MODEL_CHART_DATASETS: ModelChartDataset[] = [
  {
    id: 'asr',
    label: 'Speech to text',
    sourceLabel: 'Open ASR Leaderboard',
    sourceUrl: 'https://huggingface.co/spaces/hf-audio/open_asr_leaderboard',
    points: [
    {
      id: 'kirinki-global', name: 'Kirinki Global', short: 'Kirinki', paramsB: 0.4425,
      score: 6.27, evaluation: 'Open ASR v1.18 · 7 public English sets',
      source: 'publisher', status: 'other', downloadMB: 135, languages: 12, license: 'Apache 2.0',
      note: 'Feanor Labs reports 4.96% WER on a different seven-set mix with LibriSpeech. Clean mode removed 93% of fillers on DisfluencySpeech. The 135 MB download is for Core ML. The Android bundle is 133 MB. Neither runs directly in this browser.',
      url: 'https://huggingface.co/FeanorLabs/Kirinki-Global',
    },
    {
      ...zonosSmall, score: 10.27, evaluation: 'Open ASR · Long-form English',
      note: 'Zyphra reports long-form WER and a separate 4.07% mean error rate across eight languages. Supports over 100 speech languages. Only 3.9B parameters are active per token, but even the NVFP4 runtime needs about 40 GiB of GPU memory.',
    },
    { id: "cohere-full", name: "Cohere Transcribe 2.0", short: "Cohere 2", catalogModelId: "cohere-transcribe-2", paramsB: 2, score: 4.97, rtfx: 8717.57, source: "leaderboard", status: "shipping", languages: 14, license: "Apache 2.0", note: "Nine English sets. The browser uses Q4F16 on WebGPU. See the separate seven-set comparison for the publisher score.", url: "https://huggingface.co/CohereLabs/cohere-transcribe-2.0" },
    { id: "cohere-nano", name: "Cohere Transcribe 2.0 Nano", short: "Nano", catalogModelId: "cohere-transcribe-2-nano", paramsB: 0.45, score: 5.77, rtfx: 20471.62, source: "leaderboard", status: "shipping", languages: 14, license: "Apache 2.0", note: "Nine English sets. The browser uses Q4 on CPU or WebGPU.", url: "https://huggingface.co/CohereLabs/cohere-transcribe-2.0-nano" },
    { id: "whistle", catalogModelId: "whistle", name: "Whistle", short: "Whistle", paramsB: 0.055, score: 9.84, source: "browser", status: "shipping", languages: 7, license: "Apache 2.0", note: "CQ4. Before waveform normalization, JFK and two FLEURS clips scored 0%, 20% and 9.52% WER.", url: "https://huggingface.co/Cactus-Compute/whistle" },
    { id: "peel-listen-1", catalogModelId: "peel-listen-1", name: "Peel Listen 1", short: "Peel", paramsB: 0.065, score: 4.93, source: "browser", status: "shipping", languages: 1, license: "Apache 2.0", note: "71 MB 8-bit build. 10 word errors on 12 FLEURS English clips, 4.93% WER at 37x real time on CPU/WASM.", url: "https://huggingface.co/BananaPeelLabs/peel-listen-1" },
    { id: "omnilingual-300m", catalogModelId: "omnilingual-300m", variant: "int8", name: "Omnilingual ASR 300M · INT8", short: "OmniASR", paramsB: 0.3255, score: 29.13, source: "browser", status: "shipping", languages: 1600, license: "Apache 2.0", note: "JFK and two FLEURS clips scored 4.55%, 73.33% and 9.52% WER. English only in this trial.", url: "https://huggingface.co/facebook/omniASR-CTC-300M" },
    { id: "whisper-tiny-timestamped", catalogModelId: "whisper-tiny-timestamped", name: "Whisper Tiny", short: "Tiny", paramsB: 0.038, score: 6.7, source: "whisper", status: "shipping", languages: 99, license: "MIT", note: "OpenAI beam search with temperature fallback. Browser decoding can differ.", url: "https://huggingface.co/openai/whisper-tiny" },
    { id: "whisper-tiny-en", catalogModelId: "whisper-tiny-en", name: "Whisper Tiny English", short: "Tiny English", paramsB: 0.038, score: 5.4, source: "whisper", status: "shipping", languages: 1, license: "MIT", note: "OpenAI beam search with temperature fallback. Browser decoding can differ.", url: "https://huggingface.co/openai/whisper-tiny.en" },
    { id: "whisper-base-timestamped", catalogModelId: "whisper-base-timestamped", name: "Whisper Base", short: "Base", paramsB: 0.074, score: 4.9, source: "whisper", status: "shipping", languages: 99, license: "MIT", note: "OpenAI beam search with temperature fallback. Browser decoding can differ.", url: "https://huggingface.co/openai/whisper-base" },
    { id: "whisper-small-timestamped", catalogModelId: "whisper-small-timestamped", name: "Whisper Small", short: "Small", paramsB: 0.244, score: 3.3, source: "whisper", status: "shipping", languages: 99, license: "MIT", note: "OpenAI beam search with temperature fallback. Browser decoding can differ.", url: "https://huggingface.co/openai/whisper-small" },
    { id: "fluid-pro", name: "Fluid Speech Pro", short: "Fluid Pro", paramsB: 0.63, score: 6.06, source: "leaderboard", status: "shipping", catalogModelId: "fluid-pro", downloadMB: 801, languages: 25, license: "cc-by-4.0", rtfx: 3690.47, note: "The 0.63B multilingual model in this app. Compact variant is 801 MB; Full is 2.67 GB.", url: "https://huggingface.co/FluidVoice-Labs/fluid-speech-pro" },
    { id: "parakeet-v3", name: "Parakeet TDT 0.6B v3", short: "Parakeet v3", paramsB: 0.6, score: 7.04, source: "leaderboard", status: "other", languages: 26, license: "cc-by-4.0", rtfx: 6321.9, note: "The base model behind Parakeet Redux and Ultra.", url: "https://huggingface.co/nvidia/parakeet-tdt-0.6b-v3" },
    { id: "qwen3-0.6b", name: "Qwen3-ASR 0.6B", short: "Qwen 0.6B", paramsB: 0.78, score: 7.07, source: "leaderboard", status: "shipping", catalogModelId: "qwen3-asr-0.6b", downloadMB: 987, languages: 52, license: "apache-2.0", rtfx: 749.52, note: "The 0.6B Qwen3-ASR in this app.", url: "https://huggingface.co/Qwen/Qwen3-ASR-0.6B-hf" },
    { id: "qwen3-1.7b", name: "Qwen3-ASR 1.7B Preview", short: "Qwen 1.7B", paramsB: 2.04, score: 6.15, source: "leaderboard", status: "shipping", catalogModelId: "qwen3-asr-1.7b", downloadMB: 1918, languages: 52, license: "apache-2.0", rtfx: 835.62, note: "The app ships a 4-bit WebGPU preview. This score is for the reference checkpoint.", url: "https://huggingface.co/Qwen/Qwen3-ASR-1.7B-hf" },
    { id: "rumble", name: "Rumble-2-Flash", short: "Rumble", paramsB: 0.51, score: 6.6, source: "leaderboard", status: "shipping", catalogModelId: "rumble-2-flash", downloadMB: 656, languages: 45, license: "apache-2.0", rtfx: 6338.31, note: "The 45-language Qwen3-based model in this app. The leaderboard row evaluates English.", url: "https://huggingface.co/Reson8/Rumble-2-Flash" },
    { id: "granite", name: "Granite Speech 5.0 2B", short: "Granite 5", paramsB: 2.31, score: 6.68, source: "leaderboard", status: "shipping", catalogModelId: "granite-speech-5", downloadMB: 1730, languages: 6, license: "apache-2.0", rtfx: 548.43, note: "The 2B WebGPU-only model in this app.", url: "https://huggingface.co/ibm-granite/granite-speech-5.0-2b" },
    { id: "musci", name: "Musci ASR", short: "Musci", paramsB: 2.04, score: 5.7, source: "leaderboard", status: "other", languages: 52, license: "apache-2.0", rtfx: 774.69, note: "Current leaderboard leader. 52 languages, 2B-class.", url: "https://huggingface.co/Musci-research/Musci-ASR-qwen-1019-hf" },
    { id: "cohere", name: "Cohere Transcribe (March 2026)", short: "Cohere", paramsB: 2, score: 6.72, source: "archive", status: "other", languages: 14, license: "apache-2.0", rtfx: 923.71, note: "2B, 14 languages. q4 export is still 1.5 GB, so not a browser candidate.", url: "https://huggingface.co/CohereLabs/cohere-transcribe-03-2026" },
    { id: "canary-qwen", name: "Canary-Qwen 2.5B", short: "Canary-Qwen", paramsB: 2.5, score: 6.92, source: "archive", status: "other", languages: 1, license: "cc-by-4.0", rtfx: 881.67, note: "English leader on the older leaderboard; 2.5B.", url: "https://huggingface.co/nvidia/canary-qwen-2.5b" },
    { id: "canary-1b", name: "Canary 1B v2", short: "Canary 1B", paramsB: 1, score: 8.43, source: "leaderboard", status: "other", languages: 25, license: "cc-by-4.0", rtfx: 1853.68, note: "25 languages, 1B.", url: "https://huggingface.co/nvidia/canary-1b-v2" },
    { id: "parakeet-v2", name: "Parakeet TDT 0.6B v2", short: "Parakeet v2", paramsB: 0.6, score: 6.93, source: "leaderboard", status: "other", languages: 1, license: "cc-by-4.0", rtfx: 6148.32, note: "English-only predecessor of v3.", url: "https://huggingface.co/nvidia/parakeet-tdt-0.6b-v2" },
    { id: "whisper-turbo", name: "Whisper Large v3 Turbo", short: "Whisper Turbo", paramsB: 0.8, score: 8.75, source: "leaderboard", status: "other", languages: 99, license: "mit", rtfx: 808.92, note: "99 languages, 0.8B, MIT.", url: "https://huggingface.co/openai/whisper-large-v3-turbo" },
    { id: "whisper-v3", name: "Whisper Large v3", short: "Whisper v3", paramsB: 2, score: 8.24, source: "leaderboard", status: "other", languages: 99, license: "apache-2.0", rtfx: 470.74, note: "99 languages, 2B-class.", url: "https://huggingface.co/openai/whisper-large-v3" },
    { id: "voxtral-3b", name: "Voxtral Mini 3B", short: "Voxtral 3B", paramsB: 5, score: 8.32, source: "leaderboard", status: "other", languages: 8, license: "apache-2.0", rtfx: 179.78, note: "8 languages, 3B.", url: "https://huggingface.co/mistralai/Voxtral-Mini-3B-2507" },
    { id: "voxtral-4b", name: "Voxtral Mini 4B Realtime", short: "Voxtral 4B", paramsB: 4, score: 9.72, source: "leaderboard", status: "other", languages: 13, license: "apache-2.0", rtfx: 103.48, note: "Streaming, 13 languages, 4B.", url: "https://huggingface.co/mistralai/Voxtral-Mini-4B-Realtime-2602" },
    { id: "oruk-fourier-2b", name: "Oruk Fourier 2B", short: "Fourier", paramsB: 2.04, score: 5.52, rtfx: 254.07, source: "leaderboard", status: "other", downloadMB: 2190, languages: 1, license: "CC BY-NC 4.0", note: "Size refers to the publisher’s browser GGUF. The ONNX INT8 bundle is 2.41 GB. Our separate noisy four-clip CPU test measured 41.2% WER.", url: "https://huggingface.co/oruk/oruk-fourier-2b" },
    { id: "moss", name: "MOSS Transcribe Diarize", short: "MOSS", downloadMB: 745, paramsB: 0.91, score: 6.91, source: "leaderboard", status: "other", languages: 50, license: "apache-2.0", rtfx: 387.46, note: "50 languages plus diarization. The separate 745 MB INT4 prototype generated text on silence.", url: "https://huggingface.co/OpenMOSS-Team/MOSS-Transcribe-Diarize" },
    { id: "fun-asr", name: "Fun-ASR Nano", short: "Fun-ASR", paramsB: 0.83, score: 8.54, source: "archive", status: "other", languages: 4, license: "apache-2.0", rtfx: 506.37, note: "Chinese/English/Japanese, 0.83B.", url: "https://huggingface.co/FunAudioLLM/Fun-ASR-Nano-2512-hf" },
    { id: "nemotron-stream", name: "Nemotron Streaming 0.6B", short: "Nemotron Stream", paramsB: 0.62, score: 7.47, source: "leaderboard", status: "other", languages: 1, license: "nvidia-open-model-license", rtfx: 1115.95, note: "English streaming baseline.", url: "https://huggingface.co/nvidia/nemotron-speech-streaming-en-0.6b" },
    { id: "nemotron-35-stream", catalogModelId: "nemotron-streaming", name: "Nemotron 3.5 ASR Streaming", short: "Nemotron 3.5 Stream", paramsB: 0.64, score: 11.09, source: "leaderboard", status: "shipping", languages: 15, license: "OpenMDW-1.1", rtfx: 1353.11, note: "Original streaming model. The app runs INT4 and exposes 15 languages.", url: "https://huggingface.co/nvidia/nemotron-3.5-asr-streaming-0.6b" },
    { id: "kroko", name: "Kroko ASR XL", short: "Kroko", paramsB: 0.15, score: 6.59, source: "leaderboard", status: "other", languages: 1, license: "kroko-community-model-license-2.1", rtfx: 27988.46, note: "A 0.15B English model that is remarkably strong for its size.", url: "https://huggingface.co/Banafo/Kroko-ASR-XL-EN-Offline" },
    { id: "thewhisper", name: "TheWhisper Large v3 Turbo", short: "TheWhisper", paramsB: 0.8, score: 5.65, source: "leaderboard", status: "other", languages: 28, license: "cc-by-4.0", rtfx: 1210.76, note: "Optimized 0.8B Whisper Turbo.", url: "https://huggingface.co/TheStageAI/thewhisper-large-v3-turbo" },
    { id: "ark-06", name: "ARK ASR 0.6B", short: "ARK 0.6B", paramsB: 1.15, score: 6.75, source: "leaderboard", status: "other", languages: 19, license: "apache-2.0", rtfx: 664.56, note: "19 languages, 0.6B.", url: "https://huggingface.co/Edge0/ARK-ASR-0.6B" },
    { id: "phonon-25", name: "Phonon-2.5", short: "Phonon 2.5", paramsB: 0.6, score: 7.16, source: "leaderboard", status: "shipping", catalogModelId: "phonon-2.5", downloadMB: 380, languages: 25, license: "cc-by-4.0", rtfx: 1898.26, note: "The app ships the 380 MB community ONNX export.", url: "https://huggingface.co/FermionResearch/Phonon-2.5" },
    { id: "granite-470", name: "Granite 5.0 470M TurboCTC (NC)", short: "Granite 470M", paramsB: 0.47, score: 6.98, source: "leaderboard", status: "other", languages: 1, license: "cc-by-nc-sa-4.0", rtfx: 21082.03, note: "0.47B non-commercial CTC model.", url: "https://huggingface.co/ibm-granite/granite-speech-5.0-470m-turboctc-nc" },
    { id: "owsm", name: "OWSM CTC v4 1B", short: "OWSM", paramsB: 1, score: 9.26, source: "leaderboard", status: "other", languages: 75, license: "cc-by-4.0", rtfx: 783.3, note: "75 languages, 1B CTC.", url: "https://huggingface.co/espnet/owsm_ctc_v4_1B" },
    { id: "audio8", name: "Audio8 ASR 0.1B", short: "Audio8", paramsB: 0.32, score: 9.3, source: "archive", status: "other", languages: 7, license: "apache-2.0", rtfx: 725.78, note: "7 languages, 0.32B.", url: "https://huggingface.co/Edge0/Audio8-ASR-0.1B" },
    { id: "futo", name: "FUTO ASR4All L", short: "FUTO", paramsB: 0.1, score: 9.97, source: "leaderboard", status: "other", languages: 1, license: "futo-model-weights-ethical-use-1.0", rtfx: 20971.29, note: "0.1B English model with a custom ethical-use license.", url: "https://huggingface.co/futo-org/asr4all-l" },
    { id: "niagara", name: "Niagara 84M", short: "Niagara", paramsB: 0.08, score: 10.9, source: "leaderboard", status: "other", languages: 1, license: "applied-brain-research-open-license", rtfx: 1940.83, note: "84M English model with a custom license.", url: "https://huggingface.co/abr-ai/niagara-84m-batch.en" },
    { id: "sov", name: "SOV Transcribe 1", short: "SOV", paramsB: 26.6, score: 5.96, source: "leaderboard", status: "other", languages: 7, license: "apache-2.0", rtfx: 600.92, note: "26.6B, 7 languages.", url: "https://huggingface.co/salesforce-sovereign-intelligence/SOV-Transcribe-1" },
    { id: "hojo", name: "Hojo ASR V1", short: "Hojo", paramsB: 5.18, score: 6.74, source: "archive", status: "other", languages: 2, license: "apache-2.0", rtfx: 73.39, note: "5.18B, 2 languages.", url: "https://huggingface.co/HojoAI/Hojo-ASR-V1" },
    { id: "higgs-stt", name: "Higgs Audio v3 STT", short: "Higgs STT", paramsB: 2.68, score: 6.98, source: "archive", status: "other", languages: 1, license: "apache-2.0", rtfx: 109.65, note: "2.68B English STT.", url: "https://huggingface.co/bosonai/higgs-audio-v3-stt" },
    { id: "luciole", name: "Luciole 8B Audio", short: "Luciole", paramsB: 8.69, score: 8.73, source: "leaderboard", status: "other", languages: 7, license: "apache-2.0", rtfx: 999.2, note: "8.69B French/English audio model.", url: "https://huggingface.co/OpenLLM-France/Luciole-8B-Audio-1.0" },
    { id: "vibevoice", name: "VibeVoice ASR", short: "VibeVoice", paramsB: 8, score: 9.54, source: "leaderboard", status: "other", languages: 50, license: "mit", rtfx: 217.89, note: "8B, 50 languages.", url: "https://huggingface.co/microsoft/VibeVoice-ASR-HF" },
    { id: "zipformer", name: "Zipformer 290M", short: "Zipformer", paramsB: 0.29, score: 8.07, source: "leaderboard", status: "other", languages: 1, license: "cc-by-nc-4.0", rtfx: 22109.49, note: "0.29B non-commercial transducer.", url: "https://huggingface.co/soundsgoodai/Zipformer-cr-ctc-transducer-XL-290M" },
    { id: "granite-41", name: "Granite Speech 4.1 2B", short: "Granite 4.1", paramsB: 2, score: 7.03, source: "leaderboard", status: "other", languages: 6, license: "apache-2.0", rtfx: 546.84, note: "Previous Granite generation.", url: "https://huggingface.co/ibm-granite/granite-speech-4.1-2b" },
    { id: "omniasr-7b", name: "OmniASR 7B LLM", short: "OmniASR 7B", paramsB: 7.81, score: 9.51, source: "leaderboard", status: "other", languages: 1676, license: "apache-2.0", rtfx: 145.14, note: "The 7B LLM member of the OmniASR family. The app ships the 300M CTC model.", url: "https://huggingface.co/hf-audio/omniasr-llm-7b-v2" },
    { id: "fluid-mini", name: "Fluid Speech Mini", short: "Fluid Mini", paramsB: 0.6, score: 4.53, source: "publisher", status: "shipping", catalogModelId: "fluid-mini", downloadMB: 300, languages: 1, license: "CC BY 4.0", note: "FluidVoice, average on 8 English sets. Not the leaderboard mix." },
    { id: "parakeet-redux", name: "Parakeet Redux", short: "Redux", paramsB: 0.6, score: 5.69, source: "publisher", status: "shipping", catalogModelId: "parakeet-redux", downloadMB: 263, languages: 25, license: "CC BY 4.0", note: "Moondream, average on 7 English sets. Ternary encoder." },
    { id: "parakeet-ultra", catalogModelId: "parakeet-ultra", name: "Parakeet Ultra", short: "Ultra", paramsB: 0.6, score: 5.8, source: "publisher", status: "shipping", downloadMB: 497, languages: 25, license: "CC BY 4.0", note: "Moondream, average on 7 English sets. int4 WebGPU ONNX export." },
    { id: "phonon-2", name: "Phonon-2", short: "Phonon-2", paramsB: 0.6, score: 5.21, source: "publisher", status: "other", languages: 1, license: "CC BY 4.0", note: "Fermion, average on 7 English sets. English-only predecessor to Phonon-2.5." },
    { id: "moonshine-tiny", name: "Moonshine Tiny", short: "Moonshine Tiny", paramsB: 0.027, score: 12.66, source: "publisher", status: "shipping", catalogModelId: "moonshine-tiny", downloadMB: 113, languages: 1, license: "MIT", note: "Moonshine, average on 8 English sets." },
    { id: "moonshine-base", name: "Moonshine Base", short: "Moonshine Base", paramsB: 0.061, score: 10.07, source: "publisher", status: "shipping", catalogModelId: "moonshine-base", downloadMB: 251, languages: 1, license: "MIT", note: "Moonshine, average on 8 English sets." },
    ],
  },
  {
    id: 'tts',
    label: 'Text to speech',
    sourceLabel: 'Open TTS Leaderboard',
    sourceUrl: 'https://huggingface.co/spaces/hf-audio/open_tts_leaderboard',
    points: [
    {
      id: 'pokka', name: 'Pokka', short: 'Pokka', paramsB: 0.421, score: 1.32, utmos: 4.325,
      evaluation: 'EN Studio · 50 prompts', source: 'publisher', status: 'other',
      downloadMB: 497, languages: 25, license: 'Apache 2.0',
      note: 'Q8 streaming synthesis with 40 preset voices and cloning from 5 to 10 seconds of speech. Mimi and voice presets have separate attribution terms.',
      url: 'https://huggingface.co/bgub/pokka',
    },
    {
      id: 'pokka-mini', name: 'Pokka Mini', short: 'Pokka Mini', paramsB: 0.12,
      score: 1.20, utmos: 4.061, evaluation: 'EN Studio · 50 prompts',
      source: 'publisher', status: 'other', downloadMB: 162, languages: 15, license: 'Apache 2.0',
      note: '91M backbone plus vocoder. The Q8 package includes 30 presets and the Mimi voice encoder for cloning. Check attribution for each voice.',
      url: 'https://huggingface.co/bgub/pokka',
    },
    {
      id: 'pokka-mini-web', name: 'Pokka Mini Web', short: 'Pokka Web', paramsB: 0.12,
      score: 1.08, utmos: 4.027, evaluation: 'EN Studio · 50 prompts',
      source: 'publisher', status: 'shipping', downloadMB: 143, languages: 15, license: 'Apache 2.0',
      note: '91M backbone plus vocoder. 30 presets. No voice cloning. Our separate Edge trial on 16 English prompts reached 20.4× real time on WebGPU and 1.59× on WASM. Brazilian Portuguese reached 21.9× and 1.84× respectively.',
      url: 'https://huggingface.co/bgub/pokka',
    },
    {
      id: 'voxcpm2', name: 'VoxCPM2', short: 'VoxCPM2', paramsB: 2, score: 1.84,
      evaluation: 'Seed-TTS-eval · English', source: 'publisher', status: 'other',
      languages: 30, license: 'Apache 2.0',
      note: 'Voice design from a description, controllable cloning and 48 kHz output. OpenBMB scored the original model. The community INT8 ONNX package is about 2.74 GB.',
      url: 'https://huggingface.co/openbmb/VoxCPM2',
    },
    {
      ...zonosSmall, score: 4.84, evaluation: 'ZTTS2-Eval Clean · 35 languages',
      note: 'Macro-average WER across 35 languages. Zyphra supports over 100 speech languages and 44.1 kHz output. The NVFP4 runtime needs about 40 GiB of GPU memory.',
    },
    { id: "reverb", name: "Reverb-TTS", short: "Reverb", paramsB: 0.297, score: 1.79, source: "leaderboard", status: "shipping", downloadMB: 191, languages: 7, license: "CC BY-NC 4.0", rtfx: 200.23, utmos: 4.46, note: "Voice cloning with a reference recording. Download excludes the separate codec.", url: "https://huggingface.co/software-mansion/Reverb-TTS" },
    { id: "kale", name: "Kale TTS 1 Tiny", short: "Kale", paramsB: 0.0457, score: 7.22, source: "clarity", status: "shipping", downloadMB: 87, languages: 1, license: "Apache 2.0", note: "Approximate publisher result across 192 English lines and ten voices. Maya-1 baseline 5.82% plus 1.4 percentage points. Includes browser support files.", url: "https://huggingface.co/KaleComputer/kale-tts-1-tiny" },
    { id: "ming", name: "Ming 3.0 TTS", short: "Ming 3.0", paramsB: 1.48, score: 3.29, source: "leaderboard", status: "other", languages: 7, license: "mit", rtfx: 1.15, utmos: 4.3, note: "0.5B core; 1.48B on the leaderboard including the codec. 7 languages, voice cloning.", url: "https://huggingface.co/inclusionAI/Ming-3.0-tts-0.5B" },
    { id: "omnivoice", name: "OmniVoice", short: "OmniVoice", paramsB: 0.81, score: 4.07, source: "leaderboard", status: "other", languages: 646, license: "cc-by-nc", rtfx: 40.09, utmos: 4.31, note: "0.81B, 646 languages, voice cloning. Non-commercial.", url: "https://huggingface.co/k2-fsa/OmniVoice" },
    { id: "supertonic-3", name: "Supertonic 3", short: "Supertonic 3", paramsB: 0.1, score: 3.73, source: "leaderboard", status: "shipping", downloadMB: 398, languages: 31, license: "Open RAIL-M", rtfx: 51.52, utmos: 4.45, note: "31 languages, ~99M params, 44.1 kHz, OpenRAIL-M.", url: "https://huggingface.co/Supertone/supertonic-3" },
    { id: "kokoro", name: "Kokoro-82M", short: "Kokoro", paramsB: 0.082, score: 1.97, source: "leaderboard", status: "shipping", downloadMB: 88, languages: 8, license: "Apache 2.0", rtfx: 73.29, utmos: 4.51, note: "The app's Kokoro engine. 325 MB FP32, 88 MB Q8.", url: "https://huggingface.co/hexgrad/Kokoro-82M" },
    { id: "inflect-mini", name: "Inflect Mini v3", short: "Inflect Mini", paramsB: 0.0343, score: 3.37, source: "leaderboard", status: "other", languages: 1, license: "apache-2.0", rtfx: 48.37, utmos: 4.46, note: "34.3M, English, Apache 2.0.", url: "https://huggingface.co/owensong/Inflect-Mini-v3" },
    { id: "inflect-micro", name: "Inflect Micro v3", short: "Inflect Micro", paramsB: 0.0118, score: 0.79, source: "archive", status: "other", languages: 1, license: "apache-2.0", rtfx: 66.5, utmos: 4.35, note: "11.8M, English, Apache 2.0.", url: "https://huggingface.co/owensong/Inflect-Micro-v3" },
    { id: "magpie", name: "Magpie TTS 357M", short: "Magpie", paramsB: 0.31, score: 8.56, source: "leaderboard", status: "other", languages: 9, license: "custom", rtfx: 12.01, utmos: 4.46, note: "0.31B, 9 languages.", url: "https://huggingface.co/nvidia/magpie_tts_multilingual_357m" },
    { id: "fish-s2", name: "Fish S2 Pro", short: "Fish S2", paramsB: 4.95, score: 0.78, source: "archive", status: "other", languages: 83, license: "custom", rtfx: 0.4, utmos: 4.44, note: "4.95B, 83 languages, voice cloning.", url: "https://huggingface.co/fishaudio/s2-pro" },
    { id: "audio8-tts", name: "Audio8 TTS 0.6B", short: "Audio8 TTS", paramsB: 0.94, score: 3.74, source: "leaderboard", status: "other", languages: 23, license: "apache-2.0", rtfx: 10.88, utmos: 4.44, note: "0.94B, 23 languages, voice cloning.", url: "https://huggingface.co/Edge0/Audio8-TTS-Realistic-0.6b" },
    { id: "phonon-31m", name: "Phonon 31M", short: "Phonon 31M", paramsB: 0.0411, score: 1.78, source: "leaderboard", status: "shipping", downloadMB: 65, languages: 1, license: "Apache 2.0", rtfx: 4.7, utmos: 4.45, note: "31M core plus the Mimi codec; 41.1M on the leaderboard. English, 24 kHz streaming.", url: "https://huggingface.co/gradium/phonon-31m-en" },
    { id: "tiny-voca", name: "tiny-voca (F2)", short: "tiny-voca", paramsB: 0.0045, score: 2.29, source: "leaderboard", status: "shipping", downloadMB: 21, languages: 1, license: "apache-2.0", rtfx: 56.28, utmos: 4.43, note: "The app's bundled 4.5M English voice. 21 MB, Apache 2.0.", url: "https://huggingface.co/n4ze3m/tiny-voca" },
    { id: "paradee", name: "Paradee 8M", short: "Paradee", paramsB: 0.008, score: 2.06, source: "leaderboard", status: "other", languages: 4, license: "apache-2.0", rtfx: 49.43, utmos: 4.38, note: "8M, 4 languages, Apache 2.0.", url: "https://huggingface.co/sahilmahendrakar/Paradee-8M-v1.3" },
    { id: "pivo", name: "PiVo 1.4M", short: "PiVo", paramsB: 0.0014, score: 4.89, source: "leaderboard", status: "other", languages: 1, license: "apache-2.0", rtfx: 11.31, utmos: 4.33, note: "1.4M, English, Apache 2.0.", url: "https://huggingface.co/empero-ai/PiVo-1.4M" },
    { id: "phonon-40m", name: "Phonon 40M (NC)", short: "Phonon 40M", paramsB: 0.0505, score: 1.94, source: "leaderboard", status: "other", languages: 1, license: "CC-BY-NC-4.0", rtfx: 4.28, utmos: 4.45, note: "40M, English, CC BY-NC 4.0.", url: "https://huggingface.co/gradium/phonon-40m-en" },
    { id: "pocket", name: "Pocket TTS", short: "Pocket", paramsB: 0.1, score: 3.27, source: "leaderboard", status: "other", languages: 6, license: "cc-by-4.0", rtfx: 9.32, utmos: 4.37, note: "0.1B, 6 languages, CC BY 4.0.", url: "https://huggingface.co/kyutai/pocket-tts" },
    { id: "cosyvoice3", name: "CosyVoice3 0.5B", short: "CosyVoice3", paramsB: 0.11, score: 3.81, source: "leaderboard", status: "other", languages: 9, license: "cc-by-4.0", rtfx: 2.78, utmos: 4.31, note: "0.11B, 9 languages, voice cloning.", url: "https://huggingface.co/FunAudioLLM/Fun-CosyVoice3-0.5B-2512" },
    { id: "auk", name: "AuK", short: "AuK", paramsB: 1.53, score: 5.1, source: "leaderboard", status: "other", languages: 2, license: "mit", rtfx: 6.24, utmos: 4.08, note: "1.53B, 2 languages, MIT.", url: "https://huggingface.co/tencent/AuK" },
    { id: "steer-edge", name: "Steer TTS Edge (NC)", short: "Steer Edge", paramsB: 0.0155, score: 3.69, source: "leaderboard", status: "other", languages: 1, license: "cc-by-nc-4.0", rtfx: 95.95, utmos: 4.32, note: "15.5M, English, CC BY-NC 4.0.", url: "https://huggingface.co/WhissleAI/steer-tts-edge" },
    { id: "woof", name: "Underdog Woof", short: "Woof", paramsB: 0.038, score: 1.88, source: "leaderboard", status: "shipping", downloadMB: 41, languages: 1, license: "Underdog NC 1.0", rtfx: 13.47, utmos: 4.45, note: "The app's 38M English voice. Non-commercial; two voices.", url: "https://huggingface.co/ConwayResearch/Underdog-Woof" },
    { id: "qwen3-tts", name: "Qwen3-TTS 1.7B", short: "Qwen3-TTS", paramsB: 1.92, score: 3.08, source: "leaderboard", status: "other", languages: 10, license: "Apache 2.0", rtfx: 12.82, utmos: 4.43, note: "1.7B core; 1.92B on the leaderboard including the codec. 10 languages.", url: "https://huggingface.co/Qwen/Qwen3-TTS-12Hz-1.7B-CustomVoice" },
    { id: "chatterbox", name: "Chatterbox", short: "Chatterbox", paramsB: 0.8, score: 3.84, source: "leaderboard", status: "other", license: "mit", rtfx: 2.18, utmos: 4.41, note: "0.8B, voice cloning, MIT.", url: "https://huggingface.co/ResembleAI/chatterbox" },
    { id: "lfm25", name: "LFM2.5 Audio 1.5B", short: "LFM2.5", paramsB: 1.53, score: 1, source: "archive", status: "other", languages: 1, license: "custom", rtfx: 1.78, utmos: 4.33, note: "1.53B, English, custom license.", url: "https://huggingface.co/LiquidAI/LFM2.5-Audio-1.5B" },
    ],
  },
];

// December release comparisons have different evaluation sets from the November map.
// Keep the publisher's comparison population and metric with each snapshot.
export const RELEASE_BENCHMARKS = {
  asr: {
    title: 'English transcription · 7 datasets',
    source: 'Cohere · Open ASR results',
    url: 'https://cohere.com/blog/transcribe-2',
    guide: 'Average word error rate, lower is better. Ranks cover these four models only. The main leaderboard includes two additional private sets.',
    rows: [
      { name: 'Cohere Transcribe 2.0', id: 'cohere-transcribe-2', score: '4.39%', rank: 1 },
      { name: 'Cohere Transcribe 2.0 Nano', id: 'cohere-transcribe-2-nano', score: '5.22%', rank: 2 },
      { releaseId: 'cohere', name: 'Cohere Transcribe (March 2026)', score: '6.26%', rank: 3 },
      { releaseId: 'whisper-v3', name: 'Whisper large-v3', score: '7.84%', rank: 4 },
    ],
  },
  agents: {
    title: 'Speech to speech · 21 models',
    source: 'Fish Audio · Artificial Analysis',
    url: 'https://fish.audio/realtime1-mini/',
    guide: 'Speech-to-Speech Index, higher is better. Top four of 21 voice agents on December 13, 2026.',
    rows: [
      { releaseId: 'gemini-live', name: 'Gemini 4 Live (High)', score: '86.6', rank: 1 },
      { releaseId: 'grok-voice', name: 'Grok Voice 3.0', score: '85.5', rank: 2 },
      { name: 'Fish Audio Realtime1-Mini', id: 'fish-realtime1-mini', score: '84.9', rank: 3 },
      { releaseId: 'gpt-live', name: 'GPT-Live-1 (Astra, medium)', score: '83.6', rank: 4 },
    ],
  },
  ocr: {
    title: 'Document parsing · OmniDocBench v1.6',
    source: 'PaddlePaddle · Model card',
    url: 'https://huggingface.co/PaddlePaddle/PaddleOCR-VL-1.8',
    guide: 'Overall score, higher is better. First among the systems compared by PaddlePaddle. The score covers full pages, including layout and reading order.',
    rows: [{ name: 'PaddleOCR-VL 1.8', id: 'ocr-vl', score: '97.44', rank: 1 }],
  },
} satisfies Record<string, {
  title: string;
  source: string;
  url: string;
  guide: string;
  rows: { name: string; id?: string; releaseId?: string; score: string; rank: number }[];
}>;
