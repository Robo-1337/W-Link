// Draws the W-Link logo, "Signal W": a W sending signal up to a small satellite. White W, light-blue signal and
// satellite, on a Windows-blue rounded square. Writes build/icon.png (512 px) and build/icon.ico (16 to 256 px).
// No image tools needed: shapes are tested per pixel with 8x8 supersampling, and the PNG and ICO files are written
// by hand. The shapes are the same as the title-bar mark in src/renderer/index.html (a 64x64 box).
import { Buffer } from 'node:buffer'
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { deflateSync } from 'node:zlib'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const tile = [0x00, 0x67, 0xC0]
const letter = [0xFF, 0xFF, 0xFF]
const signal = [0x9F, 0xD8, 0xFF]

/** The W: a polyline drawn 6 units wide with round ends and joins. */
const w = [[8, 26], [20, 56], [32, 36], [44, 56], [56, 26]]
/** Two arcs over the W's middle peak, 3.5 units wide, from 225 to 315 degrees (straight up is 270). */
const arcs = [9, 17]
const arcCenter = [32, 36]
/** The satellite: a body, two panels, and the arms between them. [x, y, width, height, corner radius] */
const satellite = [[28, 3, 8, 9, 2], [18, 5, 8, 5, 1], [38, 5, 8, 5, 1], [25, 6.5, 4, 2, 0], [35, 6.5, 4, 2, 0]]

function toSegment(x, y, [ax, ay], [bx, by]) {
  const dx = bx - ax
  const dy = by - ay
  const t = Math.max(0, Math.min(1, ((x - ax) * dx + (y - ay) * dy) / (dx * dx + dy * dy)))
  return Math.hypot(x - (ax + t * dx), y - (ay + t * dy))
}

function toArc(x, y, radius) {
  const dx = x - arcCenter[0]
  const dy = y - arcCenter[1]
  let angle = Math.atan2(dy, dx) * 180 / Math.PI
  if (angle < 0)
    angle += 360
  if (angle >= 225 && angle <= 315)
    return Math.abs(Math.hypot(dx, dy) - radius)
  const end = a => [arcCenter[0] + radius * Math.cos(a * Math.PI / 180), arcCenter[1] + radius * Math.sin(a * Math.PI / 180)]
  return Math.min(...[225, 315].map(a => Math.hypot(x - end(a)[0], y - end(a)[1])))
}

function inRoundedRect(x, y, [rx, ry, width, height, r]) {
  const qx = Math.max(Math.abs(x - (rx + width / 2)) - (width / 2 - r), 0)
  const qy = Math.max(Math.abs(y - (ry + height / 2)) - (height / 2 - r), 0)
  return Math.hypot(qx, qy) <= r && Math.abs(x - (rx + width / 2)) <= width / 2 && Math.abs(y - (ry + height / 2)) <= height / 2
}

/**
 * The colour at a point of the 64x64 mark box, or undefined where the mark is not. `tiny` (16 and 20 px, the tray
 * and the small taskbar): the W and its outer arc only, since the satellite and the inner arc would blur together.
 */
function markAt(x, y, tiny) {
  for (let i = 1; i < w.length; i++) {
    if (toSegment(x, y, w[i - 1], w[i]) <= 3)
      return letter
  }
  if (arcs.some(radius => (!tiny || radius === arcs.at(-1)) && toArc(x, y, radius) <= (tiny ? 2.5 : 1.75)))
    return signal
  if (!tiny && satellite.some(rect => inRoundedRect(x, y, rect)))
    return signal
  return undefined
}

/** The colour at a point of the 32x32 icon box, or undefined outside the rounded square. */
function shapeAt(x, y, markSize, tiny) {
  // Rounded square, corner radius 7.
  const r = 7
  const qx = Math.max(Math.abs(x - 16) - (16 - r), 0)
  const qy = Math.max(Math.abs(y - 16) - (16 - r), 0)
  if (Math.hypot(qx, qy) > r)
    return undefined
  const offset = (32 - markSize) / 2
  return markAt((x - offset) / markSize * 64, (y - offset) / markSize * 64, tiny) ?? tile
}

function render(size) {
  // Small icons give the mark more of the square, so the W stays readable in the taskbar and tray.
  const markSize = size <= 32 ? 27 : 23
  const pixels = Buffer.alloc(size * size * 4)
  const samples = 8
  for (let py = 0; py < size; py++) {
    for (let px = 0; px < size; px++) {
      const sum = [0, 0, 0]
      let covered = 0
      for (let sy = 0; sy < samples; sy++) {
        for (let sx = 0; sx < samples; sx++) {
          const color = shapeAt(((px + (sx + 0.5) / samples) / size) * 32, ((py + (sy + 0.5) / samples) / size) * 32, markSize, size <= 20)
          if (!color)
            continue
          covered++
          for (let c = 0; c < 3; c++)
            sum[c] += color[c]
        }
      }
      const at = (py * size + px) * 4
      for (let c = 0; c < 3; c++)
        pixels[at + c] = covered ? Math.round(sum[c] / covered) : 0
      pixels[at + 3] = Math.round(covered / (samples * samples) * 255)
    }
  }
  return pixels
}

const crcTable = Array.from({ length: 256 }, (_, n) => {
  let c = n
  for (let k = 0; k < 8; k++)
    c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1
  return c >>> 0
})
function crc32(buffer) {
  let c = 0xFFFFFFFF
  for (const byte of buffer)
    c = crcTable[(c ^ byte) & 0xFF] ^ (c >>> 8)
  return (c ^ 0xFFFFFFFF) >>> 0
}
function chunk(type, data) {
  const length = Buffer.alloc(4)
  length.writeUInt32BE(data.length)
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data])
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(crc32(body))
  return Buffer.concat([length, body, crc])
}
function png(size) {
  const pixels = render(size)
  const raw = Buffer.alloc(size * (size * 4 + 1))
  for (let y = 0; y < size; y++)
    pixels.copy(raw, y * (size * 4 + 1) + 1, y * size * 4, (y + 1) * size * 4)
  const header = Buffer.alloc(13)
  header.writeUInt32BE(size, 0)
  header.writeUInt32BE(size, 4)
  header[8] = 8 // bit depth
  header[9] = 6 // RGBA
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]), chunk('IHDR', header), chunk('IDAT', deflateSync(raw, { level: 9 })), chunk('IEND', Buffer.alloc(0))])
}

/** An ICO file with PNG images inside (supported since Windows Vista). */
function ico(sizes) {
  const images = sizes.map(png)
  const header = Buffer.alloc(6)
  header.writeUInt16LE(1, 2)
  header.writeUInt16LE(sizes.length, 4)
  let offset = 6 + 16 * sizes.length
  const entries = sizes.map((size, i) => {
    const entry = Buffer.alloc(16)
    entry[0] = size >= 256 ? 0 : size
    entry[1] = size >= 256 ? 0 : size
    entry.writeUInt16LE(1, 4)
    entry.writeUInt16LE(32, 6)
    entry.writeUInt32LE(images[i].length, 8)
    entry.writeUInt32LE(offset, 12)
    offset += images[i].length
    return entry
  })
  return Buffer.concat([header, ...entries, ...images])
}

const out = join(root, 'build')
mkdirSync(out, { recursive: true })
writeFileSync(join(out, 'icon.png'), png(512))
writeFileSync(join(out, 'icon.ico'), ico([16, 20, 24, 32, 40, 48, 64, 128, 256]))
console.info('Wrote build/icon.png and build/icon.ico')
