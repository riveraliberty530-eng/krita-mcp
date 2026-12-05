import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import {createMcpClient} from '../scripts/mcp-client.mjs';
const output=path.resolve(process.argv[2]);fs.mkdirSync(output,{recursive:true});
const c=await createMcpClient();
async function call(name,args={}){const r=await c.call(name,args);if(r.isError)throw Error(name+': '+r.content[0].text);return JSON.parse(r.content[0].text);}
try{
  const existing=await call('list_documents');
  for(const d of existing.documents){const file=d.file_name.replaceAll('\\','/');if(file.includes('/krita-mcp/tests/artifacts/')&&!d.modified)await call('close_document',{document_id:d.id});}
  const opened=await call('open_document',{path:path.resolve('examples/output/magnolia-final/Magnolia.kra')});const doc={document_id:opened.document.id};
  assert.equal(opened.document.width,1200);assert.equal(opened.document.height,1600);
  await call('set_view',{...doc,fit:true,rotation:0,mirror:false});
  const layers=await call('list_layers',doc);assert.equal(layers.layers.length,10);
  await call('save_as',{path:path.join(output,'Krita_原生画图示例.kra')});
  await call('export_as',{path:path.join(output,'Krita_原生画图示例.png')});
  const status=await call('status'),capabilities=await call('capabilities');assert.equal(capabilities.tools.length,54);
  fs.writeFileSync(path.join(output,'接口验收数据.json'),JSON.stringify({status,capabilities,layers},null,2));
  const capture=await c.call('capture',{});assert.ok(!capture.isError&&capture.content.some(x=>x.type==='image'));
  fs.writeFileSync(path.join(output,'Krita_当前画布.png'),Buffer.from(capture.content.find(x=>x.type==='image').data,'base64'));
  console.log(JSON.stringify({ok:true,output,toolCount:capabilities.tools.length,layers:layers.layers.length}));
}finally{await c.close();}
