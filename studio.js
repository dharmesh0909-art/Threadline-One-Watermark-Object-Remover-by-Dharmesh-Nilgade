let activeTab = "videoTab";
const videoCanvas = document.getElementById("videoCanvas");
const vCtx = videoCanvas.getContext("2d", { willReadFrequently: true });
const imgCanvas = document.getElementById("imgCanvas");
const iCtx = imgCanvas.getContext("2d", { willReadFrequently: true });

const videoMask = document.createElement("canvas");
const vmCtx = videoMask.getContext("2d", { willReadFrequently: true });
const imgMask = document.createElement("canvas");
const imCtx = imgMask.getContext("2d", { willReadFrequently: true });

// Reused overlay canvas (prevents GC stutter during brushing)
const overlayCanvas = document.createElement("canvas");
const overlayCtx = overlayCanvas.getContext("2d");

const history = {
  videoTab: { undo: [], redo: [] },
  imageTab: { undo: [], redo: [] }
};

let lastVideoFrame = null;
let loadedImageData = null;
let lastImgName = "cleaned.png";
let lastDownloadBlobUrl = null;
let prevEmaPatch = null;

const toolModeEl = document.getElementById("toolMode");
const brushSizeEl = document.getElementById("brushSize");
const brushValEl = document.getElementById("brushVal");
const wandTolEl = document.getElementById("wandTol");
const wandValEl = document.getElementById("wandVal");
const diffPassesEl = document.getElementById("diffPasses");
const passesValEl = document.getElementById("passesVal");
const grainAmtEl = document.getElementById("grainAmt");
const grainValEl = document.getElementById("grainVal");
const useTemporalEl = document.getElementById("useTemporal");
const showMaskEl = document.getElementById("showMask");
const bypassCleanEl = document.getElementById("bypassClean");
const bitrateSelEl = document.getElementById("bitrateSel");
const progressBarEl = document.getElementById("progressBar");
const progressFillEl = document.getElementById("progressFill");

brushSizeEl.addEventListener("input", () => brushValEl.textContent = brushSizeEl.value);
wandTolEl.addEventListener("input", () => wandValEl.textContent = wandTolEl.value);
diffPassesEl.addEventListener("input", () => { passesValEl.textContent = diffPassesEl.value; refreshActive(); });
grainAmtEl.addEventListener("input", () => { grainValEl.textContent = grainAmtEl.value; refreshActive(); });
[showMaskEl, bypassCleanEl].forEach(el => el.addEventListener("change", refreshActive));

function getMaskCanvas() { return activeTab === "videoTab" ? videoMask : imgMask; }
function getMaskCtx() { return activeTab === "videoTab" ? vmCtx : imCtx; }
function getBaseData() { return activeTab === "videoTab" ? lastVideoFrame : loadedImageData; }

function saveMaskSnapshot() {
  const m = getMaskCanvas();
  if (!m.width || !m.height) return;
  const h = history[activeTab];
  h.undo.push(getMaskCtx().getImageData(0, 0, m.width, m.height));
  if (h.undo.length > 20) h.undo.shift();
  h.redo.length = 0;
}

function undoMask() {
  const h = history[activeTab];
  const m = getMaskCanvas();
  if (!h.undo.length || !m.width) return;
  h.redo.push(getMaskCtx().getImageData(0, 0, m.width, m.height));
  getMaskCtx().putImageData(h.undo.pop(), 0, 0);
  refreshActive();
}

function redoMask() {
  const h = history[activeTab];
  const m = getMaskCanvas();
  if (!h.redo.length || !m.width) return;
  h.undo.push(getMaskCtx().getImageData(0, 0, m.width, m.height));
  getMaskCtx().putImageData(h.redo.pop(), 0, 0);
  refreshActive();
}

document.getElementById("undoBtn").addEventListener("click", undoMask);
document.getElementById("redoBtn").addEventListener("click", redoMask);
document.getElementById("clearMaskBtn").addEventListener("click", () => {
  saveMaskSnapshot();
  const m = getMaskCanvas();
  getMaskCtx().clearRect(0, 0, m.width, m.height);
  prevEmaPatch = null;
  refreshActive();
});

window.addEventListener("keydown", e => {
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "z") { e.preventDefault(); undoMask(); }
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "y") { e.preventDefault(); redoMask(); }
});

