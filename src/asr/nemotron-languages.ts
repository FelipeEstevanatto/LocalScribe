// NVIDIA processor_config.json prompt_dictionary, transcription-ready locales.
// The generic "pt" prompt means pt-PT, so expose both Portuguese locales.
export const NEMOTRON_PROMPTS = new Map([
  ['English (US)', 0], ['English (UK)', 1],
  ['Spanish (Spain)', 2], ['Spanish (US)', 3],
  ['French (France)', 8], ['French (Canada)', 100],
  ['Italian', 15], ['Brazilian Portuguese', 12], ['Portuguese (Portugal)', 13],
  ['Dutch', 16], ['German', 9], ['Turkish', 18], ['Russian', 11],
  ['Arabic', 7], ['Hindi', 6], ['Japanese', 10], ['Korean', 14],
  ['Vietnamese', 33], ['Ukrainian', 19],
]);

export function nemotronPrompt(language: string): number {
  return NEMOTRON_PROMPTS.get(language) ?? 101;
}
