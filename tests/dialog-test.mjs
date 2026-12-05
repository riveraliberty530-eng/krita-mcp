import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import {createMcpClient} from '../scripts/mcp-client.mjs';
const out=path.resolve(process.argv[2]??`tests/artifacts/dialog-${Date.now()}`);fs.mkdirSync(out,{recursive:true});
const client=await createMcpClient({timeoutMs:12000});
const checks=[], timings=[];
async function call(name,args={}){const start=Date.now(),r=await client.call(name,args);timings.push({name,ms:Date.now()-start});if(r.isError)throw Error(name+': '+r.content[0].text);return JSON.parse(r.content[0].text);}
async function rejected(name,args){const r=await client.call(name,args);assert.equal(r.isError,true,`${name} must reject`);}
async function until(fn,label){for(let i=0;i<30;i++){const v=await fn();if(v)return v;await new Promise(r=>setTimeout(r,50));}throw Error('UI did not reach '+label);}
const flat=(node)=>[node,...(node.children??[]).flatMap(flat)];
const check=name=>{checks.push(name);console.log(JSON.stringify({pass:name}));};
let guard;
try{
  const main=await call('inspect_ui',{max_nodes:1000,max_depth:10});
  const backgroundButton=flat(main.tree).find(n=>n.visible&&n.enabled&&/Button/.test(n.class));
  await rejected('close_dialog',{window_id:main.window_id});
  for(let i=0;i<8;i++){
    await call('trigger_action',{action:'file_new'});
    // Rescue only this owned, newly opened test dialog if a read were to deadlock.
    // The watchdog firing is an explicit test failure, never a success path.
    let rescued=false;
    guard=setTimeout(()=>{rescued=true;client.call('close_dialog',{}).catch(()=>{});},7000);
    const dialog=await until(async()=>{const d=await call('list_dialogs');return d.dialogs.find(x=>x.modal);},'new image dialog');
    const ui=await call('inspect_ui',{window_id:dialog.id,max_nodes:1000,max_depth:12});
    assert.ok(ui.nodes>10);assert.equal(ui.modal,true);
    fs.writeFileSync(path.join(out,`dialog-${i}.json`),JSON.stringify(ui,null,2));
    const capture=await client.call('capture',{});assert.equal(capture.isError,false);assert.ok(capture.content.some(x=>x.type==='image'));
    if(i===0){
      if(backgroundButton)await rejected('click_ui',{widget_id:backgroundButton.id});
      const nodes=flat(ui.tree);
      const width=nodes.find(n=>n.visible&&/Width/i.test(n.object_name)&&typeof n.value==='number');
      const height=nodes.find(n=>n.visible&&/Height/i.test(n.object_name)&&typeof n.value==='number');
      const resolution=nodes.find(n=>n.visible&&/Resolution/i.test(n.object_name)&&typeof n.value==='number');
      assert.ok(width&&height&&resolution,'New Image dimension controls must be identified');
      for(const node of nodes.filter(n=>n.visible&&n.checked===true&&/aspect|ratio|proportion/i.test(n.object_name)))await call('set_ui_value',{widget_id:node.id,value:false});
      await call('set_ui_value',{widget_id:width.id,value:321});await call('set_ui_value',{widget_id:height.id,value:241});await call('set_ui_value',{widget_id:resolution.id,value:144});
      const combo=nodes.find(n=>n.visible&&n.enabled&&n.options?.length);if(combo)await call('set_ui_value',{widget_id:combo.id,value:combo.current_index});
      const changed=flat((await call('inspect_ui',{window_id:dialog.id,max_nodes:1000,max_depth:12})).tree);
      assert.equal(changed.find(n=>n.id===width.id).value,321);assert.equal(changed.find(n=>n.id===height.id).value,241);
      const create=changed.find(n=>n.visible&&n.enabled&&/Button/.test(n.class)&&/创建|Create/i.test(n.text??''));assert.ok(create);
      await call('click_ui',{widget_id:create.id});
      await until(async()=>!(await call('list_dialogs')).active_modal_id,'dialog close after Create');
      const status=await call('status');assert.equal(status.document.width,321);assert.equal(status.document.height,241);assert.equal(status.document.resolution,144);
      await call('save_as',{path:path.join(out,'created-through-dialog.kra')});
      check('Widget IDs set dimensions and real Create yields the requested document');
      check('Dialog operations reject background controls and main-window close');
    }else if(i===1){await call('press_key',{key:'Escape'});await until(async()=>!(await call('list_dialogs')).active_modal_id,'Escape cancellation');check('Legacy Escape works with a modal');}
    else{await call('close_dialog',{window_id:dialog.id});await until(async()=>!(await call('list_dialogs')).active_modal_id,'explicit dialog cancellation');}
    clearTimeout(guard);guard=null;assert.equal(rescued,false,'No dialog read may rely on rescue');
    assert.equal((await call('status')).ui.kind,'main');
    assert.equal((await call('status')).last_ui_error,null);
  }
  check('Eight consecutive native dialog cycles remain inspectable and cancellable');
  const maxMs=Math.max(...timings.map(t=>t.ms));assert.ok(maxMs<7000);
  fs.writeFileSync(path.join(out,'results.json'),JSON.stringify({ok:true,checks,cycles:8,max_call_ms:maxMs,timings},null,2));console.log(JSON.stringify({ok:true,cycles:8,max_call_ms:maxMs}));
}catch(e){if(guard)clearTimeout(guard);await client.call('close_dialog',{}).catch(()=>{});fs.writeFileSync(path.join(out,'results.json'),JSON.stringify({ok:false,error:String(e),checks,timings},null,2));throw e;}finally{await client.close();}
