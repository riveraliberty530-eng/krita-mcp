// 0.3.0 acceptance: export formats, pixel selections, fills, fill/filter/clone layers, masks, merge, per-layer export, vector restyle, deep color docs.
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import {createMcpClient} from '../scripts/mcp-client.mjs';
const out=path.resolve(process.argv[2]??`tests/artifacts/v030-${Date.now()}`);fs.mkdirSync(out,{recursive:true});
const c=await createMcpClient(),results=[];
async function call(n,a={}){const r=await c.call(n,a);if(r.isError)throw Error(n+': '+r.content[0].text);return JSON.parse(r.content[0].text);}
async function step(name,fn){try{const d=await fn();results.push({name,ok:true,detail:d??null});console.log('PASS',name);}catch(e){results.push({name,ok:false,error:String(e.message||e)});console.log('FAIL',name,String(e.message||e).slice(0,400));}}
const hex=async(doc,x,y,layer)=>(await call('sample_color',{...doc,...(layer?{layer}:{}),points:[{x,y}]})).colors[0];
let doc,base,top;
try{
  doc={document_id:(await call('create_document',{width:400,height:300,name:'v030 acceptance',resolution:144})).document.id};
  const preset=(await call('list_resources',{query:'Basic-5'})).resources[0];
  await call('set_brush',{...doc,preset:preset.id,size:4,opacity:1,flow:1,eraser:false,blend_mode:'normal',alpha_lock:false,foreground:'#d03030'});
  base=(await call('create_layer',{...doc,name:'Base'})).layer.id;
  await call('paint_shape',{...doc,layer:base,shape:'rectangle',x:0,y:0,width:400,height:300,stroke:'None',fill:'ForegroundColor'});
  top=(await call('create_layer',{...doc,name:'Shapes'})).layer.id;
  await call('set_brush',{...doc,foreground:'#2050c0'});
  await call('paint_shape',{...doc,layer:top,shape:'rectangle',x:20,y:20,width:80,height:80,stroke:'None',fill:'ForegroundColor'});
  await call('paint_shape',{...doc,layer:top,shape:'rectangle',x:250,y:150,width:100,height:100,stroke:'None',fill:'ForegroundColor'});
  await step('select_by layer_alpha',async()=>{const s=(await call('select_by',{...doc,method:'layer_alpha',layer:top})).selection;assert.equal(s.x,20);assert.equal(s.y,20);assert.equal(s.width,330);return s;});
  await step('select_by color_range (image)',async()=>{const s=(await call('select_by',{...doc,method:'color_range',sample:'image',color:'#2050c0',tolerance:10})).selection;assert.equal(s.width,330);return s;});
  await step('select_by magic_wand contiguous',async()=>{const s=(await call('select_by',{...doc,method:'magic_wand',layer:top,x:50,y:50,tolerance:10})).selection;assert.deepEqual([s.x,s.y,s.width,s.height],[20,20,80,80]);return s;});
  await step('fill_selection color',async()=>{await call('fill_selection',{...doc,layer:top,source:'color',color:'#20a040'});assert.equal((await hex(doc,50,50,top)).color,'#20a040');assert.equal((await hex(doc,300,200,top)).color,'#2050c0');});
  await step('fill_selection clear',async()=>{await call('fill_selection',{...doc,layer:top,source:'clear'});assert.equal((await hex(doc,50,50,top)).rgba[3],0);});
  await call('set_selection',{...doc,shape:'none'});
  let fill;
  await step('fill layer (color) + recolor',async()=>{fill=(await call('create_layer',{...doc,name:'Colorway',type:'filllayer',fill_color:'#f0c000'})).layer;assert.equal(fill.type,'filllayer');assert.equal((await hex(doc,200,10)).color,'#f0c000');await call('set_layer',{...doc,layer:fill.id,fill_color:'#00a0a0'});assert.equal((await hex(doc,200,10)).color,'#00a0a0');await call('set_layer',{...doc,layer:fill.id,visible:false});});
  await step('fill layer (pattern)',async()=>{const pat=(await call('list_resources',{type:'pattern',limit:1})).resources[0];const l=(await call('create_layer',{...doc,name:'Pattern fill',type:'filllayer',pattern:pat.id})).layer;assert.equal(l.type,'filllayer');await call('remove_layer',{...doc,layer:l.id});return pat.name;});
  let filt;
  await step('filter layer (desaturate) + reconfigure',async()=>{filt=(await call('create_layer',{...doc,name:'Gray adj',type:'filterlayer',filter:'desaturate'})).layer;const c1=await hex(doc,200,10);assert.equal(c1.rgba[0],c1.rgba[1]);await call('set_layer',{...doc,layer:filt.id,filter:'invert'});const c2=await hex(doc,200,10);assert.notEqual(c2.color,c1.color);await call('remove_layer',{...doc,layer:filt.id});return [c1.color,c2.color];});
  await step('filter mask on layer',async()=>{const m=(await call('create_layer',{...doc,name:'Invert mask',type:'filtermask',filter:'invert',parent:base})).layer;assert.equal(m.type,'filtermask');assert.equal(m.parent_id,base);const cc=await hex(doc,200,10);assert.equal(cc.color,'#2fcfcf');await call('remove_layer',{...doc,layer:m.id});return cc.color;});
  await step('clone layer',async()=>{const l=(await call('create_layer',{...doc,name:'Clone',type:'clonelayer',source:top})).layer;assert.equal(l.type,'clonelayer');await call('remove_layer',{...doc,layer:l.id});});
  await step('selection mask',async()=>{await call('set_selection',{...doc,shape:'rectangle',x:10,y:10,width:50,height:50});const l=(await call('create_layer',{...doc,name:'Saved sel',type:'selectionmask',parent:top})).layer;assert.equal(l.type,'selectionmask');await call('remove_layer',{...doc,layer:l.id});await call('set_selection',{...doc,shape:'none'});});
  await step('vector restyle fill/stroke',async()=>{const v=(await call('add_vector_layer',{...doc,name:'Vec',svg:"<svg xmlns='http://www.w3.org/2000/svg' width='400' height='300' viewBox='0 0 400 300'><rect x='150' y='100' width='60' height='60' fill='#ff00ff' stroke='#000000' stroke-width='2'/></svg>"})).layer;const sh=(await call('list_shapes',{...doc,layer:v.id})).shapes;const before=sh[0];const r=await call('set_shape',{...doc,layer:v.id,shape_id:before.id,fill:'#00ff00',stroke:'none'});const after=(await call('list_shapes',{...doc,layer:v.id})).shapes;assert.equal(after.length,sh.length);assert.equal((await hex(doc,180,130,v.id)).color,'#00ff00');assert.ok(Math.abs(after[0].x-before.x)<1&&Math.abs(after[0].y-before.y)<1,JSON.stringify([before,after[0]]));return {before:before.bounds,after:after[0].bounds,id:r.shape_id};});
  await step('export_layers png + trim',async()=>{const r=await call('export_layers',{...doc,folder:path.join(out,'layers'),trim:true,include_hidden:true});assert.ok(r.exported>=2);for(const f of r.files.filter(f=>f.path))assert.ok(fs.statSync(f.path).size>0);return r.files.map(f=>[f.layer,f.bounds?.width,f.bounds?.height]);});
  await step('export_as psd/tif/webp/ora',async()=>{const o={};for(const e of ['psd','tif','webp','ora']){const r=await call('export_as',{path:path.join(out,`v030.${e}`)});assert.ok(r.bytes>0);o[e]=r.bytes;}return o;});
  await step('merge_down',async()=>{const l=(await call('list_layers',doc)).layers;const r=await call('merge_layers',{...doc,operation:'merge_down',layer:top});return r.layer?.name;});
  await step('flatten_image',async()=>{const r=await call('merge_layers',{...doc,operation:'flatten_image'});assert.equal(r.layers.length,1);});
  await call('save_as',{path:path.join(out,'v030.kra')});
  await step('16-bit and CMYK documents + PSD/TIFF export',async()=>{const o={};for(const [m,d] of [['RGBA','U16'],['CMYKA','U8']]){const nd=(await call('create_document',{width:200,height:200,name:`deep ${m}${d}`,color_model:m,color_depth:d})).document;assert.equal(nd.color_model,m);assert.equal(nd.color_depth,d);const r=await call('export_as',{path:path.join(out,`deep-${m}${d}.tif`)});o[m+d]=r.bytes;await call('close_document',{document_id:nd.id,discard:true});}return o;});
  await step('rejects bad input',async()=>{for(const [n,a] of [['select_by',{...doc,method:'magic_wand',color:'#000000'}],['merge_layers',{...doc,operation:'merge_down',layer:'nope'}],['export_layers',{...doc,folder:'relative/x'}],['create_layer',{...doc,name:'x',type:'filtermask',filter:'invert'}]]){await assert.rejects(()=>call(n,a));}});
}catch(e){results.push({name:'setup',ok:false,error:String(e.message||e)});console.log('SETUP FAIL',e.message);}
finally{
  try{if(doc)await call('close_document',{...doc,discard:true});}catch{}
  fs.writeFileSync(path.join(out,'results.json'),JSON.stringify({ok:results.every(r=>r.ok),passed:results.filter(r=>r.ok).length,total:results.length,results},null,2));
  await c.close?.();process.exit(0);
}
