import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { crc32, deflateSync } from 'node:zlib';
import { iconProblem, qualityFindings } from '../src/quality.js';

const chunk = (type, data) => {
  const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([length, body, crc]);
};

const png = ({ size = 512, colorType = 6, pixel = () => [255, 255, 255, 0], extra = [] } = {}) => {
  const channels = { 2: 3, 6: 4 }[colorType];
  const header = Buffer.alloc(13);
  header.writeUInt32BE(size, 0);
  header.writeUInt32BE(size, 4);
  header.set([8, colorType, 0, 0, 0], 8);
  const rows = Array.from({ length: size }, (_, y) =>
    Buffer.from([0, ...Array.from({ length: size }, (_, x) => pixel(x, y).slice(0, channels)).flat()]));
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', header),
    ...extra,
    chunk('IDAT', deflateSync(Buffer.concat(rows))),
    chunk('IEND', Buffer.alloc(0)),
  ]);
};

const logo = (x, y) => (x > 100 && x < 400 && y > 100 && y < 400 ? [255, 255, 255, 255] : [0, 0, 0, 0]);

const plugin = (files) => {
  const dir = mkdtempSync(join(tmpdir(), 'vq-'));
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(join(dir, name, '..'), { recursive: true });
    writeFileSync(join(dir, name), typeof content === 'string' || Buffer.isBuffer(content) ? content : JSON.stringify(content));
  }
  return dir;
};

const source = (albumart) =>
  `module.exports = class { onStart() { this.commandRouter.volumioAddToBrowseSources(this.browseSource()); } browseSource() { return { name: 'X', uri: 'x', plugin_type: 'music_service', plugin_name: 'x'${albumart === undefined ? '' : `, albumart: ${albumart}`} }; } };\n`;
const rules = (dir) => qualityFindings(dir).map((f) => `${f.rule} ${f.message}`);

test('a white logo on a transparent 512×512 PNG is a browse icon', () => {
  assert.equal(iconProblem(png({ pixel: logo })), undefined);
});

test('the template icon, written by a real PNG encoder, is a browse icon', () => {
  assert.equal(iconProblem(readFileSync(new URL('../templates/music_service/icon.png', import.meta.url))), undefined);
});

test('a browse icon of another size, without transparency, or not white is reported', () => {
  assert.equal(iconProblem(png({ size: 256, pixel: logo })), 'is 256×256, not 512×512');
  assert.equal(iconProblem(png({ pixel: () => [255, 255, 255, 255] })), 'has no transparent background');
  assert.equal(iconProblem(png({ colorType: 2, pixel: logo })), 'has no transparent background');
  assert.equal(iconProblem(png({ pixel: (x, y) => (x === 250 && y === 250 ? [29, 185, 84, 255] : logo(x, y)) })), 'is not white: the logo must be drawn in white');
  assert.equal(iconProblem(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>')), 'is not a PNG');
});

test('a palette PNG with a transparent entry is read', () => {
  const palette = chunk('PLTE', Buffer.from([255, 255, 255, 0, 0, 0]));
  const alphas = chunk('tRNS', Buffer.from([255, 0]));
  const header = Buffer.alloc(13);
  header.writeUInt32BE(512, 0);
  header.writeUInt32BE(512, 4);
  header.set([8, 3, 0, 0, 0], 8);
  const rows = Array.from({ length: 512 }, (_, y) => Buffer.from([0, ...Array.from({ length: 512 }, (_, x) => (logo(x, y)[3] ? 0 : 1))]));
  const file = Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', header), palette, alphas,
    chunk('IDAT', deflateSync(Buffer.concat(rows))), chunk('IEND', Buffer.alloc(0)),
  ]);
  assert.equal(iconProblem(file), undefined);
});

test('a Browse source with a compliant icon has nothing to report', () => {
  const dir = plugin({ 'index.js': source("'/albumart?sourceicon=music_service/x/assets/icon.png'"), 'assets/icon.png': png({ pixel: logo }) });
  assert.deepEqual(rules(dir), []);
});

test('the icon path may name the plugin through an expression', () => {
  const dir = plugin({ 'index.js': source('`/albumart?sourceicon=music_service/${this.id}/icon.png`'), 'icon.png': png({ size: 64, pixel: logo }) });
  assert.deepEqual(rules(dir), ['G1.browse-icon icon.png is 64×64, not 512×512']);
});

