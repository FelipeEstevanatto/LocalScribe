import type { VisionTaskId, VisionDevice, VisionPrecision, VisionResult, VisionProgress } from './vision.ts';
import { getVisionModel, isVisionModelLoaded, getVisionTask, preloadVisionModel, runVision } from './vision.ts';
import { formatBytes } from '../asr/audio.ts';
import { translateUi } from '../app/i18n.ts';
import { setupVisionPicker } from './vision-picker.ts';
import { paddlePrecision } from '../ocr/paddleocr-vl-storage.ts';
import { errorMessage as describeError } from '../app/errors.ts';
import type { RawImage } from '@huggingface/transformers';
import { navigate, setPage } from '../app/router.ts';
import { setBar, setButtonLabel } from '../app/model-picker.ts';
import { escapeHtml, loadQuickTools, showToast, startJob } from '../app/ui.ts';
import { updateTtsCount } from '../tts/tts-controller.ts';
import { TTS_TEXT_LIMIT, VISION_COLORS, ocrPrecision, runtime, state, visionMeter, visionModelByTask, visionPrecisionByModel } from '../main.ts';
import { els } from '../app/dom.ts';

interface VisionDownload {
  filename: string;
  make: () => Blob | null | Promise<Blob | null>;
  blob?: Blob;
  busy?: boolean;
}

let visionDownloadTask: VisionDownload | null = null;
let visionDownloadBound = false;

function bindVisionDownload(): void {
  if (visionDownloadBound) return;
  visionDownloadBound = true;
  els.visionDownload.addEventListener('click', (event) => {
    const task = visionDownloadTask;
    if (!task) return;
    if (task.blob) return;
    event.preventDefault();
    if (task.busy) return;
    task.busy = true;
    void Promise.resolve()
      .then(task.make)
      .then((blob) => {
        if (!blob || visionDownloadTask !== task) return;
        task.blob = blob;
        if (runtime.visionResultUrl) URL.revokeObjectURL(runtime.visionResultUrl);
        const url = URL.createObjectURL(blob);
        runtime.visionResultUrl = url;
        els.visionDownload.href = url;
        els.visionDownload.download = task.filename;
        els.visionDownload.click();
      })
      .catch((error) => showToast(describeError(error)))
      .finally(() => { task.busy = false; });
  });
}

function setVisionDownload(filename: string, make: VisionDownload['make']): void {
  bindVisionDownload();
  if (runtime.visionResultUrl) {
    URL.revokeObjectURL(runtime.visionResultUrl);
    runtime.visionResultUrl = null;
  }
  visionDownloadTask = { filename, make };
  els.visionDownload.href = '#';
  els.visionDownload.download = filename;
  els.visionDownload.classList.remove('hidden');
}

export function showVisionPreview(result: boolean): void {
  els.visionDrop.hidden = result;
  els.visionResultPane.hidden = !result;
  els.visionSourceView.setAttribute('aria-pressed', String(!result));
  els.visionResultView.setAttribute('aria-pressed', String(result));
}

export function selectVisionTool(id: VisionTaskId, model?: string): void {
  if (runtime.visionBusy || (id === runtime.visionTaskId && (!model || els.visionModel.value === model))) return;
  runtime.visionTaskId = id;
  if (model) visionModelByTask.set(id, model);
  setPage('vision', id);
  runtime.visionPoints = [];
  clearVisionResult();
  renderVisionTask();
}

export function visionBackend(task: VisionTaskId): VisionDevice {
  if (task === 'ocr-vl') return 'webgpu';
  if (task === 'ocr' || task === 'page-layout' || task === 'describe-scene') return 'wasm';
  return runtime.visionDevice;
}

export function describeVisionBuild(task: VisionTaskId, model: ReturnType<typeof getVisionModel>): string {
  const device = visionBackend(task);
  const precision = task === 'ocr-vl' ? ocrPrecision : effectiveVisionPrecision(model);
  const bytes = precision === 'q8' ? model.compactBytes : precision === 'fp16' ? model.halfBytes : model.approxBytes;
  const loaded = isVisionModelLoaded({ task, model: model.id, device, precision });
  return [device === 'wasm' ? 'CPU' : 'WebGPU', precision.toUpperCase(), formatBytes(bytes ?? model.approxBytes),
    loaded ? translateUi('Model ready') : ''].filter(Boolean).join(' · ');
}

