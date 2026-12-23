const MODEL_BASE = 'https://huggingface.co/StemSplitio/htdemucs-onnx/resolve/d54ed9eb60e258ea82131c6ee14578628816456a/';
const MODEL_6S_BASE = 'https://huggingface.co/StemSplitio/htdemucs-6s-onnx/resolve/49df9b6989cf2150840ea65b0bef77a2e471b678/';

export const MUSIC_MODEL_CACHE = 'localscribe-htdemucs-v1';

/** Stem order in each export's `stems[1, n, 2, 343980]` output. */
export const STEMS_4 = ['Drums', 'Bass', 'Other', 'Vocals'];
export const STEMS_6 = ['Drums', 'Bass', 'Other', 'Vocals', 'Guitar', 'Piano'];

const UNBLEND = 'https://huggingface.co/Ryan5453/unblend/resolve/6a39938a4d3bf16e243ce826f2b9e76a8a18a4f7/';
const SUBROFORMER = 'https://huggingface.co/archimickey/SubRoFormer/resolve/52aec5eb034f06b897421de603b09622d83a9548/checkpoints/subroformer_base_4stem_1400000_ema';
const SUB_STEMS = ['Vocals', 'Bass', 'Drums', 'Other'];
export const SPECTRAL_MODELS = {
  subema: { label: 'SubRoFormer Base EMA', url: SUBROFORMER + '_fp16.safetensors', bytes: 207349744, stems: SUB_STEMS, hint: 'WebGPU only · 2 or 4 stems', precision: 'FP16' },
  subperc: { label: 'SubRoFormer Perceptual', url: SUBROFORMER + '_perceptual_finetuned_200000_fp16.safetensors', bytes: 207349784, stems: SUB_STEMS, hint: 'WebGPU only · perceptual fine-tuning', precision: 'FP16' },
  scnet: { label: 'SCNet Small', url: UNBLEND + 'scnet_small_fp16.onnx', bytes: 27_057_704, stems: STEMS_4, hint: 'Smallest download · 2 or 4 stems', precision: 'FP16' },
  kim: { label: 'Kim Vocal 2', url: 'https://huggingface.co/Blane187/all_public_uvr_models/resolve/fddec39677560e41e3194f24a9e4c4cd32ef0e83/Kim_Vocal_2.onnx', bytes: 66_759_214, stems: ['Vocals'], hint: 'Lead and backing vocals', precision: 'FP32' },
  kara: { label: 'KARA 2', url: 'https://huggingface.co/AI4future/RVC/resolve/1e08b7b9fbf50c7bd425e037412d81d712457f8c/UVR_MDXNET_KARA_2.onnx', bytes: 52_786_726, stems: ['Vocals'], hint: 'Keep backing vocals in music', precision: 'FP32' },
  mel: { label: 'Mel-Band RoFormer', url: UNBLEND + 'melband_roformer_kim_fp16.onnx', bytes: 473_549_669, stems: ['Vocals'], hint: 'Vocals + music · large download', precision: 'FP16' },
};
export type SpectralModel = keyof typeof SPECTRAL_MODELS;
export const MUSIC_MODEL_VARIANTS = {
  ...SPECTRAL_MODELS,
  fp32: { url: MODEL_BASE + 'htdemucs.onnx', bytes: 316_446_953, stems: STEMS_4, label: '4-stem · full precision' },
  fp16: { url: MODEL_BASE + 'htdemucs_fp16weights.onnx', bytes: 165_612_636, stems: STEMS_4, label: '4-stem · standard' },
  '6s-fp32': { url: MODEL_6S_BASE + 'htdemucs_6s.onnx', bytes: 258_159_781, stems: STEMS_6, label: '6-stem · full precision' },
  '6s-fp16': { url: MODEL_6S_BASE + 'htdemucs_6s_fp16weights.onnx', bytes: 136_428_532, stems: STEMS_6, label: '6-stem · standard' },
};

export type MusicModelVariant = keyof typeof MUSIC_MODEL_VARIANTS;
export function isSubRoformer(id: string): id is 'subema' | 'subperc' {
  return id === 'subema' || id === 'subperc';
}
