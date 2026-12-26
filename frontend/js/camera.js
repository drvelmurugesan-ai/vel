/**
 * Live In-App Multi-Shot Camera & Video Recorder (iOS Safari + Android Chrome PWA)
 *
 * Replaces iOS's single-shot "Retake / Use Photo" file-input loop with a continuous
 * live viewfinder where the surgeon can snap 5–15 clinical/X-ray photos back-to-back
 * and record clinical gait/ROM videos before tapping Done.
 */

let activeStream = null;
let mediaRecorder = null;
let recordedChunks = [];
let recordTimerInterval = null;
let recordStartTime = 0;
let currentMode = 'photo'; // 'photo' | 'video'
let facingMode = 'environment';
let sessionCount = 0;
let onCaptureCallback = null;

function $(elId) {
  return document.getElementById(elId);
}

function formatDuration(sec) {
  const m = String(Math.floor(sec / 60)).padStart(2, '0');
  const s = String(sec % 60).padStart(2, '0');
  return `${m}:${s}`;
}

function pickSupportedVideoMime() {
  if (typeof MediaRecorder === 'undefined') return '';
  const candidates = [
    'video/mp4;codecs=avc1.42E01E,mp4a.40.2',
    'video/mp4',
    'video/webm;codecs=vp9,opus',
    'video/webm;codecs=vp8,opus',
    'video/webm',
  ];
  for (const mime of candidates) {
    try {
      if (MediaRecorder.isTypeSupported(mime)) return mime;
    } catch {
      // continue
    }
  }
  return '';
}

function stopCurrentStream() {
  if (activeStream) {
    activeStream.getTracks().forEach((t) => t.stop());
    activeStream = null;
  }
  const videoEl = $('camera-preview');
  if (videoEl) {
    videoEl.srcObject = null;
  }
}

async function startCameraStream(needAudio = false) {
  stopCurrentStream();
  const statusEl = $('camera-status-msg');
  if (statusEl) statusEl.textContent = '';

  const videoConstraints = {
    facingMode: { ideal: facingMode },
    width: { ideal: 1920 },
    height: { ideal: 1080 },
  };

  try {
    activeStream = await navigator.mediaDevices.getUserMedia({
      video: videoConstraints,
      audio: needAudio,
    });
  } catch (err) {
    if (needAudio) {
      // Retry without audio if microphone permission was denied
      activeStream = await navigator.mediaDevices.getUserMedia({
        video: videoConstraints,
        audio: false,
      });
    } else {
      throw err;
    }
  }

  const videoEl = $('camera-preview');
  videoEl.srcObject = activeStream;
  await videoEl.play().catch(() => {});
}

function updateDoneButton() {
  const doneBtn = $('camera-done-btn');
  if (doneBtn) {
    doneBtn.textContent = sessionCount > 0 ? `Done (${sessionCount})` : 'Close';
  }
}

function addThumbToStrip(file, isVideo) {
  const strip = $('camera-thumb-strip');
  if (!strip) return;
  const url = URL.createObjectURL(file);
  const el = isVideo ? document.createElement('video') : document.createElement('img');
  el.src = url;
  el.className = 'camera-thumb';
  if (isVideo) {
    el.muted = true;
    el.playsInline = true;
  }
  strip.appendChild(el);
  strip.scrollLeft = strip.scrollWidth;
}

async function capturePhotoFrame() {
  const videoEl = $('camera-preview');
  if (!videoEl || !videoEl.videoWidth) return;

  // Brief shutter flash feedback
  const flash = $('camera-flash');
  if (flash) {
    flash.classList.add('active');
    setTimeout(() => flash.classList.remove('active'), 140);
  }

  const canvas = document.createElement('canvas');
  canvas.width = videoEl.videoWidth;
  canvas.height = videoEl.videoHeight;
  const ctx = canvas.getContext('2d');
  ctx.drawImage(videoEl, 0, 0, canvas.width, canvas.height);

  const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/jpeg', 0.92));
  if (!blob) return;

  const ts = new Date().toISOString().replace(/[:.]/g, '-');
  const file = new File([blob], `clinical_${ts}.jpg`, { type: 'image/jpeg' });
  const tag = $('camera-tag-select')?.value || '';

  sessionCount += 1;
  updateDoneButton();
  addThumbToStrip(file, false);
  if (onCaptureCallback) onCaptureCallback(file, tag);
}

