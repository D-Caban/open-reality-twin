// node convert.cjs <urn> <svf guid> <out dir>  (APS_ACCESS_TOKEN in the environment)
// Writes out/model.gltf (+ .bin, metres, Y up), out/props.json {dbid: {name, category, level, type, props}},
// out/meta.json {unit, up, transformed}.
const fs = require('fs');
const path = require('path');
const { SVFReader, GLTFWriter, BasicAuthenticationProvider } = require('svf-utils');

const MAX_PROPS = 60;

async function main() {
  const [urn, guid, out] = process.argv.slice(2);
  if (!urn || !guid || !out) throw new Error('usage: convert.cjs <urn> <guid> <out>');
  const auth = new BasicAuthenticationProvider(process.env.APS_ACCESS_TOKEN);
  const reader = await SVFReader.FromDerivativeService(urn, guid, auth, process.env.APS_REGION || undefined);
  const scene = await reader.read({ log: () => {} });
  const meta = scene.getMetadata ? scene.getMetadata() : {};
  const writer = new GLTFWriter({ deduplicate: false, skipUnusedUvs: true, ignorePointGeometry: true, center: false, log: () => {} });
  fs.mkdirSync(out, { recursive: true });
  await writer.write(scene, out);
  // svf-utils names the file output.gltf
  const written = fs.readdirSync(out).find((f) => f.endsWith('.gltf'));
  if (written && written !== 'model.gltf') fs.renameSync(path.join(out, written), path.join(out, 'model.gltf'));
  const gltf = JSON.parse(fs.readFileSync(path.join(out, 'model.gltf'), 'utf8'));
  const dbids = new Set((gltf.nodes || []).map((n) => n.name).filter((n) => n && /^\d+$/.test(n)).map(Number));
  const props = {};
  try {
    const pdb = await reader.getPropertyDb();
    const parentOf = (id) => { for (const p of pdb.enumerateProperties(id)) if (p.category === '__parent__') return p.value; return null; };
    for (const id of dbids) {
      const rec = { props: {} };
      for (const p of pdb.enumerateProperties(id)) {
        if (p.category === '__name__') rec.name = String(p.value);
        else if (p.category === '__category__') rec.category = String(p.value).replace(/^Revit /, '');
        else if (p.category && /^__\w+__$/.test(p.category)) continue;
        else if (Object.keys(rec.props).length < MAX_PROPS && p.value !== '' && p.value !== null) {
          const key = p.category ? `${p.category}.${p.name}` : p.name;
          rec.props[key] = typeof p.value === 'string' ? p.value.slice(0, 300) : p.value;
          if (/^(Level|Base Constraint|Reference Level|Schedule Level)$/.test(p.name) && !rec.level) rec.level = String(p.value);
          if (/^(Type Name|Type)$/.test(p.name) && !rec.type) rec.type = String(p.value);
        }
      }
      if (!rec.category) { // instances often inherit the category from the family / layer above them
        let q = parentOf(id), hops = 0;
        while (q && hops++ < 4 && !rec.category) {
          for (const p of pdb.enumerateProperties(q)) if (p.category === '__category__') rec.category = String(p.value).replace(/^Revit /, '');
          q = parentOf(q);
        }
      }
      props[id] = rec;
    }
  } catch (e) {
    console.error('property database unavailable:', e.message);
  }
  fs.writeFileSync(path.join(out, 'props.json'), JSON.stringify(props));
  const up = meta['world up vector'] && meta['world up vector'].XYZ;
  const unit = meta['distance unit'] && meta['distance unit'].value;
  const transformed = !!(up && unit && meta['world front vector']);
  fs.writeFileSync(path.join(out, 'meta.json'), JSON.stringify({ unit, up, transformed }));
}

main().catch((e) => { console.error(e && e.stack || e); process.exit(1); });
