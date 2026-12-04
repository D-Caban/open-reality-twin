// VoxelMind answering, ported from seg3d/web/index.html: rule-based route(), Claude's instructions, and
// collect() (object ids and marks named in tool results, for highlighting). Imperial scene graph.
import { ftIn } from './tools.js'

const ft = x => `${(Math.round(x * 10) / 10).toLocaleString()} ft`, ft2 = x => `${Math.round(x).toLocaleString()} ft²`

export function makeVoxelMind(S, TOOLS) {
  const SYS = Object.fromEntries((S.systems || []).map(s => [s.id, s]))
  const PROMPT=()=>`You are VoxelMind, a spatial analyst answering questions about one 3D scan (${S.meta.name||'scan'}${S.source&&S.source.format?', '+S.source.format.toUpperCase():''}). The scan was voxelized and segmented into a scene graph.
  Units are imperial: feet (ft) and square feet (ft²). x runs along the ${ft(S.envelope.footprint[0])} building length, y across the ${ft(S.envelope.footprint[1])} width, z is height above the floor. Rack levels: 1 = floor level; sides A/B are the halves of a back-to-back row.
  MEP: M ids are MEP elements (pipe, duct, cable tray, conduit, light, sprinkler head, diffuser, hanger, fitting); systems are FP fire protection, HS HVAC supply, HR HVAC return, EL electrical, LT lighting, PL plumbing. Pipe sizes are nominal inches from the measured outside diameter; ducts and trays are width × height in inches; elevations are feet above the floor.
  Rules: get every number from the tools; never estimate or invent. Answer in imperial units only; give widths and heights as feet-inches (e.g. 11′ 4″). Cite object ids (R1, F2, P3, D1, A2, M12, FP1). If the tools cannot answer, say what is missing. Plain sentences only: no markdown (no bullets, bold or headings), under 120 words.
  Scene summary: ${JSON.stringify(TOOLS.T.get_scene_summary())}`;
  
  
  function route(q){
    const T=TOOLS.T, s=q.toLowerCase(), id=(q.match(/\b([RCFPUM]\d+)\b/i)||[])[1]?.toUpperCase(), lv=+((s.match(/level\s*(\d)/)||[])[1]||(/floor[- ]level|ground level|bottom/.test(s)?1:0));
    const feet=[...s.matchAll(/(\d+(?:\.\d+)?)\s*(?:ft|feet|foot|')/g)].map(m=>+m[1]), dims=(s.match(/(\d+(?:\.\d+)?)\s*(?:ft|')?\s*[x×by]+\s*(\d+(?:\.\d+)?)/)||[]).slice(1).map(Number);
    const done=(tools,results,text)=>({tools,results,text});
    const sid=(q.match(/\b(FP|HS|HR|EL|LT|PL|MX)\d+\b/i)||[])[0]?.toUpperCase(), aid=(q.match(/\b(A\d+)\b/i)||[])[1]?.toUpperCase();
    if(sid||/sprinkler|\bpip(e|es|ing)\b|\bducts?\b|hvac|cable tray|\btray\b|conduit|electrical|lighting|light fixture|plumbing|\bmep\b|overhead|systems?\b|lowest thing|hangs? over/.test(s)){
      if(aid&&/clearance|headroom|lowest|low|below|under|height|mast/.test(s)){ const r=T.lowest_overhead({aisle:aid}); if(r.error) return done(['lowest_overhead'],[],r.error);
        if(r.lowest_overhead_ft==null) return done(['lowest_overhead'],[r],`Nothing hangs over ${aid}: clear to the roof (${ftIn(S.envelope.clear_height)}).`);
        const e=r.element; return done(['lowest_overhead'],[r],`The lowest thing over ${aid} is ${e.id}, a ${e.class.replace('_',' ')}${e.size?' ('+e.size+')':''}${e.system?' in '+e.system:''}, ${ftIn(r.lowest_overhead_ft)} above the floor.`);}
      if(sid){ const r=T.get_system({id:sid}); if(r.error) return done(['get_system'],[],r.error);
        const c=Object.entries(r.counts).map(([k,v])=>`${v} ${k.replace('_',' ')}${v===1?'':'s'}`).join(', ');
        return done(['get_system'],[r],`${r.id} is ${r.label.toLowerCase()} (confidence ${r.confidence}): ${c}. `+(r.lengths_by_size.length?'Runs: '+r.lengths_by_size.slice(0,4).map(x=>`${x.size} ${Math.round(x.length_ft)} ft`).join('; ')+'. ':'')+(r.lowest_elev_ft!=null?`Lowest point ${ftIn(r.lowest_elev_ft)} above the floor. `:'')+'Highlighted in the model.');}
      const r=T.list_systems(); if(!r.systems.length) return done(['list_systems'],[r],'No overhead MEP (pipes, ducts, trays, lights) was found in this scan.');
      return done(['list_systems'],[r],`${r.systems.length} MEP systems: `+r.systems.map(x=>{const b=x.lengths_by_size[0], h=x.counts.sprinkler; return `${x.id} ${x.label.toLowerCase()}${b?`, mostly ${b.size} (${Math.round(b.length_ft)} ft)`:''}${h?`, ${h} heads`:''}${x.counts.light&&!b?`, ${x.counts.light} fixtures`:''}, lowest ${ftIn(x.lowest_elev_ft)}`;}).join('; ')+'. Ask about one (e.g. FP1) to highlight it.');
    }
    if(/distance|how far|gap between/.test(s)){const m=q.match(/\b[RCFPU]\d+\b/gi)||[]; if(m.length>=2){const r=T.distance_between({a:m[0],b:m[1]}); return done(['distance_between'],[r],r.error||`${r.a} to ${r.b}: ${ftIn(r.surface_gap_ft)} surface gap, ${ftIn(r.centroid_distance_ft)} between centres.`);}}
    if(/empty|free slot|available|open slot|vacan/.test(s)&&!/floor for|staging|area/.test(s)){const r=T.find_empty_slots({rack_id:id,level:lv||undefined,limit:12});
      return done(['find_empty_slots'],[r],`${r.count} empty slot${r.count===1?'':'s'}${id?' in '+id:''}${lv?' on level '+lv:''}. `+r.slots.slice(0,8).map(x=>`${x.rack} bay ${x.bay} L${x.level}${x.side!=='A'||id?' side '+x.side:''} pos ${x.pos}`).join('; ')+(r.count>8?'; …':'')+'. Marked in the model.');}
    if(/full|utili|occup|capacity|how many (pallet|slot)/.test(s)&&!/floor pallet/.test(s)){const r=T.rack_utilization({id,level:lv||undefined});
      return done(['rack_utilization'],[r],r.racks.map(x=>`${x.id}: ${x.occupied}/${x.total} slots (${Math.round(x.utilization*100)}%), ${x.bays} bays × ${x.levels} levels${x.sides>1?' × 2 sides':''}. By level: ${Object.entries(x.by_level).map(([k,v])=>'L'+k+' '+v).join(', ')}.`).join('\n'));}
    if(/aisle|pass|truck|forklift.*(fit|through)|route|wide/.test(s)){const w=feet.find(n=>n>=1.5&&n<=14)||4; const r=T.check_vehicle_routes({vehicle_width:w});
      return done(['check_vehicle_routes'],[r],`For a ${ftIn(w)} wide vehicle with 1 ft clearance each side:\n`+r.aisles.map(a=>`${a.id} (${a.between.join('–')}), ${ftIn(a.width)} wide: ${a.passable_now?'passable':'blocked now'}${a.obstructions.length?' — '+a.obstructions.join(', ')+' leaves '+ftIn(a.effective_width):''}.`).join('\n')+`\nDoors: ${r.doors.filter(d=>d.passable).length} of ${r.doors.length} wide enough.`);}
    if(/door|dock|opening/.test(s)){const r=T.get_doors(); return done(['get_doors'],[r],`${r.doors.length} door${r.doors.length===1?'':'s'}/openings: `+r.doors.map(d=>`${d.id} ${ftIn(d.width)} wide × ${ftIn(d.height)} high`).join('; ')+'.');}
    if(/staging|open floor|free floor|space for|room for|area/.test(s)){const [w,d]=dims.length>=2?dims:[13,10]; const r=T.find_free_floor({width:w,depth:d,limit:5});
      return done(['find_free_floor'],[r],`${r.found} open floor area${r.found===1?'':'s'} of ${ftIn(w)} × ${ftIn(d)} found: `+r.areas.map(a=>`x ${a.x_min}–${a.x_max} ft, y ${a.y_min}–${a.y_max} ft`).join('; ')+'. Shaded on the floor.');}
    if(/headroom|clearance|height above|ceiling/.test(s)){ if(id){const o=T.get_object({id}); if(!o.error){const lo=T.lowest_overhead({x0:o.bbox_min[0],y0:o.bbox_min[1],x1:o.bbox_max[0],y1:o.bbox_max[1]});
        if(lo.lowest_overhead_ft!=null&&lo.lowest_overhead_ft>o.bbox_max[2]) return done(['get_object','lowest_overhead'],[o,lo],`${id} tops out at ${ftIn(o.bbox_max[2])}. The lowest thing above it is ${lo.element.id} (${lo.element.class.replace('_',' ')}${lo.element.system?', '+lo.element.system:''}) at ${ftIn(lo.lowest_overhead_ft)}, leaving ${ftIn(lo.lowest_overhead_ft-o.bbox_max[2])} of headroom.`);
        return done(['get_object'],[o],`${id} tops out at ${ftIn(o.bbox_max[2])}. Nothing hangs above it; the roof is at ${ftIn(S.envelope.clear_height)}, leaving ${ftIn(S.envelope.clear_height-o.bbox_max[2])} of headroom.`);}}
      return done(['get_scene_summary'],[],`Clear height floor to ceiling is ${ftIn(S.envelope.clear_height)}. Name an object (e.g. R3) for the headroom above it.`);}
    for(const [re,c,word] of [[/column/,'column','columns'],[/forklift|vehicle/,'forklift','forklifts'],[/pallet/,'pallet','floor pallets'],[/rack/,'rack','rack rows']]) if(re.test(s)&&!id){
      const r=T.list_objects({class:c}); return done(['list_objects'],[r],`${r.objects.length} ${word}: `+r.objects.map(o=>`${o.id} at (${Math.round(o.centroid_ft[0])}, ${Math.round(o.centroid_ft[1])}) ft, ${ftIn(o.dims_ft.length)} × ${ftIn(o.dims_ft.depth)} × ${ftIn(o.dims_ft.height)}`).join('; ')+'.');}
    if(id){const o=T.get_object({id}); if(o.error)return done(['get_object'],[],o.error);
      if(o.mep){const m=o.mep; return done(['get_object'],[o],`${o.id} is a ${o.class.replace('_',' ')}${m.size?' ('+m.size+')':''}${m.system?' in '+m.system:''} (confidence ${o.confidence})`+(m.length_ft?`, ${ftIn(m.length_ft)} long along ${m.axis}`:'')+(m.bottom_elev_ft!=null?`, underside ${ftIn(m.bottom_elev_ft)} above the floor`:'')+(m.connects_to&&m.connects_to.length?`, connects to ${m.connects_to.slice(0,6).join(', ')}`:'')+(m.supported_by&&m.supported_by.length?`, hung from ${m.supported_by.length} hanger${m.supported_by.length===1?'':'s'}`:'')+'.');}
      return done(['get_object'],[o],`${o.id} is a ${o.class} (confidence ${o.confidence}), ${ftIn(o.dims.length)} × ${ftIn(o.dims.depth)} × ${ftIn(o.dims.height)}, centred at (${Math.round(o.centroid[0])}, ${Math.round(o.centroid[1])}) ft.`+(o.rack?` ${o.rack.bays} bays × ${o.rack.levels} levels, ${o.rack.slots_occupied}/${o.rack.slots_total} slots occupied.`:''));}
    const r=T.get_scene_summary();
    if(!r.counts.rack){ const cl=Object.entries(r.counts).map(([k,v])=>`${v} ${k}${v===1?'':'s'}`).join(', ')||'no labelled objects';
      return done(['get_scene_summary'],[r],`This scan covers ${ftIn(S.envelope.footprint[0])} × ${ftIn(S.envelope.footprint[1])} with ${ftIn(S.envelope.clear_height)} clear height: ${cl}, ${r.doors} door${r.doors===1?'':'s'}/openings and ${ft2(r.free_floor_ft2)} of open floor. Click an object or ask about distances, open floor, doors or headroom.`); }
    return done(['get_scene_summary'],[r],`This ${ftIn(S.envelope.footprint[0])} × ${ftIn(S.envelope.footprint[1])} warehouse has ${r.counts.rack} rack rows (${r.occupied_slots}/${r.total_slots} slots full), ${r.counts.column} columns, ${r.counts.forklift} forklifts, ${r.counts.pallet} floor pallets, ${r.doors} dock doors and ${ft2(r.free_floor_ft2)} of open floor`+(r.mep_systems.length?`, with ${r.mep_systems.length} MEP systems overhead (${r.mep_systems.map(x=>x.id).join(', ')})`:'')+`. Ask about utilization, empty slots, aisles, doors, staging space, headroom or the MEP systems.`);
  }
  
  function collect(res,ids,marks){
    const walk=v=>{ if(Array.isArray(v))return v.forEach(walk); if(v&&typeof v==='object'){
        if(typeof v.id==='string'&&/^[RCFPUML]\d+$/.test(v.id))ids.add(v.id);
        if(typeof v.id==='string'&&Array.isArray(v.elements)&&SYS[v.id]) SYS[v.id].elements.forEach(e=>ids.add(e));
        if(typeof v.rack==='string')ids.add(v.rack); ['between','obstructions'].forEach(k=>Array.isArray(v[k])&&v[k].forEach(x=>ids.add(x)));
        if(Array.isArray(v.center)&&v.center.length===3)marks.push({p:v.center,r:1.1});
        if(Array.isArray(v.center)&&v.center.length===2&&v.width)marks.push({p:[v.center[0],v.center[1],(v.height||10)/2],r:2});
        if('x_min' in v)marks.push({area:[v.x_min,v.y_min,v.x_max,v.y_max]});
        Object.values(v).forEach(walk);} };
    walk(res);
  }
  
  
  return { PROMPT, route, collect }
}
