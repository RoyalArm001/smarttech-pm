import './isolated-env.mjs';
import {spawn} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {once} from 'node:events';
export const root=fileURLToPath(new URL('../',import.meta.url));
export async function start(file,env) {
  const proc=spawn(process.execPath,[file],{cwd:root,env:{...process.env,NODE_ENV:'test',HOST:'127.0.0.1',PORT:'0',...env},stdio:['ignore','pipe','pipe']});
  let output='';
  const ready=new Promise((resolve,reject)=>{
    const timer=setTimeout(()=>{proc.kill();reject(new Error('Server startup timed out'));},20000);
    proc.stdout.on('data',chunk=>{ output+=chunk; const match=/Smart Tech PM listening (\d+)/.exec(output); if(match){clearTimeout(timer);resolve('http://127.0.0.1:'+match[1]);} });
    proc.stderr.on('data',chunk=>{output+=chunk;});
    proc.once('exit',code=>{clearTimeout(timer);reject(new Error('Server exited '+code+': '+output));});
  });
  return {url:await ready, async stop(){if(proc.exitCode===null && proc.signalCode===null){const done=once(proc,'exit');proc.kill();await done;}}};
}
