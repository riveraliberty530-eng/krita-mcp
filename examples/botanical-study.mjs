// Native Krita drawing example; the SVG layer below contains typography only.
import fs from 'node:fs';
import path from 'node:path';
import {createMcpClient} from '../scripts/mcp-client.mjs';
const output=path.resolve(process.argv[2]??'examples/output');
fs.mkdirSync(output,{recursive:true});
const client=await createMcpClient();
async function call(name,args={}) {const r=await client.call(name,args);if(r.isError)throw Error(`${name}: ${r.content[0].text}`);return JSON.parse(r.content[0].text);}
let doc,layer;
async function brush(color,size=2,bg=color){await call('set_brush',{...doc,foreground:color,background:bg,size,opacity:1,flow:1,eraser:false,alpha_lock:false,blend_mode:'normal'});}
async function next(name,parent){layer=(await call('create_layer',{...doc,name,...(parent?{parent}:{})})).layer.id;return layer;}
async function draw(commands,fill='None'){
  const mapped=commands.map(command=>{const n={...command};for(const [x,y]of [['x','y'],['cx','cy'],['c1x','c1y'],['c2x','c2y']])if(x in command){n[x]=60+command[x]*.9;n[y]=100+command[y]*.9;}return n;});
  return call('paint_path',{...doc,layer,commands:mapped,stroke:'ForegroundColor',fill});
}
function transform(commands,cx,cy,angle=0){const s=Math.sin(angle*Math.PI/180),c=Math.cos(angle*Math.PI/180);return commands.map(command=>{const n={...command};for(const [x,y]of [['x','y'],['cx','cy'],['c1x','c1y'],['c2x','c2y']])if(x in command){n[x]=cx+command[x]*c-command[y]*s;n[y]=cy+command[x]*s+command[y]*c;}return n;});}
async function leaf(cx,cy,length,width,angle,color){
  await brush('#536348',1.5,color);
  await draw(transform([{op:'M',x:0,y:0},{op:'C',c1x:-width,c1y:-length*.15,c2x:-width,c2y:-length*.7,x:0,y:-length},{op:'C',c1x:width*.8,c1y:-length*.65,c2x:width*.5,c2y:-length*.2,x:0,y:0},{op:'Z'}],cx,cy,angle),'BackgroundColor');
  await brush('#c1c3a0',1.2);
  await draw(transform([{op:'M',x:0,y:0},{op:'Q',cx:-width*.12,cy:-length*.55,x:0,y:-length*.94}],cx,cy,angle));
  for(let t=.25;t<.82;t+=.16)for(const side of [-1,1])await draw(transform([{op:'M',x:-width*.06,y:-length*t},{op:'Q',cx:side*width*.22,cy:-length*(t+.04),x:side*width*.43*Math.sin(t*Math.PI),y:-length*(t+.13)}],cx,cy,angle));
}
async function petal(cx,cy,length,width,angle,fill){
  await brush('#9b6e64',1.7,fill);
  await draw(transform([{op:'M',x:0,y:0},{op:'C',c1x:-width*.7,c1y:-length*.22,c2x:-width,c2y:-length*.9,x:-width*.28,y:-length},{op:'C',c1x:width*.65,c1y:-length*1.12,c2x:width*.85,c2y:-length*.3,x:0,y:0},{op:'Z'}],cx,cy,angle),'BackgroundColor');
  await brush('#d5a99a',1);
  for(const offset of [-.2,0,.2])await draw(transform([{op:'M',x:0,y:-length*.08},{op:'C',c1x:width*offset,c1y:-length*.3,c2x:width*(offset-.1),c2y:-length*.65,x:width*(offset-.12),y:-length*.88}],cx,cy,angle));
}
async function flower(cx,cy,scale=1){
  for(const [angle,length,width,fill]of [[-65,164,42,'#e7c4b5'],[58,173,48,'#ead0bf'],[-30,217,58,'#f2d8c7'],[26,226,60,'#f8e5d4'],[-4,238,48,'#faecd9'],[-46,159,50,'#f8e5d4'],[43,164,47,'#eac5b8']])await petal(cx,cy,length*scale,width*scale,angle,fill);
  await brush('#596446',1.4,'#819075');
  for(const side of [-1,1])await draw(transform([{op:'M',x:0,y:10},{op:'Q',cx:side*28*scale,cy:-7*scale,x:side*35*scale,y:-30*scale},{op:'Q',cx:side*4*scale,cy:-17*scale,x:0,y:10},{op:'Z'}],cx,cy),'BackgroundColor');
}
try{
  const created=await call('create_document',{width:1200,height:1600,name:'Magnolia — native Krita study',resolution:300});doc={document_id:created.document.id};
  const preset=(await call('list_resources',{query:'Basic-5'})).resources.find(x=>x.name.includes('Size'));
  await call('set_brush',{...doc,preset:preset.id,pressure_enabled:true});
  await next('01 · Warm paper');await brush('#f5efe4',1);await call('paint_shape',{...doc,layer,shape:'rectangle',x:0,y:0,width:1200,height:1600,stroke:'None',fill:'ForegroundColor'});
  await call('set_layer',{...doc,layer,locked:true});
  await next('02 · Atmospheric circle');await brush('#eadfd0',1);await call('paint_shape',{...doc,layer,shape:'ellipse',x:261,y:474,width:680,height:680,stroke:'None',fill:'ForegroundColor'});
  await next('03 · Ceramic silhouette');await brush('#65776f',2,'#d5ddd0');
  await draw([{op:'M',x:484,y:1062},{op:'C',c1x:490,c1y:1140,c2x:439,c2y:1310,x:467,y:1372},{op:'Q',cx:594,cy:1408,x:731,y:1372},{op:'C',c1x:758,c1y:1310,c2x:706,c2y:1140,x:711,y:1062},{op:'Q',cx:596,cy:1090,x:484,y:1062},{op:'Z'}],'BackgroundColor');
  await brush('#b3c1b6',1,'#b3c1b6');await draw([{op:'M',x:656,y:1080},{op:'Q',cx:669,cy:1260,x:704,y:1375},{op:'Q',cx:718,cy:1376,x:729,y:1371},{op:'C',c1x:755,c1y:1293,c2x:707,c2y:1138,x:710,y:1068},{op:'Z'}],'BackgroundColor');
  await brush('#e5eadb',2);await draw([{op:'M',x:510,y:1135},{op:'Q',cx:481,cy:1262,x:493,y:1353}]);
  await next('04 · Branch structure');await brush('#68714f',8);
  await draw([{op:'M',x:590,y:1110},{op:'C',c1x:574,c1y:920,c2x:565,c2y:713,x:439,y:547}]);
  await brush('#68714f',5.5);await draw([{op:'M',x:571,y:866},{op:'C',c1x:649,c1y:764,c2x:775,c2y:739,x:814,y:654}]);
  await draw([{op:'M',x:531,y:724},{op:'C',c1x:474,c1y:663,c2x:361,c2y:727,x:320,y:665}]);
  await draw([{op:'M',x:585,y:1022},{op:'Q',cx:658,cy:955,x:696,y:902}]);
  await brush('#b4b58a',1.7);await draw([{op:'M',x:589,y:1100},{op:'C',c1x:579,c1y:901,c2x:570,c2y:718,x:447,y:564}]);
  await next('05 · Leaves and veins');
  for(const data of [[557,903,225,54,-63,'#819071'],[569,862,210,51,62,'#697c63'],[514,727,171,43,-79,'#9aa481'],[660,777,170,38,26,'#849376'],[586,1007,159,40,80,'#61745e'],[474,643,133,30,-55,'#a5ab8c']])await leaf(...data);
  await next('06 · Magnolia petals');await flower(439,557,1.05);await flower(814,663,.78);
  await next('07 · Closed bud');await petal(697,907,119,30,29,'#ead0c2');await petal(697,907,112,23,7,'#f6e3d2');
  await brush('#7e8965',2);await draw([{op:'M',x:690,y:916},{op:'Q',cx:681,cy:887,x:679,y:873},{op:'M',x:691,y:915},{op:'Q',cx:711,cy:900,x:719,y:886}]);
  await next('08 · Details');await brush('#c1a174',1.3);for(const [x,y]of [[380,566],[445,574],[807,679],[696,912]])await draw([{op:'M',x,y},{op:'Q',cx:x+8,cy:y+5,x:x+14,y:y+2}]);
  const svg=`<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="1600" viewBox="0 0 1200 1600"><g fill="#3f5049"><text x="108" y="130" font-family="Segoe UI" font-size="17" letter-spacing="5">FORM / COLOUR / LINE</text><text x="104" y="250" font-family="Georgia" font-size="100">Magnolia</text><text x="109" y="297" font-family="Georgia" font-style="italic" font-size="27" fill="#8b8975">A quiet study of unfolding forms.</text><path d="M108 338 H1092" stroke="#b5b39b" stroke-width="1"/><text x="1090" y="130" text-anchor="end" font-family="Segoe UI" font-size="17">01</text><path d="M108 1455 H1092" stroke="#b5b39b" stroke-width="1"/><text x="108" y="1504" font-family="Segoe UI" font-size="16" letter-spacing="2">NATIVE KRITA BRUSHES</text><text x="1092" y="1504" text-anchor="end" font-family="Segoe UI" font-size="16">Curves · Colour · Layers</text></g></svg>`;
  await call('add_svg_layer',{name:'09 · Typography',svg});
  await call('set_view',{...doc,fit:true,rotation:0,mirror:false});
  await call('save_as',{path:path.join(output,'Magnolia.kra')});await call('export_as',{path:path.join(output,'Magnolia.png')});
  fs.writeFileSync(path.join(output,'layers.json'),JSON.stringify(await call('list_layers',doc),null,2));
  console.log(JSON.stringify({ok:true,document_id:doc.document_id,output}));
}finally{await client.close();}