document.querySelectorAll(".tab-btn").forEach(btn => {
  btn.addEventListener("click", () => {
    document.querySelectorAll(".tab-btn").forEach(b => b.classList.remove("active"));
    document.querySelectorAll(".panel").forEach(p => p.classList.remove("active"));
    btn.classList.add("active");
    activeTab = btn.dataset.tab;
    document.getElementById(activeTab).classList.add("active");
    refreshActive();
  });
});

// Safe Magic Wand (visited-before-push + 150,000 pixel cap)
function runMagicWand(startX, startY) {
  const base = getBaseData();
  const m = getMaskCanvas();
  if (!base || !m.width) return;
  saveMaskSnapshot();

  const w = m.width, h = m.height;
  const tol = parseInt(wandTolEl.value, 10) || 32;
  const sIdx = (startY * w + startX) * 4;
  const sr = base.data[sIdx], sg = base.data[sIdx + 1], sb = base.data[sIdx + 2];

  const visited = new Uint8Array(w * h);
  const stack = [[startX, startY]];
  visited[startY * w + startX] = 1;
  const mctx = getMaskCtx();
  mctx.fillStyle = "#ffffff";

  let count = 0;
  const maxPixels = 150000;
  while (stack.length > 0 && count < maxPixels) {
    const [x, y] = stack.pop();
    count++;
    const i = (y * w + x) * 4;
    const dist = Math.abs(base.data[i] - sr) + Math.abs(base.data[i + 1] - sg) + Math.abs(base.data[i + 2] - sb);
    if (dist <= tol * 3) {
      mctx.fillRect(x - 1, y - 1, 3, 3);
      const neighbors = [[x + 1, y], [x - 1, y], [x, y + 1], [x, y - 1]];
      for (const [nx, ny] of neighbors) {
        if (nx >= 0 && ny >= 0 && nx < w && ny < h) {
          const np = ny * w + nx;
          if (!visited[np]) { visited[np] = 1; stack.push([nx, ny]); }
        }
      }
    }
  }
  refreshActive();
}

// Precompute mask ROI once (massive speedup during video export)
function computeMaskROI(maskCanvas, fullW, fullH) {
  if (!maskCanvas.width || !maskCanvas.height) return null;
  const mData = maskCanvas.getContext("2d", { willReadFrequently: true }).getImageData(0, 0, fullW, fullH).data;
  let minX = fullW, minY = fullH, maxX = -1, maxY = -1;
  for (let y = 0; y < fullH; y++) {
    for (let x = 0; x < fullW; x++) {
      if (mData[(y * fullW + x) * 4 + 3] > 20) {
        if (x < minX) minX = x; if (y < minY) minY = y;
        if (x > maxX) maxX = x; if (y > maxY) maxY = y;
      }
    }
  }
  if (maxX < minX) return null;

  const pad = 4;
  const bx = Math.max(0, minX - pad);
  const by = Math.max(0, minY - pad);
  const bw = Math.min(fullW - bx, (maxX - minX) + pad * 2 + 1);
  const bh = Math.min(fullH - by, (maxY - minY) + pad * 2 + 1);

  const isHole = new Uint8Array(bw * bh);
  for (let y = 0; y < bh; y++) {
    for (let x = 0; x < bw; x++) {
      if (mData[((by + y) * fullW + (bx + x)) * 4 + 3] > 20) isHole[y * bw + x] = 1;
    }
  }
  return { bx, by, bw, bh, isHole };
}

