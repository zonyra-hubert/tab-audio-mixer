// A private PipeWire server with fake sound cards. It has its own runtime folder, no hardware
// monitors and no D-Bus, so the machine's real audio is neither used nor touched.
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function startFakeAudio(sinks) {
  const dir = mkdtempSync(join(tmpdir(), 'fake-audio-'));
  for (const d of ['pulse', 'config/wireplumber/wireplumber.conf.d', 'config/pipewire/pipewire.conf.d', 'state']) mkdirSync(join(dir, d), { recursive: true });
  const env = {
    ...process.env,
    XDG_RUNTIME_DIR: dir, PIPEWIRE_RUNTIME_DIR: dir, PULSE_RUNTIME_PATH: join(dir, 'pulse'),
    XDG_CONFIG_HOME: join(dir, 'config'), XDG_STATE_HOME: join(dir, 'state'),
    DBUS_SESSION_BUS_ADDRESS: 'unix:path=/nonexistent', PIPEWIRE_LOG_LEVEL: '0',
  };
  delete env.PIPEWIRE_REMOTE;
  const node = (name, description, cls, priority) =>
    `{ factory = adapter args = { factory.name = support.null-audio-sink node.name = "${name}" node.description = "${description}" media.class = ${cls} audio.position = [ FL FR ] monitor.channel-volumes = true priority.session = ${priority} object.linger = true } }`;
  writeFileSync(join(dir, 'config/pipewire/pipewire.conf.d/fake.conf'), `context.objects = [
    ${sinks.map(([name, description], i) => node(name, description, 'Audio/Sink', 2000 - i * 100)).join('\n    ')}
    ${node('fake_mic', 'Fake Mic', 'Audio/Source/Virtual', 2000)}
  ]\n`);
  const off = ['alsa', 'alsa-midi', 'bluez', 'bluez-midi', 'v4l2', 'libcamera'].map((m) => `monitor.${m} = disabled`);
  writeFileSync(join(dir, 'config/wireplumber/wireplumber.conf.d/no-hardware.conf'), `wireplumber.profiles = { main = { ${off.join(' ')} support.reserve-device = disabled } }\n`);

  const children = [];
  const run = (cmd, args = []) => {
    const child = spawn(cmd, args, { env, stdio: 'ignore' });
    child.on('error', () => {});
    children.push(child);
    return child;
  };
  run('pipewire'); await sleep(500);
  run('wireplumber'); await sleep(500);
  run('pipewire-pulse'); await sleep(1200);

  const command = (cmd, args) => new Promise((done) => {
    const child = spawn(cmd, args, { env, stdio: ['ignore', 'pipe', 'ignore'] });
    let out = '';
    child.stdout.on('data', (d) => (out += d));
    child.on('close', () => done(out));
    child.on('error', () => done(''));
  });
  const nodes = async () => {
    try {
      return JSON.parse(await command('pw-dump', [])).map((o) => ({ id: o.id, props: o.info?.props ?? {} })).filter((o) => /^Audio\//.test(o.props['media.class'] ?? ''));
    } catch { return []; }
  };

  return {
    env: { PULSE_SERVER: `unix:${join(dir, 'pulse/native')}`, PIPEWIRE_RUNTIME_DIR: dir, PULSE_RUNTIME_PATH: join(dir, 'pulse') },
    nodes,
    /** Records one sink and returns its level in dB for each 10 ms. */
    async envelope(sink, seconds) {
      const child = spawn('pw-record', ['--target', sink, '-P', '{ stream.capture.sink = true }', '--rate', '48000', '--channels', '1', '--format', 's16', '--raw', '-'], { env, stdio: ['ignore', 'pipe', 'ignore'] });
      const chunks = [];
      child.stdout.on('data', (d) => chunks.push(d));
      await sleep(seconds * 1000);
      child.kill('SIGTERM');
      await new Promise((r) => child.on('close', r));
      const raw = Buffer.concat(chunks);
      const out = [];
      for (let i = 24000; (i + 480) * 2 <= raw.length; i += 480) {
        let sum = 0;
        for (let k = 0; k < 480; k++) sum += (raw.readInt16LE((i + k) * 2) / 32768) ** 2;
        out.push(10 * Math.log10(sum / 480 + 1e-12));
      }
      return out;
    },
    /** What one sink is playing, as dB RMS per frequency, over about a second. */
    async hear(sink, freqs) {
      // pw-record would quietly record the default sink instead of a missing one.
      if (!(await nodes()).some((x) => x.props['node.name'] === sink)) return Object.fromEntries(freqs.map((f) => [f, null]));
      const child = spawn('pw-record', ['--target', sink, '-P', '{ stream.capture.sink = true node.dont-reconnect = true }', '--rate', '48000', '--channels', '1', '--format', 's16', '--raw', '-'], { env, stdio: ['ignore', 'pipe', 'ignore'] });
      const chunks = [];
      child.stdout.on('data', (d) => chunks.push(d));
      await sleep(1500);
      child.kill('SIGTERM');
      await new Promise((r) => child.on('close', r));
      const raw = Buffer.concat(chunks);
      const n = 24000, total = Math.floor(raw.length / 2);
      if (total < n) return Object.fromEntries(freqs.map((f) => [f, null]));
      const x = Float64Array.from({ length: n }, (_, i) => raw.readInt16LE((total - n + i) * 2) / 32768);
      return Object.fromEntries(freqs.map((f) => {
        let re = 0, im = 0;
        for (let i = 0; i < n; i++) { const w = 1 - Math.cos((2 * Math.PI * i) / n); re += w * x[i] * Math.cos((2 * Math.PI * f * i) / 48000); im += w * x[i] * Math.sin((2 * Math.PI * f * i) / 48000); }
        return [f, Math.max(-120, Math.round(20 * Math.log10(((2 / n) * Math.hypot(re, im)) / Math.SQRT2 + 1e-9) * 10) / 10)];
      }));
    },
    async unplug(sink) {
      const found = (await nodes()).find((x) => x.props['node.name'] === sink);
      if (found) await command('pw-cli', ['destroy', String(found.id)]);
    },
    plug([name, description]) {
      return command('pw-cli', ['create-node', 'adapter', `{ factory.name=support.null-audio-sink node.name=${name} node.description="${description}" media.class=Audio/Sink audio.position=[FL FR] monitor.channel-volumes=true object.linger=true }`]);
    },
    async stop() {
      for (const child of children.reverse()) child.kill('SIGTERM');
      await sleep(300);
      rmSync(dir, { recursive: true, force: true });
    },
  };
}
