import { QUICK_TOOLS, isImageTool, type QuickTool } from '../quick-tools/quick-catalog.ts';

export type AppView = 'home' | 'transcribe' | 'tts' | 'audio' | 'video' | 'record' | 'converter'
  | 'tools' | 'vision' | 'documents' | 'models' | 'history' | 'settings';

export interface AppPage {
  view: AppView;
  slug: string;
  title: string;
  description: string;
  tool?: string;
  private?: boolean;
}

function page(view: AppView, slug: string, name: string, description: string, tool?: string): AppPage {
  return { view, slug, title: name + ' | LocalScribe', description, tool };
}

export const homePage = page('home', '', 'Free Audio, Video, Image & PDF Tools',
  'Transcribe audio, generate speech, edit video, record your screen, convert files, remove backgrounds and read PDFs with OCR. No uploads or account required.');

export const appPages: AppPage[] = [
  homePage,
  page('transcribe', 'transcribe', 'Audio to Text & Subtitle Generator',
    'Transcribe audio or video, record dictation and identify speakers. Choose a local speech model and export text, SRT or VTT subtitles.'),
  page('tts', 'text-to-speech', 'Text to Speech & Voice Cloning',
    'Generate speech from text in 31 languages. Preview voices, adjust speed or clone a voice from a sample. Download MP3 or WAV audio without uploading your text.'),
  page('converter', 'file-converter', 'File Converter for Media & Documents',
    'Convert audio, video, images and documents on your device. Choose output formats and settings for each file, then download individually or as a ZIP.'),
  page('video', 'video-editor', 'Video Editor with Audio & Captions',
    'Trim and merge video clips, add music, narration and captions, and export a finished video from a multitrack timeline. Your media stays on your device.'),
  page('record', 'screen-recorder', 'Screen & Camera Recorder',
    'Record a screen, browser tab or camera with microphone or system audio where supported. Set the resolution and frame rate, then save the recording locally.'),
  page('audio', 'audio-studio', 'Audio Editor & Music Tools',
    'Trim and join audio, separate vocals, change pitch or tempo, apply effects and find the key and BPM of a song in your browser.'),
  page('vision', 'vision-studio', 'AI Image Tools & OCR',
    'Remove backgrounds, detect objects, generate captions and read text from images. Choose a vision model to run locally in your browser.'),
  page('documents', 'document-tools', 'PDF Redaction, OCR & File Privacy',
    'Extract text from images and PDFs, redact sensitive information, inspect file metadata and make cleaned copies on your device.'),
  page('models', 'models', 'Speech Models & Download Manager',
    'Compare speech recognition and text-to-speech models by language, download size and device support. Check error rates and manage local downloads.'),
  { ...page('history', 'history', 'Job History', 'Find local jobs, review transcripts and reuse model settings. Shared links do not include your history.'), private: true },
  { ...page('settings', 'settings', 'Device Settings', 'Check device support and storage, benchmark speech models and review network requests in this browser.'), private: true },
  page('audio', 'stem-splitter', 'Stem Splitter', 'Split songs into 2, 4 or 6 stems. Isolate vocals, drums, bass, guitar and piano, or make karaoke tracks. Preview and export locally in your browser.', 'remover'),
  page('audio', 'pitch-tempo', 'Audio Pitch & Tempo Changer', 'Change the key or speed of a song for singing, rehearsal or playback. Adjust pitch and tempo independently and export the audio.', 'pitch'),
  page('audio', 'audio-cutter', 'Audio Cutter & Trimmer', 'Select a range on a waveform, trim a recording and add fades. Preview the cut and save the edited audio on your device.', 'cutter'),
  page('audio', 'audio-effects', 'Audio Effects Editor', 'Apply audio effects to a recording, preview your changes and export the edited track locally in your browser.', 'effects'),
  page('audio', 'audio-joiner', 'Audio Joiner with Crossfades', 'Combine multiple audio files into one track. Arrange clips, adjust crossfades and save the result without uploading your recordings.', 'joiner'),
  page('audio', 'key-bpm', 'Song Key & BPM Finder', 'Analyze a music file locally to find its musical key and tempo in beats per minute for practice, remixing or DJ sets.', 'keybpm'),
  page('audio', 'karaoke', 'Karaoke & Voice Recorder', 'Record your microphone over a backing track and follow lyrics as you sing. Preview and save your recording in the browser.', 'record'),
  page('audio', 'lyrics', 'Song Lyrics Transcription', 'Transcribe a song with a local speech model and follow the lyrics during playback. Use isolated vocals for a clearer source.', 'lyrics'),
  page('audio', 'batch-audio', 'Batch Audio Processing', 'Convert, normalize or separate multiple audio files in a single batch. Process your recordings locally in the browser.', 'batch'),
  page('documents', 'metadata', 'File Metadata & Checksum Viewer', 'Inspect file details, EXIF data, media streams and checksums on your device. Check what information a file contains before sharing it.', 'metadata'),
  page('documents', 'pdf-redaction', 'PDF & Image Redaction with OCR', 'Read text from scanned PDFs or images and black out sensitive details before exporting a redacted copy. Files stay in your browser.', 'ocr'),
  page('documents', 'strip-metadata', 'Batch Metadata Remover', 'Strip metadata from supported files, review checksums and download cleaned copies together in a ZIP. Originals stay untouched.', 'privacy'),
  ...QUICK_TOOLS.map(([id, name, description]) => page('tools', id, name + ' in your browser', description + ' Process files on your device without uploading them.', id)),
  ...([
    ['background-removal', 'Image Background Remover', 'Remove the background from a photo and save the subject as a transparent PNG. Choose a local AI model for portraits or other subjects.'],
    ['depth-estimation', 'Image Depth Map Generator', 'Generate a depth map from one image in your browser. See nearby surfaces in bright tones and distant objects in dark tones.'],
    ['object-detection', 'Object Detection in Photos', 'Find common objects in a photo with a local AI model. Review labeled boxes and confidence scores without uploading the image.'],
    ['image-segmentation', 'Image Segmentation', 'Label regions in a photo by category. Choose a model for clothing and accessories or general scenes and view the colored mask.'],
    ['image-classification', 'Image Classification', 'Identify the most likely ImageNet categories for a picture and compare confidence scores using a model running on your device.'],
    ['select-object', 'Object Selection with SAM 3', 'Click to isolate an object in a photo and refine the selection by adding or removing regions. Process the image locally with SAM 3.'],
    ['ocr', 'Image to Text with OCR', 'Extract printed text from screenshots, photos and scans in 49 languages. Copy the recognized text or have it read aloud on your device.'],
    ['page-layout', 'Document Layout Detection', 'Find text blocks, tables and headings in a page image with PP-DocLayoutV4 in your browser.'],
    ['ocr-vl', 'Read Image Text with PaddleOCR-VL', 'Extract printed text from a cropped paragraph or column using PaddleOCR-VL. Process one image region at a time in your browser.'],
    ['describe-scene', 'Photo Descriptions with Mirage', 'Identify objects, relationships and visible text in a photo. Generate a short scene description on your device with Mirage.'],
    ['image-to-text', 'AI Image Caption Generator', 'Write a short English caption for a photo using a local vision model. Generate descriptions offline after the first model download.'],
  ] as const).map(([id, name, description]) => page('vision', id, name, description, id)),
];