function inpaintWithROI(ctx, roi, passes = 44, grain = 2, useEMA = false) {
  if (!roi) return;
  const { bx, by, bw, bh, isHole } = roi;
  const imgData = ctx.getImageData(bx, by, bw, bh);
  const orig = imgData.data;
  const cur = new Float32Array(bw * bh * 3);
  const nxt = new Float32Array(bw * bh * 3);

  let br = 0, bg = 0, bb = 0, bc = 0;
  for (let i = 0; i < bw * bh; i++) {
    const p4 = i * 4;
    cur[i * 3] = orig[p4]; cur[i * 3 + 1] = orig[p4 + 1]; cur[i * 3 + 2] = orig[p4 + 2];
    if (!isHole[i]) { br += orig[p4]; bg += orig[p4 + 1]; bb += orig[p4 + 2]; bc++; }
  }

  const ar = br / Math.max(1, bc), ag = bg / Math.max(1, bc), ab = bb / Math.max(1, bc);
  for (let i = 0; i < bw * bh; i++) {
    if (isHole[i]) { cur[i * 3] = ar; cur[i * 3 + 1] = ag; cur[i * 3 + 2] = ab; }
  }

  for (let p = 0; p < passes; p++) {
    nxt.set(cur);
    for (let y = 1; y < bh - 1; y++) {
      for (let x = 1; x < bw - 1; x++) {
        const idx = y * bw + x;
        if (!isHole[idx]) continue;
        const i3 = idx * 3;
        const l = (idx - 1) * 3, r = (idx + 1) * 3, u = (idx - bw) * 3, d = (idx + bw) * 3;
        nxt[i3] = (cur[l] + cur[r] + cur[u] + cur[d]) * 0.25;
        nxt[i3 + 1] = (cur[l + 1] + cur[r + 1] + cur[u + 1] + cur[d + 1]) * 0.25;
        nxt[i3 + 2] = (cur[l + 2] + cur[r + 2] + cur[u + 2] + cur[d + 2]) * 0.25;
      }
    }
    cur.set(nxt);
  }

  // Propagate inner pixels onto outer crop edges if mask touches the canvas boundary
  if (bh > 1) {
    for (let x = 0; x < bw; x++) {
      if (isHole[x]) {
        const s = (bw + x) * 3, d = x * 3;
        cur[d] = cur[s]; cur[d + 1] = cur[s + 1]; cur[d + 2] = cur[s + 2];
      }
      const bi = (bh - 1) * bw + x;
      if (isHole[bi]) {
        const s = ((bh - 2) * bw + x) * 3, d = bi * 3;
        cur[d] = cur[s]; cur[d + 1] = cur[s + 1]; cur[d + 2] = cur[s + 2];
      }
    }
  }
  if (bw > 1) {
    for (let y = 0; y < bh; y++) {
      const li = y * bw;
      if (isHole[li]) {
        const s = (li + 1) * 3, d = li * 3;
        cur[d] = cur[s]; cur[d + 1] = cur[s + 1]; cur[d + 2] = cur[s + 2];
      }
      const ri = y * bw + (bw - 1);
      if (isHole[ri]) {
        const s = (ri - 1) * 3, d = ri * 3;
        cur[d] = cur[s]; cur[d + 1] = cur[s + 1]; cur[d + 2] = cur[s + 2];
      }
    }
  }

  for (let i = 0; i < bw * bh; i++) {
    if (!isHole[i]) continue;
    const g = grain > 0 ? (Math.random() * 2 - 1) * grain : 0;
    orig[i * 4] = Math.min(255, Math.max(0, Math.round(cur[i * 3] + g)));
    orig[i * 4 + 1] = Math.min(255, Math.max(0, Math.round(cur[i * 3 + 1] + g)));
    orig[i * 4 + 2] = Math.min(255, Math.max(0, Math.round(cur[i * 3 + 2] + g)));
  }

  // 4-border RGB scene-cut detection for Temporal EMA
  if (useEMA && prevEmaPatch && prevEmaPatch.length === orig.length) {
    let diff = 0, cnt = 0;
    for (let x = 0; x < bw; x++) {
      const ti = x * 4, bi = ((bh - 1) * bw + x) * 4;
      diff += Math.abs(orig[ti] - prevEmaPatch[ti]) + Math.abs(orig[ti + 1] - prevEmaPatch[ti + 1]) + Math.abs(orig[ti + 2] - prevEmaPatch[ti + 2]);
      diff += Math.abs(orig[bi] - prevEmaPatch[bi]) + Math.abs(orig[bi + 1] - prevEmaPatch[bi + 1]) + Math.abs(orig[bi + 2] - prevEmaPatch[bi + 2]);
      cnt += 6;
    }
    for (let y = 0; y < bh; y++) {
      const li = (y * bw) * 4, ri = (y * bw + (bw - 1)) * 4;
      diff += Math.abs(orig[li] - prevEmaPatch[li]) + Math.abs(orig[li + 1] - prevEmaPatch[li + 1]) + Math.abs(orig[li + 2] - prevEmaPatch[li + 2]);
      diff += Math.abs(orig[ri] - prevEmaPatch[ri]) + Math.abs(orig[ri + 1] - prevEmaPatch[ri + 1]) + Math.abs(orig[ri + 2] - prevEmaPatch[ri + 2]);
      cnt += 6;
    }
    if ((diff / Math.max(1, cnt)) < 24) {
      for (let i = 0; i < bw * bh; i++) {
        if (!isHole[i]) continue;
        const p4 = i * 4;
        orig[p4] = Math.round(orig[p4] * 0.65 + prevEmaPatch[p4] * 0.35);
        orig[p4 + 1] = Math.round(orig[p4 + 1] * 0.65 + prevEmaPatch[p4 + 1] * 0.35);
        orig[p4 + 2] = Math.round(orig[p4 + 2] * 0.65 + prevEmaPatch[p4 + 2] * 0.35);
      }
    }
  }
  if (useEMA) prevEmaPatch = new Uint8ClampedArray(orig);
  ctx.putImageData(imgData, bx, by);
}

