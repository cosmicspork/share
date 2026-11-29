// Rasterises public/icon.svg into the PNGs an installed app needs. The
// outputs are committed; run `bun run icons` after changing the mark.
//
//   icon-192.png, icon-512.png   the mark on its rounded tile
//   icon-maskable-512.png        the same on a full-bleed ground, the mark
//                                shrunk inside the safe zone a launcher may crop to
//   apple-touch-icon.png         180px, full-bleed (iOS rounds it itself)
import { Resvg } from '@resvg/resvg-js';

const dir = new URL('../public/', import.meta.url);
const tile = await Bun.file(new URL('icon.svg', dir)).text();

const bleed = (scale: number): string =>
  tile
    .replace(' rx="112"', '')
    .replace('<g id="mark">', `<g id="mark" transform="translate(${256 * (1 - scale)} ${256 * (1 - scale)}) scale(${scale})">`);

const png = (svg: string, size: number): Uint8Array =>
  new Resvg(svg, { fitTo: { mode: 'width', value: size } }).render().asPng();

const out: [string, string, number][] = [
  ['icon-192.png', tile, 192],
  ['icon-512.png', tile, 512],
  ['icon-maskable-512.png', bleed(0.72), 512],
  ['apple-touch-icon.png', bleed(0.9), 180]
];
for (const [name, svg, size] of out) {
  await Bun.write(new URL(name, dir), png(svg, size));
  console.log(name);
}
