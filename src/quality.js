import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { extname, join, posix, sep } from 'node:path';
import { inflateSync } from 'node:zlib';
import { scannedFiles } from './ships.js';
import { severityFor } from './severity.js';
import { verify } from './g2/js.js';
import { staticString } from './g2/rule.js';

const ICON_SIZE = 512;
const MAX_ICON_BYTES = 5 * 1024 * 1024;
const VISIBLE_ALPHA = 64;
const WHITE_MIN = 224;
const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const CHANNELS = { 3: 1, 4: 2, 6: 4 };
const JS = new Set(['.js', '.cjs', '.mjs']);
const NAME_SETTING = /^(device|player|friendly|speaker|receiver|renderer)_?name$/i;
const EXPRESSION = '\0';
const ADDS_SOURCE = new Set(['volumioAddToBrowseSources', 'volumioUpdateToBrowseSources']);

const FIXES = {
  'G1.browse-icon': "Give the Browse source albumart: '/albumart?sourceicon=<type>/<id>/<file>.png', a 512×512 PNG of the logo in white on a transparent background",
  'G1.name-setting': 'Remove the setting: the player name is the one set in System settings, and the plugin follows it',
  'G2.js.system-name': "If the plugin keeps the name (a daemon's arguments, a config file, a variable), register sharedVars.registerCallback('system.name', ...) and pass the new name on; a plugin that reads it at each use needs nothing",
};

const finding = (rule, message, file, line) => ({
  rule, severity: severityFor(rule), message, fix: FIXES[rule], ...(file && { file }), ...(line && { line }),
});

const chunksOf = (buf) => {
  const chunks = [];
  for (let at = PNG_SIGNATURE.length; at + 8 <= buf.length; at += 12 + buf.readUInt32BE(at)) {
    chunks.push({ type: buf.toString('latin1', at + 4, at + 8), data: buf.subarray(at + 8, at + 8 + buf.readUInt32BE(at)) });
  }
  return chunks;
};

const paeth = (a, b, c) => {
  const p = a + b - c;
  const [pa, pb, pc] = [Math.abs(p - a), Math.abs(p - b), Math.abs(p - c)];
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
};

const predict = (filter, a, b, c) => [0, a, b, (a + b) >> 1, paeth(a, b, c)][filter];

const unfilter = (raw, size, bpp) => {
  const stride = size * bpp;
  const out = Buffer.alloc(stride * size);
  for (let y = 0; y < size; y += 1) {
    const filter = raw[y * (stride + 1)];
    if (filter > 4) return undefined;
    for (let x = 0; x < stride; x += 1) {
      const at = y * stride + x;
      const a = x >= bpp ? out[at - bpp] : 0;
      const b = y > 0 ? out[at - stride] : 0;
      const c = x >= bpp && y > 0 ? out[at - stride - bpp] : 0;
      out[at] = (raw[y * (stride + 1) + 1 + x] + predict(filter, a, b, c)) & 0xff;
    }
  }
  return out;
};

const pixelOf = (pixels, colorType, palette, alphas) => (i) => {
  if (colorType === 6) return [...pixels.subarray(i * 4, i * 4 + 4)];
  if (colorType === 4) return [pixels[i * 2], pixels[i * 2], pixels[i * 2], pixels[i * 2 + 1]];
  const index = pixels[i];
  return [palette[index * 3] ?? 0, palette[index * 3 + 1] ?? 0, palette[index * 3 + 2] ?? 0, alphas[index] ?? 255];
};

/**
 * Why a file is not a Browse icon: a 512×512 PNG of a white logo on a transparent background.
 * @param {Buffer} buf
 * @returns {string | undefined}
 */
export function iconProblem(buf) {
  if (!buf.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE)) return 'is not a PNG';
  const chunks = chunksOf(buf);
  const data = (type) => chunks.find((c) => c.type === type)?.data ?? Buffer.alloc(0);
  const header = data('IHDR');
  if (header.length < 13) return 'is not a PNG';
  const [width, height] = [header.readUInt32BE(0), header.readUInt32BE(4)];
  const [depth, colorType, , , interlace] = header.subarray(8, 13);
  if (width !== ICON_SIZE || height !== ICON_SIZE) return `is ${width}×${height}, not ${ICON_SIZE}×${ICON_SIZE}`;
  if (!CHANNELS[colorType] || (colorType === 3 && !data('tRNS').length)) return 'has no transparent background';
  if (depth !== 8 || interlace !== 0) return 'is not an 8-bit, non-interlaced PNG';
  if (colorType === 3 && !data('PLTE').length) return 'is not a PNG';
  const expected = height * (width * CHANNELS[colorType] + 1);
  let pixels;
  try {
    const raw = inflateSync(Buffer.concat(chunks.filter((c) => c.type === 'IDAT').map((c) => c.data)), { maxOutputLength: expected });
    pixels = raw.length === expected ? unfilter(raw, width, CHANNELS[colorType]) : undefined;
  } catch {
    return 'is not a PNG';
  }
  if (!pixels) return 'is not a PNG';
  const pixel = pixelOf(pixels, colorType, data('PLTE'), data('tRNS'));
  let transparent = false;
  for (let i = 0; i < width * height; i += 1) {
    const [r, g, b, alpha] = pixel(i);
    if (alpha === 0) transparent = true;
    else if (alpha >= VISIBLE_ALPHA && Math.min(r, g, b) < WHITE_MIN) return 'is not white: the logo must be drawn in white';
  }
  return transparent ? undefined : 'has no transparent background';
}