function drawRedOverlay(ctx, maskCanvas) {
  if (overlayCanvas.width !== maskCanvas.width || overlayCanvas.height !== maskCanvas.height) {
    overlayCanvas.width = maskCanvas.width;
    overlayCanvas.height = maskCanvas.height;
  }
  overlayCtx.clearRect(0, 0, overlayCanvas.width, overlayCanvas.height);
  overlayCtx.globalCompositeOperation = "source-over";
  overlayCtx.drawImage(maskCanvas, 0, 0);
  overlayCtx.globalCompositeOperation = "source-in";
  overlayCtx.fillStyle = "#ef4444";
  overlayCtx.fillRect(0, 0, overlayCanvas.width, overlayCanvas.height);
  ctx.save();
  ctx.globalAlpha = 0.35;
  ctx.drawImage(overlayCanvas, 0, 0);
  ctx.restore();
}

function refreshActive() {
  const passes = parseInt(diffPassesEl.value, 10) || 44;
  const grain = parseInt(grainAmtEl.value, 10) || 0;

  if (activeTab === "videoTab" && lastVideoFrame) {
    vCtx.putImageData(lastVideoFrame, 0, 0);
    if (!bypassCleanEl.checked) {
      inpaintWithROI(vCtx, computeMaskROI(videoMask, videoCanvas.width, videoCanvas.height), passes, grain, false);
    }
    if (showMaskEl.checked) drawRedOverlay(vCtx, videoMask);
  }
  if (activeTab === "imageTab" && loadedImageData) {
    iCtx.putImageData(loadedImageData, 0, 0);
    if (!bypassCleanEl.checked) {
      inpaintWithROI(iCtx, computeMaskROI(imgMask, imgCanvas.width, imgCanvas.height), passes, grain, false);
    }
    if (showMaskEl.checked) drawRedOverlay(iCtx, imgMask);
  }
}

// Smooth continuous brush/eraser + pointercancel guard + box + magic wand
function attachPainter(canvas, maskCanvas, maskCtx, getReady) {
  let drawing = false, sx = 0, sy = 0, lastX = null, lastY = null;

  function coords(e) {
    const r = canvas.getBoundingClientRect();
    return {
      x: Math.max(0, Math.min(canvas.width - 1, Math.round(((e.clientX - r.left) / r.width) * canvas.width))),
      y: Math.max(0, Math.min(canvas.height - 1, Math.round(((e.clientY - r.top) / r.height) * canvas.height)))
    };
  }

  function paintStroke(p) {
    const mode = toolModeEl.value;
    const size = parseInt(brushSizeEl.value, 10) || 24;
    maskCtx.save();
    maskCtx.globalCompositeOperation = mode === "eraser" ? "destination-out" : "source-over";
    maskCtx.strokeStyle = "#ffffff";
    maskCtx.fillStyle = "#ffffff";
    maskCtx.lineWidth = size;
    maskCtx.lineCap = "round";
    maskCtx.lineJoin = "round";
    maskCtx.beginPath();
    if (lastX !== null && lastY !== null) {
      maskCtx.moveTo(lastX, lastY);
      maskCtx.lineTo(p.x, p.y);
      maskCtx.stroke();
    } else {
      maskCtx.arc(p.x, p.y, size / 2, 0, Math.PI * 2);
      maskCtx.fill();
    }
    maskCtx.restore();
    lastX = p.x; lastY = p.y;
  }

  canvas.addEventListener("pointerdown", e => {
    if (!getReady()) return;
    const p = coords(e);
    if (toolModeEl.value === "wand") {
      runMagicWand(p.x, p.y);
      return;
    }
    saveMaskSnapshot();
    drawing = true;
    sx = p.x; sy = p.y;
    lastX = null; lastY = null;
    canvas.setPointerCapture(e.pointerId);
    if (toolModeEl.value === "brush" || toolModeEl.value === "eraser") {
      paintStroke(p);
      refreshActive();
    }
  });

  canvas.addEventListener("pointermove", e => {
    if (!drawing) return;
    const p = coords(e);
    if (toolModeEl.value === "brush" || toolModeEl.value === "eraser") {
      paintStroke(p);
      refreshActive();
    } else if (toolModeEl.value === "box") {
      refreshActive();
      const ctx = canvas.getContext("2d");
      ctx.strokeStyle = "#facc15"; ctx.lineWidth = 2;
      ctx.strokeRect(Math.min(sx, p.x), Math.min(sy, p.y), Math.abs(p.x - sx), Math.abs(p.y - sy));
    }
  });

  canvas.addEventListener("pointerup", e => {
    if (!drawing) return;
    drawing = false; lastX = null; lastY = null;
    if (toolModeEl.value === "box") {
      const p = coords(e);
      maskCtx.fillStyle = "#ffffff";
      maskCtx.fillRect(Math.min(sx, p.x), Math.min(sy, p.y), Math.abs(p.x - sx), Math.abs(p.y - sy));
      refreshActive();
    }
  });

  canvas.addEventListener("pointercancel", () => {
    drawing = false;
    lastX = null;
    lastY = null;
  });
}

