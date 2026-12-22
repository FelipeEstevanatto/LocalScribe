import { compareRelease, releaseLabel } from './model-releases';
import { MUSIC_MODEL_VARIANTS, type SpectralModel } from './music-model';

type Trial = {
  model: SpectralModel | 'fp16';
  first: number;
  previous: number;
  // warm seconds, vocal SDR, accompaniment SDR
  clips: [number, number, number][];
};
const songs = ['So Easy', 'Siren', 'Borderline'];
const trials: Trial[] = [
  {"model":"scnet","first":3.2369,"clips":[[0.3687,17.1949,22.1913],[0.3622,4.76,8.1484],[0.3643,9.6521,12.18]],"previous":4.3139},
  {"model":"kara","first":1.4756,"clips":[[0.7565,6.7162,11.7127],[0.727,5.0695,8.4579],[0.7237,5.1402,7.6681]],"previous":6.9395},
  {"model":"kim","first":2.6127,"clips":[[1.0311,17.5329,22.5293],[1.0311,8.2072,11.5956],[1.0341,10.5857,13.1136]],"previous":12.1142},
  {"model":"fp16","first":3.6583,"clips":[[0.6085,15.5923,20.5888],[0.5996,6.1821,9.5705],[0.5818,7.7923,10.3202]],"previous":5.6119},
  {"model":"mel","first":7.0818,"clips":[[1.3167,19.0107,24.0072],[1.2271,9.1227,12.5111],[1.2606,10.9695,13.4974]],"previous":32.5385}
];

export function separationTrials(order = '') {
  const rows = trials.map(({model, first, previous, clips}) => {
    const spec = MUSIC_MODEL_VARIANTS[model];
    const name = model === 'fp16' ? 'HTDemucs' : spec.label;
    const time = clips.map(c => c[0]).sort((a,b) => a-b)[1];
    const mean = (i: number) => clips.reduce((n,c) => n+c[i], 0) / clips.length;
    const precision = 'precision' in spec ? spec.precision : 'FP16';
    return { model, name, time, precision, spec, first, previous, clips, vocal: mean(1), music: mean(2) };
  }).sort((a,b) => b.vocal - a.vocal);
  const best = rows[0].vocal;
  const fastest = Math.min(...rows.map(r => r.time));
  if (order) rows.sort((a, b) => compareRelease(a.model, b.model, order === 'new'));
  const details = rows.map(({model, name, time, precision, spec, first, previous, clips, vocal, music}) => `
    <details class="sep-row">
      <summary class="sep-scores">
        <span>${name}<small>${precision} · ${Math.round(spec.bytes / 1e6)} MB · ${releaseLabel(model)}</small></span>
        <span>${vocal.toFixed(2)}<i style="width:${100 * vocal / best}%"></i></span>
        <span>${music.toFixed(2)}</span>
        <span>${time.toFixed(2)} s<i style="width:${100 * fastest / time}%"></i></span>
      </summary>
      <div class="sep-info">
        <p class="map-guide">${"hint" in spec ? spec.hint : "Balanced separation · default"}</p>
        <div class="sep-scores"><b>Track</b><b>Vocals</b><b>Music</b><b>Time</b></div>
        ${clips.map(([t,v,m],i) => `<div class="sep-scores"><span>${songs[i]}</span><span>${v.toFixed(2)}</span><span>${m.toFixed(2)}</span><span>${t.toFixed(2)} s</span></div>`).join('')}
        <p class="map-guide">First run with local weights · ${first.toFixed(2)} s. Previous CPU median · ${previous.toFixed(2)} s. WebGPU speedup · ${(previous/time).toFixed(2)}×.</p>
        ${model === 'scnet' ? '<p class="map-guide">GPU recurrence and FFT · 8.45× faster than the previous hybrid run (3.08 s). Four stems · 0.39 s.</p>' : ''}
        <div class="map-caption">
          <button class="btn-secondary" data-trial-engine="${model === 'fp16' ? 'demucs' : model}">Use ${name} →</button>
          ${model === "scnet" ? '<button class="btn-secondary" data-separate="stems" data-trial-engine="scnet">4 stems →</button>' : ""}
          <a target="_blank" rel="noreferrer" href="${spec.url.split('/resolve/')[0]}">Weights ↗</a>
        </div>
      </div>
    </details>`).join('');
  return `<section class="map-group">
    <div class="map-caption"><h3>Vocals + music</h3><a href="https://github.com/sigsep/sigsep-mus-db/releases/tag/v0.4.0" target="_blank" rel="noreferrer">MUSDB18 samples ↗</a></div>
    <p class="map-guide">Edge · RTX 3060 Ti · WebGPU · one pass. Ranked by vocal SDR (higher is better). Expand a model to see each track or try it.</p>
    <div class="sep-scores sep-head"><b>Model</b><b>Vocals</b><b>Music</b><b>Time</b></div>
    ${details}
    <p class="map-guide">Mean SDR in dB. Time is the median warm run for three 6.8 s clips. Downloads excluded. KARA 2 aims to keep backing vocals in the music, which counts against its score here.</p>
  </section>`;
}
