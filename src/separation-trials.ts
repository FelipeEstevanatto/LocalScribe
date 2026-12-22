import { compareRelease, releaseLabel } from './model-releases';
import { MUSIC_MODEL_VARIANTS, type SpectralModel } from './music-model';

type Trial = {
  model: SpectralModel | 'fp16';
  first: number;
  // warm seconds, vocal SDR, accompaniment SDR
  clips: [number, number, number][];
};
const songs = ['So Easy', 'Siren', 'Borderline'];
const trials: Trial[] = [
  {"model":"scnet","first":5.5061,"clips":[[4.5304,17.1939,22.1904],[4.493,4.7644,8.1528],[4.5596,9.6507,12.1786]]},
  {"model":"kara","first":7.6855,"clips":[[7.369,6.7162,11.7127],[7.1943,5.0695,8.4579],[7.0794,5.1402,7.6681]]},
  {"model":"kim","first":12.3886,"clips":[[11.9574,17.5329,22.5293],[11.9439,8.2072,11.5956],[12.0095,10.5857,13.1136]]},
  {"model":"fp16","first":16.3119,"clips":[[4.7415,15.5929,20.5894],[4.8361,6.1822,9.5706],[4.6075,7.7925,10.3204]]},
  {"model":"mel","first":37.5439,"clips":[[32.0614,19.0161,24.0126],[34.1032,9.1218,12.5102],[32.7539,10.9723,13.5002]]}
];

export function separationTrials(order = '') {
  const rows = trials.map(({model, first, clips}) => {
    const spec = MUSIC_MODEL_VARIANTS[model];
    const name = model === 'fp16' ? 'HTDemucs' : spec.label;
    const time = clips.map(c => c[0]).sort((a,b) => a-b)[1];
    const mean = (i: number) => clips.reduce((n,c) => n+c[i], 0) / clips.length;
    const precision = 'precision' in spec ? spec.precision : 'FP16';
    return { model, name, time, precision, spec, first, clips, vocal: mean(1), music: mean(2) };
  }).sort((a,b) => b.vocal - a.vocal);
  const best = rows[0].vocal;
  const fastest = Math.min(...rows.map(r => r.time));
  const baseline = rows.find(r => r.model === 'fp16')!.time;
  if (order) rows.sort((a, b) => compareRelease(a.model, b.model, order === 'new'));
  const details = rows.map(({model, name, time, precision, spec, first, clips, vocal, music}) => `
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
        <p class="map-guide">First run with local weights · ${first.toFixed(2)} s. ${model === 'fp16' ? 'Timing baseline.' : 'Speed · ' + (baseline/time).toFixed(2) + '× HTDemucs.'}</p>
        <div class="map-caption">
          <button class="btn-secondary" data-trial-engine="${model === 'fp16' ? 'demucs' : model}">Use ${name} →</button>
          ${model === "scnet" ? '<button class="btn-secondary" data-separate="stems" data-trial-engine="scnet">4 stems →</button>' : ""}
          <a target="_blank" rel="noreferrer" href="${spec.url.split('/resolve/')[0]}">Weights ↗</a>
        </div>
      </div>
    </details>`).join('');
  return `<section class="map-group">
    <div class="map-caption"><h3>Vocals + music</h3><a href="https://github.com/sigsep/sigsep-mus-db/releases/tag/v0.4.0" target="_blank" rel="noreferrer">MUSDB18 samples ↗</a></div>
    <p class="map-guide">Edge · CPU · one pass. Ranked by vocal SDR (higher is better). Expand a model to see each track or try it.</p>
    <div class="sep-scores sep-head"><b>Model</b><b>Vocals</b><b>Music</b><b>Time</b></div>
    ${details}
    <p class="map-guide">Mean SDR in dB. Time is the median warm run for three 6.8 s clips. Downloads excluded. KARA 2 aims to keep backing vocals in the music, which counts against its score here.</p>
  </section>`;
}