attachPainter(videoCanvas, videoMask, vmCtx, () => !!lastVideoFrame);
attachPainter(imgCanvas, imgMask, imCtx, () => !!loadedImageData);

// IMAGE TAB
const downloadImgBtn = document.getElementById("downloadImgBtn");
document.getElementById("imgInput").addEventListener("change", e => {
  const file = e.target.files[0];
  if (!file) return;
  lastImgName = file.name.replace(/\.[^.]+$/, "") + "_clean.png";
  const reader = new FileReader();
  reader.onload = ev => {
    const img = new Image();
    img.onload = () => {
      imgCanvas.width = imgMask.width = img.width;
      imgCanvas.height = imgMask.height = img.height;
      imCtx.clearRect(0, 0, img.width, img.height);
      history.imageTab.undo.length = 0; history.imageTab.redo.length = 0;
      iCtx.drawImage(img, 0, 0);
      loadedImageData = iCtx.getImageData(0, 0, img.width, img.height);
      downloadImgBtn.disabled = false;
      document.getElementById("imgStatus").textContent = `Loaded ${img.width}x${img.height}px.`;
      refreshActive();
    };
    img.onerror = () => {
      document.getElementById("imgStatus").textContent = "Unsupported image format in Chrome (e.g. HEIC). Convert to JPG/PNG first.";
    };
    img.src = ev.target.result;
  };
  reader.readAsDataURL(file);
});

downloadImgBtn.addEventListener("click", () => {
  if (!loadedImageData) return;
  iCtx.putImageData(loadedImageData, 0, 0);
  inpaintWithROI(iCtx, computeMaskROI(imgMask, imgCanvas.width, imgCanvas.height), parseInt(diffPassesEl.value, 10) || 44, parseInt(grainAmtEl.value, 10) || 0, false);
  imgCanvas.toBlob(blob => {
    const u = URL.createObjectURL(blob);
    const a = document.createElement("a"); a.href = u; a.download = lastImgName; a.click();
    URL.revokeObjectURL(u);
    refreshActive();
  }, "image/png");
});

// VIDEO TAB
const clips = [];
const clipListEl = document.getElementById("clipList");
const previewFrameBtn = document.getElementById("previewFrameBtn");
const clearClipsBtn = document.getElementById("clearClipsBtn");
const exportVideoBtn = document.getElementById("exportVideoBtn");
const downloadVideoLink = document.getElementById("downloadVideoLink");
const videoStatus = document.getElementById("videoStatus");

document.getElementById("videoInput").addEventListener("change", async e => {
  for (const file of Array.from(e.target.files)) {
    const url = URL.createObjectURL(file);
    const meta = await new Promise(res => {
      const v = document.createElement("video"); v.preload = "metadata";
      v.onloadedmetadata = () => res({ duration: v.duration, width: v.videoWidth, height: v.videoHeight });
      v.onerror = () => res({ duration: 0, width: 0, height: 0, err: true });
      v.src = url;
    });
    if (meta.err || !meta.width) {
      URL.revokeObjectURL(url);
      videoStatus.textContent = `Could not decode "${file.name}" natively in Chrome. Convert to MP4 (H.264) or WebM first.`;
      continue;
    }
    const dur = isFinite(meta.duration) && meta.duration > 0 ? Number(meta.duration.toFixed(2)) : 0.1;
    clips.push({ name: file.name, url, width: meta.width, height: meta.height, duration: dur, start: 0, end: dur });
  }
  renderClips();
});

