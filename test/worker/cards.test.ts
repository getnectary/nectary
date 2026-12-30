import { describe, expect, it } from 'vitest';
import { CARDS_HOOK, cardsFrom, LOOK_FOR_CARDS } from '../../src/worker/cards.ts';

/** As a machine with one card says it, cut to one of each kind. */
const SAID = `machine x86_64
file /etc/resolv.conf
file /etc/hostname
file /etc/hosts
file ${CARDS_HOOK}
file /usr/bin/nvidia-smi
file /usr/lib64/libcuda.so.620.85.02
file /usr/lib64/libnvidia-allocator.so.620.85.02
file /etc/vulkan/icd.d/nvidia_icd.x86_64.json
link /usr/lib64/libcuda.so /usr/lib64/libcuda.so.620.85.02
link /usr/lib64/libcuda.so.1 /usr/lib64/libcuda.so.620.85.02
link /usr/lib64/gbm/nvidia-drm_gbm.so /usr/lib64/libnvidia-allocator.so.620.85.02
link /usr/lib/libssl.so /usr/lib/libssl.so.3
link /etc/broken 
device /dev/nvidia0
device /dev/nvidiactl
device /dev/nvidia-uvm
device /dev/nvidia0
device /dev/nvidia-caps/nvidia-cap1
device /dev/dri/renderD129
`;

interface Description {
  kind: string;
  devices: Array<{ name: string; containerEdits: { deviceNodes: Array<{ path: string }> } }>;
  containerEdits: { deviceNodes: Array<{ path: string }>; mounts: Array<{ hostPath: string; containerPath: string; options: string[] }>; hooks?: unknown };
}
const read = (said: string) => JSON.parse(cardsFrom(said)!) as Description;

describe('the cards that a job\'s own Docker hands on', () => {
  it('each by its number, and all of them, with what goes with any of them', () => {
    const cards = read(SAID.replace('device /dev/nvidiactl', 'device /dev/nvidia1\ndevice /dev/nvidiactl'));
    expect(cards.kind).toBe('nvidia.com/gpu');
    expect(cards.devices.map(({ name, containerEdits }) => [name, containerEdits.deviceNodes.map(({ path }) => path)])).toEqual([
      ['0', ['/dev/nvidia0']],
      ['1', ['/dev/nvidia1']],
      ['all', ['/dev/nvidia0', '/dev/nvidia1']],
    ]);
    expect(cards.containerEdits.deviceNodes.map(({ path }) => path)).toEqual(['/dev/nvidiactl', '/dev/nvidia-uvm', '/dev/nvidia-caps/nvidia-cap1', '/dev/dri/renderD129']);
    // The daemon would run it, and there is none: its program there does nothing.
    expect(cards.containerEdits.hooks).toBeUndefined();
  });

  it('with the libraries under every name a program asks for them by, where either family of images looks', () => {
    const { mounts } = read(SAID).containerEdits;
    expect(Object.fromEntries(mounts.map(({ containerPath, hostPath }) => [containerPath, hostPath]))).toEqual({
      '/usr/bin/nvidia-smi': '/usr/bin/nvidia-smi',
      '/etc/vulkan/icd.d/nvidia_icd.x86_64.json': '/etc/vulkan/icd.d/nvidia_icd.x86_64.json',
      ...Object.fromEntries(['/usr/lib64', '/usr/lib/x86_64-linux-gnu'].flatMap((folder) => [
        ...['libcuda.so.620.85.02', 'libcuda.so.1', 'libcuda.so'].map((name) => [`${folder}/${name}`, '/usr/lib64/libcuda.so.620.85.02']),
        ...['libnvidia-allocator.so.620.85.02', 'gbm/nvidia-drm_gbm.so'].map((name) => [`${folder}/${name}`, '/usr/lib64/libnvidia-allocator.so.620.85.02']),
      ])),
    });
    for (const { options } of mounts) expect(options).toContain('ro');
  });

  it('also from a machine that keeps them where Debian does, and of another processor', () => {
    const debian = SAID.replaceAll('/usr/lib64/', '/usr/lib/aarch64-linux-gnu/').replace('machine x86_64', 'machine aarch64');
    const places = read(debian).containerEdits.mounts.filter(({ hostPath }) => hostPath.includes('libcuda')).map(({ containerPath }) => containerPath);
    expect(places).toContain('/usr/lib64/libcuda.so.1');
    expect(places).toContain('/usr/lib/aarch64-linux-gnu/libcuda.so.1');
  });

  it('none where there is no card, whatever else was said', () => {
    expect(cardsFrom('')).toBeNull();
    expect(cardsFrom(SAID.replaceAll('device /dev/nvidia0\n', ''))).toBeNull();
  });

  it('what asks for them is a script that the shell of the image reads whole', () => {
    // A `$` of the shell and one of the language it is written in are the same sign.
    expect(LOOK_FOR_CARDS).toContain('/dev/dri/${card##*/}');
    expect(LOOK_FOR_CARDS).not.toContain('undefined');
  });
});