export function renderVisionTask(): void {
  const task = getVisionTask(runtime.visionTaskId);
  runtime.visionPicker ??= setupVisionPicker(els.viewVision, selectVisionTool, describeVisionBuild);
  runtime.visionPicker.update(task.id, runtime.visionBusy || runtime.visionImageLoading);

  els.visionActiveTool.textContent = task.short;
  els.visionTaskDescription.textContent = task.description;

  const selected = visionModelByTask.get(task.id) ?? task.defaultModel;
  visionModelByTask.set(task.id, selected);
  els.visionModel.replaceChildren();
  for (const model of task.models) {
    const option = document.createElement('option');
    option.value = model.id;
    option.textContent = model.label;
    els.visionModel.append(option);
  }
  els.visionModel.value = selected;

  const model = getVisionModel(task, selected);
  els.visionModelLink.href = `https://huggingface.co/${model.id}`;

  els.visionThresholdField.classList.toggle(
    'hidden',
    task.output !== 'boxes',
  );

  const webgpuOption = els.visionDevice.querySelector<HTMLOptionElement>(
    'option[value="webgpu"]',
  );
  if (webgpuOption) {
    webgpuOption.disabled = !state.webgpu.supported;
    webgpuOption.textContent = state.webgpu.supported
      ? 'WebGPU'
      : 'WebGPU · unavailable';
  }
  if (!state.webgpu.supported && runtime.visionDevice === 'webgpu') {
    runtime.visionDevice = 'wasm';
  }
  if (state.webgpu.supported && !runtime.visionDeviceTouched) {
    runtime.visionDevice = 'webgpu';
  }
  const vl = task.id === 'ocr-vl';
  const device = visionBackend(task.id);
  const available = !vl || (state.webgpu.supported && !!state.webgpu.shaderF16);
  els.visionDevice.value = device;
  const canUseHalf = device === 'webgpu' && state.webgpu.shaderF16;
  if (!canUseHalf && visionPrecisionByModel.get(model.id) === 'fp16') visionPrecisionByModel.delete(model.id);
  const precision = vl ? ocrPrecision : effectiveVisionPrecision(model);
  const sizes = { fp32: model.approxBytes, fp16: model.halfBytes, q8: model.compactBytes };
  // SAM 3 ships 4-bit weights; its precision choice only changes activations.
  const quantized = task.output === 'select';
  els.visionPrecision.replaceChildren(new Option(quantized ? `4-bit / FP32 · ${formatBytes(sizes.fp32)}` : `FP32 · ${formatBytes(sizes.fp32)}`, 'fp32'));
  if (sizes.q8) els.visionPrecision.add(new Option(`Q8 · ${formatBytes(sizes.q8)}`, 'q8'));
  if (canUseHalf && sizes.fp16) {
    els.visionPrecision.add(new Option(quantized ? `4-bit / FP16 · ${formatBytes(sizes.fp16)}` : `FP16 · ${formatBytes(sizes.fp16)}`, 'fp16'), 1);
  }
  if (vl) els.visionPrecision.replaceChildren(new Option(`${paddlePrecision.toUpperCase()} · ${formatBytes(model.approxBytes)}`, ocrPrecision));
  els.visionPrecision.value = precision;
  els.visionModelNote.textContent = model.note + ' The model is cached after download. Images are processed locally.';

  document.getElementById('vision-selected-name')!.textContent = model.label;
  document.getElementById('vision-selected-size')!.textContent = describeVisionBuild(task.id, model);
  const warning = document.getElementById('vision-requirement')!;
  warning.hidden = available;
  warning.textContent = available ? '' : 'Requires WebGPU with shader-f16.';
  els.visionThreshold.disabled = runtime.visionBusy;
  els.visionModel.disabled = runtime.visionBusy;
  els.visionDevice.disabled = runtime.visionBusy || vl || ['page-layout', 'ocr', 'describe-scene'].includes(task.id) || !state.webgpu.supported;
  els.visionPrecision.disabled = runtime.visionBusy || els.visionPrecision.options.length < 2;
  const loaded = isVisionModelLoaded({ task: task.id, model: model.id, device, precision });
  els.visionLoad.disabled = runtime.visionBusy || runtime.visionImageLoading || loaded || !available;
  setButtonLabel(els.visionLoad, loaded ? 'Model ready' : 'Load model');
  if (!runtime.visionBusy) setButtonLabel(els.visionRun, task.output === 'select' ? 'Start selection' : task.short);
  els.visionRun.disabled = runtime.visionBusy || runtime.visionImageLoading || !runtime.visionSource || !available;
  els.visionDrop.setAttribute('aria-disabled', String(runtime.visionBusy || runtime.visionImageLoading));
}