clearClipsBtn.addEventListener("click", () => {
  new Set(clips.map(c => c.url)).forEach(u => URL.revokeObjectURL(u));
  clips.length = 0; lastVideoFrame = null; prevEmaPatch = null;
  vCtx.clearRect(0, 0, videoCanvas.width, videoCanvas.height);
  renderClips();
});

function renderClips() {
  clipListEl.innerHTML = "";
  const has = clips.length > 0;
  exportVideoBtn.disabled = previewFrameBtn.disabled = clearClipsBtn.disabled = !has;

  clips.forEach((c, idx) => {
    const row = document.createElement("div");
    row.className = "list-item";
    const nameSpan = document.createElement("span");
    nameSpan.className = "clip-name";
    nameSpan.textContent = `${idx + 1}. ${c.name} (${c.width}x${c.height}, ${c.duration}s)`;
    const ctrls = document.createElement("div");
    ctrls.className = "row";
    ctrls.innerHTML = `
      <label>Start: <input type="number" style="width:54px" step="0.1" min="0" max="${c.duration}" value="${c.start}" data-idx="${idx}" data-field="start" /></label>
      <label>End: <input type="number" style="width:54px" step="0.1" min="0" max="${c.duration}" value="${c.end}" data-idx="${idx}" data-field="end" /></label>
      <button class="secondary small" data-action="up" data-idx="${idx}" ${idx === 0 ? "disabled" : ""}>Up</button>
      <button class="secondary small" data-action="down" data-idx="${idx}" ${idx === clips.length - 1 ? "disabled" : ""}>Down</button>
      <button class="secondary small" data-action="dup" data-idx="${idx}">Copy</button>
      <button class="danger small" data-action="del" data-idx="${idx}">Del</button>
    `;
    row.appendChild(nameSpan);
    row.appendChild(ctrls);
    clipListEl.appendChild(row);
  });

  clipListEl.querySelectorAll("input[data-field]").forEach(inp => {
    inp.addEventListener("change", e => {
      const i = Number(e.target.dataset.idx);
      clips[i][e.target.dataset.field] = Math.max(0, Math.min(clips[i].duration, parseFloat(e.target.value) || 0));
    });
  });

  clipListEl.querySelectorAll("button[data-action]").forEach(btn => {
    btn.addEventListener("click", e => {
      const i = Number(e.target.dataset.idx);
      const a = e.target.dataset.action;
      if (a === "up" && i > 0) [clips[i - 1], clips[i]] = [clips[i], clips[i - 1]];
      if (a === "down" && i < clips.length - 1) [clips[i + 1], clips[i]] = [clips[i], clips[i + 1]];
      if (a === "dup") clips.splice(i + 1, 0, { ...clips[i] });
      if (a === "del") {
        const rem = clips.splice(i, 1)[0];
        if (rem && !clips.some(c => c.url === rem.url)) URL.revokeObjectURL(rem.url);
      }
      renderClips();
    });
  });
}

function waitForSeek(v, targetTime) {
  return new Promise(resolve => {
    let done = false;
    const finish = () => { if (!done) { done = true; resolve(); } };
    const timer = setTimeout(finish, 400);
    v.onseeked = () => { clearTimeout(timer); finish(); };
    v.currentTime = targetTime;
  });
}

previewFrameBtn.addEventListener("click", async () => {
  if (!clips.length) return;
  const clip = clips[0];
  const v = document.createElement("video"); v.src = clip.url; v.muted = true;
  await new Promise(r => v.onloadeddata = r);
  await waitForSeek(v, Math.min(clip.duration, clip.start + 0.5));
  videoCanvas.width = videoMask.width = clip.width;
  videoCanvas.height = videoMask.height = clip.height;
  vmCtx.clearRect(0, 0, clip.width, clip.height);
  history.videoTab.undo.length = 0; history.videoTab.redo.length = 0;
  vCtx.drawImage(v, 0, 0, clip.width, clip.height);
  lastVideoFrame = vCtx.getImageData(0, 0, clip.width, clip.height);
  refreshActive();
});

