/**
 * A job's own Docker, and the cards of the machine. The container of its daemon is given them as the job's is: the
 * devices and the files of the driver are in it, but nothing there knows how to hand them on, and the vendor's tools
 * that would are not in its image. Docker also takes a description of the cards from a folder (CDI, the Container Device
 * Interface): this writes one, from what the daemon's container was given.
 */

/** Where the daemon looks for the description. It reads it anew at each container it starts. */
export const CARDS_FILE = '/etc/cdi/nectary-cards.json';

/**
 * Docker takes `--gpus` to that description only if it finds this program of the vendor's as it starts. It runs it when a
 * description says so, and this one does not: a program that does nothing is enough.
 */
export const CARDS_HOOK = '/usr/local/bin/nvidia-cdi-hook';
export const CARDS_HOOK_PROGRAM = '#!/bin/sh\nexit 0\n';

/** For the shell of the daemon's container: says what it was given, one thing a line, for `cardsFrom`. */
export const LOOK_FOR_CARDS = `
echo "machine $(uname -m)"
cut -d' ' -f5 /proc/self/mountinfo | grep -E '^/(usr|etc|lib|lib64|opt)/' | sed 's/^/file /'
find /usr/lib* /etc -type l 2>/dev/null | while read -r link; do echo "link $link $(readlink -f "$link")"; done
for device in /dev/nvidia* /dev/nvidia-caps/*; do [ -c "$device" ] && echo "device $device"; done
for card in /sys/class/drm/card* /sys/class/drm/renderD*; do
  [ "$(cat "$card/device/vendor" 2>/dev/null)" = 0x10de ] && [ -c "/dev/dri/\${card##*/}" ] && echo "device /dev/dri/\${card##*/}"
done
exit 0
`;

/** Docker puts these in every container, and each has its own. */
const OF_EACH_CONTAINER = ['/etc/resolv.conf', '/etc/hostname', '/etc/hosts', CARDS_HOOK];

const CARD = /^\/dev\/nvidia(\d+)$/;

/** The description of what `LOOK_FOR_CARDS` said, or null if there is no card in it. */
export function cardsFrom(said: string): string | null {
  const lines = said.split('\n').map((line) => line.split(' '));
  const all = (kind: string): string[] => [...new Set(lines.flatMap(([what, name]) => (what === kind && name !== undefined && name !== '' ? [name] : [])))];
  const devices = all('device');
  const cards = devices.flatMap((path) => CARD.exec(path)?.[1] ?? []);
  if (cards.length === 0) return null;

  // Where the loader of an image looks without being told: Fedora and its like in the first, Debian and its like in the second.
  const folders = ['/usr/lib64', `/usr/lib/${all('machine')[0] ?? 'x86_64'}-linux-gnu`];
  const mounts = new Map<string, string>();
  const mount = (file: string, at: string): void => {
    const own = folders.find((folder) => at.startsWith(`${folder}/`));
    // In both: which of them the image has is not known here.
    for (const place of own === undefined ? [at] : folders.map((folder) => `${folder}${at.slice(own.length)}`)) mounts.set(place, file);
  };
  const files = new Set(all('file').filter((path) => !OF_EACH_CONTAINER.includes(path)));
  for (const file of files) mount(file, file);
  // Programs ask for a library by the name of a link to it: the file itself, mounted under that name, is the same to them.
  for (const [what, link, file] of lines) if (what === 'link' && link !== undefined && file !== undefined && files.has(file)) mount(file, link);

  const nodes = (paths: string[]) => paths.map((path) => ({ path }));
  return JSON.stringify({
    cdiVersion: '0.5.0',
    kind: 'nvidia.com/gpu',
    devices: [
      ...cards.map((card) => ({ name: card, containerEdits: { deviceNodes: nodes([`/dev/nvidia${card}`]) } })),
      { name: 'all', containerEdits: { deviceNodes: nodes(cards.map((card) => `/dev/nvidia${card}`)) } },
    ],
    containerEdits: {
      deviceNodes: nodes(devices.filter((path) => !CARD.test(path))),
      mounts: [...mounts].map(([containerPath, hostPath]) => ({ hostPath, containerPath, options: ['ro', 'nosuid', 'nodev', 'rbind', 'rprivate'] })),
    },
  });
}