function startRecordingVideo() {
  if (!activeStream) return;
  if (typeof MediaRecorder === 'undefined') {
    $('camera-status-msg').textContent =
      'In-app video recording is not supported in this browser version. Record in iPhone Camera and import via Gallery.';
    return;
  }

  const mimeType = pickSupportedVideoMime();
  recordedChunks = [];
  try {
    mediaRecorder = mimeType
      ? new MediaRecorder(activeStream, { mimeType })
      : new MediaRecorder(activeStream);
  } catch (err) {
    $('camera-status-msg').textContent = `Could not start video recorder: ${err.message}`;
    return;
  }

  mediaRecorder.ondataavailable = (e) => {
    if (e.data && e.data.size > 0) {
      recordedChunks.push(e.data);
    }
  };

  mediaRecorder.onstop = () => {
    clearInterval(recordTimerInterval);
    recordTimerInterval = null;
    $('camera-rec-pill')?.classList.add('hidden');
    $('camera-shutter-btn')?.classList.remove('recording');

    if (recordedChunks.length === 0) return;
    const finalMime = mediaRecorder.mimeType || mimeType || 'video/mp4';
    const ext = finalMime.includes('webm') ? '.webm' : '.mp4';
    const blob = new Blob(recordedChunks, { type: finalMime });
    const ts = new Date().toISOString().replace(/[:.]/g, '-');
    const file = new File([blob], `clinical_video_${ts}${ext}`, { type: finalMime });
    const tag = $('camera-tag-select')?.value || '';

    sessionCount += 1;
    updateDoneButton();
    addThumbToStrip(file, true);
    if (onCaptureCallback) onCaptureCallback(file, tag);
    mediaRecorder = null;
  };

  mediaRecorder.start(500);
  recordStartTime = Date.now();
  const pill = $('camera-rec-pill');
  if (pill) {
    pill.textContent = '● REC 00:00';
    pill.classList.remove('hidden');
  }
  $('camera-shutter-btn')?.classList.add('recording');
  recordTimerInterval = setInterval(() => {
    const elapsed = Math.floor((Date.now() - recordStartTime) / 1000);
    if (pill) pill.textContent = `● REC ${formatDuration(elapsed)}`;
  }, 500);
}

function stopRecordingVideo() {
  if (mediaRecorder && mediaRecorder.state !== 'inactive') {
    mediaRecorder.stop();
  }
}

async function setCameraMode(mode) {
  if (mediaRecorder && mediaRecorder.state !== 'inactive') {
    stopRecordingVideo();
  }
  currentMode = mode === 'video' ? 'video' : 'photo';

  $('camera-mode-photo')?.classList.toggle('active', currentMode === 'photo');
  $('camera-mode-video')?.classList.toggle('active', currentMode === 'video');
  $('camera-shutter-btn')?.classList.toggle('video-mode', currentMode === 'video');

  if (activeStream) {
    const hasAudio = activeStream.getAudioTracks().length > 0;
    if (currentMode === 'video' && !hasAudio) {
      await startCameraStream(true).catch(() => {});
    }
  }
}

export function isLiveCameraSupported() {
  return Boolean(navigator.mediaDevices && typeof navigator.mediaDevices.getUserMedia === 'function');
}

export function initCameraModal({ tags, onCapture }) {
  onCaptureCallback = onCapture;
  const tagSelect = $('camera-tag-select');
  if (tagSelect && Array.isArray(tags)) {
    tagSelect.innerHTML = tags
      .map((t) => `<option value="${t.replace(/"/g, '&quot;')}">${t}</option>`)
      .join('');
  }

  $('camera-done-btn')?.addEventListener('click', closeCameraModal);
  $('camera-mode-photo')?.addEventListener('click', () => setCameraMode('photo'));
  $('camera-mode-video')?.addEventListener('click', () => setCameraMode('video'));
  $('camera-flip-btn')?.addEventListener('click', async () => {
    facingMode = facingMode === 'environment' ? 'user' : 'environment';
    await startCameraStream(currentMode === 'video').catch(() => {});
  });
  $('camera-shutter-btn')?.addEventListener('click', () => {
    if (currentMode === 'photo') {
      capturePhotoFrame();
    } else if (mediaRecorder && mediaRecorder.state === 'recording') {
      stopRecordingVideo();
    } else {
      startRecordingVideo();
    }
  });
}

export async function openCameraModal({ mode = 'photo', defaultTag = '' } = {}) {
  const modal = $('camera-modal');
  if (!modal) return false;

  sessionCount = 0;
  facingMode = 'environment';
  const strip = $('camera-thumb-strip');
  if (strip) strip.innerHTML = '';
  const tagSelect = $('camera-tag-select');
  if (tagSelect && defaultTag) tagSelect.value = defaultTag;

  updateDoneButton();
  modal.classList.remove('hidden');
  document.body.style.overflow = 'hidden';

  await setCameraMode(mode);
  try {
    await startCameraStream(mode === 'video');
    return true;
  } catch (err) {
    closeCameraModal();
    throw err;
  }
}

export function closeCameraModal() {
  if (mediaRecorder && mediaRecorder.state !== 'inactive') {
    stopRecordingVideo();
  }
  clearInterval(recordTimerInterval);
  recordTimerInterval = null;
  stopCurrentStream();
  $('camera-modal')?.classList.add('hidden');
  document.body.style.overflow = '';
}
