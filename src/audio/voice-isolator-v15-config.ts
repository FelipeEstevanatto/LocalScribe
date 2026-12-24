/** Source checkpoint, cache names, and limits for Inworld Voice Isolator v1.5. */
export const VOICE_ISOLATOR_V15 = {
  repo: 'inworld/voice-isolator-v1.5',
  revision: '14391577db79d697cd9128bf04d0cb8ce511c2b9',
  url: 'https://huggingface.co/inworld/voice-isolator-v1.5/resolve/14391577db79d697cd9128bf04d0cb8ce511c2b9/denoiser.safetensors',
  /** Official safetensors checkpoint size. Only the speech-network tensors are fetched. */
  bytes: 523_727_752,
  /** Cache Storage bucket holding the repacked speech network. */
  cache: 'localscribe-voice-isolator-v15-v2',
  /** Earlier layout cache; removed after a successful load. */
  legacyCaches: ['localscribe-voice-isolator-v15-v1'],
  /** Synthetic cache key for the packed blob (never fetched over the network). */
  packedKey: 'https://localscribe.local/inworld/voice-isolator-v15/weights-f16-v2.bin',
  /** Expected packed blob size; see voice-isolator-v15-manifest.json. */
  packedBytes: 129_821_440,
} as const;