export function effectiveVisionPrecision(model: ReturnType<typeof getVisionModel>): VisionPrecision {
  let precision = visionPrecisionByModel.get(model.id) ?? model.defaultPrecision ?? 'fp32';
  if (precision === 'q8' && !model.compactBytes) precision = 'fp32';
  if (precision === 'fp16' && (!model.halfBytes || !(runtime.visionDevice === 'webgpu' && state.webgpu.shaderF16))) precision = 'fp32';
  return precision;
}

export async function loadVisionImage(file: File): Promise<void> {
  if (runtime.visionBusy || runtime.visionImageLoading) {
    els.visionStatus.textContent = 'Wait for the current vision task to finish.';
    return;
  }

  if (!file.type.startsWith('image/')) {
    els.visionStatus.textContent = 'Choose an image file (PNG, JPEG, WebP, or BMP).';
    return;
  }

  els.visionStatus.textContent = `Decoding ${file.name}…`;
  const job = startJob('Opening image', 'vision');
  const controller = new AbortController();
  job.context(file.name);
  job.onCancel(() => controller.abort());
  runtime.visionImageLoading = true;
  renderVisionTask();
  els.visionRun.disabled = true;
  els.visionLoad.disabled = true;
  els.visionDrop.setAttribute('aria-disabled', 'true');

  try {
    const { RawImage } = await import('@huggingface/transformers');
    const image = await RawImage.fromBlob(file);
    controller.signal.throwIfAborted();

    if (runtime.visionSourceUrl) URL.revokeObjectURL(runtime.visionSourceUrl);
    runtime.visionSourceUrl = URL.createObjectURL(file);
    runtime.visionSourceFile = file;
    runtime.visionSource = image;
    runtime.visionPoints = [];

    els.visionPreview.src = runtime.visionSourceUrl;
    els.visionPreview.classList.remove('hidden');
    els.visionPreviewEmpty.classList.add('hidden');
    els.visionDrop.setAttribute('aria-label', `Replace image: ${file.name}`);
    els.visionFileName.textContent = `${file.name} · ${image.width}×${image.height}`;

    clearVisionResult();
    runtime.visionPicker?.expand(false);
    els.visionStatus.textContent = 'Image ready.';
    job.finish('Image ready.');
  } catch (error) {
    job.finish(controller.signal.aborted ? 'Cancelled.' : 'Could not open image.', false);
    if (controller.signal.aborted) {
      els.visionStatus.textContent = 'Cancelled.';
      return;
    }
    // Drop the previous image so Run cannot silently process a picture the
    // user just tried to replace.
    if (runtime.visionSourceUrl) URL.revokeObjectURL(runtime.visionSourceUrl);
    runtime.visionSourceUrl = null;
    runtime.visionSourceFile = null;
    runtime.visionSource = null;
    runtime.visionPoints = [];
    els.visionPreview.removeAttribute('src');
    els.visionPreview.classList.add('hidden');
    els.visionPreviewEmpty.classList.remove('hidden');
    els.visionDrop.setAttribute('aria-label', 'Add an image');
    els.visionFileName.textContent = '';
    clearVisionResult();
    els.visionStatus.textContent = `Could not decode ${file.name}: ${describeError(
      error,
    )}. Choose another image.`;
  } finally {
    runtime.visionImageLoading = false;
    renderVisionTask();
  }
}

export function clearVisionResult(): void {
  els.visionResultView.disabled = true;
  showVisionPreview(false);
  document.getElementById('vision-ocr-actions')?.remove();
  els.visionStatus.textContent = '';
  els.visionCanvas.classList.add('hidden');
  els.visionCanvas.style.cursor = '';
  els.visionComparison.hidden = true;
  els.visionOriginal.removeAttribute('src');
  els.visionResultEmpty.classList.remove('hidden');
  els.visionResultEmpty.textContent = runtime.visionSource ? 'Run the selected tool to see its result.' : 'Add an image to get started.';
  els.visionSummary.textContent = '';
  els.visionLegend.replaceChildren();
  els.visionCaption.classList.add('hidden');
  els.visionCaption.textContent = '';
  visionDownloadTask = null;
  els.visionDownload.classList.add('hidden');
  els.visionProgress.classList.add('hidden');

  if (runtime.visionResultUrl) {
    URL.revokeObjectURL(runtime.visionResultUrl);
    runtime.visionResultUrl = null;
  }
}