export function pageAtPath(path: string): AppPage | undefined {
  const slug = path.replace(/\/(index\.html)?$/, '').split('/').pop();
  const canonical = slug === 'vocal-remover' ? 'stem-splitter' : slug;
  return appPages.find(entry => entry.slug && entry.slug === canonical);
}

export function pageFor(view: AppView, tool?: string): AppPage {
  return appPages.find(entry => entry.view === view && entry.tool === tool)
    ?? appPages.find(entry => entry.view === view) ?? homePage;
}

/** Old links can carry an explicit speech configuration. Never serialize device preferences. */
export function pagePath(entry: AppPage, root: string, search: string, keepSpeechLink = false): string {
  const params = new URLSearchParams(search);
  if (entry.view !== 'transcribe' || !keepSpeechLink) {
    for (const key of ['model', 'variant', 'lang', 'clean', 'cpu', 'preset']) params.delete(key);
  }
  if (params.get('ui') === 'en') params.delete('ui');
  params.delete('tab');
  params.delete('sample');
  return root + (entry.slug ? entry.slug + '/' : '') + (params.size ? '?' + params : '');
}

export const publicPages = appPages.filter(entry => entry.slug && !entry.private);

export function previewFile(entry: AppPage): string {
  return 'og-' + (entry.slug || 'home') + '.jpg';
}

