/*
 * Mast's face check, the same on the phone, the computer and this website (for a computer with no
 * camera). Everything runs here, on the device: no picture ever leaves it, only the face print.
 *
 *   1. YuNet (OpenCV Zoo, MIT) finds the face and five points on it: eyes, nose, mouth corners.
 *   2. The person looks ahead, turns left, turns right, and looks ahead again. A printed photo or a
 *      phone held up can't turn, and the face must stay the same person all the way through.
 *   3. SFace (OpenCV Zoo, Apache-2.0) turns the face, lined up by those five points, into a print:
 *      128 numbers. The prints taken while looking ahead are averaged into the one sent.
 *
 * Needs onnxruntime-web loaded first (global `ort`) and the two models next to this file.
 */

const YUNET_SIZE = 640;
const SFACE_SIZE = 112;
// Where SFace expects the eyes, nose and mouth corners in its 112 x 112 square (the ArcFace layout).
const TEMPLATE = [
  [38.2946, 51.6963],
  [73.5318, 51.5014],
  [56.0252, 71.7366],
  [41.5493, 92.3655],
  [70.7299, 92.2041],
];
const MIN_SCORE = 0.8;
// How far the nose sits from the middle of the eyes, in eye widths: past this counts as turned.
const TURNED = 0.22;
const AHEAD = 0.08;
// Two prints of the same face through the check: at least this alike (cosine similarity).
const SAME_FACE = 0.5;

export const STEPS = ['ahead', 'left', 'right', 'back'];
export const SAY = {
  find: 'Put your face in the circle',
  ahead: 'Look straight ahead',
  left: 'Turn your head slowly to the left',
  right: 'Now slowly to the right',
  back: 'Look straight ahead again',
  done: 'Done',
  changed: 'Keep the same face in the circle',
};

let sessions = null;

/** The two models, loaded once. `base` is where they are, ending in a slash. */
export async function loadModels(base) {
  if (sessions) return sessions;
  const ort = globalThis.ort;
  ort.env.wasm.wasmPaths = base + 'vendor/';
  ort.env.logLevel = 'error';
  const opts = { executionProviders: ['wasm'], graphOptimizationLevel: 'all' };
  const [detect, print] = await Promise.all([ort.InferenceSession.create(base + 'yunet.onnx', opts), ort.InferenceSession.create(base + 'sface.onnx', opts)]);
  sessions = { detect, print };
  return sessions;
}

/** Pixels of a canvas as a 1 x 3 x H x W float tensor, in the colour order the model wants. */
function tensorOf(ctx, w, h, bgr) {
  const { data } = ctx.getImageData(0, 0, w, h);
  const out = new Float32Array(3 * w * h);
  const plane = w * h;
  for (let i = 0; i < plane; i++) {
    const r = data[i * 4];
    const g = data[i * 4 + 1];
    const b = data[i * 4 + 2];
    out[i] = bgr ? b : r;
    out[plane + i] = g;
    out[2 * plane + i] = bgr ? r : b;
  }
  return new globalThis.ort.Tensor('float32', out, [1, 3, h, w]);
}

/**
 * The best face in a frame, in the frame's own pixels: { score, box: [x, y, w, h], points: 5 x [x, y] },
 * or null. YuNet's three grids (every 8, 16 and 32 pixels) are read the way OpenCV's FaceDetectorYN does.
 */
export async function findFace(source, sourceW, sourceH) {
  const scale = Math.min(YUNET_SIZE / sourceW, YUNET_SIZE / sourceH);
  const canvas = findFace.canvas || (findFace.canvas = new OffscreenCanvas(YUNET_SIZE, YUNET_SIZE));
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  ctx.fillStyle = '#000';
  ctx.fillRect(0, 0, YUNET_SIZE, YUNET_SIZE);
  ctx.drawImage(source, 0, 0, sourceW * scale, sourceH * scale);
  const out = await sessions.detect.run({ [sessions.detect.inputNames[0]]: tensorOf(ctx, YUNET_SIZE, YUNET_SIZE, true) });

  let best = null;
  for (const s of [8, 16, 32]) {
    const cols = YUNET_SIZE / s;
    const cls = out[`cls_${s}`].data;
    const obj = out[`obj_${s}`].data;
    const bbox = out[`bbox_${s}`].data;
    const kps = out[`kps_${s}`].data;
    for (let i = 0; i < cls.length; i++) {
      const score = Math.sqrt(Math.min(1, Math.max(0, cls[i])) * Math.min(1, Math.max(0, obj[i])));
      if (score < MIN_SCORE || (best && score <= best.score)) continue;
      const r = Math.floor(i / cols);
      const c = i % cols;
      const cx = (c + bbox[i * 4]) * s;
      const cy = (r + bbox[i * 4 + 1]) * s;
      const w = Math.exp(bbox[i * 4 + 2]) * s;
      const h = Math.exp(bbox[i * 4 + 3]) * s;
      const points = [];
      for (let n = 0; n < 5; n++) points.push([((kps[i * 10 + 2 * n] + c) * s) / scale, ((kps[i * 10 + 2 * n + 1] + r) * s) / scale]);
      best = { score, box: [(cx - w / 2) / scale, (cy - h / 2) / scale, w / scale, h / scale], points };
    }
  }
  return best;
}