export function updateVisionComparison(): void {
  const slider = els.visionComparisonSlider;
  els.visionComparison.style.setProperty('--vision-split', `${slider.value}%`);
  slider.setAttribute('aria-valuetext', `${slider.value}% original`);
}

export function rawImageData(image: RawImage): ImageData {
  const { width, height, data } = image;
  const channels = image.channels;
  if (channels === 4 && data.length === width * height * 4) {
    // The decoder already produced RGBA. A typed-array view avoids copying
    // 48 MB for a 12 MP image.
    return new ImageData(
      new Uint8ClampedArray(data.buffer as ArrayBuffer, data.byteOffset, data.length),
      width,
      height,
    );
  }
  const out = new Uint8ClampedArray(width * height * 4);

  for (let index = 0; index < width * height; index += 1) {
    const source = index * channels;
    const target = index * 4;
    if (channels === 1) {
      const value = data[source];
      out[target] = value;
      out[target + 1] = value;
      out[target + 2] = value;
      out[target + 3] = 255;
    } else if (channels === 2) {
      const value = data[source];
      out[target] = value;
      out[target + 1] = value;
      out[target + 2] = value;
      out[target + 3] = data[source + 1];
    } else {
      out[target] = data[source];
      out[target + 1] = data[source + 1];
      out[target + 2] = data[source + 2];
      out[target + 3] = channels === 4 ? data[source + 3] : 255;
    }
  }

  return new ImageData(out, width, height);
}

export function drawRawImage(canvas: HTMLCanvasElement, image: RawImage): void {
  // Preview canvases are display-sized, not source-sized. The full-resolution
  // image/File is still kept for inference and download.
  const scale = Math.min(1, 1600 / Math.max(image.width, image.height));
  const width = Math.max(1, Math.round(image.width * scale));
  const height = Math.max(1, Math.round(image.height * scale));
  canvas.width = width;
  canvas.height = height;
  canvas.parentElement?.style.setProperty('--vision-image-ratio', String(image.width / image.height));
  const context = canvas.getContext('2d');
  if (!context) return;
  const pixels = rawImageData(image);
  if (scale === 1) {
    context.putImageData(pixels, 0, 0);
    return;
  }
  const source = document.createElement('canvas');
  source.width = image.width;
  source.height = image.height;
  source.getContext('2d')?.putImageData(pixels, 0, 0);
  context.drawImage(source, 0, 0, width, height);
}

export function drawSourceImage(canvas: HTMLCanvasElement): void {
  if (runtime.visionSource) drawRawImage(canvas, runtime.visionSource);
}

export function visionDownloadBlob(
  blob: Blob,
  filename: string,
): void {
  visionDownloadTask = null;
  if (runtime.visionResultUrl) URL.revokeObjectURL(runtime.visionResultUrl);
  runtime.visionResultUrl = URL.createObjectURL(blob);
  els.visionDownload.href = runtime.visionResultUrl;
  els.visionDownload.download = filename;
  els.visionDownload.classList.remove('hidden');
}

export function renderVisionLegend(
  items: Array<{ label: string; score: number }>,
  showColors: boolean,
): void {
  els.visionLegend.innerHTML = items
    .slice(0, 10)
    .map((item, index) => {
      const color = VISION_COLORS[index % VISION_COLORS.length];
      return `
        <div class="flex items-center justify-between gap-2 rounded-lg border border-white/5 bg-white/[0.03] px-2 py-1">
          <span class="flex min-w-0 items-center gap-1.5">
            ${showColors ? `<span class="h-2 w-2 shrink-0 rounded-full" style="background:${color}"></span>` : ''}
            <span class="truncate text-[10px] text-slate-300">${escapeHtml(item.label)}</span>
          </span>
          <span class="shrink-0 font-mono text-[9px] text-slate-500">${(item.score * 100).toFixed(1)}%</span>
        </div>
      `;
    })
    .join('');
}

export function renderSelectActions(): void {
  document.getElementById('vision-ocr-actions')?.remove();
  if (!runtime.visionPoints.length) return;
  const row = document.createElement('div');
  row.id = 'vision-ocr-actions';
  row.className = 'mt-2 flex flex-wrap gap-2';
  const undo = document.createElement('button');
  undo.type = 'button';
  undo.className = 'btn-secondary';
  undo.textContent = 'Undo last click';
  undo.addEventListener('click', () => {
    runtime.visionPoints = runtime.visionPoints.slice(0, -1);
    void runVisionTask();
  });
  const reset = document.createElement('button');
  reset.type = 'button';
  reset.className = 'btn-ghost';
  reset.textContent = 'Clear clicks';
  reset.addEventListener('click', () => {
    runtime.visionPoints = [];
    void runVisionTask();
  });
  row.append(undo, reset);
  els.visionCaption.after(row);
}