exportVideoBtn.addEventListener("click", async () => {
  if (!clips.length) return;
  const muteAudio = document.getElementById("globalMute").checked;
  const clean = document.getElementById("applyWmVideo").checked;
  const passes = parseInt(diffPassesEl.value, 10) || 44;
  const grain = parseInt(grainAmtEl.value, 10) || 0;
  const useEMA = useTemporalEl.checked;
  const bps = parseInt(bitrateSelEl.value, 10) || 6000000;

  exportVideoBtn.disabled = true;
  downloadVideoLink.style.display = "none";
  progressBarEl.style.display = "block";
  progressFillEl.style.width = "0%";
  prevEmaPatch = null;

  const outW = clips[0].width || 720, outH = clips[0].height || 1280;
  videoCanvas.width = outW; videoCanvas.height = outH;
  const precomputedROI = clean ? computeMaskROI(videoMask, outW, outH) : null;

  let audioCtx = null;
  try {
    const stream = videoCanvas.captureStream(30);
    audioCtx = muteAudio ? null : new AudioContext();
    if (audioCtx && audioCtx.state === "suspended") await audioCtx.resume();
    const audioDest = muteAudio ? null : audioCtx.createMediaStreamDestination();
    if (!muteAudio && audioDest) audioDest.stream.getAudioTracks().forEach(t => stream.addTrack(t));

    const mime = MediaRecorder.isTypeSupported("video/webm;codecs=vp9") ? "video/webm;codecs=vp9" : "video/webm";
    const rec = new MediaRecorder(stream, { mimeType: mime, videoBitsPerSecond: bps });
    const chunks = [];
    rec.ondataavailable = e => { if (e.data.size > 0) chunks.push(e.data); };
    const doneRec = new Promise(r => rec.onstop = () => {
      if (lastDownloadBlobUrl) URL.revokeObjectURL(lastDownloadBlobUrl);
      lastDownloadBlobUrl = URL.createObjectURL(new Blob(chunks, { type: mime }));
      downloadVideoLink.href = lastDownloadBlobUrl;
      downloadVideoLink.style.display = "inline-block";
      r();
    });

    const totalDur = clips.reduce((acc, c) => acc + Math.max(0.1, (c.end > c.start ? c.end : c.duration) - Math.max(0, c.start)), 0);
    let elapsedBefore = 0;

    rec.start();
    for (let i = 0; i < clips.length; i++) {
      prevEmaPatch = null;
      const clip = clips[i];
      const start = Math.max(0, clip.start);
      const end = Math.min(clip.duration, clip.end > start ? clip.end : clip.duration);

      const v = document.createElement("video"); v.src = clip.url; v.muted = muteAudio; v.playsInline = true;
      await new Promise(r => v.onloadeddata = r);
      let src = null;
      if (!muteAudio && audioCtx && audioDest) { src = audioCtx.createMediaElementSource(v); src.connect(audioDest); }
      await waitForSeek(v, start);
      await v.play();

      await new Promise(resolveClip => {
        let finished = false;
        const finish = () => { if (finished) return; finished = true; v.pause(); if (src) src.disconnect(); resolveClip(); };
        v.onended = finish;
        function draw() {
          if (finished || v.paused || v.ended || v.currentTime >= end - 0.08) { finish(); return; }
          vCtx.drawImage(v, 0, 0, outW, outH);
          if (precomputedROI) inpaintWithROI(vCtx, precomputedROI, passes, grain, useEMA);
          const pct = Math.min(100, Math.round(((elapsedBefore + (v.currentTime - start)) / totalDur) * 100));
          progressFillEl.style.width = `${pct}%`;
          videoStatus.textContent = `Rendering clip ${i + 1}/${clips.length}: ${pct}%`;
          if (typeof v.requestVideoFrameCallback === "function") v.requestVideoFrameCallback(draw);
          else requestAnimationFrame(draw);
        }
        draw();
      });
      elapsedBefore += Math.max(0.1, end - start);
    }

    rec.stop();
    await doneRec;
    progressFillEl.style.width = "100%";
    videoStatus.textContent = "Complete! Click Download Cleaned Video.";
  } catch (err) {
    videoStatus.textContent = `Export failed: ${err.message}`;
  } finally {
    if (audioCtx) audioCtx.close();
    prevEmaPatch = null;
    exportVideoBtn.disabled = false;
  }
});