/** How far the head is turned: negative to the person's left, positive to their right (mirror view). */
export function turnOf(points) {
  const [eyeR, eyeL, nose] = points;
  const midX = (eyeR[0] + eyeL[0]) / 2;
  const eyes = Math.hypot(eyeL[0] - eyeR[0], eyeL[1] - eyeR[1]) || 1;
  return (nose[0] - midX) / eyes;
}

/** The similarity (scale, turn, shift) that best moves `from` onto `to`: canvas transform numbers. */
export function similarity(from, to) {
  const n = from.length;
  let fx = 0, fy = 0, tx = 0, ty = 0;
  for (let i = 0; i < n; i++) {
    fx += from[i][0]; fy += from[i][1]; tx += to[i][0]; ty += to[i][1];
  }
  fx /= n; fy /= n; tx /= n; ty /= n;
  let a = 0, b = 0, d = 0;
  for (let i = 0; i < n; i++) {
    const x = from[i][0] - fx, y = from[i][1] - fy, u = to[i][0] - tx, v = to[i][1] - ty;
    a += x * u + y * v;
    b += x * v - y * u;
    d += x * x + y * y;
  }
  const sa = a / d, sb = b / d;
  // x' = sa*x - sb*y + e ; y' = sb*x + sa*y + f
  return { a: sa, b: sb, c: -sb, d: sa, e: tx - (sa * fx - sb * fy), f: ty - (sb * fx + sa * fy) };
}

/** The face's print: lined up to SFace's square by its five points, then run through SFace. */
export async function printOf(source, points) {
  const canvas = printOf.canvas || (printOf.canvas = new OffscreenCanvas(SFACE_SIZE, SFACE_SIZE));
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  const m = similarity(points, TEMPLATE);
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.fillStyle = '#000';
  ctx.fillRect(0, 0, SFACE_SIZE, SFACE_SIZE);
  ctx.setTransform(m.a, m.b, m.c, m.d, m.e, m.f);
  ctx.drawImage(source, 0, 0);
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  const out = await sessions.print.run({ [sessions.print.inputNames[0]]: tensorOf(ctx, SFACE_SIZE, SFACE_SIZE, false) });
  return unit(Array.from(out[sessions.print.outputNames[0]].data));
}

export function unit(v) {
  const len = Math.hypot(...v) || 1;
  return v.map((x) => x / len);
}

export function alike(p, q) {
  let s = 0;
  for (let i = 0; i < p.length; i++) s += p[i] * q[i];
  return s;
}

/**
 * Where the check is, from one more look at the face: the step it's on, and whether this look moves it on.
 * Pure, so the order (ahead, left, right, back) can be tested without a camera.
 */
export function nextStep(step, turn) {
  if (step === 'ahead' && Math.abs(turn) < AHEAD) return 'left';
  if (step === 'left' && turn < -TURNED) return 'right';
  if (step === 'right' && turn > TURNED) return 'back';
  if (step === 'back' && Math.abs(turn) < AHEAD) return 'done';
  return step;
}

/**
 * Runs the check on a playing <video>: calls `onStep(step)` as it moves on, and resolves with the
 * averaged print once the person has looked ahead, turned both ways and looked ahead again.
 * `signal` (an AbortSignal) stops it.
 */
export async function runCheck(video, onStep, signal) {
  let step = 'find';
  onStep(step);
  const kept = [];
  let first = null;
  let frame = 0;
  while (!signal?.aborted) {
    await new Promise((r) => requestAnimationFrame(r));
    const face = await findFace(video, video.videoWidth, video.videoHeight);
    if (!face) {
      if (step !== 'find') {
        // The face left the circle: start again, so a photo can't be swapped in halfway.
        step = 'find';
        kept.length = 0;
        first = null;
        onStep(step);
      }
      continue;
    }
    if (step === 'find') {
      step = 'ahead';
      onStep(step);
    }
    const turn = turnOf(face.points);
    const looking = Math.abs(turn) < AHEAD;
    frame += 1;
    // Every few frames the face must still be the same person, turned or not; ten looks ahead are plenty to average.
    if ((looking && kept.length < 10) || frame % 6 === 0) {
      const print = await printOf(video, face.points);
      if (!first) first = print;
      else if (alike(first, print) < SAME_FACE) {
        step = 'find';
        kept.length = 0;
        first = null;
        onStep('changed');
        continue;
      }
      if (looking && kept.length < 10) kept.push(print);
    }
    const next = nextStep(step, turn);
    if (next !== step) {
      step = next;
      onStep(step);
      if (step === 'done') break;
    }
  }
  if (signal?.aborted) throw new DOMException('Stopped', 'AbortError');
  const sum = new Array(128).fill(0);
  for (const p of kept) for (let i = 0; i < 128; i++) sum[i] += p[i];
  return unit(sum);
}
