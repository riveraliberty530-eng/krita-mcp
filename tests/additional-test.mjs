import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import {createMcpClient} from '../scripts/mcp-client.mjs';
import {bridgeRequest} from '../scripts/server.mjs';
const out=path.resolve(process.argv[2]??`tests/artifacts/additional-${Date.now()}`);fs.mkdirSync(out,{recursive:true});
const c=await createMcpClient(),checks=[];
async function call(n,a={}){const r=await c.call(n,a);if(r.isError)throw Error(n+': '+r.content[0].text);return JSON.parse(r.content[0].text);}
const check=name=>{checks.push(name);console.log(JSON.stringify({pass:name}));};
try{
  const listed=await c.listTools();assert.ok(listed.tools.length>=49);assert.equal((await call('capabilities')).tools.length,listed.tools.length);
  const id=(await call('create_document',{width:300,height:300,name:'Additional interface acceptance',resolution:144})).document.id,doc={document_id:id};
  const p=(await call('list_resources',{query:'Basic-5'})).resources[0];
  const layer=(await call('create_layer',{...doc,name:'Mask target'})).layer.id;
  await call('set_brush',{...doc,preset:p.id,size:5,foreground:'#419b80',opacity:1,flow:1,eraser:false,pressure_enabled:true,alpha_lock:false,blend_mode:'normal'});
  await call('paint_shape',{...doc,layer,shape:'rectangle',x:30,y:30,width:240,height:240,stroke:'None',fill:'ForegroundColor'});
  const mask=(await call('create_layer',{...doc,type:'transparencymask',name:'White initialized mask',parent:layer})).layer.id;
  assert.equal((await call('sample_color',{...doc,points:[{x:150,y:150}]})).colors[0].color,'#419b80');check('New transparency mask preserves its target');
  await call('set_brush',{...doc,foreground:'#000000'});await call('paint_shape',{...doc,layer:mask,shape:'ellipse',x:110,y:110,width:80,height:80,stroke:'None',fill:'ForegroundColor'});
  const colors=(await call('sample_color',{...doc,points:[{x:150,y:150},{x:60,y:60}]})).colors;
  assert.equal(colors[0].color,'#ffffff');assert.equal(colors[1].color,'#419b80');check('Painting a transparency mask affects only the masked area');
  const g=await call('set_guides',{...doc,horizontal:[50,150],vertical:[60,200],visible:true,locked:true});assert.deepEqual(g.horizontal,[50,150]);assert.equal(g.locked,true);check('Native guides read back correctly');
  const pattern=(await call('list_resources',{type:'pattern',limit:1})).resources[0],gradient=(await call('list_resources',{type:'gradient',limit:1})).resources[0];
  const b=await call('set_brush',{...doc,pattern:pattern.id,gradient:gradient.id,blend_mode:'multiply',alpha_lock:true});assert.equal(b.pattern,pattern.name);assert.equal(b.gradient,gradient.name);assert.equal(b.blend_mode,'multiply');assert.equal(b.alpha_lock,true);check('Patterns, gradients, blending and alpha lock');
  await call('set_brush',{...doc,blend_mode:'normal',alpha_lock:false});
  let resized=await call('resize_document',{...doc,operation:'canvas',width:360,height:340});assert.equal(resized.document.width,360);assert.equal(resized.document.height,340);
  resized=await call('resize_document',{...doc,operation:'crop',x:0,y:0,width:280,height:280});assert.equal(resized.document.width,280);
  resized=await call('resize_document',{...doc,operation:'scale',width:560,height:560,resolution:300});assert.equal(resized.document.width,560);assert.equal(resized.document.resolution,300);check('Canvas resize, crop, and image resampling');
  await call('save_as',{path:path.join(out,'additional.kra')});await call('export_as',{path:path.join(out,'additional.png')});
  await assert.rejects(()=>bridgeRequest('set_brush',{size:-1}));await assert.rejects(()=>bridgeRequest('set_brush',{opacity:true}));await assert.rejects(()=>bridgeRequest('unknown_route',{}));
  assert.equal((await call('status')).protocol,2);
  const noAuth=await fetch('http://127.0.0.1:43177/status',{method:'POST',body:'{}'});assert.equal(noAuth.status,403);check('Bridge validates direct malformed/unauthenticated requests and stays alive');
  // A second document must not inherit another active canvas's pen input.
  const second=(await call('create_document',{width:300,height:300,name:'Second canvas isolation',resolution:144})).document.id;
  await call('activate_document',{document_id:id});
  const selected=(await call('create_layer',{...doc,name:'Isolation stroke'})).layer.id;
  await call('set_view',{...doc,zoom:1,center_x:280,center_y:280,rotation:20,mirror:true});
  await call('set_brush',{...doc,preset:p.id,size:18,foreground:'#ff0000',pressure_enabled:true,eraser:false,alpha_lock:false,blend_mode:'normal'});
  await call('paint_stroke',{...doc,layer:selected,pressure_mode:'tablet',points:Array.from({length:24},(_,i)=>({x:180+i*7,y:280,pressure:1})),duration_ms:300});
  assert.equal((await call('sample_color',{...doc,layer:selected,points:[{x:250,y:280}]})).colors[0].color,'#ff0000');
  await call('activate_document',{document_id:second});
  assert.equal((await call('sample_color',{document_id:second,points:[{x:250,y:280}]})).colors[0].color,'#ffffff');
  await call('close_document',{document_id:second,discard:true});await call('activate_document',{document_id:id});
  check('Tablet coordinates survive rotation/mirroring and multiple documents stay isolated');
  await call('save_as',{path:path.join(out,'isolation.kra')});
  const r=await c.call('capture',{});fs.writeFileSync(path.join(out,'window.png'),Buffer.from(r.content.find(x=>x.type==='image').data,'base64'));
  fs.writeFileSync(path.join(out,'results.json'),JSON.stringify({ok:true,toolCount:listed.tools.length,checks},null,2));console.log(JSON.stringify({ok:true,checks:checks.length}));
}catch(e){fs.writeFileSync(path.join(out,'results.json'),JSON.stringify({ok:false,error:String(e),checks},null,2));throw e;}finally{await c.close();}