test('a Browse source without an icon, or with a missing or SVG one, is reported', () => {
  assert.deepEqual(rules(plugin({ 'index.js': source() })), ['G1.browse-icon the Browse source has no icon']);
  assert.deepEqual(rules(plugin({ 'index.js': source("'/albumart?sourceicon=music_service/x/icon.png'") })), ['G1.browse-icon icon.png is missing']);
  assert.deepEqual(rules(plugin({ 'index.js': source("'/albumart?sourceicon=music_service/x/logo.svg'"), 'logo.svg': '<svg/>' })), ['G1.browse-icon logo.svg is not a PNG']);
});

test('an icon the gate cannot read from the code is not judged', () => {
  assert.deepEqual(rules(plugin({ 'index.js': source('this.icon') })), []);
  assert.deepEqual(rules(plugin({ 'index.js': source('`/albumart?sourceicon=music_service/x/${name}.png`') })), []);
});

test('the art of items in a Browse list is not a Browse source', () => {
  const code = "module.exports = { item: { service: 'x', type: 'folder', uri: 'x/a', albumart: '/albumart?sourceicon=music_service/x/album.png' } };\n";
  assert.deepEqual(rules(plugin({ 'index.js': code })), []);
});

test('a source object in a file that never adds one to Browse, such as a web UI bundle, is not judged', () => {
  const code = "export const sources = [{ name: 'X', uri: 'x', plugin_type: 'music_service', plugin_name: 'x' }];\n";
  assert.deepEqual(rules(plugin({ 'ui/assets/index.js': code })), []);
});

test('reading the player name with no system.name callback is reported, a callback is not', () => {
  const reads = "module.exports = function (r) { return r.sharedVars.get('system.name'); };\n";
  const follows = "module.exports = function (r, f) { r.sharedVars.registerCallback('system.name', f); };\n";
  assert.deepEqual(rules(plugin({ 'index.js': reads })), ['G2.js.system-name the plugin reads the player name and registers no system.name callback']);
  assert.deepEqual(rules(plugin({ 'index.js': reads, 'lib/name.js': follows })), []);
  assert.deepEqual(rules(plugin({ 'index.js': "module.exports = (s) => s.getConf('playerName');\n" })).map((r) => r.split(' ')[0]), ['G2.js.system-name']);
});

test('a setting for the player name is reported', () => {
  const ui = (id) => ({ sections: [{ id: 's', content: [{ id, element: 'input', label: 'X' }] }] });
  assert.deepEqual(rules(plugin({ 'UIConfig.json': ui('device_name') })), ['G1.name-setting UIConfig.json has a setting for the player name: device_name']);
  assert.deepEqual(rules(plugin({ 'UIConfig.json': ui('friendlyName') })).length, 1);
  assert.deepEqual(rules(plugin({ 'UIConfig.json': ui('username') })), []);
  assert.deepEqual(rules(plugin({ 'UIConfig.json': ui('profile_name') })), []);
});

test('an icon path that leaves the plugin, or is not a file, is reported without reading it', () => {
  const outside = plugin({ 'secret.png': png({ pixel: logo }) });
  const dir = plugin({ 'index.js': source(`'/albumart?sourceicon=a/b/../../../../../../../dev/zero'`) });
  assert.deepEqual(rules(dir), ['G1.browse-icon ../../../../../../../dev/zero is outside the plugin']);
  assert.deepEqual(rules(plugin({ 'index.js': source("'/albumart?sourceicon=a/b/.'") })), ['G1.browse-icon . is not a file']);
  const linked = plugin({ 'index.js': source("'/albumart?sourceicon=a/b/icon.png'") });
  symlinkSync(join(outside, 'secret.png'), join(linked, 'icon.png'));
  assert.deepEqual(rules(linked), ['G1.browse-icon icon.png is outside the plugin']);
});

test('a PNG whose image data is short, too long, badly filtered or has no palette is not a PNG', () => {
  const header = (colorType) => {
    const data = Buffer.alloc(13);
    data.writeUInt32BE(512, 0);
    data.writeUInt32BE(512, 4);
    data.set([8, colorType, 0, 0, 0], 8);
    return chunk('IHDR', data);
  };
  const file = (colorType, raw, extra = []) => Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), header(colorType), ...extra,
    chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0)),
  ]);
  const rgbaSize = 512 * (512 * 4 + 1);
  assert.equal(iconProblem(file(6, Buffer.alloc(1))), 'is not a PNG');
  assert.equal(iconProblem(file(6, Buffer.alloc(rgbaSize * 4))), 'is not a PNG');
  assert.equal(iconProblem(file(6, Buffer.alloc(rgbaSize, 7))), 'is not a PNG');
  assert.equal(iconProblem(file(3, Buffer.alloc(512 * 513), [chunk('tRNS', Buffer.from([0]))])), 'is not a PNG');
});