export function renderOcrActions(text: string): void {
  document.getElementById('vision-ocr-actions')?.remove();
  if (!text) return;
  const row = document.createElement('div');
  row.id = 'vision-ocr-actions';
  row.className = 'mt-2 flex flex-wrap gap-2';
  const copy = document.createElement('button');
  copy.type = 'button';
  copy.className = 'btn-secondary';
  copy.textContent = 'Copy text';
  copy.addEventListener('click', () => {
    void navigator.clipboard?.writeText(text).then(() => showToast('Text copied.'), () => showToast('Copy is blocked in this browser.'));
  });
  const speak = document.createElement('button');
  speak.type = 'button';
  speak.className = 'btn-ghost';
  speak.textContent = 'Read it aloud';
  speak.addEventListener('click', () => {
    els.ttsText.value = text.slice(0, TTS_TEXT_LIMIT);
    updateTtsCount();
    navigate('tts');
  });
  row.append(copy, speak);
  els.visionCaption.after(row);
}

export async function drawVisionResult(result: VisionResult): Promise<void> {
  document.getElementById('vision-ocr-actions')?.remove();
  els.visionCaption.classList.toggle('whitespace-pre-wrap', result.kind === 'ocr-vl');
  els.visionCanvas.classList.remove('hidden');
  els.visionResultEmpty.classList.add('hidden');

  if (result.kind === 'image') {
    drawRawImage(els.visionCanvas, result.image);
    if (runtime.visionSourceUrl) {
      els.visionOriginal.src = runtime.visionSourceUrl;
      els.visionComparisonSlider.value = '50';
      updateVisionComparison();
      els.visionComparison.hidden = false;
    }
    setVisionDownload(`${runtime.visionTaskId}.png`, () => result.image.toBlob('image/png'));
    const source = runtime.visionSourceFile;
    if (source) {
      const row = document.createElement('div');
      row.id = 'vision-ocr-actions';
      row.className = 'mt-3';
      const refine = document.createElement('button');
      refine.type = 'button';
      refine.className = 'btn-secondary';
      refine.textContent = 'Refine mask';
      refine.addEventListener('click', () => {
        navigate('tools');
        void loadQuickTools()
          .then(async studio => studio.refine(source, await result.image.toBlob('image/png')))
          .catch(error => showToast(describeError(error)));
      });
      row.append(refine);
      els.visionCaption.after(row);
    }
    els.visionSummary.textContent = `Transparent PNG · ${result.image.width}×${result.image.height}`;
    return;
  }

  if (result.kind === 'depth') {
    drawRawImage(els.visionCanvas, result.image);
    setVisionDownload('depth-map.png', () => result.image.toBlob('image/png'));
    els.visionSummary.textContent = `Depth map · ${result.image.width}×${result.image.height} · near is bright`;
    return;
  }

  if (result.kind === 'scene') {
    drawSourceImage(els.visionCanvas);
    const context = els.visionCanvas.getContext('2d');
    if (!context) return;
    const { width, height } = els.visionCanvas;
    const objects = (result.scene.objects ?? []).slice().sort((a, b) => b.score - a.score);
    // Mirage boxes are on a 0–1000 grid.
    objects.forEach((object, index) => {
      const color = VISION_COLORS[index % VISION_COLORS.length];
      const [x1, y1, x2, y2] = object.bbox;
      const x = (x1 / 1000) * width;
      const y = (y1 / 1000) * height;
      context.strokeStyle = color;
      context.lineWidth = Math.max(2, width / 400);
      context.strokeRect(x, y, ((x2 - x1) / 1000) * width, ((y2 - y1) / 1000) * height);
      context.font = `700 ${Math.max(11, width / 60)}px ui-sans-serif, system-ui, sans-serif`;
      const label = object.name;
      const labelWidth = context.measureText(label).width + 8;
      context.fillStyle = color;
      context.fillRect(x, Math.max(0, y - 20), labelWidth, 20);
      context.fillStyle = '#070b14';
      context.fillText(label, x + 4, Math.max(14, y - 6));
    });
    renderVisionLegend(objects.map((object) => {
      const details = Object.values(object.description ?? {}).filter(Boolean).join(', ');
      return { label: details ? `${object.name} · ${details}` : object.name, score: object.score };
    }), true);
    const scene = Object.values(result.scene.scene ?? {}).filter(Boolean).join(' · ');
    const summary = (result.scene.reasoning ?? '').split('|').map((part) => part.trim()).filter((part) => part && !part.startsWith('lang:'))[0] ?? '';
    const text = (result.scene.text ?? []).filter((entry) => entry.score >= 0.4).map((entry) => entry.string);
    const name = (id: number) => result.scene.objects?.find((object) => object.id === id)?.name ?? 'object';
    const relations = (result.scene.relations ?? []).slice(0, 6).map((relation) => `${name(relation.subject)} ${relation.predicate.replace(/_/g, ' ')} ${name(relation.object)}`);
    els.visionCaption.textContent = [
      summary && `Summary: ${summary}`,
      scene && `Scene: ${scene}`,
      relations.length ? `Relations: ${relations.join('; ')}` : '',
      text.length ? `Text: ${text.join(', ')}` : '',
    ].filter(Boolean).join('\n');
    els.visionCaption.classList.remove('hidden');
    els.visionSummary.textContent = `${objects.length} object${objects.length === 1 ? '' : 's'} · Mirage scene graph`;
    visionDownloadBlob(new Blob([`${JSON.stringify(result.scene, null, 2)}\n`], { type: 'application/json' }), 'scene.json');
    return;
  }

  if (result.kind === 'select') {
    drawSourceImage(els.visionCanvas);
    const context = els.visionCanvas.getContext('2d');
    if (!context) return;
    // Dim everything outside the selection and tint the selection.
    const pixels = context.getImageData(0, 0, result.width, result.height);
    const data = pixels.data;
    for (let i = 0; i < result.mask.length; i += 1) {
      const o = i * 4;
      if (result.mask[i]) {
        data[o] = data[o] * 0.6 + 129 * 0.4;
        data[o + 1] = data[o + 1] * 0.6 + 140 * 0.4;
        data[o + 2] = data[o + 2] * 0.6 + 248 * 0.4;
      } else {
        data[o] *= 0.35;
        data[o + 1] *= 0.35;
        data[o + 2] *= 0.35;
      }
    }
    context.putImageData(pixels, 0, 0);
    const radius = Math.max(5, result.width / 120);
    for (const point of result.points) {
      context.beginPath();
      context.arc(point.x, point.y, radius, 0, Math.PI * 2);
      context.fillStyle = point.positive ? '#34d399' : '#f87171';
      context.fill();
      context.lineWidth = Math.max(2, radius / 3);
      context.strokeStyle = '#ffffff';
      context.stroke();
    }
    els.visionCanvas.style.cursor = 'crosshair';
    const image = runtime.visionSource;
    const mask = result.mask;
    if (image) {
      setVisionDownload('selection.png', async () => {
        const { RawImage } = await import('@huggingface/transformers');
        const alpha = new Uint8ClampedArray(mask.length);
        for (let i = 0; i < mask.length; i += 1) alpha[i] = mask[i] ? 255 : 0;
        const cutout = image.clone().putAlpha(new RawImage(alpha, result.width, result.height, 1));
        return cutout.toBlob('image/png');
      });
    }
    const area = result.mask.reduce((sum, value) => sum + (value ? 1 : 0), 0) / result.mask.length;
    els.visionSummary.textContent = `Selection · ${Math.round(area * 100)}% of the image · confidence ${Math.round(result.score * 100)}%`;
    els.visionCaption.textContent = runtime.visionPoints.length
      ? 'Click to add more of the object. Shift-click or right-click to remove an area.'
      : 'Selected the object in the centre. Click the object you want, or Shift-click / right-click to remove an area.';
    els.visionCaption.classList.remove('hidden');
    renderSelectActions();
    return;
  }

  if (result.kind === 'ocr-vl') {
    drawSourceImage(els.visionCanvas);
    els.visionSummary.textContent = result.truncated ? 'Text limit reached. Try a smaller crop.' : 'PaddleOCR-VL 1.8';
    els.visionCaption.textContent = result.text || 'No text found.';
    els.visionCaption.classList.remove('hidden');
    renderOcrActions(result.text);
    if (result.text) visionDownloadBlob(new Blob([result.text + '\n'], { type: 'text/plain;charset=utf-8' }), 'text.txt');
    return;
  }

  if (result.kind === 'ocr') {
    drawSourceImage(els.visionCanvas);
    const context = els.visionCanvas.getContext('2d');
    if (!context) return;
    const width = els.visionCanvas.width;
    result.lines.forEach((line, index) => {
      const color = VISION_COLORS[index % VISION_COLORS.length];
      context.strokeStyle = color;
      context.lineWidth = Math.max(2, width / 600);
      context.beginPath();
      line.box.forEach(([x, y], corner) => (corner ? context.lineTo(x, y) : context.moveTo(x, y)));
      context.closePath();
      context.stroke();
      const [x, y] = line.box[0];
      context.font = `700 ${Math.max(10, width / 70)}px ui-sans-serif, system-ui, sans-serif`;
      const label = String(index + 1);
      const labelWidth = context.measureText(label).width + 8;
      context.fillStyle = color;
      context.fillRect(x, Math.max(0, y - 18), labelWidth, 18);
      context.fillStyle = '#070b14';
      context.fillText(label, x + 4, Math.max(13, y - 5));
    });
    const text = result.lines.map((line) => line.text).join('\n');
    els.visionSummary.textContent = `${result.lines.length} line${result.lines.length === 1 ? '' : 's'} of text read`;
    renderVisionLegend(result.lines.map((line, index) => ({ label: `${index + 1}. ${line.text}`, score: line.score })), true);
    els.visionCaption.textContent = text || 'No text found.';
    els.visionCaption.classList.remove('hidden');
    renderOcrActions(text);
    const blob = new Blob([text + '\n'], { type: 'text/plain;charset=utf-8' });
    visionDownloadBlob(blob, 'text.txt');
    return;
  }

  if (result.kind === 'boxes') {
    drawSourceImage(els.visionCanvas);
    const context = els.visionCanvas.getContext('2d');
    if (!context) return;
    const width = els.visionCanvas.width;
    const height = els.visionCanvas.height;

    result.items.forEach((item, index) => {
      const color = VISION_COLORS[index % VISION_COLORS.length];
      const x = (item.xmin ?? 0) * width;
      const y = (item.ymin ?? 0) * height;
      const boxWidth = ((item.xmax ?? 0) - (item.xmin ?? 0)) * width;
      const boxHeight = ((item.ymax ?? 0) - (item.ymin ?? 0)) * height;
      context.strokeStyle = color;
      context.lineWidth = Math.max(2, width / 500);
      context.strokeRect(x, y, boxWidth, boxHeight);
      context.font = `600 ${Math.max(11, width / 60)}px ui-sans-serif, system-ui, sans-serif`;
      const label = `${item.label} ${(item.score * 100).toFixed(0)}%`;
      const textWidth = context.measureText(label).width;
      context.fillStyle = color;
      context.fillRect(x, Math.max(0, y - 20), textWidth + 8, 20);
      context.fillStyle = '#070b14';
      context.fillText(label, x + 4, Math.max(14, y - 6));
    });

    els.visionSummary.textContent = `${result.items.length} object${
      result.items.length === 1 ? '' : 's'
    } detected`;
    renderVisionLegend(result.labels, true);
    setVisionDownload('object-detection.png', () => new Promise<Blob | null>((resolve) =>
      els.visionCanvas.toBlob(resolve, 'image/png'),
    ));
    return;
  }

  if (result.kind === 'mask') {
    drawSourceImage(els.visionCanvas);
    const context = els.visionCanvas.getContext('2d');
    if (!context) return;
    const base = context.getImageData(
      0,
      0,
      els.visionCanvas.width,
      els.visionCanvas.height,
    );
    const width = base.width;
    const height = base.height;

    result.items.forEach((item, index) => {
      const color = VISION_COLORS[index % VISION_COLORS.length];
      const [red, green, blue] = [1, 3, 5].map((offset) =>
        Number.parseInt(color.slice(offset, offset + 2), 16),
      );
      const mask = item.mask;
      const maskChannels = mask.channels;

      for (let y = 0; y < height; y += 1) {
        const maskY = Math.min(
          mask.height - 1,
          Math.floor((y * mask.height) / height),
        );
        for (let x = 0; x < width; x += 1) {
          const maskX = Math.min(
            mask.width - 1,
            Math.floor((x * mask.width) / width),
          );
          const maskIndex = (maskY * mask.width + maskX) * maskChannels;
          const value =
            maskChannels === 1
              ? mask.data[maskIndex]
              : mask.data[maskIndex + maskChannels - 1];
          if (value < 96) continue;
          const target = (y * width + x) * 4;
          base.data[target] = Math.round(
            base.data[target] * 0.45 + red * 0.55,
          );
          base.data[target + 1] = Math.round(
            base.data[target + 1] * 0.45 + green * 0.55,
          );
          base.data[target + 2] = Math.round(
            base.data[target + 2] * 0.45 + blue * 0.55,
          );
        }
      }
    });

    context.putImageData(base, 0, 0);
    els.visionSummary.textContent = `${result.items.length} segment${
      result.items.length === 1 ? '' : 's'
    } found`;
    renderVisionLegend(result.labels, true);
    setVisionDownload('segmentation.png', () => new Promise<Blob | null>((resolve) =>
      els.visionCanvas.toBlob(resolve, 'image/png'),
    ));
    return;
  }

  if (result.kind === 'labels') {
    els.visionCanvas.classList.add('hidden');
    renderVisionLegend(result.items, false);
    return;
  }

  els.visionCanvas.classList.add('hidden');
  els.visionCaption.textContent = result.text;
  els.visionCaption.classList.remove('hidden');
}

