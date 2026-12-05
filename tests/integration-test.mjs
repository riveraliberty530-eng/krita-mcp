import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import {createMcpClient} from '../scripts/mcp-client.mjs';
const out = path.resolve(process.argv[2] ?? `tests/artifacts/${Date.now()}`);
fs.mkdirSync(out, {recursive:true});
const client = await createMcpClient();
const checks = [];
let toolCount=0;
function unpack(result) { return JSON.parse(result.content.find(x=>x.type==='text').text); }
async function call(name,args={}) {
  const result = await client.call(name,args);
  if(result.isError) throw new Error(`${name}: ${result.content[0].text}`);
  return unpack(result);
}
async function reject(name,args) {
  const result = await client.call(name,args);
  assert.equal(result.isError,true,`${name} should fail`);
  return result.content[0].text;
}
function check(name, detail={}) { checks.push({name,...detail}); process.stdout.write(JSON.stringify({pass:name,...detail})+'\n'); }
async function image(name,args,file) {
  const r=await client.call(name,args);
  if(r.isError) throw new Error(r.content[0].text);
  const image=r.content.find(x=>x.type==='image'); assert.ok(image);
  fs.writeFileSync(path.join(out,file),Buffer.from(image.data,'base64'));
  return unpack(r);
}
let id;
try {
  toolCount=(await client.listTools()).tools.length; assert.ok(toolCount>=47);
  const cap=await call('capabilities'); assert.equal(cap.protocol,2); assert.equal(cap.native_paint.paintPath,true); check('MCP discovery and native API');
  fs.writeFileSync(path.join(out,'capabilities.json'),JSON.stringify(cap,null,2));
  id=(await call('create_document',{width:640,height:640,name:'Krita interface acceptance',resolution:144})).document.id;
  const doc={document_id:id};
  const presets=await call('list_resources',{query:'Basic-5'});
  assert.ok(presets.resources.length); const preset=presets.resources.find(x=>/size/i.test(x.name))??presets.resources[0];
  const brush=await call('set_brush',{...doc,preset:preset.id,size:20,opacity:1,flow:1,foreground:'#e05252',eraser:false,rotation:0,pressure_enabled:true});
  assert.equal(brush.foreground,'#e05252'); assert.equal(brush.size,20); check('Brush selection and readback',{preset:brush.preset});
  const group=(await call('create_layer',{...doc,name:'Group',type:'grouplayer'})).layer.id;
  const layer=(await call('create_layer',{...doc,name:'Paint',parent:group})).layer.id;
  await call('paint_path',{...doc,layer,commands:[{op:'M',x:60,y:70},{op:'C',c1x:140,c1y:0,c2x:280,c2y:140,x:400,y:70}]});
  assert.ok((await call('list_layers',doc)).layers.some(x=>x.id===group&&x.children.some(n=>n.id===layer&&n.bounds.width>300)));check('Native cubic path and nested layers');
  await call('paint_shape',{...doc,layer,shape:'rectangle',x:40,y:150,width:160,height:80,stroke:'None',fill:'ForegroundColor'});
  let colors=(await call('sample_color',{...doc,layer,points:[{x:100,y:180},{x:20,y:180}]})).colors;
  assert.equal(colors[0].color,'#e05252'); assert.equal(colors[0].rgba[3],255); assert.equal(colors[1].rgba[3],0);check('Filled shape and transparent pixel sampling');
  const selected=(await call('create_layer',{...doc,name:'Selection paint'})).layer.id;
  await call('set_selection',{...doc,shape:'rectangle',x:80,y:280,width:80,height:60});
  await call('set_brush',{...doc,foreground:'#245cce'});
  await call('paint_shape',{...doc,layer:selected,shape:'rectangle',x:40,y:250,width:180,height:120,stroke:'None',fill:'ForegroundColor'});
  colors=(await call('sample_color',{...doc,layer:selected,points:[{x:120,y:300},{x:50,y:300}]})).colors;
  assert.equal(colors[0].rgba[3],255);assert.equal(colors[1].rgba[3],0);check('Selection clips native painting');
  await call('set_brush',{...doc,eraser:true,size:50});
  await call('paint_stroke',{...doc,layer:selected,smoothing:'none',points:[{x:90,y:305},{x:150,y:305}]});
  assert.ok((await call('sample_color',{...doc,layer:selected,points:[{x:120,y:305}]})).colors[0].rgba[3]<50);check('Eraser modifies alpha');
  await call('set_brush',{...doc,eraser:false,size:10});
  await call('set_selection',{...doc,shape:'ellipse',x:300,y:250,width:100,height:80,feather:2});
  await call('modify_selection',{...doc,operation:'grow',radius:3});
  await call('modify_selection',{...doc,operation:'shrink',radius:2});
  await call('modify_selection',{...doc,operation:'invert'});
  await call('set_selection',{...doc,shape:'polygon',points:[{x:300,y:250},{x:420,y:250},{x:360,y:350}],mode:'intersect'});
  await call('modify_selection',{...doc,operation:'clear'});check('Ellipse/polygon selections and mask operations');
  await call('set_view',{...doc,zoom:0.7,rotation:27,mirror:true,center_x:320,center_y:320});
  await call('paint_stroke',{...doc,layer,points:[{x:250,y:200},{x:420,y:200}],smoothing:'none'});
  assert.equal((await call('sample_color',{...doc,layer,points:[{x:330,y:200}]})).colors[0].rgba[3],255);check('Image coordinates survive rotated mirrored view');
  await call('set_view',{...doc,zoom:0.8,rotation:0,mirror:false,center_x:320,center_y:320});
  const tablet=(await call('create_layer',{...doc,name:'Continuous pressure'})).layer.id;
  await call('set_brush',{...doc,size:40,foreground:'#263e51',eraser:false,opacity:1});
  for(const [y,pressure] of [[410,0.2],[480,1]]) {
    const points=Array.from({length:65},(_,i)=>({x:80+i*6,y,pressure}));
    await call('paint_stroke',{...doc,layer:tablet,pressure_mode:'tablet',points,duration_ms:900});
  }
  await image('canvas_preview',{...doc,layer:tablet,max_size:1000},'pressure.png');
  colors=(await call('sample_color',{...doc,layer:tablet,points:[{x:240,y:410},{x:240,y:480}]})).colors;
  assert.ok(colors.every(x=>x.rgba[3]>0),'tablet must paint actual pixels');check('Continuous tablet events create real pixels');
  const view=await call('get_view');assert.ok(view.image_to_canvas&&view.canvas_widget);
  const [a,b,c,d,tx,ty]=view.image_to_canvas, w=view.canvas_widget;
  const mapped=(x,y)=>({x:Math.round(w.x+a*x+c*y+tx),y:Math.round(w.y+b*x+d*y+ty)});
  const from=mapped(80,560),to=mapped(450,560);
  await call('drag',{from_x:from.x,from_y:from.y,to_x:to.x,to_y:to.y,duration_ms:800});
  await call('status');
  assert.ok((await call('sample_color',{...doc,layer:tablet,points:[{x:240,y:560}]})).colors[0].rgba[3]>0,'mouse drag must still work after tablet');check('Mouse input recovers after tablet stroke');
  const twin1=(await call('create_layer',{...doc,name:'Twin'})).layer.id;
  const twin2=(await call('create_layer',{...doc,name:'Twin'})).layer.id;
  await reject('set_layer',{...doc,layer:'Twin',opacity:0.5});
  let properties=await call('set_layer',{...doc,layer:twin2,opacity:0.4,alpha_locked:true,inherit_alpha:true,blend_mode:'multiply',locked:true});
  assert.ok(properties.layer.locked&&properties.layer.alpha_locked&&properties.layer.inherit_alpha);assert.equal(properties.layer.blend_mode,'multiply');
  await call('set_layer',{...doc,layer:twin2,locked:false,alpha_locked:false});
  await call('move_layer',{...doc,layer:twin1,parent:group});
  const copy=(await call('duplicate_layer',{...doc,layer,name:'Transformed copy'})).layer.id;
  await call('transform_layer',{...doc,layer:copy,x:10,y:15,width:160,height:80,rotation:12});
  await call('remove_layer',{...doc,layer:copy});check('UUID disambiguation, properties, reparent, duplicate, transform, remove');
  const svg='<svg xmlns="http://www.w3.org/2000/svg" width="640" height="640" viewBox="0 0 640 640"><path d="M 490 100 L 570 100 L 530 180 Z" fill="#86a67b"/></svg>';
  const vector=(await call('add_vector_layer',{...doc,name:'Editable vector',svg})).layer.id;
  const shapes=(await call('list_shapes',{...doc,layer:vector})).shapes;assert.ok(shapes.length);
  await call('set_shape',{...doc,layer:vector,shape_id:shapes[0].id,name:'Triangle',x:500,y:120});
  const filters=await call('list_filters',{query:'invert'});assert.ok(filters.filters.length);check('Editable vector import and native filter discovery');
  const raster=(await call('add_svg_layer',{name:'Raster SVG',svg})).layer.id;
  await call('apply_filter',{...doc,layer:raster,filter:filters.filters[0].id});
  await reject('apply_filter',{...doc,layer:vector,filter:filters.filters[0].id});check('Native paint layer filtering rejects unsupported nodes');
  const batch=await call('batch',{...doc,commands:[{tool:'set_brush',arguments:{size:5}},{tool:'set_layer',arguments:{layer:'missing-layer',opacity:0.2}},{tool:'set_brush',arguments:{size:100}}]});
  assert.equal(batch.completed,1);assert.equal(batch.failed_index,1);assert.equal((await call('get_brush')).size,5);check('Batch stops at first failure without replay/rollback');
  await reject('paint_path',{commands:[{op:'L',x:1,y:1}]});
  await reject('set_brush',{opacity:2});await reject('set_layer',{layer,document_id:'wrong',visible:false});
  await reject('close_document',{document_id:id});check('Invalid parameters, wrong document, and unsaved close rejected');
  await image('canvas_preview',{...doc,x:40,y:40,width:400,height:220,max_size:200},'crop.png');
  const kra=path.join(out,'acceptance.kra'), png=path.join(out,'acceptance.png'),jpg=path.join(out,'acceptance.jpg');
  await call('save_as',{path:kra});await call('export_as',{path:png});await call('export_as',{path:jpg});
  await reject('export_as',{path:png});check('KRA/PNG/JPEG saves and overwrite guard');
  const imported=(await call('import_image',{...doc,path:png,name:'Imported check',x:0,y:0,width:160,height:160})).layer.id;
  await call('remove_layer',{...doc,layer:imported});
  await call('save_as',{path:path.join(out,'acceptance-final.kra')});
  await call('close_document',{document_id:id});
  const reopened=(await call('open_document',{path:kra})).document;
  await call('activate_document',{document_id:reopened.id});
  const reopenedLayers=await call('list_layers',{document_id:reopened.id}); assert.ok(reopenedLayers.layers.some(x=>x.type==='vectorlayer'));
  check('Raster import and KRA reopen preserves editable layers');
  await image('capture',{},'window.png');
  const actions=await call('list_actions',{query:'file_new'});assert.ok(actions.actions.length);
  await call('trigger_action',{action:'file_new'});
  let modal=await call('status');assert.equal(modal.ui.kind,'dialog_or_popup');
  await call('type_text',{text:'krita-mcp-dialog-test'});
  await call('press_key',{key:'Escape'});
  let closed=await call('status');assert.equal(closed.ui.kind,'main');check('Modal action remains reachable; text and Escape work');
  fs.writeFileSync(path.join(out,'results.json'),JSON.stringify({ok:true,toolCount,checks,output:out},null,2));
  process.stdout.write(JSON.stringify({ok:true,checks:checks.length,out})+'\n');
} catch(error) {
  fs.writeFileSync(path.join(out,'results.json'),JSON.stringify({ok:false,checks,error:String(error),document_id:id},null,2));
  throw error;
} finally { await client.close(); }