const keyName = (key) => key?.name ?? key?.value;

const textOf = (node) => {
  if (node?.type === 'TemplateLiteral') return node.quasis.map((q) => q.value.cooked).join(EXPRESSION);
  return staticString(node);
};

const collector = (out, file) => ({
  create: () => ({
    ObjectExpression(node) {
      const props = new Map(node.properties.filter((p) => p.type === 'Property').map((p) => [keyName(p.key), p.value]));
      if (!props.has('plugin_name') || !props.has('uri')) return;
      out.sources.push({ file, line: node.loc.start.line, albumart: props.get('albumart'), text: textOf(props.get('albumart')) });
    },
    CallExpression(node) {
      const method = node.callee.type === 'MemberExpression' ? keyName(node.callee.property) : undefined;
      if (ADDS_SOURCE.has(method)) out.adders.add(file);
      if (staticString(node.arguments[0]) !== 'system.name') return;
      if (method === 'get') out.reads.push({ file, line: node.loc.start.line });
      if (method === 'registerCallback') out.follows = true;
    },
    Literal(node) {
      if (node.value === 'playerName') out.reads.push({ file, line: node.loc.start.line });
    },
  }),
});

const fileProblem = (dir, icon) => {
  if (posix.isAbsolute(icon) || icon === '..' || icon.startsWith('../')) return 'is outside the plugin';
  if (!existsSync(join(dir, icon))) return 'is missing';
  const real = realpathSync(join(dir, icon));
  if (!real.startsWith(`${realpathSync(dir)}${sep}`)) return real === realpathSync(dir) ? 'is not a file' : 'is outside the plugin';
  const stat = statSync(real);
  if (!stat.isFile()) return 'is not a file';
  return stat.size > MAX_ICON_BYTES ? 'is over 5 MB' : undefined;
};

const iconFinding = (dir, { file, line, albumart, text }) => {
  if (!albumart) return finding('G1.browse-icon', 'the Browse source has no icon', file, line);
  const path = /sourceicon=[^/]+\/[^/]+\/(.+)$/.exec(text ?? '')?.[1];
  if (!path || path.includes(EXPRESSION)) return undefined;
  const icon = posix.normalize(path);
  const problem = fileProblem(dir, icon) ?? iconProblem(readFileSync(join(dir, icon)));
  return problem && finding('G1.browse-icon', `${icon} ${problem}`, file, line);
};

const settingIds = (node) => {
  if (Array.isArray(node)) return node.flatMap(settingIds);
  if (!node || typeof node !== 'object') return [];
  return [...(typeof node.id === 'string' && node.element ? [node.id] : []), ...Object.values(node).flatMap(settingIds)];
};

const nameSettingFindings = (dir) => {
  const file = join(dir, 'UIConfig.json');
  if (!existsSync(file)) return [];
  try {
    return settingIds(JSON.parse(readFileSync(file, 'utf8')))
      .filter((id) => NAME_SETTING.test(id))
      .map((id) => finding('G1.name-setting', `UIConfig.json has a setting for the player name: ${id}`, 'UIConfig.json'));
  } catch {
    return [];
  }
};

/**
 * What a plugin shows the user: its Browse icon, and the player name it gives the network.
 * @param {string} dir
 */
export function qualityFindings(dir) {
  const out = { sources: [], adders: new Set(), reads: [], follows: false };
  scannedFiles(dir)
    .filter((file) => JS.has(extname(file)))
    .forEach((file) => verify(readFileSync(join(dir, file), 'utf8'), file, { collect: collector(out, file) }));
  const [firstRead] = out.reads;
  return [
    ...out.sources.filter((source) => out.adders.has(source.file)).map((source) => iconFinding(dir, source)).filter(Boolean),
    ...(firstRead && !out.follows ? [finding('G2.js.system-name', 'the plugin reads the player name and registers no system.name callback', firstRead.file, firstRead.line)] : []),
    ...nameSettingFindings(dir),
  ];
}