export async function runVisionTask(loadOnly = false): Promise<void> {
  if (runtime.visionBusy || runtime.visionImageLoading) return;
  if (!loadOnly && !runtime.visionSource) {
    els.visionStatus.textContent = 'Add an image first.';
    return;
  }

  const task = getVisionTask(runtime.visionTaskId);
  const model = visionModelByTask.get(task.id) ?? task.defaultModel;
  const image = runtime.visionSource;

  const controller = new AbortController();
  const job = startJob(loadOnly ? 'Loading model' : task.title, 'vision');
  job.onCancel(() => controller.abort());
  let success = false;
  runtime.visionBusy = true;
  runtime.visionDeviceTouched = true;
  if (!loadOnly) clearVisionResult();
  els.visionProgress.classList.remove('hidden');
  els.visionProgressLabel.textContent = 'Preparing the vision model…';
  els.visionProgressDetail.textContent = '0%';
  setBar(els.visionProgressBar, 0);
  els.visionStatus.textContent = loadOnly
    ? 'Loading the selected model…'
    : `Running ${task.title.toLowerCase()} on this device…`;
  renderVisionTask();
  setButtonLabel(loadOnly ? els.visionLoad : els.visionRun, loadOnly ? 'Loading…' : 'Running…');

  try {
    const options = {
      signal: controller.signal,
      task: task.id,
      model,
      device: visionBackend(task.id),
      precision: task.id === 'ocr-vl' ? ocrPrecision : effectiveVisionPrecision(getVisionModel(task, model)),
      threshold: Number(els.visionThreshold.value),
      onProgress: (progress: VisionProgress) => {
        const percent = progress.percent ?? (progress.phase === 'running' ? 90 : 10);
        els.visionProgressLabel.textContent = progress.loaded !== undefined && progress.total
          ? `Downloading the model · ${visionMeter.describe(progress.loaded, progress.total)}`
          : progress.text;
        els.visionProgressDetail.textContent = `${Math.round(percent)}%`;
        job.update(percent / 100, progress.text);
        setBar(els.visionProgressBar, percent);
      },
    };
    job.context(loadOnly ? '' : runtime.visionSourceFile?.name ?? '', [getVisionModel(task, model).label, options.device, options.precision].join(' · '));
    if (loadOnly) {
      await preloadVisionModel(options);
      controller.signal.throwIfAborted();
      success = true;
      els.visionStatus.textContent = image ? 'Model ready. Run the task on your image.' : 'Model ready. Add an image when you’re ready.';
      return;
    }
    if (!image) return;
    const result = await runVision({ ...options, image, points: runtime.visionTaskId === 'select-object' ? runtime.visionPoints : undefined });

    controller.signal.throwIfAborted();
    await drawVisionResult(result);
    els.visionResultView.disabled = false;
    showVisionPreview(true);
    if (runtime.currentView === 'vision' && els.visionResultPane.getBoundingClientRect().bottom < 90) {
      els.visionResultView.scrollIntoView({ block: 'center' });
    }
    success = true;
    els.visionStatus.textContent = 'Result ready.';
    els.visionProgressDetail.textContent = '100%';
    setBar(els.visionProgressBar, 100);
  } catch (error) {
    els.visionStatus.textContent = controller.signal.aborted ? 'Cancelled.' : `The vision task failed: ${describeError(error)}`;
    els.visionProgress.classList.add('hidden');
  } finally {
    job.finish(els.visionStatus.textContent ?? '', success);
    runtime.visionBusy = false;
    els.visionProgress.classList.add('hidden');
    renderVisionTask();
  }
}
