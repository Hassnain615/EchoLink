// Renders PNG app icons from public/icons/icon.svg (run after editing the SVG).
import sharp from 'sharp';
import { readFileSync } from 'node:fs';
const svg = readFileSync(new URL('../public/icons/icon.svg', import.meta.url));
const out = (n) => new URL(`../public/icons/${n}`, import.meta.url).pathname;
await sharp(svg).resize(192, 192).png().toFile(out('icon-192.png'));
await sharp(svg).resize(512, 512).png().toFile(out('icon-512.png'));
// Maskable: shrink artwork into the safe zone on a black field.
const inner = await sharp(svg).resize(360, 360).png().toBuffer();
await sharp({ create: { width: 512, height: 512, channels: 4, background: '#000000' } }).composite([{ input: inner, left: 76, top: 76 }]).png().toFile(out('icon-maskable-512.png'));
console.log('icons written');
