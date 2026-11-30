import { listOutputDevices } from '../shared/types';

const allow = document.querySelector<HTMLButtonElement>('#allow');
const status = document.querySelector<HTMLParagraphElement>('#status');
const list = document.querySelector<HTMLUListElement>('#list');

async function show(): Promise<boolean> {
  const devices = await listOutputDevices();
  list?.replaceChildren(
    ...devices.map((device) => {
      const item = document.createElement('li');
      item.textContent = device.label || 'Unnamed device';
      return item;
    }),
  );
  if (devices.length === 0) return false;
  if (allow) allow.hidden = true;
  if (status) status.textContent = 'Done. Open the mixer on any tab and choose a device under Output. Available now:';
  return true;
}

function explain(error: unknown): string {
  const name = error instanceof DOMException ? error.name : '';
  if (name === 'NotAllowedError') {
    return 'Access was not allowed. Click the icon left of the address bar, set Microphone to Allow, then try again.';
  }
  if (name === 'NotFoundError') {
    return 'Chrome needs a microphone to ask for this permission, and none is connected. Plug one in and try again.';
  }
  return `Chrome could not grant access: ${error instanceof Error ? error.message : String(error)}`;
}

allow?.addEventListener('click', async () => {
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    for (const track of stream.getTracks()) track.stop();
    if (!(await show()) && status) status.textContent = 'Access is allowed, but Chrome found no output devices.';
  } catch (error) {
    if (status) status.textContent = explain(error);
  }
});

navigator.mediaDevices.addEventListener('devicechange', () => void show());
void show();