const workflows = {
  home: ['transcribe', 'text-to-speech', 'file-converter', 'audio-studio', 'video-editor', 'screen-recorder', 'vision-studio', 'document-tools', 'models'],
  transcribe: ['screen-recorder', 'extract-audio', 'audio-cutter', 'video-editor', 'models'],
  tts: ['audio-joiner', 'audio-effects', 'video-editor', 'transcribe', 'models'],
  audio: ['audio-cutter', 'audio-joiner', 'stem-splitter', 'pitch-tempo', 'key-bpm', 'batch-audio'],
  video: ['video-trimmer', 'video-compressor', 'extract-audio', 'text-to-speech', 'transcribe'],
  record: ['video-editor', 'video-compressor', 'transcribe', 'extract-audio'],
  converter: ['video-converter', 'image-converter', 'batch-audio', 'strip-metadata'],
  documents: ['ocr', 'pdf-redaction', 'metadata', 'strip-metadata', 'file-converter'],
  vision: ['background-removal', 'select-object', 'image-to-text', 'ocr', 'image-converter'],
  models: ['transcribe', 'text-to-speech', 'vision-studio'],
} as const;

export function relatedPages(entry: AppPage): AppPage[] {
  const group = entry.view === 'tools'
    ? isImageTool(entry.tool as QuickTool) ? 'vision' : 'video'
    : entry.view === 'history' || entry.view === 'settings' ? 'models' : entry.view;
  return workflows[group].filter(slug => slug !== entry.slug)
    .map(slug => publicPages.find(item => item.slug === slug)!);
}

export function pageSchema(entry: AppPage, root: string) {
  const url = root + (entry.slug ? entry.slug + '/' : '');
  const app = {
    '@context': 'https://schema.org',
    '@type': 'WebApplication',
    name: entry.slug ? entry.title.split(' | ')[0] : 'LocalScribe',
    applicationCategory: 'MultimediaApplication',
    operatingSystem: 'Any',
    description: entry.description,
    url,
    image: root + previewFile(entry),
    isAccessibleForFree: true,
    browserRequirements: 'Requires JavaScript and a modern web browser',
    publisher: { '@type': 'Organization', name: 'LocalScribe', url: root },
    offers: { '@type': 'Offer', price: '0', priceCurrency: 'USD' },
  };
  if (entry.slug) return [app, {
    '@context': 'https://schema.org', '@type': 'BreadcrumbList',
    itemListElement: [
      { '@type': 'ListItem', position: 1, name: 'LocalScribe', item: root },
      { '@type': 'ListItem', position: 2, name: app.name, item: url },
    ],
  }];
  return [
    { ...app, featureList: publicPages.map(tool => tool.title.split(' | ')[0]) },
    { '@context': 'https://schema.org', '@type': 'WebSite', name: 'LocalScribe', url, inLanguage: 'en' },
    { '@context': 'https://schema.org', '@type': 'Organization', name: 'LocalScribe', url, logo: root + 'icon-512.png' },
  ];
}
