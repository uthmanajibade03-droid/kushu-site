// The face check off the page's thread (face-check.js): the page sends camera frames, one at a time,
// and gets back the step, the words to show, how far along it is, and at the end the face print.
import { Check, loadModels } from './face-check.js';

const ready = loadModels(new URL('.', import.meta.url).href);
ready.then(() => postMessage({ type: 'ready' }), () => postMessage({ type: 'failed' }));
let check = new Check();

onmessage = async ({ data }) => {
  if (data.type === 'start') {
    check = new Check();
    return;
  }
  if (data.type !== 'frame') return;
  try {
    await ready;
    postMessage({ type: 'look', ...(await check.look(data.frame)) });
  } catch {
    postMessage({ type: 'failed' });
  } finally {
    data.frame.close();
  }
};
